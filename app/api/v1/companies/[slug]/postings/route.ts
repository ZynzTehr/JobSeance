import type { NextRequest } from "next/server";
import { handle, HttpError } from "@/lib/api";
import { clientIp, tooManyRequests } from "@/lib/http";
import { rateLimitDistributed } from "@/lib/rate-limit";
import { BoardUnavailableError, getCompanyPostings } from "@/lib/lookups/postings";

export const dynamic = "force-dynamic";

const SLUG = /^[a-z0-9][a-z0-9-]{0,63}$/;

/** GET /api/v1/companies/:slug/postings: live board postings, cached 1 hour. Public. */
export const GET = handle(async (request: NextRequest, ctx: RouteContext<"/api/v1/companies/[slug]/postings">) => {
  const limit = await rateLimitDistributed(`postings:ip:${clientIp(request.headers)}`, 60, 60);
  if (!limit.ok) throw new HttpError(tooManyRequests(limit.retryAfter));

  const { slug: raw } = await ctx.params;
  const slug = raw.toLowerCase();
  const missing = () => new HttpError({ status: 404, code: "company_not_found", message: "No company with that name." });
  if (!SLUG.test(slug)) throw missing();

  try {
    const result = await getCompanyPostings(slug);
    if (!result) throw missing();
    return Response.json(result, { headers: { "Cache-Control": "public, s-maxage=30, stale-while-revalidate=60" } });
  } catch (error) {
    if (error instanceof BoardUnavailableError) {
      throw new HttpError({ status: 502, code: "board_unavailable", message: "The job board didn't respond. Try again in a minute." });
    }
    throw error;
  }
});
