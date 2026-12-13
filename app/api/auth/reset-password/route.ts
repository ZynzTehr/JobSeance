import type { NextRequest } from "next/server";
import { guardAuthRequest, handle, HttpError, readJson } from "@/lib/api";
import { NOT_FOUND, resetPassword } from "@/lib/auth/email-flows";
import { checkPassword, fieldErrors, resetPasswordSchema } from "@/lib/auth/validation";
import { getDb } from "@/lib/db";
import { emailEnabled } from "@/lib/email";
import { clientIp, tooManyRequests } from "@/lib/http";
import { rateLimitDistributed } from "@/lib/rate-limit";

export const dynamic = "force-dynamic";

const INVALID_LINK = {
  status: 400,
  code: "invalid_token",
  message: "This reset link has expired or was already used. Ask for a new one.",
};

/**
 * POST /api/auth/reset-password { token, newPassword }: sets a new password from an emailed link,
 * signs the account out everywhere, and leaves the person to log in. 404 while email is off.
 */
export const POST = handle(async (request: NextRequest) => {
  if (!emailEnabled()) throw new HttpError(NOT_FOUND);
  guardAuthRequest(request);

  const limit = await rateLimitDistributed(`reset:ip:${clientIp(request.headers)}`, 20, 15 * 60);
  if (!limit.ok) throw new HttpError(tooManyRequests(limit.retryAfter));

  const parsed = resetPasswordSchema.safeParse(await readJson(request));
  if (!parsed.success) {
    throw new HttpError({
      status: 400,
      code: "validation_failed",
      message: "Check the highlighted fields.",
      fields: fieldErrors(parsed.error),
    });
  }
  // Rules first, so a password that can't be used doesn't spend the link.
  const password = checkPassword(parsed.data.newPassword);
  if (!password.ok) {
    throw new HttpError({
      status: 400,
      code: "validation_failed",
      message: password.message,
      fields: { newPassword: password.message },
    });
  }

  const result = await resetPassword(getDb(), parsed.data.token, password.password);
  if (result !== "reset") throw new HttpError(INVALID_LINK);
  return Response.json({ ok: true, message: "Password changed. Log in with your new password." });
});
