import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ClassifierExecutionBudget,
  ClassifierRunCache,
  getClassifierBudgetSnapshot,
  isClassifierEvidenceCompleteForCaching,
} from "../src/approvals/classifier-cache.js";
import type { ClassifierPromptFileInput } from "../src/approvals/classifier-protocol.js";
import { buildClassifierPromptDetails } from "../src/approvals/classifier-protocol.js";
import type { ClassifierExecutor } from "../src/approvals/classifiers.js";
import {
  evaluateApprovalsPolicy,
  evaluateDevAutoMergeGuard,
  type EvaluateApprovalsPolicyInput,
  type DevAutoMergeGuardInput,
} from "../src/approvals/evaluator.js";
import { buildApprovalFacts, type ApprovalPrInfo } from "../src/approvals/facts.js";
import {
  computePolicyBundleSha,
  loadAndValidateClassifiers,
  parseApprovalsPolicy,
} from "../src/approvals/parser.js";
import {
  computeApprovalSignals,
  formatApprovalReviewBody,
  reportApprovalDecision,
} from "../src/approvals/reporter.js";
import { MIGRATIONS } from "../src/db.js";
import type { GateCheckRun, ParsedGateReceipt } from "../src/gates/container-gates.js";
import { GitHubBotClient } from "../src/github/bot.js";
import { ApprovalRunStore } from "../src/store/approval-runs.js";

const HEAD_SHA = "a".repeat(40);
const BASE_SHA = "b".repeat(40);
const CLS_SHA_1 = "1".repeat(40);
const CLS_SHA_2 = "2".repeat(40);
const FAKE_TOKEN = "ghp_" + "X".repeat(36);
const FAKE_LOWER_TOKEN = "ghp_" + "a".repeat(36);

const DOCS_CLASSIFIER_YML = `version: 1
name: docs-safety
description: Confirm documentation diff introduces no hidden instructions or code.
prompt: Reply Pass for harmless docs, Needs_Human if unclear, or Fail otherwise.
outcomes:
  - Pass
  - Fail
  - Needs_Human
fail_closed: true
`;

const SECOND_CLASSIFIER_YML = `version: 1
name: style-safety
description: Confirm formatting edits stay trivial.
prompt: Reply Pass for trivial formatting, Fail otherwise.
outcomes:
  - Pass
  - Fail
fail_closed: true
`;

const DEFAULT_POLICY_YML = `version: 1
mode: enforce
status_context: "Cloudroom Ship / Approvals"
default_action: comment
rules:
  - id: docs-safe
    description: Auto-approve safe documentation edits reviewed by classifier
    when:
      all_paths_match:
        - "docs/**"
        - "**/*.md"
      ci_green: true
      no_never_edit_paths: true
      is_draft: false
    classifier:
      name: docs-safety
      expect: pass
    action: approve
    seats: 0
  - id: core-review
    when:
      any_path_matches:
        - "src/**"
    action: request_changes
    seats: 2
`;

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

function makePr(overrides: Partial<ApprovalPrInfo> = {}): ApprovalPrInfo {
  return {
    number: 42,
    title: "docs: update usage guide",
    headBranch: "feat/docs-guide",
    headSha: HEAD_SHA,
    baseBranch: "dev",
    authorLogin: "danielcor",
    authorAssociation: "OWNER",
    labels: [],
    collisionLabels: [],
    isDraft: false,
    changedFiles: [{ path: "docs/guide.md", additions: 1, deletions: 1 }],
    ...overrides,
  };
}

function makeFiles(): ClassifierPromptFileInput[] {
  return [
    {
      path: "docs/guide.md",
      changeType: "modified",
      oldContent: "# Old Guide\n",
      newContent: "# Updated Guide\n",
    },
  ];
}

function greenChecks(): GateCheckRun[] {
  return [{ status: "completed", conclusion: "success" }];
}

function makeGateReceipt(overrides: Partial<ParsedGateReceipt> = {}): ParsedGateReceipt {
  return {
    repo: "acme/repo",
    base: "dev",
    commit: HEAD_SHA,
    gate: "sandbox-unit",
    result: "PASS",
    passedCount: 18,
    failedCount: 0,
    skippedCount: 0,
    wall: "1.2s",
    host: "linux-box",
    bootstrap: "ok",
    notRun: "none",
    sourceAuthor: "cloudroom-agent",
    sourceKind: "comment",
    ...overrides,
  };
}

function makeDefaultSetup(policyYml = DEFAULT_POLICY_YML) {
  const policy = parseApprovalsPolicy(policyYml);
  const classifiers = loadAndValidateClassifiers(policy, [
    {
      name: "docs-safety",
      path: ".claude/classifiers/docs-safety/def.yml",
      raw: DOCS_CLASSIFIER_YML,
      sha: CLS_SHA_1,
    },
  ]);
  const policySha = computePolicyBundleSha(policyYml, [
    { path: ".claude/classifiers/docs-safety/def.yml", sha: CLS_SHA_1 },
  ]);
  return { policy, policyRaw: policyYml, classifiers, policySha };
}

function makeEvalInput(
  overrides: Partial<EvaluateApprovalsPolicyInput> = {},
): EvaluateApprovalsPolicyInput {
  const { policyRaw, classifiers } = makeDefaultSetup();
  return {
    repo: "acme/repo",
    policyRaw,
    classifiers,
    pr: makePr(),
    baseSha: BASE_SHA,
    checkRuns: greenChecks(),
    files: makeFiles(),
    executor: async () => ({ ok: true, replyText: "VERDICT: Pass\nREASON: Clean markdown edit." }),
    nowMs: () => 1_700_000_000,
    ...overrides,
  };
}

