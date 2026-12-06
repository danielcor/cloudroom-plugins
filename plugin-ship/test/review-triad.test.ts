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

describe("3-family triad review orchestrator (PR 3A-1g)", () => {
  it("runs 3 distinct-family seats concurrently and returns APPROVE with meanScore 10 when all approve", async () => {
    const calls: TriadReviewSeatRunnerParams[] = [];
    const runSeat = vi.fn(async (params: TriadReviewSeatRunnerParams) => {
      calls.push(params);
      return outcomeForRoute(params.route);
    });

    const out = await runTriadReview(makeInput(), dummyExecutor, runSeat);

    expect(runSeat).toHaveBeenCalledTimes(3);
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
    // (7 + 8 + 10) / 3 = 8.3333... -> 8.33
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

  it("deduplicates primary families case-insensitively, caps at 3 seats, and rejects duplicate seatNames across selected families", async () => {
    const seats = [
      makeRoute("seat-anth-1", "Anthropic"),
      makeRoute("seat-anth-dup", "anthropic"),
      makeRoute("seat-openai", "OpenAI"),
      makeRoute("seat-xai", "xAI"),
      makeRoute("seat-google", "google"),
    ];
    const runSeat = vi.fn(async (params: TriadReviewSeatRunnerParams) => outcomeForRoute(params.route));

    const out = await runTriadReview(makeInput({ seats }), dummyExecutor, runSeat);

    expect(runSeat).toHaveBeenCalledTimes(3);
    expect(out.verdict).toBe("APPROVE");
    expect(out.seatOutcomes.map((s) => s.seatName)).toEqual([
      "seat-anth-1",
      "seat-openai",
      "seat-xai",
    ]);

    const dupNameRun = vi.fn(async (params: TriadReviewSeatRunnerParams) => outcomeForRoute(params.route));
    const dupNameOut = await runTriadReview(
      makeInput({
        seats: [
          makeRoute("shared-seat", "anthropic"),
          makeRoute("shared-seat", "openai"),
          makeRoute("seat-xai", "xai"),
        ],
      }),
      dummyExecutor,
      dupNameRun,
    );
    expect(dupNameRun).not.toHaveBeenCalled();
    expect(dupNameOut.verdict).toBe("INCOMPLETE");
    expect(dupNameOut.seatOutcomes).toEqual([]);
  });

  it("assigns distinct-family fallbacks skipping primary families, duplicate fallback families, and canonical cloud host aliases", async () => {
    const primaryAnth = makeRoute("seat-anth", "anthropic", {
      providerId: "Claude",
      model: "Claude-Opus-4-6",
      hostId: null,
      isCloud: true,
      routeId: "r-anth",
    });
    const primaryOpenai = makeRoute("seat-openai", "openai");
    const primaryXai = makeRoute("seat-xai", "xai");

    const fbPrimaryFamily = makeRoute("fb-anth", "Anthropic", {
      providerId: "claude",
      model: "claude-sonnet",
      hostId: null,
      isCloud: true,
      source: "fallback",
    });
    const fbCloudAlias = makeRoute("fb-alias", "google", {
      providerId: "claude",
      model: "claude-opus-4-6",
      hostId: "Cloud",
      isCloud: true,
      routeId: "r-anth",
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
    const fbGoogleDup = makeRoute("fb-google-2", "Google", {
      providerId: "gemini",
      model: "gemini-3-flash",
      hostId: "host-local",
      isCloud: false,
      routeId: "r-google-2",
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
    const out = await runTriadReview(
      makeInput({
        seats: [primaryAnth, primaryOpenai, primaryXai],
        fallbackPool: [fbPrimaryFamily, fbCloudAlias, fbGoogle, fbGoogleDup, fbQwen],
      }),
      dummyExecutor,
      async (params) => {
        assignedFallbacks.push({
          primary: params.route.seatName,
          fallback: params.fallbackRoute ?? null,
        });
        if (params.route.seatName === "seat-anth") {
          // Mutate primary and fallback post-call to verify isolation
          primaryAnth.model = "mutated";
          fbGoogle.model = "mutated";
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
    expect(out.verdict).toBe("APPROVE");
    expect(out.validSeats).toBe(3);
    expect(out.meanScore).toBe(10);
  });

  it("handles partial seat failures and thrown unstringifiable/proxy/getter errors safely while preserving blocking CHANGES findings", async () => {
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

    // 2 approve + 1 throws Object.create(null) -> INCOMPLETE with validSeats 2
    const partialOut = await runTriadReview(makeInput(), dummyExecutor, async (params) => {
      if (params.route.family === "xai") {
        throw nullProtoErr;
      }
      return outcomeForRoute(params.route);
    });
    expect(partialOut.verdict).toBe("INCOMPLETE");
    expect(partialOut.validSeats).toBe(2);
    expect(partialOut.targetSeats).toBe(3);
    expect(partialOut.meanScore).toBe(10);
    expect(partialOut.seatOutcomes[2]?.ok).toBe(false);
    expect(partialOut.seatOutcomes[2]?.error).toBe(
      "Triad review seat runner threw an unexpected error.",
    );

    // 1 returns CHANGES, 1 fails with throwing getter, 1 fails with proxy -> CHANGES (blocking findings preserved!)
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

    // Fewer than 3 distinct families with all approving -> INCOMPLETE
    const twoSeatApprove = await runTriadReview(
      makeInput({ seats: defaultTriadSeats().slice(0, 2) }),
      dummyExecutor,
      async (params) => outcomeForRoute(params.route),
    );
    expect(twoSeatApprove.verdict).toBe("INCOMPLETE");
    expect(twoSeatApprove.validSeats).toBe(2);
    expect(twoSeatApprove.targetSeats).toBe(3);
  });

  it("fails closed per seat on impossible route/attempt/context/identity/score/path combinations", async () => {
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
          // Impossible attempt 2 with checkout context
          return outcomeForRoute(params.route, { attempts: 2, context: "checkout" });
        }
        if (params.route.seatName === "seat-cloud") {
          // Impossible checkout on cloud route
          return outcomeForRoute(params.route, { attempts: 1, context: "checkout" });
        }
        // Impossible disallowed path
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

    // Case-changed model or fallback on attempt 1 also invalidates that seat
    const badAttempt1 = await runTriadReview(
      makeInput({
        seats: [makeRoute("s1", "anthropic"), makeRoute("s2", "openai"), makeRoute("s3", "xai")],
        fallbackPool: [makeRoute("fb", "google", { source: "fallback" })],
      }),
      dummyExecutor,
      async (params) => {
        if (params.route.seatName === "s1") {
          return {
            ...outcomeForRoute(params.fallbackRoute!),
            seatName: "s1",
            attempts: 1,
            context: "diff-only",
          };
        }
        return outcomeForRoute(params.route);
      },
    );
    expect(badAttempt1.verdict).toBe("INCOMPLETE");
    expect(badAttempt1.validSeats).toBe(2);
    expect(badAttempt1.seatOutcomes[0]?.ok).toBe(false);
  });

  it("rejects invalid inputs, sparse arrays, proxies, and getters without calling runSeat or invoking getters", async () => {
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
