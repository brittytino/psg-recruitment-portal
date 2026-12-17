import { DocumentViewer } from "~/components/document-viewer";
import { useState } from "react";
import { Form, Link, useLocation, useNavigation } from "react-router";
import type { Route } from "./+types/application";
import { AnswerView } from "~/components/application-form";
import { Alert, Badge, ConfirmDialog, CsrfInput, formatDateTime, statusTone } from "~/components/forms";
import { clientIp, handleAction, readForm, requireStaff } from "~/lib/http.server";
import { FORM_LABELS, POSITION_LABELS } from "~/lib/labels";
import { getStaffApplication, transition, updateInternalNote } from "~/modules/applications/service.server";
import { advisoryOpinionsFor } from "~/modules/reviews/advisory.server";
import { ADVISORY_LABELS } from "~/modules/reviews/advisory-labels";
import { interviewEligible, inviteForInterview } from "~/modules/applications/interview.server";
import { getInterviewKit } from "~/modules/settings/interview-kit.server";
import { prisma } from "~/modules/core/db.server";
import { CalendarCheck, Download, Eye, Gavel } from "lucide-react";
import { StarRatingInput, StarRatingView } from "~/components/star-rating";
import {
  APPLICATION_STATUSES,
  ASSIGNABLE,
  availableTransitions,
  HOD_STAGE,
  PROCESSING_LABELS,
  STATUS_LABELS,
  type AppStatus,
} from "~/modules/applications/workflow";
import { hasPermission, hodDepartments, isSuperAdmin } from "~/modules/auth/permissions";
import { hrScope } from "~/modules/auth/policy.server";
import { audit } from "~/modules/audit/audit.server";
import { ValidationError } from "~/modules/core/errors";
import { DOCUMENT_TYPE_LABELS, type DocType } from "~/modules/documents/policy";
import { requestRegeneration } from "~/modules/documents/service.server";
import { getFormDefinition } from "~/modules/forms/registry";
import type { Answers, FormCode } from "~/modules/forms/types";
import { conditionMet } from "~/modules/forms/validation";
import { allowedChanges } from "~/modules/reviews/position-policy";
import {
  assignToHod,
  canApprovePositionChange,
  decidePositionChange,
  finalReviewOpen,
  recordFinalDecision,
  recordHodDecision,
  recordHodRating,
  reviewerName,
  unassign,
} from "~/modules/reviews/service.server";
import { hodsForDepartment } from "~/modules/users/service.server";

export const meta: Route.MetaFunction = () => [
  { title: "Application — PSG Tech Recruitment" },
  { name: "robots", content: "noindex, nofollow" },
];

