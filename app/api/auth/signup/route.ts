import bcrypt from "bcryptjs";
import type { NextRequest } from "next/server";
import { Prisma } from "@/app/generated/prisma/client";
import { guardAuthRequest, handle, HttpError, readJson } from "@/lib/api";
import { BCRYPT_COST } from "@/lib/auth/credentials";
import { sendVerificationEmail } from "@/lib/auth/email-flows";
import { loadPublicUser, sessionCookie, signToken } from "@/lib/auth/session";
import { checkPassword, fieldErrors, signupSchema } from "@/lib/auth/validation";
import { guardForm } from "@/lib/bot-guard";
import { getDb } from "@/lib/db";
import { clientIp, tooManyRequests } from "@/lib/http";
import { rateLimitDistributed } from "@/lib/rate-limit";

export const dynamic = "force-dynamic";

const taken = (field: "username" | "email") =>
  new HttpError({
    status: 409,
    code: "conflict",
    message: field === "username" ? "That username is taken." : "An account with this email already exists.",
    fields: { [field]: field === "username" ? "That username is taken." : "An account with this email already exists." },
  });

export const POST = handle(async (request: NextRequest) => {
  guardAuthRequest(request);

  const limit = await rateLimitDistributed(`signup:ip:${clientIp(request.headers)}`, 30, 60 * 60);
  if (!limit.ok) throw new HttpError(tooManyRequests(limit.retryAfter));

  const raw = await readJson(request);
  const guard = await guardForm(raw, { purpose: "auth", headers: request.headers });
  if (!guard.ok) throw new HttpError(guard.error);

  const parsed = signupSchema.safeParse(guard.body);
  if (!parsed.success) {
    throw new HttpError({
      status: 400,
      code: "validation_failed",
      message: "Check the highlighted fields.",
      fields: fieldErrors(parsed.error),
    });
  }
  const password = checkPassword(parsed.data.password);
  if (!password.ok) {
    throw new HttpError({
      status: 400,
      code: "validation_failed",
      message: password.message,
      fields: { password: password.message },
    });
  }
  const { username, email } = parsed.data;

  const db = getDb();
  // Up-front checks give a clear message; the unique index is the real guard.
  const clash = await db.user.findFirst({ where: { OR: [{ username }, { email }] }, select: { username: true } });
  if (clash) throw taken(clash.username === username ? "username" : "email");

  const passwordHash = await bcrypt.hash(password.password, BCRYPT_COST);
  try {
    // username and passwordHash are written together: set if and only if.
    const user = await db.user.create({ data: { username, email, passwordHash }, select: { id: true, tokenVersion: true } });
    // While email is on, a failed send still creates the account; the dashboard can send another link.
    await sendVerificationEmail(db, { id: user.id, email });
    const token = signToken(user);
    const found = await loadPublicUser(user.id);
    return Response.json({ user: found?.user, token }, { status: 201, headers: { "Set-Cookie": sessionCookie(token) } });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
      const target = String((error.meta as { target?: unknown } | undefined)?.target ?? "");
      throw taken(target.includes("username") ? "username" : "email");
    }
    throw error;
  }
});
