import { describe, expect, it, vi } from "vitest";
import {
  runTriadReview,
  type TriadReviewInput,
  type TriadReviewSeatExecutor,
  type TriadReviewSeatOutcome,
  type TriadReviewSeatRoute,
  type TriadReviewSeatRunnerParams,
} from "../src/review/triad.js";

const BASE_SHA = "1".repeat(40);
const HEAD_SHA = "2".repeat(40);

function makeRoute(
  seatName: string,
  family: string,
  overrides: Partial<TriadReviewSeatRoute> = {},
): TriadReviewSeatRoute {
  return {
    seatName,
    family,
    providerId: family === "anthropic" ? "claude" : family === "openai" ? "codex" : family,
    model: `${family}-model`,
    reasoningLevel: "high",
    hostId: "host-local",
    isCloud: false,
    routeId: `route-${seatName}`,
    source: "dispatch",
    ...overrides,
  };
}

function defaultTriadSeats(): TriadReviewSeatRoute[] {
  return [
    makeRoute("seat-anthropic", "anthropic"),
    makeRoute("seat-openai", "openai"),
    makeRoute("seat-xai", "xai", { isCloud: true, hostId: null }),
  ];
}

function makeInput(overrides: Partial<TriadReviewInput> = {}): TriadReviewInput {
  return {
    reviewRunId: "triad-run-1",
    repoSlug: "owner/repo",
    baseSha: BASE_SHA,
    headSha: HEAD_SHA,
    intent: "Harden 3-family Triad review orchestrator",
    outOfScope: "UI panels",
    checks: "vitest green",
    diffText: "diff --git a/src/a.ts b/src/a.ts\n+export const y = 2;\n",
    seats: defaultTriadSeats(),
    allowCheckout: true,
    ...overrides,
  };
}

const dummyExecutor: TriadReviewSeatExecutor = async () => ({
  ok: true,
  replyText: null,
  error: null,
  threadId: "thr_1",
  environmentId: "env_1",
});

function outcomeForRoute(
  route: TriadReviewSeatRoute,
  overrides: Partial<TriadReviewSeatOutcome> = {},
): TriadReviewSeatOutcome {
  return {
    seatName: route.seatName,
    family: route.family,
    providerId: route.providerId,
    model: route.model,
    reasoningLevel: route.reasoningLevel,
    hostId: route.hostId,
    context: route.isCloud ? "diff-only" : "checkout",
    ok: true,
    attempts: 1,
    verdict: "APPROVE",
    score: 10,
    findings: [],
    error: null,
    threadIds: [`thr-${route.seatName}`],
    environmentIds: [`env-${route.seatName}`],
    ...overrides,
  };
}

function createDeferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
} {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

describe("3-family triad review orchestrator (PR 3A-1g)", () => {
  it("runs all 3 distinct-family seats concurrently before any settles and returns APPROVE with meanScore 10 (S6)", async () => {
    const calls: TriadReviewSeatRunnerParams[] = [];
    const deferreds = new Map<string, ReturnType<typeof createDeferred<TriadReviewSeatOutcome>>>();
    const allStarted = createDeferred<void>();

    const runSeat = vi.fn(async (params: TriadReviewSeatRunnerParams) => {
      calls.push(params);
      const d = createDeferred<TriadReviewSeatOutcome>();
      deferreds.set(params.route.seatName, d);
      if (deferreds.size === 3) {
        allStarted.resolve();
      }
      return await d.promise;
    });

    const runPromise = runTriadReview(makeInput(), dummyExecutor, runSeat);

    // Wait until all 3 seats have started concurrently before releasing any of them
    await allStarted.promise;
    expect(runSeat).toHaveBeenCalledTimes(3);
    expect([...deferreds.keys()]).toEqual(["seat-anthropic", "seat-openai", "seat-xai"]);

    for (const call of calls) {
      deferreds.get(call.route.seatName)!.resolve(outcomeForRoute(call.route));
    }

    const out = await runPromise;

    expect(out.verdict).toBe("APPROVE");
    expect(out.validSeats).toBe(3);
    expect(out.targetSeats).toBe(3);
    expect(out.meanScore).toBe(10);
    expect(out.findings).toEqual([]);
    expect(out.seatOutcomes.map((s) => s.seatName)).toEqual([
      "seat-anthropic",
      "seat-openai",
      "seat-xai",
    ]);

    for (const call of calls) {
      expect(call.reviewRunId).toBe("triad-run-1");
      expect(call.headSha).toBe(HEAD_SHA);
      expect(call.allowCheckout).toBe(true);
      expect(call.allowSolFormat).toBe(false);
      expect(call.fallbackRoute).toBeNull();
      expect(call.executor).toBe(dummyExecutor);
      expect(call.baseBrief).toContain(`Repo: owner/repo  Base: ${BASE_SHA}  Head: ${HEAD_SHA}`);
      expect(call.baseBrief).toContain("Intent: Harden 3-family Triad review orchestrator");
    }
  });

  it("merges cross-seat consensus and computes rounded 2-decimal meanScore while preserving path bytes and long evidence", async () => {
    const longEvidence = `${"X".repeat(4001)} trace`;
    const out = await runTriadReview(makeInput(), dummyExecutor, async (params) => {
      if (params.route.family === "anthropic") {
        return outcomeForRoute(params.route, {
          verdict: "CHANGES",
          score: 7,
          findings: [
            {
              id: "F1",
              severity: "MAJOR",
              file: "src/report.ts ",
              line: 42,
              claim: "Missing null guard",
              evidence: longEvidence,
              fix: "Check null before dereference",
            },
          ],
        });
      }
      if (params.route.family === "openai") {
        return outcomeForRoute(params.route, {
          verdict: "CHANGES",
          score: 8,
          findings: [
            {
              id: "F1",
              severity: "MINOR",
              file: "src/report.ts ",
              line: 42,
              claim: "Missing null guard",
              evidence: "Line 42 dereference",
              fix: "Guard null cleanly",
            },
          ],
        });
      }
      return outcomeForRoute(params.route, {
        verdict: "APPROVE",
        score: 10,
      });
    });

    expect(out.verdict).toBe("CHANGES");
    expect(out.validSeats).toBe(3);
    expect(out.targetSeats).toBe(3);
    expect(out.meanScore).toBe(8.33);
    expect(out.findings).toHaveLength(1);
    expect(out.findings[0]).toEqual(
      expect.objectContaining({
        severity: "MAJOR",
        file: "src/report.ts ",
        line: 42,
        shared: true,
        raisers: ["seat-anthropic", "seat-openai"],
        evidence: longEvidence,
      }),
    );
  });

  it("normalizes cloud host aliases before calling runSeat, prevents duplicate target selection across families, and finds compatible seatName subsets (S1, S2, S3)", async () => {
    // S1: { isCloud: false, hostId: null } and { isCloud: false, hostId: "Cloud" } normalize to { isCloud: true, hostId: null }
    const seenRoutes: TriadReviewSeatRoute[] = [];
    const seenFallbacks: Array<TriadReviewSeatRoute | null | undefined> = [];
    const cloudNormOut = await runTriadReview(
      makeInput({
        seats: [
          makeRoute("s1", "anthropic", { isCloud: false, hostId: null, routeId: "r1" }),
          makeRoute("s2", "openai", { isCloud: false, hostId: "Cloud", routeId: "r2" }),
          makeRoute("s3", "xai", { isCloud: false, hostId: "host-local", routeId: "r3" }),
        ],
        fallbackPool: [
          makeRoute("fb-alias", "google", {
            providerId: "claude",
            model: "anthropic-model",
            reasoningLevel: "high",
            hostId: "Cloud",
            isCloud: true,
            routeId: "r-fb-alias",
            source: "fallback",
          }),
          makeRoute("fb-real", "qwen", {
            providerId: "qwen",
            model: "qwen3-coder",
            reasoningLevel: "high",
            hostId: "host-local",
            isCloud: false,
            routeId: "r-fb-qwen",
            source: "fallback",
          }),
        ],
      }),
      dummyExecutor,
      async (params) => {
        seenRoutes.push(params.route);
        seenFallbacks.push(params.fallbackRoute);
        // Attempted checkout on normalized cloud s1 must fail closed!
        if (params.route.seatName === "s1") {
          return outcomeForRoute(params.route, { context: "checkout" });
        }
        return outcomeForRoute(params.route);
      },
    );
    expect(seenRoutes[0]).toEqual(expect.objectContaining({ isCloud: true, hostId: null }));
    expect(seenRoutes[1]).toEqual(expect.objectContaining({ isCloud: true, hostId: null }));
    // Alias fallback targeting same model on cloud was skipped in favor of qwen!
    expect(seenFallbacks[0]).toEqual(expect.objectContaining({ routeId: "r-fb-qwen", family: "qwen" }));
    expect(cloudNormOut.verdict).toBe("INCOMPLETE");
    expect(cloudNormOut.validSeats).toBe(2);
    expect(cloudNormOut.seatOutcomes[0]?.ok).toBe(false);

    // S2: Two differently-labeled primaries targeting the same canonical cloud route + 1 other seat cannot APPROVE
    const sameTargetTwoFamilies = await runTriadReview(
      makeInput({
        seats: [
          makeRoute("seat-1", "anthropic", {
            providerId: "claude",
            model: "shared-model",
            hostId: null,
            isCloud: false,
            routeId: "r-s1",
          }),
          makeRoute("seat-2", "claude-alt", {
            providerId: "claude",
            model: "shared-model",
            hostId: "Cloud",
            isCloud: true,
            routeId: "r-s2",
          }),
          makeRoute("seat-3", "openai", { hostId: "host-local", isCloud: false, routeId: "r-s3" }),
        ],
      }),
      dummyExecutor,
      async (params) => outcomeForRoute(params.route),
    );
    expect(sameTargetTwoFamilies.verdict).toBe("INCOMPLETE");
    expect(sameTargetTwoFamilies.validSeats).toBe(2);

    // Adding a 3rd independent target after a same-target alias selects 3 independent seats and approves
    const withFourthIndependent = await runTriadReview(
      makeInput({
        seats: [
          makeRoute("seat-1", "anthropic", {
            providerId: "claude",
            model: "shared-model",
            hostId: null,
            isCloud: false,
            routeId: "r-s1",
          }),
          makeRoute("seat-2", "claude-alt", {
            providerId: "claude",
            model: "shared-model",
            hostId: "Cloud",
            isCloud: true,
            routeId: "r-s2",
          }),
          makeRoute("seat-3", "openai", { hostId: "host-local", isCloud: false, routeId: "r-s3" }),
          makeRoute("seat-4", "xai", { hostId: null, isCloud: true, routeId: "r-s4" }),
        ],
      }),
      dummyExecutor,
      async (params) => outcomeForRoute(params.route),
    );
    expect(withFourthIndependent.verdict).toBe("APPROVE");
    expect(withFourthIndependent.validSeats).toBe(3);
    expect(withFourthIndependent.seatOutcomes.map((s) => s.seatName)).toEqual([
      "seat-1",
      "seat-3",
      "seat-4",
    ]);

    // S3: Compatible subset selection despite earlier seatName collisions
    const subset1 = await runTriadReview(
      makeInput({
        seats: [
          makeRoute("alpha", "a"),
          makeRoute("beta", "a"),
          makeRoute("beta", "b"),
          makeRoute("gamma", "c"),
        ],
      }),
      dummyExecutor,
      async (params) => outcomeForRoute(params.route),
    );
    expect(subset1.verdict).toBe("APPROVE");
    expect(subset1.seatOutcomes.map((s) => `${s.family}/${s.seatName}`)).toEqual([
      "a/alpha",
      "b/beta",
      "c/gamma",
    ]);

    const subset2 = await runTriadReview(
      makeInput({
        seats: [
          makeRoute("alpha", "a"),
          makeRoute("beta", "a"),
          makeRoute("alpha", "b"),
          makeRoute("gamma", "c"),
        ],
      }),
      dummyExecutor,
      async (params) => outcomeForRoute(params.route),
    );
    expect(subset2.verdict).toBe("APPROVE");
    expect(subset2.seatOutcomes.map((s) => `${s.family}/${s.seatName}`)).toEqual([
      "a/beta",
      "b/alpha",
      "c/gamma",
    ]);
  });

  it("stops reading primary and fallback arrays once slots are filled including >128-element pools without invoking later getters (S5)", async () => {
    let fourthPrimaryGetterCalled = false;
    const seatsWithTrailingGetter: TriadReviewSeatRoute[] = [
      makeRoute("s1", "anthropic"),
      makeRoute("s2", "openai"),
      makeRoute("s3", "xai"),
    ];
    Object.defineProperty(seatsWithTrailingGetter, "3", {
      enumerable: true,
      configurable: true,
      get() {
        fourthPrimaryGetterCalled = true;
        return makeRoute("s4", "google");
      },
    });

    let fourthFallbackGetterCalled = false;
    const fallbacksWithTrailingGetter: TriadReviewSeatRoute[] = [
      makeRoute("fb1", "google", { source: "fallback" }),
      makeRoute("fb2", "qwen", { source: "fallback" }),
      makeRoute("fb3", "deepseek", { source: "fallback" }),
    ];
    Object.defineProperty(fallbacksWithTrailingGetter, "3", {
      enumerable: true,
      configurable: true,
      get() {
        fourthFallbackGetterCalled = true;
        return makeRoute("fb4", "mistral", { source: "fallback" });
      },
    });

    const out = await runTriadReview(
      makeInput({
        seats: seatsWithTrailingGetter,
        fallbackPool: fallbacksWithTrailingGetter,
      }),
      dummyExecutor,
      async (params) => outcomeForRoute(params.route),
    );
    expect(out.verdict).toBe("APPROVE");
    expect(fourthPrimaryGetterCalled).toBe(false);
    expect(fourthFallbackGetterCalled).toBe(false);

    // 129-length pools filling slots in indices 0..2 must succeed without inspecting index 128
    const longPrimaries: TriadReviewSeatRoute[] = [
      makeRoute("lp1", "anthropic"),
      makeRoute("lp2", "openai"),
      makeRoute("lp3", "xai"),
      ...Array.from({ length: 125 }, (_, i) => makeRoute(`pad-p-${i}`, "anthropic")),
    ];
    longPrimaries.length = 129;
    let tailPrimaryGetterCalled = false;
    Object.defineProperty(longPrimaries, "128", {
      enumerable: true,
      configurable: true,
      get() {
        tailPrimaryGetterCalled = true;
        return makeRoute("tail-p", "google");
      },
    });

    const longFallbacks: TriadReviewSeatRoute[] = [
      makeRoute("lfb1", "google", { source: "fallback" }),
      makeRoute("lfb2", "qwen", { source: "fallback" }),
      makeRoute("lfb3", "deepseek", { source: "fallback" }),
      ...Array.from({ length: 125 }, (_, i) =>
        makeRoute(`pad-f-${i}`, "google", { source: "fallback" }),
      ),
    ];
    longFallbacks.length = 129;
    let tailFallbackGetterCalled = false;
    Object.defineProperty(longFallbacks, "128", {
      enumerable: true,
      configurable: true,
      get() {
        tailFallbackGetterCalled = true;
        return makeRoute("tail-f", "mistral", { source: "fallback" });
      },
    });

    const out129 = await runTriadReview(
      makeInput({ seats: longPrimaries, fallbackPool: longFallbacks }),
      dummyExecutor,
      async (params) => outcomeForRoute(params.route),
    );
    expect(out129.verdict).toBe("APPROVE");
    expect(tailPrimaryGetterCalled).toBe(false);
    expect(tailFallbackGetterCalled).toBe(false);

    // 129-length fallbackPool of ineligible routes still runs all 3 primaries (leaving unfilled fallback slots null)
    const ineligibleFallbacks129: TriadReviewSeatRoute[] = Array.from({ length: 128 }, (_, i) =>
      makeRoute(`inelig-fb-${i}`, "anthropic", { source: "fallback" }),
    );
    ineligibleFallbacks129.length = 129;
    let ineligFbTailGetterCalled = false;
    Object.defineProperty(ineligibleFallbacks129, "128", {
      enumerable: true,
      configurable: true,
      get() {
        ineligFbTailGetterCalled = true;
        return makeRoute("fb-tail", "google", { source: "fallback" });
      },
    });

    const outWithIneligFallbacks = await runTriadReview(
      makeInput({ fallbackPool: ineligibleFallbacks129 }),
      dummyExecutor,
      async (params) => {
        expect(params.fallbackRoute).toBeNull();
        if (params.route.seatName === "seat-anthropic") {
          return outcomeForRoute(params.route, {
            verdict: "CHANGES",
            score: 3,
            findings: [
              {
                id: "F1",
                severity: "BLOCKER",
                file: "src/auth.ts",
                line: 10,
                claim: "Auth bypass",
                evidence: "Line 10 skips validation",
                fix: "Enforce token check",
              },
            ],
          });
        }
        return outcomeForRoute(params.route);
      },
    );
    expect(ineligFbTailGetterCalled).toBe(false);
    expect(outWithIneligFallbacks.verdict).toBe("CHANGES");
    expect(outWithIneligFallbacks.validSeats).toBe(3);
    expect(outWithIneligFallbacks.findings).toHaveLength(1);

    // 129-length seats pool with only 2 compatible families in 0..127 still runs those 2 seats without reading index 128
    const twoFam129: TriadReviewSeatRoute[] = [
      makeRoute("p-anth", "anthropic"),
      makeRoute("p-openai", "openai"),
      ...Array.from({ length: 126 }, (_, i) => makeRoute(`pad-same-${i}`, "anthropic")),
    ];
    twoFam129.length = 129;
    let twoFamTailGetterCalled = false;
    Object.defineProperty(twoFam129, "128", {
      enumerable: true,
      configurable: true,
      get() {
        twoFamTailGetterCalled = true;
        return makeRoute("p-xai", "xai");
      },
    });

    const outTwoApprove = await runTriadReview(
      makeInput({ seats: twoFam129 }),
      dummyExecutor,
      async (params) => outcomeForRoute(params.route),
    );
    expect(twoFamTailGetterCalled).toBe(false);
    expect(outTwoApprove.verdict).toBe("INCOMPLETE");
    expect(outTwoApprove.validSeats).toBe(2);
    expect(outTwoApprove.seatOutcomes.map((s) => s.seatName)).toEqual(["p-anth", "p-openai"]);

    const outTwoBlocker = await runTriadReview(
      makeInput({ seats: twoFam129 }),
      dummyExecutor,
      async (params) => {
        if (params.route.seatName === "p-anth") {
          return outcomeForRoute(params.route, {
            verdict: "CHANGES",
            score: 2,
            findings: [
              {
                id: "F1",
                severity: "BLOCKER",
                file: "src/order.ts",
                line: 5,
                claim: "Missing size validation",
                evidence: "Line 5 accepts negative qty",
                fix: "Reject qty <= 0",
              },
            ],
          });
        }
        return outcomeForRoute(params.route);
      },
    );
    expect(twoFamTailGetterCalled).toBe(false);
    expect(outTwoBlocker.verdict).toBe("CHANGES");
    expect(outTwoBlocker.validSeats).toBe(2);
    expect(outTwoBlocker.findings).toHaveLength(1);
  });

  it("excludes primary and duplicate fallback families, deduplicates fallback assignments, and bounds/dedups failed attribution (S4, S8)", async () => {
    const primaryAnth = makeRoute("seat-anth", "anthropic", {
      providerId: "Claude",
      model: "Claude-Opus-4-6",
      hostId: null,
      isCloud: true,
      routeId: "r-anth",
    });
    const primaryOpenai = makeRoute("seat-openai", "openai");
    const primaryXai = makeRoute("seat-xai", "xai");

    const fbPrimaryFam = makeRoute("fb-anth", "Anthropic", {
      providerId: "claude",
      model: "claude-sonnet",
      hostId: null,
      isCloud: true,
      routeId: "r-fb-anth",
      source: "fallback",
    });
    const fbGoogle = makeRoute("fb-google", "google", {
      providerId: "gemini",
      model: "gemini-3-pro",
      hostId: null,
      isCloud: true,
      routeId: "r-google",
      source: "fallback",
    });
    const fbGoogleDup = makeRoute("fb-google-dup", "Google", {
      providerId: "gemini",
      model: "gemini-3-flash",
      hostId: "host-local",
      isCloud: false,
      routeId: "r-google-dup",
      source: "fallback",
    });
    const fbQwen = makeRoute("fb-qwen", "qwen", {
      providerId: "qwen",
      model: "qwen3-coder",
      hostId: "host-local",
      isCloud: false,
      routeId: "r-qwen",
      source: "fallback",
    });

    const assignedFallbacks: Array<{ primary: string; fallback: TriadReviewSeatRoute | null }> = [];
    const outFallbackSuccess = await runTriadReview(
      makeInput({
        seats: [primaryAnth, primaryOpenai, primaryXai],
        fallbackPool: [fbPrimaryFam, fbGoogle, fbGoogleDup, fbQwen],
      }),
      dummyExecutor,
      async (params) => {
        assignedFallbacks.push({
          primary: params.route.seatName,
          fallback: params.fallbackRoute ?? null,
        });
        if (params.route.seatName === "seat-anth") {
          return {
            seatName: "seat-anth",
            family: "google",
            providerId: "gemini",
            model: "gemini-3-pro",
            reasoningLevel: "high",
            hostId: null,
            context: "diff-only",
            ok: true,
            attempts: 2,
            verdict: "APPROVE",
            score: 10,
            findings: [],
            error: null,
            threadIds: ["thr-1", "thr-2"],
            environmentIds: ["env-1", "env-2"],
          };
        }
        return outcomeForRoute(params.route);
      },
    );
    expect(assignedFallbacks).toEqual([
      { primary: "seat-anth", fallback: expect.objectContaining({ routeId: "r-google", family: "google" }) },
      { primary: "seat-openai", fallback: expect.objectContaining({ routeId: "r-qwen", family: "qwen" }) },
      { primary: "seat-xai", fallback: null },
    ]);
    expect(outFallbackSuccess.verdict).toBe("APPROVE");
    expect(outFallbackSuccess.validSeats).toBe(3);

    // S4: spoofed route OR invalid/duplicate ID count for attempts resets attribution on ok=false
    const failAttributionOut = await runTriadReview(
      makeInput({
        seats: [primaryAnth, primaryOpenai, primaryXai],
        fallbackPool: [fbGoogle, fbQwen],
      }),
      dummyExecutor,
      async (params) => {
        if (params.route.seatName === "seat-anth") {
          return {
            seatName: "seat-anth",
            family: "rogue",
            providerId: "evil",
            model: "evil-model",
            reasoningLevel: "high",
            hostId: "host-evil",
            context: null,
            ok: false,
            attempts: 99,
            verdict: null,
            score: null,
            findings: [],
            error: "spoofed failure detail",
            threadIds: ["thr-spoof"],
            environmentIds: ["env-spoof"],
          };
        }
        if (params.route.seatName === "seat-openai") {
          return {
            seatName: "seat-openai",
            family: "qwen",
            providerId: "qwen",
            model: "qwen3-coder",
            reasoningLevel: "high",
            hostId: "host-local",
            context: null,
            ok: false,
            attempts: 2,
            verdict: null,
            score: null,
            findings: [],
            error: "attempt 1: quota; attempt 2: retry failed",
            threadIds: ["thr-1", "thr-2"],
            environmentIds: [],
          };
        }
        // attempts=0 paired with non-empty threadIds is impossible and must reset
        return {
          ...outcomeForRoute(params.route),
          context: null,
          ok: false,
          attempts: 0,
          verdict: null,
          score: null,
          error: "bad zero-attempt ids",
          threadIds: ["thr-impossible"],
          environmentIds: [],
        };
      },
    );

    expect(failAttributionOut.verdict).toBe("INCOMPLETE");
    expect(failAttributionOut.validSeats).toBe(0);
    expect(failAttributionOut.seatOutcomes[0]).toEqual({
      seatName: "seat-anth",
      family: "anthropic",
      providerId: "Claude",
      model: "Claude-Opus-4-6",
      reasoningLevel: "high",
      hostId: null,
      context: null,
      ok: false,
      attempts: 0,
      verdict: null,
      score: null,
      findings: [],
      error: "Seat runner returned an invalid failure outcome.",
      threadIds: [],
      environmentIds: [],
    });
    expect(failAttributionOut.seatOutcomes[1]).toEqual(
      expect.objectContaining({
        seatName: "seat-openai",
        family: "qwen",
        attempts: 2,
        error: "attempt 1: quota; attempt 2: retry failed",
        threadIds: ["thr-1", "thr-2"],
      }),
    );
    expect(failAttributionOut.seatOutcomes[2]).toEqual(
      expect.objectContaining({
        seatName: "seat-xai",
        attempts: 0,
        threadIds: [],
        environmentIds: [],
        error: "Seat runner returned an invalid failure outcome.",
      }),
    );

    // S4: attempts=1 with 2 threadIds or attempts=2 with duplicate environmentIds on ok=false also resets
    const badIdCountsOut = await runTriadReview(
      makeInput({
        seats: [primaryAnth, primaryOpenai, primaryXai],
        fallbackPool: [fbGoogle, fbQwen],
      }),
      dummyExecutor,
      async (params) => {
        if (params.route.seatName === "seat-anth") {
          return {
            ...outcomeForRoute(params.route),
            context: null,
            ok: false,
            attempts: 1,
            verdict: null,
            score: null,
            error: "err",
            threadIds: ["thr-1", "thr-2"],
            environmentIds: [],
          };
        }
        if (params.route.seatName === "seat-openai") {
          return {
            ...outcomeForRoute(params.route),
            context: null,
            ok: false,
            attempts: 2,
            verdict: null,
            score: null,
            error: "err",
            threadIds: ["thr-1"],
            environmentIds: ["env-dup", "env-dup"],
          };
        }
        return outcomeForRoute(params.route);
      },
    );
    expect(badIdCountsOut.seatOutcomes[0]?.attempts).toBe(0);
    expect(badIdCountsOut.seatOutcomes[0]?.threadIds).toEqual([]);
    expect(badIdCountsOut.seatOutcomes[1]?.attempts).toBe(0);
    expect(badIdCountsOut.seatOutcomes[1]?.environmentIds).toEqual([]);
  });

  it("isolates thrown unstringifiable/proxy/getter errors and preserves blocking CHANGES findings", async () => {
    const nullProtoErr = Object.create(null);
    let getterCalled = false;
    const getterErr = new Error("ignored");
    Object.defineProperty(getterErr, "message", {
      configurable: true,
      get() {
        getterCalled = true;
        throw new Error("getter exploded");
      },
    });
    const proxyErr = new Proxy(new Error("proxy"), {});

    const blockingPartialOut = await runTriadReview(makeInput(), dummyExecutor, async (params) => {
      if (params.route.family === "anthropic") {
        return outcomeForRoute(params.route, {
          verdict: "CHANGES",
          score: 4,
          findings: [
            {
              id: "F1",
              severity: "BLOCKER",
              file: "src/auth.ts",
              line: 9,
              claim: "Bypass in guard",
              evidence: "Line 9 returns early",
              fix: "Enforce token check",
            },
          ],
        });
      }
      if (params.route.family === "openai") {
        throw getterErr;
      }
      throw proxyErr;
    });
    expect(getterCalled).toBe(false);
    expect(blockingPartialOut.verdict).toBe("CHANGES");
    expect(blockingPartialOut.validSeats).toBe(1);
    expect(blockingPartialOut.meanScore).toBe(4);
    expect(blockingPartialOut.findings).toHaveLength(1);

    const twoApproveOneThrows = await runTriadReview(makeInput(), dummyExecutor, async (params) => {
      if (params.route.family === "xai") throw nullProtoErr;
      return outcomeForRoute(params.route);
    });
    expect(twoApproveOneThrows.verdict).toBe("INCOMPLETE");
    expect(twoApproveOneThrows.validSeats).toBe(2);
    expect(twoApproveOneThrows.meanScore).toBe(10);
  });

  it("fails closed per seat on impossible route/attempt/context/identity/score/path/id combinations (S4, S8)", async () => {
    const seats = [
      makeRoute("seat-local", "anthropic", { isCloud: false, hostId: "host-local" }),
      makeRoute("seat-cloud", "openai", { isCloud: true, hostId: null }),
      makeRoute("seat-qoder", "qwen", { providerId: "qoder", isCloud: false, hostId: "host-local" }),
    ];
    const fallback = makeRoute("fb-xai", "xai", { isCloud: false, hostId: "host-fb", source: "fallback" });

    const out = await runTriadReview(
      makeInput({ seats, fallbackPool: [fallback] }),
      dummyExecutor,
      async (params) => {
        if (params.route.seatName === "seat-local") {
          return outcomeForRoute(params.route, { attempts: 2, context: "checkout" });
        }
        if (params.route.seatName === "seat-cloud") {
          return outcomeForRoute(params.route, { attempts: 1, context: "checkout" });
        }
        return outcomeForRoute(params.route, {
          context: "diff-only",
          verdict: "CHANGES",
          score: 8,
          findings: [
            {
              id: "F1",
              severity: "MINOR",
              file: "C:\\outside.ts",
              line: 1,
              claim: "bad path",
              evidence: "e",
              fix: "f",
            },
          ],
        });
      },
    );

    expect(out.verdict).toBe("INCOMPLETE");
    expect(out.validSeats).toBe(0);
    expect(out.meanScore).toBeNull();
    expect(out.findings).toEqual([]);
    expect(out.seatOutcomes.every((s) => s.ok === false)).toBe(true);

    // S8 & S4: fallback on attempt 1, case-changed model, and excess/duplicate IDs on ok=true fail closed
    const badAttempt1AndIds = await runTriadReview(
      makeInput({
        seats: [
          makeRoute("s1", "anthropic"),
          makeRoute("s2", "openai"),
          makeRoute("s3", "xai"),
        ],
        fallbackPool: [makeRoute("fb-g", "google", { source: "fallback" })],
      }),
      dummyExecutor,
      async (params) => {
        if (params.route.seatName === "s1") {
          return {
            ...outcomeForRoute(params.fallbackRoute!),
            seatName: "s1",
            attempts: 1,
            context: "diff-only",
            threadIds: ["thr-1"],
          };
        }
        if (params.route.seatName === "s2") {
          return outcomeForRoute(params.route, {
            model: "OPENAI-MODEL",
          });
        }
        return outcomeForRoute(params.route, {
          attempts: 2,
          context: "diff-only",
          threadIds: ["thr-dup", "thr-dup"],
        });
      },
    );
    expect(badAttempt1AndIds.verdict).toBe("INCOMPLETE");
    expect(badAttempt1AndIds.validSeats).toBe(0);
    expect(badAttempt1AndIds.seatOutcomes.every((s) => s.ok === false)).toBe(true);
  });

  it("rejects invalid inputs, contradictory cloud+host routes, sparse arrays, proxies, and getters without calling runSeat or invoking getters (S7)", async () => {
    const runSeat = vi.fn(async (params: TriadReviewSeatRunnerParams) => outcomeForRoute(params.route));

    for (const bad of [
      null,
      new Proxy(makeInput(), {}),
      makeInput({ seats: [] }),
      makeInput({ repoSlug: "bad" }),
      makeInput({ baseSha: "abc" }),
      makeInput({ intent: "line1\nline2" }),
      makeInput({ outOfScope: "bad\u0007text" }),
      makeInput({ allowCheckout: "no" as unknown as boolean }),
      makeInput({
        seats: [
          makeRoute("bad-cloud", "anthropic", { isCloud: true, hostId: "host-local" }),
          makeRoute("s2", "openai"),
          makeRoute("s3", "xai"),
        ],
      }),
      makeInput({
        fallbackPool: [
          makeRoute("fb-bad-cloud", "google", {
            isCloud: true,
            hostId: "host-local",
            source: "fallback",
          }),
        ],
      }),
      makeInput({
        fallbackPool: [makeRoute("fb1", "google", { source: "bad" as "fallback" })],
      }),
    ]) {
      const out = await runTriadReview(bad as TriadReviewInput, dummyExecutor, runSeat);
      expect(out.verdict).toBe("INCOMPLETE");
      expect(out.validSeats).toBe(0);
      expect(out.seatOutcomes).toEqual([]);
    }
    expect(runSeat).not.toHaveBeenCalled();

    const sparseSeats: TriadReviewSeatRoute[] = [];
    sparseSeats.length = 1;
    let sparseOut: Awaited<ReturnType<typeof runTriadReview>>;
    try {
      Object.defineProperty(Array.prototype, "0", {
        value: makeRoute("s1", "anthropic"),
        writable: true,
        configurable: true,
      });
      sparseOut = await runTriadReview(makeInput({ seats: sparseSeats }), dummyExecutor, runSeat);
    } finally {
      Reflect.deleteProperty(Array.prototype, "0");
    }
    expect(sparseOut.verdict).toBe("INCOMPLETE");
    expect(sparseOut.seatOutcomes).toEqual([]);

    let getterCalled = false;
    const inputWithGetter = {
      ...makeInput(),
      get intent(): string {
        getterCalled = true;
        return "ok";
      },
    };
    const getterOut = await runTriadReview(inputWithGetter as TriadReviewInput, dummyExecutor, runSeat);
    expect(getterOut.verdict).toBe("INCOMPLETE");
    expect(getterCalled).toBe(false);
    expect(runSeat).not.toHaveBeenCalled();
  });
});
