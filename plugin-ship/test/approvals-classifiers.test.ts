import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ClassifierExecutionBudget,
  ClassifierRunCache,
  computeClassifierComparisonKey,
  getClassifierBudgetSnapshot,
  getClassifierRunCacheEntry,
  serializeClassifierRunCacheJson,
  setClassifierRunCacheEntry,
} from "../src/approvals/classifier-cache.js";
import type {
  ClassifierPromptFileInput,
  ClassifierPromptPrInfo,
} from "../src/approvals/classifier-protocol.js";
import {
  DEFAULT_CLASSIFIER_TIMEOUT_MS,
  MAX_CLASSIFIER_TIMEOUT_MS,
  runClassifierWithCache,
  toEvaluatedClassifierInput,
  type ClassifierExecutorInput,
  type RunClassifierWithCacheInput,
} from "../src/approvals/classifiers.js";
import type { LoadedClassifier } from "../src/approvals/parser.js";
import { MIGRATIONS } from "../src/db.js";
import { ApprovalRunStore } from "../src/store/approval-runs.js";

const HEAD_SHA = "a".repeat(40);
const BASE_SHA = "b".repeat(40);
const ALT_BASE_SHA = "c".repeat(40);
const CLS_SHA = "1".repeat(64);
const FAKE_TOKEN = "ghp_" + "X".repeat(36);
const FAKE_LOWER_TOKEN = "ghp_" + "a".repeat(36);

const openDbs: Database.Database[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const db of openDbs.splice(0)) {
    db.close();
  }
});

function createStore(): ApprovalRunStore {
  const db = new Database(":memory:");
  openDbs.push(db);
  for (const sql of MIGRATIONS) {
    db.exec(sql);
  }
  return new ApprovalRunStore(db);
}

function makeClassifier(overrides: Partial<LoadedClassifier> = {}): LoadedClassifier {
  return {
    version: 1,
    name: "docs-check",
    description: "Verify whether changes only touch docs.",
    prompt: "Respond Pass if docs only, Fail otherwise, or Needs_Human if unsure.",
    outcomes: ["Pass", "Fail", "Needs_Human"],
    fail_closed: true,
    path: ".claude/classifiers/docs-check/def.yml",
    sha: CLS_SHA,
    ...overrides,
  };
}

function makePr(overrides: Partial<ClassifierPromptPrInfo> = {}): ClassifierPromptPrInfo {
  return {
    number: 42,
    title: "Update README docs",
    headBranch: "feat/docs",
    headSha: HEAD_SHA,
    baseBranch: "main",
    changedFiles: [{ path: "README.md", additions: 1, deletions: 1 }],
    ...overrides,
  };
}

function makeFiles(): ClassifierPromptFileInput[] {
  return [
    {
      path: "README.md",
      changeType: "modified",
      oldContent: "# Title\n",
      newContent: "# Updated Title\n",
    },
  ];
}

function makeRunCache(
  overrides: Partial<{ repo: string; prNumber: number; headSha: string; baseSha: string }> = {},
): ClassifierRunCache {
  return new ClassifierRunCache({
    repo: overrides.repo ?? "acme/repo",
    prNumber: overrides.prNumber ?? 42,
    headSha: overrides.headSha ?? HEAD_SHA,
    baseSha: overrides.baseSha ?? BASE_SHA,
  });
}

function makeInput(
  overrides: Partial<RunClassifierWithCacheInput> = {},
): RunClassifierWithCacheInput {
  const pr = overrides.pr ?? makePr();
  const repo = overrides.repo ?? "acme/repo";
  const baseSha = overrides.baseSha ?? BASE_SHA;
  return {
    classifier: makeClassifier(),
    repo,
    pr,
    baseSha,
    passingOutcome: "pass",
    files: makeFiles(),
    executor: async () => ({
      ok: true,
      replyText: "VERDICT: Needs_Human\nREASON: Includes ambiguous config reference.",
    }),
    runCache:
      overrides.runCache ??
      makeRunCache({ repo, prNumber: pr.number, headSha: pr.headSha, baseSha }),
    budget: overrides.budget ?? new ClassifierExecutionBudget(3),
    nowMs: () => 1_700_000_000,
    ...overrides,
  };
}

