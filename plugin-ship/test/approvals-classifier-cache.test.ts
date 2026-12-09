import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CLASSIFIER_COMPARISON_KEY_DOMAIN,
  ClassifierExecutionBudget,
  ClassifierRunCache,
  computeClassifierComparisonKey,
  containsUnsafeReasonSecret,
  DEFAULT_MAX_CLASSIFIERS_PER_EVAL,
  getClassifierBudgetSnapshot,
  getClassifierRunCacheEntry,
  getClassifierRunCacheScope,
  isClassifierEvidenceCompleteForCaching,
  isClassifierExecutionBudget,
  isClassifierRunCache,
  isSafeClassifierReason,
  listClassifierRunCacheEntries,
  MAX_CLASSIFIERS_PER_EVAL,
  serializeClassifierRunCacheJson,
  setClassifierRunCacheEntry,
  tryConsumeClassifierBudget,
  validateCachedEntryForClassifier,
  type ClassifierComparisonKeyInput,
  type PinnedCachedClassifierEntry,
} from "../src/approvals/classifier-cache.js";
import {
  DEFAULT_MAX_CLASSIFIER_DIFF_BYTES,
  parseClassifierReply,
  type ClassifierPromptFileInput,
  type ClassifierPromptPrInfo,
} from "../src/approvals/classifier-protocol.js";
import { MIGRATIONS } from "../src/db.js";
import { ApprovalRunStore } from "../src/store/approval-runs.js";

const HEAD_SHA = "a".repeat(40);
const BASE_SHA = "b".repeat(40);
const ALT_BASE_SHA = "c".repeat(40);
const CLS_SHA_A = "1".repeat(40);
const CLS_SHA_B = "2".repeat(64);
const COMP_KEY_A = "e".repeat(64);
const COMP_KEY_B = "f".repeat(64);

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

function makePr(overrides: Partial<ClassifierPromptPrInfo> = {}): ClassifierPromptPrInfo {
  return {
    number: 42,
    title: "Docs cleanup",
    headBranch: "feat/docs",
    headSha: HEAD_SHA,
    baseBranch: "main",
    changedFiles: [
      { path: "README.md", additions: 4, deletions: 1 },
      { path: "docs/guide.md", previousPath: "docs/old.md", additions: 10, deletions: 2 },
    ],
    ...overrides,
  };
}

function makeComparisonInput(
  overrides: Partial<ClassifierComparisonKeyInput> = {},
): ClassifierComparisonKeyInput {
  return {
    repo: "Acme/Repo",
    pr: makePr(),
    baseSha: BASE_SHA,
    ...overrides,
  };
}

function makeValidEntry(
  overrides: Partial<PinnedCachedClassifierEntry> = {},
): PinnedCachedClassifierEntry {
  return {
    name: "docs-only",
    classifierSha: CLS_SHA_A,
    comparisonKey: COMP_KEY_A,
    outcome: "yes",
    passed: true,
    reason: "Only documentation files changed.",
    evaluatedAt: 1_700_000_000,
    ...overrides,
  };
}

