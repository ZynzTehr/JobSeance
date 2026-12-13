import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { NextRequest } from "next/server";
import { linkOAuthAccount, type LinkResult } from "@/lib/auth/oauth";
import { appUrl, oauthEnabled, sessionCookie, signToken } from "@/lib/auth/session";

// Native OAuth 2.0 Authorization Code + PKCE (S256) flow for Google and GitHub.
// Replaces passport-google-oauth20, passport-github2 and cookie-session with plain
// Web fetch and a single HMAC-SHA256 signed HttpOnly cookie for state + PKCE verifier.

export type OAuthProvider = "google" | "github";
export type OAuthOutcome = LinkResult | { ok: false; code: "oauth_no_email" };

export const OAUTH_COOKIE = "jobseance_oauth";
export const OAUTH_COOKIE_TTL_SEC = 10 * 60;
const OAUTH_FETCH_TIMEOUT_MS = 10_000;

export type OAuthStatePayload = {
  provider: OAuthProvider;
  state: string;
  verifier: string;
  exp: number;
};

function oauthCookieSecret(env: Readonly<Record<string, string | undefined>> = process.env): string {
  const secret = env.OAUTH_COOKIE_SECRET ?? "";
  if (Buffer.byteLength(secret, "utf8") < 32) {
    throw new Error("OAUTH_COOKIE_SECRET must be at least 32 bytes.");
  }
  return secret;
}

function signPayload(encoded: string, secret: string): string {
  return createHmac("sha256", secret).update(encoded, "utf8").digest("base64url");
}

export function sealOAuthState(payload: OAuthStatePayload, env: Readonly<Record<string, string | undefined>> = process.env): string {
  const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  return `${encoded}.${signPayload(encoded, oauthCookieSecret(env))}`;
}

export function openOAuthState(
  raw: string | undefined,
  expectedProvider: OAuthProvider,
  now = Date.now(),
  env: Readonly<Record<string, string | undefined>> = process.env,
): OAuthStatePayload | null {
  if (!raw || raw.length > 2048) return null;
  const parts = raw.split(".");
  if (parts.length !== 2) return null;
  const [encoded, sig] = parts;
  if (!encoded || !sig) return null;

  const expectedSig = signPayload(encoded, oauthCookieSecret(env));
  const a = Buffer.from(sig, "utf8");
  const b = Buffer.from(expectedSig, "utf8");
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const p = parsed as Partial<OAuthStatePayload>;
  if (
    p.provider !== expectedProvider ||
    typeof p.state !== "string" ||
    typeof p.verifier !== "string" ||
    typeof p.exp !== "number" ||
    p.exp <= now
  ) {
    return null;
  }
  return { provider: p.provider, state: p.state, verifier: p.verifier, exp: p.exp };
}

export function pkceChallenge(verifier: string): string {
  return createHash("sha256").update(verifier, "utf8").digest("base64url");
}

function oauthCookieHeader(value: string, maxAge: number): string {
  const parts = [`${OAUTH_COOKIE}=${value}`, "Path=/api/auth", "HttpOnly", "SameSite=Lax", `Max-Age=${maxAge}`];
  if (appUrl().startsWith("https://")) parts.push("Secure");
  return parts.join("; ");
}

const clearedOAuthCookie = () => oauthCookieHeader("", 0);
const loginRedirect = (code: string) => `/login?error=${encodeURIComponent(code)}`;

function redirectResponse(location: string, cookies: string[] = []): Response {
  const headers = new Headers({ Location: location });
  for (const c of cookies) headers.append("Set-Cookie", c);
  return new Response(null, { status: 302, headers });
}

export function authorizeUrl(provider: OAuthProvider, state: string, challenge: string, env: Readonly<Record<string, string | undefined>> = process.env): string {
  if (provider === "google") {
    const params = new URLSearchParams({
      client_id: env.GOOGLE_CLIENT_ID ?? "",
      redirect_uri: env.GOOGLE_CALLBACK_URL ?? "",
      response_type: "code",
      scope: "openid email profile",
      state,
      code_challenge: challenge,
      code_challenge_method: "S256",
    });
    return `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`;
  }
  const params = new URLSearchParams({
    client_id: env.GITHUB_CLIENT_ID ?? "",
    redirect_uri: env.GITHUB_CALLBACK_URL ?? "",
    scope: "user:email",
    state,
    code_challenge: challenge,
    code_challenge_method: "S256",
  });
  return `https://github.com/login/oauth/authorize?${params.toString()}`;
}

async function exchangeGoogle(code: string, verifier: string, fetchImpl: typeof fetch): Promise<OAuthOutcome> {
  const tokenRes = await fetchImpl("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body: new URLSearchParams({
      client_id: process.env.GOOGLE_CLIENT_ID ?? "",
      client_secret: process.env.GOOGLE_CLIENT_SECRET ?? "",
      code,
      code_verifier: verifier,
      redirect_uri: process.env.GOOGLE_CALLBACK_URL ?? "",
      grant_type: "authorization_code",
    }),
    signal: AbortSignal.timeout(OAUTH_FETCH_TIMEOUT_MS),
    cache: "no-store",
  });
  if (!tokenRes.ok) throw new Error(`google_token_${tokenRes.status}`);
  const tokenData = (await tokenRes.json()) as { access_token?: unknown };
  if (typeof tokenData.access_token !== "string" || !tokenData.access_token) throw new Error("google_no_token");

  const profileRes = await fetchImpl("https://openidconnect.googleapis.com/v1/userinfo", {
    headers: { authorization: `Bearer ${tokenData.access_token}`, accept: "application/json" },
    signal: AbortSignal.timeout(OAUTH_FETCH_TIMEOUT_MS),
    cache: "no-store",
  });
  if (!profileRes.ok) throw new Error(`google_userinfo_${profileRes.status}`);
  const profile = (await profileRes.json()) as { sub?: unknown; email?: unknown; email_verified?: unknown; name?: unknown };
  if (typeof profile.sub !== "string" || !profile.sub || typeof profile.email !== "string" || !profile.email) {
    return { ok: false, code: "oauth_failed" };
  }
  return linkOAuthAccount({
    provider: "GOOGLE",
    providerAccountId: profile.sub,
    email: profile.email,
    emailVerified: profile.email_verified === true || profile.email_verified === "true",
    name: typeof profile.name === "string" && profile.name.trim() ? profile.name.trim() : null,
  });
}

