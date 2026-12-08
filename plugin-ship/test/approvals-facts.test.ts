import { describe, expect, it } from "vitest";
import type { GateCheckRun, ParsedGateReceipt } from "../src/gates/container-gates.js";
import {
  MAX_GLOB_WORK_STEPS,
  MAX_RULE_GLOB_WORK_STEPS,
  buildApprovalFacts,
  evaluateDeterministicWhen,
  evaluateDeterministicWhenDetailed,
  matchGlobPath,
  type ApprovalPrInfo,
} from "../src/approvals/facts.js";
import { parseApprovalsPolicy } from "../src/approvals/parser.js";

const HEAD_SHA = "a".repeat(40);
const OTHER_SHA = "b".repeat(40);

function makePr(overrides: Partial<ApprovalPrInfo> = {}): ApprovalPrInfo {
  return {
    number: 17,
    title: "Docs tweak",
    headBranch: "docs/update",
    headSha: HEAD_SHA,
    baseBranch: "dev",
    authorLogin: "Alice",
    authorAssociation: "MEMBER",
    labels: ["docs"],
    isDraft: false,
    changedFiles: [{ path: "docs/guide.md", additions: 5, deletions: 2 }],
    ...overrides,
  };
}

function makeReceipt(overrides: Partial<ParsedGateReceipt> = {}): ParsedGateReceipt {
  return {
    repo: "danielcor/cloudroom-plugins",
    base: "dev",
    commit: HEAD_SHA,
    gate: "smoke",
    result: "PASS",
    passedCount: 12,
    failedCount: 0,
    skippedCount: 0,
    wall: "4.2s",
    host: "cloud",
    bootstrap: "bootstrap-cloudroom.sh",
    notRun: "none",
    sourceAuthor: "cloudroom-ship[bot]",
    sourceKind: "issue_comment",
    ...overrides,
  };
}