describe("classifier-cache: comparison key", () => {
  it("computes deterministic 64-hex keys normalized on OID case, default maxDiffBytes, and empty previousPath", () => {
    expect(CLASSIFIER_COMPARISON_KEY_DOMAIN).toBe("ship-approvals-classifier-comparison:v3");

    const k1 = computeClassifierComparisonKey(makeComparisonInput());
    expect(k1).toMatch(/^[0-9a-f]{64}$/u);

    const k2 = computeClassifierComparisonKey(
      makeComparisonInput({
        repo: "Acme/Repo",
        baseSha: BASE_SHA.toUpperCase(),
        maxDiffBytes: DEFAULT_MAX_CLASSIFIER_DIFF_BYTES,
        pr: makePr({
          headSha: HEAD_SHA.toUpperCase(),
          changedFiles: [
            { path: "README.md", previousPath: null, additions: 4, deletions: 1 },
            { path: "docs/guide.md", previousPath: "docs/old.md", additions: 10, deletions: 2 },
          ],
        }),
      }),
    );
    expect(k2).toBe(k1);
  });

  it("changes the comparison key across every prompt-visible comparison field", () => {
    const baseline = computeClassifierComparisonKey(makeComparisonInput());

    const variants: ClassifierComparisonKeyInput[] = [
      makeComparisonInput({ repo: "acme/repo" }),
      makeComparisonInput({ repo: "acme/other" }),
      makeComparisonInput({ baseSha: ALT_BASE_SHA }),
      makeComparisonInput({ maxDiffBytes: DEFAULT_MAX_CLASSIFIER_DIFF_BYTES - 1 }),
      makeComparisonInput({ pr: makePr({ number: 43 }) }),
      makeComparisonInput({ pr: makePr({ headSha: ALT_BASE_SHA }) }),
      makeComparisonInput({ pr: makePr({ baseBranch: "release/v2" }) }),
      makeComparisonInput({ pr: makePr({ headBranch: "feat/docs-2" }) }),
      makeComparisonInput({ pr: makePr({ title: "Docs cleanup!" }) }),
      makeComparisonInput({
        pr: makePr({
          changedFiles: [
            { path: "docs/guide.md", previousPath: "docs/old.md", additions: 10, deletions: 2 },
            { path: "README.md", additions: 4, deletions: 1 },
          ],
        }),
      }),
      makeComparisonInput({
        pr: makePr({
          changedFiles: [
            { path: "README.md", additions: 5, deletions: 1 },
            { path: "docs/guide.md", previousPath: "docs/old.md", additions: 10, deletions: 2 },
          ],
        }),
      }),
      makeComparisonInput({
        pr: makePr({
          changedFiles: [
            { path: "README.md", additions: 4, deletions: 2 },
            { path: "docs/guide.md", previousPath: "docs/old.md", additions: 10, deletions: 2 },
          ],
        }),
      }),
      makeComparisonInput({
        pr: makePr({
          changedFiles: [
            { path: "README.md", previousPath: "OLD_README.md", additions: 4, deletions: 1 },
            { path: "docs/guide.md", previousPath: "docs/old.md", additions: 10, deletions: 2 },
          ],
        }),
      }),
    ];

    const seen = new Set<string>([baseline]);
    for (const variant of variants) {
      const key = computeClassifierComparisonKey(variant);
      expect(seen.has(key)).toBe(false);
      seen.add(key);
    }
  });

  it("uses lossless UTF-16 framing so unpaired surrogates never collide with U+FFFD or each other", () => {
    const keys = [
      computeClassifierComparisonKey(makeComparisonInput({ pr: makePr({ title: "\uD800" }) })),
      computeClassifierComparisonKey(makeComparisonInput({ pr: makePr({ title: "\uD801" }) })),
      computeClassifierComparisonKey(makeComparisonInput({ pr: makePr({ title: "\uDC00" }) })),
      computeClassifierComparisonKey(makeComparisonInput({ pr: makePr({ title: "\uFFFD" }) })),
      computeClassifierComparisonKey(makeComparisonInput({ pr: makePr({ baseBranch: "b/\uD800" }) })),
      computeClassifierComparisonKey(makeComparisonInput({ pr: makePr({ baseBranch: "b/\uFFFD" }) })),
      computeClassifierComparisonKey(
        makeComparisonInput({
          pr: makePr({
            changedFiles: [{ path: "dir/\uD800.md", additions: 1, deletions: 0 }],
          }),
        }),
      ),
      computeClassifierComparisonKey(
        makeComparisonInput({
          pr: makePr({
            changedFiles: [{ path: "dir/\uFFFD.md", additions: 1, deletions: 0 }],
          }),
        }),
      ),
    ];

    expect(new Set(keys).size).toBe(keys.length);
  });

  it("accepts superset ApprovalPrInfo objects while rejecting Proxy, getter, and invalid inputs", () => {
    const prWithExtras = {
      ...makePr(),
      extraMetadata: "ignored-safely",
      changedFiles: [
        { path: "README.md", additions: 1, deletions: 0, status: "modified", isBinary: false },
      ],
    };
    const key = computeClassifierComparisonKey({
      repo: "acme/repo",
      pr: prWithExtras as unknown as ClassifierPromptPrInfo,
      baseSha: BASE_SHA,
    });
    expect(key).toMatch(/^[0-9a-f]{64}$/u);

    const proxiedPr = new Proxy(makePr(), {});
    expect(() =>
      computeClassifierComparisonKey(makeComparisonInput({ pr: proxiedPr })),
    ).toThrow();

    const getterPr = makePr();
    Object.defineProperty(getterPr, "title", {
      enumerable: true,
      get() {
        return "sneaky";
      },
    });
    expect(() =>
      computeClassifierComparisonKey(makeComparisonInput({ pr: getterPr })),
    ).toThrow();

    expect(() =>
      computeClassifierComparisonKey({
        ...makeComparisonInput(),
        unexpectedField: true,
      } as unknown as ClassifierComparisonKeyInput),
    ).toThrow();
  });
});

