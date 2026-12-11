import Database from "better-sqlite3";
import { describe, expect, it, vi } from "vitest";
import { fetchPrCheckRunsAt, inspectApprovalsContextAt } from "../src/approvals/host-inspect.js";
import { runApprovalsCheck, type InspectedApprovalsContext } from "../src/approvals/runner.js";
import { MIGRATIONS } from "../src/db.js";
import { ApprovalRunStore } from "../src/store/approval-runs.js";

const HEAD_SHA = "a".repeat(40);
const BASE_SHA = "b".repeat(40);

const SAMPLE_POLICY = `version: 1
mode: enforce
default_action: comment
rules:
  - id: docs-fast-track
    when:
      all_paths_match:
        - "docs/**"
      ci_green: true
    action: approve
    seats: 0
`;

function createMemoryStore(): ApprovalRunStore {
  const db = new Database(":memory:");
  for (const sql of MIGRATIONS) {
    db.exec(sql);
  }
  return new ApprovalRunStore(db as unknown as ConstructorParameters<typeof ApprovalRunStore>[0]);
}

function makeContext(overrides: Partial<InspectedApprovalsContext> = {}): InspectedApprovalsContext {
  return {
    repo: "owner/repo",
    defaultBranch: "main",
    baseSha: BASE_SHA,
    policyRaw: SAMPLE_POLICY,
    classifiers: [],
    pr: {
      number: 42,
      title: "Update docs",
      headBranch: "docs/update",
      headSha: HEAD_SHA,
      baseBranch: "dev",
      isDraft: false,
      authorLogin: "alice",
      authorAssociation: "COLLABORATOR",
      labels: [],
      changedFiles: [{ path: "docs/readme.md", additions: 5, deletions: 1 }],
    },
    checkRuns: [{ status: "completed", conclusion: "success" }],
    ...overrides,
  };
}

