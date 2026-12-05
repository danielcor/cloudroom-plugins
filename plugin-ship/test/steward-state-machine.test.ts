import { describe, expect, it } from "vitest";
import {
  LEADING_SHIP_MARKER_RE,
  MAX_TOTAL_COMMENT_BYTES,
  filterTrustedPrComments,
  type RawPrDiscussion,
  type TrustedPrComment,
} from "../src/github/comments.js";
import {
  DEFAULT_MAX_PUSHES_PER_CAUSE,
  MAX_BEHIND_MERGES,
  STEWARD_STATE_HASH_DOMAIN,
  WAKE_COOLDOWN_MS,
  computeWatchStateHash,
  evaluatePollTransition,
  findCollisionLabels,
  type PolledCheckRun,
  type PolledPrSnapshot,
  type StewardWatchState,
} from "../src/steward/state-machine.js";

const NOW_MS = 1_765_000_000_000;
const EXPIRES_AT = NOW_MS + 7 * 24 * 60 * 60 * 1000;

function makeComment(overrides: Partial<TrustedPrComment> & { id: string }): TrustedPrComment {
  return {
    databaseId: 1,
    threadRootDatabaseId: null,
    kind: "issue_comment",
    authorLogin: "reviewer",
    body: "Please check this edge case.",
    createdAt: "2026-12-05T10:00:00Z",
    path: null,
    line: null,
    reviewId: null,
    inReplyToId: null,
    mayHide: false,
    truncated: false,
    trustReason: "collaborator",
    ...overrides,
  };
}

function makeCheck(overrides: Partial<PolledCheckRun> = {}): PolledCheckRun {
  return {
    id: 101,
    name: "ci",
    status: "completed",
    conclusion: "success",
    detailsUrl: "https://github.com/org/repo/actions/runs/1",
    ...overrides,
  };
}

function makeSnapshot(opts: {
  pr?: Partial<PolledPrSnapshot["discussion"]["pr"]>;
  collisionLabels?: readonly string[];
  items?: readonly TrustedPrComment[];
  checkRuns?: readonly PolledCheckRun[];
} = {}): PolledPrSnapshot {
  return {
    discussion: {
      pr: {
        number: 42,
        url: "https://github.com/org/repo/pull/42",
        title: "Tighten PR validation",
        body: "Summary",
        mayHideBody: false,
        state: "OPEN",
        isDraft: false,
        headRefName: "feat/x",
        headRefOid: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        baseRefName: "main",
        baseRefOid: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        authorLogin: "author",
        labels: [],
        mergeStateStatus: "CLEAN",
        ...opts.pr,
      },
      ...(opts.collisionLabels ? { collisionLabels: opts.collisionLabels } : {}),
      items: [...(opts.items ?? [])],
      excludedCount: 0,
      truncatedCount: 0,
      droppedForBudgetCount: 0,
    },
    checkRuns: [...(opts.checkRuns ?? [makeCheck()])],
  };
}

function makeWatch(overrides: Partial<StewardWatchState> = {}): StewardWatchState {
  return {
    state: "watching",
    expiresAt: EXPIRES_AT,
    lastStateHash: null,
    lastWokeAt: null,
    seenCommentIds: [],
    causePushCounts: {},
    behindMergesCount: 0,
    ...overrides,
  };
}