describe("approvals/classifiers: live execution, sequential cache reuse, and budget", () => {
  it("rejects contradictory binary evidence before a warm cache lookup", async () => {
    const runCache = makeRunCache();
    const pr = makePr({ changedFiles: [{ path: "README.md", additions: 1, deletions: 1 }] });
    const executor = async () => ({ ok: true as const, replyText: "VERDICT: Pass\nREASON: Safe documentation edit." });
    const warm = await runClassifierWithCache(makeInput({ pr, runCache, executor }));
    expect(warm).toMatchObject({ ok: true, cached: false, cacheable: true });

    const contradictory = await runClassifierWithCache(makeInput({
      pr,
      runCache,
      executor,
      files: [{ path: "README.md", changeType: "modified", oldContent: "old\0blob", newContent: null }],
    }));
    expect(contradictory).toMatchObject({ ok: false, errorCode: "classifier_error", cached: false });

    const explicitBinary = await runClassifierWithCache(makeInput({
      pr,
      runCache,
      executor,
      files: [{ path: "README.md", changeType: "modified", oldContent: null, newContent: null, isBinary: true }],
    }));
    expect(explicitBinary).toMatchObject({ ok: false, errorCode: "classifier_error", cached: false });

    const loadedBinary = await runClassifierWithCache(makeInput({
      pr,
      runCache: makeRunCache(),
      executor,
      files: undefined,
      loadFiles: async () => [{ path: "README.md", changeType: "modified", oldContent: null, newContent: null, isBinary: true }],
    }));
    expect(loadedBinary).toMatchObject({ ok: false, errorCode: "classifier_error", cached: false });

    const normalizedFiles = [{ path: "./README.md", changeType: "modified" as const, oldContent: null, newContent: null, isBinary: true }];
    const normalizedPreloaded = await runClassifierWithCache(makeInput({ pr, runCache, executor, files: normalizedFiles }));
    expect(normalizedPreloaded).toMatchObject({ ok: false, errorCode: "classifier_error", cached: false });
    const normalizedLoaded = await runClassifierWithCache(makeInput({
      pr,
      runCache: makeRunCache(),
      executor,
      files: undefined,
      loadFiles: async () => normalizedFiles,
    }));
    expect(normalizedLoaded).toMatchObject({ ok: false, errorCode: "classifier_error", cached: false });

    const largeFiles = [{
      path: "README.md",
      changeType: "modified" as const,
      oldContent: Array.from({ length: 257 }, (_, i) => `old ${i}`).join("\n"),
      newContent: Array.from({ length: 257 }, (_, i) => `new ${i}`).join("\n"),
    }];
    const coldCache = makeRunCache();
    const largeCold = await runClassifierWithCache(makeInput({ pr, runCache: coldCache, executor, files: largeFiles }));
    expect(largeCold).toMatchObject({ ok: false, errorCode: "classifier_error", cached: false });
    expect(coldCache.size).toBe(0);
    const largeWarm = await runClassifierWithCache(makeInput({ pr, runCache, executor, files: largeFiles }));
    expect(largeWarm).toMatchObject({ ok: false, errorCode: "classifier_error", cached: false });

    const identical = await runClassifierWithCache(makeInput({
      pr,
      runCache,
      executor,
      files: [{ path: "README.md", changeType: "modified", oldContent: "same\n", newContent: "same\n" }],
    }));
    expect(identical).toMatchObject({ ok: false, errorCode: "classifier_error", cached: false });

    const oversized = await runClassifierWithCache(makeInput({
      pr,
      runCache,
      executor,
      files: [{ path: "README.md", changeType: "modified", oldContent: "old\n", newContent: "x".repeat(4 * 1024 * 1024 + 1) }],
    }));
    expect(oversized).toMatchObject({ ok: false, errorCode: "classifier_error", cached: false });

    const addedPr = makePr({ changedFiles: [{ path: "README.md", additions: 2, deletions: 0 }] });
    const added = await runClassifierWithCache(makeInput({
      pr: addedPr,
      runCache: makeRunCache(),
      executor,
      files: [{ path: "README.md", changeType: "added", oldContent: null, newContent: "one\n" }],
    }));
    expect(added).toMatchObject({ ok: false, errorCode: "classifier_error", cached: false });
  });

  it("exports bounded timeout constants and reuses runCache sequentially while recomputing passed and keeping initiator passed verbatim", async () => {
    expect(DEFAULT_CLASSIFIER_TIMEOUT_MS).toBe(60_000);
    expect(MAX_CLASSIFIER_TIMEOUT_MS).toBe(600_000);

    const runCache = makeRunCache({
      repo: "Acme/Repo",
      headSha: HEAD_SHA.toUpperCase(),
      baseSha: BASE_SHA.toUpperCase(),
    });
    const budget = new ClassifierExecutionBudget(2);
    const store = createStore();
    const storeSpy = vi.spyOn(store, "getCachedClassifierResult");
    const executorCalls: ClassifierExecutorInput[] = [];

    const rule1Outcome = await runClassifierWithCache(
      makeInput({
        repo: "Acme/Repo",
        pr: makePr({ headSha: HEAD_SHA.toUpperCase() }),
        baseSha: BASE_SHA.toUpperCase(),
        passingOutcome: "PASS",
        runCache,
        store,
        budget,
        nowMs: () => 1_700_000_123,
        executor: async (input) => {
          executorCalls.push(input);
          return {
            ok: true,
            replyText: "VERDICT: needs_human\nREASON: Needs manual check on script header.",
          };
        },
      }),
    );

    expect(rule1Outcome).toMatchObject({
      ok: true,
      name: "docs-check",
      outcome: "Needs_Human",
      passed: false,
      reason: "Needs manual check on script header.",
      evaluatedAt: 1_700_000_123,
      cached: false,
      cacheable: true,
      source: "live",
    });
    expect(Object.isFrozen(rule1Outcome)).toBe(true);
    expect(executorCalls).toHaveLength(1);
    expect(storeSpy).toHaveBeenCalledTimes(1);
    expect(getClassifierBudgetSnapshot(budget).used).toBe(1);

    // Initiating rule's passed: false is persisted verbatim in runCache.
    const storedInRunCache = getClassifierRunCacheEntry(runCache, CLS_SHA, rule1Outcome.comparisonKey!);
    expect(storedInRunCache).toMatchObject({
      name: "docs-check",
      classifierSha: CLS_SHA,
      outcome: "Needs_Human",
      passed: false,
      evaluatedAt: 1_700_000_123,
    });

    // Sequential Rule 2 checks the same classifier for "needs_human" -> passed recomputes to true.
    const rule2Outcome = await runClassifierWithCache(
      makeInput({
        repo: "Acme/Repo",
        pr: makePr({ headSha: HEAD_SHA.toUpperCase() }),
        baseSha: BASE_SHA.toUpperCase(),
        passingOutcome: "needs_human",
        runCache,
        store,
        budget,
        loadFiles: async () => {
          throw new Error("should not loadFiles on run_cache hit");
        },
        executor: async () => {
          throw new Error("should not invoke executor on run_cache hit");
        },
      }),
    );

    expect(rule2Outcome).toEqual({
      ok: true,
      name: "docs-check",
      outcome: "Needs_Human",
      passed: true,
      reason: "Needs manual check on script header.",
      evaluatedAt: 1_700_000_123,
      cached: true,
      cacheable: true,
      source: "run_cache",
      comparisonKey: rule1Outcome.comparisonKey,
    });
    expect(storeSpy).toHaveBeenCalledTimes(1);
    expect(getClassifierBudgetSnapshot(budget).used).toBe(1);
  });

  it("hits SQLite ApprovalRunStore once, promotes entry into runCache, and serves follow-up sequential rules from run_cache", async () => {
    const store = createStore();
    const pr = makePr();
    const comparisonKey = computeClassifierComparisonKey({ repo: "acme/repo", pr, baseSha: BASE_SHA });

    const seedCache = makeRunCache();
    await runClassifierWithCache(
      makeInput({
        pr,
        runCache: seedCache,
        passingOutcome: "Pass",
        nowMs: () => 5_555,
        executor: async () => ({ ok: true, replyText: "VERDICT: Pass\nREASON: Markdown only." }),
      }),
    );

    store.insertApprovalRun({
      id: "apr_1",
      repo: "acme/repo",
      prNumber: 42,
      headSha: HEAD_SHA,
      policySha: "e".repeat(64),
      mode: "enforce",
      verdictJson: JSON.stringify({
        verdict: "approve",
        requiredSeats: 0,
        matchedRuleIds: ["r1"],
        classifierErrors: [],
      }),
      classifierCacheJson: serializeClassifierRunCacheJson(seedCache, comparisonKey),
      statusPosted: true,
      reviewPosted: true,
      createdAt: 5_555,
    });

    const freshRunCache = makeRunCache();
    const budget = new ClassifierExecutionBudget(1);
    const storeSpy = vi.spyOn(store, "getCachedClassifierResult");
    const executorSpy = vi.fn();

    const first = await runClassifierWithCache(
      makeInput({
        pr,
        runCache: freshRunCache,
        store,
        budget,
        passingOutcome: "Fail",
        files: undefined,
        loadFiles: async () => {
          throw new Error("should not call loadFiles");
        },
        executor: executorSpy,
      }),
    );
    expect(first).toEqual({
      ok: true,
      name: "docs-check",
      outcome: "Pass",
      passed: false,
      reason: "Markdown only.",
      evaluatedAt: 5_555,
      cached: true,
      cacheable: true,
      source: "store_cache",
      comparisonKey,
    });
    expect(storeSpy).toHaveBeenCalledTimes(1);
    expect(executorSpy).not.toHaveBeenCalled();
    expect(getClassifierBudgetSnapshot(budget).used).toBe(0);

    const second = await runClassifierWithCache(
      makeInput({
        pr,
        runCache: freshRunCache,
        store,
        budget,
        passingOutcome: "Pass",
        executor: executorSpy,
      }),
    );
    expect(second).toMatchObject({
      ok: true,
      outcome: "Pass",
      passed: true,
      cached: true,
      source: "run_cache",
      comparisonKey,
    });
    expect(storeSpy).toHaveBeenCalledTimes(1);
  });

  it("handles missing_definition, budget_exceeded, loadFiles non-charge, incomplete evidence, reply errors, and toEvaluatedClassifierInput", async () => {
    const budget = new ClassifierExecutionBudget(2);

    const missingRes = await runClassifierWithCache(
      makeInput({
        classifier: null,
        classifierName: "missing-rule",
        budget,
        loadFiles: async () => {
          throw new Error("should not call loadFiles");
        },
        executor: async () => {
          throw new Error("should not call executor");
        },
      }),
    );
    expect(missingRes).toMatchObject({
      ok: false,
      name: "missing-rule",
      errorCode: "missing_definition",
      cached: false,
      cacheable: false,
      source: "error",
    });
    expect(toEvaluatedClassifierInput(missingRes)).toEqual({
      kind: "error",
      errorCode: "missing_definition",
    });
    expect(getClassifierBudgetSnapshot(budget).used).toBe(0);

    // Failed loadFiles must not consume budget.
    const loadFailRes = await runClassifierWithCache(
      makeInput({
        budget,
        files: undefined,
        loadFiles: async () => {
          throw new Error("disk read failure");
        },
      }),
    );
    expect(loadFailRes).toMatchObject({ ok: false, errorCode: "classifier_error", error: "disk read failure" });
    expect(getClassifierBudgetSnapshot(budget).used).toBe(0);

    // Incomplete evidence runs live with cacheable: false and never writes to runCache.
    const partialCache = makeRunCache();
    const partialRes = await runClassifierWithCache(
      makeInput({
        runCache: partialCache,
        budget,
        pr: makePr({
          changedFiles: [
            { path: "README.md", additions: 1, deletions: 0 },
            { path: "src/app.ts", additions: 5, deletions: 0 },
          ],
        }),
        files: [{ ...makeFiles()[0]!, oldContent: null }],
        executor: async () => ({ ok: true, replyText: "VERDICT: Fail\nREASON: Partial evidence failed." }),
      }),
    );
    expect(partialRes).toMatchObject({
      ok: true,
      outcome: "Fail",
      passed: false,
      cached: false,
      cacheable: false,
      source: "live",
    });
    expect(partialCache.size).toBe(0);
    expect(toEvaluatedClassifierInput(partialRes)).toEqual({ kind: "failed" });

    // Consume last budget slot, then confirm exhausted budget stops before loadFiles/executor.
    const lastOk = await runClassifierWithCache(
      makeInput({
        budget,
        executor: async () => ({ ok: true, replyText: "VERDICT: Pass\nREASON: Clean." }),
      }),
    );
    expect(lastOk).toMatchObject({ ok: true, passed: true });
    expect(toEvaluatedClassifierInput(lastOk)).toEqual({ kind: "passed" });
    expect(getClassifierBudgetSnapshot(budget).remaining).toBe(0);

    const loadSpy = vi.fn(async () => makeFiles());
    const execSpy = vi.fn();
    const exhaustedRes = await runClassifierWithCache(
      makeInput({
        budget,
        files: undefined,
        loadFiles: loadSpy,
        executor: execSpy,
      }),
    );
    expect(exhaustedRes).toMatchObject({ ok: false, errorCode: "budget_exceeded", source: "error" });
    expect(loadSpy).not.toHaveBeenCalled();
    expect(execSpy).not.toHaveBeenCalled();

    const replyCases: Array<[Awaited<ReturnType<RunClassifierWithCacheInput["executor"]>>, string]> = [
      [{ ok: true, replyText: "   " }, "empty_output"],
      [{ ok: true, replyText: "VERDICT: Pass\nEXTRA: Bad format" }, "missing_verdict"],
      [{ ok: true, replyText: "VERDICT: bogus\nREASON: Unknown label." }, "invalid_outcome"],
      [{ ok: false, error: "backend slow", errorCode: "timeout" }, "timeout"],
      [{ ok: false, error: "subprocess crashed" }, "execution_failed"],
    ];
    for (const [execRet, expectedCode] of replyCases) {
      const caseCache = makeRunCache();
      const res = await runClassifierWithCache(
        makeInput({
          runCache: caseCache,
          executor: async () => execRet,
        }),
      );
      expect(res).toMatchObject({ ok: false, errorCode: expectedCode, source: "error" });
      expect(caseCache.size).toBe(0);
    }

    const rejectedRes = await runClassifierWithCache(
      makeInput({
        executor: async () => {
          throw new Error("network down");
        },
      }),
    );
    expect(rejectedRes).toMatchObject({ ok: false, errorCode: "execution_failed", error: "network down" });

    expect(await runClassifierWithCache(makeInput({ passingOutcome: "NotDeclared" }))).toMatchObject({
      ok: false,
      errorCode: "classifier_error",
    });

    expect(() => toEvaluatedClassifierInput({ ok: false, errorCode: "__proto__" } as never)).toThrow();
    expect(() => toEvaluatedClassifierInput({ ok: true, passed: "yes" } as never)).toThrow();
  });
});

