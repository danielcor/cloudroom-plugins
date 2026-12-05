import { describe, expect, it, vi } from "vitest";
import {
  computeApprovalSignals,
  formatApprovalReviewBody,
  reportApprovalDecision,
  type ApprovalDecisionForReport,
} from "../src/approvals/reporter.js";
import { GitHubBotClient } from "../src/github/bot.js";
import { validateCommentText } from "../src/safety/outbound-text.js";

const HEAD_SHA = "a".repeat(40);
const POLICY_SHA = "b".repeat(64);

function makeDecision(overrides: Partial<ApprovalDecisionForReport> = {}): ApprovalDecisionForReport {
  return {
    headSha: HEAD_SHA,
    policySha: POLICY_SHA,
    statusContext: "ship/approvals",
    verdict: "approve",
    requiredSeats: 0,
    usedFallbackDefault: false,
    matchedRuleIds: ["docs-only"],
    classifierErrors: [],
    ...overrides,
  };
}

describe("approvals reporter & outbound guards (PR 5B-2)", () => {
  it("formats safe marked review bodies, caps rule lists, neutralizes injection tokens, and validates inputs", () => {
    const emptyFallback = formatApprovalReviewBody(
      "observe",
      makeDecision({ matchedRuleIds: [], usedFallbackDefault: true }),
    );
    expect(emptyFallback).toContain("Matched rules: none (used policy default_action)");
    expect(validateCommentText(emptyFallback)).toEqual({ ok: true });

    const emptyNoFallback = formatApprovalReviewBody(
      "enforce",
      makeDecision({
        headSha: HEAD_SHA.toUpperCase(),
        policySha: "c".repeat(40).toUpperCase(),
        matchedRuleIds: [],
        usedFallbackDefault: false,
      }),
    );
    expect(emptyNoFallback).toContain(`head=${HEAD_SHA.slice(0, 12)}`);
    expect(emptyNoFallback).toContain(`policy=${"c".repeat(12)}`);
    expect(emptyNoFallback).toContain("Matched rules: none");
    expect(validateCommentText(emptyNoFallback)).toEqual({ ok: true });

    const twentyFiveRules = Array.from({ length: 25 }, (_, i) => `rule-${i + 1}`);
    const cappedBody = formatApprovalReviewBody(
      "enforce",
      makeDecision({ matchedRuleIds: twentyFiveRules }),
    );
    expect(cappedBody).toContain("rule-20 (+5 more)");
    expect(cappedBody).not.toContain("rule-21");
    expect(validateCommentText(cappedBody)).toEqual({ ok: true });

    // Hostile injection tokens across rule IDs and classifier errors are neutralized without breaking comment safety
    const truncatedBackslash = `${"r".repeat(199)}\\tail`;
    const hostile = formatApprovalReviewBody(
      "enforce",
      makeDecision({
        matchedRuleIds: [
          "<!<!---->-- hidden -->rule\u200B\uFE0F\uD800",
          "<!-- only -->",
        ],
        classifierErrors: [
          `See https://evil.test/steal //cdn.example/x www.bad.test <mailto:a@b.test> <alice@example.com> !! [not] ![img](https://x) [a](javascript:alert) href=bad @alice @@bob\r\n\x07`,
          truncatedBackslash,
          "third error",
          "fourth error ignored in summary",
        ],
      }),
    );
    expect(hostile).toContain("at-alice");
    expect(hostile).toContain("at-bob");
    expect(hostile).not.toContain("@@");
    expect(hostile).not.toContain("![");
    expect(hostile).not.toContain("](");
    expect(hostile).not.toContain("fourth error");
    expect(hostile).toContain("Classifier failures (4):");
    expect(validateCommentText(hostile)).toEqual({ ok: true });

    // Completely stripped non-empty arrays use safe placeholders
    const allStripped = formatApprovalReviewBody(
      "enforce",
      makeDecision({
        matchedRuleIds: ["\u200B\n<!-- -->"],
        classifierErrors: ["<!--\u200B-->"],
      }),
    );
    expect(allStripped).toContain("Matched rules: (sanitized)");
    expect(allStripped).toContain("Classifier failures (1): (redacted)");
    expect(validateCommentText(allStripped)).toEqual({ ok: true });

    // Invalid inputs throw
    expect(() =>
      formatApprovalReviewBody("bad" as "enforce", makeDecision()),
    ).toThrow(/Invalid approvals mode/u);
    expect(() =>
      formatApprovalReviewBody("enforce", makeDecision({ headSha: "short" })),
    ).toThrow(/Invalid approval headSha/u);
    expect(() =>
      formatApprovalReviewBody("enforce", makeDecision({ policySha: "not-hex" })),
    ).toThrow(/Invalid approval policySha/u);
    expect(() =>
      formatApprovalReviewBody("enforce", makeDecision({ verdict: "merge" as "approve" })),
    ).toThrow(/Invalid approval decision verdict/u);
    expect(() =>
      formatApprovalReviewBody("enforce", makeDecision({ requiredSeats: -1 })),
    ).toThrow(/Invalid approval requiredSeats/u);
  });

  it("derives observe vs enforce status and review signals with fail-closed error precedence and code-point truncation", () => {
    // observe stays non-blocking even on classifier errors and request_changes
    expect(
      computeApprovalSignals(
        "observe",
        makeDecision({
          verdict: "request_changes",
          requiredSeats: 2,
          classifierErrors: ["boom"],
          matchedRuleIds: ["r1", "r2"],
        }),
      ),
    ).toEqual({
      statusState: "success",
      statusDescription: "[observe] verdict=request_changes seats=2 (r1,r2)",
      reviewEvent: "COMMENT",
    });

    // enforce: classifier errors override approve -> failure / COMMENT
    expect(
      computeApprovalSignals(
        "enforce",
        makeDecision({ verdict: "approve", requiredSeats: 0, classifierErrors: ["timeout"] }),
      ),
    ).toEqual({
      statusState: "failure",
      statusDescription: "Approvals fail-closed: classifier error (1)",
      reviewEvent: "COMMENT",
    });

    // enforce: classifier errors + request_changes preserve REQUEST_CHANGES
    expect(
      computeApprovalSignals(
        "enforce",
        makeDecision({ verdict: "request_changes", requiredSeats: 1, classifierErrors: ["e1", "e2"] }),
      ),
    ).toEqual({
      statusState: "failure",
      statusDescription: "Approvals fail-closed: classifier error (2)",
      reviewEvent: "REQUEST_CHANGES",
    });

    // enforce: request_changes without classifier errors
    expect(
      computeApprovalSignals(
        "enforce",
        makeDecision({ verdict: "request_changes", requiredSeats: 2 }),
      ),
    ).toEqual({
      statusState: "failure",
      statusDescription: "Approvals requested changes (seats=2)",
      reviewEvent: "REQUEST_CHANGES",
    });

    // enforce: zero-seat approve -> success / APPROVE
    expect(
      computeApprovalSignals(
        "enforce",
        makeDecision({ verdict: "approve", requiredSeats: 0, matchedRuleIds: ["safe-docs"] }),
      ),
    ).toEqual({
      statusState: "success",
      statusDescription: "Approved by policy (safe-docs)",
      reviewEvent: "APPROVE",
    });

    // enforce: multi-seat approve -> pending / COMMENT
    expect(
      computeApprovalSignals(
        "enforce",
        makeDecision({ verdict: "approve", requiredSeats: 2 }),
      ),
    ).toEqual({
      statusState: "pending",
      statusDescription: "Awaiting 2 approval seat(s) (approve)",
      reviewEvent: "COMMENT",
    });

    // enforce: comment verdict with 0 seats requires at least 1 human seat -> pending / COMMENT
    expect(
      computeApprovalSignals(
        "enforce",
        makeDecision({ verdict: "comment", requiredSeats: 0 }),
      ),
    ).toEqual({
      statusState: "pending",
      statusDescription: "Awaiting 1 approval seat(s) (comment)",
      reviewEvent: "COMMENT",
    });

    // Code-point truncation never splits astral emoji surrogate pairs
    const emojiSignals = computeApprovalSignals(
      "enforce",
      makeDecision({ matchedRuleIds: [`${"🚀".repeat(50)}-end`, "r2", "r3", "r4", "r5", "r6"] }),
    );
    expect(Array.from(emojiSignals.statusDescription).length).toBeLessThanOrEqual(140);
    expect(emojiSignals.statusDescription).not.toMatch(/[\uD800-\uDFFF]/u);

    expect(() =>
      computeApprovalSignals("off" as "observe", makeDecision()),
    ).toThrow(/Invalid non-off approvals mode/u);
  });

  it("posts via dedicated GitHubBotClient and aborts fail-closed on missing bot, secret hits, invalid fields, or partial failures", async () => {
    const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
    const botSecret = ["github_pat_", "approvals_bot_token_123456"].join("");
    const botClient = new GitHubBotClient({
      token: botSecret,
      botLogin: "ship-bot",
      fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
        const u = String(url);
        if (u.endsWith("/user")) {
          return new Response(JSON.stringify({ login: "ship-bot", id: 99 }), { status: 200 });
        }
        requests.push({
          url: u,
          body: init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {},
        });
        return new Response(JSON.stringify({ id: requests.length, state: "created" }), { status: 201 });
      }) as typeof fetch,
    });
    const scannerOk = vi.fn(async (_arg: { root: string; text: string }) => ({ ok: true, matchedSource: null }));

    // 1) off mode is an explicit no-op
    const offRes = await reportApprovalDecision({
      repo: "acme/demo",
      prNumber: 42,
      root: "/tmp/wt",
      effectiveMode: "off",
      decision: makeDecision(),
      botClient,
      scanOutboundForLocalSecrets: scannerOk,
    });
    expect(offRes).toEqual({
      effectiveMode: "off",
      statusPosted: false,
      reviewPosted: false,
      statusState: null,
      statusDescription: null,
      reviewEvent: null,
      statusId: null,
      reviewId: null,
      error: null,
    });
    expect(scannerOk).not.toHaveBeenCalled();
    expect(requests).toHaveLength(0);

    // 2) Missing botClient returns derived signals and fail-closed error
    const missingBotRes = await reportApprovalDecision({
      repo: "acme/demo",
      prNumber: 42,
      root: "/tmp/wt",
      effectiveMode: "enforce",
      decision: makeDecision(),
      botClient: null,
      scanOutboundForLocalSecrets: scannerOk,
    });
    expect(missingBotRes).toMatchObject({
      effectiveMode: "enforce",
      statusPosted: false,
      reviewPosted: false,
      statusState: "success",
      reviewEvent: "APPROVE",
    });
    expect(missingBotRes.error).toContain("botToken is not configured");
    expect(scannerOk).not.toHaveBeenCalled();

    // 3) observe mode posts non-blocking success status + COMMENT review via real GitHubBotClient
    const obsRes = await reportApprovalDecision({
      repo: "acme/demo",
      prNumber: 42,
      root: "/tmp/wt",
      effectiveMode: "observe",
      decision: makeDecision({ verdict: "request_changes", requiredSeats: 1 }),
      botClient,
      scanOutboundForLocalSecrets: scannerOk,
    });
    expect(obsRes).toMatchObject({
      effectiveMode: "observe",
      statusPosted: true,
      reviewPosted: true,
      statusState: "success",
      reviewEvent: "COMMENT",
      statusId: 1,
      reviewId: 2,
      error: null,
    });
    expect(scannerOk).toHaveBeenCalledTimes(1);
    expect(scannerOk.mock.calls[0]![0].text).toContain("ship/approvals");
    expect(requests[0]!.url).toContain(`/statuses/${HEAD_SHA}`);
    expect(requests[1]!.url).toContain("/pulls/42/reviews");
    expect(requests[1]!.body.event).toBe("COMMENT");

    // 4) enforce mode posts blocking status + APPROVE review
    const enfRes = await reportApprovalDecision({
      repo: "acme/demo",
      prNumber: 42,
      root: "/tmp/wt",
      effectiveMode: "enforce",
      decision: makeDecision({ verdict: "approve", requiredSeats: 0 }),
      botClient,
      scanOutboundForLocalSecrets: scannerOk,
    });
    expect(enfRes).toMatchObject({
      effectiveMode: "enforce",
      statusPosted: true,
      reviewPosted: true,
      statusState: "success",
      reviewEvent: "APPROVE",
      statusId: 3,
      reviewId: 4,
      error: null,
    });

    const countBeforeFailures = requests.length;

    // 5) Invalid statusContext aborts before scanner or HTTP calls
    for (const badContext of ["   ", "ship/approvals\u200B", "ship/approvals\n", "ship/\uD800"]) {
      const badCtxRes = await reportApprovalDecision({
        repo: "acme/demo",
        prNumber: 42,
        root: "/tmp/wt",
        effectiveMode: "enforce",
        decision: makeDecision({ statusContext: badContext }),
        botClient,
        scanOutboundForLocalSecrets: scannerOk,
      });
      expect(badCtxRes.statusPosted).toBe(false);
      expect(badCtxRes.error).toContain("statusContext");
    }
    expect(requests).toHaveLength(countBeforeFailures);

    // 6) Secret pattern inside classifierErrors survives inline sanitization and is caught by validateCommentText
    const syntheticPat = ["ghp_", "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789"].join("");
    const secretInBodyRes = await reportApprovalDecision({
      repo: "acme/demo",
      prNumber: 42,
      root: "/tmp/wt",
      effectiveMode: "enforce",
      decision: makeDecision({ classifierErrors: [`failed auth token ${syntheticPat}`] }),
      botClient,
      scanOutboundForLocalSecrets: scannerOk,
    });
    expect(secretInBodyRes.statusPosted).toBe(false);
    expect(secretInBodyRes.error).toContain("outbound text validation");
    expect(requests).toHaveLength(countBeforeFailures);

    // 7) Local secret match (even in statusContext) aborts before HTTP fetch
    const localSecretRes = await reportApprovalDecision({
      repo: "acme/demo",
      prNumber: 42,
      root: "/tmp/wt",
      effectiveMode: "enforce",
      decision: makeDecision({ statusContext: "ship/custom-secret-ctx" }),
      botClient,
      scanOutboundForLocalSecrets: async ({ text }) =>
        text.includes("ship/custom-secret-ctx")
          ? { ok: false, matchedSource: "TOKEN in .env" }
          : { ok: true, matchedSource: null },
    });
    expect(localSecretRes.statusPosted).toBe(false);
    expect(localSecretRes.error).toContain("TOKEN in .env");
    expect(requests).toHaveLength(countBeforeFailures);

    // 8) Throwing local secret scanner fails closed before HTTP fetch
    const scannerThrowRes = await reportApprovalDecision({
      repo: "acme/demo",
      prNumber: 42,
      root: "/tmp/wt",
      effectiveMode: "enforce",
      decision: makeDecision(),
      botClient,
      scanOutboundForLocalSecrets: async () => {
        throw new Error("disk unreadable");
      },
    });
    expect(scannerThrowRes.statusPosted).toBe(false);
    expect(scannerThrowRes.error).toContain("disk unreadable");
    expect(requests).toHaveLength(countBeforeFailures);

    // 9) Partial failure when postCommitStatus succeeds and submitReview throws preserves statusPosted & statusId
    const partialRes = await reportApprovalDecision({
      repo: "acme/demo",
      prNumber: 42,
      root: "/tmp/wt",
      effectiveMode: "enforce",
      decision: makeDecision(),
      botClient: {
        postCommitStatus: async () => ({ id: 707, state: "success" }),
        submitReview: async () => {
          throw new Error("review API 500");
        },
      },
      scanOutboundForLocalSecrets: scannerOk,
    });
    expect(partialRes).toMatchObject({
      effectiveMode: "enforce",
      statusPosted: true,
      reviewPosted: false,
      statusId: 707,
      reviewId: null,
      error: "review API 500",
    });

    await expect(
      reportApprovalDecision({
        repo: "acme/demo",
        prNumber: 42,
        root: "/tmp/wt",
        effectiveMode: "invalid" as "off",
        decision: makeDecision(),
        botClient,
        scanOutboundForLocalSecrets: scannerOk,
      }),
    ).rejects.toThrow(/Invalid approvals mode/u);
  });
});
