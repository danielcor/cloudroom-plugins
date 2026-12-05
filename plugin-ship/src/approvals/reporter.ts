import type { ApprovalsMode } from "../contract.js";
import type { CommitStatusState, GitHubBotClient, ReviewEvent } from "../github/bot.js";
import { stripInvisible } from "../safety/invisible.js";
import { SHIP_MARKER_PREFIX, validateCommentText } from "../safety/outbound-text.js";
import { findSecrets } from "../safety/secrets.js";
import type { ApprovalAction } from "./parser.js";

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
const VALID_MODES = new Set<ApprovalsMode>(["off", "observe", "enforce"]);
const VALID_VERDICTS = new Set<ApprovalAction>(["approve", "comment", "request_changes"]);
const CONTROL_OR_IGN_RE =
  /[\x00-\x1f\x7f-\x9f\u2028\u2029\p{Default_Ignorable_Code_Point}\p{Cf}\p{Cc}]/gu;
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

function stripLoneSurrogates(value: string): string {
  let out = "";
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += value.slice(i, i + 2);
        i += 1;
      }
    } else if (code < 0xdc00 || code > 0xdfff) {
      out += value[i]!;
    }
  }
  return out;
}

function truncateCodePoints(value: string, max: number): string {
  if (max <= 0) return "";
  return Array.from(value).slice(0, max).join("");
}

