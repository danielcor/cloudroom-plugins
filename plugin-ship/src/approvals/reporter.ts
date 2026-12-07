import { types } from "node:util";
import type { ApprovalsMode } from "../contract.js";
import type { CommitStatusState, GitHubBotClient, ReviewEvent } from "../github/bot.js";
import { parseRepoSlug } from "../github/repo-slug.js";
import { stripInvisible } from "../safety/invisible.js";
import { SHIP_MARKER_PREFIX, validateCommentText } from "../safety/outbound-text.js";
import { findSecrets } from "../safety/secrets.js";
import {
  DETERMINISTIC_ERROR_CODES,
  isValidApprovalRuleId,
  type DeterministicErrorCode,
} from "./facts.js";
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
  deterministicErrors?: readonly string[];
  erroredRuleIds?: readonly string[];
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
const CLASSIFIER_ERROR_CODE_SET = new Set<string>(CLASSIFIER_ERROR_CODES);
const DETERMINISTIC_ERROR_CODE_SET = new Set<string>(DETERMINISTIC_ERROR_CODES);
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
 * Accept only exact allowlisted classifier error codes and fall back to `"classifier_error"`
 * for unstructured messages so arbitrary exception text can never leak or be misclassified.
 */
export function classifyErrorCode(raw: string): ClassifierErrorCode {
  if (typeof raw !== "string") {
    throw new Error("Invalid classifier error entry: expected string.");
  }
  const norm = raw.trim().toLowerCase();
  if (CLASSIFIER_ERROR_CODE_SET.has(norm)) {
    return norm as ClassifierErrorCode;
  }
  return "classifier_error";
}

export function classifyDeterministicErrorCode(raw: string): DeterministicErrorCode {
  if (typeof raw !== "string") {
    throw new Error("Invalid deterministic error entry: expected string.");
  }
  const norm = raw.trim().toLowerCase();
  if (DETERMINISTIC_ERROR_CODE_SET.has(norm)) {
    return norm as DeterministicErrorCode;
  }
  return "deterministic_error";
}

