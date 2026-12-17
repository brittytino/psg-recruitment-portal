import type { Prisma } from "@prisma/client";
import { ForbiddenError, UnauthenticatedError } from "~/modules/core/errors";
import {
  advisorDepartments,
  hasPermission,
  hodDepartments,
  isAdmin,
  isAdvisor,
  isHrOfficer,
  isViewer,
  type Permission,
} from "./permissions";
import type { SessionUser } from "./session.server";

export function requireAuth(user: SessionUser | null): SessionUser {
  if (!user) throw new UnauthenticatedError();
  return user;
}

export function requirePermission(user: SessionUser | null, p: Permission): SessionUser {
  const u = requireAuth(user);
  if (!hasPermission(u.grants, p)) throw new ForbiddenError();
  return u;
}

/**
 * Record-level scope for staff reading applications, expressed as a Prisma `where` fragment so the
 * same rule is applied to lists, counts, detail pages and downloads. Returns null when the user has
 * no staff read access at all.
 *
 *  - ADMIN & SUPER_ADMIN: every submitted (non-draft) application across the institution.
 *  - HR: every submitted (non-draft) application.
 *  - HOD: submitted applications of their own department(s) that are assigned to them.
 */
export function staffApplicationScope(user: SessionUser): Prisma.ApplicationWhereInput | null {
  if (isAdmin(user.grants) || isHrOfficer(user.grants) || isViewer(user.grants))
    return { status: { not: "DRAFT" } };
  const depts = hodDepartments(user.grants);
  const hod: Prisma.ApplicationWhereInput[] = depts.length
    ? [
        {
          AND: [
            { status: { not: "DRAFT" } },
            { OR: [{ assignedHodId: user.id, vacancy: { departmentId: { in: depts } } }] },
          ],
        },
      ]
    : [];
  const advisorDepts = advisorDepartments(user.grants);
  const advisor = isAdvisor(user.grants) ? [advisoryApplicationScope(advisorDepts)] : [];
  if (!hod.length && !advisor.length) return null;
  return hod.length && advisor.length ? { OR: [...hod, ...advisor] } : (hod[0] ?? advisor[0])!;
}

/**
 * Statuses at which an advisor can see an application. Advisors review in parallel with the HOD,
 * so they see applications as soon as they are assigned to the department / HOD.
 */
export const ADVISORY_STATUSES = [
  "ASSIGNED_TO_HOD",
  "UNDER_DEPARTMENT_REVIEW",
  "HOD_ACCEPTED",
  "HOD_RECOMMENDED_CHANGE",
  "HOD_REJECTED",
  "SHORTLISTED",
  "REJECTED",
  "APPROVED",
] as const;

/**
 * External advisor scope: applicants assigned to the advisor's department(s), reviewed in parallel
 * with the HOD. Excludes drafts and research applications (which have no department).
 * An advisor with no department assigned yet sees nothing.
 */
export function advisoryApplicationScope(departmentIds: string[]): Prisma.ApplicationWhereInput {
  // No departments assigned → advisor sees nothing. The nil UUID is a valid UUID that is never
  // used as an application id; using an empty string here would cause PostgreSQL to throw
  // "invalid input syntax for type uuid: ''" on any query that hits this filter.
  if (!departmentIds.length) return { id: "00000000-0000-0000-0000-000000000000" };
  return {
    AND: [{ status: { in: [...ADVISORY_STATUSES] } }, { vacancy: { departmentId: { in: departmentIds } } }],
  };
}

/** True for Super Admin, Admin and HR (institution-wide recruitment office access). */
export function isHr(user: SessionUser): boolean {
  return isHrOfficer(user.grants) || isAdmin(user.grants);
}

/** Scope for recruitment-office actions (transitions, assignment, exports): Super Admin, Admin and HR only. */
export function hrScope(user: SessionUser): Prisma.ApplicationWhereInput | null {
  return isAdmin(user.grants) || isHrOfficer(user.grants) ? { status: { not: "DRAFT" } } : null;
}

export function reviewerDepartments(user: SessionUser): string[] {
  return hodDepartments(user.grants);
}

/** Scope for research applications: accessible only by HR, Admin and Super Admin (never HODs). */
export function researchApplicationScope(user: SessionUser): Prisma.ApplicationWhereInput | null {
  if (!isHr(user)) return null;
  const hr = hrScope(user);
  if (!hr) return null;
  return { AND: [hr, { recruitmentCategory: "RESEARCH" }] };
}