describe("PR Steward decoupled state machine (PR 4A v3)", () => {
  it("eliminates comments(last: 100) pagination eviction churn when Ship posts a reply on unchanged failing CI", () => {
    const window100 = Array.from({ length: 100 }, (_, i) =>
      makeComment({
        id: `C_${String(i + 1).padStart(3, "0")}`,
        body: `Human note ${i + 1}`,
        createdAt: `2026-12-05T10:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}Z`,
      }),
    );
    const seenIds = window100.map((c) => c.id);
    const failingCheck = makeCheck({ id: 7, name: "Unit Tests", conclusion: "failure" });

    const beforeSnapshot = makeSnapshot({
      pr: { mergeStateStatus: "BLOCKED" },
      items: window100,
      checkRuns: [failingCheck],
    });
    const stableHash = computeWatchStateHash(beforeSnapshot);
    expect(stableHash).toHaveLength(64);
    expect(STEWARD_STATE_HASH_DOMAIN).toBe("ship-steward-state:v2");

    // Simulate Ship posting a reply that evicts C_001 from a strict 100-item GraphQL page
    const shipReply = makeComment({
      id: "C_SHIP_101",
      authorLogin: "cloudroom-ship",
      trustReason: "trusted_bot",
      body: `<!-- cloudroom-ship reviewed=${"a".repeat(40)} -->\nFixed CI test flake.`,
      createdAt: "2026-12-05T12:00:00Z",
    });
    const afterEvictionSnapshot = makeSnapshot({
      pr: { mergeStateStatus: "BLOCKED" },
      items: [...window100.slice(1), shipReply],
      checkRuns: [failingCheck],
    });

    expect(computeWatchStateHash(afterEvictionSnapshot)).toBe(stableHash);

    const action = evaluatePollTransition({
      watch: makeWatch({
        state: "watching",
        lastStateHash: stableHash,
        lastWokeAt: NOW_MS - WAKE_COOLDOWN_MS - 1000,
        seenCommentIds: seenIds,
        causePushCounts: { "check:unit tests": 1 },
      }),
      snapshot: afterEvictionSnapshot,
      pinsDrifted: null,
      maxPushesPerCause: DEFAULT_MAX_PUSHES_PER_CAUSE,
      nowMs: NOW_MS,
      botLogin: "cloudroom-ship[bot]",
    });

    expect(action).toEqual({ type: "noop", reason: "state_unchanged" });
  });

  it("wakes on new unseen human comments even when PR/CI hash is unchanged and check or behind caps are exhausted", () => {
    const failingCheck = makeCheck({ id: 9, name: "ci", conclusion: "failure" });
    const baseSnapshot = makeSnapshot({
      pr: { mergeStateStatus: "BLOCKED" },
      checkRuns: [failingCheck],
    });
    const unchangedHash = computeWatchStateHash(baseSnapshot);

    const newComment = makeComment({
      id: "C_NEW_101",
      authorLogin: "alice",
      trustReason: "collaborator",
      body: "Please also fix the null check.",
    });
    const actionOnCappedCi = evaluatePollTransition({
      watch: makeWatch({
        state: "needs_human",
        lastStateHash: unchangedHash,
        causePushCounts: { "check:ci": DEFAULT_MAX_PUSHES_PER_CAUSE },
      }),
      snapshot: makeSnapshot({
        pr: { mergeStateStatus: "BLOCKED" },
        checkRuns: [failingCheck],
        items: [newComment],
      }),
      pinsDrifted: null,
      maxPushesPerCause: DEFAULT_MAX_PUSHES_PER_CAUSE,
      nowMs: NOW_MS,
      botLogin: "cloudroom-ship[bot]",
    });

    expect(actionOnCappedCi).toEqual({
      type: "wake_worker",
      causeKey: "comment:C_NEW_101",
      nextHash: unchangedHash,
      headSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      failingChecks: [failingCheck],
      pendingChecks: [],
      unseenComments: [newComment],
      isDirty: false,
      isBehind: false,
    });

    // Unseen comment #102 wakes even when merge state is unchanged BEHIND and behindMergesCount is maxed
    const behindSnap = makeSnapshot({ pr: { mergeStateStatus: "BEHIND" } });
    const behindHash = computeWatchStateHash(behindSnap);
    const comment102 = makeComment({ id: "C_102", body: "Ping on behind PR" });
    const actionBehind = evaluatePollTransition({
      watch: makeWatch({
        state: "needs_human",
        lastStateHash: behindHash,
        behindMergesCount: MAX_BEHIND_MERGES,
      }),
      snapshot: makeSnapshot({ pr: { mergeStateStatus: "BEHIND" }, items: [comment102] }),
      pinsDrifted: null,
      maxPushesPerCause: DEFAULT_MAX_PUSHES_PER_CAUSE,
      nowMs: NOW_MS,
      botLogin: "cloudroom-ship[bot]",
    });
    expect(actionBehind).toMatchObject({
      type: "wake_worker",
      causeKey: "comment:C_102",
      unseenComments: [comment102],
      isBehind: true,
    });

    // Ready PR with new human comment enters cooldown clearing readiness + hash, or wakes outside cooldown
    const readySnap = makeSnapshot();
    const readyHash = computeWatchStateHash(readySnap);
    const comment103 = makeComment({ id: "C_103", body: "One nit before merge" });
    const readyCooldown = evaluatePollTransition({
      watch: makeWatch({
        state: "ready",
        lastStateHash: readyHash,
        lastWokeAt: NOW_MS - 60_000,
      }),
      snapshot: makeSnapshot({ items: [comment103] }),
      pinsDrifted: null,
      maxPushesPerCause: DEFAULT_MAX_PUSHES_PER_CAUSE,
      nowMs: NOW_MS,
      botLogin: "cloudroom-ship[bot]",
    });
    expect(readyCooldown).toEqual({
      type: "defer_cooldown",
      reason: "wake_cooldown_active",
      retryAfterMs: WAKE_COOLDOWN_MS - 60_000,
      causeKey: "comment:C_103",
      clearReadiness: true,
      nextStateHash: null,
    });
  });

  it("preserves verified marker status across filter truncation (S1) and selects the first uncapped unseen comment (S2)", () => {
    const failingCheck = makeCheck({ id: 9, name: "ci", conclusion: "failure" });
    const paddingComments = [
      ...Array.from({ length: 9 }, (_, i) => ({
        id: `H_${String(i + 1).padStart(2, "0")}`,
        databaseId: i + 1,
        kind: "issue_comment" as const,
        authorLogin: "reviewer",
        authorType: "User",
        body: "x".repeat(4096),
        createdAt: `2026-12-05T11:0${i + 1}:00Z`,
      })),
      {
        id: "H_10",
        databaseId: 10,
        kind: "issue_comment" as const,
        authorLogin: "reviewer",
        authorType: "User",
        body: "y".repeat(MAX_TOTAL_COMMENT_BYTES - 9 * 4096 - 66),
        createdAt: "2026-12-05T11:10:00Z",
      },
    ];
    const shipReplyRaw = {
      id: "SHIP_TRUNC",
      databaseId: 999,
      kind: "issue_comment" as const,
      authorLogin: "cloudroom-ship",
      authorType: "Bot",
      body: `<!-- cloudroom-ship reviewed=${"a".repeat(64)} -->\nFixed CI failure in parser.`,
      createdAt: "2026-12-05T11:00:00Z",
    };
    const rawDiscussion: RawPrDiscussion = {
      pr: {
        number: 42,
        url: "https://github.com/org/repo/pull/42",
        title: "Tighten PR validation",
        body: "Summary",
        state: "OPEN",
        isDraft: false,
        headRefName: "feat/x",
        headRefOid: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        baseRefName: "main",
        baseRefOid: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        authorLogin: "author",
        labels: [],
        mergeStateStatus: "BLOCKED",
      },
      comments: [shipReplyRaw, ...paddingComments],
    };

    const filtered = filterTrustedPrComments({
      discussion: rawDiscussion,
      collaboratorPermissions: { reviewer: "write" },
      trustedBots: ["cloudroom-ship[bot]"],
    });
    const truncatedShip = filtered.items.find((c) => c.id === "SHIP_TRUNC");
    expect(truncatedShip).toBeDefined();
    expect(truncatedShip!.truncated).toBe(true);
    expect(LEADING_SHIP_MARKER_RE.test(truncatedShip!.body)).toBe(false);
    expect(truncatedShip!.hasLeadingShipMarker).toBe(true);

    const unchangedHash = computeWatchStateHash({ discussion: filtered, checkRuns: [failingCheck] });
    const s1Action = evaluatePollTransition({
      watch: makeWatch({
        state: "watching",
        lastStateHash: unchangedHash,
        seenCommentIds: paddingComments.map((c) => c.id),
      }),
      snapshot: { discussion: filtered, checkRuns: [failingCheck] },
      pinsDrifted: null,
      maxPushesPerCause: DEFAULT_MAX_PUSHES_PER_CAUSE,
      nowMs: NOW_MS,
      botLogin: "cloudroom-ship[bot]",
    });
    expect(s1Action).toEqual({ type: "noop", reason: "state_unchanged" });

    // S2: older capped unseen comment must not starve a newer uncapped unseen comment
    const olderCapped = makeComment({
      id: "C_OLD",
      createdAt: "2026-12-05T10:00:00Z",
      body: "First note already handled.",
    });
    const newerUncapped = makeComment({
      id: "C_NEW",
      createdAt: "2026-12-05T10:05:00Z",
      body: "Follow-up request with remaining budget.",
    });
    const ciFailHash = computeWatchStateHash(
      makeSnapshot({ pr: { mergeStateStatus: "BLOCKED" }, checkRuns: [failingCheck] }),
    );
    expect(
      evaluatePollTransition({
        watch: makeWatch({
          state: "watching",
          lastStateHash: ciFailHash,
          causePushCounts: { "comment:C_OLD": 3 },
        }),
        snapshot: makeSnapshot({
          pr: { mergeStateStatus: "BLOCKED" },
          checkRuns: [failingCheck],
          items: [olderCapped, newerUncapped],
        }),
        pinsDrifted: null,
        maxPushesPerCause: 3,
        nowMs: NOW_MS,
      }),
    ).toMatchObject({
      type: "wake_worker",
      causeKey: "comment:C_NEW",
      unseenComments: [olderCapped, newerUncapped],
    });

    expect(
      evaluatePollTransition({
        watch: makeWatch({
          state: "watching",
          lastStateHash: null,
          causePushCounts: { "comment:C_OLD": 3 },
        }),
        snapshot: makeSnapshot({
          pr: { mergeStateStatus: "CLEAN" },
          checkRuns: [makeCheck()],
          items: [olderCapped, newerUncapped],
        }),
        pinsDrifted: null,
        maxPushesPerCause: 3,
        nowMs: NOW_MS,
      }),
    ).toMatchObject({
      type: "wake_worker",
      causeKey: "comment:C_NEW",
    });

    expect(
      evaluatePollTransition({
        watch: makeWatch({
          state: "watching",
          lastStateHash: ciFailHash,
          causePushCounts: { "comment:C_OLD": 3, "comment:C_NEW": 3 },
        }),
        snapshot: makeSnapshot({
          pr: { mergeStateStatus: "BLOCKED" },
          checkRuns: [failingCheck],
          items: [olderCapped, newerUncapped],
        }),
        pinsDrifted: null,
        maxPushesPerCause: 3,
        nowMs: NOW_MS,
      }),
    ).toMatchObject({
      type: "needs_human",
      causeKey: "comment:C_OLD",
      notify: true,
    });
  });

  it("ignores only filter-verified Ship bot markers (S3) while never trusting marker-spoofing collaborators", () => {
    const rawDiscussion: RawPrDiscussion = {
      pr: {
        number: 42,
        url: "https://github.com/org/repo/pull/42",
        title: "Tighten PR validation",
        body: "Summary",
        state: "OPEN",
        isDraft: false,
        headRefName: "feat/x",
        headRefOid: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        baseRefName: "main",
        baseRefOid: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        authorLogin: "author",
        labels: [],
        mergeStateStatus: "CLEAN",
      },
      comments: [
        {
          id: "BOT_PLAIN",
          databaseId: 1,
          kind: "issue_comment",
          authorLogin: "cloudroom-ship[bot]",
          authorType: "Bot",
          body: "<!-- cloudroom-ship -->\nPlain ping.",
          createdAt: "2026-12-05T10:00:00Z",
        },
        {
          id: "BOT_40",
          databaseId: 2,
          kind: "issue_comment",
          authorLogin: "cloudroom-ship[bot]",
          authorType: "Bot",
          body: `<!-- cloudroom-ship reviewed=${"b".repeat(40)} -->\nLooks good.`,
          createdAt: "2026-12-05T10:01:00Z",
        },
        {
          id: "BOT_64",
          databaseId: 3,
          kind: "issue_comment",
          authorLogin: "CLOUDROOM-SHIP",
          authorType: "Bot",
          body: `\u200b<!-- cloudroom-ship reviewed=${"c".repeat(64)} -->\r\nDone.`,
          createdAt: "2026-12-05T10:02:00Z",
        },
        {
          id: "BOT_UNSUPPORTED_BASE",
          databaseId: 4,
          kind: "issue_comment",
          authorLogin: "cloudroom-ship[bot]",
          authorType: "Bot",
          body: `<!-- cloudroom-ship reviewed=${"d".repeat(40)} base=${"e".repeat(40)} -->\r\nUnsupported.`,
          createdAt: "2026-12-05T10:03:00Z",
        },
        {
          id: "HUMAN_SPOOF",
          databaseId: 5,
          kind: "issue_comment",
          authorLogin: "cloudroom-ship",
          authorType: "User",
          body: "<!-- cloudroom-ship -->\nplease fix",
          createdAt: "2026-12-05T10:04:00Z",
        },
      ],
    };

    const filtered = filterTrustedPrComments({
      discussion: rawDiscussion,
      collaboratorPermissions: { "cloudroom-ship": "write" },
      trustedBots: ["cloudroom-ship[bot]"],
    });
    const byId = new Map(filtered.items.map((item) => [item.id, item]));
    expect(byId.get("BOT_PLAIN")?.hasLeadingShipMarker).toBe(true);
    expect(byId.get("BOT_40")?.hasLeadingShipMarker).toBe(true);
    expect(byId.get("BOT_64")?.hasLeadingShipMarker).toBe(true);
    expect(byId.get("BOT_UNSUPPORTED_BASE")?.hasLeadingShipMarker).toBe(false);
    expect(byId.get("HUMAN_SPOOF")?.trustReason).toBe("collaborator");

    const checkRuns = [makeCheck()];
    const cleanHash = computeWatchStateHash({
      discussion: { ...filtered, items: [] },
      checkRuns,
    });

    const onlySupportedBotRes = evaluatePollTransition({
      watch: makeWatch({ state: "ready", lastStateHash: cleanHash }),
      snapshot: {
        discussion: {
          ...filtered,
          items: [byId.get("BOT_PLAIN")!, byId.get("BOT_40")!, byId.get("BOT_64")!],
        },
        checkRuns,
      },
      pinsDrifted: null,
      maxPushesPerCause: DEFAULT_MAX_PUSHES_PER_CAUSE,
      nowMs: NOW_MS,
      botLogin: "cloudroom-ship[bot]",
    });
    expect(onlySupportedBotRes).toEqual({ type: "noop", reason: "state_unchanged" });

    // Real discussion filter rejects unsupported `base=` markers so state machine stays aligned
    const unsupportedBaseRes = evaluatePollTransition({
      watch: makeWatch({ state: "watching", lastStateHash: cleanHash }),
      snapshot: {
        discussion: { ...filtered, items: [byId.get("BOT_UNSUPPORTED_BASE")!] },
        checkRuns,
      },
      pinsDrifted: null,
      maxPushesPerCause: DEFAULT_MAX_PUSHES_PER_CAUSE,
      nowMs: NOW_MS,
      botLogin: "cloudroom-ship[bot]",
    });
    expect(unsupportedBaseRes).toMatchObject({
      type: "wake_worker",
      causeKey: "comment:BOT_UNSUPPORTED_BASE",
    });

    const spoofedCollaborator = byId.get("HUMAN_SPOOF")!;
    const spoofRes = evaluatePollTransition({
      watch: makeWatch({ state: "watching", lastStateHash: cleanHash }),
      snapshot: {
        discussion: { ...filtered, items: [byId.get("BOT_40")!, spoofedCollaborator] },
        checkRuns,
      },
      pinsDrifted: null,
      maxPushesPerCause: DEFAULT_MAX_PUSHES_PER_CAUSE,
      nowMs: NOW_MS,
      botLogin: "cloudroom-ship[bot]",
    });
    expect(spoofRes).toMatchObject({
      type: "wake_worker",
      causeKey: "comment:HUMAN_SPOOF",
      unseenComments: [spoofedCollaborator],
    });
  });

  it("keeps hashes immune to non-collision label changes while stopping immediately on invisible/bidi collision labels", () => {
    const failing = makeCheck({ id: 5, name: "lint", conclusion: "failure" });
    const snapA = makeSnapshot({
      pr: { mergeStateStatus: "BLOCKED", labels: ["triage"] },
      checkRuns: [failing],
    });
    const snapB = makeSnapshot({
      pr: { mergeStateStatus: "BLOCKED", labels: ["triage", "size/M", "ready-for-review"] },
      checkRuns: [failing],
    });

    const hashA = computeWatchStateHash(snapA);
    expect(computeWatchStateHash(snapB)).toBe(hashA);
    expect(
      evaluatePollTransition({
        watch: makeWatch({ lastStateHash: hashA }),
        snapshot: snapB,
        pinsDrifted: null,
        maxPushesPerCause: DEFAULT_MAX_PUSHES_PER_CAUSE,
        nowMs: NOW_MS,
      }),
    ).toEqual({ type: "noop", reason: "state_unchanged" });

    expect(
      findCollisionLabels([
        "\u200bClaude-Ship-Active",
        "\u202eclaude-pr-steward-other",
        "claude-pr-steward-other",
        "size/M",
      ]),
    ).toEqual(["claude-pr-steward-other", "claude-ship-active"]);

    const collisionStop = evaluatePollTransition({
      watch: makeWatch(),
      snapshot: makeSnapshot({
        pr: { labels: ["\u200bClaude-Ship-Active"] },
        collisionLabels: ["external-steward-lock"],
      }),
      pinsDrifted: null,
      maxPushesPerCause: DEFAULT_MAX_PUSHES_PER_CAUSE,
      nowMs: NOW_MS,
    });
    expect(collisionStop).toEqual({
      type: "stop",
      terminalState: "stopped",
      reason: "collision_label: claude-ship-active, external-steward-lock",
      notify: true,
    });
  });

  it("handles lifecycle terminals, pin drift, timestamps, PR states, and readiness transitions", () => {
    for (const terminal of ["stopped", "merged", "closed"]) {
      expect(
        evaluatePollTransition({
          watch: makeWatch({ state: terminal }),
          snapshot: makeSnapshot(),
          pinsDrifted: "drift",
          maxPushesPerCause: 3,
          nowMs: NOW_MS,
        }),
      ).toEqual({ type: "noop", reason: "watch_already_terminal" });
    }

    expect(
      evaluatePollTransition({
        watch: makeWatch({ state: "bogus" }),
        snapshot: makeSnapshot(),
        pinsDrifted: null,
        maxPushesPerCause: 3,
        nowMs: NOW_MS,
      }),
    ).toEqual({ type: "noop", reason: "watch_state_unknown" });

    // Pin drift stops even paused/working watches, using default message on whitespace drift
    expect(
      evaluatePollTransition({
        watch: makeWatch({ state: "working" }),
        snapshot: makeSnapshot(),
        pinsDrifted: "   ",
        maxPushesPerCause: 3,
        nowMs: NOW_MS,
      }),
    ).toEqual({
      type: "stop",
      terminalState: "stopped",
      reason: "mark_changed: pin drift detected",
      notify: true,
    });

    expect(
      evaluatePollTransition({
        watch: makeWatch({ state: "paused" }),
        snapshot: makeSnapshot(),
        pinsDrifted: null,
        maxPushesPerCause: 3,
        nowMs: NOW_MS,
      }),
    ).toEqual({ type: "noop", reason: "watch_state_paused" });

    for (const [nowMs, expiresAt] of [
      [Number.NaN, EXPIRES_AT],
      [NOW_MS, Number.POSITIVE_INFINITY],
    ] as const) {
      expect(
        evaluatePollTransition({
          watch: makeWatch({ expiresAt }),
          snapshot: makeSnapshot(),
          pinsDrifted: null,
          maxPushesPerCause: 3,
          nowMs,
        }),
      ).toEqual({
        type: "stop",
        terminalState: "stopped",
        reason: "invalid_timestamp",
        notify: true,
      });
    }

    expect(
      evaluatePollTransition({
        watch: makeWatch({ expiresAt: NOW_MS }),
        snapshot: makeSnapshot(),
        pinsDrifted: null,
        maxPushesPerCause: 3,
        nowMs: NOW_MS,
      }),
    ).toEqual({
      type: "stop",
      terminalState: "stopped",
      reason: "watch_ttl_expired",
      notify: true,
    });

    expect(
      evaluatePollTransition({
        watch: makeWatch(),
        snapshot: makeSnapshot({ pr: { state: "merged" } }),
        pinsDrifted: null,
        maxPushesPerCause: 3,
        nowMs: NOW_MS,
      }),
    ).toEqual({ type: "stop", terminalState: "merged", reason: "pr_merged", notify: false });

    expect(
      evaluatePollTransition({
        watch: makeWatch(),
        snapshot: makeSnapshot({ pr: { state: "CLOSED" } }),
        pinsDrifted: null,
        maxPushesPerCause: 3,
        nowMs: NOW_MS,
      }),
    ).toEqual({ type: "stop", terminalState: "closed", reason: "pr_closed", notify: false });

    expect(
      evaluatePollTransition({
        watch: makeWatch(),
        snapshot: makeSnapshot({ pr: { state: "LOCKED" } }),
        pinsDrifted: null,
        maxPushesPerCause: 3,
        nowMs: NOW_MS,
      }),
    ).toEqual({ type: "noop", reason: "pr_state_not_open" });

    // Readiness transitions (HAS_HOOKS ready, pending/UNKNOWN/DRAFT/BLOCKED revert)
    const hooksReady = evaluatePollTransition({
      watch: makeWatch({ state: "watching" }),
      snapshot: makeSnapshot({
        pr: { mergeStateStatus: "HAS_HOOKS" },
        checkRuns: [makeCheck({ conclusion: "neutral" }), makeCheck({ id: 2, conclusion: "skipped" })],
      }),
      pinsDrifted: null,
      maxPushesPerCause: 3,
      nowMs: NOW_MS,
    });
    expect(hooksReady).toMatchObject({ type: "mark_ready", notify: true });

    const pendingSnap = makeSnapshot({
      checkRuns: [makeCheck({ status: "in_progress", conclusion: null })],
    });
    const pendingHash = computeWatchStateHash(pendingSnap);
    expect(
      evaluatePollTransition({
        watch: makeWatch({ state: "watching" }),
        snapshot: pendingSnap,
        pinsDrifted: null,
        maxPushesPerCause: 3,
        nowMs: NOW_MS,
      }),
    ).toEqual({
      type: "update_hash_only",
      nextHash: pendingHash,
      headSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      reason: "pending_checks",
    });

    expect(
      evaluatePollTransition({
        watch: makeWatch({ state: "watching", lastStateHash: pendingHash }),
        snapshot: pendingSnap,
        pinsDrifted: null,
        maxPushesPerCause: 3,
        nowMs: NOW_MS,
      }),
    ).toEqual({ type: "noop", reason: "state_unchanged" });

    for (const [labelPr, checks, expectedReason] of [
      [{ mergeStateStatus: "CLEAN" }, [makeCheck({ status: "queued", conclusion: null })], "pending_checks"],
      [{ mergeStateStatus: "UNKNOWN" }, [makeCheck()], "merge_state_unknown"],
      [{ isDraft: true, mergeStateStatus: "CLEAN" }, [makeCheck()], "pr_is_draft"],
      [{ mergeStateStatus: "BLOCKED" }, [makeCheck()], "merge_state_not_ready"],
    ] as const) {
      expect(
        evaluatePollTransition({
          watch: makeWatch({ state: "ready" }),
          snapshot: makeSnapshot({ pr: labelPr, checkRuns: checks }),
          pinsDrifted: null,
          maxPushesPerCause: 3,
          nowMs: NOW_MS,
        }),
      ).toMatchObject({ type: "mark_watching", reason: expectedReason });
    }
  });

  it("enforces deterministic check ordering, causeKey priority, push/behind caps, and cooldown bounds", () => {
    const cBlank = makeCheck({ id: 12, name: "   ", conclusion: "timed_out" });
    const cBuild = makeCheck({ id: 2, name: "Build", conclusion: "failure" });
    const cPass = makeCheck({ id: Number.NaN, name: "Lint", conclusion: "success" });

    const snap1 = makeSnapshot({
      pr: { mergeStateStatus: "DIRTY" },
      checkRuns: [cPass, cBlank, cBuild],
    });
    const snap2 = makeSnapshot({
      pr: { mergeStateStatus: "DIRTY" },
      checkRuns: [cBuild, cPass, cBlank],
    });
    expect(computeWatchStateHash(snap1)).toBe(computeWatchStateHash(snap2));

    // Blank check name sorts before "Build" and uses `check:id:12`
    const wakeBlankCheck = evaluatePollTransition({
      watch: makeWatch(),
      snapshot: snap1,
      pinsDrifted: null,
      maxPushesPerCause: 3,
      nowMs: NOW_MS,
    });
    expect(wakeBlankCheck).toMatchObject({
      type: "wake_worker",
      causeKey: "check:id:12",
      failingChecks: [cBlank, cBuild],
      isDirty: true,
    });

    // When checks pass and PR is DIRTY with unseen comment, conflict outranks comment
    const dirtyAction = evaluatePollTransition({
      watch: makeWatch(),
      snapshot: makeSnapshot({
        pr: { mergeStateStatus: "DIRTY" },
        items: [makeComment({ id: "C1" })],
      }),
      pinsDrifted: null,
      maxPushesPerCause: 3,
      nowMs: NOW_MS,
    });
    expect(dirtyAction).toMatchObject({ type: "wake_worker", causeKey: "conflict" });

    // Behind caps on negative, fractional, or reached counts
    for (const badBehind of [-1, 1.5, Number.NaN, MAX_BEHIND_MERGES]) {
      expect(
        evaluatePollTransition({
          watch: makeWatch({ behindMergesCount: badBehind }),
          snapshot: makeSnapshot({ pr: { mergeStateStatus: "BEHIND" } }),
          pinsDrifted: null,
          maxPushesPerCause: 3,
          nowMs: NOW_MS,
        }),
      ).toMatchObject({ type: "needs_human", causeKey: "behind", notify: true });
    }

    // S4: Prototype-chain entries (including an inherited capped key) are ignored via Object.hasOwn
    const inheritedPushCounts = Object.create({ "comment:constructor": 99 }) as Record<string, number>;
    expect(inheritedPushCounts["comment:constructor"]).toBe(99);
    expect(Object.hasOwn(inheritedPushCounts, "comment:constructor")).toBe(false);
    const protoAction = evaluatePollTransition({
      watch: makeWatch({ causePushCounts: inheritedPushCounts }),
      snapshot: makeSnapshot({ items: [makeComment({ id: "constructor" })] }),
      pinsDrifted: null,
      maxPushesPerCause: 1,
      nowMs: NOW_MS,
    });
    expect(protoAction).toMatchObject({ type: "wake_worker", causeKey: "comment:constructor" });

    for (const badCount of [-1, 0.5, Number.NaN] as const) {
      expect(
        evaluatePollTransition({
          watch: makeWatch({ causePushCounts: { conflict: badCount } }),
          snapshot: makeSnapshot({ pr: { mergeStateStatus: "DIRTY" } }),
          pinsDrifted: null,
          maxPushesPerCause: 3,
          nowMs: NOW_MS,
        }),
      ).toMatchObject({ type: "needs_human", causeKey: "conflict" });
    }

    expect(
      evaluatePollTransition({
        watch: makeWatch({ state: "needs_human", causePushCounts: { conflict: 1 } }),
        snapshot: makeSnapshot({ pr: { mergeStateStatus: "DIRTY" } }),
        pinsDrifted: null,
        maxPushesPerCause: Number.NaN,
        nowMs: NOW_MS,
      }),
    ).toMatchObject({ type: "needs_human", causeKey: "conflict", notify: false });

    // Cooldown boundary: future clock skew clamped to WAKE_COOLDOWN_MS, non-finite lastWokeAt defers, exact elapsed === WAKE_COOLDOWN_MS wakes
    expect(
      evaluatePollTransition({
        watch: makeWatch({ lastWokeAt: NOW_MS + 30_000, lastStateHash: "prev-hash" }),
        snapshot: makeSnapshot({ pr: { mergeStateStatus: "DIRTY" } }),
        pinsDrifted: null,
        maxPushesPerCause: 3,
        nowMs: NOW_MS,
      }),
    ).toEqual({
      type: "defer_cooldown",
      reason: "wake_cooldown_active",
      retryAfterMs: WAKE_COOLDOWN_MS,
      causeKey: "conflict",
      clearReadiness: false,
      nextStateHash: "prev-hash",
    });

    expect(
      evaluatePollTransition({
        watch: makeWatch({ lastWokeAt: Number.NaN, lastStateHash: "prev-hash" }),
        snapshot: makeSnapshot({ pr: { mergeStateStatus: "DIRTY" } }),
        pinsDrifted: null,
        maxPushesPerCause: 3,
        nowMs: NOW_MS,
      }),
    ).toEqual({
      type: "defer_cooldown",
      reason: "wake_cooldown_active",
      retryAfterMs: WAKE_COOLDOWN_MS,
      causeKey: "conflict",
      clearReadiness: false,
      nextStateHash: "prev-hash",
    });

    expect(
      evaluatePollTransition({
        watch: makeWatch({ lastWokeAt: NOW_MS - WAKE_COOLDOWN_MS }),
        snapshot: makeSnapshot({ pr: { mergeStateStatus: "DIRTY" } }),
        pinsDrifted: null,
        maxPushesPerCause: 3,
        nowMs: NOW_MS,
      }),
    ).toMatchObject({ type: "wake_worker", causeKey: "conflict" });
  });
});
