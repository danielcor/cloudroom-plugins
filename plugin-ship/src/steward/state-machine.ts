import { createHash } from "node:crypto";
import {
  LEADING_SHIP_MARKER_RE,
  type FilteredPrDiscussion,
  type TrustedPrComment,
} from "../github/comments.js";
import { stripInvisible } from "../safety/invisible.js";

export const WAKE_COOLDOWN_MS = 10 * 60 * 1000;
export const MAX_RERUNS_PER_JOB = 1;
export const MAX_BEHIND_MERGES = 2;
export const DEFAULT_MAX_PUSHES_PER_CAUSE = 3;
export const DEFAULT_WATCH_MAX_DAYS = 7;
export const STEWARD_STATE_HASH_DOMAIN = "ship-steward-state:v2";

const STEWARD_COLLISION_LABEL_PREFIXES = [
  "claude-pr-steward-",
  "claude-ship-",
] as const;
const PASSING_CHECK_CONCLUSIONS: ReadonlySet<string> = new Set([
  "success",
  "neutral",
  "skipped",
]);
const READY_MERGE_STATE_STATUSES: ReadonlySet<string> = new Set([
  "CLEAN",
  "HAS_HOOKS",
]);
const TERMINAL_WATCH_STATES: ReadonlySet<string> = new Set(["stopped", "merged", "closed"]);
const BUSY_OR_PAUSED_WATCH_STATES: ReadonlySet<string> = new Set([
  "working",
  "waking",
  "paused",
]);
const ACTIVE_POLLABLE_WATCH_STATES: ReadonlySet<string> = new Set([
  "watching",
  "ready",
  "needs_human",
]);

/** Normalized GitHub check-run entry consumed by the PR Steward state machine. */
export interface PolledCheckRun {
  id: number;
  name: string;
  status: string;
  conclusion: string | null;
  detailsUrl: string | null;
}

/** Filtered PR discussion payload augmented with optional extra collision labels. */
export interface PolledPrDiscussion extends FilteredPrDiscussion {
  collisionLabels?: readonly string[];
}

/** Snapshot of polled PR state and check runs passed into a state-machine transition. */
export interface PolledPrSnapshot {
  discussion: PolledPrDiscussion;
  checkRuns: readonly PolledCheckRun[];
}

/** Persisted watch state tracked across PR Steward polls. */
export interface StewardWatchState {
  state: string;
  expiresAt: number;
  lastStateHash: string | null;
  lastWokeAt: number | null;
  seenCommentIds: readonly string[];
  causePushCounts: Readonly<Record<string, number>>;
  behindMergesCount: number;
}

/** Pure transition action produced by `evaluatePollTransition`. */
export type PollTransitionAction =
  | {
      type: "stop";
      terminalState: "stopped" | "merged" | "closed";
      reason: string;
      notify: boolean;
    }
  | {
      type: "noop";
      reason: string;
    }
  | {
      type: "mark_ready";
      nextHash: string;
      headSha: string;
      notify: boolean;
    }
  | {
      type: "mark_watching";
      nextHash: string;
      headSha: string;
      reason: string;
    }
  | {
      type: "update_hash_only";
      nextHash: string;
      headSha: string;
      reason: string;
    }
  | {
      type: "needs_human";
      reason: string;
      causeKey: string;
      nextHash: string;
      headSha: string;
      notify: boolean;
    }
  | {
      type: "defer_cooldown";
      reason: string;
      retryAfterMs: number;
      causeKey: string;
      clearReadiness: boolean;
      nextStateHash: string | null;
    }
  | {
      type: "wake_worker";
      causeKey: string;
      nextHash: string;
      headSha: string;
      failingChecks: PolledCheckRun[];
      pendingChecks: PolledCheckRun[];
      unseenComments: TrustedPrComment[];
      isDirty: boolean;
      isBehind: boolean;
    };

function compareCodePoint(a: string, b: string): number {
  if (a === b) return 0;
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    const cpA = a.codePointAt(i)!;
    const cpB = b.codePointAt(j)!;
    if (cpA !== cpB) {
      return cpA < cpB ? -1 : 1;
    }
    i += cpA > 0xffff ? 2 : 1;
    j += cpB > 0xffff ? 2 : 1;
  }
  return i < a.length ? 1 : j < b.length ? -1 : 0;
}

function compareNumber(a: number, b: number): number {
  if (a === b) return 0;
  const aNaN = Number.isNaN(a);
  const bNaN = Number.isNaN(b);
  if (aNaN || bNaN) {
    return aNaN && bNaN ? 0 : aNaN ? -1 : 1;
  }
  return a < b ? -1 : 1;
}