describe("approval facts builder & deterministic predicate evaluator (PR 5B-1)", () => {
  it("matches POSIX globs safely, normalizes relative segments, preserves case/trailing dots, and rejects hazards", () => {
    expect(matchGlobPath("docs/*.md", "docs/readme.md")).toBe(true);
    expect(matchGlobPath("docs/??.md", "docs/ab.md")).toBe(true);
    expect(matchGlobPath("docs/??.md", "docs/abc.md")).toBe(false);

    // `**` across 0, 1, and multiple nested directories
    expect(matchGlobPath("docs/**/*.md", "docs/readme.md")).toBe(true);
    expect(matchGlobPath("docs/**/*.md", "docs/a/readme.md")).toBe(true);
    expect(matchGlobPath("docs/**/*.md", "docs/a/b/c/readme.md")).toBe(true);

    // Unicode code-point `?` matching (S4): 1 code point = `?`, not 1 UTF-16 code unit
    expect(matchGlobPath("docs/?.md", "docs/🌿.md")).toBe(true);
    expect(matchGlobPath("docs/??.md", "docs/🌿.md")).toBe(false);

    // Relative `./` prefix allowed; backslashes (S1) and raw `..`/`.`/`//` segments (S3) rejected
    expect(matchGlobPath("./docs/**/*.md", "./docs/sub/a.md")).toBe(true);
    expect(matchGlobPath("docs/*.md", "docs\\guide.md")).toBe(false);
    expect(matchGlobPath("docs\\*.md", "docs/guide.md")).toBe(false);
    expect(matchGlobPath("docs\\sub\\*.md", "docs\\sub\\a.md")).toBe(false);
    expect(matchGlobPath("src/**/*.ts", "docs/../src/nested/file.ts")).toBe(false);
    expect(matchGlobPath("docs/**", "docs/./a.md")).toBe(false);
    expect(matchGlobPath("docs/**", "docs//a.md")).toBe(false);

    // Strict case sensitivity and trailing dot preservation
    expect(matchGlobPath("docs/**", "DOCS/readme.md")).toBe(false);
    expect(matchGlobPath("docs/*.md", "docs/readme.md.")).toBe(false);

    // Hazards including lone UTF-16 surrogates (S3) rejected cleanly
    for (const [pat, file] of [
      ["**", "../docs/a.md"],
      ["**", "docs/../notes.md"],
      ["**", "docs/../../a.md"],
      ["**", "/docs/a.md"],
      ["**", "\\docs\\a.md"],
      ["**", "."],
      ["**", ""],
      ["**", "docs/a\n.md"],
      ["**", "docs/a\u200b.md"],
      ["**", "docs/\ud800.md"],
      ["**", "docs/\udc00.md"],
      ["docs/\u200b**", "docs/a.md"],
      ["../**", "docs/a.md"],
      ["/docs/**", "docs/a.md"],
    ] as const) {
      expect(matchGlobPath(pat, file)).toBe(false);
    }

    // Bounded product-time matching with fail-closed work budget (S5)
    expect(MAX_GLOB_WORK_STEPS).toBe(100_000);
    const adversarialPattern = "a*".repeat(12) + "b";
    expect(matchGlobPath(adversarialPattern, "a".repeat(300) + "c")).toBe(false);
    expect(matchGlobPath(adversarialPattern, "a".repeat(300) + "b")).toBe(true);
    expect(matchGlobPath("**/".repeat(50) + "x", "a/".repeat(50) + "x")).toBe(true);

    // Scaling BOTH pattern and path beyond MAX_GLOB_WORK_STEPS fails closed (returns false)
    expect(matchGlobPath("a*".repeat(250) + "b", "a".repeat(500) + "b")).toBe(false);
    expect(matchGlobPath("**/".repeat(400) + "x", "a/".repeat(400) + "x")).toBe(false);
  });

  it("derives PR facts with strict receipt commit/base/repo provenance, never-edit detection, and fail-closed line totals", () => {
    const passingReceipt = makeReceipt();
    const pr = makePr();

    // Valid exact provenance + 0 check runs satisfies sandbox_receipt
    const receiptFacts = buildApprovalFacts(pr, [], {
      repo: "DANIELCOR/CLOUDROOM-PLUGINS",
      sandboxGateReceipt: passingReceipt,
      hasCloudroomBootstrap: true,
    });
    expect(receiptFacts.ciGreen).toBe(true);
    expect(receiptFacts.gateSource).toBe("sandbox_receipt");
    expect(receiptFacts.gateSatisfied).toBe(true);
    expect(receiptFacts.sandboxGateReceipt).toEqual(passingReceipt);
    expect(receiptFacts.hasCloudroomBootstrap).toBe(true);
    expect(receiptFacts.totalChangedFiles).toBe(1);
    expect(receiptFacts.totalChangedLines).toBe(7);

    // Mismatched SHA, wrong case base branch, or wrong repo fails provenance binding
    for (const [receiptOverride, repoOpt] of [
      [{ commit: OTHER_SHA }, "danielcor/cloudroom-plugins"],
      [{ base: "DEV" }, "danielcor/cloudroom-plugins"],
      [{ repo: "other/repo" }, "danielcor/cloudroom-plugins"],
    ] as const) {
      const rejected = buildApprovalFacts(pr, [], {
        repo: repoOpt,
        sandboxGateReceipt: makeReceipt(receiptOverride),
      });
      expect(rejected.ciGreen).toBe(false);
      expect(rejected.gateSource).toBe("none");
      expect(rejected.sandboxGateReceipt).toBeNull();
    }

    // Failing or pending GitHub check is never overridden by a valid receipt
    const checks: GateCheckRun[] = [{ status: "completed", conclusion: "failure" }];
    const checkBlocked = buildApprovalFacts(pr, checks, {
      repo: "danielcor/cloudroom-plugins",
      sandboxGateReceipt: passingReceipt,
    });
    expect(checkBlocked.ciGreen).toBe(false);
    expect(checkBlocked.failingChecks).toBe(1);
    expect(checkBlocked.sandboxGateReceipt).toBeNull();

    // Protected files and collision labels are extracted deterministically
    const sensitivePr = makePr({
      labels: ["triage", "\u200bClaude-Ship-Active"],
      collisionLabels: ["claude-pr-steward-v1", "claude-ship-active"],
      changedFiles: [
        { path: ".github/workflows/ci.yml", additions: 1, deletions: 0 },
        { path: "config/.env.production", additions: 1, deletions: 0 },
        { path: "src/\u200b.env", additions: 1, deletions: 0 },
      ],
    });
    const sensitiveFacts = buildApprovalFacts(sensitivePr, [{ status: "completed", conclusion: "success" }]);
    expect(sensitiveFacts.ciGreen).toBe(true);
    expect(sensitiveFacts.gateSource).toBe("github_checks");
    expect(sensitiveFacts.touchedNeverEditPaths).toEqual([
      ".github/workflows/ci.yml",
      "config/.env.production",
      "src/\u200b.env",
    ]);
    expect(sensitiveFacts.collisionLabels).toEqual(["claude-pr-steward-v1", "claude-ship-active"]);

    // S2: Renames evaluate BOTH endpoints while counting as 1 file and 1 line-total entry
    const protectedRenameFacts = buildApprovalFacts(
      makePr({
        changedFiles: [
          {
            path: "docs/guide.md",
            previousPath: ".github/workflows/ci.yml",
            additions: 2,
            deletions: 1,
          },
        ],
      }),
      [],
    );
    expect(protectedRenameFacts.totalChangedFiles).toBe(1);
    expect(protectedRenameFacts.totalChangedLines).toBe(3);
    expect(protectedRenameFacts.changedPaths).toEqual(["docs/guide.md", ".github/workflows/ci.yml"]);
    expect(protectedRenameFacts.touchedNeverEditPaths).toEqual([".github/workflows/ci.yml"]);
    expect(evaluateDeterministicWhen({ all_paths_match: ["docs/**"] }, protectedRenameFacts).matched).toBe(false);
    expect(evaluateDeterministicWhen({ no_path_matches: [".github/**"] }, protectedRenameFacts).matched).toBe(false);
    expect(evaluateDeterministicWhen({ no_never_edit_paths: true }, protectedRenameFacts).matched).toBe(false);

    const pureDocsRenameFacts = buildApprovalFacts(
      makePr({
        changedFiles: [{ path: "docs/new.md", previousPath: "docs/old.md", additions: 1, deletions: 1 }],
      }),
      [],
    );
    expect(pureDocsRenameFacts.totalChangedFiles).toBe(1);
    expect(pureDocsRenameFacts.totalChangedLines).toBe(2);
    expect(
      evaluateDeterministicWhen({ all_paths_match: ["docs/**"], max_changed_files: 1 }, pureDocsRenameFacts),
    ).toEqual({ matched: true, failedReasons: [] });

    // S8: Explicit empty string `previousPath: ""` is malformed and fails closed (`null` / omitted remain absent)
    const emptyPreviousFacts = buildApprovalFacts(
      makePr({
        changedFiles: [{ path: "docs/guide.md", previousPath: "", additions: 1, deletions: 0 }],
      }),
      [],
    );
    expect(emptyPreviousFacts.totalChangedFiles).toBe(1);
    expect(emptyPreviousFacts.changedPaths).toEqual(["docs/guide.md", ""]);
    expect(evaluateDeterministicWhen({ all_paths_match: ["docs/**"] }, emptyPreviousFacts)).toEqual({
      matched: false,
      failedReasons: ["all_paths_match: (empty path) outside allowed globs"],
    });
    expect(evaluateDeterministicWhen({ no_path_matches: ["src/**"] }, emptyPreviousFacts)).toEqual({
      matched: false,
      failedReasons: ["no_path_matches: excluded or unsafe file(s) touched ((empty path))"],
    });
    const nullPreviousFacts = buildApprovalFacts(
      makePr({
        changedFiles: [{ path: "docs/guide.md", previousPath: null, additions: 1, deletions: 0 }],
      }),
      [],
    );
    expect(
      evaluateDeterministicWhen({ all_paths_match: ["docs/**"], no_path_matches: ["src/**"] }, nullPreviousFacts),
    ).toEqual({ matched: true, failedReasons: [] });

    // Negative or non-safe-integer line counts fail closed to Infinity
    for (const badDiff of [
      { path: "docs/a.md", additions: -1, deletions: 0 },
      { path: "docs/a.md", additions: Number.NaN, deletions: 1 },
      { path: "docs/a.md", additions: 1.5, deletions: 0 },
    ]) {
      const badLineFacts = buildApprovalFacts(makePr({ changedFiles: [badDiff] }), []);
      expect(badLineFacts.totalChangedLines).toBe(Number.POSITIVE_INFINITY);
      const res = evaluateDeterministicWhen({ max_changed_lines: 100 }, badLineFacts);
      expect(res.matched).toBe(false);
      expect(res.failedReasons[0]).toContain("max_changed_lines");
    }
  });

  it("evaluates all deterministic `when` predicates cleanly and fails closed on unsafe paths or mismatched cases", () => {
    const receiptFacts = buildApprovalFacts(
      makePr({
        labels: ["Docs", "ready\u200b-for-bot"],
        changedFiles: [
          { path: "docs/a.md", additions: 3, deletions: 1 },
          { path: "docs/sub/b.md", additions: 2, deletions: 0 },
        ],
      }),
      [],
      { sandboxGateReceipt: makeReceipt() },
    );

    expect(
      evaluateDeterministicWhen(
        {
          all_paths_match: ["docs/**/*.md"],
          any_path_matches: ["docs/sub/*.md"],
          no_path_matches: ["src/**"],
          max_changed_files: 2,
          max_changed_lines: 6,
          base_branches: ["dev"],
          authors: ["alice"],
          author_associations: ["MEMBER"],
          labels_include: ["docs", "ready-for-bot"],
          labels_exclude: ["do-not-merge"],
          is_draft: false,
          ci_green: true,
          gate_receipt_pass: true,
          no_never_edit_paths: true,
        },
        receiptFacts,
      ),
    ).toEqual({ matched: true, failedReasons: [] });

    // Empty changedFiles fails all_paths_match; base_branches is strictly case-sensitive
    const emptyFacts = buildApprovalFacts(makePr({ changedFiles: [] }), []);
    expect(evaluateDeterministicWhen({ all_paths_match: ["docs/**"] }, emptyFacts).matched).toBe(false);
    expect(evaluateDeterministicWhen({ base_branches: ["DEV"] }, receiptFacts).matched).toBe(false);

    // Unmatched individual predicates report explicit reasons
    const failingChecksFacts = buildApprovalFacts(
      makePr({
        isDraft: true,
        authorLogin: "Mallory",
        authorAssociation: "NONE",
        labels: ["do-not-merge"],
        changedFiles: [{ path: "src/app.ts", additions: 10, deletions: 5 }],
      }),
      [{ status: "completed", conclusion: "failure" }],
    );
    const multiFail = evaluateDeterministicWhen(
      {
        all_paths_match: ["docs/**"],
        any_path_matches: ["docs/*.md"],
        no_path_matches: ["src/**"],
        max_changed_files: 0,
        max_changed_lines: 5,
        base_branches: ["main"],
        authors: ["alice"],
        author_associations: ["OWNER"],
        labels_include: ["approved"],
        labels_exclude: ["DO-NOT-MERGE"],
        is_draft: false,
        ci_green: true,
        gate_receipt_pass: true,
      },
      failingChecksFacts,
    );
    expect(multiFail.matched).toBe(false);
    expect(multiFail.failedReasons.length).toBe(13);

    // `no_path_matches` also fails closed on backslashes (S1), raw `..`/surrogates/invisibles (S3), Unicode `?` (S4), and budget-exceeded patterns (S5)
    for (const unsafePath of [
      "../secret.txt",
      "docs/../notes.md",
      "/etc/passwd",
      "docs\\guide.md",
      "docs/a\u200b.md",
      "docs/\ud800.md",
      "docs/\udc00.md",
    ]) {
      const unsafeFacts = buildApprovalFacts(
        makePr({ changedFiles: [{ path: unsafePath, additions: 1, deletions: 0 }] }),
        [],
      );
      const res = evaluateDeterministicWhen({ no_path_matches: ["src/**"] }, unsafeFacts);
      expect(res.matched).toBe(false);
      expect(res.failedReasons[0]).toContain("no_path_matches");
    }

    expect(
      evaluateDeterministicWhen(
        { no_path_matches: ["docs/?.md"] },
        buildApprovalFacts(makePr({ changedFiles: [{ path: "docs/🌿.md", additions: 1, deletions: 0 }] }), []),
      ).matched,
    ).toBe(false);

    expect(
      evaluateDeterministicWhen(
        { no_path_matches: ["**/".repeat(400) + "x"] },
        buildApprovalFacts(makePr({ changedFiles: [{ path: "a/".repeat(400) + "x", additions: 1, deletions: 0 }] }), []),
      ).matched,
    ).toBe(false);

    // Backslash path rejected on positive predicate too (S1)
    expect(
      evaluateDeterministicWhen(
        { all_paths_match: ["docs/*.md"] },
        buildApprovalFacts(makePr({ changedFiles: [{ path: "docs\\guide.md", additions: 1, deletions: 0 }] }), []),
      ).matched,
    ).toBe(false);

    // S6: `no_never_edit_paths` compares actual boolean strictly (`false` requires protected path touched; `true` forbids it)
    const docsOnlyFacts = buildApprovalFacts(
      makePr({ changedFiles: [{ path: "docs/guide.md", additions: 1, deletions: 0 }] }),
      [],
    );
    const envFacts = buildApprovalFacts(
      makePr({ changedFiles: [{ path: ".env.local", additions: 1, deletions: 0 }] }),
      [],
    );
    expect(evaluateDeterministicWhen({ no_never_edit_paths: true }, envFacts)).toEqual({
      matched: false,
      failedReasons: ["no_never_edit_paths: protected/secret files touched (.env.local)"],
    });
    expect(evaluateDeterministicWhen({ no_never_edit_paths: false }, docsOnlyFacts)).toEqual({
      matched: false,
      failedReasons: ["no_never_edit_paths: expected protected/secret file(s) to be touched, got none"],
    });
    expect(evaluateDeterministicWhen({ no_never_edit_paths: false }, envFacts)).toEqual({
      matched: true,
      failedReasons: [],
    });

    // S7: Cumulative shared rule glob budget fails closed on 1,000-file × 100-glob parser-validated rule
    expect(MAX_RULE_GLOB_WORK_STEPS).toBe(250_000);
    const exclusionGlobs = Array.from({ length: 100 }, (_, i) => `pkg-${i}/**/item-*-*.ts`);
    const policyYaml = [
      "version: 1",
      "default_action: comment",
      "rules:",
      "  - id: cumul-budget",
      "    when:",
      "      no_path_matches:",
      ...exclusionGlobs.map((g) => `        - "${g}"`),
      "    action: approve",
      "    seats: 0",
    ].join("\n");
    const parsedPolicy = parseApprovalsPolicy(policyYaml);
    const parsedGlobs = parsedPolicy.rules[0]!.when.no_path_matches!;
    expect(parsedGlobs).toHaveLength(100);

    const manyFiles = Array.from({ length: 1000 }, (_, j) => ({
      path: `src/dir/file-${j}-padding-segment.ts`,
      additions: 1,
      deletions: 0,
    }));
    const largePrFacts = buildApprovalFacts(makePr({ changedFiles: manyFiles }), []);

    const noPathBudgetRes = evaluateDeterministicWhen({ no_path_matches: parsedGlobs }, largePrFacts);
    expect(noPathBudgetRes).toEqual({
      matched: false,
      failedReasons: ["no_path_matches: glob evaluation work budget exceeded"],
    });

    const allPathBudgetRes = evaluateDeterministicWhen({ all_paths_match: parsedGlobs }, largePrFacts);
    expect(allPathBudgetRes).toEqual({
      matched: false,
      failedReasons: ["all_paths_match: glob evaluation work budget exceeded"],
    });

    const anyPathBudgetRes = evaluateDeterministicWhen({ any_path_matches: parsedGlobs }, largePrFacts);
    expect(anyPathBudgetRes).toEqual({
      matched: false,
      failedReasons: ["any_path_matches: glob evaluation work budget exceeded"],
    });

    // S9: Separate predicates pass under MAX_RULE_GLOB_WORK_STEPS while combined rule exhausts shared budget
    const sharedNoGlobs = parseApprovalsPolicy(
      [
        "version: 1",
        "rules:",
        "  - id: s9-no",
        "    when:",
        "      no_path_matches:",
        ...Array.from({ length: 100 }, (_, i) => `        - "pkg-${String(i).padStart(2, "0")}/**/item-*-*.ts"`),
        "    action: approve",
        "    seats: 0",
      ].join("\n"),
    ).rules[0]!.when.no_path_matches!;
    const sharedAllGlobs = parseApprovalsPolicy(
      [
        "version: 1",
        "rules:",
        "  - id: s9-all",
        "    when:",
        "      all_paths_match:",
        ...Array.from({ length: 99 }, (_, i) => `        - "pkg-${String(i).padStart(2, "0")}/**/item-*-*.ts"`),
        '        - "src/**/*.ts"',
        "    action: approve",
        "    seats: 0",
      ].join("\n"),
    ).rules[0]!.when.all_paths_match!;
    const mediumFacts = buildApprovalFacts(
      makePr({
        changedFiles: Array.from({ length: 60 }, (_, j) => ({
          path: `src/dir/file-${j}.ts`,
          additions: 1,
          deletions: 0,
        })),
      }),
      [],
    );
    expect(evaluateDeterministicWhen({ all_paths_match: sharedAllGlobs }, mediumFacts)).toEqual({
      matched: true,
      failedReasons: [],
    });
    expect(evaluateDeterministicWhen({ no_path_matches: sharedNoGlobs }, mediumFacts)).toEqual({
      matched: true,
      failedReasons: [],
    });
    expect(
      evaluateDeterministicWhen(
        { all_paths_match: sharedAllGlobs, no_path_matches: sharedNoGlobs },
        mediumFacts,
      ),
    ).toEqual({
      matched: false,
      failedReasons: ["no_path_matches: glob evaluation work budget exceeded"],
    });

    expect(
      evaluateDeterministicWhenDetailed({ no_path_matches: parsedGlobs }, largePrFacts),
    ).toEqual({
      matched: false,
      indeterminate: true,
      indeterminateCode: "glob_budget_exceeded",
      failedReasons: ["no_path_matches: glob evaluation work budget exceeded"],
    });
    expect(
      evaluateDeterministicWhenDetailed({ no_path_matches: ["src/**"] }, mediumFacts),
    ).toEqual({
      matched: false,
      indeterminate: false,
      indeterminateCode: null,
      failedReasons: ["no_path_matches: excluded or unsafe file(s) touched (src/dir/file-0.ts, src/dir/file-1.ts, src/dir/file-2.ts)"],
    });
    const backslashFacts = buildApprovalFacts(
      makePr({ changedFiles: [{ path: "src\\secret.ts", additions: 1, deletions: 0 }] }),
      [],
    );
    expect(
      evaluateDeterministicWhenDetailed({ any_path_matches: ["src/**"] }, backslashFacts),
    ).toEqual({
      matched: false,
      indeterminate: true,
      indeterminateCode: "invalid_path",
      failedReasons: ["any_path_matches: no changed file matched"],
    });
    expect(
      evaluateDeterministicWhenDetailed({ all_paths_match: ["docs/**"] }, backslashFacts),
    ).toEqual({
      matched: false,
      indeterminate: true,
      indeterminateCode: "invalid_path",
      failedReasons: ["all_paths_match: src\\secret.ts outside allowed globs"],
    });
    expect(
      evaluateDeterministicWhenDetailed({ no_path_matches: ["src/**"] }, backslashFacts),
    ).toEqual({
      matched: false,
      indeterminate: true,
      indeterminateCode: "invalid_path",
      failedReasons: ["no_path_matches: excluded or unsafe file(s) touched (src\\secret.ts)"],
    });
  });
});

