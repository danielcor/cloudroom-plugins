import Database from "better-sqlite3";
import { describe, expect, it, vi } from "vitest";
import { inspectApprovalsContextAt } from "../src/approvals/host-inspect.js";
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
});

describe("inspectApprovalsContextAt", () => {
  it("rejects symlinked .claude/approvals.yml on default branch", async () => {
    const gitExec = vi.fn(async (_cwd: string, args: readonly string[]) => {
      if (args[0] === "fetch") return { code: 0, stdout: "", stderr: "" };
      if (args[0] === "rev-parse") return { code: 0, stdout: `${BASE_SHA}\n`, stderr: "" };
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
      return { code: 1, stdout: "", stderr: `unexpected gh ${args.join(" ")}` };
    });

    await expect(
      inspectApprovalsContextAt(
        { root: "/repo", prNumber: 42, repo: "owner/repo" },
        { gitExec, ghExec },
      ),
    ).rejects.toThrow(/Refused symlink/u);
  });
});
