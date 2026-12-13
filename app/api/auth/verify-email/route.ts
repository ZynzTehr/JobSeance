import type { NextRequest } from "next/server";
import { guardAuthRequest, handle, HttpError, readJson } from "@/lib/api";
import { NOT_FOUND, verifyEmail } from "@/lib/auth/email-flows";
import { fieldErrors, verifyEmailSchema } from "@/lib/auth/validation";
import { getDb } from "@/lib/db";
import { emailEnabled } from "@/lib/email";
import { clientIp, tooManyRequests } from "@/lib/http";
import { rateLimitDistributed } from "@/lib/rate-limit";

export const dynamic = "force-dynamic";

const ERRORS = {
  invalid: { status: 400, code: "invalid_token", message: "This link has expired or was already used. Send a new one from your dashboard." },
  email_changed: {
    status: 400,
    code: "email_changed",
    message: "This link was for an email address that's no longer on the account, so nothing changed.",
  },
};

/**
 * POST /api/auth/verify-email { token }: uses a verification link. Works signed in or out, since
 * the link may be opened on another device. Only this POST uses the link; opening the page doesn't.
 */
export const POST = handle(async (request: NextRequest) => {
  if (!emailEnabled()) throw new HttpError(NOT_FOUND);
  guardAuthRequest(request);

  const limit = await rateLimitDistributed(`verify:ip:${clientIp(request.headers)}`, 30, 15 * 60);
  if (!limit.ok) throw new HttpError(tooManyRequests(limit.retryAfter));

  const parsed = verifyEmailSchema.safeParse(await readJson(request));
  if (!parsed.success) {
    throw new HttpError({
      status: 400,
      code: "validation_failed",
      message: "Check the highlighted fields.",
      fields: fieldErrors(parsed.error),
    });
  }

  const result = await verifyEmail(getDb(), parsed.data.token);
  if (result !== "verified") throw new HttpError(ERRORS[result]);
  return Response.json({ ok: true, message: "Email confirmed." });
});
