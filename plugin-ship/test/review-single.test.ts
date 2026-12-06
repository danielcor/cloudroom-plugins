import { describe, expect, it, vi } from "vitest";
import {
  runSingleReview,
  type SingleReviewInput,
  type SingleReviewSeatExecutor,
  type SingleReviewSeatOutcome,
  type SingleReviewSeatRoute,
  type SingleReviewSeatRunnerParams,
} from "../src/review/single.js";

const BASE_SHA = "1".repeat(40);
const HEAD_SHA = "2".repeat(40);

function makeRoute(overrides: Partial<SingleReviewSeatRoute> = {}): SingleReviewSeatRoute {
  return {
    seatName: "seat-primary",
    family: "anthropic",
    providerId: "claude",
    model: "claude-opus-4-6",
    reasoningLevel: "high",
    hostId: "host-local",
    isCloud: false,
    routeId: "route-primary",
    source: "dispatch",
    ...overrides,
  };
}

function makeCloudRoute(overrides: Partial<SingleReviewSeatRoute> = {}): SingleReviewSeatRoute {
  return makeRoute({
    hostId: null,
    isCloud: true,
    routeId: "route-cloud",
    ...overrides,
  });
}

function makeInput(overrides: Partial<SingleReviewInput> = {}): SingleReviewInput {
  return {
    reviewRunId: "run-123",
    repoSlug: "owner/repo",
    baseSha: BASE_SHA,
    headSha: HEAD_SHA,
    intent: "Harden single-seat reviewer orchestration",
    outOfScope: "UI components",
    checks: "vitest passed",
    diffText: "diff --git a/src/a.ts b/src/a.ts\n+export const x = 1;\n",
    seats: [makeRoute()],
    allowCheckout: true,
    ...overrides,
  };
}

const dummyExecutor: SingleReviewSeatExecutor = async () => ({
  ok: true,
  replyText: null,
  error: null,
  threadId: "thr_1",
  environmentId: "env_1",
});

function makeSuccessOutcome(
  overrides: Partial<SingleReviewSeatOutcome> = {},
): SingleReviewSeatOutcome {
  return {
    seatName: "seat-primary",
    family: "anthropic",
    providerId: "claude",
    model: "claude-opus-4-6",
    reasoningLevel: "high",
    hostId: "host-local",
    context: "checkout",
    ok: true,
    attempts: 1,
    verdict: "APPROVE",
    score: 10,
    findings: [],
    error: null,
    threadIds: ["thr_1"],
    environmentIds: ["env_1"],
    ...overrides,
  };
}

