import type { Position, Prisma, ReviewStage } from "@prisma/client";
import { z } from "zod";
import { audit } from "~/modules/audit/audit.server";
import { advisorDepartments } from "~/modules/auth/permissions";
import { advisoryApplicationScope, requirePermission } from "~/modules/auth/policy.server";
import type { SessionUser } from "~/modules/auth/session.server";
import { prisma } from "~/modules/core/db.server";
import { NotFoundError, ValidationError } from "~/modules/core/errors";
import { DEFAULT_PAGE_SIZE, PAGE_SIZES } from "~/modules/reporting/constants";

/**
 * External advisor opinion. Advisors are assigned to department(s), like a HOD, and within them
 * read every applicant whose HOD review is complete and record one advisory opinion (round 1).
 * Once the Dean / Principal has made a final decision, the same advisor may give a second opinion
 * (round 2) on the same application. Neither opinion ever changes the application status, which
 * stays with the Dean / Principal.
 */

import { ADVISORY_RECOMMENDATIONS } from "./advisory-labels";

export type AdvisoryRound = 1 | 2;
const roundStage = (round: AdvisoryRound): ReviewStage => (round === 2 ? "ADVISORY_2" : "ADVISORY");

const advisorySchema = z.object({
  /** Required 1–5 star rating: an advisory opinion is never recorded without one. */
  rating: z.coerce
    .number({ error: "Give a star rating" })
    .int()
    .min(1, "Choose 1 to 5 stars")
    .max(5, "Choose 1 to 5 stars"),
  recommendation: z.enum(ADVISORY_RECOMMENDATIONS, { error: "Choose a recommendation" }),
  comments: z
    .string()
    .trim()
    .min(10, "Give your comments (at least 10 characters)")
    .max(3000, "Keep the comments under 3000 characters"),
});

export type AdvisoryTab = "awaiting" | "reviewed" | "all";
const TABS: readonly AdvisoryTab[] = ["awaiting", "reviewed", "all"];

export interface AdvisoryListFilters {
  tab?: AdvisoryTab;
  departmentId?: string;
  position?: string;
  search?: string;
}

export interface AdvisoryListQuery extends Required<AdvisoryListFilters> {
  page: number;
  size: number;
}

/** Reads the list/detail filter query params the same way everywhere (list page, detail page, export). */
export function parseAdvisoryFilters(params: URLSearchParams): AdvisoryListQuery {
  const rawTab = params.get("tab")?.trim() ?? "";
  const page = Math.max(1, Math.trunc(Number(params.get("page")) || 1));
  const rawSize = Number(params.get("size"));
  const size = (PAGE_SIZES as readonly number[]).includes(rawSize) ? rawSize : DEFAULT_PAGE_SIZE;
  return {
    tab: (TABS as readonly string[]).includes(rawTab) ? (rawTab as AdvisoryTab) : "awaiting",
    departmentId: params.get("department")?.trim() ?? "",
    position: params.get("position")?.trim() ?? "",
    search: params.get("q")?.trim() ?? "",
    page,
    size,
  };
}

const notYetReviewed = (reviewerId: string, round: AdvisoryRound): Prisma.ApplicationWhereInput => ({
  reviews: { none: { stage: roundStage(round), reviewerId } },
});
const alreadyReviewed = (reviewerId: string, round: AdvisoryRound): Prisma.ApplicationWhereInput => ({
  reviews: { some: { stage: roundStage(round), reviewerId } },
});
/** Round 2 only makes sense once the Dean / Principal has actually decided the application. */
const round2Eligible: Prisma.ApplicationWhereInput = { finalDecision: { not: null } };