describe("deterministic path intake hardening", () => {
  it("fails closed on invalid paths without path predicates", () => {
    const facts = buildApprovalFacts(
      makePr({ changedFiles: [{ path: "src\\secret.ts", additions: 1, deletions: 0 }] }),
      [],
    );
    expect(evaluateDeterministicWhenDetailed({ is_draft: false }, facts)).toMatchObject({
      matched: false,
      indeterminate: true,
      indeterminateCode: "invalid_path",
    });
  });
});

describe("deterministic malformed path diagnostics", () => {
  it("returns invalid_path with empty-path diagnostics for non-string runtime paths", () => {
    const facts = buildApprovalFacts(
      makePr({ changedFiles: [{ path: null as never, additions: 1, deletions: 0 }] }),
      [],
    );
    expect(facts.changedPaths).toEqual([""]);
    const cases = [
      {
        when: { all_paths_match: ["docs/**"] },
        failedReasons: ["all_paths_match: (empty path) outside allowed globs"],
      },
      {
        when: { no_path_matches: ["src/**"] },
        failedReasons: ["no_path_matches: excluded or unsafe file(s) touched ((empty path))"],
      },
    ];
    for (const { when, failedReasons } of cases) {
      expect(evaluateDeterministicWhenDetailed(when, facts)).toEqual({
        matched: false,
        indeterminate: true,
        indeterminateCode: "invalid_path",
        failedReasons,
      });
    }
  });
});