describe("approvals/evaluator: policy evaluation & caching", () => {
  it("short-circuits classifiers on failed free facts, combines strictest verdict, and falls back to default_action", async () => {
    const loadSpy = vi.fn(async () => makeFiles());
    const execSpy = vi.fn<ClassifierExecutor>(async () => ({
      ok: true,
      replyText: "VERDICT: Pass\nREASON: Ok.",
    }));

    // Mixed src + docs edits fail `docs-safe` free predicate and match deterministic `core-review`.
    const decision = await evaluateApprovalsPolicy(
      makeEvalInput({
        files: undefined,
        loadFiles: loadSpy,
        executor: execSpy,
        pr: makePr({
          changedFiles: [
            { path: "docs/guide.md", additions: 5, deletions: 0 },
            { path: "src/app.ts", additions: 3, deletions: 1 },
          ],
        }),
      }),
    );

    expect(loadSpy).not.toHaveBeenCalled();
    expect(execSpy).not.toHaveBeenCalled();
    expect(decision.classifierCallCount).toBe(0);
    expect(decision.classifierCacheHits).toBe(0);
    expect(decision.verdict).toBe("request_changes");
    expect(decision.requiredSeats).toBe(2);
    expect(decision.usedFallbackDefault).toBe(false);
    expect(decision.matchedRuleIds).toEqual(["core-review"]);
    expect(decision.ruleResults[0]).toMatchObject({
      ruleId: "docs-safe",
      deterministicMatched: false,
      classifierResult: null,
      classifierErrorCode: null,
      matched: false,
    });

    // Cancelled CI check skips docs-safe classifier cleanly (`ciGreen: false`), then falls back to `default_action`.
    const cancelledFallback = await evaluateApprovalsPolicy(
      makeEvalInput({
        checkRuns: [{ status: "completed", conclusion: "cancelled" }],
        files: undefined,
        loadFiles: loadSpy,
        executor: execSpy,
      }),
    );
    expect(cancelledFallback.facts.ciGreen).toBe(false);
    expect(cancelledFallback.verdict).toBe("comment");
    expect(cancelledFallback.requiredSeats).toBe(1);
    expect(cancelledFallback.usedFallbackDefault).toBe(true);
    expect(cancelledFallback.matchedRuleIds).toEqual([]);
    expect(loadSpy).not.toHaveBeenCalled();
    expect(execSpy).not.toHaveBeenCalled();

    // Default `approve` policy grants 0 seats when zero rules match.
    const approveDefaultPolicy = parseApprovalsPolicy(`version: 1
mode: observe
default_action: approve
rules:
  - id: draft-only
    when:
      is_draft: true
    action: comment
`);
    const approveFallback = await evaluateApprovalsPolicy(
      makeEvalInput({
        policyRaw: `version: 1\nmode: observe\ndefault_action: approve\nrules:\n  - id: draft-only\n    when:\n      is_draft: true\n    action: comment\n`,
        classifiers: new Map(),
      }),
    );
    expect(approveFallback.usedFallbackDefault).toBe(true);
    expect(approveFallback.verdict).toBe("approve");
    expect(approveFallback.requiredSeats).toBe(0);
  });

  it("reuses run_cache across sequential rules, invokes loadFiles once across multiple distinct classifiers, and round-trips through SQLite ApprovalRunStore", async () => {
    const dualPolicyYml = `version: 1
mode: enforce
default_action: comment
rules:
  - id: docs-needs-human
    when:
      all_paths_match:
        - "docs/**"
    classifier:
      name: docs-safety
      expect: needs_human
    action: comment
    seats: 1
  - id: docs-pass
    when:
      all_paths_match:
        - "docs/**"
    classifier:
      name: docs-safety
      expect: pass
    action: approve
    seats: 0
  - id: style-pass
    when:
      all_paths_match:
        - "docs/**"
    classifier:
      name: style-safety
      expect: pass
    action: approve
    seats: 0
`;
    const policy = parseApprovalsPolicy(dualPolicyYml);
    const classifiers = loadAndValidateClassifiers(policy, [
      {
        name: "docs-safety",
        path: ".claude/classifiers/docs-safety/def.yml",
        raw: DOCS_CLASSIFIER_YML,
        sha: CLS_SHA_1,
      },
      {
        name: "style-safety",
        path: ".claude/classifiers/style-safety/def.yml",
        raw: SECOND_CLASSIFIER_YML,
        sha: CLS_SHA_2,
      },
    ]);
    const policySha = computePolicyBundleSha(dualPolicyYml, [
      { path: ".claude/classifiers/docs-safety/def.yml", sha: CLS_SHA_1 },
      { path: ".claude/classifiers/style-safety/def.yml", sha: CLS_SHA_2 },
    ]);

    const store = createStore();
    const loadSpy = vi.fn(async () => makeFiles());
    const seenClassifiers: string[] = [];
    const executor: ClassifierExecutor = async (inArg) => {
      seenClassifiers.push(inArg.classifier.name);
      return inArg.classifier.name === "docs-safety"
        ? { ok: true, replyText: "VERDICT: Pass\nREASON: Clean markdown prose." }
        : { ok: true, replyText: "VERDICT: Pass\nREASON: Formatting only." };
    };

    const d1 = await evaluateApprovalsPolicy({
      repo: "Acme/Repo",
      policyRaw: dualPolicyYml,
      classifiers,
      pr: makePr({ headSha: HEAD_SHA.toUpperCase() }),
      baseSha: BASE_SHA.toUpperCase(),
      checkRuns: greenChecks(),
      loadFiles: loadSpy,
      store,
      executor,
      nowMs: () => 5_555,
    });

    expect(loadSpy).toHaveBeenCalledTimes(1);
    expect(seenClassifiers).toEqual(["docs-safety", "style-safety"]);
    expect(d1.classifierCallCount).toBe(2);
    expect(d1.classifierCacheHits).toBe(1);
    expect(d1.verdict).toBe("approve");
    expect(d1.requiredSeats).toBe(0);
    expect(d1.matchedRuleIds).toEqual(["docs-pass", "style-pass"]);
    expect(d1.ruleResults[0]?.matched).toBe(false);
    expect(d1.ruleResults[1]?.classifierResult).toMatchObject({ ok: true, cached: true, source: "run_cache" });

    // Persist into SQLite ApprovalRunStore and verify fresh evaluation hits store_cache + run_cache with 0 executor/loader calls.
    store.insertApprovalRun({
      id: "apr_eval_1",
      repo: d1.repo,
      prNumber: d1.prNumber,
      headSha: d1.headSha,
      policySha: d1.policySha,
      mode: "enforce",
      verdictJson: d1.verdictJson,
      classifierCacheJson: d1.classifierCacheJson,
      statusPosted: true,
      reviewPosted: true,
      createdAt: 5_555,
    });

    const loadNever = vi.fn(async () => makeFiles());
    const execNever = vi.fn<ClassifierExecutor>(async () => ({
      ok: true,
      replyText: "VERDICT: Fail\nREASON: Should not run.",
    }));

    const d2 = await evaluateApprovalsPolicy({
      repo: "Acme/Repo",
      policyRaw: dualPolicyYml,
      classifiers,
      pr: makePr(),
      baseSha: BASE_SHA,
      checkRuns: greenChecks(),
      loadFiles: loadNever,
      store,
      executor: execNever,
    });

    expect(loadNever).not.toHaveBeenCalled();
    expect(execNever).not.toHaveBeenCalled();
    expect(d2.classifierCallCount).toBe(0);
    expect(d2.classifierCacheHits).toBe(3);
    expect(d2.verdict).toBe("approve");
    expect(d2.ruleResults[0]?.classifierResult).toMatchObject({ source: "store_cache", passed: false });
    expect(d2.ruleResults[1]?.classifierResult).toMatchObject({ source: "run_cache", passed: true });
    expect(d2.ruleResults[2]?.classifierResult).toMatchObject({ source: "store_cache", passed: true });
  });

  it("fails closed on missing/secret classifiers, executor: null cache misses, budget exhaustion, and AbortSignal", async () => {
    // Missing classifier definition -> fail-closed without calling executor.
    const { policyRaw } = makeDefaultSetup();
    const execSpy = vi.fn<ClassifierExecutor>(async () => ({
      ok: true,
      replyText: "VERDICT: Pass\nREASON: Ok.",
    }));
    const missingRes = await evaluateApprovalsPolicy(
      makeEvalInput({
        policyRaw,
        classifiers: new Map(),
        executor: execSpy,
      }),
    );
    expect(execSpy).not.toHaveBeenCalled();
    expect(missingRes.failClosedTriggered).toBe(true);
    expect(missingRes.classifierErrors).toEqual(["missing_definition"]);
    expect(missingRes.verdict).toBe("comment");
    expect(missingRes.requiredSeats).toBe(1);

    // Malformed classifier reply + secret-bearing prompt both yield allowlisted codes without leaking details.
    const badReplyRes = await evaluateApprovalsPolicy(
      makeEvalInput({
        executor: async () => ({
          ok: true,
          replyText: `Unstructured leak ${FAKE_TOKEN}`,
        }),
      }),
    );
    expect(badReplyRes.failClosedTriggered).toBe(true);
    expect(badReplyRes.classifierErrors).toEqual(["missing_verdict"]);
    expect(badReplyRes.verdictJson).not.toContain(FAKE_TOKEN);

    const secretMap = new Map([
      [
        "docs-safety",
        {
          version: 1 as const,
          name: "docs-safety",
          description: "Safe",
          prompt: `Contains secret ${FAKE_TOKEN}`,
          outcomes: ["Pass", "Fail"],
          fail_closed: true,
          path: ".claude/classifiers/docs-safety/def.yml",
          sha: CLS_SHA_1,
        },
      ],
    ]);
    const secretDefRes = await evaluateApprovalsPolicy(
      makeEvalInput({
        classifiers: secretMap,
        executor: execSpy,
      }),
    );
    expect(execSpy).not.toHaveBeenCalled();
    expect(secretDefRes.classifierErrors).toEqual(["classifier_error"]);
    expect(JSON.stringify(secretDefRes.ruleResults)).not.toContain(FAKE_TOKEN);

    // executor: null serves warm cache hits and fails closed on miss without touching budget or calling loadFiles.
    const store = createStore();
    const budgetForNull = new ClassifierExecutionBudget(2);
    const loadNullSpy = vi.fn(async () => makeFiles());
    const nullMiss = await evaluateApprovalsPolicy(
      makeEvalInput({
        files: undefined,
        loadFiles: loadNullSpy,
        store,
        budget: budgetForNull,
        executor: null,
      }),
    );
    expect(loadNullSpy).not.toHaveBeenCalled();
    expect(getClassifierBudgetSnapshot(budgetForNull).used).toBe(0);
    expect(nullMiss.classifierCallCount).toBe(0);
    expect(nullMiss.failClosedTriggered).toBe(true);
    expect(nullMiss.classifierErrors).toEqual(["execution_failed"]);
    expect(nullMiss.verdict).toBe("comment");

    // Seed store via live run, then re-run with executor: null -> serves cleanly from store_cache.
    const liveSeed = await evaluateApprovalsPolicy(makeEvalInput({ store }));
    store.insertApprovalRun({
      id: "apr_null_exec_seed",
      repo: liveSeed.repo,
      prNumber: liveSeed.prNumber,
      headSha: liveSeed.headSha,
      policySha: liveSeed.policySha,
      mode: "enforce",
      verdictJson: liveSeed.verdictJson,
      classifierCacheJson: liveSeed.classifierCacheJson,
      statusPosted: false,
      reviewPosted: false,
      createdAt: 100,
    });
    const nullHit = await evaluateApprovalsPolicy(
      makeEvalInput({
        files: undefined,
        loadFiles: loadNullSpy,
        store,
        executor: null,
      }),
    );
    expect(loadNullSpy).not.toHaveBeenCalled();
    expect(nullHit.verdict).toBe("approve");
    expect(nullHit.requiredSeats).toBe(0);
    expect(nullHit.classifierCacheHits).toBe(1);

    // Budget exhaustion: 1st uncached classifier runs, 2nd fails budget_exceeded, 3rd reusing 1st hits run_cache.
    const budgetPolicyYml = `version: 1
mode: enforce
rules:
  - id: r1
    classifier:
      name: docs-safety
      expect: pass
    action: approve
    seats: 0
  - id: r2
    classifier:
      name: style-safety
      expect: pass
    action: approve
    seats: 0
  - id: r3
    classifier:
      name: docs-safety
      expect: needs_human
    action: approve
    seats: 0
`;
    const bPolicy = parseApprovalsPolicy(budgetPolicyYml);
    const bClassifiers = loadAndValidateClassifiers(bPolicy, [
      { name: "docs-safety", path: ".claude/classifiers/docs-safety/def.yml", raw: DOCS_CLASSIFIER_YML, sha: CLS_SHA_1 },
      { name: "style-safety", path: ".claude/classifiers/style-safety/def.yml", raw: SECOND_CLASSIFIER_YML, sha: CLS_SHA_2 },
    ]);
    const bDecision = await evaluateApprovalsPolicy({
      repo: "acme/repo",
      policyRaw: budgetPolicyYml,
      classifiers: bClassifiers,
      pr: makePr(),
      baseSha: BASE_SHA,
      checkRuns: greenChecks(),
      files: makeFiles(),
      maxClassifierExecutions: 1,
      executor: async () => ({ ok: true, replyText: "VERDICT: Pass\nREASON: Ok." }),
    });
    expect(bDecision.classifierCallCount).toBe(1);
    expect(bDecision.classifierCacheHits).toBe(1);
    expect(bDecision.classifierErrors).toEqual(["budget_exceeded"]);
    expect(bDecision.erroredRuleIds).toEqual(["r2"]);
    expect(bDecision.verdict).toBe("comment");
    expect(bDecision.requiredSeats).toBe(1);

    // AbortSignal rejects with AbortError pre-aborted and mid-evaluation without running subsequent rules.
    const preAc = new AbortController();
    preAc.abort();
    await expect(evaluateApprovalsPolicy(makeEvalInput({ signal: preAc.signal }))).rejects.toMatchObject({
      name: "AbortError",
    });

    const midAc = new AbortController();
    const midCalls: string[] = [];
    await expect(
      evaluateApprovalsPolicy({
        repo: "acme/repo",
        policyRaw: budgetPolicyYml,
        classifiers: bClassifiers,
        pr: makePr(),
        baseSha: BASE_SHA,
        checkRuns: greenChecks(),
        files: makeFiles(),
        signal: midAc.signal,
        executor: async (inArg) => {
          midCalls.push(inArg.classifier.name);
          midAc.abort();
          return { ok: true, replyText: "VERDICT: Pass\nREASON: Clean." };
        },
      }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(midCalls).toEqual(["docs-safety"]);
  });

  it("integrates directly with reporter.ts and binds sandboxGateReceipt repo provenance via buildApprovalFacts", async () => {
    const decision = await evaluateApprovalsPolicy(
      makeEvalInput({
        checkRuns: [],
        sandboxGateReceipt: makeGateReceipt({ repo: "acme/repo", base: "dev", commit: HEAD_SHA }),
      }),
    );
    expect(decision.facts.ciGreen).toBe(true);
    expect(decision.facts.gateSource).toBe("sandbox_receipt");
    expect(decision.verdict).toBe("approve");

    const signals = computeApprovalSignals("enforce", decision);
    expect(signals.statusState).toBe("success");
    expect(signals.reviewEvent).toBe("APPROVE");
    expect(formatApprovalReviewBody("enforce", decision)).toContain("Matched rules: docs-safe");

    const posted: string[] = [];
    const botClient = new GitHubBotClient({
      token: "github_pat_reporter_integration_test",
      botLogin: "ship-bot",
      fetchImpl: (async (url: string | URL | Request) => {
        const urlStr = String(url);
        if (urlStr.endsWith("/user")) {
          return new Response(JSON.stringify({ login: "ship-bot", id: 99 }), { status: 200 });
        }
        posted.push(urlStr);
        return new Response(JSON.stringify({ id: posted.length, state: "success" }), { status: 201 });
      }) as typeof fetch,
    });
    const reportRes = await reportApprovalDecision({
      repo: decision.repo,
      prNumber: decision.prNumber,
      root: "/tmp/wt",
      effectiveMode: "enforce",
      decision,
      botClient,
      scanOutboundForLocalSecrets: async () => ({ ok: true, matchedSource: null }),
    });
    expect(reportRes).toMatchObject({ statusPosted: true, reviewPosted: true, reviewEvent: "APPROVE" });

    // Mismatched receipt repo must not grant ciGreen.
    const mismatched = await evaluateApprovalsPolicy(
      makeEvalInput({
        checkRuns: [],
        sandboxGateReceipt: makeGateReceipt({ repo: "other/repo", base: "dev", commit: HEAD_SHA }),
      }),
    );
    expect(mismatched.facts.ciGreen).toBe(false);
    expect(mismatched.verdict).toBe("comment");
  });

  it("rejects accessor/reserved/malformed untrusted inputs up front and isolates mutations across async steps (TOCTOU)", async () => {
    const badPolicy = { version: 1, rules: [] };
    Object.defineProperty(badPolicy, "constructor", { value: 1, enumerable: true, configurable: true });
    await expect(evaluateApprovalsPolicy(makeEvalInput({ policyRaw: badPolicy as never }))).rejects.toThrow();

    const getterPr = makePr();
    Object.defineProperty(getterPr, "title", {
      enumerable: true,
      get() {
        throw new Error("pr getter boom");
      },
    });
    await expect(evaluateApprovalsPolicy(makeEvalInput({ pr: getterPr }))).rejects.toThrow();

    // Malformed preloaded files rejected even when deterministic rules never invoke classifiers.
    await expect(
      evaluateApprovalsPolicy(
        makeEvalInput({
          pr: makePr({ isDraft: true }),
          files: [{ path: "a.ts", changeType: "added", oldContent: "bad", newContent: "ok" }],
        }),
      ),
    ).rejects.toThrow();

    // Secret-bearing status_context rejected up front.
    const secretPolicy = parseApprovalsPolicy(`version: 1\nstatus_context: "Ship ${FAKE_TOKEN}"\nrules: []\n`);
    await expect(evaluateApprovalsPolicy(makeEvalInput({ policyRaw: `version: 1\nstatus_context: "Ship ${FAKE_TOKEN}"\nrules: []\n`, classifiers: new Map() }))).rejects.toThrow();

    // Mutating policy/pr/classifiers inside loadFiles & executor cannot alter rule evaluation.
    const mutPolicyYml = `version: 1
rules:
  - id: r1
    classifier:
      name: docs-safety
      expect: pass
    action: approve
    seats: 0
  - id: r2
    classifier:
      name: docs-safety
      expect: fail
    action: comment
    seats: 1
`;
    const mutPolicy = parseApprovalsPolicy(mutPolicyYml);
    const mutClassifiers = loadAndValidateClassifiers(mutPolicy, [
      { name: "docs-safety", path: ".claude/classifiers/docs-safety/def.yml", raw: DOCS_CLASSIFIER_YML, sha: CLS_SHA_1 },
    ]);
    const mutPr = makePr();
    const mutRes = await evaluateApprovalsPolicy({
      repo: "acme/repo",
      policyRaw: mutPolicyYml,
      classifiers: mutClassifiers,
      pr: mutPr,
      baseSha: BASE_SHA,
      checkRuns: greenChecks(),
      files: undefined,
      loadFiles: async () => {
        mutPolicy.rules[0]!.action = "request_changes";
        mutClassifiers.delete("docs-safety");
        mutPr.baseBranch = "main";
        return makeFiles();
      },
      executor: async () => ({ ok: true, replyText: "VERDICT: Pass\nREASON: Unchanged." }),
    });
    expect(mutRes.verdict).toBe("approve");
    expect(mutRes.matchedRuleIds).toEqual(["r1"]);
    expect(mutRes.facts.baseBranch).toBe("dev");
  });
});



describe("approvals/evaluator: PR 5B-4b hardening", () => {
  it("derives policy provenance from raw policy and classifier source hashes", async () => {
    const setup = makeDefaultSetup();
    const decision = await evaluateApprovalsPolicy(
      makeEvalInput({ policySha: "f".repeat(64) } as never),
    );
    expect(decision.policySha).toBe(setup.policySha);

    const changedRaw = `${DEFAULT_POLICY_YML}\n# provenance change\n`;
    const changed = await evaluateApprovalsPolicy(makeEvalInput({ policyRaw: changedRaw }));
    expect(changed.policySha).not.toBe(decision.policySha);
  });

  it("fails closed on invalid paths even without path predicates", async () => {
    const decision = await evaluateApprovalsPolicy(
      makeEvalInput({
        policyRaw: `version: 1
default_action: approve
rules:
  - id: ready
    when:
      is_draft: false
    action: approve
    seats: 0
`,
        classifiers: new Map(),
        pr: makePr({ changedFiles: [{ path: "src\\secret.ts", additions: 1, deletions: 0 }] }),
        files: [],
      }),
    );
    expect(decision.failClosedTriggered).toBe(true);
    expect(decision.deterministicErrors).toEqual(["invalid_path"]);
    expect(decision.erroredRuleIds).toEqual(["ready"]);
    expect(decision.verdict).not.toBe("approve");
  });

  it("checks exact added and deleted line counts against non-binary content", async () => {
    await expect(
      evaluateApprovalsPolicy(
        makeEvalInput({
          pr: makePr({ changedFiles: [{ path: "docs/new.md", additions: 1, deletions: 0 }] }),
          files: [
            {
              path: "docs/new.md",
              changeType: "added",
              oldContent: null,
              newContent: "one\ntwo\n",
            },
          ],
        }),
      ),
    ).rejects.toThrow(/summary additions/u);
    await expect(
      evaluateApprovalsPolicy(
        makeEvalInput({
          pr: makePr({ changedFiles: [{ path: "docs/old.md", additions: 0, deletions: 2 }] }),
          files: [
            {
              path: "docs/old.md",
              changeType: "deleted",
              oldContent: "one\ntwo\nthree\n",
              newContent: null,
            },
          ],
        }),
      ),
    ).rejects.toThrow(/summary deletions/u);
  });

  it("redacts credential-shaped labels and paths from returned facts", async () => {
    const decision = await evaluateApprovalsPolicy(
      makeEvalInput({
        policyRaw: `version: 1
rules:
  - id: diagnostics
    when:
      labels_include:
        - ready
    action: comment
`,
        classifiers: new Map(),
        pr: makePr({
          labels: [`label-${FAKE_TOKEN}`],
          changedFiles: [{ path: `.env.${FAKE_LOWER_TOKEN}`, additions: 1, deletions: 0 }],
        }),
        files: [],
      }),
    );
    const serialized = JSON.stringify(decision);
    expect(serialized).not.toContain(FAKE_TOKEN);
    expect(serialized).not.toContain(FAKE_LOWER_TOKEN);
    expect(decision.facts.labels).toEqual(["[redacted]"]);
    expect(decision.facts.changedPaths).toEqual(["[redacted]"]);
  });

});

describe("approvals/evaluator: Round 1 security regressions", () => {
  it("uses Git LF line semantics and blocks fallback approval for invalid paths", async () => {
    const lineDecision = await evaluateApprovalsPolicy(
      makeEvalInput({
        pr: makePr({ changedFiles: [{ path: "docs/new.md", additions: 1, deletions: 0 }] }),
        files: [
          {
            path: "docs/new.md",
            changeType: "added",
            oldContent: null,
            newContent: "\r\u2028\n",
          },
        ],
      }),
    );
    expect(lineDecision.verdict).toBe("approve");

    await expect(
      evaluateApprovalsPolicy(
        makeEvalInput({
          policyRaw: "version: 1\ndefault_action: approve\nrules: []\n",
          classifiers: new Map(),
          pr: makePr({ changedFiles: [{ path: "src\\secret.ts", additions: 1, deletions: 0 }] }),
          files: [],
        }),
      ),
    ).rejects.toThrow(/Invalid changed file path/u);
  });

  it("fails closed when a live pass has incomplete diff evidence", async () => {
    const decision = await evaluateApprovalsPolicy(makeEvalInput({ files: [] }));
    expect(decision.failClosedTriggered).toBe(true);
    expect(decision.classifierErrors).toEqual(["classifier_error"]);
    expect(decision.verdict).not.toBe("approve");

    const blocked = await evaluateApprovalsPolicy(
      makeEvalInput({
        policyRaw: `version: 1
default_action: approve
rules:
  - id: must-fail
    classifier:
      name: docs-safety
      expect: fail
    action: request_changes
    seats: 0
`,
        files: [],
      }),
    );
    expect(blocked.verdict).toBe("request_changes");
    expect(blocked.classifierErrors).toEqual(["classifier_error"]);

    const truncated = await evaluateApprovalsPolicy(makeEvalInput({ maxDiffBytes: 1 }));
    expect(truncated.failClosedTriggered).toBe(true);
    expect(truncated.classifierCache).toEqual({});
    expect(truncated.classifierCacheJson).toBe("{}");

    const literalMarker = await evaluateApprovalsPolicy(
      makeEvalInput({
        pr: makePr({ changedFiles: [{ path: "docs/guide.md", additions: 3, deletions: 1 }] }),
        files: [{
          path: "docs/guide.md",
          changeType: "modified",
          oldContent: "# Old Guide\n",
          newContent: "# Updated Guide\n\n; TRUNCATED:\n",
        }],
      }),
    );
    expect(literalMarker.verdict).toBe("approve");
    expect(literalMarker.failClosedTriggered).toBe(false);
  });

  it("rejects file contents that cannot contain the reported line changes", async () => {
    const pr = makePr({ changedFiles: [{ path: "docs/guide.md", additions: 8, deletions: 2 }] });
    await expect(evaluateApprovalsPolicy(makeEvalInput({ pr }))).rejects.toThrow(/additions/u);
    const loaded = await evaluateApprovalsPolicy(
      makeEvalInput({ pr, files: undefined, loadFiles: async () => makeFiles() }),
    );
    expect(loaded.failClosedTriggered).toBe(true);
    expect(loaded.classifierErrors).toEqual(["classifier_error"]);
    expect(loaded.classifierCache).toEqual({});
  });

  it("rejects inconsistent net line growth in modified file evidence", async () => {
    const pr = makePr({ changedFiles: [{ path: "docs/guide.md", additions: 1, deletions: 1 }] });
    const files = [{ ...makeFiles()[0]!, newContent: "# Updated Guide\n\nExtra line\n" }];
    await expect(evaluateApprovalsPolicy(makeEvalInput({ pr, files }))).rejects.toThrow(/line/u);
    const loaded = await evaluateApprovalsPolicy(
      makeEvalInput({ pr, files: undefined, loadFiles: async () => files }),
    );
    expect(loaded.failClosedTriggered).toBe(true);
    expect(loaded.classifierCache).toEqual({});

    const replacementFiles = [{
      ...makeFiles()[0]!,
      oldContent: "old one\nold two\nold three\n",
      newContent: "new one\nnew two\nnew three\n",
    }];
    await expect(
      evaluateApprovalsPolicy(makeEvalInput({ pr, files: replacementFiles })),
    ).rejects.toThrow(/minimum line changes/u);
    const loadedReplacement = await evaluateApprovalsPolicy(
      makeEvalInput({ pr, files: undefined, loadFiles: async () => replacementFiles }),
    );
    expect(loadedReplacement.failClosedTriggered).toBe(true);
    expect(loadedReplacement.classifierCache).toEqual({});

    const largeReplacement = [{
      ...makeFiles()[0]!,
      oldContent: Array.from({ length: 257 }, (_, i) => `old ${i}`).join("\n") + "\n",
      newContent: Array.from({ length: 257 }, (_, i) => `new ${i}`).join("\n") + "\n",
    }];
    await expect(
      evaluateApprovalsPolicy(makeEvalInput({ pr, files: largeReplacement })),
    ).rejects.toThrow(/minimum line changes/u);
    const loadedLarge = await evaluateApprovalsPolicy(
      makeEvalInput({ pr, files: undefined, loadFiles: async () => largeReplacement }),
    );
    expect(loadedLarge.failClosedTriggered).toBe(true);
    expect(loadedLarge.classifierCache).toEqual({});

    const fullPr = makePr({ changedFiles: [{ path: "docs/guide.md", additions: 257, deletions: 257 }] });
    const fullReplacement = await evaluateApprovalsPolicy(makeEvalInput({ pr: fullPr, files: largeReplacement }));
    expect(fullReplacement.verdict).toBe("approve");
    expect(fullReplacement.failClosedTriggered).toBe(false);
  });

  it("accepts small edits separated by a large unchanged span", async () => {
    const oldLines = Array.from({ length: 257 }, (_, i) => `line ${i}`);
    const newLines = [...oldLines];
    newLines[0] = "changed first";
    newLines[256] = "changed last";
    const decision = await evaluateApprovalsPolicy(
      makeEvalInput({
        pr: makePr({ changedFiles: [{ path: "docs/guide.md", additions: 2, deletions: 2 }] }),
        files: [{ ...makeFiles()[0]!, oldContent: oldLines.join("\n"), newContent: newLines.join("\n") }],
      }),
    );
    expect(decision.verdict).toBe("approve");
    expect(decision.failClosedTriggered).toBe(false);
  });

  it("accepts NUL-containing evidence using prompt binary detection", async () => {
    const decision = await evaluateApprovalsPolicy(
      makeEvalInput({
        pr: makePr({ changedFiles: [{ path: "docs/guide.md", additions: 0, deletions: 0 }] }),
        files: [{ ...makeFiles()[0]!, oldContent: "old\0blob", newContent: "new\0blob" }],
      }),
    );
    expect(decision.verdict).toBe("approve");
    expect(decision.failClosedTriggered).toBe(false);

    const largeBinary = await evaluateApprovalsPolicy(
      makeEvalInput({
        pr: makePr({ changedFiles: [{ path: "docs/guide.md", additions: 0, deletions: 0 }] }),
        files: [{
          ...makeFiles()[0]!,
          oldContent: "old\0" + "x".repeat(4 * 1024 * 1024 + 1),
          newContent: "new\0blob",
        }],
      }),
    );
    expect(largeBinary.verdict).toBe("approve");
    expect(largeBinary.failClosedTriggered).toBe(false);

    const partialBinary = await evaluateApprovalsPolicy(
      makeEvalInput({
        pr: makePr({ changedFiles: [{ path: "docs/guide.md", additions: 0, deletions: 0 }] }),
        files: [{ ...makeFiles()[0]!, oldContent: "old\0blob", newContent: null }],
      }),
    );
    expect(partialBinary.verdict).toBe("approve");
    expect(partialBinary.failClosedTriggered).toBe(false);

    const binaryPem = await evaluateApprovalsPolicy(
      makeEvalInput({
        pr: makePr({ changedFiles: [{ path: "docs/guide.md", additions: 0, deletions: 0 }] }),
        files: [{
          ...makeFiles()[0]!,
          oldContent: "old\0blob",
          newContent: "-----BEGIN PRIVATE KEY-----\nnot closed\n",
        }],
      }),
    );
    expect(binaryPem.verdict).toBe("approve");
    expect(binaryPem.failClosedTriggered).toBe(false);

    const changedPr = makePr({ changedFiles: [{ path: "docs/guide.md", additions: 1, deletions: 1 }] });
    const files = [{ ...makeFiles()[0]!, oldContent: "old\0blob", newContent: "new\0blob" }];
    await expect(evaluateApprovalsPolicy(makeEvalInput({ pr: changedPr, files }))).rejects.toThrow(/binary/u);
    const loaded = await evaluateApprovalsPolicy(
      makeEvalInput({ pr: changedPr, files: undefined, loadFiles: async () => files }),
    );
    expect(loaded.failClosedTriggered).toBe(true);
    expect(loaded.classifierCache).toEqual({});
  });

  it("enforces content byte limits before line-based validation", async () => {
    const oversized = "x".repeat(4 * 1024 * 1024 + 1);
    await expect(
      evaluateApprovalsPolicy(
        makeEvalInput({ files: [{ ...makeFiles()[0]!, newContent: oversized }] }),
      ),
    ).rejects.toThrow(/per-file content byte limit/u);

    const changedFiles = [0, 1, 2].map((index) => ({
      path: `docs/file-${index}.md`,
      additions: 0,
      deletions: 0,
    }));
    const files = changedFiles.map((file) => ({
      path: file.path,
      changeType: "modified" as const,
      oldContent: "x".repeat(3 * 1024 * 1024),
      newContent: "y".repeat(3 * 1024 * 1024),
    }));
    await expect(
      evaluateApprovalsPolicy(makeEvalInput({ pr: makePr({ changedFiles }), files })),
    ).rejects.toThrow(/cumulative content byte limit/u);
  });

  it("fails closed when malformed PEM content is withheld", async () => {
    const decision = await evaluateApprovalsPolicy(
      makeEvalInput({
        pr: makePr({ changedFiles: [{ path: "docs/guide.md", additions: 2, deletions: 1 }] }),
        files: [{
          path: "docs/guide.md",
          changeType: "modified",
          oldContent: "# Old Guide\n",
          newContent: "-----BEGIN PRIVATE KEY-----\nnot closed\n",
        }],
      }),
    );
    expect(decision.failClosedTriggered).toBe(true);
    expect(decision.classifierErrors).toEqual(["classifier_error"]);
    expect(decision.classifierCache).toEqual({});
  });

  it("redacts scalar PR metadata and rejects noncanonical classifier sources", async () => {
    const decision = await evaluateApprovalsPolicy(
      makeEvalInput({
        policyRaw: "version: 1\ndefault_action: comment\nrules: []\n",
        classifiers: new Map(),
        pr: makePr({
          baseBranch: `dev-${FAKE_TOKEN}`,
          authorLogin: `user-${FAKE_TOKEN}`,
          authorAssociation: `OWNER-${FAKE_TOKEN}`,
          labels: ["steward:AKIAIOSFODNN7EXAMPLE"],
          collisionLabels: ["steward:akiaiosfodnn7example"],
        }),
      }),
    );
    expect(JSON.stringify(decision)).not.toContain(FAKE_TOKEN);
    expect(decision.baseBranch).toBe("[redacted]");
    expect(decision.facts.authorLogin).toBe("[redacted]");
    expect(decision.facts.authorAssociation).toBe("[redacted]");
    expect(decision.facts.collisionLabels).toEqual(["[redacted]"]);
    expect(JSON.stringify(decision)).not.toContain("akiaiosfodnn7example");

    const syntheticCollision = await evaluateApprovalsPolicy(
      makeEvalInput({
        policyRaw: "version: 1\ndefault_action: comment\nrules: []\n",
        classifiers: new Map(),
        pr: makePr({
          labels: [],
          collisionLabels: ["steward:AKIAIOSFODNN7EXAMPLE"],
        }),
      }),
    );
    expect(syntheticCollision.facts.collisionLabels).toEqual(["[redacted]"]);

    const setup = makeDefaultSetup();
    const classifier = setup.classifiers.get("docs-safety")!;
    await expect(
      evaluateApprovalsPolicy(
        makeEvalInput({
          classifiers: new Map([
            ["docs-safety", { ...classifier, path: `other/${FAKE_TOKEN}` }],
          ]),
        }),
      ),
    ).rejects.toThrow(/^Invalid classifier definition\.$/u);
  });

  it("preserves fallback reporting during deterministic escalation", async () => {
    const decision = await evaluateApprovalsPolicy(
      makeEvalInput({
        policyRaw: `version: 1
default_action: request_changes
rules:
  - id: invalid-path
    when:
      any_path_matches:
        - "src/**"
    action: approve
    seats: 0
`,
        classifiers: new Map(),
        pr: makePr({ changedFiles: [{ path: "src\\secret.ts", additions: 1, deletions: 0 }] }),
        files: [],
      }),
    );
    expect(decision.verdict).toBe("request_changes");
    expect(decision.usedFallbackDefault).toBe(true);
  });

  it("enforces binary cache and prompt limits consistently", async () => {
    const files = [{ ...makeFiles()[0]!, oldContent: "old\0blob", newContent: null }];
    expect(isClassifierEvidenceCompleteForCaching({
      changedFiles: [{ path: "docs/guide.md", additions: 1, deletions: 1 }],
      files,
    })).toBe(false);
    expect(isClassifierEvidenceCompleteForCaching({
      changedFiles: [{ path: "docs/guide.md", additions: 0, deletions: 0 }],
      files,
    })).toBe(true);

    const setup = makeDefaultSetup();
    const classifier = setup.classifiers.get("docs-safety")!;
    expect(() => buildClassifierPromptDetails({
      classifier,
      repo: "acme/repo",
      pr: makePr({ changedFiles: [{ path: "docs/guide.md", additions: 0, deletions: 0 }] }),
      files: [{
        ...makeFiles()[0]!,
        oldContent: "old\0blob",
        newContent: "x".repeat(4 * 1024 * 1024 + 1),
      }],
    })).toThrow(/per-file byte limit/u);
  });

  it("counts only classifier calls made by each concurrent evaluation", async () => {
    const budget = new ClassifierExecutionBudget(5);
    const executor: ClassifierExecutor = async () => {
      await Promise.resolve();
      return { ok: true, replyText: "VERDICT: Pass\nREASON: Clean markdown edit." };
    };
    const decisions = await Promise.all([
      evaluateApprovalsPolicy(makeEvalInput({ budget, executor })),
      evaluateApprovalsPolicy(makeEvalInput({ budget, executor })),
    ]);
    expect(decisions.map((decision) => decision.classifierCallCount)).toEqual([1, 1]);
    expect(getClassifierBudgetSnapshot(budget).used).toBe(2);
  });
});

describe("approvals/evaluator: dev auto-merge guard", () => {
  function guardInput(input: Omit<Partial<DevAutoMergeGuardInput>, "loadCheckRuns"> & Pick<DevAutoMergeGuardInput, "pr" | "decision"> & { checkRuns: readonly GateCheckRun[] }): DevAutoMergeGuardInput {
    const { checkRuns, ...rest } = input;
    return {
      repo: "acme/repo",
      baseSha: BASE_SHA,
      policySha: input.decision.policySha,
      mode: "enforce",
      ...rest,
      loadCheckRuns: async ({ repo, headSha }) => {
        if (repo !== "acme/repo" || headSha !== input.pr.headSha) throw new Error("wrong check scope");
        return checkRuns;
      },
    };
  }

  it("allows a clean zero-seat approval only with fresh matching HEAD checks", async () => {
    const pr = makePr();
    const decision = await evaluateApprovalsPolicy(makeEvalInput({ pr }));
    expect(await evaluateDevAutoMergeGuard(guardInput({
      pr,
      decision,
      checkRuns: greenChecks(),
    }))).toBe(true);
    expect(await evaluateDevAutoMergeGuard(guardInput({
      pr,
      decision,
      checkRuns: [{ status: "completed", conclusion: "failure" }],
    }))).toBe(false);
    expect(await evaluateDevAutoMergeGuard(guardInput({
      pr,
      decision,
      checkRuns: [{ status: "in_progress", conclusion: null }],
    }))).toBe(false);
    expect(await evaluateDevAutoMergeGuard(guardInput({
      pr: makePr({ headSha: "c".repeat(40) }),
      decision,
      checkRuns: greenChecks(),
    }))).toBe(false);
    expect(await evaluateDevAutoMergeGuard(guardInput({
      pr,
      decision: { ...decision },
      checkRuns: greenChecks(),
    }))).toBe(false);

    const receipt = makeGateReceipt();
    const withReceipt = await evaluateApprovalsPolicy(makeEvalInput({ pr, sandboxGateReceipt: receipt }));
    expect(withReceipt.verdict).toBe("approve");
    const reorderedReceipt = Object.fromEntries(Object.entries(receipt).reverse()) as typeof receipt;
    expect(await evaluateDevAutoMergeGuard(guardInput({
      pr, decision: withReceipt, checkRuns: greenChecks(), sandboxGateReceipt: reorderedReceipt,
    }))).toBe(true);
  });

  it("requires dev, enforce mode, current policy/base, and green fresh CI", async () => {
    const pr = makePr();
    const decision = await evaluateApprovalsPolicy(makeEvalInput({ pr }));
    const nonDevPr = makePr({ baseBranch: "main" });
    const nonDevDecision = await evaluateApprovalsPolicy(makeEvalInput({ pr: nonDevPr }));
    expect(await evaluateDevAutoMergeGuard(guardInput({
      pr: nonDevPr, decision: nonDevDecision, checkRuns: greenChecks(),
    }))).toBe(false);
    expect(await evaluateDevAutoMergeGuard(guardInput({
      pr, decision, checkRuns: greenChecks(), repo: "acme/other",
    }))).toBe(false);

    const observeDecision = await evaluateApprovalsPolicy(makeEvalInput({
      pr,
      policyRaw: "version: 1\nmode: observe\ndefault_action: approve\nrules: []\n",
      classifiers: new Map(),
    }));
    expect(await evaluateDevAutoMergeGuard(guardInput({
      pr, decision: observeDecision, checkRuns: greenChecks(),
    }))).toBe(false);
    expect(await evaluateDevAutoMergeGuard(guardInput({
      pr, decision, checkRuns: greenChecks(), baseSha: "c".repeat(40),
    }))).toBe(false);
    expect(await evaluateDevAutoMergeGuard(guardInput({
      pr, decision, checkRuns: greenChecks(), policySha: "d".repeat(64),
    }))).toBe(false);

    const ciIndependent = await evaluateApprovalsPolicy(makeEvalInput({
      pr,
      checkRuns: [{ status: "completed", conclusion: "failure" }],
      policyRaw: "version: 1\nmode: enforce\ndefault_action: approve\nrules: []\n",
      classifiers: new Map(),
    }));
    expect(ciIndependent.verdict).toBe("approve");
    expect(ciIndependent.requiredSeats).toBe(0);
    expect(await evaluateDevAutoMergeGuard(guardInput({
      pr, decision: ciIndependent, checkRuns: [{ status: "completed", conclusion: "failure" }],
    }))).toBe(false);
  });

  it("snapshots bootstrap state before loading fresh checks", async () => {
    const pr = makePr();
    const decision = await evaluateApprovalsPolicy(makeEvalInput({ pr, hasCloudroomBootstrap: true }));
    const input = {
      ...guardInput({ pr, decision, checkRuns: greenChecks(), hasCloudroomBootstrap: false }),
    };
    const pending = evaluateDevAutoMergeGuard(input);
    input.hasCloudroomBootstrap = true;
    expect(await pending).toBe(false);
    expect(await evaluateDevAutoMergeGuard(input)).toBe(true);
  });

  it("rejects nonzero-seat approvals", async () => {
    const policyRaw = DEFAULT_POLICY_YML.replace("seats: 0", "seats: 1");
    const pr = makePr();
    const decision = await evaluateApprovalsPolicy(makeEvalInput({ policyRaw, pr }));
    expect(decision.verdict).toBe("approve");
    expect(decision.requiredSeats).toBe(1);
    expect(await evaluateDevAutoMergeGuard(guardInput({ pr, decision, checkRuns: greenChecks() }))).toBe(false);
  });

  it("rejects collision labels that exceed the fingerprint budget after lowercasing", async () => {
    const pr = makePr({ collisionLabels: ["İ".repeat(32_769)] });
    await expect(evaluateApprovalsPolicy(makeEvalInput({ pr })))
      .rejects.toThrow(/Facts fingerprint string exceeds size budget/u);
  });

  it("bounds metadata before classifier work and guard authentication", async () => {
    await expect(
      evaluateApprovalsPolicy(makeEvalInput({ pr: makePr({ title: "x".repeat(64 * 1024 + 1) }) })),
    ).rejects.toThrow(/string exceeds size budget/u);
    await expect(
      evaluateApprovalsPolicy(makeEvalInput({
        pr: makePr({
          changedFiles: Array.from({ length: 5_000 }, (_, index) => ({
            path: `docs/${"x".repeat(1_000)}-${index}.md`,
            additions: 0,
            deletions: 0,
          })),
        }),
        policyRaw: "version: 1\ndefault_action: comment\nrules: []\n",
        classifiers: new Map(),
      })),
    ).rejects.toThrow(/aggregate string size exceeds budget/u);
  });
});