type GitHubEmail = { email?: unknown; primary?: unknown; verified?: unknown };

async function exchangeGitHub(code: string, verifier: string, fetchImpl: typeof fetch): Promise<OAuthOutcome> {
  const tokenRes = await fetchImpl("https://github.com/login/oauth/access_token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body: new URLSearchParams({
      client_id: process.env.GITHUB_CLIENT_ID ?? "",
      client_secret: process.env.GITHUB_CLIENT_SECRET ?? "",
      code,
      code_verifier: verifier,
      redirect_uri: process.env.GITHUB_CALLBACK_URL ?? "",
    }),
    signal: AbortSignal.timeout(OAUTH_FETCH_TIMEOUT_MS),
    cache: "no-store",
  });
  if (!tokenRes.ok) throw new Error(`github_token_${tokenRes.status}`);
  const tokenData = (await tokenRes.json()) as { access_token?: unknown };
  if (typeof tokenData.access_token !== "string" || !tokenData.access_token) throw new Error("github_no_token");

  const apiHeaders = {
    authorization: `Bearer ${tokenData.access_token}`,
    accept: "application/vnd.github+json",
    "user-agent": "JobSeance/0.1",
  };
  const [userRes, emailsRes] = await Promise.all([
    fetchImpl("https://api.github.com/user", { headers: apiHeaders, signal: AbortSignal.timeout(OAUTH_FETCH_TIMEOUT_MS), cache: "no-store" }),
    fetchImpl("https://api.github.com/user/emails", { headers: apiHeaders, signal: AbortSignal.timeout(OAUTH_FETCH_TIMEOUT_MS), cache: "no-store" }),
  ]);
  if (!userRes.ok || !emailsRes.ok) throw new Error(`github_profile_${userRes.status}_${emailsRes.status}`);

  const user = (await userRes.json()) as { id?: unknown; name?: unknown; login?: unknown };
  const emails = (await emailsRes.json()) as unknown;
  if ((typeof user.id !== "number" && typeof user.id !== "string") || !Array.isArray(emails)) {
    return { ok: false, code: "oauth_failed" };
  }
  const primary = (emails as GitHubEmail[]).find((e) => e.primary === true && e.verified === true && typeof e.email === "string");
  if (!primary || typeof primary.email !== "string") return { ok: false, code: "oauth_no_email" };

  const displayName =
    typeof user.name === "string" && user.name.trim()
      ? user.name.trim()
      : typeof user.login === "string" && user.login.trim()
        ? user.login.trim()
        : null;

  return linkOAuthAccount({
    provider: "GITHUB",
    providerAccountId: String(user.id),
    email: primary.email,
    emailVerified: true,
    name: displayName,
  });
}

function sameState(a: string, b: string): boolean {
  const ab = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

/** GET /api/auth/<provider>: sets a signed state+PKCE cookie and redirects to the provider. */
export function startOAuth(provider: OAuthProvider) {
  return async (): Promise<Response> => {
    if (!oauthEnabled(provider)) return redirectResponse(loginRedirect("oauth_unavailable"));
    const state = randomBytes(24).toString("base64url");
    const verifier = randomBytes(32).toString("base64url");
    const sealed = sealOAuthState({ provider, state, verifier, exp: Date.now() + OAUTH_COOKIE_TTL_SEC * 1000 });
    return redirectResponse(authorizeUrl(provider, state, pkceChallenge(verifier)), [oauthCookieHeader(sealed, OAUTH_COOKIE_TTL_SEC)]);
  };
}

/** GET /api/auth/<provider>/callback: verifies state + PKCE, links/creates user, sets JWT cookie. */
export function finishOAuth(provider: OAuthProvider, fetchImpl: typeof fetch = fetch) {
  return async (request: NextRequest): Promise<Response> => {
    if (!oauthEnabled(provider)) return redirectResponse(loginRedirect("oauth_unavailable"), [clearedOAuthCookie()]);

    const code = request.nextUrl.searchParams.get("code");
    const state = request.nextUrl.searchParams.get("state");
    const oauthError = request.nextUrl.searchParams.get("error");
    const saved = openOAuthState(request.cookies.get(OAUTH_COOKIE)?.value, provider);

    if (oauthError || !code || !state || !saved || !sameState(state, saved.state)) {
      return redirectResponse(loginRedirect("oauth_failed"), [clearedOAuthCookie()]);
    }

    try {
      const outcome =
        provider === "google"
          ? await exchangeGoogle(code, saved.verifier, fetchImpl)
          : await exchangeGitHub(code, saved.verifier, fetchImpl);
      if (!outcome.ok) return redirectResponse(loginRedirect(outcome.code), [clearedOAuthCookie()]);
      return redirectResponse("/scan", [clearedOAuthCookie(), sessionCookie(signToken(outcome.user))]);
    } catch (error) {
      console.error(`oauth ${provider} callback failed`, error instanceof Error ? error.name : "error");
      return redirectResponse(loginRedirect("oauth_failed"), [clearedOAuthCookie()]);
    }
  };
}