function compareNullableString(a: string | null, b: string | null): number {
  if (a === b) return 0;
  if (a === null) return -1;
  if (b === null) return 1;
  return compareCodePoint(a, b);
}

function compareNullableNumber(a: number | null, b: number | null): number {
  if (a === b) return 0;
  if (a === null) return -1;
  if (b === null) return 1;
  return compareNumber(a, b);
}

/**
 * Find normalized steward collision labels (`claude-pr-steward-*` or `claude-ship-*`),
 * stripping invisible/bidi characters and outer whitespace before prefix matching.
 */
export function findCollisionLabels(labels: readonly string[]): string[] {
  const seen = new Set<string>();
  for (const label of labels) {
    const normalized = stripInvisible(label).trim().toLowerCase();
    if (
      normalized.length > 0 &&
      STEWARD_COLLISION_LABEL_PREFIXES.some((prefix) => normalized.startsWith(prefix))
    ) {
      seen.add(normalized);
    }
  }
  return [...seen].sort(compareCodePoint);
}

function collectCollisionLabels(discussion: PolledPrDiscussion): string[] {
  const seen = new Set<string>(findCollisionLabels(discussion.pr.labels));
  for (const extra of discussion.collisionLabels ?? []) {
    const normalized = stripInvisible(extra).trim().toLowerCase();
    if (normalized.length > 0) {
      seen.add(normalized);
    }
  }
  return [...seen].sort(compareCodePoint);
}

function canonicalizeCheckConclusion(conclusion: string | null): string | null {
  if (conclusion === null) return null;
  const normalized = conclusion.trim().toLowerCase();
  return normalized === "" ? null : normalized;
}

function isVerifiedShipComment(
  comment: TrustedPrComment,
  botLogin: string | null | undefined,
): boolean {
  const configuredBot = (botLogin ?? "").trim().toLowerCase();
  if (!configuredBot) return false;
  const commentLogin = comment.authorLogin.trim().toLowerCase();
  const matchesAuthor =
    commentLogin === configuredBot ||
    (comment.trustReason === "trusted_bot" &&
      configuredBot.endsWith("[bot]") &&
      commentLogin === configuredBot.slice(0, -"[bot]".length));
  if (!matchesAuthor) return false;
  if (typeof comment.hasLeadingShipMarker === "boolean") {
    return comment.hasLeadingShipMarker;
  }
  return LEADING_SHIP_MARKER_RE.test(stripInvisible(comment.body));
}

/**
 * Compute a deterministic, domain-separated SHA-256 over PR ref, merge-state, and check-run state.
 * Deliberately excludes discussion comments and non-collision labels so comment pagination or
 * unrelated label churn cannot re-wake unchanged CI/merge states.
 */
export function computeWatchStateHash(snapshot: PolledPrSnapshot): string {
  const pr = snapshot.discussion.pr;
  const canonical = {
    domain: STEWARD_STATE_HASH_DOMAIN,
    state: pr.state.trim().toUpperCase(),
    isDraft: Boolean(pr.isDraft),
    headRefName: pr.headRefName,
    headSha: pr.headRefOid,
    baseRefName: pr.baseRefName,
    baseSha: pr.baseRefOid,
    mergeStateStatus: pr.mergeStateStatus.trim().toUpperCase(),
    checkRuns: [...snapshot.checkRuns]
      .map((c) => ({
        id: c.id,
        name: c.name,
        status: c.status.trim().toLowerCase(),
        conclusion: canonicalizeCheckConclusion(c.conclusion),
      }))
      .sort(
        (a, b) =>
          compareCodePoint(a.name, b.name) ||
          compareNumber(a.id, b.id) ||
          compareCodePoint(a.status, b.status) ||
          compareNullableString(a.conclusion, b.conclusion),
      ),
  };
  return createHash("sha256").update(JSON.stringify(canonical), "utf8").digest("hex");
}

/**
 * Evaluate the next pure PR Steward state-machine transition from watch state, snapshot, and budgets.
 */