function sanitizeInlineText(raw: string, maxCodePoints = 200): string {
  let out = stripLoneSurrogates(raw).replace(/[\r\n\t]+/gu, " ");
  out = stripInvisible(out).replace(CONTROL_OR_IGN_RE, "");

  let prev: string;
  do {
    prev = out;
    out = out.replace(/<!--|-->/gu, "");
  } while (out !== prev);

  out = out
    .replace(/[a-z][a-z0-9+.-]{0,31}:[\\/]{2}\S*/giu, "[link-removed]")
    .replace(/(^|[\s"'=(<])[\\/]{2}\S*/gu, "$1[link-removed]")
    .replace(/\bwww\.[^\s)]+/giu, "[link-removed]")
    .replace(/<[a-z][a-z0-9+.-]{0,31}:[^\s<>]*>/giu, "[link-removed]")
    .replace(/<[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)*>/giu, "[email-removed]")
    .replace(/!\[/gu, "(image-removed)")
    .replace(/\]\(/gu, "] (")
    .replace(/\b(src|srcset|href|poster|cite|longdesc|background)[ \t]*=/giu, "$1:")
    .replace(/(^|[^A-Za-z0-9_])@+([A-Za-z0-9])/gu, "$1at-$2")
    .replace(/[ \t]+/gu, " ")
    .trim();

  return truncateCodePoints(out, maxCodePoints).replace(/\\+$/u, "").trimEnd();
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
}

function parseGitOid(raw: unknown, label: string): string {
  if (typeof raw !== "string" || !GIT_OID_RE.test(raw)) {
    throw new Error(`Invalid approval ${label}: expected 40- or 64-character hexadecimal SHA.`);
  }
  return raw.toLowerCase();
}

function validateStatusField(name: string, value: unknown): string | null {
  if (typeof value !== "string" || value.trim().length === 0) {
    return `Approval ${name} is empty or invalid.`;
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
 * Format a safe, marked bot PR review comment summarizing an approval policy decision.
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
    const cleanIds = decision.matchedRuleIds
      .slice(0, 20)
      .map((id) => sanitizeInlineText(id, 80))
      .filter((id) => id.length > 0);
    const extraSuffix =
      decision.matchedRuleIds.length > 20 ? ` (+${decision.matchedRuleIds.length - 20} more)` : "";
    matchedSummary =
      cleanIds.length > 0 ? `${cleanIds.join(", ")}${extraSuffix}` : `(sanitized)${extraSuffix}`;
  }

  const lines = [
    `${SHIP_MARKER_PREFIX} -->`,
    `Ship Approvals (${mode}): head=${headSha.slice(0, 12)}, verdict=${decision.verdict}, requiredSeats=${decision.requiredSeats}, policy=${policySha.slice(0, 12)}`,
    `Matched rules: ${matchedSummary}`,
  ];

  if (decision.classifierErrors.length > 0) {
    const cleanErrors = decision.classifierErrors
      .slice(0, 3)
      .map((err) => sanitizeInlineText(err, 200))
      .filter((err) => err.length > 0);
    const errorSummary = cleanErrors.length > 0 ? cleanErrors.join("; ") : "(redacted)";
    lines.push(`Classifier failures (${decision.classifierErrors.length}): ${errorSummary}`);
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

  const rulesSummary =
    decision.matchedRuleIds
      .slice(0, 5)
      .map((id) => sanitizeInlineText(id, 40))
      .filter((id) => id.length > 0)
      .join(",") || "default";

  if (mode === "observe") {
    return {
      statusState: "success",
      statusDescription: truncateCodePoints(
        `[observe] verdict=${decision.verdict} seats=${decision.requiredSeats} (${rulesSummary})`,
        140,
      ),
      reviewEvent: "COMMENT",
    };
  }

  if (decision.classifierErrors.length > 0) {
    return {
      statusState: "failure",
      statusDescription: truncateCodePoints(
        `Approvals fail-closed: classifier error (${decision.classifierErrors.length})`,
        140,
      ),
      reviewEvent: decision.verdict === "request_changes" ? "REQUEST_CHANGES" : "COMMENT",
    };
  }

  if (decision.verdict === "request_changes") {
    return {
      statusState: "failure",
      statusDescription: truncateCodePoints(
        `Approvals requested changes (seats=${decision.requiredSeats})`,
        140,
      ),
      reviewEvent: "REQUEST_CHANGES",
    };
  }

  if (decision.verdict === "approve" && decision.requiredSeats === 0) {
    return {
      statusState: "success",
      statusDescription: truncateCodePoints(`Approved by policy (${rulesSummary})`, 140),
      reviewEvent: "APPROVE",
    };
  }

  return {
    statusState: "pending",
    statusDescription: truncateCodePoints(
      `Awaiting ${Math.max(1, decision.requiredSeats)} approval seat(s) (${decision.verdict})`,
      140,
    ),
    reviewEvent: "COMMENT",
  };
}

/**
 * Post GitHub Commit Status and bot PR review via the dedicated `botToken` client after
 * validating status metadata, outbound comment text, and local secret scans.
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
  if (!VALID_MODES.has(input.effectiveMode)) {
    throw new Error(`Invalid approvals mode "${String(input.effectiveMode)}".`);
  }

  if (input.effectiveMode === "off") {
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

  const headSha = parseGitOid(input.decision.headSha, "headSha");
  const signals = computeApprovalSignals(input.effectiveMode, input.decision);
  const body = formatApprovalReviewBody(input.effectiveMode, input.decision);

  const failClosed = (
    error: string,
    partial: { statusPosted?: boolean; statusId?: number | null } = {},
  ): ApprovalReportResult => ({
    effectiveMode: input.effectiveMode,
    statusPosted: partial.statusPosted ?? false,
    reviewPosted: false,
    statusState: signals.statusState,
    statusDescription: signals.statusDescription,
    reviewEvent: signals.reviewEvent,
    statusId: partial.statusId ?? null,
    reviewId: null,
    error,
  });

  if (!input.botClient) {
    return failClosed("GitHub botToken is not configured; cannot post approvals status or review.");
  }

  const contextErr = validateStatusField("statusContext", input.decision.statusContext);
  if (contextErr) return failClosed(contextErr);

  const descriptionErr = validateStatusField("statusDescription", signals.statusDescription);
  if (descriptionErr) return failClosed(descriptionErr);

  const valid = validateCommentText(body);
  if (!valid.ok) {
    return failClosed(`Approval review body failed outbound text validation: ${valid.reason}`);
  }

  const combinedOutboundText = `${input.decision.statusContext}\n${signals.statusDescription}\n${body}`;
  try {
    const secretCheck = await input.scanOutboundForLocalSecrets({
      root: input.root,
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
    const statusRes = await input.botClient.postCommitStatus(input.repo, headSha, {
      state: signals.statusState,
      context: input.decision.statusContext,
      description: signals.statusDescription,
    });
    statusPosted = true;
    statusId = statusRes.id;

    const reviewRes = await input.botClient.submitReview(input.repo, input.prNumber, {
      commitId: headSha,
      event: signals.reviewEvent,
      body,
    });

    return {
      effectiveMode: input.effectiveMode,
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
