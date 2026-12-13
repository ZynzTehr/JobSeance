import type { NextRequest } from "next/server";
import { guardAuthRequest, handle } from "@/lib/api";
import { clearedSessionCookie } from "@/lib/auth/session";

export const dynamic = "force-dynamic";

/** POST /api/auth/logout: clears the cookie. "Log out everywhere" is /api/v1/me/logout-all. */
export const POST = handle(async (request: NextRequest) => {
  guardAuthRequest(request);
  return new Response(null, { status: 204, headers: { "Set-Cookie": clearedSessionCookie() } });
});
