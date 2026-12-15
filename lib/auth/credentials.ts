import bcrypt from "bcryptjs";
import { getDb } from "@/lib/db";
import { normalizeUsername } from "@/lib/auth/validation";

export const BCRYPT_COST = 12;
export const INVALID_LOGIN = "Invalid username or password";

let dummyHash: Promise<string> | undefined;
// Compared against when the username is unknown or has no password, so timing matches.
const getDummyHash = () => (dummyHash ??= bcrypt.hash("jobseance-timing-equalizer-0000", BCRYPT_COST));

/** Timing-equalized username + password verification against Postgres. */
export async function verifyPasswordLogin(
  rawUsername: string,
  password: string,
): Promise<{ id: string; tokenVersion: number } | null> {
  const user = await getDb().user.findUnique({
    where: { username: normalizeUsername(rawUsername) },
    select: { id: true, tokenVersion: true, passwordHash: true },
  });
  const hash = user?.passwordHash ?? (await getDummyHash());
  const match = await bcrypt.compare(password.normalize("NFC"), hash);
  if (!user?.passwordHash || !match) return null;
  return { id: user.id, tokenVersion: user.tokenVersion };
}
