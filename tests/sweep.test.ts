import { describe, expect, it, vi } from "vitest";
import { SYNC_CHUNK_SIZE, syncBoard } from "@/lib/lookups/postings";
import { UpstreamError } from "@/lib/lookups/fetch";
import { runSweep, SWEEP_COMPANIES, SWEEP_TIMEOUT_MS } from "@/lib/lookups/sweep";

// The daily board sweep and the repost history it maintains, against a fake Prisma client.

const NOW = new Date("2026-10-28T10:30:00Z");

type Op = { op: string; args: { where?: Record<string, unknown>; data?: Record<string, unknown> | unknown[] } };

// Records every write; $transaction answers each with a count read off its shape.
function fakeDb(
  companies: object[],
  existing: Record<string, { externalId: string }[]> = {},
  fetchedByCompany: Record<string, Date> = {},
) {
  const ops: Op[] = [];
  const calls: { op: string; args: unknown }[] = [];
  const write = (op: string) => (args: Op["args"]) => (ops.push({ op, args }), { op, args });
  const db = {
    company: { findMany: async (args: unknown) => (calls.push({ op: "company.findMany", args }), companies) },
    posting: {
      groupBy: async () =>
        Object.entries(fetchedByCompany).map(([companyId, fetchedAt]) => ({ companyId, _max: { fetchedAt } })),
      findMany: async ({ where }: { where: { ats: string; board: string } }) => existing[`${where.ats}:${where.board}`] ?? [],
      createMany: write("createMany"),
      updateMany: write("updateMany"),
    },
    $transaction: async (list: Op[]) =>
      list.map(({ args: { data = {} } }) => ({
        count: Array.isArray(data) ? data.length : "relistedCount" in data ? 2 : "removedAt" in data ? 1 : 0,
      })),
  };
  return { db: db as never, ops, calls };
}

const job = (externalId: string) => ({ externalId, title: "Engineer", location: null, url: "https://x", postedAt: null, internalJobId: null, description: null });
const discord = { id: "c1", slug: "discord", ats: "GREENHOUSE", atsBoard: "discord", atsHost: null, isFictional: false };
const nvidia = { id: "c2", slug: "nvidia", ats: "WORKDAY", atsBoard: "nvidia/Site", atsHost: "nvidia.wd5.myworkdayjobs.com", isFictional: false };
const down = { id: "c3", slug: "down", ats: "LEVER", atsBoard: "down", atsHost: null, isFictional: false };

describe("daily board sweep", () => {
  it("refreshes every real board, logs only safe diagnostics on failure and keeps going", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { db, ops, calls } = fakeDb(
      [discord, down, nvidia],
      { "GREENHOUSE:discord": [{ externalId: "old" }] },
    );
    const fetched: string[] = [];
    const fetchList = async (ref: { ats: string; board: string; host?: string }, opts?: { timeoutMs?: number }) => {
      fetched.push(`${ref.ats}:${ref.board}${ref.host ? `@${ref.host}` : ""} ${opts?.timeoutMs}ms`);
      if (ref.board === "down") throw new UpstreamError("bad_status", 503);
      return { jobs: [job("j1")], total: 1, partial: ref.ats === "WORKDAY" };
    };
    const counts = await runSweep(db, NOW, fetchList as never, { concurrency: 1 });
    expect(SWEEP_COMPANIES).toEqual({ isFictional: false, ats: { not: "NONE" }, atsBoard: { not: null } });
    expect(calls[0]).toEqual({ op: "company.findMany", args: { where: SWEEP_COMPANIES, orderBy: { slug: "asc" } } });
    // A sweep waits longer than a check does: a 6 MB board must not fail every day.
    expect(SWEEP_TIMEOUT_MS).toBeGreaterThan(5000);
    expect(fetched).toEqual([`GREENHOUSE:discord ${SWEEP_TIMEOUT_MS}ms`, `LEVER:down ${SWEEP_TIMEOUT_MS}ms`, `WORKDAY:nvidia/Site@nvidia.wd5.myworkdayjobs.com ${SWEEP_TIMEOUT_MS}ms`]);
    expect(counts).toEqual({ boards: 3, synced: 2, failed: 1, skipped: 0, added: 2, relisted: 4, removed: 1 });
    // The Workday board is a search page: nothing on it is marked removed.
    const removed = ops.filter((o) => o.op === "updateMany" && o.args.data && "removedAt" in o.args.data);
    expect(removed.map((o) => o.args.where?.board)).toEqual(["discord"]);
    // Logs ATS + status only; never the board name or host.
    expect(warn).toHaveBeenCalledWith("sweep_board_failed ats=LEVER reason=bad_status:503");
    warn.mockRestore();
  });

  it("sweeps stalest and never-swept boards first and stops cleanly when budget expires", async () => {
    const { db } = fakeDb(
      [discord, down, nvidia],
      {},
      {
        c1: new Date("2026-10-28T09:00:00Z"), // newest
        c2: new Date("2026-10-27T09:00:00Z"), // older; c3 (down) has never been swept
      },
    );
    const order: string[] = [];
    let calls = 0;
    const counts = await runSweep(
      db,
      NOW,
      (async (ref: { board: string }) => {
        order.push(ref.board);
        return { jobs: [job("j1")], total: 1, partial: false };
      }) as never,
      {
        concurrency: 1,
        budgetMs: 100,
        elapsedMs: () => {
          calls += 1;
          return calls <= 2 ? 10 : 150; // allow first two boards, skip the third
        },
      },
    );
    expect(order).toEqual(["down", "nvidia/Site"]);
    expect(counts).toMatchObject({ boards: 3, synced: 2, failed: 0, skipped: 1 });
  });
});

