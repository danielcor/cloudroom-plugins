import { describe, expect, it, vi } from "vitest";
import { DETERMINISTIC_ERROR_CODES } from "../src/approvals/facts.js";
import {
  CLASSIFIER_ERROR_CODES,
  classifyDeterministicErrorCode,
  classifyErrorCode,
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
  it("formats safe marked bodies using strict rule IDs and allowlisted classifier error codes without leaking diagnostics (S1)", () => {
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

    // S1 + S4: Accept only exact allowlisted codes and fall back to classifier_error without substring guesswork
    expect(classifyErrorCode(" TIMEOUT ")).toBe("timeout");
    expect(classifyErrorCode('Classifier "budget-check" ended with failed')).toBe("classifier_error");
    expect(classifyErrorCode('Classifier "timeout-guard" returned empty output')).toBe("classifier_error");
    expect(classifyErrorCode("Unexpected socket hang up")).toBe("classifier_error");

    const syntheticAssignmentKey = ["sk-", "live_", "SecretCredentialValue987654321"].join("");
    const crossBoundaryDiag = `${"d".repeat(190)}_TOKEN_${["ghp_", "0123456789abcdef0123456789abcdef0123"].join("")}`;
    const bodyWithErrors = formatApprovalReviewBody(
      "enforce",
      makeDecision({
        classifierErrors: [
          `OPENAI_API_KEY=${syntheticAssignmentKey}`,
          crossBoundaryDiag,
          "See https://evil.test/steal <!-- hidden --> @alice @bob",
          'Classifier "budget-check" ended with failed',
          "timeout",
          " TIMEOUT ",
          "missing_verdict",
        ],
      }),
    );
    expect(bodyWithErrors).toContain(
      "Classifier failures (7): classifier_error, timeout, missing_verdict",
    );
    expect(bodyWithErrors).not.toContain("OPENAI_API_KEY");
    expect(bodyWithErrors).not.toContain(syntheticAssignmentKey);
    expect(bodyWithErrors).not.toContain("SecretCredential");
    expect(bodyWithErrors).not.toContain("ghp_");
    expect(bodyWithErrors).not.toContain("evil.test");
    expect(bodyWithErrors).not.toContain("hidden");
    expect(bodyWithErrors).not.toContain("@alice");
    expect(validateCommentText(bodyWithErrors)).toEqual({ ok: true });
    for (const code of CLASSIFIER_ERROR_CODES) {
      expect(classifyErrorCode(code)).toBe(code);
    }

    // Reject invalid/malformed rule IDs rather than sanitizing or truncating them
    for (const badRuleId of [
      "DocsOnly",
      "docs only",
      "rule\u200B",
      "<!--x-->",
      "r".repeat(65),
      "",
    ]) {
      expect(() =>
        formatApprovalReviewBody("enforce", makeDecision({ matchedRuleIds: [badRuleId] })),
      ).toThrow(/Invalid approval rule id/u);
    }

    // Invalid core decision fields throw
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
    expect(() =>
      formatApprovalReviewBody(
        "enforce",
        makeDecision({ classifierErrors: [123 as unknown as string] }),
      ),
    ).toThrow(/Invalid approval classifierErrors entry/u);
  });

  it("derives observe vs enforce status and review signals with fail-closed precedence and complete rule-ID bounds", () => {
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

    // Multiple 64-char rule IDs stay within 140 chars without mid-token truncation
    const longRule1 = `a-${"1".repeat(62)}`;
    const longRule2 = `b-${"2".repeat(62)}`;
    const longRule3 = `c-${"3".repeat(62)}`;
    const boundedSignals = computeApprovalSignals(
      "enforce",
      makeDecision({
        verdict: "approve",
        requiredSeats: 0,
        matchedRuleIds: [longRule1, longRule2, longRule3],
      }),
    );
    expect(boundedSignals.statusDescription.length).toBeLessThanOrEqual(140);
    expect(boundedSignals.statusDescription).toBe(`Approved by policy (${longRule1},+2)`);

    expect(() =>
      computeApprovalSignals("off" as "observe", makeDecision()),
    ).toThrow(/Invalid non-off approvals mode/u);
  });

  it("snapshots inputs against TOCTOU mutation (S2), validates prNumber/repo before writes (S3), and gates outbound secrets", async () => {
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

    // 5) S2: Mutating decision fields while awaiting secret scan cannot alter posted statusContext, headSha, or review body
    const mutableMatchedIds = ["docs-only"];
    const mutableDecision: ApprovalDecisionForReport = {
      ...makeDecision(),
      matchedRuleIds: mutableMatchedIds,
    };
    const statusSpy = vi.fn(
      async (
        _repo: string,
        _sha: string,
        _payload: { state: string; context: string; description: string },
      ) => ({ id: 801, state: "success" }),
    );
    const reviewSpy = vi.fn(
      async (
        _repo: string,
        _pr: number,
        _payload: { commitId: string; event: string; body?: string },
      ) => ({ id: 802, state: "APPROVED" }),
    );
    const toctouRes = await reportApprovalDecision({
      repo: "acme/demo",
      prNumber: 42,
      root: "/tmp/wt",
      effectiveMode: "enforce",
      decision: mutableDecision,
      botClient: { postCommitStatus: statusSpy, submitReview: reviewSpy },
      scanOutboundForLocalSecrets: async () => {
        mutableDecision.statusContext = "mutated/unscanned-ctx";
        mutableDecision.headSha = "f".repeat(40);
        mutableMatchedIds.push("injected-rule");
        return { ok: true, matchedSource: null };
      },
    });
    expect(toctouRes).toMatchObject({ statusPosted: true, reviewPosted: true, error: null });
    expect(statusSpy).toHaveBeenCalledWith("acme/demo", HEAD_SHA, {
      state: "success",
      context: "ship/approvals",
      description: "Approved by policy (docs-only)",
    });
    expect(reviewSpy).toHaveBeenCalledWith("acme/demo", 42, {
      commitId: HEAD_SHA,
      event: "APPROVE",
      body: expect.stringContaining("Matched rules: docs-only"),
    });
    expect(reviewSpy.mock.calls[0]![2].body).not.toContain("injected-rule");

    const countBeforeFailures = requests.length;

    // 6) S3: Malformed prNumber or repo fails closed with zero calls to postCommitStatus, submitReview, or scanner
    const spyBot = {
      postCommitStatus: vi.fn(async () => ({ id: 1, state: "success" })),
      submitReview: vi.fn(async () => ({ id: 2, state: "APPROVED" })),
    };
    const spyScanner = vi.fn(async () => ({ ok: true, matchedSource: null }));
    for (const badPr of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      const badPrRes = await reportApprovalDecision({
        repo: "acme/demo",
        prNumber: badPr,
        root: "/tmp/wt",
        effectiveMode: "enforce",
        decision: makeDecision(),
        botClient: spyBot,
        scanOutboundForLocalSecrets: spyScanner,
      });
      expect(badPrRes.statusPosted).toBe(false);
      expect(badPrRes.reviewPosted).toBe(false);
      expect(badPrRes.error).toContain("PR number");
    }
    for (const badRepo of ["", "not-a-slug", "acme/demo ", "acme/demo\n"]) {
      const badRepoRes = await reportApprovalDecision({
        repo: badRepo,
        prNumber: 42,
        root: "/tmp/wt",
        effectiveMode: "enforce",
        decision: makeDecision(),
        botClient: spyBot,
        scanOutboundForLocalSecrets: spyScanner,
      });
      expect(badRepoRes.statusPosted).toBe(false);
      expect(badRepoRes.reviewPosted).toBe(false);
      expect(badRepoRes.error).toContain("repository slug");
    }
    expect(spyBot.postCommitStatus).not.toHaveBeenCalled();
    expect(spyBot.submitReview).not.toHaveBeenCalled();
    expect(spyScanner).not.toHaveBeenCalled();

    // 7) Invalid / whitespace-padded / secret-containing statusContext aborts before scanner or HTTP calls
    const syntheticPat = ["ghp_", "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789"].join("");
    for (const badContext of [
      "   ",
      " ship/approvals",
      "ship/approvals ",
      "ship/approvals\u200B",
      "ship/approvals\n",
      "ship/\uD800",
      `ship/${syntheticPat}`,
    ]) {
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

    // 8) Local secret match (even in statusContext) aborts before HTTP fetch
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

    // 9) Throwing local secret scanner fails closed before HTTP fetch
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

    // 10) Partial failure when postCommitStatus succeeds and submitReview throws preserves statusPosted & statusId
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

  it("fails closed on deterministic errors through the public reporter", async () => {
    for (const code of DETERMINISTIC_ERROR_CODES) {
      expect(classifyDeterministicErrorCode(code)).toBe(code);
    }
    expect(classifyDeterministicErrorCode("raw secret https://evil.test")).toBe(
      "deterministic_error",
    );
    expect(
      computeApprovalSignals(
        "enforce",
        makeDecision({
          verdict: "comment",
          requiredSeats: 1,
          deterministicErrors: ["glob_budget_exceeded"],
        }),
      ),
    ).toEqual({
      statusState: "failure",
      statusDescription: "Approvals fail-closed: deterministic error (1)",
      reviewEvent: "COMMENT",
    });

    const statusSpy = vi.fn(async () => ({ id: 801, state: "failure" }));
    const reviewSpy = vi.fn(async () => ({ id: 802, state: "COMMENTED" }));
    const result = await reportApprovalDecision({
      repo: "acme/demo",
      prNumber: 42,
      root: "/tmp/wt",
      effectiveMode: "enforce",
      decision: makeDecision({ deterministicErrors: ["invalid_path"] }),
      botClient: { postCommitStatus: statusSpy, submitReview: reviewSpy },
      scanOutboundForLocalSecrets: async () => ({ ok: true, matchedSource: null }),
    });
    expect(result).toMatchObject({ statusState: "failure", reviewEvent: "COMMENT", error: null });
    expect(statusSpy).toHaveBeenCalledWith("acme/demo", HEAD_SHA, {
      state: "failure",
      context: "ship/approvals",
      description: "Approvals fail-closed: deterministic error (1)",
    });
    expect(reviewSpy).toHaveBeenCalledWith("acme/demo", 42, {
      commitId: HEAD_SHA,
      event: "COMMENT",
      body: expect.stringContaining("Deterministic failures (1): invalid_path"),
    });
    expect(reviewSpy).toHaveBeenCalledWith("acme/demo", 42, {
      commitId: HEAD_SHA,
      event: "COMMENT",
      body: expect.stringContaining(`policy=${POLICY_SHA.slice(0, 12)}`),
    });

    let errorReads = 0;
    const changingDecision = makeDecision();
    Object.defineProperty(changingDecision, "deterministicErrors", {
      enumerable: true,
      get() {
        errorReads += 1;
        return ["invalid_path"];
      },
    });
    expect(() => computeApprovalSignals("enforce", changingDecision)).toThrow(
      /accessor property/u,
    );
    expect(() => formatApprovalReviewBody("enforce", changingDecision)).toThrow(
      /accessor property/u,
    );
    await expect(
      reportApprovalDecision({
        repo: "acme/demo",
        prNumber: 42,
        root: "/tmp/wt",
        effectiveMode: "enforce",
        decision: changingDecision,
        botClient: { postCommitStatus: statusSpy, submitReview: reviewSpy },
        scanOutboundForLocalSecrets: async () => ({ ok: true, matchedSource: null }),
      }),
    ).rejects.toThrow(/accessor property/u);
    expect(errorReads).toBe(0);

    const body = formatApprovalReviewBody(
      "enforce",
      makeDecision({ deterministicErrors: ["glob_budget_exceeded", "arbitrary leaked text"] }),
    );
    expect(body).toContain(
      "Deterministic failures (2): glob_budget_exceeded, deterministic_error",
    );
    expect(body).not.toContain("arbitrary leaked text");
    expect(validateCommentText(body)).toEqual({ ok: true });
  });

  it("fails closed on errored rules and preserves one-read snapshots at every reporter boundary", async () => {
    for (const erroredRuleIds of [["constructor"], ["not valid"], ["ghp_0123456789abcdef0123456789abcdef0123"]]) {
      expect(() =>
        formatApprovalReviewBody("enforce", makeDecision({ erroredRuleIds })),
      ).toThrow(/Invalid approval errored rule id/u);
    }

    const statusSpy = vi.fn(async () => ({ id: 801, state: "failure" }));
    const reviewSpy = vi.fn(async () => ({ id: 802, state: "COMMENTED" }));
    const botClient = { postCommitStatus: statusSpy, submitReview: reviewSpy };
    const scanOutboundForLocalSecrets = async () => ({ ok: true, matchedSource: null });
    const erroredResult = await reportApprovalDecision({
      repo: "acme/demo",
      prNumber: 42,
      root: "/tmp/wt",
      effectiveMode: "enforce",
      decision: makeDecision({ deterministicErrors: [], erroredRuleIds: ["r1"] }),
      botClient,
      scanOutboundForLocalSecrets,
    });
    expect(erroredResult).toMatchObject({ statusState: "failure", reviewEvent: "COMMENT" });
    expect(statusSpy).toHaveBeenCalledWith("acme/demo", HEAD_SHA, {
      state: "failure",
      context: "ship/approvals",
      description: "Approvals fail-closed: rule evaluation error",
    });
    expect(reviewSpy).toHaveBeenCalledWith("acme/demo", 42, {
      commitId: HEAD_SHA,
      event: "COMMENT",
      body: expect.stringContaining("Errored rules: r1"),
    });
    expect(reviewSpy).toHaveBeenCalledWith("acme/demo", 42, {
      commitId: HEAD_SHA,
      event: "COMMENT",
      body: expect.stringContaining(`policy=${POLICY_SHA.slice(0, 12)}`),
    });

    const iteratorDecision = makeDecision();
    const iteratorErrors = ["invalid_path"];
    Object.defineProperty(iteratorErrors, Symbol.iterator, {
      value: () => [][Symbol.iterator](),
    });
    iteratorDecision.deterministicErrors = iteratorErrors;
    expect(computeApprovalSignals("enforce", iteratorDecision)).toMatchObject({
      statusState: "failure",
      reviewEvent: "COMMENT",
    });
    expect(formatApprovalReviewBody("enforce", iteratorDecision)).toContain(
      "Deterministic failures (1): invalid_path",
    );

    const optionalGetterDecision = makeDecision({
      requiredSeats: 2,
      classifierErrors: ["timeout"],
    });
    Object.defineProperty(optionalGetterDecision, "deterministicErrors", {
      get() {
        optionalGetterDecision.requiredSeats = 0;
        optionalGetterDecision.classifierErrors = [];
        return undefined;
      },
    });
    await expect(
      reportApprovalDecision({
        repo: "acme/demo",
        prNumber: 42,
        root: "/tmp/wt",
        effectiveMode: "enforce",
        decision: optionalGetterDecision,
        botClient,
        scanOutboundForLocalSecrets,
      }),
    ).rejects.toThrow(/accessor property "deterministicErrors"/u);
    expect(optionalGetterDecision.requiredSeats).toBe(2);
    expect(optionalGetterDecision.classifierErrors).toEqual(["timeout"]);

    const appendedDecision = makeDecision();
    const appendedErrors = ["invalid_path"];
    Object.defineProperty(appendedErrors, "0", {
      get() {
        appendedErrors.push(undefined as unknown as string);
        return "invalid_path";
      },
    });
    appendedDecision.deterministicErrors = appendedErrors as string[];
    expect(() => computeApprovalSignals("enforce", appendedDecision)).toThrow(
      /accessor property "0"/u,
    );

    const originalErrors = ["invalid_path"];
    const clearingDecision = makeDecision({ deterministicErrors: originalErrors });
    Object.defineProperty(clearingDecision, "requiredSeats", {
      get() {
        originalErrors.length = 0;
        return 0;
      },
    });
    expect(() => computeApprovalSignals("enforce", clearingDecision)).toThrow(
      /accessor property "requiredSeats"/u,
    );
    expect(originalErrors).toEqual(["invalid_path"]);

    const reorderedDecision = makeDecision({ verdict: "request_changes", requiredSeats: 2 });
    const reorderedRuleIds = ["docs-only"];
    Object.defineProperty(reorderedRuleIds, "0", {
      get() {
        reorderedDecision.headSha = "c".repeat(40);
        reorderedDecision.verdict = "approve";
        reorderedDecision.requiredSeats = 0;
        return "docs-only";
      },
    });
    reorderedDecision.matchedRuleIds = reorderedRuleIds;
    await expect(
      reportApprovalDecision({
        repo: "acme/demo",
        prNumber: 42,
        root: "/tmp/wt",
        effectiveMode: "enforce",
        decision: reorderedDecision,
        botClient,
        scanOutboundForLocalSecrets,
      }),
    ).rejects.toThrow(/accessor property "0"/u);
    expect(reorderedDecision.headSha).toBe(HEAD_SHA);
    expect(reorderedDecision.verdict).toBe("request_changes");

    for (const field of ["deterministicErrors", "erroredRuleIds"] as const) {
      const decision = makeDecision({ verdict: "request_changes", requiredSeats: 2 });
      const values = [field === "deterministicErrors" ? "invalid_path" : "r1"];
      Object.defineProperty(values, "0", {
        get() {
          decision.headSha = "c".repeat(40);
          decision.policySha = "d".repeat(64);
          decision.verdict = "approve";
          return field === "deterministicErrors" ? "invalid_path" : "r1";
        },
      });
      decision[field] = values;
      await expect(
        reportApprovalDecision({
          repo: "acme/demo",
          prNumber: 42,
          root: "/tmp/wt",
          effectiveMode: "enforce",
          decision,
          botClient,
          scanOutboundForLocalSecrets,
        }),
      ).rejects.toThrow(/accessor property "0"/u);
      expect(decision.headSha).toBe(HEAD_SHA);
      expect(decision.policySha).toBe(POLICY_SHA);
      expect(decision.verdict).toBe("request_changes");
    }

    const contextOrderDecision = makeDecision({ deterministicErrors: ["invalid_path"] });
    Object.defineProperty(contextOrderDecision, "headSha", {
      get() {
        contextOrderDecision.statusContext = "changed/context";
        return HEAD_SHA;
      },
    });
    await expect(
      reportApprovalDecision({
        repo: "acme/demo",
        prNumber: 42,
        root: "/tmp/wt",
        effectiveMode: "enforce",
        decision: contextOrderDecision,
        botClient,
        scanOutboundForLocalSecrets,
      }),
    ).rejects.toThrow(/accessor property "headSha"/u);
    expect(contextOrderDecision.statusContext).toBe("ship/approvals");

    const signalOnlyDecision = makeDecision({ deterministicErrors: ["invalid_path"] });
    for (const field of ["headSha", "policySha"] as const) {
      Object.defineProperty(signalOnlyDecision, field, {
        get() {
          throw new Error(`computeApprovalSignals must not read ${field}`);
        },
      });
    }
    expect(computeApprovalSignals("enforce", signalOnlyDecision)).toMatchObject({
      statusState: "failure",
      reviewEvent: "COMMENT",
    });

    const unusedContextDecision = makeDecision({ deterministicErrors: ["invalid_path"] });
    Object.defineProperty(unusedContextDecision, "statusContext", {
      get() {
        throw new Error("standalone helpers must not read statusContext");
      },
    });
    expect(computeApprovalSignals("enforce", unusedContextDecision)).toMatchObject({
      statusState: "failure",
      reviewEvent: "COMMENT",
    });
    expect(formatApprovalReviewBody("enforce", unusedContextDecision)).toContain(
      "Deterministic failures (1): invalid_path",
    );

    let contextReads = 0;
    const contextDecision = makeDecision({ deterministicErrors: ["invalid_path"] });
    Object.defineProperty(contextDecision, "statusContext", {
      get() {
        contextReads += 1;
        if (contextReads > 1) throw new Error("statusContext reread");
        return "ship/approvals";
      },
    });
    await expect(
      reportApprovalDecision({
        repo: "acme/demo",
        prNumber: 42,
        root: "/tmp/wt",
        effectiveMode: "enforce",
        decision: contextDecision,
        botClient,
        scanOutboundForLocalSecrets,
      }),
    ).rejects.toThrow(/accessor property "statusContext"/u);
    expect(contextReads).toBe(0);
  });

  it("rejects inherited, sparse, coercive, and setter-backed decision inputs", async () => {
    const coerciveVerdict = makeDecision({ verdict: {} as never });
    expect(() => computeApprovalSignals("enforce", coerciveVerdict)).toThrow(
      /^Invalid approval decision verdict\.$/u,
    );
    const coerciveSeats = makeDecision({ requiredSeats: {} as never });
    expect(() => computeApprovalSignals("enforce", coerciveSeats)).toThrow(
      /^Invalid approval requiredSeats: expected non-negative safe integer\.$/u,
    );
    const missingFallback = makeDecision();
    delete (missingFallback as Partial<ApprovalDecisionForReport>).usedFallbackDefault;
    expect(() => computeApprovalSignals("enforce", missingFallback)).toThrow(
      /usedFallbackDefault/u,
    );

    let inheritedReads = 0;
    const prototype = {
      get erroredRuleIds() {
        inheritedReads += 1;
        return ["r1"];
      },
    };
    const inherited = Object.assign(Object.create(prototype), makeDecision()) as ApprovalDecisionForReport;
    expect(() => computeApprovalSignals("enforce", inherited)).toThrow(
      /inherited property "erroredRuleIds"/u,
    );
    expect(inheritedReads).toBe(0);

    let proxyHasTraps = 0;
    const proxyPrototype = new Proxy(
      {},
      {
        has() {
          proxyHasTraps += 1;
          return false;
        },
      },
    );
    const proxyInherited = Object.assign(
      Object.create(proxyPrototype),
      makeDecision({ deterministicErrors: ["invalid_path"], erroredRuleIds: ["r1"] }),
    ) as ApprovalDecisionForReport;
    expect(() => computeApprovalSignals("enforce", proxyInherited)).toThrow(/Proxy inputs/u);
    expect(proxyHasTraps).toBe(0);

    const proxyArray = ["invalid_path"];
    Object.setPrototypeOf(proxyArray, proxyPrototype);
    const proxyArrayDecision = makeDecision({ deterministicErrors: proxyArray });
    expect(() => computeApprovalSignals("enforce", proxyArrayDecision)).toThrow(/Proxy inputs/u);
    expect(proxyHasTraps).toBe(0);

    const sparse = makeDecision({ deterministicErrors: new Array<string>(1) });
    expect(() => computeApprovalSignals("enforce", sparse)).toThrow(/sparse arrays/u);

    const accessorDecision = makeDecision();
    Object.defineProperty(accessorDecision, "deterministicErrors", {
      get() {
        return ["invalid_path"];
      },
    });
    let inheritedValueReads = 0;
    Object.defineProperty(Object.prototype, "value", {
      configurable: true,
      get() {
        inheritedValueReads += 1;
        return true;
      },
    });
    let inheritedValueError: unknown;
    try {
      computeApprovalSignals("enforce", accessorDecision);
    } catch (error) {
      inheritedValueError = error;
    } finally {
      delete (Object.prototype as unknown as Record<string, unknown>)["value"];
    }
    expect(inheritedValueError).toEqual(
      new Error('Approval decision accessor property "deterministicErrors" is not allowed.'),
    );
    expect(inheritedValueReads).toBe(0);

    for (const key of ["0", "3"]) {
      Object.defineProperty(Array.prototype, key, {
        configurable: true,
        set() {
          throw new Error("inherited numeric setter invoked");
        },
      });
    }
    try {
      const decision = makeDecision({ deterministicErrors: ["invalid_path"] });
      expect(computeApprovalSignals("enforce", decision)).toMatchObject({
        statusState: "failure",
        reviewEvent: "COMMENT",
      });
      expect(formatApprovalReviewBody("enforce", decision)).toContain(
        "Deterministic failures (1): invalid_path",
      );

      const observed = await reportApprovalDecision({
        repo: "acme/demo",
        prNumber: 42,
        root: "/tmp/wt",
        effectiveMode: "observe",
        decision: makeDecision({
          matchedRuleIds: ["a".repeat(64), "b".repeat(64), "c".repeat(64)],
        }),
        botClient: {
          postCommitStatus: async () => ({ id: 1, state: "success" }),
          submitReview: async () => ({ id: 2, state: "COMMENTED" }),
        },
        scanOutboundForLocalSecrets: async () => ({ ok: true, matchedSource: null }),
      });
      expect(observed).toMatchObject({ statusPosted: true, reviewPosted: true });
    } finally {
      for (const key of ["0", "3"]) {
        delete (Array.prototype as unknown as Record<string, unknown>)[key];
      }
    }

    let secretSetterCalls = 0;
    Object.defineProperty(Array.prototype, "0", {
      configurable: true,
      set() {
        secretSetterCalls += 1;
      },
    });
    try {
      expect(() =>
        formatApprovalReviewBody(
          "enforce",
          makeDecision({ matchedRuleIds: ["sk-require-security-review"] }),
        ),
      ).toThrow(/Invalid approval rule id/u);
      expect(() =>
        formatApprovalReviewBody(
          "enforce",
          makeDecision({ erroredRuleIds: ["sk-require-security-review"] }),
        ),
      ).toThrow(/Invalid approval errored rule id/u);
    } finally {
      delete (Array.prototype as unknown as Record<string, unknown>)["0"];
    }
    expect(secretSetterCalls).toBe(0);

    let modeCoercions = 0;
    const invalidMode = {
      toString() {
        modeCoercions += 1;
        return "arbitrary";
      },
    } as never;
    expect(() => computeApprovalSignals(invalidMode, makeDecision())).toThrow(
      /^Invalid non-off approvals mode\.$/u,
    );
    expect(() => formatApprovalReviewBody(invalidMode, makeDecision())).toThrow(
      /^Invalid approvals mode\.$/u,
    );
    await expect(
      reportApprovalDecision({
        repo: "acme/demo",
        prNumber: 42,
        root: "/tmp/wt",
        effectiveMode: invalidMode,
        decision: makeDecision(),
        botClient: null,
        scanOutboundForLocalSecrets: async () => ({ ok: true, matchedSource: null }),
      }),
    ).rejects.toThrow(/^Invalid approvals mode\.$/u);
    expect(modeCoercions).toBe(0);

    const inheritedInput = Object.assign(Object.create({ decision: makeDecision() }), {
      repo: "acme/demo",
      prNumber: 42,
      root: "/tmp/wt",
      effectiveMode: "enforce",
      botClient: null,
      scanOutboundForLocalSecrets: async () => ({ ok: true, matchedSource: null }),
    });
    await expect(reportApprovalDecision(inheritedInput)).rejects.toThrow(
      /inherited property "decision"/u,
    );

    let offRepoReads = 0;
    const offInput = { effectiveMode: "off" as const };
    Object.defineProperty(offInput, "repo", {
      get() {
        offRepoReads += 1;
        return "acme/demo";
      },
    });
    expect(await reportApprovalDecision(offInput as never)).toMatchObject({ effectiveMode: "off" });
    expect(offRepoReads).toBe(0);

    let proxyInputReads = 0;
    const proxyInput = new Proxy(
      { effectiveMode: "off" },
      {
        get() {
          proxyInputReads += 1;
          throw new Error("proxy input getter invoked");
        },
      },
    );
    await expect(reportApprovalDecision(proxyInput as never)).rejects.toThrow(/Proxy inputs/u);
    expect(proxyInputReads).toBe(0);
  });
});
