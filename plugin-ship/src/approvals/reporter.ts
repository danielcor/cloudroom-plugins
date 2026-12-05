import type { ApprovalsMode } from "../contract.js";
import type { CommitStatusState, GitHubBotClient, ReviewEvent } from "../github/bot.js";
import { parseRepoSlug } from "../github/repo-slug.js";
import { stripInvisible } from "../safety/invisible.js";
import { SHIP_MARKER_PREFIX, validateCommentText } from "../safety/outbound-text.js";
import { findSecrets } from "../safety/secrets.js";
import type { ApprovalAction } from "./parser.js";

/** Fixed allowlist of classifier failure codes safe to surface in PR review comments. */
export const CLASSIFIER_ERROR_CODES = [
  "budget_exceeded",
  "timeout",
  "empty_output",
  "missing_verdict",
  "invalid_outcome",
  "missing_definition",
  "execution_failed",
  "classifier_error",
] as const;

export type ClassifierErrorCode = (typeof CLASSIFIER_ERROR_CODES)[number];

/** Narrow approval decision fields needed to format and report GitHub status and PR review signals. */
export interface ApprovalDecisionForReport {
  headSha: string;
  policySha: string;
  statusContext: string;
  verdict: ApprovalAction;
  requiredSeats: number;
  usedFallbackDefault: boolean;
  matchedRuleIds: readonly string[];
  classifierErrors: readonly string[];
}

/** Narrow GitHub bot client surface required by `reportApprovalDecision`. */
export type ApprovalReportBotClient = Pick<GitHubBotClient, "postCommitStatus" | "submitReview">;

/** Outcome of posting (or gating) an approvals commit status and PR review. */
export interface ApprovalReportResult {
  effectiveMode: ApprovalsMode;
  statusPosted: boolean;
  reviewPosted: boolean;
  statusState: CommitStatusState | null;
  statusDescription: string | null;
  reviewEvent: ReviewEvent | null;
  statusId: number | null;
  reviewId: number | null;
  error: string | null;
}

const GIT_OID_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/iu;
const RULE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/u;
const VALID_MODES = new Set<ApprovalsMode>(["off", "observe", "enforce"]);
const VALID_VERDICTS = new Set<ApprovalAction>(["approve", "comment", "request_changes"]);
const CLASSIFIER_ERROR_CODE_SET = new Set<string>(CLASSIFIER_ERROR_CODES);
const CONTROL_OR_IGN_TEST_RE =
  /[\x00-\x1f\x7f-\x9f\u2028\u2029\p{Default_Ignorable_Code_Point}\p{Cf}\p{Cc}]/u;

function hasLoneSurrogate(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) {
        return true;
      }
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

/**
 * Map a raw classifier error message onto a closed set of allowlisted summary codes
 * so arbitrary exception or diagnostic text can never leak into PR review comments.
 */
export function classifyErrorCode(raw: string): ClassifierErrorCode {
  if (typeof raw !== "string") {
    throw new Error("Invalid classifier error entry: expected string.");
  }
  const norm = raw.trim().toLowerCase();
  if (CLASSIFIER_ERROR_CODE_SET.has(norm)) {
    return norm as ClassifierErrorCode;
  }
  if (norm.includes("timed out") || norm.includes("timeout")) {
    return "timeout";
  }
  if (norm.includes("empty output")) {
    return "empty_output";
  }
  if (norm.includes("missing") && norm.includes("verdict")) {
    return "missing_verdict";
  }
  if (norm.includes("not in allowed outcomes") || norm.includes("invalid outcome")) {
    return "invalid_outcome";
  }
  if (norm.includes("max_classifier_calls") || norm.includes("budget")) {
    return "budget_exceeded";
  }
  if (
    norm.includes("unknown classifier") ||
    norm.includes("missing classifier") ||
    norm.includes("not found")
  ) {
    return "missing_definition";
  }
  if (norm.includes("execution failed") || norm.includes("ended with")) {
    return "execution_failed";
  }
  return "classifier_error";
}