export async function loader({ request, params, context }: Route.LoaderArgs) {
  const user = requireStaff(context, request, "application:read");
  const app = await getStaffApplication(user, params.id);
  await audit({
    actorId: user.id,
    action: "application.viewed",
    entityType: "application",
    entityId: app.id,
    ip: clientIp(request),
  });
  const isOffice = !!hrScope(user);
  const isAssignedHod =
    (app.assignedHodId === user.id &&
      !!app.vacancy.departmentId &&
      hodDepartments(user.grants).includes(app.vacancy.departmentId)) ||
    // Super Admin can record or correct the department decision on behalf of the HOD.
    (isSuperAdmin(user.grants) && app.recruitmentCategory === "FACULTY" && !!app.assignedHodId);
  const applied = app.appliedPosition
    ? (POSITION_LABELS[app.appliedPosition] ?? app.appliedPosition)
    : (app.vacancy.researchPositionTitle ??
      (app.vacancy.position
        ? (POSITION_LABELS[app.vacancy.position] ?? app.vacancy.position)
        : "Research Assistant"));
  const current = app.generated.filter((g) => g.revisionId === app.currentRevisionId && g.status === "READY");
  // Flow: HOD review, then the external advisor, then Dean / Principal. Read only, for the office;
  // also used below to decide whether the interview call can be sent despite a HOD rejection.
  const advisory = isOffice ? await advisoryOpinionsFor(app.id) : [];
  // The real delivery outcome of the interview-call e-mail (sending it only shows it was queued):
  // HR - N4 Section needs to see whether it actually went out, not just that the button was
  // clicked. Each send/reschedule queues its own notification row, so the latest one is the
  // current e-mail's status.
  const interviewMail =
    isOffice && app.interviewInvitedAt
      ? await prisma.notification.findFirst({
          where: {
            userId: app.candidateId,
            type: { in: ["application.interview_call", "application.interview_rescheduled"] },
          },
          orderBy: { createdAt: "desc" },
          select: { status: true, error: true, sentAt: true, createdAt: true, attempts: true },
        })
      : null;
  return {
    app: {
      id: app.id,
      referenceNo: app.referenceNo,
      status: app.status as AppStatus,
      recruitmentCategory: app.recruitmentCategory,
      internalNote: app.internalNote,
      processingStatus: app.processingStatus,
      submittedAt: app.submittedAt,
      applied,
      effective: app.effectivePosition,
      vacancy: {
        code: app.vacancy.code,
        title: app.vacancy.title,
        department: app.vacancy.department?.name ?? app.vacancy.researchSpecialisation?.name ?? "Research",
        departmentId: app.vacancy.departmentId,
        specialisation: app.vacancy.researchSpecialisation?.name ?? null,
      },
      formCode: app.formTemplate.code as FormCode,
      formVersion: app.formTemplate.version,
      revision: app.currentRevision
        ? {
            no: app.currentRevision.revisionNo,
            answers: app.currentRevision.answers as Answers,
            name: app.currentRevision.candidateName,
            manifest: app.currentRevision.attachmentManifest as {
              documentId: string;
              documentType: DocType;
              originalName: string;
            }[],
          }
        : null,
      scans: Object.fromEntries(app.documents.map((d) => [d.id, d.scanStatus])),
      applicationPdf: current.find((g) => g.kind === "APPLICATION_PDF") ?? null,
      bundle:
        current.filter((g) => g.kind === "CONSOLIDATED_BUNDLE").sort((a, b) => b.version - a.version)[0] ??
        null,
      failed:
        app.generated.find((g) => g.revisionId === app.currentRevisionId && g.status === "FAILED")?.error ??
        null,
      hod: app.assignedHod ? (app.assignedHod.profile?.fullName ?? app.assignedHod.email) : null,
      hodDecision: app.hodDecision,
      hodReason: app.hodDecisionReason,
      hodRemarks: app.hodRemarks,
      hodDecidedAt: app.hodDecidedAt,
      hodRating: app.hodRating,
      final: app.finalDecision
        ? {
            decision: app.finalDecision,
            rating: app.finalRating,
            remarks: app.finalRemarks,
            at: app.finalDecidedAt,
            by: await reviewerName(app.finalDecidedById),
          }
        : null,
      interview: app.interviewInvitedAt
        ? {
            at: app.interviewAt,
            venue: app.interviewVenue,
            notes: app.interviewNotes,
            sentAt: app.interviewInvitedAt,
            mail: interviewMail
              ? {
                  status: interviewMail.status,
                  error: interviewMail.error,
                  sentAt: interviewMail.sentAt,
                  checkedAt: interviewMail.createdAt,
                  attempts: interviewMail.attempts,
                }
              : null,
          }
        : null,
      positionChanges: app.positionChanges,
      history: app.statusHistory.map((h) => ({
        to: h.toStatus as AppStatus,
        reason: h.reason,
        at: h.createdAt,
      })),
    },
    isOffice,
    isAssignedHod,
    canDownload: hasPermission(user.grants, "document:download"),
    canRegenerate: isOffice && hasPermission(user.grants, "document:regenerate"),
    canApprove: await canApprovePositionChange(user),
    canFinal: hasPermission(user.grants, "review:final") && finalReviewOpen(app.status),
    canAssign: isOffice && hasPermission(user.grants, "application:assign"),
    canInterview:
      isOffice &&
      hasPermission(user.grants, "application:transition") &&
      interviewEligible(app) &&
      !app.positionChanges.some((c) => c.status === "PENDING"),
    // Default venue / instructions text to start the interview-call form from (editable before sending).
    interviewKit: isOffice
      ? await getInterviewKit().then((k) => ({
          venueTemplate: k.venueTemplate,
          instructionsTemplate: k.instructionsTemplate,
          hasPpt: !!k.pptKey,
          hasDatasheet: !!k.datasheetKey,
        }))
      : null,
    hods: isOffice && app.vacancy.departmentId ? await hodsForDepartment(app.vacancy.departmentId) : [],
    advisory,
    changeOptions: allowedChanges(applied),
  };
}

export async function action({ request, params, context }: Route.ActionArgs) {
  const user = requireStaff(context, request, "application:read");
  const form = await readForm(request, context);
  const ip = clientIp(request);
  return handleAction(async () => {
    switch (form.get("intent")) {
      case "internal-note":
        await updateInternalNote(user, params.id, form.get("note") ? String(form.get("note")) : null, ip);
        return { message: "Internal review note saved." };
      case "decision":
        await recordHodDecision(user, params.id, Object.fromEntries(form), ip);
        return { message: "Your decision has been recorded." };
      case "hod-rating":
        await recordHodRating(user, params.id, Object.fromEntries(form), ip);
        return { message: "Your rating has been saved." };
      case "final":
        await recordFinalDecision(user, params.id, Object.fromEntries(form), ip);
        return { message: "Your review has been recorded." };
      case "position":
        await decidePositionChange(
          user,
          String(form.get("requestId")),
          form.get("approve") === "yes",
          String(form.get("note") ?? ""),
          ip,
        );
        return {
          message:
            form.get("approve") === "yes" ? "Position change approved." : "Position change not approved.",
        };
      case "assign":
        await assignToHod(user, { hodId: String(form.get("hodId")), applicationIds: [params.id] }, ip);
        return { message: "Moved to the HOD." };
      case "unassign":
        await unassign(user, params.id, String(form.get("reason") ?? ""), ip);
        return { message: "Taken back from the HOD." };
      case "transition": {
        const to = String(form.get("to"));
        if (!(APPLICATION_STATUSES as readonly string[]).includes(to))
          throw new ValidationError("Unknown status");
        await transition(user, params.id, to as AppStatus, String(form.get("reason") ?? ""), ip);
        return { message: `Status changed to “${STATUS_LABELS[to as AppStatus]}”.` };
      }
      case "interview":
        await inviteForInterview(user, params.id, Object.fromEntries(form), ip);
        return { message: "Interview call e-mailed to the candidate. The application is now Shortlisted." };
      case "regenerate":
        await requestRegeneration(user, params.id, ip);
        return { message: "PDF regeneration has been queued as a new version." };
      default:
        throw new ValidationError("Unknown action");
    }
  });
}

