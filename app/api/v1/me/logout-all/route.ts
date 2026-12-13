import type { NextRequest } from "next/server";
import { handle, writer } from "@/lib/api";
import { getDb } from "@/lib/db";
import { clearedSessionCookie } from "@/lib/auth/session";

export const dynamic = "force-dynamic";

/** POST /api/v1/me/logout-all: bumps tokenVersion, so every issued token (cookie or copied Bearer) stops working. */
export const POST = handle(async (request: NextRequest) => {
  const user = await writer(request);
  await getDb().user.update({ where: { id: user.id }, data: { tokenVersion: { increment: 1 } } });
  return new Response(null, { status: 204, headers: { "Set-Cookie": clearedSessionCookie() } });
});
