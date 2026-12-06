import { describe, expect, it } from "vitest";
import type { WatchRecord } from "../src/contract.js";
import { normalizeWellFormedUtf16 } from "../src/ui/badge-helpers.js";
import {
  buildThreadWatchRequest,
  isStrictIdentifier,
  matchesThreadWatchRequest,
  parseThreadWatchSummary,
  threadBarRpcContract,
  threadWatchSummarySchema,
  type ThreadWatchSummary,
} from "../src/ui/thread-bar-model.js";

function makeWatch(overrides: Partial<WatchRecord> = {}): WatchRecord {
  return {
    id: "watch_123",
    projectId: "proj_1",
    hostId: "host_1",
    worktreePath: "/repo/wt",
    repo: "octocat/hello-world",
    prNumber: 42,
    headBranch: "ship/feat-bar",
    headRemote: "origin",
    baseBranch: "main",
    baseRemote: "origin",
    authorLogin: "octocat",
    state: "watching",
    lastHeadSha: "ABCDEF1234567890abcdef1234567890abcdef12",
    startedAt: 1_700_000_000_000,
    expiresAt: 1_700_500_000_000,
    lastWokeAt: 1_700_000_100_000,
    workerThreadId: "thr_1",
    stopReason: null,
    ...overrides,
  };
}

function makeSummary(overrides: Partial<ThreadWatchSummary> = {}): ThreadWatchSummary {
  return {
    watch: makeWatch(),
    latestReviewVerdict: "APPROVE",
    latestReviewScore: 9.5,
    latestApprovalVerdict: "REQUEST_CHANGES",
    ...overrides,
  };
}

