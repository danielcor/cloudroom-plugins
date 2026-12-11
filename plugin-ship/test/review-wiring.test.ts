import Database from "better-sqlite3";
import { describe, expect, it, vi } from "vitest";
import { MIGRATIONS } from "../src/db.js";
import { inspectReviewContextAt, type InspectedReviewContext } from "../src/review/host-inspect.js";
import { runShipReview } from "../src/review/runner.js";
import { ReviewRunStore } from "../src/store/review-runs.js";

const HEAD_SHA = "a".repeat(40);
const BASE_SHA = "b".repeat(40);

function createMemoryReviewStore(): ReviewRunStore {
  const db = new Database(":memory:");
  for (const sql of MIGRATIONS) {
    db.exec(sql);
  }
  return new ReviewRunStore(db as unknown as ConstructorParameters<typeof ReviewRunStore>[0]);
}

function makeReviewContext(overrides: Partial<InspectedReviewContext> = {}): InspectedReviewContext {
  return {
    repo: "owner/repo",
    prNumber: 12,
    title: "Add feature",
    headBranch: "feat/add",
    baseBranch: "main",
    headSha: HEAD_SHA,
    baseSha: BASE_SHA,
    diffText: "diff --git a/src/a.ts b/src/a.ts\n+export const x = 1;\n",
    ...overrides,
  };
}

describe("inspectReviewContextAt", () => {
  it("rejects mismatched --repo vs git remote URL before calling gh", async () => {
    const gitExec = vi.fn(async (_cwd: string, args: readonly string[]) => {
      if (args[0] === "remote" && args[1] === "get-url") {
        return { code: 0, stdout: "https://github.com/other/repo.git\n", stderr: "" };
      }
      return { code: 1, stdout: "", stderr: "unexpected git" };
    });
    const ghExec = vi.fn();

    await expect(
      inspectReviewContextAt({ root: "/repo", prNumber: 12, repo: "owner/repo" }, { gitExec, ghExec }),
    ).rejects.toThrow(/does not match requested repo/u);
    expect(ghExec).not.toHaveBeenCalled();
  });

  it("aborts fail-closed when PR head or base mutates during diff collection", async () => {
    const gitExec = vi.fn(async () => ({ code: 0, stdout: "https://github.com/owner/repo.git\n", stderr: "" }));
    let prCalls = 0;
    const ghExec = vi.fn(async (_cwd: string, args: readonly string[]) => {
      expect(args).toContain("--hostname=github.com");
      if (args.includes("Accept: application/vnd.github.v3.diff")) {
        expect(args).toContain(`repos/owner/repo/compare/${BASE_SHA}...${HEAD_SHA}`);
        return { code: 0, stdout: "diff --git a/a.ts b/a.ts\n+1\n", stderr: "" };
      }
      prCalls += 1;
      return {
        code: 0,
        stdout: JSON.stringify({
          title: "Add feature",
          head: { ref: "feat/add", sha: prCalls === 1 ? HEAD_SHA : "c".repeat(40) },
          base: { ref: "main", sha: BASE_SHA },
        }),
        stderr: "",
      };
    });

    await expect(
      inspectReviewContextAt({ root: "/repo", prNumber: 12, repo: "owner/repo" }, { gitExec, ghExec }),
    ).rejects.toThrow(/mutated during diff collection/u);
  });
});