function ownDataDescriptor(value: unknown): PropertyDescriptor {
  return Object.assign(Object.create(null) as PropertyDescriptor, {
    value,
    writable: true,
    enumerable: true,
    configurable: true,
  });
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
      Object.defineProperty(chosen, chosen.length, ownDataDescriptor(id));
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
    throw new Error("Invalid approval decision verdict.");
  }
  if (
    typeof decision.requiredSeats !== "number" ||
    !Number.isSafeInteger(decision.requiredSeats) ||
    decision.requiredSeats < 0
  ) {
    throw new Error("Invalid approval requiredSeats: expected non-negative safe integer.");
  }
  if (typeof decision.usedFallbackDefault !== "boolean") {
    throw new Error("Invalid approval usedFallbackDefault: expected boolean.");
  }
  if (!Array.isArray(decision.matchedRuleIds)) {
    throw new Error("Invalid approval matchedRuleIds: expected array.");
  }
  for (const ruleId of decision.matchedRuleIds) {
    if (!isValidApprovalRuleId(ruleId)) {
      throw new Error("Invalid approval rule id.");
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
  if (decision.deterministicErrors !== undefined) {
    if (!Array.isArray(decision.deterministicErrors)) {
      throw new Error("Invalid approval deterministicErrors: expected array.");
    }
    for (const entry of decision.deterministicErrors) {
      if (typeof entry !== "string") {
        throw new Error("Invalid approval deterministicErrors entry: expected string.");
      }
    }
  }
  if (decision.erroredRuleIds !== undefined) {
    if (!Array.isArray(decision.erroredRuleIds)) {
      throw new Error("Invalid approval erroredRuleIds: expected array.");
    }
    for (const ruleId of decision.erroredRuleIds) {
      if (!isValidApprovalRuleId(ruleId)) {
        throw new Error("Invalid approval errored rule id.");
      }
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

function readDataProperty<T>(value: object, key: PropertyKey): T | undefined {
  for (let current: object | null = value; current !== null; current = Object.getPrototypeOf(current)) {
    if (types.isProxy(current)) {
      throw new Error("Approval decision Proxy inputs are not allowed.");
    }
  }

  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  if (descriptor !== undefined) {
    if (!Object.hasOwn(descriptor, "value")) {
      throw new Error(`Approval decision accessor property "${String(key)}" is not allowed.`);
    }
    return descriptor.value as T;
  }

  for (let current = Object.getPrototypeOf(value) as object | null; current !== null; current = Object.getPrototypeOf(current)) {
    if (Object.hasOwn(current, key)) {
      throw new Error(`Approval decision inherited property "${String(key)}" is not allowed.`);
    }
  }
  return undefined;
}

function copyArrayByIndex<T>(value: readonly T[]): readonly T[] {
  if (!Array.isArray(value)) return value;
  const length = readDataProperty<number>(value, "length")!;
  const copy = new Array<T>(length);
  for (let i = 0; i < length; i += 1) {
    if (!Object.hasOwn(value, i)) {
      throw new Error("Approval decision sparse arrays are not allowed.");
    }
    Object.defineProperty(copy, i, ownDataDescriptor(readDataProperty<T>(value, i)));
  }
  return copy;
}

function appendReviewLine(lines: string[], value: string): void {
  Object.defineProperty(lines, lines.length, ownDataDescriptor(value));
}

function snapshotDecisionForReport(
  rawDecision: ApprovalDecisionForReport,
  include: { headSha: boolean; policySha: boolean; statusContext: boolean },
): ApprovalDecisionForReport {
  const statusContext = include.statusContext
    ? readDataProperty<string>(rawDecision, "statusContext")!
    : "";
  const headSha = include.headSha ? readDataProperty<string>(rawDecision, "headSha")! : "";
  const policySha = include.policySha
    ? readDataProperty<string>(rawDecision, "policySha")!
    : "";
  const verdict = readDataProperty<ApprovalAction>(rawDecision, "verdict")!;
  const rawDeterministicErrors = readDataProperty<readonly string[]>(
    rawDecision,
    "deterministicErrors",
  );
  const deterministicErrors =
    rawDeterministicErrors === undefined ? undefined : copyArrayByIndex(rawDeterministicErrors);
  const rawErroredRuleIds = readDataProperty<readonly string[]>(rawDecision, "erroredRuleIds");
  const erroredRuleIds =
    rawErroredRuleIds === undefined ? undefined : copyArrayByIndex(rawErroredRuleIds);
  const requiredSeats = readDataProperty<number>(rawDecision, "requiredSeats")!;
  const usedFallbackDefault = readDataProperty<boolean>(rawDecision, "usedFallbackDefault")!;
  const matchedRuleIds = copyArrayByIndex(
    readDataProperty<readonly string[]>(rawDecision, "matchedRuleIds")!,
  );
  const classifierErrors = copyArrayByIndex(
    readDataProperty<readonly string[]>(rawDecision, "classifierErrors")!,
  );
  return {
    headSha,
    policySha,
    statusContext,
    verdict,
    requiredSeats,
    usedFallbackDefault,
    matchedRuleIds,
    classifierErrors,
    deterministicErrors,
    erroredRuleIds,
  };
}

/**
 * Format a safe, marked bot PR review comment summarizing an approval policy decision
 * using validated rule IDs and allowlisted classifier and deterministic failure codes only.
 */
export function formatApprovalReviewBody(mode: ApprovalsMode, decision: ApprovalDecisionForReport): string {
  if (!VALID_MODES.has(mode)) {
    throw new Error("Invalid approvals mode.");
  }
  decision = snapshotDecisionForReport(decision, {
    headSha: true,
    policySha: true,
    statusContext: false,
  });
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
    appendReviewLine(
      lines,
      `Classifier failures (${decision.classifierErrors.length}): ${uniqueCodes.join(", ")}`,
    );
  }

  if (decision.deterministicErrors && decision.deterministicErrors.length > 0) {
    const uniqueCodes = [
      ...new Set(decision.deterministicErrors.map(classifyDeterministicErrorCode)),
    ];
    appendReviewLine(
      lines,
      `Deterministic failures (${decision.deterministicErrors.length}): ${uniqueCodes.join(", ")}`,
    );
  }

  if (decision.erroredRuleIds && decision.erroredRuleIds.length > 0) {
    const shown = decision.erroredRuleIds.slice(0, 20).join(", ");
    const suffix =
      decision.erroredRuleIds.length > 20
        ? ` (+${decision.erroredRuleIds.length - 20} more)`
        : "";
    appendReviewLine(lines, `Errored rules: ${shown}${suffix}`);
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
    throw new Error("Invalid non-off approvals mode.");
  }
  decision = snapshotDecisionForReport(decision, {
    headSha: false,
    policySha: false,
    statusContext: false,
  });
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

  const classifierCount = decision.classifierErrors.length;
  const deterministicCount = decision.deterministicErrors?.length ?? 0;
  if (classifierCount > 0 || deterministicCount > 0 || (decision.erroredRuleIds?.length ?? 0) > 0) {
    const errorCount = classifierCount + deterministicCount;
    const statusDescription =
      errorCount === 0
        ? "Approvals fail-closed: rule evaluation error"
        : classifierCount > 0 && deterministicCount === 0
          ? `Approvals fail-closed: classifier error (${classifierCount})`
          : deterministicCount > 0 && classifierCount === 0
            ? `Approvals fail-closed: deterministic error (${deterministicCount})`
            : `Approvals fail-closed: evaluation error (${errorCount})`;
    return {
      statusState: "failure",
      statusDescription,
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
  const effectiveMode = readDataProperty<ApprovalsMode>(input, "effectiveMode")!;
  if (!VALID_MODES.has(effectiveMode)) {
    throw new Error("Invalid approvals mode.");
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

  const repo = readDataProperty<string>(input, "repo")!;
  const prNumber = readDataProperty<number>(input, "prNumber")!;
  const root = readDataProperty<string>(input, "root")!;
  const botClient = readDataProperty<ApprovalReportBotClient | null>(input, "botClient")!;
  const scanOutboundForLocalSecrets = readDataProperty<
    (arg: { root: string; text: string }) => Promise<{ ok: boolean; matchedSource: string | null }>
  >(input, "scanOutboundForLocalSecrets")!;
  const rawDecision = readDataProperty<ApprovalDecisionForReport>(input, "decision");
  if (!rawDecision || typeof rawDecision !== "object") {
    throw new Error("Invalid approval decision: expected object.");
  }

  const snapshot = snapshotDecisionForReport(rawDecision, {
    headSha: true,
    policySha: true,
    statusContext: true,
  });
  const statusContext = snapshot.statusContext;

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
