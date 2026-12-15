import { cache } from "react";
import { cookies } from "next/headers";
import { SESSION_COOKIE, userFromToken, type PublicUser } from "@/lib/auth/session";

/** The signed-in user for a Server Component, deduplicated per request via React.cache. */
export const currentUser = cache(async (): Promise<PublicUser | null> => {
  return userFromToken((await cookies()).get(SESSION_COOKIE)?.value);
});