describe("runShipReview", () => {
  it("supports dry-run without persisting a review run and audits baseSha", async () => {
    const store = createMemoryReviewStore();
    const auditEntries: Array<{ detail?: Record<string, unknown> }> = [];
    const result = await runShipReview(
      {
        hostId: "host_1",
        root: "/repo",
        prNumber: 12,
        dryRun: true,
        nowMs: () => 1_700_000_000_000,
      },
      {
        defaultReviewMode: "triad",
        resolveRepoConfig: () => ({ reviewMode: "single" }),
        inspectReviewContext: async () => makeReviewContext(),
        reviewRunStore: store,
        appendAudit: (entry) => {
          auditEntries.push(entry);
          return auditEntries.length;
        },
      },
    );

    expect(result.dryRun).toBe(true);
    expect(result.mode).toBe("single");
    expect(result.review).toBeNull();
    expect(result.runRecord).toBeNull();
    expect(store.listReviewRuns()).toHaveLength(0);
    expect(auditEntries[0]?.detail?.baseSha).toBe(BASE_SHA);
  });

  it("aborts without persisting when signal is cancelled during execution", async () => {
    const store = createMemoryReviewStore();
    const controller = new AbortController();

    await expect(
      runShipReview(
        {
          hostId: "host_1",
          root: "/repo",
          prNumber: 12,
          mode: "single",
          dryRun: false,
          signal: controller.signal,
        },
        {
          defaultReviewMode: "single",
          inspectReviewContext: async () => makeReviewContext(),
          seats: [
            {
              seatName: "main",
              routeId: "codex-sol",
              providerId: "codex",
              model: "gpt-6.2-sol",
              family: "openai",
              reasoningLevel: "high",
              hostId: "host_1",
              isCloud: false,
              source: "dispatch",
            },
          ],
          executor: async () => {
            controller.abort();
            return {
              ok: true,
              replyText: `HEAD: ${HEAD_SHA}\nCONTEXT: diff-only\nVERDICT: APPROVE\nSCORE: 10/10`,
              error: null,
              threadId: "thr_1",
              environmentId: "env_1",
            };
          },
          reviewRunStore: store,
        },
      ),
    ).rejects.toThrow(/Review cancelled/u);
    expect(store.listReviewRuns()).toHaveLength(0);
  });

  it("fails closed when no seat executor is configured for non-dry-run", async () => {
    const store = createMemoryReviewStore();
    await expect(
      runShipReview(
        {
          hostId: "host_1",
          root: "/repo",
          prNumber: 12,
          dryRun: false,
        },
        {
          defaultReviewMode: "single",
          inspectReviewContext: async () => makeReviewContext(),
          reviewRunStore: store,
        },
      ),
    ).rejects.toThrow(/Review execution is not configured/u);
  });

  it("rejects sol-loop mode for direct execution so it cannot mislabel a single review", async () => {
    const store = createMemoryReviewStore();
    await expect(
      runShipReview(
        {
          hostId: "host_1",
          root: "/repo",
          prNumber: 12,
          mode: "sol-loop",
          dryRun: false,
        },
        {
          defaultReviewMode: "triad",
          inspectReviewContext: async () => makeReviewContext(),
          seats: [
            {
              seatName: "main",
              routeId: "codex-sol",
              providerId: "codex",
              model: "gpt-6.2-sol",
              family: "openai",
              reasoningLevel: "high",
              hostId: "host_1",
              isCloud: false,
              source: "dispatch",
            },
          ],
          executor: async () => ({
            ok: true,
            replyText: `HEAD: ${HEAD_SHA}\nCONTEXT: diff-only\nVERDICT: APPROVE\nSCORE: 10/10`,
            error: null,
            threadId: "thr_1",
            environmentId: "env_1",
          }),
          reviewRunStore: store,
        },
      ),
    ).rejects.toThrow(/sol-loop.*not yet implemented/u);
    expect(store.listReviewRuns()).toHaveLength(0);
  });

  it("persists review run (including baseSha) and findings, and normalizes repo casing on lookup", async () => {
    const store = createMemoryReviewStore();
    const auditEntries: unknown[] = [];

    const result = await runShipReview(
      {
        hostId: "host_1",
        root: "/repo",
        prNumber: 12,
        mode: "single",
        dryRun: false,
        nowMs: () => 1_700_000_000_000,
      },
      {
        defaultReviewMode: "triad",
        inspectReviewContext: async () => makeReviewContext({ repo: "Owner/Repo" }),
        seats: [
          {
            seatName: "main",
            routeId: "codex-sol",
            providerId: "codex",
            model: "gpt-6.2-sol",
            family: "openai",
            reasoningLevel: "high",
            hostId: "host_1",
            isCloud: false,
            source: "dispatch",
          },
        ],
        executor: async () => ({
          ok: true,
          replyText: [
            `HEAD: ${HEAD_SHA}`,
            "CONTEXT: diff-only",
            "VERDICT: CHANGES",
            "SCORE: 6/10",
            'F1 [MAJOR] "src/a.ts":1 Missing input validation. Evidence: exported helper unchecked. Fix: validate input.',
          ].join("\n"),
          error: null,
          threadId: "thr_1",
          environmentId: "env_1",
        }),
        reviewRunStore: store,
        appendAudit: (entry) => {
          auditEntries.push(entry);
          return auditEntries.length;
        },
        generateRunId: () => "rev_test_1",
      },
    );

    expect(result.review?.verdict).toBe("CHANGES");
    expect(result.findings).toHaveLength(1);
    expect(result.runRecord?.id).toBe("rev_test_1");
    expect(result.runRecord?.baseSha).toBe(BASE_SHA);
    expect(store.listReviewRuns({ repo: "owner/repo", prNumber: 12 })).toHaveLength(1);
    expect(store.listReviewFindings("rev_test_1")).toHaveLength(1);
    expect(auditEntries).toHaveLength(1);
  });
});