describe("runApprovalsCheck", () => {
  it("evaluates dry-run without persisting a run or posting to GitHub", async () => {
    const store = createMemoryStore();
    const postCommitStatus = vi.fn();
    const submitReview = vi.fn();
    const mergePullRequest = vi.fn();

    const result = await runApprovalsCheck(
      {
        hostId: "host_1",
        root: "/repo",
        prNumber: 42,
        dryRun: true,
        post: true,
        automerge: true,
        nowMs: () => 1_700_000_000_000,
      },
      {
        resolveRepoConfig: () => ({ approvalsMode: "enforce", allowDevAutomerge: true }),
        inspectApprovalsContext: async () => makeContext(),
        loadCheckRuns: async () => [{ status: "completed", conclusion: "success" }],
        mergePullRequest,
        scanOutboundForLocalSecrets: async () => ({ ok: true, matchedSource: null }),
        botClient: { postCommitStatus, submitReview },
        approvalRunStore: store,
      },
    );

    expect(result.dryRun).toBe(true);
    expect(result.decision.verdict).toBe("approve");
    expect(result.decision.matchedRuleIds).toEqual(["docs-fast-track"]);
    expect(result.report).toBeNull();
    expect(result.runRecord).toBeNull();
    expect(result.automerge.merged).toBe(false);
    expect(postCommitStatus).not.toHaveBeenCalled();
    expect(submitReview).not.toHaveBeenCalled();
    expect(mergePullRequest).not.toHaveBeenCalled();
    expect(store.listApprovalRuns()).toHaveLength(0);
  });

  it("persists run, posts status+review, and auto-merges dev PR when enforce + allowDevAutomerge", async () => {
    const store = createMemoryStore();
    const postCommitStatus = vi.fn().mockResolvedValue({ id: 101 });
    const submitReview = vi.fn().mockResolvedValue({ id: 202 });
    const mergePullRequest = vi.fn().mockResolvedValue({ merged: true, error: null });
    const auditEntries: unknown[] = [];

    const result = await runApprovalsCheck(
      {
        hostId: "host_1",
        root: "/repo",
        prNumber: 42,
        dryRun: false,
        post: true,
        automerge: true,
        nowMs: () => 1_700_000_000_000,
      },
      {
        resolveRepoConfig: () => ({ approvalsMode: "enforce", allowDevAutomerge: true }),
        inspectApprovalsContext: async () => makeContext(),
        loadCheckRuns: async () => [{ status: "completed", conclusion: "success" }],
        mergePullRequest,
        scanOutboundForLocalSecrets: async () => ({ ok: true, matchedSource: null }),
        botClient: { postCommitStatus, submitReview },
        approvalRunStore: store,
        appendAudit: (entry) => {
          auditEntries.push(entry);
          return auditEntries.length;
        },
        generateRunId: () => "apr_test_1",
      },
    );

    expect(result.decision.verdict).toBe("approve");
    expect(result.report?.statusPosted).toBe(true);
    expect(result.report?.reviewPosted).toBe(true);
    expect(result.automerge).toEqual({
      requested: true,
      allowed: true,
      merged: true,
      reason: null,
    });
    expect(mergePullRequest).toHaveBeenCalledTimes(1);
    expect(result.runRecord?.id).toBe("apr_test_1");
    expect(store.listApprovalRuns({ repo: "owner/repo", prNumber: 42 })).toHaveLength(1);
    expect(auditEntries).toHaveLength(1);
  });

  it("blocks auto-merge on main branch even when allowDevAutomerge and enforce are enabled", async () => {
    const store = createMemoryStore();
    const mergePullRequest = vi.fn();

    const result = await runApprovalsCheck(
      {
        hostId: "host_1",
        root: "/repo",
        prNumber: 42,
        dryRun: false,
        post: false,
        automerge: true,
        nowMs: () => 1_700_000_000_000,
      },
      {
        resolveRepoConfig: () => ({ approvalsMode: "enforce", allowDevAutomerge: true }),
        inspectApprovalsContext: async () =>
          makeContext({
            pr: {
              ...makeContext().pr,
              baseBranch: "main",
            },
          }),
        loadCheckRuns: async () => [{ status: "completed", conclusion: "success" }],
        mergePullRequest,
        scanOutboundForLocalSecrets: async () => ({ ok: true, matchedSource: null }),
        botClient: null,
        approvalRunStore: store,
      },
    );

    expect(result.automerge.allowed).toBe(false);
    expect(result.automerge.merged).toBe(false);
    expect(mergePullRequest).not.toHaveBeenCalled();
  });

  it("does not match docs-only rule when a file is renamed out of a protected path", async () => {
    const store = createMemoryStore();
    const result = await runApprovalsCheck(
      {
        hostId: "host_1",
        root: "/repo",
        prNumber: 42,
        dryRun: true,
        nowMs: () => 1_700_000_000_000,
      },
      {
        resolveRepoConfig: () => ({ approvalsMode: "enforce", allowDevAutomerge: false }),
        inspectApprovalsContext: async () =>
          makeContext({
            pr: {
              ...makeContext().pr,
              changedFiles: [
                {
                  path: "docs/ci.yml",
                  previousPath: ".github/workflows/ci.yml",
                  additions: 1,
                  deletions: 1,
                },
              ],
            },
          }),
        loadCheckRuns: async () => [{ status: "completed", conclusion: "success" }],
        scanOutboundForLocalSecrets: async () => ({ ok: true, matchedSource: null }),
        botClient: null,
        approvalRunStore: store,
      },
    );

    expect(result.decision.matchedRuleIds).not.toContain("docs-fast-track");
    expect(result.decision.verdict).toBe("comment");
  });

  it("fails closed on --automerge when no base-pinning merge backend is configured", async () => {
    const store = createMemoryStore();
    const result = await runApprovalsCheck(
      {
        hostId: "host_1",
        root: "/repo",
        prNumber: 42,
        dryRun: false,
        automerge: true,
        nowMs: () => 1_700_000_000_000,
      },
      {
        resolveRepoConfig: () => ({ approvalsMode: "enforce", allowDevAutomerge: true }),
        inspectApprovalsContext: async () => makeContext(),
        loadCheckRuns: async () => [{ status: "completed", conclusion: "success" }],
        scanOutboundForLocalSecrets: async () => ({ ok: true, matchedSource: null }),
        botClient: null,
        approvalRunStore: store,
      },
    );

    expect(result.automerge.allowed).toBe(false);
    expect(result.automerge.merged).toBe(false);
    expect(result.automerge.reason).toMatch(/disabled/i);
  });

  it("caps reporting mode to observe when repo is enforce but canonical policy mode is observe", async () => {
    const store = createMemoryStore();
    const postCommitStatus = vi.fn().mockResolvedValue({ id: 101 });
    const submitReview = vi.fn().mockResolvedValue({ id: 202 });
    const observePolicy = SAMPLE_POLICY.replace("mode: enforce", "mode: observe");

    const result = await runApprovalsCheck(
      {
        hostId: "host_1",
        root: "/repo",
        prNumber: 42,
        dryRun: false,
        post: true,
        nowMs: () => 1_700_000_000_000,
      },
      {
        resolveRepoConfig: () => ({ approvalsMode: "enforce", allowDevAutomerge: false }),
        inspectApprovalsContext: async () => makeContext({ policyRaw: observePolicy }),
        loadCheckRuns: async () => [{ status: "completed", conclusion: "success" }],
        scanOutboundForLocalSecrets: async () => ({ ok: true, matchedSource: null }),
        botClient: { postCommitStatus, submitReview },
        approvalRunStore: store,
      },
    );

    expect(result.effectiveMode).toBe("observe");
    expect(result.report?.reviewEvent).toBe("COMMENT");
    expect(submitReview).toHaveBeenCalledWith("owner/repo", 42, expect.objectContaining({ event: "COMMENT" }));
  });

  it("explicitly rejects classifier-backed policies when no executor is configured", async () => {
    const store = createMemoryStore();
    const policyWithClassifier = `version: 1
mode: observe
default_action: comment
rules:
  - id: risk-check
    when:
      ci_green: true
    classifier:
      name: risk-cls
      expect: low
    action: approve
    seats: 0
`;
    await expect(
      runApprovalsCheck(
        {
          hostId: "host_1",
          root: "/repo",
          prNumber: 42,
          dryRun: true,
        },
        {
          inspectApprovalsContext: async () => makeContext({ policyRaw: policyWithClassifier }),
          loadCheckRuns: async () => [{ status: "completed", conclusion: "success" }],
          scanOutboundForLocalSecrets: async () => ({ ok: true, matchedSource: null }),
          botClient: null,
          approvalRunStore: store,
        },
      ),
    ).rejects.toThrow(/Classifier-backed approval rules are not yet supported/u);
  });
});

