import type { Ats, Company } from "@/app/generated/prisma/client";
import { getDb } from "@/lib/db";
import { SEARCH_ATS } from "@/lib/lookups/job-url";
import { boardRef, cachedBoardTotal, getCompanyPostings, POSTINGS_TTL_MS, type CompanyPostings } from "@/lib/lookups/postings";
import { aggregate, type AggregateRow, type CommunityAggregate } from "@/lib/reports";

// Data for /companies and /companies/[slug]. Facts and community counts only:
// never a ghost or scam band next to a company name.

export type OpenRoles = { count: number | null; fetchedAt: Date | null; stale: boolean; source: CompanyPostings["source"] | null };

/** A real company without a job board we read (Apple, Meta, Microsoft): its open roles can't be counted. */
export const noBoardWeRead = (c: { ats: Ats; isFictional: boolean }) => c.ats === "NONE" && !c.isFictional;

/** What to call such a company's hiring site: its admin-allowlisted careers hosts, if any. */
export const ownSiteLabel = (careersHosts: string[]) => (careersHosts.length ? "Own careers site" : "No board we read");

const BOARD_TIMEOUT_MS = 4000;

/** Live postings with a real AbortSignal deadline, so a slow job board is aborted rather than left dangling. */
export async function postingsWithin(
  slug: string,
  ms = BOARD_TIMEOUT_MS,
  company?: Company,
): Promise<CompanyPostings | null | "unavailable"> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  try {
    return await getCompanyPostings(slug, { signal: controller.signal, company }).catch(() => "unavailable" as const);
  } finally {
    clearTimeout(timer);
  }
}

export const openRoles = (p: CompanyPostings | null | "unavailable"): OpenRoles =>
  !p || p === "unavailable"
    ? { count: null, fetchedAt: null, stale: false, source: null }
    : {
        // Search systems list only the newest page, so use their own total (null when unknown).
        count: p.partial ? (p.total ?? null) : p.postings.filter((x) => x.state === "LIVE").length,
        fetchedAt: p.fetchedAt,
        stale: p.stale,
        source: p.source,
      };

export type CompanyCard = {
  slug: string;
  name: string;
  ats: Ats;
  atsBoard: string | null;
  isFictional: boolean;
  officialDomains: string[];
  careersHosts: string[];
  roles: OpenRoles;
  community: CommunityAggregate;
};

/**
 * Directory cards read purely from Postgres (3 queries total, zero outbound ATS traffic).
 * The daily sweep and individual /companies/[slug] visits keep the Posting table fresh.
 */
export async function companyCards(now = new Date()): Promise<CompanyCard[]> {
  const db = getDb();
  const [companies, postingStats, rows] = await Promise.all([
    db.company.findMany({ orderBy: [{ isFictional: "asc" }, { name: "asc" }] }),
    db.posting.groupBy({
      by: ["companyId", "state"],
      _count: { _all: true },
      _max: { fetchedAt: true },
    }),
    db.outcomeReport.findMany({
      where: { visibility: "VISIBLE" },
      select: { companyId: true, userId: true, outcome: true, stageReached: true, appliedAt: true, lastInterviewAt: true },
    }),
  ]);

  const byCompany = new Map<string, AggregateRow[]>();
  for (const { companyId, ...row } of rows) {
    let list = byCompany.get(companyId);
    if (!list) {
      list = [];
      byCompany.set(companyId, list);
    }
    list.push(row);
  }

  const statsByCompany = new Map<string, { live: number; fetchedAt: Date | null }>();
  for (const s of postingStats) {
    const prev = statsByCompany.get(s.companyId) ?? { live: 0, fetchedAt: null };
    if (s.state === "LIVE") prev.live += s._count._all;
    if (s._max.fetchedAt && (!prev.fetchedAt || s._max.fetchedAt > prev.fetchedAt)) prev.fetchedAt = s._max.fetchedAt;
    statsByCompany.set(s.companyId, prev);
  }

  return companies.map((c) => {
    const ref = boardRef(c);
    const stat = statsByCompany.get(c.id);
    const fetchedAt = stat?.fetchedAt ?? null;
    let roles: OpenRoles;
    if (!ref) {
      roles = { count: stat?.live ?? 0, fetchedAt, stale: false, source: "stored" };
    } else if (SEARCH_ATS.has(ref.ats)) {
      const total = cachedBoardTotal(ref);
      const stale = !fetchedAt || now.getTime() - fetchedAt.getTime() >= POSTINGS_TTL_MS;
      roles = { count: total, fetchedAt, stale, source: fetchedAt ? "cache" : null };
    } else {
      const stale = !fetchedAt || now.getTime() - fetchedAt.getTime() >= POSTINGS_TTL_MS;
      roles = { count: fetchedAt ? (stat?.live ?? 0) : null, fetchedAt, stale, source: fetchedAt ? "cache" : null };
    }
    return {
      slug: c.slug,
      name: c.name,
      ats: c.ats,
      atsBoard: c.atsBoard,
      isFictional: c.isFictional,
      officialDomains: c.officialDomains,
      careersHosts: c.careersHosts,
      roles,
      community: aggregate(byCompany.get(c.id) ?? [], now),
    };
  });
}

/** Public board URL for a company's ATS board token. */
export function boardUrl(ats: Ats, board: string | null, host: string | null = null): string | null {
  if (!board) return null;
  if (ats === "GREENHOUSE") return `https://job-boards.greenhouse.io/${board}`;
  if (ats === "LEVER") return `https://jobs.lever.co/${board}`;
  if (ats === "ASHBY") return `https://jobs.ashbyhq.com/${board}`;
  if (ats === "WORKDAY" && host) return `https://${host}/${board.split("/")[1] ?? ""}`;
  if (ats === "SMARTRECRUITERS") return `https://jobs.smartrecruiters.com/${board}`;
  if (ats === "WORKABLE") return `https://apply.workable.com/${board}`;
  if (ats === "RECRUITEE") return `https://${board}.recruitee.com`;
  if (ats === "AMAZON") return "https://www.amazon.jobs";
  return null;
}