/** The filtered `where` clause shared by the list, the queue (prev/next) and the counts. */
function advisoryWhere(
  reviewerId: string,
  departmentIds: string[],
  round: AdvisoryRound,
  filters: AdvisoryListFilters,
): Prisma.ApplicationWhereInput {
  const andClauses: Prisma.ApplicationWhereInput[] = [advisoryApplicationScope(departmentIds)];
  if (round === 2) andClauses.push(round2Eligible);
  const tab = filters.tab ?? "awaiting";
  if (tab === "awaiting") andClauses.push(notYetReviewed(reviewerId, round));
  else if (tab === "reviewed") andClauses.push(alreadyReviewed(reviewerId, round));

  if (filters.departmentId) andClauses.push({ departmentId: filters.departmentId });

  if (
    filters.position &&
    (filters.position === "ASSISTANT_PROFESSOR" ||
      filters.position === "ASSOCIATE_PROFESSOR" ||
      filters.position === "PROFESSOR")
  ) {
    const positionEnum = filters.position as Position;
    andClauses.push({
      OR: [{ appliedPosition: positionEnum }, { appliedPosition: null, vacancy: { position: positionEnum } }],
    });
  }

  if (filters.search) {
    const search = filters.search;
    andClauses.push({
      OR: [
        { referenceNo: { contains: search, mode: "insensitive" } },
        { currentRevision: { candidateName: { contains: search, mode: "insensitive" } } },
        {
          currentRevision: {
            qualifications: { some: { degree: { contains: search, mode: "insensitive" } } },
          },
        },
      ],
    });
  }

  return { AND: andClauses };
}

/** Oldest-first while clearing the queue (nothing goes stale); newest-first once it's a record. */
function advisoryOrderBy(tab: AdvisoryTab | undefined): Prisma.ApplicationOrderByWithRelationInput[] {
  return tab === "awaiting" ? [{ submittedAt: "asc" }] : [{ submittedAt: "desc" }];
}

/**
 * Applications in the advisor's scope (every HOD-reviewed applicant, every department), filtered
 * and searched like the HOD's own review list, with summary counts and the department list for the
 * filter form.
 */
export async function advisoryApplicationList(
  user: SessionUser,
  filters: AdvisoryListFilters = {},
  page = 1,
  size: number = DEFAULT_PAGE_SIZE,
  round: AdvisoryRound = 1,
) {
  const u = requirePermission(user, "advisory:review");
  const depts = advisorDepartments(u.grants);
  const baseScope: Prisma.ApplicationWhereInput =
    round === 2
      ? { AND: [advisoryApplicationScope(depts), round2Eligible] }
      : advisoryApplicationScope(depts);
  const where = advisoryWhere(u.id, depts, round, filters);

  const [total, awaiting, reviewed, filteredTotal, departmentRecords, assignedDepts] = await Promise.all([
    prisma.application.count({ where: baseScope }),
    prisma.application.count({ where: { AND: [baseScope, notYetReviewed(u.id, round)] } }),
    prisma.application.count({ where: { AND: [baseScope, alreadyReviewed(u.id, round)] } }),
    // Matches the department / position / search filters too, for correct pagination math.
    prisma.application.count({ where }),
    prisma.department.findMany({
      where: { applications: { some: baseScope } },
      select: { id: true, name: true, code: true },
      orderBy: { name: "asc" },
    }),
    // All departments the advisor is assigned to — shown even when no applications exist yet.
    prisma.department.findMany({
      where: { id: { in: depts } },
      select: { id: true, name: true, code: true },
      orderBy: { name: "asc" },
    }),
  ]);
  const pages = Math.max(1, Math.ceil(filteredTotal / size));
  const safePage = Math.min(page, pages);

  const apps = await prisma.application.findMany({
    where,
    orderBy: advisoryOrderBy(filters.tab),
    skip: (safePage - 1) * size,
    take: size,
    select: {
      id: true,
      referenceNo: true,
      status: true,
      appliedPosition: true,
      submittedAt: true,
      hodDecision: true,
      hodRating: true,
      vacancy: {
        select: {
          position: true,
          researchPositionTitle: true,
          department: { select: { id: true, name: true } },
          researchSpecialisation: { select: { name: true } },
        },
      },
      currentRevision: {
        select: {
          candidateName: true,
          phdStatus: true,
          totalExperienceMonths: true,
          journalCount: true,
          hIndex: true,
          qualifications: {
            where: { category: "COLLEGE" },
            orderBy: { sortOrder: "desc" },
            take: 1,
            select: { degree: true },
          },
        },
      },
      reviews: {
        where: { stage: roundStage(round), reviewerId: u.id },
        select: { recommendation: true, score: true, createdAt: true },
        take: 1,
      },
    },
  });

  return {
    apps: apps.map((a) => {
      const r = a.currentRevision;
      return {
        id: a.id,
        referenceNo: a.referenceNo,
        status: a.status,
        submittedAt: a.submittedAt,
        appliedPosition: a.appliedPosition ?? a.vacancy.position ?? null,
        departmentId: a.vacancy.department?.id ?? null,
        department: a.vacancy.department?.name ?? a.vacancy.researchSpecialisation?.name ?? "Research",
        hodDecision: a.hodDecision,
        hodRating: a.hodRating,
        candidateName: r?.candidateName ?? null,
        phdStatus: r?.phdStatus ?? null,
        degree: r?.qualifications[0]?.degree ?? null,
        experienceMonths: r?.totalExperienceMonths ?? null,
        journalCount: r?.journalCount ?? null,
        hIndex: r?.hIndex ?? null,
        myOpinion: a.reviews[0]
          ? {
              recommendation: a.reviews[0].recommendation,
              rating: a.reviews[0].score,
              recordedAt: a.reviews[0].createdAt,
            }
          : null,
      };
    }),
    departments: departmentRecords,
    assignedDepts,
    counts: { total, awaiting, reviewed },
    pagination: { page: safePage, size, total: filteredTotal, pages },
  };
}