describe("fetchPrCheckRunsAt", () => {
  it("reads all paginated check-run pages including a failing check on page 2", async () => {
    const ghExec = vi.fn(async () => ({
      code: 0,
      stdout: JSON.stringify([
        { total_count: 2, check_runs: [{ id: 101, name: "lint", status: "completed", conclusion: "success" }] },
        { total_count: 2, check_runs: [{ id: 102, name: "test", status: "completed", conclusion: "failure" }] },
      ]),
      stderr: "",
    }));

    const runs = await fetchPrCheckRunsAt(
      { root: "/repo", repo: "owner/repo", headSha: HEAD_SHA },
      { ghExec },
    );

    expect(runs).toEqual([
      { name: "lint", status: "completed", conclusion: "success" },
      { name: "test", status: "completed", conclusion: "failure" },
    ]);
  });

  it("rejects incomplete paginated check-run responses", async () => {
    const ghExec = vi.fn(async () => ({
      code: 0,
      stdout: JSON.stringify([
        { total_count: 3, check_runs: [{ id: 101, name: "lint", status: "completed", conclusion: "success" }] },
      ]),
      stderr: "",
    }));

    await expect(
      fetchPrCheckRunsAt({ root: "/repo", repo: "owner/repo", headSha: HEAD_SHA }, { ghExec }),
    ).rejects.toThrow(/Incomplete GitHub check-runs/u);
  });

  it("rejects duplicate check-run IDs across pages even when row count equals total_count", async () => {
    const ghExec = vi.fn(async () => ({
      code: 0,
      stdout: JSON.stringify([
        { total_count: 2, check_runs: [{ id: 101, name: "lint", status: "completed", conclusion: "success" }] },
        { total_count: 2, check_runs: [{ id: 101, name: "lint", status: "completed", conclusion: "success" }] },
      ]),
      stderr: "",
    }));

    await expect(
      fetchPrCheckRunsAt({ root: "/repo", repo: "owner/repo", headSha: HEAD_SHA }, { ghExec }),
    ).rejects.toThrow(/Duplicate GitHub check-run id/u);
  });

  it("rejects empty [] check-run response with no page objects", async () => {
    const ghExec = vi.fn(async () => ({
      code: 0,
      stdout: "[]",
      stderr: "",
    }));

    await expect(
      fetchPrCheckRunsAt({ root: "/repo", repo: "owner/repo", headSha: HEAD_SHA }, { ghExec }),
    ).rejects.toThrow(/at least one paginated page/u);
  });
});

