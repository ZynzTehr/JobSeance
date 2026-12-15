import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { handle } from "@/lib/api";
import { rateLimit } from "@/lib/http";
import { hashRateLimitKey, rateLimitDistributed } from "@/lib/rate-limit";
import {
  authorizeUrl,
  finishOAuth,
  OAUTH_COOKIE,
  openOAuthState,
  pkceChallenge,
  sealOAuthState,
  startOAuth,
} from "@/lib/auth/oauth-flow";

const SECRET = "hardening-test-secret-0123456789abcdef";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("distributed Postgres rate limiter", () => {
  it("hashes keys with HMAC-SHA256 so raw IPs, usernames and emails never touch Postgres", async () => {
    const seenParams: unknown[] = [];
    const store = new Map<string, { count: number; resetAt: Date }>();
    const db = {
      $queryRaw: async (_strings: TemplateStringsArray, ...values: unknown[]) => {
        seenParams.push(...values);
        const [keyHash, resetDate, nowDate, cap] = values as [string, Date, Date, number];
        const prev = store.get(keyHash);
        const next = !prev || prev.resetAt <= nowDate
          ? { count: 1, resetAt: resetDate }
          : { count: Math.min(prev.count + 1, cap), resetAt: prev.resetAt };
        store.set(keyHash, next);
        return [next];
      },
    };

    const rawKey = "login:ip:203.0.113.42";
    const t0 = 1_700_000_000_000;
    expect(await rateLimitDistributed(rawKey, 2, 60, { now: t0, db: db as never, secret: SECRET })).toEqual({ ok: true });
    expect(await rateLimitDistributed(rawKey, 2, 60, { now: t0 + 1_000, db: db as never, secret: SECRET })).toEqual({ ok: true });
    expect(await rateLimitDistributed(rawKey, 2, 60, { now: t0 + 10_000, db: db as never, secret: SECRET })).toEqual({ ok: false, retryAfter: 50 });
    expect(await rateLimitDistributed(rawKey, 2, 60, { now: t0 + 60_000, db: db as never, secret: SECRET })).toEqual({ ok: true });

    const serialized = JSON.stringify(seenParams);
    expect(serialized).not.toContain("203.0.113.42");
    expect(serialized).toContain(hashRateLimitKey(rawKey, SECRET));
  });

  it("falls back to the bounded in-memory limiter if Postgres throws", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const brokenDb = {
      $queryRaw: async () => {
        throw new Error("connection lost");
      },
    };
    const key = `fallback:${Math.random()}`;
    expect(await rateLimitDistributed(key, 1, 60, { now: 2_000_000, db: brokenDb as never, secret: SECRET })).toEqual({ ok: true });
    expect(await rateLimitDistributed(key, 1, 60, { now: 2_000_100, db: brokenDb as never, secret: SECRET })).toEqual({ ok: false, retryAfter: 60 });
    expect(warn).toHaveBeenCalledWith("rate_limit_db_fallback");
  });

  it("in-memory fallback stays fast and bounded past 10,000 distinct keys", () => {
    const t0 = 5_000_000;
    const started = performance.now();
    for (let i = 0; i < 12_000; i++) {
      expect(rateLimit(`flood:${i}`, 10, 3600, t0 + 1).ok).toBe(true);
    }
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});

describe("native OAuth 2.0 + PKCE state handling", () => {
  const env = {
    OAUTH_COOKIE_SECRET: SECRET,
    GOOGLE_CLIENT_ID: "gid",
    GOOGLE_CALLBACK_URL: "https://job-seance.vercel.app/api/auth/google/callback",
    GITHUB_CLIENT_ID: "ghid",
    GITHUB_CALLBACK_URL: "https://job-seance.vercel.app/api/auth/github/callback",
  };

  it("seals and verifies state payloads, rejecting tampered, expired or cross-provider cookies", () => {
    const t0 = 1_800_000_000_000;
    const sealed = sealOAuthState({ provider: "google", state: "st-1", verifier: "ver-1", exp: t0 + 60_000 }, env);
    expect(openOAuthState(sealed, "google", t0 + 1_000, env)).toEqual({ provider: "google", state: "st-1", verifier: "ver-1", exp: t0 + 60_000 });
    expect(openOAuthState(sealed, "github", t0 + 1_000, env)).toBeNull();
    expect(openOAuthState(sealed, "google", t0 + 60_000, env)).toBeNull();
    expect(openOAuthState(`${sealed}x`, "google", t0 + 1_000, env)).toBeNull();
    expect(openOAuthState("bad-format", "google", t0 + 1_000, env)).toBeNull();
  });

  it("builds S256 PKCE challenges and provider authorize URLs", () => {
    // RFC 7636 Appendix B test vector.
    expect(pkceChallenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk")).toBe("E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
    const googleUrl = new URL(authorizeUrl("google", "s1", "c1", env));
    expect(googleUrl.origin + googleUrl.pathname).toBe("https://accounts.google.com/o/oauth2/v2/auth");
    expect(googleUrl.searchParams.get("code_challenge")).toBe("c1");
    expect(googleUrl.searchParams.get("code_challenge_method")).toBe("S256");
    expect(googleUrl.searchParams.get("state")).toBe("s1");

    const githubUrl = new URL(authorizeUrl("github", "s2", "c2", env));
    expect(githubUrl.origin + githubUrl.pathname).toBe("https://github.com/login/oauth/authorize");
    expect(githubUrl.searchParams.get("code_challenge")).toBe("c2");
    expect(githubUrl.searchParams.get("scope")).toBe("user:email");
  });

  describe("startOAuth and finishOAuth redirects", () => {
    beforeEach(() => {
      vi.stubEnv("OAUTH_COOKIE_SECRET", SECRET);
      vi.stubEnv("GOOGLE_CLIENT_ID", "gid");
      vi.stubEnv("GOOGLE_CALLBACK_URL", "http://localhost:3000/api/auth/google/callback");
    });

    it("sets an HttpOnly signed state cookie on start and rejects mismatched state on callback", async () => {
      const start = await startOAuth("google")();
      expect(start.status).toBe(302);
      const location = new URL(start.headers.get("location")!);
      const cookieHeader = start.headers.get("set-cookie") ?? "";
      expect(cookieHeader).toContain(`${OAUTH_COOKIE}=`);
      expect(cookieHeader).toContain("HttpOnly");
      expect(location.searchParams.get("code_challenge_method")).toBe("S256");

      const cookieValue = cookieHeader.split(";")[0].slice(`${OAUTH_COOKIE}=`.length);
      const badReq = new NextRequest("http://localhost:3000/api/auth/google/callback?code=abc&state=wrong", {
        headers: { cookie: `${OAUTH_COOKIE}=${cookieValue}` },
      });
      const failed = await finishOAuth("google")(badReq);
      expect(failed.status).toBe(302);
      expect(failed.headers.get("location")).toBe("/login?error=oauth_failed");
      expect(failed.headers.get("set-cookie")).toContain("Max-Age=0");
    });

    it("redirects to oauth_unavailable when the provider is not configured", async () => {
      vi.stubEnv("GITHUB_CLIENT_ID", "");
      const res = await startOAuth("github")();
      expect(res.status).toBe(302);
      expect(res.headers.get("location")).toBe("/login?error=oauth_unavailable");
    });
  });
});

describe("API error boundary (handle)", () => {
  it("converts unexpected errors into a safe JSON 500 without leaking driver details", async () => {
    const errLog = vi.spyOn(console, "error").mockImplementation(() => {});
    const route = handle(async () => {
      const err = Object.assign(new Error("password authentication failed for user neondb_owner on secret.neon.tech"), { code: "P1001" });
      throw err;
    });
    const res = await route();
    expect(res.status).toBe(500);
    const body = await res.json();
    expect(body).toEqual({ error: { code: "internal_error", message: "Something went wrong. Try again later." } });
    expect(JSON.stringify(errLog.mock.calls)).toContain("name=Error code=P1001");
    expect(JSON.stringify(errLog.mock.calls)).not.toContain("neondb_owner");
  });
});
