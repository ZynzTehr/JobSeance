import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

// Regression: a personal_info flag on an already-REMOVED report must never downgrade
// its visibility back to HIDDEN_PENDING_REVIEW (which a later REJECTED review would resurrect).

process.env.JWT_SECRET = "flags-guard-test-secret-0123456789abcdef";

let reportVisibility: "VISIBLE" | "HIDDEN_PENDING_REVIEW" | "REMOVED" = "REMOVED";
const updateCalls: unknown[] = [];

vi.mock("@/lib/db", () => ({
  getDb: () => ({
    user: {
      findUnique: async () => ({
        id: "u1",
        username: "ada",
        email: "ada@example.com",
        name: null,
        role: "USER",
        emailVerifiedAt: null,
        createdAt: new Date("2026-10-01T00:00:00Z"),
        accounts: [],
        tokenVersion: 1,
      }),
    },
    scamReport: {
      findUnique: async () => ({ id: "sr1" }),
      updateMany: async (args: { where: { id: string; visibility?: string }; data: { visibility: string } }) => {
        updateCalls.push(args);
        if (args.where.visibility && args.where.visibility !== reportVisibility) return { count: 0 };
        reportVisibility = args.data.visibility as typeof reportVisibility;
        return { count: 1 };
      },
    },
    flag: {
      create: async () => ({ id: "fl1", status: "OPEN" }),
    },
    $transaction: (ops: Promise<unknown>[]) => Promise.all(ops),
  }),
}));

const { POST } = await import("@/app/api/v1/flags/route");
const { signToken } = await import("@/lib/auth/session");

beforeEach(() => {
  updateCalls.length = 0;
});

function flagReq() {
  return new NextRequest("http://localhost:3000/api/v1/flags", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${signToken({ id: "u1", tokenVersion: 1 })}` },
    body: JSON.stringify({ targetType: "SCAM_REPORT", targetId: "sr1", reason: "personal_info", details: "Contains a name." }),
  });
}

describe("POST /api/v1/flags visibility guard", () => {
  it("never downgrades a REMOVED report back to HIDDEN_PENDING_REVIEW", async () => {
    reportVisibility = "REMOVED";
    const res = await POST(flagReq());
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ flag: { id: "fl1", status: "OPEN" }, hidden: false, linkedToAccount: true });
    expect(reportVisibility).toBe("REMOVED");
    expect(updateCalls).toEqual([{ where: { id: "sr1", visibility: "VISIBLE" }, data: { visibility: "HIDDEN_PENDING_REVIEW" } }]);
  });

  it("still hides a VISIBLE report and reports hidden: true", async () => {
    reportVisibility = "VISIBLE";
    const res = await POST(flagReq());
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ flag: { id: "fl1", status: "OPEN" }, hidden: true, linkedToAccount: true });
    expect(reportVisibility).toBe("HIDDEN_PENDING_REVIEW");
  });
});