describe("inspectApprovalsContextAt", () => {
  it("rejects mismatched --repo vs git remote URL before fetching", async () => {
    const gitExec = vi.fn(async (_cwd: string, args: readonly string[]) => {
      if (args[0] === "remote" && args[1] === "get-url") {
        return { code: 0, stdout: "https://github.com/other/repo.git\n", stderr: "" };
      }
      return { code: 1, stdout: "", stderr: `unexpected git ${args.join(" ")}` };
    });
    const ghExec = vi.fn();

    await expect(
      inspectApprovalsContextAt(
        { root: "/repo", prNumber: 42, repo: "owner/repo" },
        { gitExec, ghExec },
      ),
    ).rejects.toThrow(/does not match requested repo/u);
    expect(ghExec).not.toHaveBeenCalled();
  });

  it("rejects symlinked .claude/approvals.yml on default branch", async () => {
    const gitExec = vi.fn(async (_cwd: string, args: readonly string[]) => {
      if (args[0] === "remote" && args[1] === "get-url") {
        return { code: 0, stdout: "https://github.com/owner/repo.git\n", stderr: "" };
      }
      if (args[0] === "fetch") return { code: 0, stdout: "", stderr: "" };
      if (args[0] === "cat-file" && args[1] === "-t") return { code: 0, stdout: "commit\n", stderr: "" };
      if (args[0] === "ls-tree") {
        return { code: 0, stdout: `120000 blob ${BASE_SHA}\t.claude/approvals.yml\0`, stderr: "" };
      }
      return { code: 1, stdout: "", stderr: `unexpected git ${args.join(" ")}` };
    });
    const ghExec = vi.fn(async (_cwd: string, args: readonly string[]) => {
      if (args[0] === "api" && args.includes("graphql")) {
        return {
          code: 0,
          stdout: JSON.stringify({
            data: {
              viewer: { login: "alice" },
              repository: {
                nameWithOwner: "owner/repo",
                isPrivate: true,
                isFork: false,
                viewerPermission: "ADMIN",
                defaultBranchRef: { name: "main" },
                parent: null,
              },
            },
          }),
          stderr: "",
        };
      }
      if (args[0] === "api" && args.includes("repos/owner/repo/git/ref/heads/main")) {
        expect(args).toContain("--hostname=github.com");
        return {
          code: 0,
          stdout: JSON.stringify({ object: { sha: BASE_SHA } }),
          stderr: "",
        };
      }
      return { code: 1, stdout: "", stderr: `unexpected gh ${args.join(" ")}` };
    });

    await expect(
      inspectApprovalsContextAt(
        { root: "/repo", prNumber: 42, repo: "owner/repo" },
        { gitExec, ghExec },
      ),
    ).rejects.toThrow(/Refused symlink/u);
  });

  it("rejects renamed file entries with missing previous_filename", async () => {
    const gitExec = vi.fn(async (_cwd: string, args: readonly string[]) => {
      if (args[0] === "remote" && args[1] === "get-url") {
        return { code: 0, stdout: "https://github.com/owner/repo.git\n", stderr: "" };
      }
      if (args[0] === "fetch") return { code: 0, stdout: "", stderr: "" };
      if (args[0] === "cat-file" && args[1] === "-t") return { code: 0, stdout: "commit\n", stderr: "" };
      if (args[0] === "ls-tree") {
        return { code: 0, stdout: `100644 blob ${BASE_SHA}\t.claude/approvals.yml\0`, stderr: "" };
      }
      if (args[0] === "cat-file" && args[1] === "blob") {
        return { code: 0, stdout: SAMPLE_POLICY, stderr: "" };
      }
      return { code: 1, stdout: "", stderr: `unexpected git ${args.join(" ")}` };
    });
    const ghExec = vi.fn(async (_cwd: string, args: readonly string[]) => {
      if (args[0] === "api" && args.includes("graphql")) {
        return {
          code: 0,
          stdout: JSON.stringify({
            data: {
              viewer: { login: "alice" },
              repository: {
                nameWithOwner: "owner/repo",
                isPrivate: true,
                isFork: false,
                viewerPermission: "ADMIN",
                defaultBranchRef: { name: "main" },
                parent: null,
              },
            },
          }),
          stderr: "",
        };
      }
      if (args[0] === "api" && args.includes("repos/owner/repo/git/ref/heads/main")) {
        return { code: 0, stdout: JSON.stringify({ object: { sha: BASE_SHA } }), stderr: "" };
      }
      if (args[0] === "api" && args.includes("repos/owner/repo/pulls/42")) {
        return {
          code: 0,
          stdout: JSON.stringify({
            title: "Rename",
            draft: false,
            changed_files: 1,
            author_association: "COLLABORATOR",
            user: { login: "alice" },
            head: { ref: "feat", sha: HEAD_SHA },
            base: { ref: "dev", sha: BASE_SHA },
            labels: [],
          }),
          stderr: "",
        };
      }
      if (args[0] === "api" && args.some((a) => a.includes("pulls/42/files"))) {
        return {
          code: 0,
          stdout: JSON.stringify([[{ filename: "docs/ci.yml", status: "renamed", additions: 1, deletions: 1 }]]),
          stderr: "",
        };
      }
      return { code: 1, stdout: "", stderr: `unexpected gh ${args.join(" ")}` };
    });

    await expect(
      inspectApprovalsContextAt(
        { root: "/repo", prNumber: 42, repo: "owner/repo" },
        { gitExec, ghExec },
      ),
    ).rejects.toThrow(/missing previous_filename/u);
  });

  it("aborts fail-closed when PR labels change during evidence collection even if SHAs do not", async () => {
    const gitExec = vi.fn(async (_cwd: string, args: readonly string[]) => {
      if (args[0] === "remote" && args[1] === "get-url") {
        return { code: 0, stdout: "https://github.com/owner/repo.git\n", stderr: "" };
      }
      if (args[0] === "fetch") return { code: 0, stdout: "", stderr: "" };
      if (args[0] === "cat-file" && args[1] === "-t") return { code: 0, stdout: "commit\n", stderr: "" };
      if (args[0] === "ls-tree") {
        return { code: 0, stdout: `100644 blob ${BASE_SHA}\t.claude/approvals.yml\0`, stderr: "" };
      }
      if (args[0] === "cat-file" && args[1] === "blob") {
        return { code: 0, stdout: SAMPLE_POLICY, stderr: "" };
      }
      return { code: 1, stdout: "", stderr: `unexpected git ${args.join(" ")}` };
    });
    let prFetchCount = 0;
    const ghExec = vi.fn(async (_cwd: string, args: readonly string[]) => {
      if (args[0] === "api" && args.includes("graphql")) {
        return {
          code: 0,
          stdout: JSON.stringify({
            data: {
              viewer: { login: "alice" },
              repository: {
                nameWithOwner: "owner/repo",
                isPrivate: true,
                isFork: false,
                viewerPermission: "ADMIN",
                defaultBranchRef: { name: "main" },
                parent: null,
              },
            },
          }),
          stderr: "",
        };
      }
      if (args[0] === "api" && args.includes("repos/owner/repo/git/ref/heads/main")) {
        return { code: 0, stdout: JSON.stringify({ object: { sha: BASE_SHA } }), stderr: "" };
      }
      if (args[0] === "api" && args.includes("repos/owner/repo/pulls/42")) {
        prFetchCount += 1;
        return {
          code: 0,
          stdout: JSON.stringify({
            title: "Docs",
            draft: false,
            changed_files: 1,
            author_association: "COLLABORATOR",
            user: { login: "alice" },
            head: { ref: "feat", sha: HEAD_SHA },
            base: { ref: "dev", sha: BASE_SHA },
            labels: prFetchCount === 1 ? [{ name: "ready-to-merge" }] : [],
          }),
          stderr: "",
        };
      }
      if (args[0] === "api" && args.some((a) => a.includes("pulls/42/files"))) {
        return {
          code: 0,
          stdout: JSON.stringify([[{ filename: "docs/a.md", status: "modified", additions: 1, deletions: 0 }]]),
          stderr: "",
        };
      }
      if (args[0] === "api" && args.some((a) => a.includes("check-runs"))) {
        return {
          code: 0,
          stdout: JSON.stringify([
            { total_count: 1, check_runs: [{ id: 1, name: "ci", status: "completed", conclusion: "success" }] },
          ]),
          stderr: "",
        };
      }
      return { code: 1, stdout: "", stderr: `unexpected gh ${args.join(" ")}` };
    });

    await expect(
      inspectApprovalsContextAt(
        { root: "/repo", prNumber: 42, repo: "owner/repo" },
        { gitExec, ghExec },
      ),
    ).rejects.toThrow(/mutated during evidence collection/u);
  });

  it("aborts fail-closed when default-branch policy tip moves during evidence collection", async () => {
    const gitExec = vi.fn(async (_cwd: string, args: readonly string[]) => {
      if (args[0] === "remote" && args[1] === "get-url") {
        return { code: 0, stdout: "https://github.com/owner/repo.git\n", stderr: "" };
      }
      if (args[0] === "fetch") return { code: 0, stdout: "", stderr: "" };
      if (args[0] === "cat-file" && args[1] === "-t") return { code: 0, stdout: "commit\n", stderr: "" };
      if (args[0] === "ls-tree") {
        return { code: 0, stdout: `100644 blob ${BASE_SHA}\t.claude/approvals.yml\0`, stderr: "" };
      }
      if (args[0] === "cat-file" && args[1] === "blob") {
        return { code: 0, stdout: SAMPLE_POLICY, stderr: "" };
      }
      return { code: 1, stdout: "", stderr: `unexpected git ${args.join(" ")}` };
    });
    let refFetchCount = 0;
    const ghExec = vi.fn(async (_cwd: string, args: readonly string[]) => {
      if (args[0] === "api" && args.includes("graphql")) {
        return {
          code: 0,
          stdout: JSON.stringify({
            data: {
              viewer: { login: "alice" },
              repository: {
                nameWithOwner: "owner/repo",
                isPrivate: true,
                isFork: false,
                viewerPermission: "ADMIN",
                defaultBranchRef: { name: "main" },
                parent: null,
              },
            },
          }),
          stderr: "",
        };
      }
      if (args[0] === "api" && args.includes("repos/owner/repo/git/ref/heads/main")) {
        refFetchCount += 1;
        return {
          code: 0,
          stdout: JSON.stringify({ object: { sha: refFetchCount === 1 ? BASE_SHA : "c".repeat(40) } }),
          stderr: "",
        };
      }
      if (args[0] === "api" && args.includes("repos/owner/repo/pulls/42")) {
        return {
          code: 0,
          stdout: JSON.stringify({
            title: "Docs",
            draft: false,
            changed_files: 1,
            author_association: "COLLABORATOR",
            user: { login: "alice" },
            head: { ref: "feat", sha: HEAD_SHA },
            base: { ref: "dev", sha: BASE_SHA },
            labels: [],
          }),
          stderr: "",
        };
      }
      if (args[0] === "api" && args.some((a) => a.includes("pulls/42/files"))) {
        return {
          code: 0,
          stdout: JSON.stringify([[{ filename: "docs/a.md", status: "modified", additions: 1, deletions: 0 }]]),
          stderr: "",
        };
      }
      if (args[0] === "api" && args.some((a) => a.includes("check-runs"))) {
        return {
          code: 0,
          stdout: JSON.stringify([
            { total_count: 1, check_runs: [{ id: 1, name: "ci", status: "completed", conclusion: "success" }] },
          ]),
          stderr: "",
        };
      }
      return { code: 1, stdout: "", stderr: `unexpected gh ${args.join(" ")}` };
    });

    await expect(
      inspectApprovalsContextAt(
        { root: "/repo", prNumber: 42, repo: "owner/repo" },
        { gitExec, ghExec },
      ),
    ).rejects.toThrow(/Default branch "main" moved during evidence collection/u);
  });
});