export function evaluatePollTransition(input: {
  watch: StewardWatchState;
  snapshot: PolledPrSnapshot;
  pinsDrifted: string | null;
  maxPushesPerCause: number;
  nowMs: number;
  botLogin?: string | null;
}): PollTransitionAction {
  const { watch, snapshot, pinsDrifted, maxPushesPerCause, nowMs, botLogin } = input;
  const pr = snapshot.discussion.pr;

  if (TERMINAL_WATCH_STATES.has(watch.state)) {
    return { type: "noop", reason: "watch_already_terminal" };
  }

  const isBusyOrPaused = BUSY_OR_PAUSED_WATCH_STATES.has(watch.state);
  const isPollable = ACTIVE_POLLABLE_WATCH_STATES.has(watch.state);
  if (!isBusyOrPaused && !isPollable) {
    return { type: "noop", reason: "watch_state_unknown" };
  }

  if (pinsDrifted !== null) {
    const detail = pinsDrifted.trim() || "pin drift detected";
    return {
      type: "stop",
      terminalState: "stopped",
      reason: `mark_changed: ${detail}`,
      notify: true,
    };
  }

  if (!Number.isFinite(nowMs) || !Number.isFinite(watch.expiresAt)) {
    return {
      type: "stop",
      terminalState: "stopped",
      reason: "invalid_timestamp",
      notify: true,
    };
  }

  if (nowMs >= watch.expiresAt) {
    return {
      type: "stop",
      terminalState: "stopped",
      reason: "watch_ttl_expired",
      notify: true,
    };
  }

  const prStateUpper = pr.state.trim().toUpperCase();
  if (prStateUpper === "MERGED") {
    return {
      type: "stop",
      terminalState: "merged",
      reason: "pr_merged",
      notify: false,
    };
  }
  if (prStateUpper === "CLOSED") {
    return {
      type: "stop",
      terminalState: "closed",
      reason: "pr_closed",
      notify: false,
    };
  }
  if (prStateUpper !== "OPEN") {
    return { type: "noop", reason: "pr_state_not_open" };
  }

  const collisionLabels = collectCollisionLabels(snapshot.discussion);
  if (collisionLabels.length > 0) {
    return {
      type: "stop",
      terminalState: "stopped",
      reason: `collision_label: ${collisionLabels.join(", ")}`,
      notify: true,
    };
  }

  if (isBusyOrPaused) {
    return { type: "noop", reason: `watch_state_${watch.state}` };
  }

  const nextHash = computeWatchStateHash(snapshot);
  const hashUnchanged = watch.lastStateHash === nextHash;

  const sortedChecks = [...snapshot.checkRuns].sort(
    (a, b) =>
      compareCodePoint(a.name.trim().toLowerCase(), b.name.trim().toLowerCase()) ||
      compareNumber(a.id, b.id) ||
      compareCodePoint(a.name, b.name) ||
      compareCodePoint(a.status.trim().toLowerCase(), b.status.trim().toLowerCase()) ||
      compareNullableString(
        canonicalizeCheckConclusion(a.conclusion),
        canonicalizeCheckConclusion(b.conclusion),
      ),
  );

  const pendingChecks: PolledCheckRun[] = [];
  const failingChecks: PolledCheckRun[] = [];
  for (const check of sortedChecks) {
    const statusLower = check.status.trim().toLowerCase();
    const conclusionLower = canonicalizeCheckConclusion(check.conclusion);
    if (statusLower !== "completed" || conclusionLower === null) {
      pendingChecks.push(check);
    } else if (!PASSING_CHECK_CONCLUSIONS.has(conclusionLower)) {
      failingChecks.push(check);
    }
  }

  const seenSet = new Set(watch.seenCommentIds);
  const unseenComments = snapshot.discussion.items
    .filter((c) => !seenSet.has(c.id) && !isVerifiedShipComment(c, botLogin))
    .sort(
      (a, b) =>
        compareCodePoint(a.createdAt, b.createdAt) ||
        compareCodePoint(a.id, b.id) ||
        compareCodePoint(a.kind, b.kind) ||
        compareCodePoint(a.authorLogin, b.authorLogin) ||
        compareCodePoint(a.body, b.body) ||
        compareNullableString(a.path, b.path) ||
        compareNullableNumber(a.line, b.line),
    );

  const mergeUpper = pr.mergeStateStatus.trim().toUpperCase();
  const isDirty = mergeUpper === "DIRTY";
  const isBehind = mergeUpper === "BEHIND";
  const isMergeStatePending = mergeUpper === "UNKNOWN" || mergeUpper === "";
  const isDraft = Boolean(pr.isDraft) || mergeUpper === "DRAFT";

  if (
    failingChecks.length === 0 &&
    unseenComments.length === 0 &&
    !isDirty &&
    !isBehind
  ) {
    let nonReadyReason: string | null = null;
    if (pendingChecks.length > 0) {
      nonReadyReason = "pending_checks";
    } else if (isMergeStatePending) {
      nonReadyReason = "merge_state_unknown";
    } else if (isDraft) {
      nonReadyReason = "pr_is_draft";
    } else if (!READY_MERGE_STATE_STATUSES.has(mergeUpper)) {
      nonReadyReason = "merge_state_not_ready";
    }

    if (nonReadyReason !== null) {
      if (watch.state === "ready") {
        return {
          type: "mark_watching",
          nextHash,
          headSha: pr.headRefOid,
          reason: nonReadyReason,
        };
      }
      if (hashUnchanged) {
        return { type: "noop", reason: "state_unchanged" };
      }
      return {
        type: "update_hash_only",
        nextHash,
        headSha: pr.headRefOid,
        reason: nonReadyReason,
      };
    }

    if (watch.state === "ready" && hashUnchanged) {
      return { type: "noop", reason: "state_unchanged" };
    }

    return {
      type: "mark_ready",
      nextHash,
      headSha: pr.headRefOid,
      notify: watch.state !== "ready",
    };
  }

  if (hashUnchanged && unseenComments.length === 0) {
    return { type: "noop", reason: "state_unchanged" };
  }

  const effectiveMaxPushes =
    Number.isFinite(maxPushesPerCause) && maxPushesPerCause > 0
      ? Math.floor(maxPushesPerCause)
      : 0;
  const getPushesForCause = (key: string): number => {
    const rawStoredPushes = Object.hasOwn(watch.causePushCounts, key)
      ? watch.causePushCounts[key]
      : 0;
    return typeof rawStoredPushes === "number" &&
      Number.isSafeInteger(rawStoredPushes) &&
      rawStoredPushes >= 0
      ? rawStoredPushes
      : effectiveMaxPushes;
  };
  const commentCauseKey = (comment: TrustedPrComment): string =>
    `comment:${comment.id.trim() || "unknown"}`;
  const selectUnseenCommentCauseKey = (): string => {
    const eligible = unseenComments.find(
      (c) => getPushesForCause(commentCauseKey(c)) < effectiveMaxPushes,
    );
    return commentCauseKey(eligible ?? unseenComments[0]!);
  };

  let causeKey: string;
  if (hashUnchanged) {
    causeKey = selectUnseenCommentCauseKey();
  } else if (failingChecks.length > 0) {
    causeKey = `check:${failingChecks[0]!.name.trim().toLowerCase() || `id:${failingChecks[0]!.id}`}`;
  } else if (isDirty) {
    causeKey = "conflict";
  } else if (unseenComments.length > 0) {
    causeKey = selectUnseenCommentCauseKey();
  } else {
    causeKey = "behind";
  }

  if (
    causeKey === "behind" &&
    (!Number.isSafeInteger(watch.behindMergesCount) ||
      watch.behindMergesCount < 0 ||
      watch.behindMergesCount >= MAX_BEHIND_MERGES)
  ) {
    return {
      type: "needs_human",
      reason: `Reached max automated base-branch merges (${MAX_BEHIND_MERGES}).`,
      causeKey,
      nextHash,
      headSha: pr.headRefOid,
      notify: watch.state !== "needs_human",
    };
  }

  const pushesForCause = getPushesForCause(causeKey);

  if (pushesForCause >= effectiveMaxPushes) {
    return {
      type: "needs_human",
      reason: `Reached max push cap (${effectiveMaxPushes}) for cause "${causeKey}".`,
      causeKey,
      nextHash,
      headSha: pr.headRefOid,
      notify: watch.state !== "needs_human",
    };
  }

  if (watch.lastWokeAt !== null) {
    const clearReadiness = watch.state === "ready";
    const nextStateHash = clearReadiness ? null : watch.lastStateHash;
    if (!Number.isFinite(watch.lastWokeAt)) {
      return {
        type: "defer_cooldown",
        reason: "wake_cooldown_active",
        retryAfterMs: WAKE_COOLDOWN_MS,
        causeKey,
        clearReadiness,
        nextStateHash,
      };
    }
    const elapsedMs = nowMs - watch.lastWokeAt;
    if (elapsedMs < WAKE_COOLDOWN_MS) {
      return {
        type: "defer_cooldown",
        reason: "wake_cooldown_active",
        retryAfterMs: Math.min(WAKE_COOLDOWN_MS, Math.max(1, WAKE_COOLDOWN_MS - elapsedMs)),
        causeKey,
        clearReadiness,
        nextStateHash,
      };
    }
  }

  return {
    type: "wake_worker",
    causeKey,
    nextHash,
    headSha: pr.headRefOid,
    failingChecks,
    pendingChecks,
    unseenComments,
    isDirty,
    isBehind,
  };
}