function formatRuleBoundedDescription(
  prefix: string,
  ruleIds: readonly string[],
  maxLen = 140,
): string {
  if (ruleIds.length === 0) {
    return `${prefix}default)`.slice(0, maxLen);
  }
  const budget = maxLen - prefix.length - 1;
  if (budget <= 0) {
    return prefix.slice(0, maxLen);
  }
  const full = ruleIds.join(",");
  if (full.length <= budget) {
    return `${prefix}${full})`;
  }

  const chosen: string[] = [];
  let used = 0;
  for (let i = 0; i < ruleIds.length; i++) {
    const id = ruleIds[i]!;
    const remaining = ruleIds.length - (i + 1);
    const moreSuffix = remaining > 0 ? `,+${remaining}` : "";
    const sepLen = chosen.length > 0 ? 1 : 0;
    if (used + sepLen + id.length + moreSuffix.length <= budget) {
      chosen.push(id);
      used += sepLen + id.length;
    } else {
      break;
    }
  }

  if (chosen.length === 0) {
    const fallback = `${ruleIds.length} rules`;
    return fallback.length <= budget ? `${prefix}${fallback})` : `${prefix})`;
  }

  const remaining = ruleIds.length - chosen.length;
  const inner = remaining > 0 ? `${chosen.join(",")},+${remaining}` : chosen.join(",");
  return `${prefix}${inner})`;
}

function validateDecisionCore(decision: ApprovalDecisionForReport): void {
  if (!VALID_VERDICTS.has(decision.verdict)) {
    throw new Error(`Invalid approval decision verdict "${String(decision.verdict)}".`);
  }
  if (
    typeof decision.requiredSeats !== "number" ||
    !Number.isSafeInteger(decision.requiredSeats) ||
    decision.requiredSeats < 0
  ) {
    throw new Error(
      `Invalid approval requiredSeats "${String(decision.requiredSeats)}": expected non-negative safe integer.`,
    );
  }
  if (!Array.isArray(decision.matchedRuleIds)) {
    throw new Error("Invalid approval matchedRuleIds: expected array.");
  }
  for (const ruleId of decision.matchedRuleIds) {
    if (typeof ruleId !== "string" || !RULE_ID_RE.test(ruleId)) {
      throw new Error(`Invalid approval rule id "${String(ruleId)}".`);
    }
  }
  if (!Array.isArray(decision.classifierErrors)) {
    throw new Error("Invalid approval classifierErrors: expected array.");
  }
  for (const entry of decision.classifierErrors) {
    if (typeof entry !== "string") {
      throw new Error("Invalid approval classifierErrors entry: expected string.");
    }
  }
}

function parseGitOid(raw: unknown, label: string): string {
  if (typeof raw !== "string" || !GIT_OID_RE.test(raw)) {
    throw new Error(`Invalid approval ${label}: expected 40- or 64-character hexadecimal SHA.`);
  }
  return raw.toLowerCase();
}

function validateStatusField(name: string, value: unknown): string | null {
  if (typeof value !== "string" || value.trim().length === 0 || value !== value.trim()) {
    return `Approval ${name} is empty, whitespace-padded, or invalid.`;
  }
  if (
    hasLoneSurrogate(value) ||
    CONTROL_OR_IGN_TEST_RE.test(value) ||
    stripInvisible(value) !== value
  ) {
    return `Approval ${name} contains disallowed control, invisible, or surrogate characters.`;
  }
  const secretHits = findSecrets(value);
  if (secretHits.length > 0) {
    return `Approval ${name} may contain a secret (${secretHits[0]!.kind}).`;
  }
  return null;
}

/**
 * Format a safe, marked bot PR review comment summarizing an approval policy decision
 * using validated rule IDs and allowlisted classifier failure codes only.
 */