export default function StaffApplication({ loaderData, actionData }: Route.ComponentProps) {
  const {
    app,
    advisory,
    isOffice,
    isAssignedHod,
    canDownload,
    canInterview,
    interviewKit,
    canRegenerate,
    canApprove,
    canAssign,
    canFinal,
    hods,
    changeOptions,
  } = loaderData;
  const location = useLocation();
  const nav = useNavigation();
  const busy = nav.state !== "idle";
  const back = (location.state as { back?: string } | null)?.back ?? (isOffice ? "/staff" : "/staff/review");
  const def = getFormDefinition(app.formCode, app.formVersion);
  const transitions = isOffice
    ? availableTransitions(app.status, "hr", app.recruitmentCategory as never)
    : [];
  const pending = app.positionChanges.find((p) => p.status === "PENDING");
  const fe = actionData && "fieldErrors" in actionData ? actionData.fieldErrors : undefined;
  const [decision, setDecision] = useState<string>(app.hodDecision ?? "");
  const [finalChoice, setFinalChoice] = useState<string>(app.final?.decision ?? "");
  const answers = app.revision?.answers ?? {};

  return (
    <div className="page-stack">
      <p className="text-sm">
        <Link to={back}>← Back</Link>
      </p>
      <header className="card flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0">
          <p className="text-sm font-medium text-muted">{FORM_LABELS[app.formCode]}</p>
          <h1 className="mt-1 text-2xl sm:text-3xl">{app.revision?.name}</h1>
          <p className="mt-1 font-mono text-sm font-semibold text-brand-700">{app.referenceNo}</p>
          <dl className="mt-3 grid gap-x-8 gap-y-1 text-sm sm:grid-cols-2">
            <div>
              <dt className="inline text-muted">Department: </dt>
              <dd className="inline font-medium">{app.vacancy.department}</dd>
            </div>
            <div>
              <dt className="inline text-muted">Applied for: </dt>
              <dd className="inline font-medium">{POSITION_LABELS[app.applied]}</dd>
            </div>
            {app.effective && (
              <div>
                <dt className="inline text-muted">Approved position: </dt>
                <dd className="inline font-semibold text-brand-700">{POSITION_LABELS[app.effective]}</dd>
              </div>
            )}
            <div>
              <dt className="inline text-muted">Submitted: </dt>
              <dd className="inline">
                {formatDateTime(app.submittedAt)} (revision {app.revision?.no})
              </dd>
            </div>
            <div>
              <dt className="inline text-muted">HOD: </dt>
              <dd className="inline">{app.hod ?? "Not yet assigned"}</dd>
            </div>
          </dl>
        </div>
        <div className="flex flex-col items-start gap-2 sm:items-end">
          <Badge tone={statusTone(app.status)}>{STATUS_LABELS[app.status]}</Badge>
          {canDownload && app.applicationPdf && (
            <div className="flex w-full gap-2 sm:w-auto">
              <DocumentViewer
                file={{
                  href: `/files/bundles/${app.applicationPdf.id}`,
                  name: `Application (${app.applicationPdf.pageCount} pages)`,
                  mimeType: "application/pdf",
                }}
                triggerClassName="btn-secondary flex-1 sm:flex-none"
                trigger={
                  <>
                    <Eye className="h-4 w-4" aria-hidden="true" /> View application (
                    {app.applicationPdf.pageCount} pages)
                  </>
                }
              />
              <a
                href={`/files/bundles/${app.applicationPdf.id}`}
                download
                className="btn-secondary px-3"
                aria-label="Download the application form"
                title="Download"
              >
                <Download className="h-4 w-4" aria-hidden="true" />
              </a>
            </div>
          )}
          {canDownload && app.bundle && (
            <div className="flex w-full gap-2 sm:w-auto">
              <DocumentViewer
                file={{
                  href: `/files/bundles/${app.bundle.id}`,
                  name: `Application + documents (${app.bundle.pageCount} pages)`,
                  mimeType: "application/pdf",
                }}
                triggerClassName="btn-primary flex-1 sm:flex-none"
                trigger={
                  <>
                    <Eye className="h-4 w-4" aria-hidden="true" /> View application + documents (
                    {app.bundle.pageCount} pages)
                  </>
                }
              />
              <a
                href={`/files/bundles/${app.bundle.id}`}
                download
                className="btn-primary px-3"
                aria-label="Download the application with documents"
                title="Download"
              >
                <Download className="h-4 w-4" aria-hidden="true" />
              </a>
            </div>
          )}
          {!app.bundle && (
            <Badge tone={statusTone(app.processingStatus)}>{PROCESSING_LABELS[app.processingStatus]}</Badge>
          )}
        </div>
      </header>

      {actionData && "message" in actionData && actionData.message && (
        <Alert tone="success">{actionData.message}</Alert>
      )}
      {actionData && "formError" in actionData && actionData.formError && (
        <Alert tone="danger">{actionData.formError}</Alert>
      )}
      {app.failed && isOffice && (
        <Alert tone="danger" title="PDF generation failed">
          {app.failed}
        </Alert>
      )}

      <div className="grid gap-6 xl:grid-cols-[minmax(0,1fr)_24rem]">
        <div className="min-w-0 space-y-6">
          {app.revision &&
            def.sections.map((s) => {
              if (s.kind === "uploads")
                return (
                  <section key={s.id} className="card" aria-labelledby={`s-${s.id}`}>
                    <h2 id={`s-${s.id}`} className="text-xl">
                      Documents submitted
                    </h2>
                    <ul className="mt-3 divide-y divide-line text-sm">
                      {app.revision!.manifest.map((m) => (
                        <li
                          key={m.documentId}
                          className="flex flex-wrap items-center justify-between gap-2 py-2.5"
                        >
                          <span className="min-w-0">
                            <span className="block font-medium">{DOCUMENT_TYPE_LABELS[m.documentType]}</span>
                            {canDownload ? (
                              <span className="flex items-center gap-2">
                                <DocumentViewer
                                  file={{ href: `/files/documents/${m.documentId}`, name: m.originalName }}
                                />
                                <a href={`/files/documents/${m.documentId}`} className="break-all">
                                  {m.originalName}
                                </a>
                              </span>
                            ) : (
                              <span className="break-all">{m.originalName}</span>
                            )}
                          </span>
                          <Badge tone={statusTone(app.scans[m.documentId] ?? "PENDING")}>
                            {app.scans[m.documentId] === "CLEAN"
                              ? "Checked"
                              : (app.scans[m.documentId] ?? "—")}
                          </Badge>
                        </li>
                      ))}
                    </ul>
                  </section>
                );
              const fields = s.fields.filter((f) => conditionMet(f.when, answers));
              if (!fields.length) return null;
              return (
                <section key={s.id} className="card" aria-labelledby={`s-${s.id}`}>
                  <h2 id={`s-${s.id}`} className="text-xl">
                    {s.title}
                  </h2>
                  <dl className="mt-4 grid gap-x-6 gap-y-4 text-[15px] md:grid-cols-2">
                    {fields.map((f) => (
                      <div
                        key={f.key}
                        className={
                          f.kind === "table" || f.kind === "list" || f.kind === "textarea"
                            ? "md:col-span-2"
                            : ""
                        }
                      >
                        <dt className="text-sm font-semibold text-muted">{f.label}</dt>
                        <dd className="mt-0.5">
                          <AnswerView field={f} value={answers[f.key]} />
                        </dd>
                      </div>
                    ))}
                  </dl>
                </section>
              );
            })}
        </div>

        <aside className="space-y-6">
          {advisory.length > 0 && (
            <section className="card space-y-3" aria-labelledby="advisory-out">
              <h2 id="advisory-out" className="text-lg">
                Advisory opinion{advisory.length > 1 ? "s" : ""}
              </h2>
              <ul className="space-y-3">
                {advisory.map((o, i) => (
                  <li key={i} className="rounded-lg border border-line bg-soft p-3 text-sm">
                    <p className="font-semibold">
                      {o.advisor}
                      {o.rating != null ? ` · ${o.rating} / 5` : ""}
                      {" · "}
                      {o.round === 2 ? "Round 2 (after final decision)" : "Round 1 (parallel with HOD)"}
                    </p>
                    <p className="text-muted">
                      {ADVISORY_LABELS[o.recommendation as keyof typeof ADVISORY_LABELS] ?? o.recommendation}{" "}
                      · {formatDateTime(o.recordedAt)}
                    </p>
                    <p className="mt-1 whitespace-pre-line">{o.comments}</p>
                  </li>
                ))}
              </ul>
            </section>
          )}
          {(canFinal || app.final) && (
            <section className="card space-y-4 border-brand-600/30" aria-labelledby="final">
              <div className="flex items-start gap-3">
                <span className="grid h-9 w-9 shrink-0 place-items-center rounded-xl bg-brand-50 text-brand-700">
                  <Gavel className="h-5 w-5" aria-hidden="true" />
                </span>
                <div>
                  <h2 id="final" className="text-xl">
                    Dean / Principal review
                  </h2>
                  <p className="mt-0.5 text-sm text-muted">
                    {app.hodDecision === "REJECT"
                      ? "The HOD rejected this application. You can still accept or reject it."
                      : "Recorded next to the HOD decision. You can change it later."}
                  </p>
                </div>
              </div>
              {app.final && (
                <div className="rounded-xl bg-soft p-3 text-sm">
                  <p className="flex flex-wrap items-center gap-2">
                    <Badge tone={app.final.decision === "ACCEPT" ? "success" : "danger"}>
                      {app.final.decision === "ACCEPT" ? "Accepted" : "Rejected"}
                    </Badge>
                    <StarRatingView value={app.final.rating} />
                  </p>
                  <p className="mt-1.5 text-xs text-muted">
                    {app.final.by ? `${app.final.by} · ` : ""}
                    {formatDateTime(app.final.at)}
                  </p>
                  {app.final.remarks && <p className="mt-2 whitespace-pre-line">{app.final.remarks}</p>}
                </div>
              )}
              {canFinal && (
                <Form method="post" className="space-y-4">
                  <CsrfInput />
                  <input type="hidden" name="intent" value="final" />
                  <fieldset>
                    <legend className="text-sm font-semibold">
                      {app.final ? "Change your decision" : "Decision"}
                    </legend>
                    <div className="mt-1.5 grid grid-cols-2 gap-2">
                      {(
                        [
                          ["ACCEPT", "Accept"],
                          ["REJECT", "Reject"],
                        ] as const
                      ).map(([v, l]) => (
                        <label
                          key={v}
                          className={`flex cursor-pointer items-center justify-center gap-2 rounded-xl border p-2.5 text-sm font-semibold transition-colors has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-brand-600 ${
                            finalChoice === v
                              ? v === "ACCEPT"
                                ? "border-success bg-success-50 text-success"
                                : "border-danger bg-danger-50 text-danger"
                              : "border-line hover:bg-soft"
                          }`}
                        >
                          <input
                            type="radio"
                            name="decision"
                            value={v}
                            checked={finalChoice === v}
                            onChange={() => setFinalChoice(v)}
                            className="sr-only"
                            required
                          />
                          {l}
                        </label>
                      ))}
                    </div>
                    {fe?.decision && <p className="mt-1 text-sm text-danger">{fe.decision[0]}</p>}
                  </fieldset>
                  <StarRatingInput
                    name="rating"
                    label="Rating"
                    defaultValue={app.final?.rating}
                    error={fe?.rating?.[0]}
                  />
                  <div>
                    <label htmlFor="fremarks" className="block text-sm font-semibold">
                      Remarks{" "}
                      {finalChoice === "REJECT" ? (
                        <span className="text-danger">*</span>
                      ) : (
                        <span className="font-normal text-muted">(optional)</span>
                      )}
                    </label>
                    <textarea
                      id="fremarks"
                      name="remarks"
                      rows={3}
                      maxLength={3000}
                      minLength={finalChoice === "REJECT" ? 10 : undefined}
                      required={finalChoice === "REJECT"}
                      defaultValue={app.final?.remarks ?? ""}
                      className="field-input mt-1"
                      aria-invalid={!!fe?.remarks}
                    />
                    {fe?.remarks && <p className="mt-1 text-sm text-danger">{fe.remarks[0]}</p>}
                  </div>
                  <ConfirmDialog
                    trigger={app.final ? "Update review" : "Record review"}
                    triggerClassName="btn-primary w-full"
                    tone={finalChoice === "REJECT" ? "danger" : "primary"}
                    title={finalChoice === "REJECT" ? "Reject this application?" : "Accept this application?"}
                    confirmLabel={finalChoice === "REJECT" ? "Reject" : "Accept"}
                    disabled={!finalChoice || busy}
                  >
                    <p>
                      Your decision is recorded with your name and time, shown to the recruitment office and
                      kept in the audit log. The HOD decision is not erased.
                    </p>
                  </ConfirmDialog>
                </Form>
              )}
            </section>
          )}
          {isAssignedHod && !HOD_STAGE.includes(app.status) && app.hodDecision && (
            // The application has moved on (shortlisted, interview scheduled, etc.), so the full
            // decision form above no longer applies — but a star rating is still mandatory and is
            // never locked by the decision, the status or an approved summary sheet.
            <section className="card space-y-3 border-brand-600/30" aria-labelledby="hod-rating-only">
              <h2 id="hod-rating-only" className="text-xl">
                Your rating
              </h2>
              <p className="text-sm text-muted">
                This application has moved on, so your decision can no longer be changed here — but you can
                still add or correct your star rating.
              </p>
              <Form method="post" className="space-y-3">
                <CsrfInput />
                <input type="hidden" name="intent" value="hod-rating" />
                <StarRatingInput
                  name="rating"
                  label="Screening rating"
                  defaultValue={app.hodRating}
                  error={fe?.rating?.[0]}
                  required
                />
                <button type="submit" className="btn-primary" disabled={busy}>
                  {app.hodRating ? "Update rating" : "Save rating"}
                </button>
              </Form>
            </section>
          )}
          {isAssignedHod && HOD_STAGE.includes(app.status) && (
            <section className="card space-y-4 border-brand-600/30" aria-labelledby="decide">
              <div>
                <h2 id="decide" className="text-xl">
                  Your decision
                </h2>
                <p className="mt-1 text-sm text-muted">
                  The candidate applied for <strong>{POSITION_LABELS[app.applied]}</strong>. You can change
                  your decision until you approve the department summary sheet.
                </p>
              </div>
              <Form method="post" className="space-y-4">
                <CsrfInput />
                <input type="hidden" name="intent" value="decision" />
                <fieldset className="space-y-2">
                  <legend className="text-sm font-semibold">Decision</legend>
                  {[
                    ["ACCEPT", "Accept as applied", `Consider for ${POSITION_LABELS[app.applied]}`],
                    ...(changeOptions.length
                      ? [["RECOMMEND_CHANGE", "Recommend a different position", "Needs Admin approval"]]
                      : []),
                    ["REJECT", "Reject", "Reason required"],
                  ].map(([v, l, h]) => (
                    <label
                      key={v}
                      className="flex cursor-pointer items-start gap-3 rounded-xl border border-line p-3 has-[:checked]:border-ink has-[:checked]:bg-soft"
                    >
                      <input
                        type="radio"
                        name="decision"
                        value={v}
                        checked={decision === v}
                        onChange={() => setDecision(v!)}
                        className="mt-1 h-4 w-4"
                        required
                      />
                      <span>
                        <span className="block font-semibold">{l}</span>
                        <span className="text-sm text-muted">{h}</span>
                      </span>
                    </label>
                  ))}
                </fieldset>
                {decision === "RECOMMEND_CHANGE" && (
                  <div>
                    <label htmlFor="toPosition" className="block text-sm font-semibold">
                      Recommend for
                    </label>
                    <select id="toPosition" name="toPosition" required className="field-input mt-1">
                      {changeOptions.map((p) => (
                        <option key={p} value={p}>
                          {POSITION_LABELS[p]}
                        </option>
                      ))}
                    </select>
                    {fe?.toPosition && <p className="mt-1 text-sm text-danger">{fe.toPosition[0]}</p>}
                  </div>
                )}
                {decision && decision !== "ACCEPT" && (
                  <div>
                    <label htmlFor="reason" className="block text-sm font-semibold">
                      Reason <span className="text-danger">*</span>
                    </label>
                    <textarea
                      id="reason"
                      name="reason"
                      rows={3}
                      required
                      minLength={10}
                      maxLength={3000}
                      defaultValue={app.hodReason ?? ""}
                      className="field-input mt-1"
                      aria-invalid={!!fe?.reason}
                    />
                    {fe?.reason && <p className="mt-1 text-sm text-danger">{fe.reason[0]}</p>}
                  </div>
                )}
                <StarRatingInput
                  name="rating"
                  label="Screening rating"
                  defaultValue={app.hodRating}
                  error={fe?.rating?.[0]}
                  required
                />
                <div>
                  <label htmlFor="remarks" className="block text-sm font-semibold">
                    Remarks <span className="font-normal text-muted">(optional)</span>
                  </label>
                  <textarea
                    id="remarks"
                    name="remarks"
                    rows={2}
                    maxLength={3000}
                    defaultValue={app.hodRemarks ?? ""}
                    className="field-input mt-1"
                  />
                </div>
                <ConfirmDialog
                  trigger={app.hodDecision ? "Update decision" : "Record decision"}
                  triggerClassName="btn-primary w-full"
                  tone={decision === "REJECT" ? "danger" : "primary"}
                  title={
                    decision === "REJECT"
                      ? "Reject this application?"
                      : decision === "ACCEPT"
                        ? "Accept this application as applied?"
                        : "Recommend a different position?"
                  }
                  confirmLabel={decision === "REJECT" ? "Reject application" : "Record decision"}
                  disabled={!decision || busy}
                >
                  <p>
                    {decision === "RECOMMEND_CHANGE"
                      ? "Your recommendation goes to the Dean / Principal for approval. The candidate's submitted application is not changed."
                      : "The decision is recorded with your name and time and shown to the recruitment office."}{" "}
                    You can change it until your department summary sheet is approved.
                  </p>
                </ConfirmDialog>
              </Form>
            </section>
          )}

          {(app.hodDecision || app.positionChanges.length > 0) && (
            <section className="card space-y-3" aria-labelledby="hod-out">
              <h2 id="hod-out" className="text-xl">
                HOD review
              </h2>
              {app.hodDecision && (
                <p className="text-sm">
                  <span className="font-semibold">
                    {app.hodDecision === "ACCEPT"
                      ? "Accepted as applied"
                      : app.hodDecision === "REJECT"
                        ? "Rejected"
                        : "Position change recommended"}
                  </span>{" "}
                  · {formatDateTime(app.hodDecidedAt)}
                  {app.hodRating ? <StarRatingView value={app.hodRating} className="mt-1 flex" /> : null}
                  {app.hodReason && (
                    <span className="mt-1 block whitespace-pre-line text-muted">{app.hodReason}</span>
                  )}
                  {app.hodRemarks && (
                    <span className="mt-1 block whitespace-pre-line text-muted">
                      Remarks: {app.hodRemarks}
                    </span>
                  )}
                </p>
              )}
              {pending && (
                <div className="space-y-3 rounded-xl bg-warning-50 p-4 text-sm ring-1 ring-warning/25">
                  <p>
                    <strong>Recommendation awaiting approval:</strong> {POSITION_LABELS[pending.fromPosition]}{" "}
                    → <strong>{POSITION_LABELS[pending.toPosition]}</strong>
                  </p>
                  <p className="whitespace-pre-line text-muted">{pending.reason}</p>
                  {canApprove ? (
                    <Form method="post" className="space-y-2">
                      <CsrfInput />
                      <input type="hidden" name="intent" value="position" />
                      <input type="hidden" name="requestId" value={pending.id} />
                      <label htmlFor="note" className="block font-semibold">
                        Note <span className="font-normal text-muted">(required if not approving)</span>
                      </label>
                      <textarea id="note" name="note" rows={2} maxLength={2000} className="field-input" />
                      <div className="flex gap-2">
                        <ConfirmDialog
                          trigger="Approve change"
                          triggerClassName="btn-primary flex-1"
                          title="Approve the position change?"
                          confirmLabel="Approve change"
                          confirmName="approve"
                          confirmValue="yes"
                          disabled={busy}
                        >
                          <p>
                            The application will be considered for {POSITION_LABELS[pending.toPosition]}{" "}
                            instead of {POSITION_LABELS[pending.fromPosition]}. This is recorded in the audit
                            log.
                          </p>
                        </ConfirmDialog>
                        <ConfirmDialog
                          trigger="Do not approve"
                          triggerClassName="btn-secondary flex-1"
                          tone="danger"
                          title="Turn down the recommendation?"
                          confirmLabel="Do not approve"
                          confirmName="approve"
                          confirmValue="no"
                          disabled={busy}
                        >
                          <p>
                            The application stays at {POSITION_LABELS[pending.fromPosition]}. Add a note
                            explaining why.
                          </p>
                        </ConfirmDialog>
                      </div>
                      <p className="text-xs text-muted">
                        The candidate’s submitted application is not changed.
                      </p>
                    </Form>
                  ) : (
                    <p className="text-xs text-muted">Waiting for the Admin (Dean / Principal) to approve.</p>
                  )}
                </div>
              )}
              {app.positionChanges.filter((p) => p.status !== "PENDING").length > 0 && (
                <ul className="space-y-1 text-sm text-muted">
                  {app.positionChanges
                    .filter((p) => p.status !== "PENDING")
                    .map((p) => (
                      <li key={p.id}>
                        {POSITION_LABELS[p.fromPosition]} → {POSITION_LABELS[p.toPosition]}:{" "}
                        <span className="font-medium text-ink">
                          {p.status === "APPROVED" ? "approved" : "not approved"}
                        </span>{" "}
                        {formatDateTime(p.decidedAt)}
                        {p.decisionNote ? ` — ${p.decisionNote}` : ""}
                      </li>
                    ))}
                </ul>
              )}
            </section>
          )}

          {canAssign &&
            app.recruitmentCategory !== "RESEARCH" &&
            (ASSIGNABLE.includes(app.status) || app.status === "ASSIGNED_TO_HOD") && (
              <section className="card space-y-3" aria-labelledby="assign">
                <h2 id="assign" className="text-xl">
                  HOD assignment
                </h2>
                {ASSIGNABLE.includes(app.status) && (
                  <Form method="post" className="space-y-2">
                    <CsrfInput />
                    <input type="hidden" name="intent" value="assign" />
                    <label htmlFor="hodId" className="block text-sm font-semibold">
                      {app.hod ? "Move to another HOD" : `Move to a HOD of ${app.vacancy.department}`}
                    </label>
                    <select id="hodId" name="hodId" required className="field-input">
                      <option value="">Choose…</option>
                      {hods.map((h) => (
                        <option key={h.id} value={h.id}>
                          {h.profile?.fullName ?? h.email}
                        </option>
                      ))}
                    </select>
                    {!hods.length && (
                      <p className="text-sm text-warning">No HOD is set up for this department.</p>
                    )}
                    <ConfirmDialog
                      trigger="Move to HOD"
                      triggerClassName="btn-secondary w-full"
                      title="Send this application to the HOD?"
                      confirmLabel="Send to HOD"
                      disabled={busy || !hods.length}
                    >
                      <p>
                        The HOD is notified by e-mail and can then accept, reject or recommend another
                        position.
                      </p>
                    </ConfirmDialog>
                  </Form>
                )}
                {app.status === "ASSIGNED_TO_HOD" && (
                  <Form method="post" className="space-y-2 border-t border-line pt-3">
                    <CsrfInput />
                    <input type="hidden" name="intent" value="unassign" />
                    <label htmlFor="ureason" className="block text-sm font-semibold">
                      Take back from the HOD — reason
                    </label>
                    <input id="ureason" name="reason" required minLength={5} className="field-input" />
                    <ConfirmDialog
                      trigger="Take back"
                      triggerClassName="btn-secondary w-full"
                      tone="danger"
                      title="Take this application back from the HOD?"
                      confirmLabel="Take back"
                      disabled={busy}
                    >
                      <p>
                        It returns to the recruitment office and leaves the HOD's review list. Your reason is
                        recorded.
                      </p>
                    </ConfirmDialog>
                  </Form>
                )}
              </section>
            )}

          {isOffice && (
            <section className="card space-y-3" aria-labelledby="internal-note">
              <div className="flex items-center justify-between">
                <h2 id="internal-note" className="text-xl">
                  Internal review note
                </h2>
                <Badge tone="neutral">HR / Office</Badge>
              </div>
              <p className="text-xs text-muted">
                Confidential remarks, committee observations, or screening notes. Never visible to candidates.
              </p>
              <Form method="post" className="space-y-3">
                <CsrfInput />
                <input type="hidden" name="intent" value="internal-note" />
                <textarea
                  name="note"
                  defaultValue={app.internalNote ?? ""}
                  rows={3}
                  placeholder="Enter confidential notes, eligibility remarks, interview recommendations..."
                  className="field-input w-full"
                />
                <button type="submit" className="btn-secondary text-sm font-semibold" disabled={busy}>
                  Save internal note
                </button>
              </Form>
            </section>
          )}

          {(canInterview || app.interview) && isOffice && (
            <section className="card space-y-4" aria-labelledby="interview">
              <div className="flex items-center gap-3">
                <span className="icon-tile">
                  <CalendarCheck className="h-5 w-5" aria-hidden="true" />
                </span>
                <h2 id="interview" className="text-xl">
                  Call for interview
                </h2>
              </div>
              {app.interview && (
                <div
                  className={`rounded-lg border p-3 text-sm ${
                    app.interview.mail?.status === "SENT"
                      ? "border-success/25 bg-success-50"
                      : app.interview.mail?.status === "FAILED"
                        ? "border-danger/25 bg-danger-50"
                        : "border-warning/25 bg-warning-50"
                  }`}
                >
                  <p className="flex flex-wrap items-center gap-2 font-semibold">
                    {app.interview.mail?.status === "SENT" ? (
                      <span className="text-success">✓ E-mail delivered</span>
                    ) : app.interview.mail?.status === "FAILED" ? (
                      <span className="text-danger">✗ E-mail failed to send</span>
                    ) : app.interview.mail?.status === "IN_APP" ? (
                      <span className="text-warning">⚠ Not e-mailed (candidate must sign in to see it)</span>
                    ) : app.interview.mail?.status === "PENDING" ? (
                      <span className="text-warning">⏳ Queued — not sent yet</span>
                    ) : (
                      <span className="text-muted">Delivery status unavailable</span>
                    )}
                  </p>
                  <p className="mt-1 text-xs text-muted">
                    Requested {formatDateTime(app.interview.sentAt)}
                    {app.interview.mail?.status === "SENT" &&
                      app.interview.mail.sentAt &&
                      ` · delivered ${formatDateTime(app.interview.mail.sentAt)}`}
                  </p>
                  {app.interview.mail?.status === "FAILED" && (
                    <p className="mt-1 text-danger">
                      {app.interview.mail.error ?? "The mail server did not accept this message."} Use the
                      form below to send it again.
                    </p>
                  )}
                  {app.interview.mail?.status === "IN_APP" && (
                    <p className="mt-1 text-muted">
                      {app.interview.mail.error ?? "Shown in the candidate's account; no e-mail was sent."}
                    </p>
                  )}
                  <p className="mt-2">
                    <strong>When:</strong> {formatDateTime(app.interview.at)}
                  </p>
                  <p>
                    <strong>Where:</strong> {app.interview.venue}
                  </p>
                  {app.interview.notes && (
                    <p className="mt-1 whitespace-pre-line text-muted">{app.interview.notes}</p>
                  )}
                </div>
              )}
              {canInterview ? (
                <Form method="post" className="space-y-3">
                  <CsrfInput />
                  <input type="hidden" name="intent" value="interview" />
                  <div>
                    <label htmlFor="iv-at" className="block text-sm font-medium">
                      Date and time (IST) <span className="text-danger">*</span>
                    </label>
                    <input
                      id="iv-at"
                      name="interviewAt"
                      type="datetime-local"
                      required
                      className="field-input mt-1"
                    />
                  </div>
                  <div>
                    <label htmlFor="iv-venue" className="block text-sm font-medium">
                      Venue or online meeting link <span className="text-danger">*</span>
                    </label>
                    <input
                      id="iv-venue"
                      name="interviewVenue"
                      required
                      defaultValue={app.interview?.venue ?? interviewKit?.venueTemplate ?? ""}
                      placeholder="Board Room, Admin Block, PSG Tech"
                      className="field-input mt-1"
                    />
                  </div>
                  <div>
                    <label htmlFor="iv-notes" className="block text-sm font-medium">
                      Instructions for the candidate
                    </label>
                    <textarea
                      id="iv-notes"
                      name="interviewNotes"
                      rows={3}
                      defaultValue={app.interview?.notes ?? interviewKit?.instructionsTemplate ?? ""}
                      placeholder="Report 30 minutes early; prepare a 10-minute presentation…"
                      className="field-input mt-1"
                    />
                    <p className="mt-1 text-xs text-muted">
                      Pre-filled from the saved default — edit it for this candidate if needed.
                    </p>
                  </div>
                  {interviewKit && (interviewKit.hasPpt || interviewKit.hasDatasheet) ? (
                    <p className="rounded-lg bg-soft px-3 py-2 text-xs text-muted">
                      Attached automatically, maintained by HR – N4 Section:{" "}
                      {[
                        interviewKit.hasPpt && "the PPT template",
                        interviewKit.hasDatasheet && "the datasheet",
                      ]
                        .filter(Boolean)
                        .join(" and ")}
                      .
                    </p>
                  ) : (
                    <p className="rounded-lg bg-warning-50 px-3 py-2 text-xs text-muted">
                      No PPT or datasheet is set up yet — HR – N4 Section can add one under Interview kit.
                    </p>
                  )}
                  <ConfirmDialog
                    trigger={app.interview ? "Reschedule and e-mail again" : "Send interview call"}
                    triggerClassName="btn-primary w-full"
                    title={
                      app.interview ? "Send the updated interview schedule?" : "Send the interview call?"
                    }
                    confirmLabel="Send e-mail"
                    disabled={busy}
                  >
                    <p>
                      The candidate receives the date, venue and instructions by e-mail
                      {(interviewKit?.hasPpt || interviewKit?.hasDatasheet) && " with the attached files"},
                      and sees them in their account.
                    </p>
                  </ConfirmDialog>
                </Form>
              ) : (
                !app.interview && null
              )}
            </section>
          )}

          {transitions.length > 0 && (
            <section className="card space-y-3" aria-labelledby="status">
              <h2 id="status" className="text-xl">
                Status
              </h2>
              {transitions.map((t) => (
                <Form key={t.to} method="post" className="space-y-2 rounded-xl bg-soft p-3">
                  <CsrfInput />
                  <input type="hidden" name="intent" value="transition" />
                  <input type="hidden" name="to" value={t.to} />
                  <label htmlFor={`r-${t.to}`} className="block text-sm font-semibold">
                    {t.label} — reason {t.reasonRequired ? "(required)" : "(optional)"}
                  </label>
                  <textarea
                    id={`r-${t.to}`}
                    name="reason"
                    rows={2}
                    maxLength={2000}
                    required={t.reasonRequired}
                    className="field-input"
                  />
                  <ConfirmDialog
                    trigger={t.label}
                    triggerClassName={t.to === "REJECTED" ? "btn-danger w-full" : "btn-secondary w-full"}
                    tone={t.to === "REJECTED" ? "danger" : "primary"}
                    title={`${t.label}?`}
                    confirmLabel="Confirm"
                    disabled={busy}
                  >
                    <p>
                      The status changes from “{STATUS_LABELS[app.status]}” to “{STATUS_LABELS[t.to]}”. This
                      is recorded in the history and audit log.
                    </p>
                  </ConfirmDialog>
                </Form>
              ))}
            </section>
          )}

          {canRegenerate && (
            <Form method="post">
              <CsrfInput />
              <input type="hidden" name="intent" value="regenerate" />
              <ConfirmDialog
                trigger="Regenerate PDF (new version)"
                triggerClassName="btn-secondary w-full"
                title="Regenerate the PDF?"
                confirmLabel="Queue regeneration"
              >
                <p>A new version is generated from the same submitted revision. Earlier versions are kept.</p>
              </ConfirmDialog>
            </Form>
          )}

          <section className="card" aria-labelledby="history">
            <h2 id="history" className="text-xl">
              History
            </h2>
            <ol className="mt-3 space-y-3 border-l-2 border-line pl-4 text-sm">
              {app.history.map((h, i) => (
                <li key={i}>
                  <span className="font-semibold">{STATUS_LABELS[h.to]}</span>
                  <span className="block text-muted">{formatDateTime(h.at)}</span>
                  {h.reason && <span className="block whitespace-pre-line text-muted">{h.reason}</span>}
                </li>
              ))}
            </ol>
          </section>
        </aside>
      </div>
    </div>
  );
}