describe("repost history on a board sync", () => {
  it("counts a job back after it was removed, and stamps removed jobs with indexed IN lookups", async () => {
    const { db, ops } = fakeDb([]);
    const r = await syncBoard({ id: "c1" }, { ats: "GREENHOUSE", board: "discord" }, [job("j1")], [{ externalId: "old" }], NOW, false, db);
    expect(r).toEqual({ added: 1, relisted: 2, removed: 1 });
    const updates = ops.filter((o) => o.op === "updateMany").map((o) => o.args);
    expect(updates).toEqual([
      { where: { ats: "GREENHOUSE", board: "discord", externalId: { in: ["j1"] }, state: { not: "LIVE" } }, data: { relistedCount: { increment: 1 } } },
      { where: { ats: "GREENHOUSE", board: "discord", externalId: { in: ["j1"] } }, data: { state: "LIVE", lastSeenAt: NOW, fetchedAt: NOW } },
      { where: { ats: "GREENHOUSE", board: "discord", state: "LIVE", externalId: { in: ["old"] } }, data: { removedAt: NOW } },
      { where: { ats: "GREENHOUSE", board: "discord", externalId: { in: ["old"] } }, data: { state: "NOT_FOUND", fetchedAt: NOW } },
    ]);
  });

  it("chunks large boards instead of sending giant parameter arrays", async () => {
    const { db, ops } = fakeDb([]);
    const jobs = Array.from({ length: SYNC_CHUNK_SIZE + 5 }, (_, i) => job(`j${i}`));
    const r = await syncBoard({ id: "c1" }, { ats: "GREENHOUSE", board: "big" }, jobs, [], NOW, false, db);
    expect(r.added).toBe(SYNC_CHUNK_SIZE + 5);
    const creates = ops.filter((o) => o.op === "createMany");
    expect(creates).toHaveLength(2);
    expect((creates[0].args.data as unknown[]).length).toBe(SYNC_CHUNK_SIZE);
    expect((creates[1].args.data as unknown[]).length).toBe(5);
  });

  it("a search system's newest page never stamps a removal", async () => {
    const { db, ops } = fakeDb([]);
    const r = await syncBoard({ id: "c1" }, { ats: "WORKDAY", board: "n/s", host: "n.wd5.myworkdayjobs.com" }, [job("j1")], [{ externalId: "old" }], NOW, true, db);
    expect(r.removed).toBe(0);
    expect(ops.filter((o) => o.op === "updateMany").some((o) => o.args.data && "removedAt" in o.args.data)).toBe(false);
  });
});