describe("single-seat review runner orchestrator (PR 3A-1f)", () => {
  it("runs single-seat APPROVE end-to-end across local checkout and cloud diff-only routes", async () => {
    let capturedParams: SingleReviewSeatRunnerParams | null = null;
    const runSeat = vi.fn(async (params: SingleReviewSeatRunnerParams) => {
      capturedParams = params;
      return makeSuccessOutcome();
    });

    const out = await runSingleReview(makeInput(), dummyExecutor, runSeat);

    expect(out.verdict).toBe("APPROVE");
    expect(out.validSeats).toBe(1);
    expect(out.targetSeats).toBe(1);
    expect(out.meanScore).toBe(10);
    expect(out.findings).toEqual([]);
    expect(out.seatOutcomes).toHaveLength(1);
    expect(out.seatOutcomes[0]?.ok).toBe(true);

    expect(runSeat).toHaveBeenCalledTimes(1);
    expect(capturedParams).not.toBeNull();
    expect(capturedParams!.reviewRunId).toBe("run-123");
    expect(capturedParams!.headSha).toBe(HEAD_SHA);
    expect(capturedParams!.allowCheckout).toBe(true);
    expect(capturedParams!.allowSolFormat).toBe(false);
    expect(capturedParams!.fallbackRoute).toBeNull();
    expect(capturedParams!.executor).toBe(dummyExecutor);
    expect(capturedParams!.baseBrief).toContain(`Repo: owner/repo  Base: ${BASE_SHA}  Head: ${HEAD_SHA}`);
    expect(capturedParams!.baseBrief).toContain("Intent: Harden single-seat reviewer orchestration");
    expect(capturedParams!.baseBrief).toContain("Out of scope: UI components");
    expect(capturedParams!.baseBrief).toContain("Checks: vitest passed");
    expect(capturedParams!.baseBrief).toContain("diff --git a/src/a.ts b/src/a.ts");

    const cloudOut = await runSingleReview(
      makeInput({ seats: [makeCloudRoute()] }),
      dummyExecutor,
      async () =>
        makeSuccessOutcome({
          hostId: null,
          context: "diff-only",
        }),
    );
    expect(cloudOut.verdict).toBe("APPROVE");
    expect(cloudOut.seatOutcomes[0]?.context).toBe("diff-only");
  });

  it("merges CHANGES findings across severity/score bands, preserves path bytes, and accepts long finding text (S3, S4)", async () => {
    const longEvidence = `${"E".repeat(4001)} detailed trace`;
    const outBlocker = await runSingleReview(
      makeInput(),
      dummyExecutor,
      async () =>
        makeSuccessOutcome({
          verdict: "CHANGES",
          score: 3,
          findings: [
            {
              id: "F2",
              severity: "NIT",
              file: "src/report.ts ",
              line: 20,
              claim: "Rename helper",
              evidence: "Line 20 naming",
              fix: "Use clearer name",
            },
            {
              id: "F1",
              severity: "BLOCKER",
              file: "src/a.ts",
              line: 10,
              claim: "Missing auth check",
              evidence: longEvidence,
              fix: "Enforce token verification",
            },
          ],
        }),
    );

    expect(outBlocker.verdict).toBe("CHANGES");
    expect(outBlocker.validSeats).toBe(1);
    expect(outBlocker.meanScore).toBe(3);
    expect(outBlocker.findings).toHaveLength(2);
    expect(outBlocker.findings[0]?.severity).toBe("BLOCKER");
    expect(outBlocker.findings[0]?.id).toBe("F1");
    expect(outBlocker.findings[0]?.evidence).toBe(longEvidence);
    expect(outBlocker.findings[1]?.severity).toBe("NIT");
    expect(outBlocker.findings[1]?.id).toBe("F2");
    expect(outBlocker.findings[1]?.file).toBe("src/report.ts ");

    const outMajor = await runSingleReview(
      makeInput(),
      dummyExecutor,
      async () =>
        makeSuccessOutcome({
          verdict: "CHANGES",
          score: 6,
          findings: [
            {
              id: "F1",
              severity: "MAJOR",
              file: "src/a.ts",
              line: 5,
              claim: "Unhandled null",
              evidence: "Line 5 deref",
              fix: "Guard null before read",
            },
          ],
        }),
    );
    expect(outMajor.verdict).toBe("CHANGES");
    expect(outMajor.meanScore).toBe(6);

    const outMinor = await runSingleReview(
      makeInput(),
      dummyExecutor,
      async () =>
        makeSuccessOutcome({
          verdict: "CHANGES",
          score: 8,
          findings: [
            {
              id: "F1",
              severity: "MINOR",
              file: "docs/guide.md",
              line: null,
              claim: "Outdated flag example",
              evidence: "Mentions old flag",
              fix: "Update flag name",
            },
          ],
        }),
    );
    expect(outMinor.verdict).toBe("CHANGES");
    expect(outMinor.meanScore).toBe(8);
  });

  it("deduplicates fallbackPool including canonical cloud host aliases while keeping non-cloud hosts distinct (S2, S5)", async () => {
    const primary = makeCloudRoute({
      seatName: "seat-1",
      family: "anthropic",
      providerId: "Claude",
      model: "Claude-Opus-4-6",
      reasoningLevel: "HIGH",
      routeId: "r-prim",
    });
    const dupById = makeRoute({
      seatName: "dup-id",
      family: "openai",
      providerId: "codex",
      model: "gpt-6.2-sol",
      routeId: "r-prim",
      source: "fallback",
    });
    const dupCloudAlias1 = makeRoute({
      seatName: "dup-cloud-1",
      family: "anthropic",
      providerId: "claude",
      model: "claude-opus-4-6",
      reasoningLevel: "high",
      hostId: "Cloud",
      isCloud: true,
      routeId: "r-cloud-alias",
      source: "fallback",
    });
    const dupCloudAlias2 = makeRoute({
      seatName: "dup-cloud-2",
      family: "anthropic",
      providerId: "claude",
      model: "claude-opus-4-6",
      reasoningLevel: "high",
      hostId: "cloud",
      isCloud: false,
      routeId: undefined,
      source: "fallback",
    });
    const distinctFallback = makeRoute({
      seatName: "seat-fb",
      family: "openai",
      providerId: "codex",
      model: "gpt-6.2-sol",
      reasoningLevel: "high",
      hostId: "host-a",
      isCloud: false,
      routeId: "r-fb",
      source: "fallback",
    });

    let seenFallback: SingleReviewSeatRoute | null | undefined;
    const out = await runSingleReview(
      makeInput({
        seats: [primary],
        fallbackPool: [dupById, dupCloudAlias1, dupCloudAlias2, distinctFallback],
      }),
      dummyExecutor,
      async (params) => {
        seenFallback = params.fallbackRoute;
        primary.model = "mutated";
        distinctFallback.model = "mutated";
        return makeSuccessOutcome({
          seatName: "seat-1",
          family: "openai",
          providerId: "codex",
          model: "gpt-6.2-sol",
          reasoningLevel: "high",
          hostId: "host-a",
          context: "diff-only",
          attempts: 2,
          threadIds: ["thr_1", "thr_2"],
        });
      },
    );

    expect(seenFallback).toEqual(expect.objectContaining({ routeId: "r-fb", model: "gpt-6.2-sol" }));
    expect(out.verdict).toBe("APPROVE");
    expect(out.seatOutcomes[0]?.attempts).toBe(2);
    expect(out.seatOutcomes[0]?.model).toBe("gpt-6.2-sol");

    // Non-cloud routes with different hostIds must NOT be treated as duplicates
    const localPrimary = makeRoute({ hostId: "host-a", isCloud: false, routeId: "r-local-a" });
    const localOtherHost = makeRoute({
      hostId: "host-b",
      isCloud: false,
      routeId: "r-local-b",
      source: "fallback",
    });
    let nonCloudSelected: SingleReviewSeatRoute | null | undefined;
    await runSingleReview(
      makeInput({
        seats: [localPrimary],
        fallbackPool: [localOtherHost],
      }),
      dummyExecutor,
      async (params) => {
        nonCloudSelected = params.fallbackRoute;
        return makeSuccessOutcome({ hostId: "host-a", context: "checkout" });
      },
    );
    expect(nonCloudSelected).toEqual(expect.objectContaining({ hostId: "host-b", routeId: "r-local-b" }));

    // Passes null fallback when pool only contains duplicates/aliases
    let onlyDupFallback: SingleReviewSeatRoute | null | undefined;
    await runSingleReview(
      makeInput({
        seats: [makeCloudRoute({ routeId: "r-prim" })],
        fallbackPool: [dupCloudAlias1, dupCloudAlias2],
      }),
      dummyExecutor,
      async (params) => {
        onlyDupFallback = params.fallbackRoute;
        return makeSuccessOutcome({ hostId: null, context: "diff-only" });
      },
    );
    expect(onlyDupFallback).toBeNull();
  });

  it("returns INCOMPLETE cleanly when runSeat fails or rejects with unstringifiable/proxy/getter errors (S1)", async () => {
    const failedOut = await runSingleReview(
      makeInput(),
      dummyExecutor,
      async () => ({
        seatName: "seat-primary",
        family: "anthropic",
        providerId: "claude",
        model: "claude-opus-4-6",
        reasoningLevel: "high",
        hostId: "host-local",
        context: null,
        ok: false,
        attempts: 2,
        verdict: null,
        score: null,
        findings: [],
        error: "Rate limit exceeded\nretry later",
        threadIds: ["thr_err"],
        environmentIds: [],
      }),
    );

    expect(failedOut.verdict).toBe("INCOMPLETE");
    expect(failedOut.validSeats).toBe(0);
    expect(failedOut.meanScore).toBeNull();
    expect(failedOut.findings).toEqual([]);
    expect(failedOut.seatOutcomes[0]).toEqual(
      expect.objectContaining({
        ok: false,
        verdict: null,
        score: null,
        attempts: 2,
        error: "Rate limit exceeded retry later",
      }),
    );

    const thrownErrorOut = await runSingleReview(
      makeInput(),
      dummyExecutor,
      async () => {
        throw new Error("socket hang up\u0007");
      },
    );
    expect(thrownErrorOut.verdict).toBe("INCOMPLETE");
    expect(thrownErrorOut.seatOutcomes[0]?.error).toBe("socket hang up");

    const thrownStringOut = await runSingleReview(
      makeInput(),
      dummyExecutor,
      async () => {
        throw "upstream timeout";
      },
    );
    expect(thrownStringOut.verdict).toBe("INCOMPLETE");
    expect(thrownStringOut.seatOutcomes[0]?.error).toBe("upstream timeout");

    const nullProtoErr = Object.create(null);
    let throwingGetterCalled = false;
    const getterErr = new Error("ignored");
    Object.defineProperty(getterErr, "message", {
      configurable: true,
      get() {
        throwingGetterCalled = true;
        throw new Error("getter exploded");
      },
    });
    const proxyErr = new Proxy(new Error("proxy"), {});

    for (const trickyErr of [nullProtoErr, getterErr, proxyErr]) {
      const out = await runSingleReview(makeInput(), dummyExecutor, async () => {
        throw trickyErr;
      });
      expect(out.verdict).toBe("INCOMPLETE");
      expect(out.validSeats).toBe(0);
      expect(out.seatOutcomes[0]?.ok).toBe(false);
      expect(out.seatOutcomes[0]?.error).toBe("Single review seat runner threw an unexpected error.");
    }
    expect(throwingGetterCalled).toBe(false);
  });

  it("fails closed to INCOMPLETE on impossible route/attempt/context/identity/path/score combinations (S2, S3)", async () => {
    const primaryLocal = makeRoute({ hostId: "host-local", isCloud: false, providerId: "claude" });
    const fallbackRoute = makeRoute({
      seatName: "fb-seat",
      family: "openai",
      providerId: "codex",
      model: "gpt-6.2-sol",
      hostId: "host-fb",
      isCloud: false,
      routeId: "route-fb",
      source: "fallback",
    });

    const badOutcomes: Array<{
      seat?: SingleReviewSeatRoute;
      fallbackPool?: SingleReviewSeatRoute[];
      allowCheckout?: boolean;
      outcome: unknown;
    }> = [
      // S2: impossible attempt/route/context invariants
      {
        seat: primaryLocal,
        fallbackPool: [fallbackRoute],
        outcome: makeSuccessOutcome({
          family: "openai",
          providerId: "codex",
          model: "gpt-6.2-sol",
          hostId: "host-fb",
          attempts: 1,
          context: "diff-only",
        }),
      },
      { seat: primaryLocal, outcome: makeSuccessOutcome({ attempts: 3, context: "diff-only" }) },
      { seat: primaryLocal, outcome: makeSuccessOutcome({ attempts: 2, context: "checkout" }) },
      { seat: makeCloudRoute(), outcome: makeSuccessOutcome({ hostId: null, attempts: 1, context: "checkout" }) },
      {
        seat: makeRoute({ hostId: "Cloud", isCloud: false }),
        outcome: makeSuccessOutcome({ hostId: "Cloud", attempts: 1, context: "checkout" }),
      },
      {
        seat: makeRoute({ providerId: "qoder", isCloud: false, hostId: "host-local" }),
        outcome: makeSuccessOutcome({ providerId: "qoder", attempts: 1, context: "checkout" }),
      },
      {
        seat: primaryLocal,
        outcome: makeSuccessOutcome({ model: "CLAUDE-OPUS-4-6", context: "checkout" }),
      },
      // Verdict / error / score / context / finding validation
      { outcome: makeSuccessOutcome({ verdict: "CHANGES", score: 5, findings: [] }) },
      {
        outcome: makeSuccessOutcome({
          verdict: "APPROVE",
          score: 10,
          findings: [
            {
              id: "F1",
              severity: "NIT",
              file: "src/a.ts",
              line: 1,
              claim: "n",
              evidence: "e",
              fix: "f",
            },
          ],
        }),
      },
      { outcome: makeSuccessOutcome({ verdict: null }) },
      { outcome: makeSuccessOutcome({ error: "unexpected error string" }) },
      { outcome: makeSuccessOutcome({ verdict: "APPROVE", score: 9 }) },
      { outcome: makeSuccessOutcome({ verdict: "APPROVE", score: null }) },
      { outcome: makeSuccessOutcome({ verdict: "APPROVE", score: Number.NaN }) },
      {
        outcome: makeSuccessOutcome({
          verdict: "CHANGES",
          score: 5,
          findings: [
            {
              id: "F1",
              severity: "BLOCKER",
              file: "src/a.ts",
              line: 1,
              claim: "b",
              evidence: "e",
              fix: "f",
            },
          ],
        }),
      },
      {
        outcome: makeSuccessOutcome({
          verdict: "CHANGES",
          score: 8,
          findings: [
            {
              id: "F1",
              severity: "MAJOR",
              file: "src/a.ts",
              line: 1,
              claim: "m",
              evidence: "e",
              fix: "f",
            },
          ],
        }),
      },
      {
        outcome: makeSuccessOutcome({
          verdict: "CHANGES",
          score: 10,
          findings: [
            {
              id: "F1",
              severity: "MINOR",
              file: "src/a.ts",
              line: 1,
              claim: "m",
              evidence: "e",
              fix: "f",
            },
          ],
        }),
      },
      { allowCheckout: false, outcome: makeSuccessOutcome({ context: "checkout" }) },
      { outcome: makeSuccessOutcome({ context: null }) },
      { outcome: makeSuccessOutcome({ attempts: 0 }) },
      { outcome: makeSuccessOutcome({ seatName: "wrong-seat" }) },
      // S3: disallowed paths matching parser checks
      {
        outcome: makeSuccessOutcome({
          verdict: "CHANGES",
          score: 8,
          findings: [
            {
              id: "F1",
              severity: "MINOR",
              file: "../etc/passwd",
              line: 1,
              claim: "bad path",
              evidence: "e",
              fix: "f",
            },
          ],
        }),
      },
      {
        outcome: makeSuccessOutcome({
          verdict: "CHANGES",
          score: 8,
          findings: [
            {
              id: "F1",
              severity: "MINOR",
              file: "C:\\outside.ts",
              line: 1,
              claim: "win drive backslash",
              evidence: "e",
              fix: "f",
            },
          ],
        }),
      },
      {
        outcome: makeSuccessOutcome({
          verdict: "CHANGES",
          score: 8,
          findings: [
            {
              id: "F1",
              severity: "MINOR",
              file: "C:/outside.ts",
              line: 1,
              claim: "win drive slash",
              evidence: "e",
              fix: "f",
            },
          ],
        }),
      },
      {
        outcome: makeSuccessOutcome({
          verdict: "CHANGES",
          score: 8,
          findings: [
            {
              id: "F1",
              severity: "MINOR",
              file: "\\outside.ts",
              line: 1,
              claim: "leading backslash",
              evidence: "e",
              fix: "f",
            },
          ],
        }),
      },
      {
        outcome: makeSuccessOutcome({
          verdict: "CHANGES",
          score: 8,
          findings: [
            {
              id: "F1",
              severity: "MINOR",
              file: "foo\\..\\bar.ts",
              line: 1,
              claim: "backslash traversal",
              evidence: "e",
              fix: "f",
            },
          ],
        }),
      },
      {
        outcome: makeSuccessOutcome({
          verdict: "CHANGES",
          score: 8,
          findings: [
            {
              id: "F1",
              severity: "MINOR",
              file: "src/a.ts",
              line: 0,
              claim: "bad line",
              evidence: "e",
              fix: "f",
            },
          ],
        }),
      },
      { outcome: new Proxy(makeSuccessOutcome(), {}) },
    ];

    for (const tc of badOutcomes) {
      const out = await runSingleReview(
        makeInput({
          seats: [tc.seat ?? primaryLocal],
          fallbackPool: tc.fallbackPool,
          allowCheckout: tc.allowCheckout ?? true,
        }),
        dummyExecutor,
        async () => tc.outcome as SingleReviewSeatOutcome,
      );
      expect(out.verdict).toBe("INCOMPLETE");
      expect(out.validSeats).toBe(0);
      expect(out.meanScore).toBeNull();
      expect(out.findings).toEqual([]);
      expect(out.seatOutcomes[0]?.ok).toBe(false);
    }
  });

  it("rejects invalid inputs, sparse arrays, proxies, and getters without calling runSeat or invoking getters", async () => {
    const runSeat = vi.fn(async () => makeSuccessOutcome());

    const invalidInputs: unknown[] = [
      null,
      new Proxy(makeInput(), {}),
      makeInput({ seats: [] }),
      makeInput({ repoSlug: "../bad" }),
      makeInput({ baseSha: "not-a-sha" }),
      makeInput({ headSha: "1234" }),
      makeInput({ intent: "bad\nintent" }),
      makeInput({ outOfScope: "bad\u0007control" }),
      makeInput({ checks: "bad\uD800surrogate" }),
      makeInput({ diffText: "bad\uD800diff" }),
      makeInput({ allowCheckout: "true" as unknown as boolean }),
      makeInput({ seats: [makeRoute({ seatName: "   " })] }),
      makeInput({
        fallbackPool: [makeRoute({ model: "other" }), makeRoute({ source: "invalid" as "fallback" })],
      }),
    ];

    for (const bad of invalidInputs) {
      const out = await runSingleReview(bad as SingleReviewInput, dummyExecutor, runSeat);
      expect(out.verdict).toBe("INCOMPLETE");
      expect(out.validSeats).toBe(0);
      expect(out.seatOutcomes).toEqual([]);
    }
    expect(runSeat).not.toHaveBeenCalled();

    // Sparse array protection without invoking inherited prototype slots
    const sparseSeats: SingleReviewSeatRoute[] = [];
    sparseSeats.length = 1;
    let sparseOut: Awaited<ReturnType<typeof runSingleReview>>;
    try {
      Object.defineProperty(Array.prototype, "0", {
        value: makeRoute(),
        writable: true,
        configurable: true,
      });
      sparseOut = await runSingleReview(
        makeInput({ seats: sparseSeats }),
        dummyExecutor,
        runSeat,
      );
    } finally {
      Reflect.deleteProperty(Array.prototype, "0");
    }
    expect(sparseOut.verdict).toBe("INCOMPLETE");
    expect(sparseOut.seatOutcomes).toEqual([]);

    // Getters on input or route must not be invoked
    let inputGetterCalled = false;
    const inputWithGetter = {
      ...makeInput(),
      get intent(): string {
        inputGetterCalled = true;
        return "real intent";
      },
    };
    const getterOut = await runSingleReview(
      inputWithGetter as SingleReviewInput,
      dummyExecutor,
      runSeat,
    );
    expect(getterOut.verdict).toBe("INCOMPLETE");
    expect(inputGetterCalled).toBe(false);

    let routeGetterCalled = false;
    const routeWithGetter = {
      ...makeRoute(),
      get model(): string {
        routeGetterCalled = true;
        return "claude-opus-4-6";
      },
    };
    const routeOut = await runSingleReview(
      makeInput({ seats: [routeWithGetter as SingleReviewSeatRoute] }),
      dummyExecutor,
      runSeat,
    );
    expect(routeOut.verdict).toBe("INCOMPLETE");
    expect(routeGetterCalled).toBe(false);
    expect(runSeat).not.toHaveBeenCalled();

    // Multi-line outOfScope and checks are collapsed cleanly to single lines in baseBrief
    let collapsedBrief = "";
    const okCollapsed = await runSingleReview(
      makeInput({
        outOfScope: "ui\n\tlegacy\r\ncode",
        checks: "tsc\nvitest",
      }),
      dummyExecutor,
      async (params) => {
        collapsedBrief = params.baseBrief;
        return makeSuccessOutcome();
      },
    );
    expect(okCollapsed.verdict).toBe("APPROVE");
    expect(collapsedBrief).toContain("Out of scope: ui legacy code");
    expect(collapsedBrief).toContain("Checks: tsc vitest");
  });
});