describe("thread-bar-model (PR 6C-3a)", () => {
  it("normalizes valid 40- and 64-char SHAs, nullable fields, -0 scores, and strips orphan verdicts when watch is null", () => {
    const ok40 = parseThreadWatchSummary(makeSummary());
    expect(ok40).toEqual({
      watch: {
        id: "watch_123",
        projectId: "proj_1",
        workerThreadId: "thr_1",
        repo: "octocat/hello-world",
        prNumber: 42,
        headBranch: "ship/feat-bar",
        baseBranch: "main",
        state: "watching",
        shortHeadSha: "abcdef1",
      },
      latestReviewVerdict: "APPROVE",
      latestReviewScore: 9.5,
      latestApprovalVerdict: "REQUEST_CHANGES",
    });

    const ok64 = parseThreadWatchSummary(
      makeSummary({
        watch: makeWatch({
          lastHeadSha: "FEDCBA9".padEnd(64, "0"),
          projectId: null,
          workerThreadId: null,
        }),
        latestReviewVerdict: null,
        latestReviewScore: -0,
        latestApprovalVerdict: null,
      }),
    );
    expect(ok64?.watch).toMatchObject({
      projectId: null,
      workerThreadId: null,
      shortHeadSha: "fedcba9",
    });
    expect(Object.is(ok64?.latestReviewScore, 0)).toBe(true);

    const okNullSha = parseThreadWatchSummary(
      makeSummary({
        watch: makeWatch({ lastHeadSha: null }),
      }),
    );
    expect(okNullSha?.watch?.shortHeadSha).toBeNull();

    expect(
      parseThreadWatchSummary({
        watch: null,
        latestReviewVerdict: "APPROVE",
        latestReviewScore: 10,
        latestApprovalVerdict: "COMMENT",
      }),
    ).toEqual({
      watch: null,
      latestReviewVerdict: null,
      latestReviewScore: null,
      latestApprovalVerdict: null,
    });

    expect(threadBarRpcContract.getThreadWatch.output.safeParse(makeSummary()).success).toBe(true);
  });

  it("fails closed on malformed schemas, out-of-range scores (even with watch: null), unsafe IDs, invalid fields, and post-truncation blanks", () => {
    for (const badScore of [-0.1, 10.1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      const nullWatchBadScore = {
        watch: null,
        latestReviewVerdict: null,
        latestReviewScore: badScore,
        latestApprovalVerdict: null,
      };
      expect(threadWatchSummarySchema.safeParse(nullWatchBadScore).success).toBe(false);
      expect(threadBarRpcContract.getThreadWatch.output.safeParse(nullWatchBadScore).success).toBe(
        false,
      );
      expect(parseThreadWatchSummary(nullWatchBadScore)).toBeNull();
    }

    for (const bad of [
      null,
      "invalid",
      {},
      { ...makeSummary(), extra: 1 },
      makeSummary({ watch: makeWatch({ id: "" }) }),
      makeSummary({ watch: makeWatch({ id: "." }) }),
      makeSummary({ watch: makeWatch({ id: ".." }) }),
      makeSummary({ watch: makeWatch({ id: "../evil" }) }),
      makeSummary({ watch: makeWatch({ id: "sub/path" }) }),
      makeSummary({ watch: makeWatch({ id: "w 1" }) }),
      makeSummary({ watch: makeWatch({ id: "a".repeat(129) }) }),
      makeSummary({ watch: makeWatch({ projectId: "proj one" }) }),
      makeSummary({ watch: makeWatch({ projectId: "proj\u034F" }) }),
      makeSummary({ watch: makeWatch({ projectId: "\u2800" }) }),
      makeSummary({ watch: makeWatch({ workerThreadId: "thr\u200B" }) }),
      makeSummary({ watch: makeWatch({ repo: "../evil" }) }),
      makeSummary({ watch: makeWatch({ repo: "bad slug" }) }),
      makeSummary({ watch: makeWatch({ repo: "octo\uD800/repo" }) }),
      makeSummary({ watch: makeWatch({ prNumber: 0 }) }),
      makeSummary({ watch: makeWatch({ prNumber: -3 }) }),
      makeSummary({ watch: makeWatch({ prNumber: Number.MAX_SAFE_INTEGER + 1 }) }),
      makeSummary({ watch: makeWatch({ lastHeadSha: "short" }) }),
      makeSummary({ watch: makeWatch({ lastHeadSha: "g".repeat(40) }) }),
      makeSummary({ watch: makeWatch({ lastHeadSha: "a".repeat(41) }) }),
      makeSummary({ latestReviewScore: -0.1 }),
      makeSummary({ latestReviewScore: 10.1 }),
      makeSummary({ watch: makeWatch({ headBranch: "\u200B\u202E   " }) }),
      makeSummary({ watch: makeWatch({ headBranch: "\u034F" }) }),
      makeSummary({ watch: makeWatch({ baseBranch: "\u2800" }) }),
      makeSummary({ watch: makeWatch({ baseBranch: "\x00\n\t" }) }),
      makeSummary({ watch: makeWatch({ state: "\u0301" }) }),
      makeSummary({ watch: makeWatch({ state: "\u034F\uFEFF" }) }),
      makeSummary({ watch: makeWatch({ state: "\u{13441}" }) }),
      makeSummary({ watch: makeWatch({ state: "\u{13442}" }) }),
      makeSummary({ watch: makeWatch({ headBranch: "\u{13441}" }) }),
      makeSummary({ watch: makeWatch({ baseBranch: "\u{13442}" }) }),
      makeSummary({ watch: makeWatch({ headBranch: `${"\u2800".repeat(120)}X` }) }),
      makeSummary({ watch: makeWatch({ headBranch: `${"\u{13441}".repeat(120)}X` }) }),
      makeSummary({ watch: makeWatch({ baseBranch: `${"\u0301".repeat(120)}X` }) }),
      makeSummary({ watch: makeWatch({ state: `${"\u2800".repeat(32)}X` }) }),
      makeSummary({ watch: makeWatch({ state: `${"\u{13441}".repeat(32)}X` }) }),
      makeSummary({ watch: makeWatch({ state: `${"\u{13442}".repeat(32)}X` }) }),
    ]) {
      expect(parseThreadWatchSummary(bad)).toBeNull();
    }
  });

  it("sanitizes invisible/default-ignorable/control/surrogate chars, drops blank verdicts, and preserves code-point truncation", () => {
    const emojiKept = `${"b".repeat(112)}🚀tail`;
    const parsed = parseThreadWatchSummary(
      makeSummary({
        watch: makeWatch({
          headBranch: `feat/\u202E\u200B\u034F\x07${emojiKept}`,
          baseBranch: `\uD800\u200B\uDC00main\u{E0041}`,
          state: "  ready\u034F\nnow ",
        }),
        latestReviewVerdict: "\u034F\u2800\u0301\u{13441}  ",
        latestApprovalVerdict: `${"\u2800".repeat(32)}OK`,
      }),
    );

    expect(parsed).not.toBeNull();
    const head = parsed!.watch!.headBranch;
    expect(head.endsWith("🚀…")).toBe(true);
    expect([...head]).toHaveLength(120);
    expect(normalizeWellFormedUtf16(head)).toBe(head);
    expect(parsed!.watch!.baseBranch).toBe("\uFFFD\uFFFDmain");
    expect(parsed!.watch!.state).toBe("ready now");
    expect(parsed!.latestReviewVerdict).toBeNull();
    expect(parsed!.latestApprovalVerdict).toBeNull();

    const combiningVerdict = parseThreadWatchSummary(
      makeSummary({
        latestReviewVerdict: `${"\u0301".repeat(32)}OK`,
        latestApprovalVerdict: `${"\u{13441}".repeat(32)}OK`,
      }),
    );
    expect(combiningVerdict!.latestReviewVerdict).toBeNull();
    expect(combiningVerdict!.latestApprovalVerdict).toBeNull();

    const accentPreserved = parseThreadWatchSummary(
      makeSummary({
        latestApprovalVerdict: "  cafe\u0301\u202E  ",
      }),
    );
    expect(accentPreserved!.latestApprovalVerdict).toBe("cafe\u0301");

    const emojiBoundary = parseThreadWatchSummary(
      makeSummary({
        watch: makeWatch({ headBranch: `${"b".repeat(119)}🚀z` }),
      }),
    );
    const boundaryHead = emojiBoundary!.watch!.headBranch;
    expect(boundaryHead).toBe(`${"b".repeat(119)}…`);
    expect([...boundaryHead]).toHaveLength(120);
    expect(normalizeWellFormedUtf16(boundaryHead)).toBe(boundaryHead);
  });

  it("enforces one strict identifier validator across buildThreadWatchRequest and RPC input schema for both threadId and projectId", () => {
    expect(buildThreadWatchRequest("thr_1")).toEqual({ threadId: "thr_1" });
    expect(buildThreadWatchRequest("thr_1", undefined)).toEqual({ threadId: "thr_1" });
    expect(buildThreadWatchRequest("thr_1", "")).toBeNull();
    expect(buildThreadWatchRequest("thr_1", "proj_1")).toEqual({
      threadId: "thr_1",
      projectId: "proj_1",
    });
    expect(
      threadBarRpcContract.getThreadWatch.input.safeParse({
        threadId: "thr_1",
        projectId: "proj_1",
      }).success,
    ).toBe(true);
    expect(
      threadBarRpcContract.getThreadWatch.input.safeParse({
        threadId: "thr_1",
      }).success,
    ).toBe(true);

    const invalidIds = [
      "",
      "  ",
      " thr_1",
      "thr_1 ",
      "thr one",
      "thr\u00A0one",
      "thr\t1",
      "thr\n1",
      "thr\u200B1",
      "thr\u034F1",
      "thr\u202E1",
      "\u2800",
      "thr\u28001",
      "\u{13441}",
      "\u{13442}",
      "thr\u{13441}1",
      "thr\u{13442}1",
      "\u0301",
      "thr\uE0001",
      "thr\u03781",
      "thr\uD800",
      "a".repeat(121),
    ];

    for (const bad of invalidIds) {
      expect(isStrictIdentifier(bad)).toBe(false);
      expect(buildThreadWatchRequest(bad, "proj_1")).toBeNull();
      expect(
        threadBarRpcContract.getThreadWatch.input.safeParse({
          threadId: bad,
          projectId: "proj_1",
        }).success,
      ).toBe(false);

      expect(buildThreadWatchRequest("thr_1", bad)).toBeNull();
      expect(
        threadBarRpcContract.getThreadWatch.input.safeParse({
          threadId: "thr_1",
          projectId: bad,
        }).success,
      ).toBe(false);
    }

    expect(buildThreadWatchRequest(null, "proj_1")).toBeNull();
    expect(buildThreadWatchRequest("thr_1", null)).toBeNull();
  });

  it("enforces positive thread or project watch binding and rejects conflicts or unbound rows", () => {
    const watch = parseThreadWatchSummary(makeSummary())!.watch!;
    expect(matchesThreadWatchRequest(watch, { threadId: "thr_1", projectId: "proj_1" })).toBe(true);
    // Same-project sibling thread watch fallback (including watches with null workerThreadId)
    expect(matchesThreadWatchRequest(watch, { threadId: "thr_other", projectId: "proj_1" })).toBe(
      true,
    );
    expect(
      matchesThreadWatchRequest(
        { ...watch, workerThreadId: null },
        { threadId: "thr_other", projectId: "proj_1" },
      ),
    ).toBe(true);
    // Explicit project mismatch rejected even when workerThreadId matches
    expect(matchesThreadWatchRequest(watch, { threadId: "thr_1", projectId: "proj_2" })).toBe(false);
    // Watch with null projectId still matches by exact workerThreadId, rejects other threads
    expect(
      matchesThreadWatchRequest(
        { ...watch, projectId: null },
        { threadId: "thr_1", projectId: "proj_1" },
      ),
    ).toBe(true);
    expect(
      matchesThreadWatchRequest(
        { ...watch, projectId: null },
        { threadId: "thr_other", projectId: "proj_1" },
      ),
    ).toBe(false);
    // Omitted projectId still matches exact workerThreadId (both non-null and null watch.projectId) and rejects other threads
    expect(matchesThreadWatchRequest(watch, { threadId: "thr_1" })).toBe(true);
    expect(matchesThreadWatchRequest({ ...watch, projectId: null }, { threadId: "thr_1" })).toBe(
      true,
    );
    expect(matchesThreadWatchRequest(watch, { threadId: "thr_other" })).toBe(false);
    // Unbound watch (null workerThreadId and null projectId) rejected
    expect(
      matchesThreadWatchRequest(
        { ...watch, projectId: null, workerThreadId: null },
        { threadId: "thr_1", projectId: "proj_1" },
      ),
    ).toBe(false);
    expect(
      matchesThreadWatchRequest(
        { ...watch, projectId: null, workerThreadId: null },
        { threadId: "thr_1" },
      ),
    ).toBe(false);
  });
});