describe("classifier-cache: ClassifierExecutionBudget", () => {
  it("tracks consumption cleanly within bounds and is WeakMap-private + frozen", () => {
    expect(DEFAULT_MAX_CLASSIFIERS_PER_EVAL).toBe(5);
    expect(MAX_CLASSIFIERS_PER_EVAL).toBe(50);

    const defBudget = new ClassifierExecutionBudget();
    expect(isClassifierExecutionBudget(defBudget)).toBe(true);
    expect(Object.isFrozen(defBudget)).toBe(true);
    expect(defBudget.maxExecutions).toBe(5);
    expect(defBudget.used).toBe(0);
    expect(defBudget.remaining).toBe(5);

    const twoSlot = new ClassifierExecutionBudget(2);
    expect(tryConsumeClassifierBudget(twoSlot)).toBe(true);
    expect(getClassifierBudgetSnapshot(twoSlot)).toEqual({
      maxExecutions: 2,
      used: 1,
      remaining: 1,
    });
    expect(twoSlot.tryConsume()).toBe(true);
    expect(twoSlot.tryConsume()).toBe(false);
    expect(getClassifierBudgetSnapshot(twoSlot)).toEqual({
      maxExecutions: 2,
      used: 2,
      remaining: 0,
    });

    const zeroBudget = new ClassifierExecutionBudget(0);
    expect(zeroBudget.remaining).toBe(0);
    expect(zeroBudget.tryConsume()).toBe(false);

    const maxBudget = new ClassifierExecutionBudget(MAX_CLASSIFIERS_PER_EVAL);
    expect(maxBudget.maxExecutions).toBe(MAX_CLASSIFIERS_PER_EVAL);

    expect(() => new ClassifierExecutionBudget(-1)).toThrow();
    expect(() => new ClassifierExecutionBudget(MAX_CLASSIFIERS_PER_EVAL + 1)).toThrow();
    expect(() => new ClassifierExecutionBudget(1.5)).toThrow();
  });

  it("blocks subclassing, forged instances, Proxies, and prototype monkeypatching", () => {
    const budget = new ClassifierExecutionBudget(1);

    expect(() => {
      class SubBudget extends ClassifierExecutionBudget {}
      return new SubBudget(1);
    }).toThrow(/subclassed/i);

    const forged = Object.create(ClassifierExecutionBudget.prototype) as ClassifierExecutionBudget;
    expect(isClassifierExecutionBudget(forged)).toBe(false);
    expect(() => getClassifierBudgetSnapshot(forged)).toThrow();
    expect(() => tryConsumeClassifierBudget(forged)).toThrow();

    const proxied = new Proxy(budget, {});
    expect(isClassifierExecutionBudget(proxied)).toBe(false);
    expect(() => getClassifierBudgetSnapshot(proxied)).toThrow();
    expect(() => tryConsumeClassifierBudget(proxied)).toThrow();

    // Even if a caller monkeypatches prototype methods/getters, functional helpers read WeakMap directly.
    vi.spyOn(ClassifierExecutionBudget.prototype, "tryConsume").mockImplementation(() => true);
    expect(tryConsumeClassifierBudget(budget)).toBe(true);
    expect(tryConsumeClassifierBudget(budget)).toBe(false);
    expect(getClassifierBudgetSnapshot(budget)).toEqual({
      maxExecutions: 1,
      used: 1,
      remaining: 0,
    });
  });
});