export function formatApprovalReviewBody(mode: ApprovalsMode, decision: ApprovalDecisionForReport): string {
  if (!VALID_MODES.has(mode)) {
    throw new Error(`Invalid approvals mode "${String(mode)}".`);
  }
  const headSha = parseGitOid(decision.headSha, "headSha");
  const policySha = parseGitOid(decision.policySha, "policySha");
  validateDecisionCore(decision);

  let matchedSummary: string;
  if (decision.matchedRuleIds.length === 0) {
    matchedSummary = decision.usedFallbackDefault ? "none (used policy default_action)" : "none";
  } else {
    const shown = decision.matchedRuleIds.slice(0, 20).join(", ");
    const extraSuffix =
      decision.matchedRuleIds.length > 20 ? ` (+${decision.matchedRuleIds.length - 20} more)` : "";
    matchedSummary = `${shown}${extraSuffix}`;
  }

  const lines = [
    `${SHIP_MARKER_PREFIX} -->`,
    `Ship Approvals (${mode}): head=${headSha.slice(0, 12)}, verdict=${decision.verdict}, requiredSeats=${decision.requiredSeats}, policy=${policySha.slice(0, 12)}`,
    `Matched rules: ${matchedSummary}`,
  ];

  if (decision.classifierErrors.length > 0) {
    const uniqueCodes = [...new Set(decision.classifierErrors.map(classifyErrorCode))];
    lines.push(`Classifier failures (${decision.classifierErrors.length}): ${uniqueCodes.join(", ")}`);
  }

  return lines.join("\n");
}

/**
 * Derive GitHub Commit Status and PR Review event from `observe` vs `enforce` policy mode.
 */
export function computeApprovalSignals(
  mode: Exclude<ApprovalsMode, "off">,
  decision: ApprovalDecisionForReport,
): {
  statusState: CommitStatusState;
  statusDescription: string;
  reviewEvent: ReviewEvent;
} {
  if (mode !== "observe" && mode !== "enforce") {
    throw new Error(`Invalid non-off approvals mode "${String(mode)}".`);
  }
  validateDecisionCore(decision);

  if (mode === "observe") {
    return {
      statusState: "success",
      statusDescription: formatRuleBoundedDescription(
        `[observe] verdict=${decision.verdict} seats=${decision.requiredSeats} (`,
        decision.matchedRuleIds,
        140,
      ),
      reviewEvent: "COMMENT",
    };
  }

  if (decision.classifierErrors.length > 0) {
    return {
      statusState: "failure",
      statusDescription: `Approvals fail-closed: classifier error (${decision.classifierErrors.length})`,
      reviewEvent: decision.verdict === "request_changes" ? "REQUEST_CHANGES" : "COMMENT",
    };
  }

  if (decision.verdict === "request_changes") {
    return {
      statusState: "failure",
      statusDescription: `Approvals requested changes (seats=${decision.requiredSeats})`,
      reviewEvent: "REQUEST_CHANGES",
    };
  }

  if (decision.verdict === "approve" && decision.requiredSeats === 0) {
    return {
      statusState: "success",
      statusDescription: formatRuleBoundedDescription("Approved by policy (", decision.matchedRuleIds, 140),
      reviewEvent: "APPROVE",
    };
  }

  return {
    statusState: "pending",
    statusDescription: `Awaiting ${Math.max(1, decision.requiredSeats)} approval seat(s) (${decision.verdict})`,
    reviewEvent: "COMMENT",
  };
}

/**
 * Post GitHub Commit Status and bot PR review via the dedicated `botToken` client after
 * snapshotting inputs, validating metadata and comment text, and scanning outbound text once.
 */
