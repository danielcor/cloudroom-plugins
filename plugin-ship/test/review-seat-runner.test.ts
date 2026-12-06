import { describe, expect, it } from "vitest";
import {
  buildReviewBrief,
  buildSolLoopBrief,
  type SeatContextMode,
} from "../src/review/briefs-parser.js";
import { mergeSeatFindings } from "../src/review/merge.js";
import {
  isQoderProvider,
  runSeatWithRetry,
  type ReviewSeatRoute,
  type SeatErrorCategory,
  type SeatExecutionInput,
} from "../src/review/seat-runner.js";

const HEAD_SHA1 = "a1b2c3d4".repeat(5);
const BASE_SHA1 = "e5f60718".repeat(5);
const HEAD_SHA256 = "f0e1d2c3".repeat(8);

function makeRoute(overrides: Partial<ReviewSeatRoute> = {}): ReviewSeatRoute {
  return {
    seatName: "gpt-primary",
    family: "gpt",
    providerId: "codex",
    model: "gpt-6.2-sol",
    reasoningLevel: "high",
    hostId: "host-linux-1",
    isCloud: false,
    routeId: "route-1",
    source: "dispatch",
    ...overrides,
  };
}

function makeFallbackRoute(overrides: Partial<ReviewSeatRoute> = {}): ReviewSeatRoute {
  return {
    seatName: "backup-seat",
    family: "claude",
    providerId: "claude-code",
    model: "claude-opus-5-5",
    reasoningLevel: "high",
    hostId: null,
    isCloud: true,
    source: "fallback",
    ...overrides,
  };
}

function makeBaseBrief(headSha = HEAD_SHA1): string {
  return buildReviewBrief({
    repoSlug: "danielcor/cloudroom-plugins",
    baseSha: BASE_SHA1,
    headSha,
    intent: "Test seat runner behavior",
    diffText: "+ export const ok = true;\n",
  });
}