describe("classifier-cache: ClassifierRunCache & ApprovalRunStore round-trip", () => {
  it("normalizes scope, preserves passed flags, isolates WeakMap state, and round-trips through SQLite", () => {
    const compKey = computeClassifierComparisonKey(makeComparisonInput());
    const cache = new ClassifierRunCache({
      repo: "Acme/Repo",
      prNumber: 42,
      headSha: HEAD_SHA.toUpperCase(),
      baseSha: BASE_SHA.toUpperCase(),
    });

    expect(isClassifierRunCache(cache)).toBe(true);
    expect(Object.isFrozen(cache)).toBe(true);
    expect(getClassifierRunCacheScope(cache)).toEqual({
      repo: "acme/repo",
      prNumber: 42,
      headSha: HEAD_SHA,
      baseSha: BASE_SHA,
    });
    expect(cache.size).toBe(0);

    // Both passed: true and passed: false are stored verbatim for audit serialization.
    setClassifierRunCacheEntry(cache, makeValidEntry({ comparisonKey: compKey, passed: false }));
    setClassifierRunCacheEntry(
      cache,
      makeValidEntry({
        name: "security-scan",
        classifierSha: CLS_SHA_B,
        comparisonKey: COMP_KEY_B,
        outcome: "clean",
        passed: true,
        reason: "No security issues found.",
        evaluatedAt: 200,
      }),
    );

    expect(cache.size).toBe(2);
    expect(getClassifierRunCacheEntry(cache, CLS_SHA_A, compKey)).toMatchObject({
      classifierSha: CLS_SHA_A,
      comparisonKey: compKey,
      passed: false,
    });
    expect(getClassifierRunCacheEntry(cache, CLS_SHA_A, COMP_KEY_B)).toBeNull();
    expect(listClassifierRunCacheEntries(cache, compKey)).toHaveLength(1);

    // Updating the same (sha, compKey) refreshes order and replaces cleanly without growing size.
    setClassifierRunCacheEntry(
      cache,
      makeValidEntry({
        comparisonKey: compKey,
        outcome: "no",
        passed: false,
        reason: "Tests changed outside docs.",
        evaluatedAt: 300,
      }),
    );
    expect(cache.size).toBe(2);

    // Filtered JSON serializes cleanly and persists into ApprovalRunStore.
    const cacheJson = serializeClassifierRunCacheJson(cache, compKey);
    const store = createStore();
    store.insertApprovalRun({
      id: "apr_cache_1",
      repo: "acme/repo",
      prNumber: 42,
      headSha: HEAD_SHA,
      policySha: "d".repeat(64),
      mode: "enforce",
      verdictJson: JSON.stringify({
        verdict: "request_changes",
        requiredSeats: 1,
        matchedRuleIds: ["r1"],
        classifierErrors: [],
      }),
      classifierCacheJson: cacheJson,
      statusPosted: true,
      reviewPosted: true,
      createdAt: 300,
    });

    const loaded = store.getCachedClassifierResult("acme/repo", 42, HEAD_SHA, CLS_SHA_A, compKey);
    expect(loaded).toEqual({
      name: "docs-only",
      classifierSha: CLS_SHA_A,
      comparisonKey: compKey,
      outcome: "no",
      passed: false,
      reason: "Tests changed outside docs.",
      evaluatedAt: 300,
    });

    // Requiring a comparisonKey prevents mixing or silently dropping distinct comparisons on serialization (S7).
    expect(() => cache.toCacheJson(undefined as unknown as string)).toThrow(/comparisonKey/i);
    expect(() =>
      serializeClassifierRunCacheJson(cache, undefined as unknown as string),
    ).toThrow(/comparisonKey/i);

    setClassifierRunCacheEntry(
      cache,
      makeValidEntry({
        comparisonKey: COMP_KEY_B,
        outcome: "yes",
        passed: true,
        reason: "Matches alternate comparison.",
        evaluatedAt: 400,
      }),
    );
    const sliceA = JSON.parse(cache.toCacheJson(compKey)) as Record<string, PinnedCachedClassifierEntry>;
    const sliceB = JSON.parse(cache.toCacheJson(COMP_KEY_B)) as Record<string, PinnedCachedClassifierEntry>;
    expect(Object.keys(sliceA)).toEqual([CLS_SHA_A]);
    expect(sliceA[CLS_SHA_A]?.comparisonKey).toBe(compKey);
    expect(Object.keys(sliceB).sort()).toEqual([CLS_SHA_A, CLS_SHA_B].sort());
    expect(sliceB[CLS_SHA_A]?.comparisonKey).toBe(COMP_KEY_B);
  });

  it("blocks subclassing, Proxies, forged objects, and invalid cache entries", () => {
    const cache = new ClassifierRunCache({
      repo: "acme/repo",
      prNumber: 1,
      headSha: HEAD_SHA,
      baseSha: BASE_SHA,
    });

    expect(() => {
      class SubCache extends ClassifierRunCache {}
      return new SubCache({ repo: "acme/repo", prNumber: 1, headSha: HEAD_SHA, baseSha: BASE_SHA });
    }).toThrow(/subclassed/i);

    const forged = Object.create(ClassifierRunCache.prototype) as ClassifierRunCache;
    expect(isClassifierRunCache(forged)).toBe(false);
    expect(() => getClassifierRunCacheScope(forged)).toThrow();
    expect(() => getClassifierRunCacheEntry(forged, CLS_SHA_A, COMP_KEY_A)).toThrow();

    const proxied = new Proxy(cache, {});
    expect(isClassifierRunCache(proxied)).toBe(false);
    expect(() => setClassifierRunCacheEntry(proxied, makeValidEntry())).toThrow();

    expect(() =>
      setClassifierRunCacheEntry(cache, makeValidEntry({ reason: "leaked ghp_" + "a".repeat(36) })),
    ).toThrow(/reason/i);
    expect(() =>
      setClassifierRunCacheEntry(cache, makeValidEntry({ passed: "true" as unknown as boolean })),
    ).toThrow(/passed/i);
  });
});

