import { describe, expect, it } from "vitest";
import type { WatchRecord } from "../src/contract.js";
import {
  buildStartWatchInput,
  buildWatchSubPath,
  countWatchesByCategory,
  filterWatches,
  parseShipPageSubPath,
} from "../src/ui/ship-page-model.js";

function makeWatch(overrides: Partial<WatchRecord> = {}): WatchRecord {
  return {
    id: "watch_1",
    projectId: "proj_1",
    hostId: "host_local",
    worktreePath: "/code/demo",
    repo: "acme/demo",
    prNumber: 42,
    headBranch: "feat/ship-ui",
    headRemote: "origin",
    baseBranch: "main",
    baseRemote: "origin",
    authorLogin: "alice",
    state: "watching",
    lastHeadSha: "a".repeat(40),
    startedAt: 1_700_000_000_000,
    expiresAt: 1_700_086_400_000,
    lastWokeAt: null,
    workerThreadId: "thr_1",
    stopReason: null,
    ...overrides,
  };
}

describe("ship-page-model", () => {
  it("parses dashboard tabs and validates optional encoded watchIds from subPath", () => {
    expect(parseShipPageSubPath(undefined)).toBeNull();
    expect(parseShipPageSubPath(null)).toBeNull();
    expect(parseShipPageSubPath("")).toBeNull();
    expect(parseShipPageSubPath("  /  ")).toBeNull();

    expect(parseShipPageSubPath("repos")).toEqual({ tab: "repos", selectedWatchId: null });
    expect(parseShipPageSubPath(" /repos/ ")).toEqual({ tab: "repos", selectedWatchId: null });
    expect(parseShipPageSubPath("setup")).toEqual({ tab: "setup", selectedWatchId: null });
    expect(parseShipPageSubPath("watches")).toEqual({ tab: "watches", selectedWatchId: null });
    expect(parseShipPageSubPath("%72epos")).toEqual({ tab: "repos", selectedWatchId: null });

    expect(parseShipPageSubPath("watch_1")).toEqual({
      tab: "watches",
      selectedWatchId: "watch_1",
    });
    expect(parseShipPageSubPath("watch%5F1.pr-7")).toEqual({
      tab: "watches",
      selectedWatchId: "watch_1.pr-7",
    });

    // Unambiguous watches/<id> route preserves watch IDs matching tab names (S1)
    expect(buildWatchSubPath("repos")).toBe("watches/repos");
    expect(buildWatchSubPath("setup")).toBe("watches/setup");
    expect(buildWatchSubPath("watches")).toBe("watches/watches");
    expect(buildWatchSubPath("watch_1")).toBe("watches/watch_1");
    expect(buildWatchSubPath("../bad")).toBeNull();
    expect(parseShipPageSubPath("watches/repos")).toEqual({
      tab: "watches",
      selectedWatchId: "repos",
    });
    expect(parseShipPageSubPath("watches/setup")).toEqual({
      tab: "watches",
      selectedWatchId: "setup",
    });
    expect(parseShipPageSubPath("watches/watches")).toEqual({
      tab: "watches",
      selectedWatchId: "watches",
    });
    expect(parseShipPageSubPath("/watches/watch%5F1/")).toEqual({
      tab: "watches",
      selectedWatchId: "watch_1",
    });

    expect(parseShipPageSubPath("%77atches/repos")).toEqual({
      tab: "watches",
      selectedWatchId: "repos",
    });
    expect(parseShipPageSubPath("%77atches/%72epos")).toEqual({
      tab: "watches",
      selectedWatchId: "repos",
    });
    for (const unsafe of [
      ".",
      "..",
      "%2e%2e",
      "../secret",
      "watch%2F1",
      "%E0%A4%A",
      "watch\n1",
      "watch 1",
      "w".repeat(129),
      "watches/..",
      "watches//repos",
      "watches/a/b",
      "watches/%E0%A4%A",
    ]) {
      expect(parseShipPageSubPath(unsafe), unsafe).toEqual({
        tab: "watches",
        selectedWatchId: null,
      });
    }
  });

  it("filters watches and counts active/needs_human strictly across all Steward states", () => {
    const watches: WatchRecord[] = [
      makeWatch({ id: "w_watch", state: "watching", prNumber: 1, headBranch: "feat/one" }),
      makeWatch({ id: "w_waking", state: "waking", prNumber: 2, headBranch: "feat/two" }),
      makeWatch({ id: "w_work", state: "working", prNumber: 3, headBranch: "feat/three" }),
      makeWatch({ id: "w_ready", state: "ready", prNumber: 4, headBranch: "feat/four" }),
      makeWatch({ id: "w_human", state: "needs_human", repo: "Beta/Api", prNumber: 5, baseBranch: "dev" }),
      makeWatch({ id: "w_paused", state: "paused", prNumber: 6, headBranch: "fix/paused" }),
      makeWatch({ id: "w_stopped", state: "stopped", prNumber: 7 }),
      makeWatch({ id: "w_merged", state: "merged", prNumber: 8 }),
      makeWatch({ id: "w_closed", state: "closed", prNumber: 9 }),
      makeWatch({ id: "w_unknown", state: "corrupt_state", prNumber: 10 }),
    ];

    expect(countWatchesByCategory(watches)).toEqual({
      total: 10,
      active: 6,
      needsHuman: 1,
    });

    expect(filterWatches(watches, "all", "")).toHaveLength(10);
    expect(filterWatches(watches, "all", "")).not.toBe(watches);
    expect(filterWatches(watches, "active", "").map((w) => w.id)).toEqual([
      "w_watch",
      "w_waking",
      "w_work",
      "w_ready",
      "w_human",
      "w_paused",
    ]);
    expect(filterWatches(watches, "needs_human", "").map((w) => w.id)).toEqual(["w_human"]);

    expect(filterWatches(watches, "all", "beta/api").map((w) => w.id)).toEqual(["w_human"]);
    expect(filterWatches(watches, "all", "beta/api#5").map((w) => w.id)).toEqual(["w_human"]);
    expect(filterWatches(watches, "all", "#6").map((w) => w.id)).toEqual(["w_paused"]);
    expect(filterWatches(watches, "all", "10").map((w) => w.id)).toEqual(["w_unknown"]);
    expect(filterWatches(watches, "all", "FEAT/THREE").map((w) => w.id)).toEqual(["w_work"]);
    expect(filterWatches(watches, "active", "dev").map((w) => w.id)).toEqual(["w_human"]);
  });

  it("validates start-watch modal drafts and rejects invalid repos, PR numbers, and branch names", () => {
    expect(
      buildStartWatchInput({
        repo: "  ACME/Demo ",
        prNumberText: " 42 ",
        baseBranch: "  release/v1.0 ",
        acceptTerms: true,
      }),
    ).toEqual({
      ok: true,
      value: {
        repo: "acme/demo",
        prNumber: 42,
        baseBranch: "release/v1.0",
        acceptTerms: true,
      },
    });

    expect(
      buildStartWatchInput({
        repo: "owner/k",
        prNumberText: "1",
        baseBranch: "   ",
        acceptTerms: false,
      }),
    ).toEqual({
      ok: true,
      value: {
        repo: "owner/k",
        prNumber: 1,
        acceptTerms: false,
      },
    });

    expect(buildStartWatchInput(null as never).ok).toBe(false);
    expect(
      buildStartWatchInput({
        repo: "acme/demo",
        prNumberText: "7",
        acceptTerms: "yes" as never,
      }).ok,
    ).toBe(false);

    // Valid GraphQL Int32 boundary (S2) and Git-valid >200-char branch name (S3)
    const longBranch = "b".repeat(201);
    expect(
      buildStartWatchInput({
        repo: "owner/k",
        prNumberText: "2147483647",
        baseBranch: longBranch,
        acceptTerms: true,
      }),
    ).toEqual({
      ok: true,
      value: {
        repo: "owner/k",
        prNumber: 2147483647,
        baseBranch: longBranch,
        acceptTerms: true,
      },
    });

    for (const badRepo of [
      "owner/\u212A",
      "acme/.",
      "acme/..",
      "acme/-bad",
      "acme/demo\n",
      "acme/demo\0",
      "\uFEFFacme/demo",
    ]) {
      expect(
        buildStartWatchInput({ repo: badRepo, prNumberText: "7", acceptTerms: true }).ok,
        badRepo,
      ).toBe(false);
    }

    for (const outOfRangePr of ["2147483648", "10000000000", "9007199254740992"]) {
      expect(
        buildStartWatchInput({ repo: "acme/demo", prNumberText: outOfRangePr, acceptTerms: true }),
        outOfRangePr,
      ).toEqual({
        ok: false,
        error: "PR number must be an integer between 1 and 2147483647.",
      });
    }
    for (const badPr of [
      "",
      "0",
      "042",
      "42abc",
      "-5",
      "1.5",
      "+7",
      "42\n",
      "\uFEFF42",
    ]) {
      expect(
        buildStartWatchInput({ repo: "acme/demo", prNumberText: badPr, acceptTerms: true }),
        badPr,
      ).toEqual({
        ok: false,
        error: "PR number must be a positive integer.",
      });
    }

    for (const badBranch of [
      "HEAD",
      "main\n",
      "-bad",
      "a..b",
      "feat/@{1}",
      "a//b",
      "@",
      "foo.lock",
      "feat/.hidden",
      "feat\u200b",
      "\uFEFFmain",
      "\uFEFF",
      "feat/\ud800",
      "bad branch",
    ]) {
      expect(
        buildStartWatchInput({
          repo: "acme/demo",
          prNumberText: "7",
          baseBranch: badBranch,
          acceptTerms: true,
        }).ok,
        badBranch,
      ).toBe(false);
    }
  });
});
