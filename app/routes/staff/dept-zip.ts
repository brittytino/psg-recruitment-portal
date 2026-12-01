import JSZip from "jszip";
import type { Route } from "./+types/dept-zip";
import { clientIp, requireStaff } from "~/lib/http.server";
import { referenceDeptCode, academicYearOf } from "~/modules/applications/reference";
import { auditBestEffort } from "~/modules/audit/audit.server";
import { staffApplicationScope } from "~/modules/auth/policy.server";
import { prisma } from "~/modules/core/db.server";
import { getFile } from "~/modules/documents/storage.server";
import { yearWhere } from "~/modules/reporting/applications.server";
import { YEAR_PATTERN } from "~/modules/reporting/years";

/**
 * Department-wise ZIP download: every application's consolidated PDF bundle for one department,
 * packed as a single ZIP file for N4 Section to download and segregate by department.
 *
 * URL: /staff/departments/:id/applications.zip?year=2026-27
 * Permission: application:export (HR, Admin, Manager, Super Admin only — same as CSV export).
 * Each PDF in the ZIP is named "<referenceNo>_<candidateName>.pdf".
 * Applications without a READY bundle are listed in README.txt inside the ZIP.
 */
export async function loader({ request, params, context }: Route.LoaderArgs) {
  const user = requireStaff(context, request, "application:export");
  const url = new URL(request.url);
  const year = url.searchParams.get("year") ?? undefined;

  if (year && !YEAR_PATTERN.test(year)) {
    throw new Response("Invalid year parameter", { status: 400 });
  }

  const dept = await prisma.department.findUnique({
    where: { id: params.id },
    select: { id: true, name: true, code: true },
  });
  if (!dept) throw new Response("Department not found", { status: 404 });

  const scope = staffApplicationScope(user);
  if (!scope) throw new Response("Access denied", { status: 403 });

  const applications = await prisma.application.findMany({
    where: {
      AND: [scope, { vacancy: { departmentId: dept.id } }, ...(year ? [yearWhere(year)] : [])],
    },
    select: {
      id: true,
      referenceNo: true,
      currentRevision: { select: { candidateName: true } },
      generated: {
        where: { kind: "CONSOLIDATED_BUNDLE", status: "READY" },
        orderBy: { version: "desc" },
        take: 1,
        select: { storageKey: true },
      },
    },
    orderBy: { referenceNo: "asc" },
  });

  if (!applications.length) {
    throw new Response(`No submitted applications found for ${dept.name}${year ? ` in ${year}` : ""}.`, {
      status: 404,
    });
  }

  const zip = new JSZip();
  const missing: string[] = [];

  // Load PDFs in parallel — department cohorts are small enough for this to be safe.
  await Promise.all(
    applications.map(async (app) => {
      const bundle = app.generated[0];
      const entry = zipEntryName(app.referenceNo ?? app.id, app.currentRevision?.candidateName);

      if (!bundle?.storageKey) {
        missing.push(app.referenceNo ?? app.id);
        return;
      }

      try {
        const bytes = await getFile(bundle.storageKey);
        zip.file(`${entry}.pdf`, bytes);
      } catch {
        missing.push(app.referenceNo ?? app.id);
      }
    }),
  );

  if (missing.length) {
    zip.file(
      "README.txt",
      [
        "The following applications did not have a generated PDF at the time of this download:",
        "",
        ...missing,
        "",
        "To generate them, open each application in the portal and use Regenerate.",
      ].join("\n"),
    );
  }

  const deptCode = referenceDeptCode(dept.code ?? "DEPT");
  const yearStr = year ?? academicYearOf(new Date());
  const ist = new Date(Date.now() + 5.5 * 3600_000).toISOString();
  const stamp = `${ist.slice(0, 10).replace(/-/g, "")}-${ist.slice(11, 16).replace(":", "")}`;
  const filename = `PSGCT_${yearStr}_${deptCode}_applications_${stamp}.zip`;

  await auditBestEffort({
    actorId: user.id,
    action: "applications.zip_downloaded",
    entityType: "department",
    entityId: dept.id,
    ip: clientIp(request),
    metadata: {
      departmentId: dept.id,
      departmentName: dept.name,
      year: year ?? null,
      total: applications.length,
      bundlesMissing: missing.length,
    },
  });

  const buf = await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
  const bytes = new Uint8Array(buf).buffer as ArrayBuffer;

  return new Response(bytes, {
    headers: {
      "Content-Type": "application/zip",
      "Content-Disposition": `attachment; filename="${filename}"`,
      "Content-Length": String(buf.byteLength),
      "Cache-Control": "private, no-store",
    },
  });
}

/** Sanitizes reference + name into a safe ZIP entry basename (no path separators or special chars). */
function zipEntryName(referenceNo: string, name?: string | null): string {
  const safe = (s: string) =>
    s
      .replace(/[/\\:*?"<>|]/g, "_")
      .replace(/\s+/g, "_")
      .slice(0, 60);
  return name ? `${safe(referenceNo)}_${safe(name)}` : safe(referenceNo);
}
