import { createHmac } from "node:crypto";
import { getDb } from "@/lib/db";
import { rateLimit, type RateLimitResult } from "@/lib/http";

// Distributed fixed-window rate limiter backed by Neon Postgres (RateLimit table).
// Keys are hashed with a domain-separated HMAC-SHA256 before leaving memory, so raw
// IP addresses, usernames and email addresses are never stored in Postgres. Falls back
// to the bounded in-memory limiter in unit tests or if the database is unreachable.

export type RateLimitDb = Pick<ReturnType<typeof getDb>, "$queryRaw">;

const FALLBACK_KEY = "jobseance-dev-rate-limit-fallback";

function hmacKey(secret?: string): Buffer {
  const base = secret ?? process.env.JWT_SECRET ?? FALLBACK_KEY;
  return createHmac("sha256", base).update("jobseance/rate-limit/v1").digest();
}

/** One-way keyed digest of a bucket key (64 hex chars). */
export function hashRateLimitKey(key: string, secret?: string): string {
  return createHmac("sha256", hmacKey(secret)).update(key, "utf8").digest("hex");
}

export type RateLimitOptions = {
  now?: number;
  db?: RateLimitDb;
  secret?: string;
};

/**
 * Atomic fixed-window counter in Postgres. One round trip via INSERT ... ON CONFLICT DO UPDATE.
 * Uses the in-memory limiter under Vitest (unless an explicit db is passed) or if Postgres fails.
 */
export async function rateLimitDistributed(
  key: string,
  limit: number,
  windowSec: number,
  opts: RateLimitOptions = {},
): Promise<RateLimitResult> {
  const now = opts.now ?? Date.now();
  if (!opts.db && (process.env.VITEST || !process.env.DATABASE_URL)) {
    return rateLimit(key, limit, windowSec, now);
  }
  let db: RateLimitDb;
  try {
    db = opts.db ?? getDb();
  } catch {
    return rateLimit(key, limit, windowSec, now);
  }
  if (typeof db.$queryRaw !== "function") {
    return rateLimit(key, limit, windowSec, now);
  }

  const keyHash = hashRateLimitKey(key, opts.secret);
  const nowDate = new Date(now);
  const resetDate = new Date(now + windowSec * 1000);
  const cap = limit + 1;

  try {
    const rows = await db.$queryRaw<{ count: number; resetAt: Date }[]>`
      INSERT INTO "RateLimit" ("keyHash", "count", "resetAt")
      VALUES (${keyHash}, 1, ${resetDate})
      ON CONFLICT ("keyHash") DO UPDATE SET
        "count" = CASE WHEN "RateLimit"."resetAt" <= ${nowDate} THEN 1 ELSE LEAST("RateLimit"."count" + 1, ${cap}) END,
        "resetAt" = CASE WHEN "RateLimit"."resetAt" <= ${nowDate} THEN ${resetDate} ELSE "RateLimit"."resetAt" END
      RETURNING "count", "resetAt"
    `;
    const row = rows[0];
    if (!row) return rateLimit(key, limit, windowSec, now);
    if (Number(row.count) > limit) {
      const resetMs = row.resetAt instanceof Date ? row.resetAt.getTime() : new Date(row.resetAt).getTime();
      return { ok: false, retryAfter: Math.max(1, Math.ceil((resetMs - now) / 1000)) };
    }
    return { ok: true };
  } catch {
    console.warn("rate_limit_db_fallback");
    return rateLimit(key, limit, windowSec, now);
  }
}
