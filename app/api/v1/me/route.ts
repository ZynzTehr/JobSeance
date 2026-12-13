import type { NextRequest } from "next/server";
import { Prisma } from "@/app/generated/prisma/client";
import { handle, readBody, reader, writer } from "@/lib/api";
import { getDb } from "@/lib/db";
import { accountUpdateSchema, fieldError, taken, verifyCurrentPassword } from "@/lib/auth/account";
import { emailChanged } from "@/lib/auth/email-flows";
import { clearedSessionCookie, loadPublicUser } from "@/lib/auth/session";

export const dynamic = "force-dynamic";

/** GET /api/v1/me: the current user and linked providers. Never includes passwordHash. */
export const GET = handle(async (request: NextRequest) => {
  const user = await reader(request);
  return Response.json({ user });
});

/**
 * PATCH /api/v1/me: change the username and/or email of a password account; needs the current password.
 * A new email is always unverified: Google sign-in auto-links only to a verified email, so a copied
 * address must never inherit the old address's verification.
 */
export const PATCH = handle(async (request: NextRequest) => {
  const user = await writer(request);
  const body = await readBody(request, accountUpdateSchema);
  const account = await verifyCurrentPassword(user.id, body.currentPassword);

  const { username, email } = body;
  if (username === account.username) throw fieldError(400, "validation_failed", "username", "That's already your username.");
  if (email === account.email) throw fieldError(400, "validation_failed", "email", "That's already your email.");

  const db = getDb();
  // Up-front check gives a clear message; the unique index is the real guard.
  const wanted = [...(username ? [{ username }] : []), ...(email ? [{ email }] : [])];
  const clash = await db.user.findFirst({ where: { OR: wanted, NOT: { id: account.id } }, select: { username: true } });
  if (clash) throw taken(username && clash.username === username ? "username" : "email");

  try {
    await db.user.update({
      where: { id: account.id },
      data: { ...(username ? { username } : {}), ...(email ? { email, emailVerifiedAt: null } : {}) },
      select: { id: true },
    });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
      const target = String((error.meta as { target?: unknown } | undefined)?.target ?? "");
      throw taken(target.includes("username") ? "username" : "email");
    }
    throw error;
  }
  // Links sent to the old address stop working; while email is on, the new address gets its own.
  const verificationSent = email ? await emailChanged(db, { id: account.id, email }) : false;
  const found = await loadPublicUser(account.id);
  return Response.json({ user: found?.user, verificationSent });
});

/** DELETE /api/v1/me: deletes the account; reports and linked accounts cascade, checks are kept anonymized. */
export const DELETE = handle(async (request: NextRequest) => {
  const user = await writer(request);
  try {
    await getDb().user.delete({ where: { id: user.id } });
  } catch (error) {
    if (!(error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2025")) throw error;
  }
  return new Response(null, { status: 204, headers: { "Set-Cookie": clearedSessionCookie() } });
});