/**
 * The same filtered, ordered id list as the list page, for "N of M in this queue" and the
 * previous / next buttons on the detail page. Kept in exact sync with advisoryApplicationList's
 * where clause and ordering.
 */
export async function advisoryQueueIds(
  user: SessionUser,
  filters: AdvisoryListFilters = {},
  round: AdvisoryRound = 1,
): Promise<string[]> {
  const u = requirePermission(user, "advisory:review");
  const depts = advisorDepartments(u.grants);
  const rows = await prisma.application.findMany({
    where: advisoryWhere(u.id, depts, round, filters),
    orderBy: advisoryOrderBy(filters.tab),
    take: 500,
    select: { id: true },
  });
  return rows.map((r) => r.id);
}

/** One application for the advisor: its HOD decision, (for round 2) the final decision, and her own opinion. */
export async function advisoryApplicationDetail(
  user: SessionUser,
  applicationId: string,
  round: AdvisoryRound = 1,
) {
  const u = requirePermission(user, "advisory:review");
  const depts = advisorDepartments(u.grants);
  const scope: Prisma.ApplicationWhereInput =
    round === 2
      ? { AND: [advisoryApplicationScope(depts), round2Eligible] }
      : advisoryApplicationScope(depts);
  const app = await prisma.application.findFirst({
    where: { AND: [{ id: applicationId }, scope] },
    select: {
      id: true,
      referenceNo: true,
      status: true,
      appliedPosition: true,
      submittedAt: true,
      hodDecision: true,
      hodRemarks: true,
      hodRating: true,
      hodDecidedAt: true,
      finalDecision: true,
      finalRemarks: true,
      finalDecidedAt: true,
      vacancy: {
        select: {
          title: true,
          position: true,
          researchPositionTitle: true,
          department: { select: { name: true, code: true } },
          researchSpecialisation: { select: { name: true } },
        },
      },
      reviews: {
        where: { stage: { in: ["ADVISORY", "ADVISORY_2"] }, reviewerId: user.id },
        select: { stage: true, recommendation: true, comments: true, score: true, createdAt: true },
      },
    },
  });
  if (!app) throw new NotFoundError("Application");
  const mine = (stage: ReviewStage) => app.reviews.find((r) => r.stage === stage);
  const round1 = mine("ADVISORY");
  const round2 = mine("ADVISORY_2");
  const toOpinion = (r: typeof round1) =>
    r
      ? { recommendation: r.recommendation, comments: r.comments, rating: r.score, recordedAt: r.createdAt }
      : null;
  return {
    id: app.id,
    referenceNo: app.referenceNo,
    status: app.status,
    submittedAt: app.submittedAt,
    appliedPosition: app.appliedPosition ?? app.vacancy.position ?? null,
    vacancyTitle: app.vacancy.title,
    department: app.vacancy.department?.name ?? app.vacancy.researchSpecialisation?.name ?? "Research",
    hod: {
      decision: app.hodDecision,
      remarks: app.hodRemarks,
      rating: app.hodRating,
      decidedAt: app.hodDecidedAt,
    },
    final: {
      decision: app.finalDecision,
      remarks: app.finalRemarks,
      decidedAt: app.finalDecidedAt,
    },
    round,
    myOpinion: toOpinion(round === 2 ? round2 : round1),
    myRound1Opinion: round === 2 ? toOpinion(round1) : null,
  };
}

