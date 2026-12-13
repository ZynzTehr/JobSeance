import type { NextRequest } from "next/server";
import { SESSION_COOKIE, userFromToken, type PublicUser } from "@/lib/auth/session";
import { checkRequest, errorBody, type ApiError } from "@/lib/http";

/**
 * Extracts our JWT from an App Router request.
 * When an Authorization header is present, only a Bearer token counts (cookie is ignored).
 */
function extractToken(request: NextRequest): string | undefined {
  const auth = request.headers.get("authorization");
  if (auth !== null) {
    const match = /^Bearer\s+(\S+)$/i.exec(auth.trim());
    return match?.[1];
  }
  return request.cookies.get(SESSION_COOKIE)?.value;
}

/** Resolves the signed-in user for App Router handlers via our own HS256 JWT. */
export async function requireUser(request: NextRequest): Promise<PublicUser | null> {
  return userFromToken(extractToken(request));
}

export function jsonError(e: ApiError): Response {
  const headers = e.retryAfter !== undefined ? { "Retry-After": String(e.retryAfter) } : undefined;
  return Response.json(errorBody(e), { status: e.status, headers });
}

export const unauthorized = () =>
  jsonError({ status: 401, code: "unauthorized", message: "Sign in to continue." });

/** For App Router writes: CSRF/content-type check, then the user. Returns a Response to send on failure. */
export async function requireUserForWrite(request: NextRequest): Promise<PublicUser | Response> {
  const problem = checkRequest(request.method, request.headers, "write");
  if (problem) return jsonError(problem);
  return (await requireUser(request)) ?? unauthorized();
}
