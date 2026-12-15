import type { getDb } from "@/lib/db";
import { fetchBoardList } from "@/lib/lookups/boards";
import { UpstreamError } from "@/lib/lookups/fetch";
import { boardRef, syncBoard } from "@/lib/lookups/postings";

// Daily board sweep (vercel.json → GET /api/v1/cron/sweep). Refreshes listed companies'
// boards in staleness order (least-recently-fetched first) with bounded concurrency and a
// time budget, so growing the directory won't hit Vercel's 300 s hard kill or starve later
// companies alphabetically.

type Db = Pick<ReturnType<typeof getDb>, "company" | "posting" | "$transaction">;

export type SweepCounts = {
  boards: number;
  synced: number;
  failed: number;
  skipped: number;
  added: number;
  relisted: number;
  removed: number;
};

/** Real companies with a board we read; fictional companies keep whatever the seed stored. */
export const SWEEP_COMPANIES = { isFictional: false, ats: { not: "NONE" as const }, atsBoard: { not: null } };

/** Nobody is waiting on a sweep, so a big board (Palantir's Lever feed is 6 MB) gets longer than a check's 5 s. */
export const SWEEP_TIMEOUT_MS = 25_000;
export const SWEEP_CONCURRENCY = 4;
/** Stop starting new boards after 240 s so the 300 s route finishes cleanly instead of getting killed mid-sync. */
export const SWEEP_BUDGET_MS = 240_000;

export type SweepOptions = {
  concurrency?: number;
  budgetMs?: number;
  elapsedMs?: () => number;
};

function failureReason(error: unknown): string {
  if (error instanceof UpstreamError) return error.status ? `${error.kind}:${error.status}` : error.kind;
  const name = error instanceof Error ? error.name : "Error";
  const code = typeof (error as { code?: unknown } | null)?.code === "string" ? (error as { code: string }).code : "";
  return code ? `${name}:${code}` : name;
}

/** Refetches and syncs boards stalest-first with bounded concurrency. A failing board only costs its own slot. */
export async function runSweep(
  db: Db,
  now = new Date(),
  fetchList: typeof fetchBoardList = fetchBoardList,
  opts: SweepOptions = {},
): Promise<SweepCounts> {
  const started = Date.now();
  const elapsed = opts.elapsedMs ?? (() => Date.now() - started);
  const concurrency = Math.max(1, opts.concurrency ?? SWEEP_CONCURRENCY);
  const budgetMs = opts.budgetMs ?? SWEEP_BUDGET_MS;

  const companies = await db.company.findMany({ where: SWEEP_COMPANIES, orderBy: { slug: "asc" } });
  const lastFetched = new Map<string, number>();
  if (typeof db.posting.groupBy === "function") {
    const grouped = await db.posting.groupBy({ by: ["companyId"], _max: { fetchedAt: true } });
    for (const row of grouped) {
      if (row._max.fetchedAt) lastFetched.set(row.companyId, row._max.fetchedAt.getTime());
    }
  }

  // Stalest (or never-swept) boards go first so any board skipped on a tight run leads the next sweep.
  const ordered = [...companies].sort((a, b) => {
    const at = lastFetched.get(a.id) ?? -Infinity;
    const bt = lastFetched.get(b.id) ?? -Infinity;
    return at !== bt ? at - bt : a.slug.localeCompare(b.slug);
  });

  const queue = ordered.flatMap((company) => {
    const ref = boardRef(company);
    return ref ? [{ company, ref }] : [];
  });

  const counts: SweepCounts = { boards: queue.length, synced: 0, failed: 0, skipped: 0, added: 0, relisted: 0, removed: 0 };
  let cursor = 0;

  async function worker() {
    while (true) {
      const i = cursor;
      cursor += 1;
      if (i >= queue.length) return;
      if (elapsed() >= budgetMs) {
        counts.skipped += 1;
        continue;
      }
      const { company, ref } = queue[i];
      try {
        const list = await fetchList(ref, { timeoutMs: SWEEP_TIMEOUT_MS });
        const existing = await db.posting.findMany({ where: { ats: ref.ats, board: ref.board }, select: { externalId: true } });
        const synced = await syncBoard(company, ref, list.jobs, existing, now, list.partial, db);
        counts.synced += 1;
        counts.added += synced.added;
        counts.relisted += synced.relisted;
        counts.removed += synced.removed;
      } catch (error) {
        counts.failed += 1;
        // Never log company names, board tokens or hosts; only the ATS kind and error class/status.
        console.warn(`sweep_board_failed ats=${ref.ats} reason=${failureReason(error)}`);
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, Math.max(1, queue.length)) }, () => worker()));
  return counts;
}