export async function reportApprovalDecision(input: {
  repo: string;
  prNumber: number;
  root: string;
  effectiveMode: ApprovalsMode;
  decision: ApprovalDecisionForReport;
  botClient: ApprovalReportBotClient | null;
  scanOutboundForLocalSecrets: (arg: { root: string; text: string }) => Promise<{
    ok: boolean;
    matchedSource: string | null;
  }>;
}): Promise<ApprovalReportResult> {
  const { repo, prNumber, root, effectiveMode, botClient, scanOutboundForLocalSecrets } = input;
  if (!VALID_MODES.has(effectiveMode)) {
    throw new Error(`Invalid approvals mode "${String(effectiveMode)}".`);
  }

  if (effectiveMode === "off") {
    return {
      effectiveMode: "off",
      statusPosted: false,
      reviewPosted: false,
      statusState: null,
      statusDescription: null,
      reviewEvent: null,
      statusId: null,
      reviewId: null,
      error: null,
    };
  }

  const rawDecision = input.decision;
  if (!rawDecision || typeof rawDecision !== "object") {
    throw new Error("Invalid approval decision: expected object.");
  }

  const statusContext = rawDecision.statusContext;
  const snapshot: ApprovalDecisionForReport = {
    headSha: rawDecision.headSha,
    policySha: rawDecision.policySha,
    statusContext,
    verdict: rawDecision.verdict,
    requiredSeats: rawDecision.requiredSeats,
    usedFallbackDefault: Boolean(rawDecision.usedFallbackDefault),
    matchedRuleIds: Array.isArray(rawDecision.matchedRuleIds)
      ? [...rawDecision.matchedRuleIds]
      : (rawDecision.matchedRuleIds as unknown as readonly string[]),
    classifierErrors: Array.isArray(rawDecision.classifierErrors)
      ? [...rawDecision.classifierErrors]
      : (rawDecision.classifierErrors as unknown as readonly string[]),
  };

  const headSha = parseGitOid(snapshot.headSha, "headSha");
  const signals = computeApprovalSignals(effectiveMode, snapshot);
  const body = formatApprovalReviewBody(effectiveMode, snapshot);

  const failClosed = (
    error: string,
    partial: { statusPosted?: boolean; statusId?: number | null } = {},
  ): ApprovalReportResult => ({
    effectiveMode,
    statusPosted: partial.statusPosted ?? false,
    reviewPosted: false,
    statusState: signals.statusState,
    statusDescription: signals.statusDescription,
    reviewEvent: signals.reviewEvent,
    statusId: partial.statusId ?? null,
    reviewId: null,
    error,
  });

  if (!botClient) {
    return failClosed("GitHub botToken is not configured; cannot post approvals status or review.");
  }

  if (typeof repo !== "string" || !parseRepoSlug(repo)) {
    return failClosed("Invalid repository slug: expected owner/repo.");
  }

  if (typeof prNumber !== "number" || !Number.isSafeInteger(prNumber) || prNumber <= 0) {
    return failClosed("Invalid PR number: expected positive safe integer.");
  }

  const contextErr = validateStatusField("statusContext", statusContext);
  if (contextErr) return failClosed(contextErr);

  const descriptionErr = validateStatusField("statusDescription", signals.statusDescription);
  if (descriptionErr) return failClosed(descriptionErr);

  const valid = validateCommentText(body);
  if (!valid.ok) {
    return failClosed(`Approval review body failed outbound text validation: ${valid.reason}`);
  }

  const combinedOutboundText = `${statusContext}\n${signals.statusDescription}\n${body}`;
  try {
    const secretCheck = await scanOutboundForLocalSecrets({
      root,
      text: combinedOutboundText,
    });
    if (!secretCheck || !secretCheck.ok) {
      return failClosed(
        `Approval outbound payload matched local secret (${secretCheck?.matchedSource ?? "unknown"}).`,
      );
    }
  } catch (err) {
    return failClosed(
      `Local secret scan failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  let statusPosted = false;
  let statusId: number | null = null;
  try {
    const statusRes = await botClient.postCommitStatus(repo, headSha, {
      state: signals.statusState,
      context: statusContext,
      description: signals.statusDescription,
    });
    statusPosted = true;
    statusId = statusRes.id;

    const reviewRes = await botClient.submitReview(repo, prNumber, {
      commitId: headSha,
      event: signals.reviewEvent,
      body,
    });

    return {
      effectiveMode,
      statusPosted: true,
      reviewPosted: true,
      statusState: signals.statusState,
      statusDescription: signals.statusDescription,
      reviewEvent: signals.reviewEvent,
      statusId: statusRes.id,
      reviewId: reviewRes.id,
      error: null,
    };
  } catch (err) {
    return failClosed(err instanceof Error ? err.message : String(err), {
      statusPosted,
      statusId,
    });
  }
}