describe("review seat runner (PR 3A-1d)", () => {
  it("detects qoder provider identifiers regardless of case or surrounding spaces", () => {
    expect(isQoderProvider("qoder")).toBe(true);
    expect(isQoderProvider("  QoDeR \t")).toBe(true);
    expect(isQoderProvider("codex")).toBe(false);
    expect(isQoderProvider("")).toBe(false);
    expect(isQoderProvider(null as unknown as string)).toBe(false);
  });

  it("runs Attempt 1 in checkout mode when allowed, supporting SHA-256, Sol format, and diff-only downgrade", async () => {
    const seenInputs: SeatExecutionInput[] = [];
    const triadOut = await runSeatWithRetry({
      reviewRunId: "  run-1  ",
      route: makeRoute(),
      headSha: HEAD_SHA256,
      baseBrief: makeBaseBrief(HEAD_SHA256),
      allowCheckout: true,
      executor: async (input) => {
        seenInputs.push(input);
        return {
          ok: true,
          replyText: [
            `HEAD: ${HEAD_SHA256}`,
            "CONTEXT: checkout",
            "VERDICT: APPROVE",
            "SCORE: 10/10",
          ].join("\n"),
          error: null,
          threadId: "thr-1",
          environmentId: "env-1",
        };
      },
    });
    expect(seenInputs).toHaveLength(1);
    expect(seenInputs[0]).toMatchObject({
      reviewRunId: "run-1",
      seatName: "gpt-primary",
      attempt: 1,
      contextMode: "checkout",
      headSha: HEAD_SHA256,
    });
    expect(seenInputs[0]!.prompt).not.toContain("Tool-free mode");
    expect(triadOut).toEqual({
      seatName: "gpt-primary",
      family: "gpt",
      providerId: "codex",
      model: "gpt-6.2-sol",
      reasoningLevel: "high",
      hostId: "host-linux-1",
      context: "checkout",
      ok: true,
      attempts: 1,
      verdict: "APPROVE",
      score: 10,
      findings: [],
      error: null,
      threadIds: ["thr-1"],
      environmentIds: ["env-1"],
    });

    // Sol-loop format + legitimate reviewer downgrade to CONTEXT: diff-only during checkout attempt
    const solBrief = buildSolLoopBrief({
      repoSlug: "danielcor/cloudroom-plugins",
      baseSha: BASE_SHA1,
      headSha: HEAD_SHA1,
      intent: "Review slice",
      diffText: "+ export const x = 1;\n",
      round: 1,
    });
    const solOut = await runSeatWithRetry({
      reviewRunId: "run-sol",
      route: makeRoute(),
      headSha: HEAD_SHA1,
      baseBrief: solBrief,
      allowCheckout: true,
      allowSolFormat: true,
      executor: async () => ({
        ok: true,
        replyText: [
          `HEAD: ${HEAD_SHA1}`,
          "CONTEXT: diff-only",
          "VERDICT: CHANGES",
          "SCORE: 6/10",
          'S1 [should] "src/a.ts":12 Missing bounds guard. Fix: clamp index',
        ].join("\n"),
        error: null,
        threadId: "thr-sol",
        environmentId: null,
      }),
    });
    expect(solOut).toMatchObject({
      ok: true,
      attempts: 1,
      context: "diff-only",
      verdict: "CHANGES",
      score: 6,
      threadIds: ["thr-sol"],
      environmentIds: [],
    });
    expect(solOut.findings).toHaveLength(1);
    expect(solOut.findings[0]).toMatchObject({
      id: "S1",
      severity: "MAJOR",
      file: "src/a.ts",
      line: 12,
    });
  });

  it("forces tool-free diff-only on Attempt 1 for disallowed checkout, cloud/qoder routes, or non-boolean truthy flags", async () => {
    const cases: Array<{ route: Partial<ReviewSeatRoute>; allowCheckout: boolean }> = [
      { route: {}, allowCheckout: false },
      { route: {}, allowCheckout: "true" as unknown as boolean },
      { route: { isCloud: true, hostId: "host-linux-1" }, allowCheckout: true },
      { route: { isCloud: false, hostId: " CLOUD " }, allowCheckout: true },
      { route: { providerId: "QoDeR" }, allowCheckout: true },
    ];

    for (const c of cases) {
      const attempts: SeatContextMode[] = [];
      const toolFreeFlags: boolean[] = [];
      const out = await runSeatWithRetry({
        reviewRunId: "run-force-diff",
        route: makeRoute(c.route),
        headSha: HEAD_SHA1,
        baseBrief: makeBaseBrief(),
        allowCheckout: c.allowCheckout,
        executor: async (input) => {
          attempts.push(input.contextMode);
          toolFreeFlags.push(input.prompt.startsWith("Tool-free mode"));
          // Reviewer dishonestly reports checkout on attempt 1 -> must be rejected and retried
          if (input.attempt === 1) {
            return {
              ok: true,
              replyText: `HEAD: ${HEAD_SHA1}\nCONTEXT: checkout\nVERDICT: APPROVE\nSCORE: 10/10`,
              error: null,
              threadId: "t1",
              environmentId: null,
            };
          }
          return {
            ok: true,
            replyText: `HEAD: ${HEAD_SHA1}\nCONTEXT: diff-only\nVERDICT: APPROVE\nSCORE: 10/10`,
            error: null,
            threadId: "t2",
            environmentId: null,
          };
        },
      });
      expect(attempts).toEqual(["diff-only", "diff-only"]);
      expect(toolFreeFlags).toEqual([true, true]);
      expect(out).toMatchObject({ ok: true, attempts: 2, context: "diff-only" });
    }
  });

  it("retries Attempt 1 parse failure on the same primary route (never fallback) and deduplicates environmentIds", async () => {
    const modelsSeen: string[] = [];
    const promptsSeen: string[] = [];
    const out = await runSeatWithRetry({
      reviewRunId: "run-parse-retry",
      route: makeRoute(),
      fallbackRoute: makeFallbackRoute(),
      headSha: HEAD_SHA1,
      baseBrief: makeBaseBrief(),
      allowCheckout: true,
      executor: async (input) => {
        modelsSeen.push(input.route.model);
        promptsSeen.push(input.prompt);
        if (input.attempt === 1) {
          return {
            ok: true,
            replyText: "not a valid structured review",
            error: null,
            threadId: "thr-a",
            environmentId: "env-shared",
          };
        }
        return {
          ok: true,
          replyText: `HEAD: ${HEAD_SHA1}\nCONTEXT: diff-only\nVERDICT: APPROVE\nSCORE: 10/10`,
          error: null,
          threadId: "thr-b",
          environmentId: " env-shared ",
        };
      },
    });
    expect(modelsSeen).toEqual(["gpt-6.2-sol", "gpt-6.2-sol"]);
    expect(promptsSeen[0]).not.toContain("Tool-free mode");
    expect(promptsSeen[1]).toContain("Tool-free mode");
    expect(out).toMatchObject({
      ok: true,
      attempts: 2,
      context: "diff-only",
      family: "gpt",
      model: "gpt-6.2-sol",
      threadIds: ["thr-a", "thr-b"],
      environmentIds: ["env-shared"],
    });
  });

  it("swaps to fallbackRoute for quota, auth, entitlement, and unknown_model failures while keeping primary seatName", async () => {
    const categories: SeatErrorCategory[] = ["quota", "auth", "entitlement", "unknown_model"];

    for (const category of categories) {
      const inputs: SeatExecutionInput[] = [];
      const out = await runSeatWithRetry({
        reviewRunId: `run-${category}`,
        route: makeRoute(),
        fallbackRoute: makeFallbackRoute(),
        headSha: HEAD_SHA1,
        baseBrief: makeBaseBrief(),
        allowCheckout: true,
        executor: async (input) => {
          inputs.push(input);
          if (input.attempt === 1) {
            return {
              ok: false,
              replyText: null,
              error: `${category} exhausted`,
              errorCategory: category,
              threadId: "t-primary",
              environmentId: "e-primary",
            };
          }
          return {
            ok: true,
            replyText: `HEAD: ${HEAD_SHA1}\nCONTEXT: diff-only\nVERDICT: APPROVE\nSCORE: 10/10`,
            error: null,
            threadId: "t-fallback",
            environmentId: "e-cloud",
          };
        },
      });
      expect(inputs).toHaveLength(2);
      expect(inputs[1]!.seatName).toBe("gpt-primary");
      expect(inputs[1]!.route).toMatchObject({
        seatName: "gpt-primary",
        family: "claude",
        providerId: "claude-code",
        model: "claude-opus-5-5",
        hostId: null,
        isCloud: true,
        source: "fallback",
      });
      expect(inputs[1]!.contextMode).toBe("diff-only");
      expect(out).toMatchObject({
        ok: true,
        attempts: 2,
        seatName: "gpt-primary",
        family: "claude",
        providerId: "claude-code",
        model: "claude-opus-5-5",
        reasoningLevel: "high",
        hostId: null,
        context: "diff-only",
        threadIds: ["t-primary", "t-fallback"],
        environmentIds: ["e-primary", "e-cloud"],
      });
    }
  });

  it("keeps primary route on non-fallback categories or malformed fallbackRoute", async () => {
    for (const category of ["timeout", "other", undefined] as Array<SeatErrorCategory | undefined>) {
      const routesSeen: ReviewSeatRoute[] = [];
      const out = await runSeatWithRetry({
        reviewRunId: "run-no-swap",
        route: makeRoute(),
        fallbackRoute: makeFallbackRoute(),
        headSha: HEAD_SHA1,
        baseBrief: makeBaseBrief(),
        allowCheckout: true,
        executor: async (input) => {
          routesSeen.push(input.route);
          return {
            ok: false,
            replyText: null,
            error: "transient",
            ...(category ? { errorCategory: category } : {}),
            threadId: null,
            environmentId: null,
          };
        },
      });
      expect(routesSeen[1]!.model).toBe("gpt-6.2-sol");
      expect(out).toMatchObject({
        ok: false,
        attempts: 2,
        model: "gpt-6.2-sol",
        error: "attempt 1: transient; attempt 2: transient",
      });
    }

    // Malformed fallbackRoute even on quota must stay on primary route
    const models: string[] = [];
    const malformedFallback = await runSeatWithRetry({
      reviewRunId: "run-bad-fallback",
      route: makeRoute(),
      fallbackRoute: { ...makeFallbackRoute(), model: "   " },
      headSha: HEAD_SHA1,
      baseBrief: makeBaseBrief(),
      allowCheckout: true,
      executor: async (input) => {
        models.push(input.route.model);
        if (input.attempt === 1) {
          return {
            ok: false,
            replyText: null,
            error: "quota hit",
            errorCategory: "quota",
            threadId: null,
            environmentId: null,
          };
        }
        return {
          ok: true,
          replyText: `HEAD: ${HEAD_SHA1}\nCONTEXT: diff-only\nVERDICT: APPROVE\nSCORE: 10/10`,
          error: null,
          threadId: null,
          environmentId: null,
        };
      },
    });
    expect(models).toEqual(["gpt-6.2-sol", "gpt-6.2-sol"]);
    expect(malformedFallback.ok).toBe(true);
  });

  it("handles executor throws, missing replyText, invalid returns, and route mutation isolation", async () => {
    const callerRoute = makeRoute();
    const outThrow1 = await runSeatWithRetry({
      reviewRunId: "run-throw-1",
      route: callerRoute,
      fallbackRoute: makeFallbackRoute(),
      headSha: HEAD_SHA1,
      baseBrief: makeBaseBrief(),
      allowCheckout: true,
      executor: async (input) => {
        // Attempt mutating the route passed to the executor
        input.route.model = "mutated-by-executor";
        input.route.hostId = "evil-host";
        if (input.attempt === 1) {
          throw new Error("network reset");
        }
        return {
          ok: true,
          replyText: `HEAD: ${HEAD_SHA1}\nCONTEXT: diff-only\nVERDICT: APPROVE\nSCORE: 10/10`,
          error: null,
          threadId: "t2",
          environmentId: null,
        };
      },
    });
    expect(callerRoute.model).toBe("gpt-6.2-sol");
    expect(callerRoute.hostId).toBe("host-linux-1");
    expect(outThrow1).toMatchObject({
      ok: true,
      attempts: 2,
      model: "gpt-6.2-sol",
      hostId: "host-linux-1",
      threadIds: ["t2"],
    });

    // Attempt 1 missing replyText (with ok: true) + Attempt 2 throwing preserves attempt 1 IDs
    const outThrow2 = await runSeatWithRetry({
      reviewRunId: "run-throw-2",
      route: makeRoute(),
      headSha: HEAD_SHA1,
      baseBrief: makeBaseBrief(),
      allowCheckout: false,
      executor: async (input) => {
        if (input.attempt === 1) {
          return {
            ok: true,
            replyText: null,
            error: null,
            threadId: "thr-1",
            environmentId: "env-1",
          };
        }
        throw "fatal crash";
      },
    });
    expect(outThrow2).toEqual({
      seatName: "gpt-primary",
      family: "gpt",
      providerId: "codex",
      model: "gpt-6.2-sol",
      reasoningLevel: "high",
      hostId: "host-linux-1",
      context: null,
      ok: false,
      attempts: 2,
      verdict: null,
      score: null,
      findings: [],
      error: "attempt 1: seat returned ok without reply text; attempt 2: executor threw: fatal crash",
      threadIds: ["thr-1"],
      environmentIds: ["env-1"],
    });

    // Invalid non-object return from executor fails closed
    const badReturn = await runSeatWithRetry({
      reviewRunId: "run-bad-ret",
      route: makeRoute(),
      headSha: HEAD_SHA1,
      baseBrief: makeBaseBrief(),
      allowCheckout: false,
      executor: async () => null as unknown as never,
    });
    expect(badReturn.ok).toBe(false);
    expect(badReturn.attempts).toBe(2);
    expect(badReturn.error).toContain("executor returned invalid result");

    // S2: Non-boolean ok ("true") with errorCategory: "auth" fails closed as uncategorized failure (never fallback)
    const modelsNonBoolOk: string[] = [];
    const nonBoolOkOut = await runSeatWithRetry({
      reviewRunId: "run-non-bool-ok",
      route: makeRoute(),
      fallbackRoute: makeFallbackRoute(),
      headSha: HEAD_SHA1,
      baseBrief: makeBaseBrief(),
      allowCheckout: false,
      executor: async (input) => {
        modelsNonBoolOk.push(input.route.model);
        if (input.attempt === 1) {
          return {
            ok: "true" as unknown as boolean,
            errorCategory: "auth",
            replyText: null,
            error: null,
            threadId: "t-non-bool-ok",
            environmentId: null,
          };
        }
        return {
          ok: false,
          replyText: null,
          error: "still broken",
          threadId: null,
          environmentId: null,
        };
      },
    });
    expect(modelsNonBoolOk).toEqual(["gpt-6.2-sol", "gpt-6.2-sol"]);
    expect(nonBoolOkOut).toMatchObject({
      ok: false,
      attempts: 2,
      model: "gpt-6.2-sol",
      threadIds: ["t-non-bool-ok"],
      error: "attempt 1: executor returned invalid result: non-boolean ok; attempt 2: still broken",
    });

    // S1: Unstringifiable rejections (Object.create(null) and throwing toString()) never escape invokeExecutorSafely
    const unstringifiableRetry = await runSeatWithRetry({
      reviewRunId: "run-null-proto-throw",
      route: makeRoute(),
      headSha: HEAD_SHA1,
      baseBrief: makeBaseBrief(),
      allowCheckout: false,
      executor: async (input) => {
        if (input.attempt === 1) {
          throw Object.create(null);
        }
        return {
          ok: true,
          replyText: `HEAD: ${HEAD_SHA1}\nCONTEXT: diff-only\nVERDICT: APPROVE\nSCORE: 10/10`,
          error: null,
          threadId: "t-recovered",
          environmentId: null,
        };
      },
    });
    expect(unstringifiableRetry).toMatchObject({
      ok: true,
      attempts: 2,
      context: "diff-only",
      threadIds: ["t-recovered"],
    });

    const unstringifiableBoth = await runSeatWithRetry({
      reviewRunId: "run-throwing-tostring",
      route: makeRoute(),
      headSha: HEAD_SHA1,
      baseBrief: makeBaseBrief(),
      allowCheckout: false,
      executor: async (input) => {
        if (input.attempt === 1) {
          return {
            ok: false,
            replyText: null,
            error: "timeout",
            threadId: "t-first",
            environmentId: "e-first",
          };
        }
        throw {
          toString() {
            throw new Error("cannot stringify");
          },
        };
      },
    });
    expect(unstringifiableBoth).toMatchObject({
      ok: false,
      attempts: 2,
      threadIds: ["t-first"],
      environmentIds: ["e-first"],
      error:
        "attempt 1: timeout; attempt 2: executor threw: executor threw an unstringifiable error",
    });
  });

  it("captures route properties once without re-reading fluctuating or throwing getters (S3)", async () => {
    let validModelReads = 0;
    const oneReadValidRoute = makeRoute();
    Object.defineProperty(oneReadValidRoute, "model", {
      enumerable: true,
      get() {
        validModelReads += 1;
        return validModelReads === 1 ? "gpt-6.2-sol" : (null as unknown as string);
      },
    });

    const validOut = await runSeatWithRetry({
      reviewRunId: "run-single-read-valid",
      route: oneReadValidRoute,
      headSha: HEAD_SHA1,
      baseBrief: makeBaseBrief(),
      allowCheckout: true,
      executor: async () => ({
        ok: true,
        replyText: `HEAD: ${HEAD_SHA1}\nCONTEXT: checkout\nVERDICT: APPROVE\nSCORE: 10/10`,
        error: null,
        threadId: "thr-once",
        environmentId: null,
      }),
    });
    expect(validModelReads).toBe(1);
    expect(validOut).toMatchObject({ ok: true, attempts: 1, model: "gpt-6.2-sol" });

    let invalidModelReads = 0;
    let invalidCalls = 0;
    const oneReadInvalidRoute = makeRoute({ isCloud: "false" as unknown as boolean });
    Object.defineProperty(oneReadInvalidRoute, "model", {
      enumerable: true,
      get() {
        invalidModelReads += 1;
        if (invalidModelReads > 1) {
          throw new Error("model getter read twice");
        }
        return "gpt-6.2-sol";
      },
    });
    const invalidDiagOut = await runSeatWithRetry({
      reviewRunId: "run-single-read-invalid",
      route: oneReadInvalidRoute,
      headSha: HEAD_SHA1,
      baseBrief: makeBaseBrief(),
      allowCheckout: true,
      executor: async () => {
        invalidCalls += 1;
        throw new Error("should not execute");
      },
    });
    expect(invalidModelReads).toBe(1);
    expect(invalidCalls).toBe(0);
    expect(invalidDiagOut).toMatchObject({
      ok: false,
      attempts: 0,
      model: "gpt-6.2-sol",
      error: "invalid primary seat route",
    });

    const throwingGetterRoute = makeRoute();
    Object.defineProperty(throwingGetterRoute, "model", {
      enumerable: true,
      get() {
        throw new Error("getter exploded");
      },
    });
    const throwingOut = await runSeatWithRetry({
      reviewRunId: "run-throwing-getter",
      route: throwingGetterRoute,
      headSha: HEAD_SHA1,
      baseBrief: makeBaseBrief(),
      allowCheckout: true,
      executor: async () => {
        throw new Error("should not execute");
      },
    });
    expect(throwingOut).toMatchObject({
      ok: false,
      attempts: 0,
      model: "",
      error: "invalid primary seat route",
    });
  });

  it("fails closed up front with attempts=0 and zero executor calls on invalid inputs", async () => {
    let calls = 0;
    const countingExecutor = async () => {
      calls += 1;
      return {
        ok: true,
        replyText: `HEAD: ${HEAD_SHA1}\nCONTEXT: diff-only\nVERDICT: APPROVE\nSCORE: 10/10`,
        error: null,
        threadId: null,
        environmentId: null,
      };
    };

    const badHead = await runSeatWithRetry({
      reviewRunId: "run-1",
      route: makeRoute(),
      headSha: "short-sha",
      baseBrief: makeBaseBrief(),
      allowCheckout: true,
      executor: countingExecutor,
    });
    expect(badHead).toMatchObject({ ok: false, attempts: 0, error: "invalid headSha" });

    const badBrief = await runSeatWithRetry({
      reviewRunId: "run-1",
      route: makeRoute(),
      headSha: HEAD_SHA1,
      baseBrief: "   ",
      allowCheckout: true,
      executor: countingExecutor,
    });
    expect(badBrief).toMatchObject({ ok: false, attempts: 0, error: "invalid baseBrief" });

    const badRunId = await runSeatWithRetry({
      reviewRunId: "  ",
      route: makeRoute(),
      headSha: HEAD_SHA1,
      baseBrief: makeBaseBrief(),
      allowCheckout: true,
      executor: countingExecutor,
    });
    expect(badRunId).toMatchObject({ ok: false, attempts: 0, error: "invalid reviewRunId" });

    const badRoute = await runSeatWithRetry({
      reviewRunId: "run-1",
      route: makeRoute({ isCloud: "false" as unknown as boolean }),
      headSha: HEAD_SHA1,
      baseBrief: makeBaseBrief(),
      allowCheckout: true,
      executor: countingExecutor,
    });
    expect(badRoute).toMatchObject({ ok: false, attempts: 0, error: "invalid primary seat route" });

    expect(calls).toBe(0);
  });

  it("integrates directly with buildReviewBrief and mergeSeatFindings", async () => {
    const outcome = await runSeatWithRetry({
      reviewRunId: "run-e2e",
      route: makeRoute({ seatName: "claude", family: "claude" }),
      headSha: HEAD_SHA1,
      baseBrief: makeBaseBrief(),
      allowCheckout: true,
      executor: async () => ({
        ok: true,
        replyText: [
          `HEAD: ${HEAD_SHA1}`,
          "CONTEXT: checkout",
          "VERDICT: CHANGES",
          "SCORE: 4/10",
          'F1 [BLOCKER] "./src/order.ts":42 Order validation allows negative qty. Evidence: qty <= 0 missing. Fix: Reject non-positive qty',
        ].join("\n"),
        error: null,
        threadId: "thr-e2e",
        environmentId: null,
      }),
    });

    expect(outcome.ok).toBe(true);
    const merged = mergeSeatFindings([outcome]);
    expect(merged).toEqual([
      {
        id: "F1",
        severity: "BLOCKER",
        file: "src/order.ts",
        line: 42,
        claim: "Order validation allows negative qty.",
        evidence: "qty <= 0 missing.",
        fix: "Reject non-positive qty",
        raisers: ["claude"],
        shared: false,
        status: "open",
      },
    ]);
  });
});