describe("deterministic diagnostic compatibility", () => {
  it("distinguishes invalid globs before matching", () => {
    expect(
      evaluateDeterministicWhenDetailed({ any_path_matches: ["/src/**"] }, buildApprovalFacts(makePr(), [])),
    ).toMatchObject({ indeterminate: true, indeterminateCode: "deterministic_error" });
  });
});

describe("deterministic error precedence", () => {
  it("rejects invalid patterns before valid matches or empty path lists", () => {
    expect(
      evaluateDeterministicWhenDetailed(
        { any_path_matches: ["src/**", "/bad/**"] },
        buildApprovalFacts(makePr({ changedFiles: [{ path: "src/a.ts", additions: 1, deletions: 0 }] }), []),
      ),
    ).toMatchObject({ matched: false, indeterminateCode: "deterministic_error" });
    expect(
      evaluateDeterministicWhenDetailed(
        { any_path_matches: ["src/**"] },
        buildApprovalFacts(
          makePr({
            changedFiles: [
              { path: "src/a.ts", additions: 1, deletions: 0 },
              { path: "src\\secret.ts", additions: 1, deletions: 0 },
            ],
          }),
          [],
        ),
      ),
    ).toMatchObject({ matched: false, indeterminateCode: "invalid_path" });
    expect(
      evaluateDeterministicWhenDetailed(
        { no_path_matches: ["/bad/**"] },
        buildApprovalFacts(makePr({ changedFiles: [] }), []),
      ),
    ).toMatchObject({ matched: false, indeterminateCode: "deterministic_error" });
  });

  it("preserves glob budget failure over later path errors", () => {
    const longPath = "a".repeat(1000);
    const facts = buildApprovalFacts(
      makePr({
        changedFiles: [
          { path: longPath, additions: 1, deletions: 0 },
          { path: "src\\secret.ts", additions: 1, deletions: 0 },
        ],
      }),
      [],
    );
    expect(
      evaluateDeterministicWhenDetailed(
        { all_paths_match: ["*".repeat(1000)], any_path_matches: ["docs/**"] },
        facts,
      ),
    ).toMatchObject({
      indeterminate: true,
      indeterminateCode: "glob_budget_exceeded",
      failedReasons: [
        "all_paths_match: glob evaluation work budget exceeded",
        "any_path_matches: no changed file matched",
      ],
    });
  });
});