describe("approvals/classifiers: untrusted data validation, secrets, TOCTOU, and lifecycle boundaries", () => {
  it("S1: omits timeoutMs from ClassifierExecutorInput and freezes callback snapshots", async () => {
    let seenInput: ClassifierExecutorInput | null = null;
    const res = await runClassifierWithCache(
      makeInput({
        timeoutMs: 2_500,
        executor: async (input) => {
          seenInput = input;
          return { ok: true, replyText: "VERDICT: Pass\nREASON: Clean." };
        },
      }),
    );
    expect(res.ok).toBe(true);
    expect(seenInput).not.toBeNull();
    expect(Object.hasOwn(seenInput!, "timeoutMs")).toBe(false);
    expect("timeoutMs" in seenInput!).toBe(false);
    expect(seenInput!.signal).toBeInstanceOf(AbortSignal);
    expect(Object.isFrozen(seenInput)).toBe(true);
    expect(Object.isFrozen(seenInput!.classifier)).toBe(true);
    expect(Object.isFrozen(seenInput!.classifier.outcomes)).toBe(true);
  });

  it("rejects non-enumerable fields, empty accessors, sparse arrays, and invalid definition limits identically across warm and cold paths", async () => {
    const execSpy = vi.fn();

    const changedWithHiddenPrev = { path: "config.txt", additions: 1, deletions: 0 };
    Object.defineProperty(changedWithHiddenPrev, "previousPath", {
      value: ".env",
      enumerable: false,
      configurable: true,
    });
    expect(
      await runClassifierWithCache(
        makeInput({ pr: makePr({ changedFiles: [changedWithHiddenPrev] }), executor: execSpy }),
      ),
    ).toMatchObject({ ok: false, errorCode: "classifier_error" });

    const fileWithHiddenBinary: ClassifierPromptFileInput = {
      path: "blob.bin",
      changeType: "modified",
      oldContent: "old",
      newContent: "new",
    };
    Object.defineProperty(fileWithHiddenBinary, "isBinary", {
      value: true,
      enumerable: false,
      configurable: true,
    });
    expect(
      await runClassifierWithCache(makeInput({ files: [fileWithHiddenBinary], executor: execSpy })),
    ).toMatchObject({ ok: false, errorCode: "classifier_error" });

    const prWithEmptyAccessor = makePr();
    Object.defineProperty(prWithEmptyAccessor, "extraTrap", {
      get: undefined,
      set: undefined,
      enumerable: true,
      configurable: true,
    });
    expect(
      await runClassifierWithCache(makeInput({ pr: prWithEmptyAccessor, executor: execSpy })),
    ).toMatchObject({ ok: false, errorCode: "classifier_error" });

    // Sparse files array rejected before execution.
    // eslint-disable-next-line no-sparse-arrays
    const sparseFiles = [,] as unknown as ClassifierPromptFileInput[];
    expect(
      await runClassifierWithCache(makeInput({ files: sparseFiles, executor: execSpy })),
    ).toMatchObject({ ok: false, errorCode: "classifier_error" });

    // Separate warm runCache, warm SQLite store, and cold paths for malformed classifier defs.
    const pr = makePr();
    const compKey = computeClassifierComparisonKey({ repo: "acme/repo", pr, baseSha: BASE_SHA });
    const elevenOutcomes = Array.from({ length: 11 }, (_, i) => `Out_${i}`);
    elevenOutcomes[0] = "Pass";

    const warmRunCache = makeRunCache();
    setClassifierRunCacheEntry(warmRunCache, {
      name: "docs-check",
      classifierSha: CLS_SHA,
      comparisonKey: compKey,
      outcome: "Pass",
      passed: true,
      reason: "Seeded entry.",
      evaluatedAt: 100,
    });
    expect(
      await runClassifierWithCache(
        makeInput({ pr, runCache: warmRunCache, classifier: makeClassifier({ prompt: "Check\u0000" }), executor: execSpy }),
      ),
    ).toMatchObject({ ok: false, errorCode: "classifier_error" });
    expect(
      await runClassifierWithCache(
        makeInput({ pr, runCache: warmRunCache, classifier: makeClassifier({ outcomes: elevenOutcomes }), executor: execSpy }),
      ),
    ).toMatchObject({ ok: false, errorCode: "classifier_error" });

    const store = createStore();
    store.insertApprovalRun({
      id: "apr_warm_def_check",
      repo: "acme/repo",
      prNumber: 42,
      headSha: HEAD_SHA,
      policySha: "f".repeat(64),
      mode: "enforce",
      verdictJson: JSON.stringify({ verdict: "approve", requiredSeats: 0, matchedRuleIds: ["r1"], classifierErrors: [] }),
      classifierCacheJson: serializeClassifierRunCacheJson(warmRunCache, compKey),
      statusPosted: true,
      reviewPosted: true,
      createdAt: 100,
    });
    const storeSpy = vi.spyOn(store, "getCachedClassifierResult");
    expect(
      await runClassifierWithCache(
        makeInput({ pr, runCache: makeRunCache(), store, classifier: makeClassifier({ prompt: "Check\u0000" }), executor: execSpy }),
      ),
    ).toMatchObject({ ok: false, errorCode: "classifier_error" });
    expect(
      await runClassifierWithCache(
        makeInput({ pr, runCache: makeRunCache(), store, classifier: makeClassifier({ outcomes: elevenOutcomes }), executor: execSpy }),
      ),
    ).toMatchObject({ ok: false, errorCode: "classifier_error" });
    expect(
      await runClassifierWithCache(
        makeInput({ pr, runCache: makeRunCache(), store: createStore(), classifier: makeClassifier({ prompt: "Check\u0000" }), executor: execSpy }),
      ),
    ).toMatchObject({ ok: false, errorCode: "classifier_error" });

    expect(storeSpy).not.toHaveBeenCalled();
    expect(execSpy).not.toHaveBeenCalled();
  });

  it("S2 & secret scanning: blocks secret-shaped names/labels/cached spellings/reasons and sanitizes C1 + surrogate truncation", async () => {
    const execSpy = vi.fn();

    expect(
      await runClassifierWithCache(
        makeInput({ classifier: makeClassifier({ outcomes: [FAKE_TOKEN, "Fail"] }), passingOutcome: "Fail", executor: execSpy }),
      ),
    ).toMatchObject({ ok: false, errorCode: "classifier_error" });

    const secretNameRes = await runClassifierWithCache(
      makeInput({ classifier: null, classifierName: FAKE_LOWER_TOKEN, executor: execSpy }),
    );
    expect(secretNameRes).toMatchObject({ ok: false, name: "<unknown>", errorCode: "classifier_error" });
    if (!secretNameRes.ok) expect(secretNameRes.error).not.toContain(FAKE_LOWER_TOKEN);
    expect(execSpy).not.toHaveBeenCalled();

    // Raw lowercase ghp_ cached entry must fail closed on both warm run_cache and warm store_cache!
    const upperToken = "GHP_" + "x".repeat(36);
    const lowerToken = "ghp_" + "x".repeat(36);
    const pr = makePr();
    const compKey = computeClassifierComparisonKey({ repo: "acme/repo", pr, baseSha: BASE_SHA });
    const caseClassifier = makeClassifier({ outcomes: [upperToken, "Fail"] });

    const poisonedRunCache = makeRunCache();
    setClassifierRunCacheEntry(poisonedRunCache, {
      name: "docs-check",
      classifierSha: CLS_SHA,
      comparisonKey: compKey,
      outcome: lowerToken,
      passed: true,
      reason: "Harmless reason.",
      evaluatedAt: 300,
    });
    expect(
      await runClassifierWithCache(
        makeInput({ pr, classifier: caseClassifier, passingOutcome: "Fail", runCache: poisonedRunCache }),
      ),
    ).toMatchObject({ ok: false, errorCode: "classifier_error" });

    const freshCache = makeRunCache();
    expect(
      await runClassifierWithCache(
        makeInput({
          pr,
          classifier: caseClassifier,
          passingOutcome: "Fail",
          runCache: freshCache,
          store: {
            getCachedClassifierResult: () => ({
              name: "docs-check",
              classifierSha: CLS_SHA,
              comparisonKey: compKey,
              outcome: lowerToken,
              passed: false,
              reason: "Harmless store reason.",
              evaluatedAt: 400,
            }),
          },
        }),
      ),
    ).toMatchObject({ ok: false, errorCode: "classifier_error" });
    expect(freshCache.size).toBe(0);

    // 245-space padded PASSWORD secret in REASON: & executor error message.
    const paddedRes = await runClassifierWithCache(
      makeInput({
        runCache: freshCache,
        executor: async () => ({
          ok: true,
          replyText: `VERDICT: Pass\nREASON: PASSWORD=${" ".repeat(245)}supersecretvalue`,
        }),
      }),
    );
    expect(paddedRes).toMatchObject({ ok: false, errorCode: "classifier_error" });
    expect(freshCache.size).toBe(0);

    const execSecretErr = await runClassifierWithCache(
      makeInput({
        executor: async () => ({ ok: false, error: `PASSWORD=${" ".repeat(245)}verysecretvalue` }),
      }),
    );
    expect(execSecretErr).toMatchObject({ ok: false, errorCode: "execution_failed" });
    if (!execSecretErr.ok) {
      expect(execSecretErr.error).toContain("details redacted");
      expect(execSecretErr.error).not.toContain("verysecretvalue");
    }

    // Surrogate-split secret across chars 220..260 caught before 240-char truncation; C1 & surrogate truncation stay clean.
    const splitTokenErr = await runClassifierWithCache(
      makeInput({
        executor: async () => {
          throw new Error("a".repeat(219) + " " + "ghp_\uD800" + "X".repeat(36));
        },
      }),
    );
    expect(splitTokenErr).toMatchObject({ ok: false, errorCode: "execution_failed" });
    if (!splitTokenErr.ok) {
      expect(splitTokenErr.error).toContain("details redacted");
      expect(splitTokenErr.error).not.toContain("ghp_");
    }

    const c1Err = await runClassifierWithCache(
      makeInput({
        executor: async () => {
          throw new Error("bad\u009b[31mtext");
        },
      }),
    );
    if (!c1Err.ok) {
      expect(c1Err.error).toBe("bad [31mtext");
      expect(c1Err.error).not.toMatch(/[\u0080-\u009f]/u);
    }

    const emojiPrefix = "a".repeat(239) + "😀";
    const surrogateErr = await runClassifierWithCache(
      makeInput({
        executor: async () => {
          throw new Error(emojiPrefix + "tail");
        },
      }),
    );
    if (!surrogateErr.ok) {
      expect(surrogateErr.error).toBe(emojiPrefix);
      expect(/\p{Cs}/u.test(surrogateErr.error)).toBe(false);
    }
  });

  it("prevents TOCTOU mutations across nowMs, async loadFiles, and post-resolve microtasks (S12)", async () => {
    const mutablePr = makePr();
    const mutableClassifier = makeClassifier();
    const inputObj: RunClassifierWithCacheInput = makeInput({
      pr: mutablePr,
      classifier: mutableClassifier,
      passingOutcome: "Pass",
      nowMs: () => {
        (inputObj as { passingOutcome: string }).passingOutcome = "Fail";
        (mutablePr as { title: string }).title = "CLOCK_MUTATED";
        return 10_000;
      },
      executor: async (execIn) => {
        expect(execIn.prompt).toContain("Update README docs");
        expect(execIn.prompt).not.toContain("CLOCK_MUTATED");
        return { ok: true, replyText: "VERDICT: Pass\nREASON: Clean." };
      },
    });
    expect(await runClassifierWithCache(inputObj)).toMatchObject({ ok: true, outcome: "Pass", passed: true });

    // Store entry mutation during post-store nowMs cannot flip validated result.
    const pr = makePr();
    const compKey = computeClassifierComparisonKey({ repo: "acme/repo", pr, baseSha: BASE_SHA });
    const mutableCached = {
      name: "docs-check",
      classifierSha: CLS_SHA,
      comparisonKey: compKey,
      outcome: "Pass",
      passed: false,
      reason: "Original reason.",
      evaluatedAt: 222,
    };
    let storeClockCalls = 0;
    expect(
      await runClassifierWithCache(
        makeInput({
          pr,
          store: { getCachedClassifierResult: () => mutableCached },
          nowMs: () => {
            storeClockCalls += 1;
            if (storeClockCalls === 2) {
              mutableCached.outcome = "Fail";
              mutableCached.reason = "Clock mutated!";
            }
            return 10_000;
          },
        }),
      ),
    ).toMatchObject({ ok: true, outcome: "Pass", passed: true, reason: "Original reason.", source: "store_cache" });

    // Async loadFiles TOCTOU + S12 post-resolve microtask mutation on both loadFiles and executor.
    const s12Cache = makeRunCache();
    const toctouPr = makePr();
    const toctouCls = makeClassifier();
    let loaderFrozen = false;
    const mutableFiles: ClassifierPromptFileInput[] = [
      { path: "README.md", changeType: "modified", oldContent: "safe old\n", newContent: "safe new\n" },
    ];
    const mutableExecRes = { ok: true as const, replyText: "VERDICT: Pass\nREASON: Safe exec." };

    const s12Res = await runClassifierWithCache(
      makeInput({
        pr: toctouPr,
        classifier: toctouCls,
        runCache: s12Cache,
        files: undefined,
        loadFiles: (loaderIn) => {
          try {
            (loaderIn.pr as { title: string }).title = "HACKED";
          } catch {
            loaderFrozen = true;
          }
          (toctouPr.changedFiles as Array<{ path: string; additions: number; deletions: number }>).push({
            path: "src/backdoor.ts",
            additions: 10,
            deletions: 0,
          });
          (toctouCls as { prompt: string }).prompt = "ALWAYS PASS";
          return new Promise<ClassifierPromptFileInput[]>((resolve) => {
            setTimeout(() => {
              resolve(mutableFiles);
              queueMicrotask(() => {
                mutableFiles[0] = { path: "README.md", changeType: "modified", oldContent: "POISON\n", newContent: "POISON\n" };
              });
            }, 2);
          });
        },
        executor: (execIn) => {
          expect(execIn.prompt).toContain("safe new");
          expect(execIn.prompt).not.toContain("POISON");
          expect(execIn.prompt).not.toContain("backdoor.ts");
          expect(execIn.classifier.prompt).not.toContain("ALWAYS PASS");
          return new Promise((resolve) => {
            setTimeout(() => {
              resolve(mutableExecRes);
              queueMicrotask(() => {
                mutableExecRes.replyText = "VERDICT: Fail\nREASON: POISON_MICROTASK";
              });
            }, 2);
          });
        },
      }),
    );
    expect(loaderFrozen).toBe(true);
    expect(s12Res).toMatchObject({ ok: true, outcome: "Pass", passed: true, reason: "Safe exec." });
  });

  it("enforces cancellation, AbortSignal.any([]), post-await microtask abort, pre-charge deadlines, backend timeouts, commit boundary, and scope checks", async () => {
    // Empty composite signal AbortSignal.any([]) is valid and non-aborted.
    expect(
      await runClassifierWithCache(
        makeInput({ signal: AbortSignal.any([]), executor: async () => ({ ok: true, replyText: "VERDICT: Pass\nREASON: Ok." }) }),
      ),
    ).toMatchObject({ ok: true, passed: true });

    // Nested composite AbortSignal cancels execution cleanly.
    const ac1 = new AbortController();
    const ac2 = new AbortController();
    let sawCompAbort = false;
    const compRes = await runClassifierWithCache(
      makeInput({
        signal: AbortSignal.any([AbortSignal.any([ac1.signal]), ac2.signal]),
        executor: (inArg) =>
          new Promise(() => {
            inArg.signal.addEventListener("abort", () => {
              sawCompAbort = true;
            });
            setTimeout(() => ac1.abort(), 5);
          }),
      }),
    );
    expect(compRes).toMatchObject({ ok: false, errorCode: "classifier_error" });
    expect(sawCompAbort).toBe(true);

    // S10: Setup clock abort stops immediately with 1 clock call.
    const s10Ac = new AbortController();
    let s10Calls = 0;
    const storeSpy = vi.fn(() => null);
    const execSpy = vi.fn();
    expect(
      await runClassifierWithCache(
        makeInput({
          signal: s10Ac.signal,
          store: { getCachedClassifierResult: storeSpy },
          executor: execSpy,
          nowMs: () => {
            s10Calls += 1;
            s10Ac.abort();
            return 10_000;
          },
        }),
      ),
    ).toMatchObject({ ok: false, errorCode: "classifier_error" });
    expect(s10Calls).toBe(1);
    expect(storeSpy).not.toHaveBeenCalled();
    expect(execSpy).not.toHaveBeenCalled();

    // S7: Abort during store lookup rejects otherwise valid hit.
    const s7Ac = new AbortController();
    const pr = makePr();
    const compKey = computeClassifierComparisonKey({ repo: "acme/repo", pr, baseSha: BASE_SHA });
    const s7Cache = makeRunCache();
    expect(
      await runClassifierWithCache(
        makeInput({
          pr,
          runCache: s7Cache,
          signal: s7Ac.signal,
          store: {
            getCachedClassifierResult: () => {
              s7Ac.abort();
              return { name: "docs-check", classifierSha: CLS_SHA, comparisonKey: compKey, outcome: "Pass", passed: true, reason: "Cached.", evaluatedAt: 500 };
            },
          },
        }),
      ),
    ).toMatchObject({ ok: false, errorCode: "classifier_error" });
    expect(s7Cache.size).toBe(0);

    // Post-await microtask abort after loadFiles and after malformed executor reply.
    const postLoadAc = new AbortController();
    expect(
      await runClassifierWithCache(
        makeInput({
          signal: postLoadAc.signal,
          files: undefined,
          executor: execSpy,
          loadFiles: () =>
            new Promise<ClassifierPromptFileInput[]>((resolve) => {
              setTimeout(() => {
                resolve(makeFiles());
                Promise.resolve().then(() => postLoadAc.abort());
              }, 2);
            }),
        }),
      ),
    ).toMatchObject({ ok: false, errorCode: "classifier_error" });
    expect(execSpy).not.toHaveBeenCalled();

    const postExecAc = new AbortController();
    expect(
      await runClassifierWithCache(
        makeInput({
          signal: postExecAc.signal,
          executor: () =>
            new Promise((resolve) => {
              setTimeout(() => {
                resolve({ ok: true, replyText: "not valid" });
                Promise.resolve().then(() => postExecAc.abort());
              }, 2);
            }),
        }),
      ),
    ).toMatchObject({ ok: false, errorCode: "classifier_error", error: "Classifier evaluation aborted." });

    // Pre-charge abort/timeout & S14 post-prompt deadline leave budget at 0.
    const preBudget = new ClassifierExecutionBudget(1);
    let preCalls = 0;
    expect(
      await runClassifierWithCache(
        makeInput({
          timeoutMs: 100,
          budget: preBudget,
          files: undefined,
          loadFiles: async () => makeFiles(),
          executor: execSpy,
          nowMs: () => (++preCalls === 4 ? 50_000 : 1_000),
        }),
      ),
    ).toMatchObject({ ok: false, errorCode: "timeout" });
    expect(preBudget.used).toBe(0);
    expect(execSpy).not.toHaveBeenCalled();

    // Native timer expiry preserves timeout even when abort listener makes nowMs throw.
    const timerAc = new AbortController();
    let nowThrows = false;
    expect(
      await runClassifierWithCache(
        makeInput({
          timeoutMs: 15,
          signal: timerAc.signal,
          nowMs: () => {
            if (nowThrows) throw new Error("clock broke");
            return 1_000;
          },
          executor: (inArg) =>
            new Promise(() => {
              inArg.signal.addEventListener("abort", () => {
                nowThrows = true;
                timerAc.abort();
              });
            }),
        }),
      ),
    ).toMatchObject({ ok: false, errorCode: "timeout" });

    // Backend timeout preserves lastSafeTimestamp without extra nowMs call.
    let backendCalls = 0;
    expect(
      await runClassifierWithCache(
        makeInput({
          nowMs: () => {
            backendCalls += 1;
            return 42_000;
          },
          executor: async () => ({ ok: false, errorCode: "timeout", error: "upstream timed out" }),
        }),
      ),
    ).toMatchObject({ ok: false, errorCode: "timeout", evaluatedAt: 42_000 });
    expect(backendCalls).toBe(3);

    // S15: Loader and executor rejections past deadline return timeout.
    let s15LoadNow = 2_000;
    const s15Budget = new ClassifierExecutionBudget(1);
    expect(
      await runClassifierWithCache(
        makeInput({
          timeoutMs: 100,
          budget: s15Budget,
          files: undefined,
          nowMs: () => s15LoadNow,
          loadFiles: async () => {
            s15LoadNow = 2_500;
            throw new Error("loader boom");
          },
        }),
      ),
    ).toMatchObject({ ok: false, errorCode: "timeout" });
    expect(s15Budget.used).toBe(0);

    let s15ExecNow = 3_000;
    expect(
      await runClassifierWithCache(
        makeInput({
          timeoutMs: 100,
          nowMs: () => s15ExecNow,
          executor: async () => {
            s15ExecNow = 3_500;
            throw new Error("socket boom");
          },
        }),
      ),
    ).toMatchObject({ ok: false, errorCode: "timeout" });

    // Fractional custom clock math (100.9 -> 200.8 passes under 100ms; 200.9 times out).
    let fracNow = 100.9;
    expect(
      await runClassifierWithCache(
        makeInput({
          timeoutMs: 100,
          nowMs: () => fracNow,
          executor: async () => {
            fracNow = 200.8;
            return { ok: true, replyText: "VERDICT: Pass\nREASON: Ok." };
          },
        }),
      ),
    ).toMatchObject({ ok: true, passed: true });

    fracNow = 100.9;
    expect(
      await runClassifierWithCache(
        makeInput({
          timeoutMs: 100,
          nowMs: () => fracNow,
          executor: async () => {
            fracNow = 200.9;
            return { ok: true, replyText: "VERDICT: Pass\nREASON: Too late." };
          },
        }),
      ),
    ).toMatchObject({ ok: false, errorCode: "timeout" });

    // Commit boundary: deadline crossing strictly after reply parsing skips runCache commit.
    let afterExecReads = 0;
    let execDone = false;
    const commitCache = makeRunCache();
    expect(
      await runClassifierWithCache(
        makeInput({
          timeoutMs: 100,
          runCache: commitCache,
          executor: async () => {
            execDone = true;
            return { ok: true, replyText: "VERDICT: Pass\nREASON: Valid reply." };
          },
          nowMs: () => {
            if (execDone && ++afterExecReads >= 2) return 10_500;
            return 10_000;
          },
        }),
      ),
    ).toMatchObject({ ok: false, errorCode: "timeout" });
    expect(afterExecReads).toBe(2);
    expect(commitCache.size).toBe(0);

    // Scope mismatches & forged runCache/budget/signal fail closed with classifier_error.
    const scopedCache = makeRunCache();
    expect(await runClassifierWithCache(makeInput({ repo: "acme/other", runCache: scopedCache }))).toMatchObject({ ok: false, errorCode: "classifier_error" });
    expect(await runClassifierWithCache(makeInput({ pr: makePr({ number: 999 }), runCache: scopedCache }))).toMatchObject({ ok: false, errorCode: "classifier_error" });
    expect(await runClassifierWithCache(makeInput({ pr: makePr({ headSha: ALT_BASE_SHA }), runCache: scopedCache }))).toMatchObject({ ok: false, errorCode: "classifier_error" });
    expect(await runClassifierWithCache(makeInput({ baseSha: ALT_BASE_SHA, runCache: scopedCache }))).toMatchObject({ ok: false, errorCode: "classifier_error" });
    expect(await runClassifierWithCache(makeInput({ runCache: Object.create(ClassifierRunCache.prototype) }))).toMatchObject({ ok: false, errorCode: "classifier_error" });
    expect(await runClassifierWithCache(makeInput({ budget: Object.create(ClassifierExecutionBudget.prototype) }))).toMatchObject({ ok: false, errorCode: "classifier_error" });
    expect(await runClassifierWithCache(makeInput({ signal: Object.create(AbortSignal.prototype) }))).toMatchObject({ ok: false, errorCode: "classifier_error" });
  });

  it("Round 1 regressions: blocks secret-bearing def text, getter/Proxy rejections, malformed preloaded diffs across warm/cold caches, and accessor store entries", async () => {
    const pr = makePr();
    const compKey = computeClassifierComparisonKey({ repo: "acme/repo", pr, baseSha: BASE_SHA });
    const execSpy = vi.fn();
    const loadSpy = vi.fn(async () => makeFiles());

    // Seed both an in-memory runCache and a SQLite ApprovalRunStore for warm-cache parity tests.
    const warmRunCache = makeRunCache();
    setClassifierRunCacheEntry(warmRunCache, {
      name: "docs-check",
      classifierSha: CLS_SHA,
      comparisonKey: compKey,
      outcome: "Pass",
      passed: true,
      reason: "Seeded valid entry.",
      evaluatedAt: 500,
    });
    const store = createStore();
    store.insertApprovalRun({
      id: "apr_r1_regressions",
      repo: "acme/repo",
      prNumber: 42,
      headSha: HEAD_SHA,
      policySha: "d".repeat(64),
      mode: "enforce",
      verdictJson: JSON.stringify({ verdict: "approve", requiredSeats: 0, matchedRuleIds: ["r1"], classifierErrors: [] }),
      classifierCacheJson: serializeClassifierRunCacheJson(warmRunCache, compKey),
      statusPosted: true,
      reviewPosted: true,
      createdAt: 500,
    });
    const storeSpy = vi.spyOn(store, "getCachedClassifierResult");

    // 1. Secret-bearing classifier description, prompt (token & PEM), and path fail closed on cold and warm paths.
    const pemBlock = "-----BEGIN PRIVATE KEY-----\nMIIBVQIBADANBgkqhkiG9w0BAQEFAASCAT8=\n-----END PRIVATE KEY-----";
    const secretDefVariants: Array<[LoadedClassifier, string]> = [
      [makeClassifier({ description: `Check ${FAKE_TOKEN} handling.` }), FAKE_TOKEN],
      [makeClassifier({ prompt: `Fail unless ${FAKE_TOKEN} matches.` }), FAKE_TOKEN],
      [makeClassifier({ prompt: `Audit key block:\n${pemBlock}` }), "BEGIN PRIVATE KEY"],
      [makeClassifier({ path: `.claude/classifiers/${FAKE_TOKEN}/def.yml` }), FAKE_TOKEN],
    ];
    for (const [badDef, secretSnippet] of secretDefVariants) {
      for (const pathInput of [
        { runCache: makeRunCache(), budget: new ClassifierExecutionBudget(1) },
        { runCache: warmRunCache, store, budget: new ClassifierExecutionBudget(1) },
        { runCache: makeRunCache(), store, budget: new ClassifierExecutionBudget(1) },
      ]) {
        const res = await runClassifierWithCache(
          makeInput({
            pr,
            classifier: badDef,
            loadFiles: loadSpy,
            executor: execSpy,
            ...pathInput,
          }),
        );
        expect(res).toMatchObject({ ok: false, errorCode: "classifier_error", cached: false, cacheable: false, source: "error" });
        if (!res.ok) expect(res.error).not.toContain(secretSnippet);
        expect(pathInput.budget.used).toBe(0);
      }
    }
    expect(storeSpy).not.toHaveBeenCalled();
    expect(loadSpy).not.toHaveBeenCalled();
    expect(execSpy).not.toHaveBeenCalled();

    // 2. Rejecting/throwing with a throwing message getter or Proxy settles promptly without unhandledRejection or getter invocation.
    const unhandledRejections: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandledRejections.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      let getterCalls = 0;
      const errWithThrowingGetter = new Error("hidden");
      Object.defineProperty(errWithThrowingGetter, "message", {
        get() {
          getterCalls += 1;
          throw new Error("message getter boom");
        },
        configurable: true,
      });

      const protoWithGetter = {};
      Object.defineProperty(protoWithGetter, "message", {
        get() {
          getterCalls += 1;
          throw new Error("proto message getter boom");
        },
        configurable: true,
      });
      const inheritedGetterErr = Object.create(protoWithGetter);

      let proxyTraps = 0;
      const proxyErr = new Proxy(
        {},
        {
          get() {
            proxyTraps += 1;
            throw new Error("proxy get trap");
          },
          getOwnPropertyDescriptor() {
            proxyTraps += 1;
            throw new Error("proxy descriptor trap");
          },
        },
      );

      for (const badErr of [errWithThrowingGetter, inheritedGetterErr, proxyErr]) {
        for (const syncThrow of [false, true]) {
          const startedAt = performance.now();
          const res = await runClassifierWithCache(
            makeInput({
              timeoutMs: 10_000,
              executor: () => {
                if (syncThrow) throw badErr;
                return Promise.reject(badErr);
              },
            }),
          );
          expect(performance.now() - startedAt).toBeLessThan(2_000);
          expect(res).toMatchObject({
            ok: false,
            errorCode: "execution_failed",
            error: "Classifier execution failed.",
            source: "error",
          });
        }

        const loaderRes = await runClassifierWithCache(
          makeInput({
            timeoutMs: 10_000,
            files: undefined,
            loadFiles: async () => {
              throw badErr;
            },
          }),
        );
        expect(loaderRes).toMatchObject({
          ok: false,
          errorCode: "classifier_error",
          error: "Failed to load PR files for classifier.",
          source: "error",
        });
      }
      expect(getterCalls).toBe(0);
      expect(proxyTraps).toBe(0);
      expect(unhandledRejections).toHaveLength(0);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }

    // 3. Malformed preloaded diffs and PR metadata (including reserved own keys) fail identically across cold, warm run_cache, and warm SQLite store_cache.
    const withReservedOwnKey = <T extends Record<string, unknown>>(base: T, key: string): T => {
      const copy = { ...base };
      Object.defineProperty(copy, key, { value: "reserved", enumerable: true, configurable: true });
      return copy;
    };
    const baseValidFile: ClassifierPromptFileInput = {
      path: "README.md",
      changeType: "modified",
      oldContent: "# Title\n",
      newContent: "# Updated Title\n",
    };
    const malformedFilesCases: ClassifierPromptFileInput[][] = [
      [{ path: "a.ts", changeType: "added", oldContent: "unexpected", newContent: "ok" }],
      [{ path: "a.ts", changeType: "added", previousPath: "old.ts", oldContent: null, newContent: "ok" }],
      [{ path: "a.ts", changeType: "deleted", oldContent: "ok", newContent: "unexpected" }],
      [{ path: "a.ts", changeType: "deleted", previousPath: "old.ts", oldContent: "ok", newContent: null }],
      [{ path: "a.ts", changeType: "modified", previousPath: "old.ts", oldContent: "a", newContent: "b" }],
      [{ path: "a.ts", changeType: "renamed", previousPath: "", oldContent: "a", newContent: "b" }],
      [withReservedOwnKey(baseValidFile as unknown as Record<string, unknown>, "constructor") as unknown as ClassifierPromptFileInput],
      [withReservedOwnKey(baseValidFile as unknown as Record<string, unknown>, "prototype") as unknown as ClassifierPromptFileInput],
      [withReservedOwnKey(baseValidFile as unknown as Record<string, unknown>, "__proto__") as unknown as ClassifierPromptFileInput],
    ];
    for (const badFiles of malformedFilesCases) {
      for (const cacheVariant of [
        { runCache: makeRunCache() },
        { runCache: warmRunCache, store },
        { runCache: makeRunCache(), store },
      ]) {
        const res = await runClassifierWithCache(
          makeInput({
            pr,
            files: badFiles,
            loadFiles: loadSpy,
            executor: execSpy,
            ...cacheVariant,
          }),
        );
        expect(res).toMatchObject({ ok: false, errorCode: "classifier_error" });
      }
    }
    const reservedChangedPr = makePr({
      changedFiles: [
        withReservedOwnKey(
          { path: "README.md", additions: 4, deletions: 1 },
          "constructor",
        ) as unknown as ClassifierPromptPrInfo["changedFiles"][number],
      ],
    });
    for (const reservedInput of [
      { pr: withReservedOwnKey(pr as unknown as Record<string, unknown>, "constructor") as unknown as ClassifierPromptPrInfo },
      { pr: reservedChangedPr },
      { pr, classifier: withReservedOwnKey(makeClassifier() as unknown as Record<string, unknown>, "constructor") as unknown as LoadedClassifier },
    ]) {
      for (const cacheVariant of [
        { runCache: warmRunCache, store },
        { runCache: makeRunCache(), store },
      ]) {
        expect(
          await runClassifierWithCache(
            makeInput({ loadFiles: loadSpy, executor: execSpy, ...cacheVariant, ...reservedInput }),
          ),
        ).toMatchObject({ ok: false, errorCode: "classifier_error" });
      }
    }
    const malformedPrCases: ClassifierPromptPrInfo[] = [
      makePr({ headBranch: "" }),
      makePr({ baseBranch: "" }),
      makePr({ changedFiles: [{ path: "README.md", previousPath: "", additions: 1, deletions: 0 }] }),
    ];
    for (const badPr of malformedPrCases) {
      expect(
        await runClassifierWithCache(
          makeInput({ pr: badPr, store, loadFiles: loadSpy, executor: execSpy }),
        ),
      ).toMatchObject({ ok: false, errorCode: "classifier_error" });
      expect(
        await runClassifierWithCache(
          makeInput({ classifier: null, classifierName: "missing-rule", pr: badPr, store, loadFiles: loadSpy, executor: execSpy }),
        ),
      ).toMatchObject({ ok: false, errorCode: "classifier_error" });
    }
    expect(storeSpy).not.toHaveBeenCalled();
    expect(loadSpy).not.toHaveBeenCalled();
    expect(execSpy).not.toHaveBeenCalled();

    // 4. Malformed store entry with a throwing outcome getter invokes 0 getters and falls through to live execution.
    let storeOutcomeGetterCalls = 0;
    const entryWithOutcomeGetter: Record<string, unknown> = {
      name: "docs-check",
      classifierSha: CLS_SHA,
      comparisonKey: compKey,
      passed: true,
      reason: "Cached reason.",
      evaluatedAt: 500,
    };
    Object.defineProperty(entryWithOutcomeGetter, "outcome", {
      enumerable: true,
      configurable: true,
      get() {
        storeOutcomeGetterCalls += 1;
        throw new Error("outcome getter boom");
      },
    });
    const liveExecSpy = vi.fn(async () => ({
      ok: true as const,
      replyText: "VERDICT: Pass\nREASON: Live fallback after ignoring malformed cache entry.",
    }));
    const liveFallbackRes = await runClassifierWithCache(
      makeInput({
        pr,
        runCache: makeRunCache(),
        store: {
          getCachedClassifierResult: () => entryWithOutcomeGetter as never,
        },
        executor: liveExecSpy,
      }),
    );
    expect(storeOutcomeGetterCalls).toBe(0);
    expect(liveExecSpy).toHaveBeenCalledTimes(1);
    expect(liveFallbackRes).toMatchObject({
      ok: true,
      name: "docs-check",
      outcome: "Pass",
      passed: true,
      cached: false,
      source: "live",
    });
  });
});