/** Records or replaces the advisor's own opinion (round 1 or round 2) on an application in scope. */
export async function recordAdvisoryReview(
  user: SessionUser | null,
  applicationId: string,
  input: unknown,
  ip?: string,
  round: AdvisoryRound = 1,
) {
  const u = requirePermission(user, "advisory:review");
  const p = advisorySchema.safeParse(input);
  if (!p.success)
    throw new ValidationError("Please correct the highlighted fields", z.flattenError(p.error).fieldErrors);
  const depts = advisorDepartments(u.grants);
  const scope: Prisma.ApplicationWhereInput =
    round === 2
      ? { AND: [advisoryApplicationScope(depts), round2Eligible] }
      : advisoryApplicationScope(depts);
  const app = await prisma.application.findFirst({
    where: { AND: [{ id: applicationId }, scope] },
    select: { id: true },
  });
  if (!app) throw new NotFoundError("Application");
  const stage = roundStage(round);
  await prisma.$transaction(async (tx) => {
    const existing = await tx.review.findFirst({
      where: { applicationId: app.id, reviewerId: u.id, stage },
      select: { id: true },
    });
    if (existing) {
      await tx.review.update({
        where: { id: existing.id },
        data: {
          recommendation: p.data.recommendation,
          comments: p.data.comments,
          score: p.data.rating ?? null,
        },
      });
    } else {
      await tx.review.create({
        data: {
          applicationId: app.id,
          reviewerId: u.id,
          stage,
          recommendation: p.data.recommendation,
          comments: p.data.comments,
          score: p.data.rating ?? null,
        },
      });
    }
    await audit(
      {
        actorId: u.id,
        action: "application.advisory_review_recorded",
        entityType: "application",
        entityId: app.id,
        ip,
        metadata: { recommendation: p.data.recommendation, replaced: !!existing, round },
      },
      tx,
    );
  });
}

/** Advisory opinions on an application, for the recruitment office (Dean / Principal, HR). Read only. */
export async function advisoryOpinionsFor(applicationId: string) {
  const rows = await prisma.review.findMany({
    where: { applicationId, stage: { in: ["ADVISORY", "ADVISORY_2"] } },
    orderBy: { createdAt: "asc" },
    select: {
      stage: true,
      recommendation: true,
      score: true,
      comments: true,
      createdAt: true,
      reviewer: { select: { email: true, profile: { select: { fullName: true } } } },
    },
  });
  return rows.map((r) => ({
    advisor: r.reviewer.profile?.fullName ?? r.reviewer.email,
    round: r.stage === "ADVISORY_2" ? (2 as const) : (1 as const),
    recommendation: r.recommendation,
    rating: r.score,
    comments: r.comments,
    recordedAt: r.createdAt,
  }));
}

/** Every opinion this advisor has recorded, for her own CSV export (a report she can submit). */
export async function advisoryMyReviews(user: SessionUser) {
  const u = requirePermission(user, "advisory:review");
  const rows = await prisma.review.findMany({
    where: { stage: { in: ["ADVISORY", "ADVISORY_2"] }, reviewerId: u.id },
    orderBy: { createdAt: "desc" },
    select: {
      stage: true,
      recommendation: true,
      score: true,
      comments: true,
      createdAt: true,
      application: {
        select: {
          referenceNo: true,
          appliedPosition: true,
          status: true,
          hodDecision: true,
          hodRating: true,
          vacancy: {
            select: {
              position: true,
              department: { select: { name: true } },
              researchSpecialisation: { select: { name: true } },
            },
          },
          currentRevision: { select: { candidateName: true } },
        },
      },
    },
  });
  return rows.map((r) => ({
    referenceNo: r.application.referenceNo,
    candidateName: r.application.currentRevision?.candidateName ?? "",
    department:
      r.application.vacancy.department?.name ??
      r.application.vacancy.researchSpecialisation?.name ??
      "Research",
    appliedPosition: r.application.appliedPosition ?? r.application.vacancy.position ?? null,
    status: r.application.status,
    hodDecision: r.application.hodDecision,
    hodRating: r.application.hodRating,
    round: r.stage === "ADVISORY_2" ? (2 as const) : (1 as const),
    recommendation: r.recommendation,
    rating: r.score,
    comments: r.comments,
    recordedAt: r.createdAt,
  }));
}
