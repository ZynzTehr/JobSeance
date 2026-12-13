import type { NextRequest } from "next/server";
import { guardAuthRequest, handle, HttpError, readJson } from "@/lib/api";
import { FORGOT_MIN_MS, FORGOT_PER_EMAIL, FORGOT_REPLY, NOT_FOUND, requestPasswordReset } from "@/lib/auth/email-flows";
import { fieldErrors, forgotPasswordSchema } from "@/lib/auth/validation";
import { guardForm } from "@/lib/bot-guard";
import { getDb } from "@/lib/db";
import { emailEnabled } from "@/lib/email";
import { clientIp, tooManyRequests } from "@/lib/http";
import { rateLimitDistributed } from "@/lib/rate-limit";

export const dynamic = "force-dynamic";

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * POST /api/auth/forgot-password { email }: 202 with the same body whether or not an account
 * uses the address, has a password, or was already sent a link this hour. 404 while email is off.
 */
export const POST = handle(async (request: NextRequest) => {
  if (!emailEnabled()) throw new HttpError(NOT_FOUND);
  guardAuthRequest(request);

  const ipLimit = await rateLimitDistributed(`forgot:ip:${clientIp(request.headers)}`, 10, 60 * 60);
  if (!ipLimit.ok) throw new HttpError(tooManyRequests(ipLimit.retryAfter));

  const raw = await readJson(request);
  const guard = await guardForm(raw, { purpose: "reset", headers: request.headers });
  if (!guard.ok) throw new HttpError(guard.error);

  const parsed = forgotPasswordSchema.safeParse(guard.body);
  if (!parsed.success) {
    throw new HttpError({
      status: 400,
      code: "validation_failed",
      message: "Enter a valid email.",
      fields: fieldErrors(parsed.error),
    });
  }

  const { email } = parsed.data;
  const emailLimit = await rateLimitDistributed(`forgot:email:${email}`, FORGOT_PER_EMAIL.limit, FORGOT_PER_EMAIL.windowSec);
  await Promise.all([emailLimit.ok ? requestPasswordReset(getDb(), email) : Promise.resolve(), pause(FORGOT_MIN_MS)]);
  return Response.json(FORGOT_REPLY, { status: 202 });
});