describe("classifier-cache: validateCachedEntryForClassifier & reason checks", () => {
  it("validates matching 7-key entries and returns canonical outcome casing without passed", () => {
    const validated = validateCachedEntryForClassifier(
      makeValidEntry({ outcome: "YES", passed: false }),
      {
        classifierName: "docs-only",
        classifierSha: CLS_SHA_A.toUpperCase(),
        comparisonKey: COMP_KEY_A.toUpperCase(),
        outcomes: ["Yes", "No"],
      },
    );

    expect(validated).toEqual({
      outcome: "Yes",
      reason: "Only documentation files changed.",
      evaluatedAt: 1_700_000_000,
    });
    expect(Object.isFrozen(validated)).toBe(true);
    expect("passed" in (validated as object)).toBe(false);
  });

  it("rejects legacy, mismatched, tampered, secret-leaking, and unsafe reasons fail-closed", () => {
    const opts = {
      classifierName: "docs-only",
      classifierSha: CLS_SHA_A,
      comparisonKey: COMP_KEY_A,
      outcomes: ["yes", "no"],
    };

    const legacy = makeValidEntry();
    delete (legacy as Partial<PinnedCachedClassifierEntry>).comparisonKey;
    expect(validateCachedEntryForClassifier(legacy, opts)).toBeNull();

    expect(
      validateCachedEntryForClassifier(makeValidEntry({ name: "other" }), opts),
    ).toBeNull();
    expect(
      validateCachedEntryForClassifier(makeValidEntry({ classifierSha: CLS_SHA_B }), opts),
    ).toBeNull();
    expect(
      validateCachedEntryForClassifier(makeValidEntry({ comparisonKey: COMP_KEY_B }), opts),
    ).toBeNull();
    expect(
      validateCachedEntryForClassifier(makeValidEntry({ outcome: "maybe" }), opts),
    ).toBeNull();
    // Reject Unicode case-folding lookalikes that the ASCII live reply parser rejects (S5)
    expect(
      validateCachedEntryForClassifier(makeValidEntry({ outcome: "o\u212A" }), {
        ...opts,
        outcomes: ["ok", "fail"],
      }),
    ).toBeNull();
    expect(
      validateCachedEntryForClassifier(makeValidEntry({ outcome: "pa\u017F\u017F" }), {
        ...opts,
        outcomes: ["pass", "fail"],
      }),
    ).toBeNull();
    expect(
      validateCachedEntryForClassifier(
        new Proxy(makeValidEntry(), {}),
        opts,
      ),
    ).toBeNull();

    const unsafeReasons = [
      "",
      "  leading",
      "trailing ",
      "line1\nline2",
      "line1\tcol2",
      "nb\u00A0space",
      "zero\u200Bwidth",
      "lone\uD800surrogate",
      "x".repeat(241),
      "token ghp_" + "A".repeat(36),
      "obfuscated ghp_\u200B" + "A".repeat(36),
      "contains -----BEGIN RSA PRIVATE KEY----- marker",
    ];
    for (const badReason of unsafeReasons) {
      expect(isSafeClassifierReason(badReason)).toBe(false);
      expect(
        validateCachedEntryForClassifier(makeValidEntry({ reason: badReason }), opts),
      ).toBeNull();
    }

    expect(containsUnsafeReasonSecret("normal reason")).toBe(false);
    expect(containsUnsafeReasonSecret("secret ghp_" + "B".repeat(36))).toBe(true);

    // Cross-module S6 check: live replies truncated at an ASCII space trim cleanly and cache without error
    const parsedReply = parseClassifierReply(
      `VERDICT: yes\nREASON: ${"a".repeat(239)} overflow`,
      ["yes", "no"],
    );
    expect(parsedReply.ok).toBe(true);
    if (parsedReply.ok) {
      expect(isSafeClassifierReason(parsedReply.reason)).toBe(true);
      const cache = new ClassifierRunCache({
        repo: "acme/repo",
        prNumber: 7,
        headSha: HEAD_SHA,
        baseSha: BASE_SHA,
      });
      setClassifierRunCacheEntry(cache, makeValidEntry({ reason: parsedReply.reason }));
      expect(getClassifierRunCacheEntry(cache, CLS_SHA_A, COMP_KEY_A)?.reason).toBe("a".repeat(239));
    }
  });
});

