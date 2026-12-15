import type { NextRequest } from "next/server";
import { guardAuthRequest, handle, HttpError, readJson } from "@/lib/api";
import { INVALID_LOGIN, verifyPasswordLogin } from "@/lib/auth/credentials";
import { loadPublicUser, sessionCookie, signToken } from "@/lib/auth/session";
import { loginSchema, normalizeUsername } from "@/lib/auth/validation";
import { guardForm } from "@/lib/bot-guard";
import { clientIp, tooManyRequests } from "@/lib/http";
import { rateLimitDistributed } from "@/lib/rate-limit";

export const dynamic = "force-dynamic";

export const POST = handle(async (request: NextRequest) => {
  guardAuthRequest(request);

  const ipLimit = await rateLimitDistributed(`login:ip:${clientIp(request.headers)}`, 30, 60);
  if (!ipLimit.ok) throw new HttpError(tooManyRequests(ipLimit.retryAfter));

  const raw = await readJson(request);
  const guard = await guardForm(raw, { purpose: "auth", headers: request.headers });
  if (!guard.ok) throw new HttpError(guard.error);

  const parsed = loginSchema.safeParse(guard.body);
  if (!parsed.success) {
    throw new HttpError({ status: 400, code: "validation_failed", message: "Enter your username and password." });
  }

  // Slows guessing on one name; never locks the account.
  const nameLimit = await rateLimitDistributed(`login:user:${normalizeUsername(parsed.data.username)}`, 10, 15 * 60);
  if (!nameLimit.ok) throw new HttpError(tooManyRequests(nameLimit.retryAfter));

  const user = await verifyPasswordLogin(parsed.data.username, parsed.data.password);
  if (!user) throw new HttpError({ status: 401, code: "invalid_credentials", message: INVALID_LOGIN });

  const token = signToken(user);
  const found = await loadPublicUser(user.id);
  return Response.json({ user: found?.user, token }, { status: 200, headers: { "Set-Cookie": sessionCookie(token) } });
});