describe("classifier-cache: isClassifierEvidenceCompleteForCaching", () => {
  it("returns true only when every changedFile is completely and unambiguously covered", () => {
    expect(
      isClassifierEvidenceCompleteForCaching({
        changedFiles: [],
        files: [],
      }),
    ).toBe(true);

    const completeFiles: ClassifierPromptFileInput[] = [
      {
        path: "src/a.ts",
        changeType: "modified",
        oldContent: "const a = 1;\n",
        newContent: "const a = 2;\n",
      },
      {
        path: "src/b.ts",
        changeType: "added",
        oldContent: null,
        newContent: "export const b = 1;\n",
      },
      {
        path: "src/c.ts",
        changeType: "deleted",
        oldContent: "export const c = 1;\n",
        newContent: null,
      },
      {
        path: "src/d.ts",
        changeType: "renamed",
        previousPath: null, // uniquely inferred from summary
        oldContent: "export const d = 1;\n",
        newContent: "export const d = 2;\n",
      },
      {
        path: "assets/logo.png",
        changeType: "modified",
        oldContent: null,
        newContent: null,
        isBinary: true,
      },
      {
        path: ".env.local",
        changeType: "modified",
        oldContent: null,
        newContent: null,
      },
    ];

    expect(
      isClassifierEvidenceCompleteForCaching({
        changedFiles: [
          { path: "src/a.ts", additions: 1, deletions: 1 },
          { path: "src/b.ts", additions: 1, deletions: 0 },
          { path: "src/c.ts", additions: 0, deletions: 1 },
          { path: "src/d.ts", previousPath: "src/old_d.ts", additions: 1, deletions: 1 },
          { path: "assets/logo.png", additions: 0, deletions: 0 },
          { path: ".env.local", additions: 2, deletions: 1 },
        ],
        files: completeFiles,
      }),
    ).toBe(true);
  });

  it("returns false for missing files, omitted text sides, duplicates, extra files, case collisions, and rename conflicts", () => {
    // Missing changed file
    expect(
      isClassifierEvidenceCompleteForCaching({
        changedFiles: [
          { path: "a.ts", additions: 1, deletions: 0 },
          { path: "b.ts", additions: 1, deletions: 0 },
        ],
        files: [{ path: "a.ts", changeType: "added", oldContent: null, newContent: "x" }],
      }),
    ).toBe(false);

    // Omitted pre-change or post-change non-binary content
    expect(
      isClassifierEvidenceCompleteForCaching({
        changedFiles: [{ path: "a.ts", additions: 1, deletions: 1 }],
        files: [{ path: "a.ts", changeType: "modified", oldContent: null, newContent: "x" }],
      }),
    ).toBe(false);
    expect(
      isClassifierEvidenceCompleteForCaching({
        changedFiles: [{ path: "a.ts", additions: 1, deletions: 1 }],
        files: [{ path: "a.ts", changeType: "modified", oldContent: "x", newContent: null }],
      }),
    ).toBe(false);
    expect(
      isClassifierEvidenceCompleteForCaching({
        changedFiles: [{ path: "a.ts", additions: 1, deletions: 0 }],
        files: [{ path: "a.ts", changeType: "added", oldContent: null, newContent: null }],
      }),
    ).toBe(false);
    expect(
      isClassifierEvidenceCompleteForCaching({
        changedFiles: [{ path: "a.ts", additions: 0, deletions: 1 }],
        files: [{ path: "a.ts", changeType: "deleted", oldContent: null, newContent: null }],
      }),
    ).toBe(false);

    // Reversed fetched file order breaks comparison-key order parity under diff truncation (S1)
    expect(
      isClassifierEvidenceCompleteForCaching({
        changedFiles: [
          { path: "a.ts", additions: 1, deletions: 0 },
          { path: "b.ts", additions: 1, deletions: 0 },
        ],
        files: [
          { path: "b.ts", changeType: "added", oldContent: null, newContent: "b" },
          { path: "a.ts", changeType: "added", oldContent: null, newContent: "a" },
        ],
      }),
    ).toBe(false);

    // Case-colliding sibling in changedFiles where only one was fetched
    expect(
      isClassifierEvidenceCompleteForCaching({
        changedFiles: [
          { path: "README.md", additions: 1, deletions: 0 },
          { path: "readme.md", additions: 1, deletions: 0 },
        ],
        files: [{ path: "README.md", changeType: "modified", oldContent: "a", newContent: "b" }],
      }),
    ).toBe(false);

    // Case-only path substitute must not satisfy distinct Git path (S2)
    expect(
      isClassifierEvidenceCompleteForCaching({
        changedFiles: [{ path: "README.md", additions: 1, deletions: 0 }],
        files: [{ path: "readme.md", changeType: "modified", oldContent: "a", newContent: "b" }],
      }),
    ).toBe(false);

    // Secret-file exemption must not mask conflicting rename metadata (S3)
    expect(
      isClassifierEvidenceCompleteForCaching({
        changedFiles: [{ path: "new.md", previousPath: "old.md", additions: 1, deletions: 1 }],
        files: [
          {
            path: "new.md",
            changeType: "renamed",
            previousPath: ".env",
            oldContent: null,
            newContent: null,
          },
        ],
      }),
    ).toBe(false);
    expect(
      isClassifierEvidenceCompleteForCaching({
        changedFiles: [{ path: "new.md", previousPath: ".env", additions: 1, deletions: 1 }],
        files: [
          {
            path: "new.md",
            changeType: "renamed",
            previousPath: null,
            oldContent: null,
            newContent: null,
          },
        ],
      }),
    ).toBe(true);

    // Contradictory added/deleted line counts against summary fail completeness, even for secret/binary files (S4)
    expect(
      isClassifierEvidenceCompleteForCaching({
        changedFiles: [{ path: "a.ts", additions: 1, deletions: 2 }],
        files: [{ path: "a.ts", changeType: "added", oldContent: null, newContent: "x" }],
      }),
    ).toBe(false);
    expect(
      isClassifierEvidenceCompleteForCaching({
        changedFiles: [{ path: ".env", additions: 1, deletions: 2 }],
        files: [{ path: ".env", changeType: "added", oldContent: null, newContent: null }],
      }),
    ).toBe(false);
    expect(
      isClassifierEvidenceCompleteForCaching({
        changedFiles: [{ path: "a.ts", additions: 1, deletions: 2 }],
        files: [{ path: "a.ts", changeType: "deleted", oldContent: "x", newContent: null }],
      }),
    ).toBe(false);
    expect(
      isClassifierEvidenceCompleteForCaching({
        changedFiles: [{ path: "empty.png", additions: 0, deletions: 0 }],
        files: [{ path: "empty.png", changeType: "added", oldContent: null, newContent: null, isBinary: true }],
      }),
    ).toBe(true);

    // Extra unpinned file or duplicate supplied entries targeting the same changedFile
    expect(
      isClassifierEvidenceCompleteForCaching({
        changedFiles: [{ path: "README.md", additions: 1, deletions: 0 }],
        files: [
          { path: "README.md", changeType: "modified", oldContent: "a", newContent: "b" },
          { path: "readme.md", changeType: "modified", oldContent: "a", newContent: "b" },
        ],
      }),
    ).toBe(false);
    expect(
      isClassifierEvidenceCompleteForCaching({
        changedFiles: [{ path: "README.md", additions: 1, deletions: 0 }],
        files: [
          { path: "README.md", changeType: "modified", oldContent: "a", newContent: "b" },
          { path: "unlisted.ts", changeType: "added", oldContent: null, newContent: "c" },
        ],
      }),
    ).toBe(false);

    // Rename metadata conflict
    expect(
      isClassifierEvidenceCompleteForCaching({
        changedFiles: [{ path: "new.ts", previousPath: "oldA.ts", additions: 1, deletions: 1 }],
        files: [
          {
            path: "new.ts",
            changeType: "renamed",
            previousPath: "oldB.ts",
            oldContent: "a",
            newContent: "b",
          },
        ],
      }),
    ).toBe(false);

    // Structural errors throw (matches buildClassifierPrompt contract)
    expect(() =>
      isClassifierEvidenceCompleteForCaching({
        changedFiles: [{ path: "a.ts", additions: 1, deletions: 0 }],
        files: [{ path: "a.ts", changeType: "added", oldContent: "illegal", newContent: "x" }],
      }),
    ).toThrow();
  });

  it("fails closed when runtime Object.prototype or Array.prototype has polluted numeric index", () => {
    let caughtKeyError: unknown = null;
    let caughtCacheError: unknown = null;

    Object.defineProperty(Object.prototype, "0", {
      configurable: true,
      enumerable: false,
      value: "polluted",
    });
    try {
      try {
        computeClassifierComparisonKey(makeComparisonInput());
      } catch (err) {
        caughtKeyError = err;
      }
      try {
        new ClassifierExecutionBudget(1);
      } catch (err) {
        caughtCacheError = err;
      }
    } finally {
      Reflect.deleteProperty(Object.prototype, "0");
    }

    expect(caughtKeyError).toBeInstanceOf(Error);
    expect(caughtCacheError).toBeInstanceOf(Error);
  });
});
