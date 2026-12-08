/**
 * Policy evaluator and dev-only auto-merge guard for default-branch `.claude/approvals.yml` (`PR 5B-4`).
 *
 * Trust boundary (Option A, matching `classifiers.ts` and `approval-runs.ts`):
 * - Trusted in-process boundary: Node/V8 runtime globals and host-supplied adapters
 *   (`loadFiles`, `executor`, `store`, `nowMs`, `signal`).
 * - Untrusted external data boundary (strictly validated & fail-closed): policy YAML/objects,
 *   classifier definitions, PR metadata/changedFiles/checkRuns/diffs/gate receipts, and
 *   auto-merge guard inputs (`pr`, `facts`, `decision`, `latestReviewRun`).
 */
import { createHash } from "node:crypto";
import { types } from "node:util";
import type { GateCheckRun, ParsedGateReceipt } from "../gates/container-gates.js";
import { parseRepoSlug } from "../github/repo-slug.js";
import { stripInvisible } from "../safety/invisible.js";
import { isSecretFilename } from "../safety/never-edit.js";
import { findSecrets } from "../safety/secrets.js";
import {
  ClassifierExecutionBudget,
  ClassifierRunCache,
  DEFAULT_MAX_CLASSIFIERS_PER_EVAL,
  type PinnedCachedClassifierEntry,
  computeClassifierComparisonKey,
  containsUnsafeReasonSecret,
  getClassifierBudgetSnapshot,
  getClassifierRunCacheScope,
  isClassifierEvidenceCompleteForCaching,
  isClassifierExecutionBudget,
  isClassifierRunCache,
  listClassifierRunCacheEntries,
  serializeClassifierRunCacheJson,
} from "./classifier-cache.js";
import {
  type ClassifierPromptFileInput,
  type ClassifierPromptPrInfo,
  DEFAULT_MAX_CLASSIFIER_DIFF_BYTES,
  MAX_CHANGED_FILES_INPUT,
  MAX_PROMPT_FILES_INPUT,
} from "./classifier-protocol.js";
import {
  type ClassifierCacheStoreReader,
  type ClassifierExecutor,
  type ClassifierFilesLoader,
  type RunClassifierOutcome,
  runClassifierWithCache,
  toEvaluatedClassifierInput,
} from "./classifiers.js";
import {
  type ApprovalClassifierErrorCode,
  type CombinedApprovalVerdict,
  type EvaluatedApprovalRuleInput,
  MAX_APPROVAL_RULES,
  combineApprovalRuleResults,
  strictestAction,
} from "./combiner.js";
import {
  type ApprovalChangedFile,
  type ApprovalFacts,
  type ApprovalPrInfo,
  type DeterministicErrorCode,
  buildApprovalFacts,
  evaluateDeterministicWhenDetailed,
} from "./facts.js";
import {
  type ApprovalAction,
  type ApprovalsPolicy,
  type LoadedClassifier,
  MAX_CLASSIFIER_COUNT,
  computePolicyBundleSha,
  parseApprovalsPolicy,
} from "./parser.js";
import type { ApprovalDecisionForReport } from "./reporter.js";

const FACTS_FINGERPRINT_DOMAIN = "ship-approvals-facts:v1";
const GIT_OR_SHA256_OID_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/iu;
const RESERVED_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const LINE_SPLIT_RE = /\r\n?|\n|\u2028|\u2029/gu;
const CONTROL_OR_IGN_RE = /[\u0000-\u001F\u007F-\u009F\u2028\u2029\p{Default_Ignorable_Code_Point}\p{Cf}]/u;
const MAX_CHECK_RUNS = 5_000;
const MAX_PR_LABELS = 500;
const MAX_CLASSIFIER_OUTCOMES = 10;
const MAX_SNAPSHOT_DEPTH = 12;
const MAX_POLICY_SNAPSHOT_NODES = 25_000;
const MAX_POLICY_CONTAINER_ENTRIES = 200;

const RECEIPT_KEYS = new Set([
  "repo",
  "base",
  "commit",
  "gate",
  "result",
  "passedCount",
  "failedCount",
  "skippedCount",
  "wall",
  "host",
  "bootstrap",
  "notRun",
  "sourceAuthor",
  "sourceKind",
]);

const MAP_SIZE_GETTER = Object.getOwnPropertyDescriptor(Map.prototype, "size")!.get!;
const MAP_ENTRIES = Map.prototype.entries;

export interface EvaluatedApprovalRuleResult {
  readonly ruleId: string;
  readonly action: ApprovalAction;
  readonly seats: number;
  readonly deterministicMatched: boolean;
  readonly deterministicIndeterminate: boolean;
  readonly deterministicErrorCode: DeterministicErrorCode | null;
  readonly failedReasons: readonly string[];
  readonly classifierResult: RunClassifierOutcome | null;
  readonly classifierErrorCode: ApprovalClassifierErrorCode | null;
  readonly matched: boolean;
}

export interface ApprovalDecision extends ApprovalDecisionForReport {
  readonly repo: string;
  readonly prNumber: number;
  readonly headSha: string;
  readonly baseBranch: string;
  readonly baseSha: string;
  readonly policySha: string;
  readonly maxDiffBytes: number;
  readonly defaultAction: ApprovalAction;
  readonly comparisonKey: string;
  readonly statusContext: string;
  readonly verdict: ApprovalAction;
  readonly requiredSeats: number;
  readonly usedFallbackDefault: boolean;
  readonly failClosedTriggered: boolean;
  readonly matchedRuleIds: readonly string[];
  readonly erroredRuleIds: readonly string[];
  readonly classifierErrors: readonly ApprovalClassifierErrorCode[];
  readonly deterministicErrors: readonly DeterministicErrorCode[];
  readonly classifierCallCount: number;
  readonly classifierCacheHits: number;
  readonly ruleResults: readonly EvaluatedApprovalRuleResult[];
  readonly classifierCache: Readonly<Record<string, PinnedCachedClassifierEntry>>;
  readonly classifierCacheJson: string;
  readonly verdictJson: string;
  readonly facts: ApprovalFacts;
}

export interface EvaluateApprovalsPolicyInput {
  readonly repo: string;
  readonly policyRaw: string;
  readonly classifiers: ReadonlyMap<string, LoadedClassifier>;
  readonly pr: ApprovalPrInfo;
  readonly baseSha: string;
  readonly checkRuns: readonly GateCheckRun[];
  readonly maxDiffBytes?: number;
  readonly files?: readonly ClassifierPromptFileInput[];
  readonly loadFiles?: ClassifierFilesLoader;
  readonly store?: ClassifierCacheStoreReader | null;
  readonly executor: ClassifierExecutor | null;
  readonly runCache?: ClassifierRunCache;
  readonly budget?: ClassifierExecutionBudget;
  readonly maxClassifierExecutions?: number;
  readonly classifierTimeoutMs?: number;
  readonly sandboxGateReceipt?: ParsedGateReceipt | null;
  readonly hasCloudroomBootstrap?: boolean;
  readonly signal?: AbortSignal;
  readonly nowMs?: () => number;
}

interface AuthenticatedDecisionRecord {
  readonly repoSlug: string;
  readonly repoLower: string;
  readonly prNumber: number;
  readonly headShaLower: string;
  readonly baseBranch: string;
  readonly baseShaLower: string;
  readonly policyShaLower: string;
  readonly maxDiffBytes: number;
  readonly comparisonKey: string;
  readonly factsFingerprint: string;
  readonly verdict: ApprovalAction;
  readonly requiredSeats: number;
  readonly failClosedTriggered: boolean;
  readonly classifierErrorsCount: number;
  readonly deterministicErrorsCount: number;
  readonly erroredRuleIdsCount: number;
}

const AUTHENTICATED_DECISIONS = new WeakMap<ApprovalDecision, AuthenticatedDecisionRecord>();

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value) || types.isProxy(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === null || proto === Object.prototype;
}

function assertCleanObject(value: unknown, label: string, maxProps?: number): Record<string, unknown> {
  if (!isPlainRecord(value)) throw new Error(`${label} must be a plain object.`);
  if (Object.getOwnPropertySymbols(value).length > 0) {
    throw new Error(`${label} symbol properties are disallowed.`);
  }
  const names = Object.getOwnPropertyNames(value);
  if (maxProps !== undefined && names.length > maxProps) {
    throw new Error(`${label} exceeds maximum property count.`);
  }
  for (let i = 0; i < names.length; i += 1) {
    const key = names[i]!;
    if (RESERVED_KEYS.has(key)) throw new Error(`${label} reserved key is disallowed.`);
    const desc = Object.getOwnPropertyDescriptor(value, key);
    if (!desc || !Object.hasOwn(desc, "value") || !desc.enumerable) {
      throw new Error(`${label} must contain only enumerable own data properties.`);
    }
  }
  return value;
}

function snapshotDenseArray<T>(
  value: unknown,
  mapItem: (item: unknown, index: number) => T,
  label: string,
  maxLength: number,
): readonly T[] {
  if (!Array.isArray(value) || types.isProxy(value) || Object.getPrototypeOf(value) !== Array.prototype) {
    throw new Error(`${label} must be an Array.`);
  }
  if (Object.getOwnPropertySymbols(value).length > 0) {
    throw new Error(`${label} symbol properties are disallowed.`);
  }
  const len = value.length;
  if (!Number.isInteger(len) || len < 0 || len > maxLength) {
    throw new Error(`${label} exceeds limit.`);
  }
  const names = Object.getOwnPropertyNames(value);
  if (names.length !== len + 1) throw new Error(`${label} must be dense.`);
  for (let i = 0; i < names.length; i += 1) {
    const key = names[i]!;
    if (key === "length") continue;
    if (RESERVED_KEYS.has(key)) throw new Error(`${label} reserved key is disallowed.`);
    const desc = Object.getOwnPropertyDescriptor(value, key);
    if (!desc || !Object.hasOwn(desc, "value") || !desc.enumerable) {
      throw new Error(`${label} must contain only enumerable own data properties.`);
    }
  }
  const out = new Array<T>(len);
  for (let i = 0; i < len; i += 1) {
    const desc = Object.getOwnPropertyDescriptor(value, String(i));
    if (!desc || !Object.hasOwn(desc, "value") || !desc.enumerable) throw new Error(`${label} must be dense.`);
    out[i] = mapItem(desc.value, i);
  }
  return Object.freeze(out);
}

function snapshotPlainData(
  value: unknown,
  label: string,
  depth = 0,
  budget: { remaining: number } = { remaining: MAX_POLICY_SNAPSHOT_NODES },
  ancestors: Set<object> = new Set(),
): unknown {
  if (depth > MAX_SNAPSHOT_DEPTH) throw new Error(`${label} exceeds maximum nesting depth.`);
  budget.remaining -= 1;
  if (budget.remaining < 0) throw new Error(`${label} exceeds maximum snapshot node budget.`);

  if (value === null || value === undefined) return value;
  const t = typeof value;
  if (t === "string" || t === "number" || t === "boolean") return value;
  if (t !== "object") throw new Error(`${label} contains unsupported value type.`);
  const objVal = value as object;
  if (types.isProxy(objVal)) throw new Error(`${label} must not be a Proxy.`);
  if (ancestors.has(objVal)) throw new Error(`${label} contains circular references.`);

  ancestors.add(objVal);
  try {
    if (Array.isArray(objVal)) {
      return [
        ...snapshotDenseArray(
          objVal,
          (item) => snapshotPlainData(item, label, depth + 1, budget, ancestors),
          label,
          MAX_POLICY_CONTAINER_ENTRIES,
        ),
      ];
    }
    const obj = assertCleanObject(objVal, label, MAX_POLICY_CONTAINER_ENTRIES);
    const keys = Object.getOwnPropertyNames(obj);
    const out: Record<string, unknown> = {};
    for (let i = 0; i < keys.length; i += 1) {
      const key = keys[i]!;
      const desc = Object.getOwnPropertyDescriptor(obj, key)!;
      out[key] = snapshotPlainData(desc.value, label, depth + 1, budget, ancestors);
    }
    return out;
  } finally {
    ancestors.delete(objVal);
  }
}

function freezeCopy<T extends Record<string, unknown>>(obj: T): T {
  const copy = {} as Record<string, unknown>;
  for (const key of Object.getOwnPropertyNames(obj)) {
    const desc = Object.getOwnPropertyDescriptor(obj, key)!;
    Object.defineProperty(copy, key, { value: desc.value, writable: true, enumerable: true, configurable: true });
  }
  return Object.freeze(copy) as T;
}

function createAbortError(): Error {
  const err = new Error("Approval policy evaluation aborted.");
  err.name = "AbortError";
  return err;
}

function hasLoneSurrogate(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) return true;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function hasAnyLineSecret(text: string): boolean {
  return findSecrets(text).length > 0 || text.split(LINE_SPLIT_RE).some(containsUnsafeReasonSecret);
}

function assertSecretFreePolicy(policy: ApprovalsPolicy): void {
  if (hasAnyLineSecret(policy.status_context)) {
    throw new Error("policy.status_context rejected because it contains unsafe secret content.");
  }
  for (let i = 0; i < policy.rules.length; i += 1) {
    const rule = policy.rules[i]!;
    if (hasAnyLineSecret(rule.id)) {
      throw new Error("policy rule id rejected because it contains unsafe secret content.");
    }
    if (rule.description !== undefined && hasAnyLineSecret(rule.description)) {
      throw new Error("policy rule description rejected because it contains unsafe secret content.");
    }
    if (rule.classifier !== undefined) {
      if (hasAnyLineSecret(rule.classifier.name) || hasAnyLineSecret(rule.classifier.expect)) {
        throw new Error("policy classifier predicate rejected because it contains unsafe secret content.");
      }
    }
  }
}

function isSafeSingleLineReceiptText(value: unknown, maxLen: number, allowEmpty = false): value is string {
  if (typeof value !== "string" || value.length > maxLen) return false;
  if (hasLoneSurrogate(value) || CONTROL_OR_IGN_RE.test(value) || stripInvisible(value) !== value) return false;
  if (/<!--/u.test(value) || /<\s*\/?\s*blockquote(?=[\s>/]|$)/iu.test(value)) return false;
  const trimmed = value.trim();
  if (!allowEmpty && trimmed.length === 0) return false;
  if (value !== trimmed) return false;
  return !hasAnyLineSecret(value);
}

function isNullableSafeNonNegativeInt(val: unknown): val is number | null {
  return val === null || (typeof val === "number" && Number.isSafeInteger(val) && val >= 0);
}

function hasInvalidReceiptPassingCounts(receipt: {
  readonly passedCount: number | null;
  readonly failedCount: number | null;
  readonly skippedCount: number | null;
}): boolean {
  if (receipt.failedCount !== null && receipt.failedCount > 0) return true;
  if (receipt.passedCount === 0) return true;
  if (receipt.passedCount === null && receipt.skippedCount !== null && receipt.skippedCount > 0) return true;
  return false;
}

function validateAndProjectGateReceipt(raw: unknown, label: string): ParsedGateReceipt {
  const obj = assertCleanObject(raw, label, RECEIPT_KEYS.size);
  const keys = Object.getOwnPropertyNames(obj);
  if (keys.length !== RECEIPT_KEYS.size) {
    throw new Error(`${label} has invalid field count.`);
  }
  for (let i = 0; i < keys.length; i += 1) {
    if (!RECEIPT_KEYS.has(keys[i]!)) throw new Error(`${label} contains unexpected field.`);
  }

  if (!isSafeSingleLineReceiptText(obj.repo, 256) || parseRepoSlug(obj.repo) === null || /\s+base:/iu.test(obj.repo)) {
    throw new Error(`${label}.repo invalid.`);
  }
  if (!isSafeSingleLineReceiptText(obj.base, 256)) {
    throw new Error(`${label}.base invalid.`);
  }
  if (typeof obj.commit !== "string" || !GIT_OR_SHA256_OID_RE.test(obj.commit)) {
    throw new Error(`${label}.commit invalid.`);
  }
  if (!isSafeSingleLineReceiptText(obj.gate, 256)) {
    throw new Error(`${label}.gate invalid.`);
  }
  if (obj.result !== "PASS" && obj.result !== "FAIL") {
    throw new Error(`${label}.result invalid.`);
  }
  if (
    !isNullableSafeNonNegativeInt(obj.passedCount) ||
    !isNullableSafeNonNegativeInt(obj.failedCount) ||
    !isNullableSafeNonNegativeInt(obj.skippedCount)
  ) {
    throw new Error(`${label} counts invalid.`);
  }
  for (const field of ["wall", "host", "bootstrap", "sourceAuthor", "sourceKind"] as const) {
    const val = obj[field];
    if (val !== null && !isSafeSingleLineReceiptText(val, 512)) {
      throw new Error(`${label}.${field} invalid.`);
    }
  }
  if (obj.notRun !== null && !isSafeSingleLineReceiptText(obj.notRun, 512, true)) {
    throw new Error(`${label}.notRun invalid.`);
  }

  const projected: ParsedGateReceipt = Object.freeze({
    repo: obj.repo,
    base: obj.base,
    commit: obj.commit.toLowerCase(),
    gate: obj.gate,
    result: obj.result,
    passedCount: obj.passedCount === 0 ? 0 : obj.passedCount,
    failedCount: obj.failedCount === 0 ? 0 : obj.failedCount,
    skippedCount: obj.skippedCount === 0 ? 0 : obj.skippedCount,
    wall: obj.wall as string | null,
    host: obj.host as string | null,
    bootstrap: obj.bootstrap as string | null,
    notRun: obj.notRun as string | null,
    sourceAuthor: obj.sourceAuthor as string | null,
    sourceKind: obj.sourceKind as string | null,
  });

  if (projected.result === "PASS" && hasInvalidReceiptPassingCounts(projected)) {
    throw new Error(`${label} PASS counts invalid.`);
  }
  return projected;
}

function snapshotOptionalGateReceipt(raw: unknown): ParsedGateReceipt | null {
  if (raw === null || raw === undefined) return null;
  return validateAndProjectGateReceipt(raw, "sandboxGateReceipt");
}

function snapshotPrInfo(raw: unknown): {
  readonly prSnapshot: ApprovalPrInfo;
  readonly promptPrSnapshot: ClassifierPromptPrInfo;
  readonly headShaLower: string;
} {
  const obj = assertCleanObject(raw, "pr", 24);
  if (typeof obj.number !== "number" || !Number.isSafeInteger(obj.number) || obj.number <= 0) {
    throw new Error("pr.number must be a positive safe integer.");
  }
  if (
    typeof obj.title !== "string" ||
    typeof obj.headBranch !== "string" ||
    obj.headBranch.length === 0 ||
    typeof obj.baseBranch !== "string" ||
    obj.baseBranch.length === 0 ||
    typeof obj.headSha !== "string" ||
    !GIT_OR_SHA256_OID_RE.test(obj.headSha) ||
    typeof obj.authorLogin !== "string" ||
    typeof obj.authorAssociation !== "string" ||
    typeof obj.isDraft !== "boolean"
  ) {
    throw new Error("pr metadata is invalid.");
  }

  const headShaLower = obj.headSha.toLowerCase();
  const labels = snapshotDenseArray(
    obj.labels,
    (item, idx) => {
      if (typeof item !== "string") throw new Error(`pr.labels[${idx}] must be a string.`);
      return item;
    },
    "pr.labels",
    MAX_PR_LABELS,
  );
  const collisionLabels =
    obj.collisionLabels === undefined
      ? undefined
      : snapshotDenseArray(
          obj.collisionLabels,
          (item, idx) => {
            if (typeof item !== "string") throw new Error(`pr.collisionLabels[${idx}] must be a string.`);
            return item;
          },
          "pr.collisionLabels",
          MAX_PR_LABELS,
        );

  const promptFilesOut: Array<{
    readonly path: string;
    readonly previousPath?: string | null;
    readonly additions: number;
    readonly deletions: number;
  }> = [];

  const changedFiles = snapshotDenseArray<ApprovalChangedFile>(
    obj.changedFiles,
    (item, idx) => {
      const f = assertCleanObject(item, `pr.changedFiles[${idx}]`, 16);
      if (typeof f.path !== "string" || f.path.length === 0) {
        throw new Error(`pr.changedFiles[${idx}].path invalid.`);
      }
      if (
        f.previousPath !== undefined &&
        f.previousPath !== null &&
        (typeof f.previousPath !== "string" || f.previousPath.length === 0)
      ) {
        throw new Error(`pr.changedFiles[${idx}].previousPath invalid.`);
      }
      if (
        typeof f.additions !== "number" ||
        !Number.isSafeInteger(f.additions) ||
        f.additions < 0 ||
        typeof f.deletions !== "number" ||
        !Number.isSafeInteger(f.deletions) ||
        f.deletions < 0
      ) {
        throw new Error(`pr.changedFiles[${idx}] line counts invalid.`);
      }
      const normalizedFile = Object.freeze({
        path: f.path,
        ...(f.previousPath !== undefined ? { previousPath: f.previousPath } : {}),
        additions: f.additions === 0 ? 0 : f.additions,
        deletions: f.deletions === 0 ? 0 : f.deletions,
      });
      promptFilesOut[idx] = normalizedFile;
      return normalizedFile;
    },
    "pr.changedFiles",
    MAX_CHANGED_FILES_INPUT,
  );

  const prSnapshot: ApprovalPrInfo = Object.freeze({
    number: obj.number,
    title: obj.title,
    headBranch: obj.headBranch,
    headSha: obj.headSha,
    baseBranch: obj.baseBranch,
    authorLogin: obj.authorLogin,
    authorAssociation: obj.authorAssociation,
    labels,
    ...(collisionLabels !== undefined ? { collisionLabels } : {}),
    isDraft: obj.isDraft,
    changedFiles,
  });

  const promptPrSnapshot: ClassifierPromptPrInfo = Object.freeze({
    number: obj.number,
    title: obj.title,
    headBranch: obj.headBranch,
    headSha: headShaLower,
    baseBranch: obj.baseBranch,
    changedFiles: Object.freeze(promptFilesOut),
  });

  return { prSnapshot, promptPrSnapshot, headShaLower };
}

function snapshotPromptFiles(raw: unknown): readonly ClassifierPromptFileInput[] {
  return snapshotDenseArray<ClassifierPromptFileInput>(
    raw,
    (item, idx) => {
      const f = assertCleanObject(item, `files[${idx}]`, 16);
      if (typeof f.path !== "string" || f.path.length === 0) throw new Error(`files[${idx}].path invalid.`);
      if (f.changeType !== "added" && f.changeType !== "deleted" && f.changeType !== "modified" && f.changeType !== "renamed") {
        throw new Error(`files[${idx}].changeType invalid.`);
      }
      if (f.previousPath !== undefined && f.previousPath !== null && (typeof f.previousPath !== "string" || f.previousPath.length === 0)) {
        throw new Error(`files[${idx}].previousPath invalid.`);
      }
      if ((f.oldContent !== null && typeof f.oldContent !== "string") || (f.newContent !== null && typeof f.newContent !== "string")) {
        throw new Error(`files[${idx}] contents invalid.`);
      }
      if (f.isBinary !== undefined && typeof f.isBinary !== "boolean") {
        throw new Error(`files[${idx}].isBinary invalid.`);
      }
      const prevPath = f.previousPath === undefined ? null : f.previousPath;
      if (
        (f.changeType === "added" && (f.oldContent !== null || prevPath !== null)) ||
        (f.changeType === "deleted" && (f.newContent !== null || prevPath !== null)) ||
        (f.changeType === "modified" && prevPath !== null)
      ) {
        throw new Error(`files[${idx}] has invalid fields for changeType "${f.changeType}".`);
      }
      return freezeCopy(f) as unknown as ClassifierPromptFileInput;
    },
    "files",
    MAX_PROMPT_FILES_INPUT,
  );
}

function countContentLines(content: string): number {
  if (content.length === 0) return 0;
  const lines = content.split(LINE_SPLIT_RE);
  const last = content.charCodeAt(content.length - 1);
  return last === 0x0a || last === 0x0d || last === 0x2028 || last === 0x2029
    ? lines.length - 1
    : lines.length;
}

/**
 * Reject diff entries whose path, duplicate path, rename metadata, polarity, or supplied non-binary
 * content contradicts `pr.changedFiles`, while allowing omitted sides (`oldContent: null` / `newContent: null`
 * or partial valid subsets) so incomplete diffs stay uncached (`cacheable: false`).
 */
function assertFilesConsistentWithChangedFiles(
  changedFiles: readonly ClassifierPromptPrInfo["changedFiles"][number][],
  files: readonly ClassifierPromptFileInput[],
): void {
  const summaryByExactPath = new Map<string, ClassifierPromptPrInfo["changedFiles"][number] | null>();
  for (let i = 0; i < changedFiles.length; i += 1) {
    const cf = changedFiles[i]!;
    summaryByExactPath.set(cf.path, summaryByExactPath.has(cf.path) ? null : cf);
  }

  const seenFilePaths = new Set<string>();
  for (let i = 0; i < files.length; i += 1) {
    const file = files[i]!;
    if (seenFilePaths.has(file.path)) {
      throw new Error(`Duplicate prompt diff entry for file at index ${i}.`);
    }
    seenFilePaths.add(file.path);

    const summary = summaryByExactPath.get(file.path);
    if (summary === undefined || summary === null) {
      throw new Error(`Prompt diff entry at index ${i} does not match a unique PR changedFile entry.`);
    }

    const summaryPrev = summary.previousPath ?? null;
    const filePrev = file.previousPath ?? null;
    if (summaryPrev !== null) {
      if (file.changeType !== "renamed" || (filePrev !== null && filePrev !== summaryPrev)) {
        throw new Error(`Prompt diff entry at index ${i} conflicts with rename metadata in PR summary.`);
      }
    } else if (file.changeType === "renamed" || filePrev !== null) {
      throw new Error(`Prompt diff entry at index ${i} specifies unexpected rename metadata.`);
    }

    if (file.changeType === "added" && summary.deletions > 0) {
      throw new Error(`Prompt diff entry at index ${i} marked added despite deletions in PR summary.`);
    }
    if (file.changeType === "deleted" && summary.additions > 0) {
      throw new Error(`Prompt diff entry at index ${i} marked deleted despite additions in PR summary.`);
    }

    if (!file.isBinary) {
      if (
        (file.changeType === "modified" || file.changeType === "renamed") &&
        typeof file.oldContent === "string" &&
        typeof file.newContent === "string"
      ) {
        if (file.oldContent === file.newContent && (summary.additions > 0 || summary.deletions > 0)) {
          throw new Error(`Prompt diff entry at index ${i} has identical contents despite summary line changes.`);
        }
        if (file.oldContent !== file.newContent && summary.additions === 0 && summary.deletions === 0) {
          throw new Error(`Prompt diff entry at index ${i} has differing contents despite zero summary changes.`);
        }
      } else if (file.changeType === "added" && typeof file.newContent === "string") {
        if (countContentLines(file.newContent) !== summary.additions) {
          throw new Error(`Prompt diff entry at index ${i} added content length conflicts with summary additions.`);
        }
      } else if (file.changeType === "deleted" && typeof file.oldContent === "string") {
        if (countContentLines(file.oldContent) !== summary.deletions) {
          throw new Error(`Prompt diff entry at index ${i} deleted content length conflicts with summary deletions.`);
        }
      }
    }
  }
}

function snapshotCheckRuns(raw: unknown): readonly GateCheckRun[] {
  return snapshotDenseArray<GateCheckRun>(
    raw,
    (item, idx) => {
      const c = assertCleanObject(item, `checkRuns[${idx}]`, 16);
      if (typeof c.status !== "string" || (c.conclusion !== null && typeof c.conclusion !== "string")) {
        throw new Error(`checkRuns[${idx}] status/conclusion invalid.`);
      }
      return Object.freeze({ status: c.status, conclusion: c.conclusion });
    },
    "checkRuns",
    MAX_CHECK_RUNS,
  );
}

type ClassifierSnapshotEntry =
  | { readonly ok: true; readonly def: LoadedClassifier }
  | { readonly ok: false };

function snapshotClassifiersMap(raw: unknown): Map<string, ClassifierSnapshotEntry> {
  if (raw === null || typeof raw !== "object" || types.isProxy(raw)) {
    throw new Error("classifiers must be a plain Map.");
  }
  if (!types.isMap(raw) || Object.getPrototypeOf(raw) !== Map.prototype) {
    throw new Error("classifiers must be a plain Map.");
  }
  if (Object.getOwnPropertyNames(raw).length > 0 || Object.getOwnPropertySymbols(raw).length > 0) {
    throw new Error("classifiers Map must not have own properties or symbols.");
  }
  const size = MAP_SIZE_GETTER.call(raw) as number;
  if (!Number.isSafeInteger(size) || size < 0 || size > MAX_CLASSIFIER_COUNT) {
    throw new Error(`classifiers count (${size}) exceeds maximum allowed (${MAX_CLASSIFIER_COUNT}).`);
  }
  const out = new Map<string, ClassifierSnapshotEntry>();
  for (const [key, defRaw] of MAP_ENTRIES.call(raw) as IterableIterator<[unknown, unknown]>) {
    if (typeof key !== "string" || RESERVED_KEYS.has(key)) {
      throw new Error("classifiers map contains an invalid key.");
    }
    try {
      const obj = assertCleanObject(defRaw, "classifier", 16);
      const copy: Record<string, unknown> = {};
      for (const prop of Object.getOwnPropertyNames(obj)) {
        const desc = Object.getOwnPropertyDescriptor(obj, prop)!;
        if (prop === "outcomes") {
          copy[prop] = snapshotDenseArray(
            desc.value,
            (item, idx) => {
              if (typeof item !== "string") throw new Error(`outcomes[${idx}] must be string.`);
              return item;
            },
            "classifier.outcomes",
            MAX_CLASSIFIER_OUTCOMES,
          );
        } else {
          copy[prop] = desc.value;
        }
      }
      out.set(key, { ok: true, def: Object.freeze(copy) as unknown as LoadedClassifier });
    } catch {
      out.set(key, { ok: false });
    }
  }
  return out;
}

const DETERMINISTIC_REASON_REWRITES: readonly (readonly [string, string])[] = [
  ["all_paths_match: glob evaluation work budget exceeded", "all_paths_match: glob evaluation work budget exceeded"],
  ["all_paths_match: PR has no changed file paths", "all_paths_match: PR has no changed file paths"],
  ["all_paths_match:", "all_paths_match: changed files outside allowed globs"],
  ["any_path_matches: glob evaluation work budget exceeded", "any_path_matches: glob evaluation work budget exceeded"],
  ["any_path_matches: unsupported or invalid changed file path", "any_path_matches: unsupported or invalid changed file path"],
  ["any_path_matches:", "any_path_matches: no changed file matched"],
  ["no_path_matches: glob evaluation work budget exceeded", "no_path_matches: glob evaluation work budget exceeded"],
  ["no_path_matches:", "no_path_matches: excluded or unsafe file(s) touched"],
  ["max_changed_files:", "max_changed_files: changed file count exceeds limit"],
  ["max_changed_lines:", "max_changed_lines: changed line count exceeds limit"],
  ["base_branches:", "base_branches: PR base branch not allowlisted"],
  ["authors:", "authors: PR author not allowlisted"],
  ["author_associations:", "author_associations: PR author association not allowlisted"],
  ["labels_include:", "labels_include: required label(s) missing"],
  ["labels_exclude:", "labels_exclude: disallowed label(s) present"],
  ["no_never_edit_paths: expected", "no_never_edit_paths: expected protected/secret file(s) to be touched, got none"],
  ["no_never_edit_paths:", "no_never_edit_paths: protected/secret files touched"],
];

function sanitizeDeterministicFailureReasons(reasons: readonly string[]): readonly string[] {
  const out = new Array<string>(reasons.length);
  for (let i = 0; i < reasons.length; i += 1) {
    const raw = reasons[i]!;
    let mapped: string | null = null;
    for (let j = 0; j < DETERMINISTIC_REASON_REWRITES.length; j += 1) {
      const [prefix, replacement] = DETERMINISTIC_REASON_REWRITES[j]!;
      if (raw.startsWith(prefix)) {
        mapped = replacement;
        break;
      }
    }
    if (mapped === null) {
      const safeSimple =
        (raw.startsWith("is_draft:") || raw.startsWith("ci_green:") || raw.startsWith("gate_receipt_pass:")) &&
        raw.length <= 240 &&
        !hasLoneSurrogate(raw) &&
        !CONTROL_OR_IGN_RE.test(raw) &&
        stripInvisible(raw) === raw &&
        !hasAnyLineSecret(raw);
      mapped = safeSimple ? raw : "deterministic predicate failed";
    }
    out[i] = mapped;
  }
  return Object.freeze(out);
}

function buildRuleFailureReasons(
  classifierName: string,
  expectedOutcome: string,
  outcome: RunClassifierOutcome,
): readonly string[] {
  if (!outcome.ok) {
    return Object.freeze([`classifier "${classifierName}": ${outcome.errorCode}`]);
  }
  if (!outcome.passed) {
    return Object.freeze([
      `classifier "${classifierName}": outcome "${outcome.outcome}" did not match expected "${expectedOutcome}"`,
    ]);
  }
  return Object.freeze([]);
}

function finalizeCombinedWithIndeterminate(
  combined: CombinedApprovalVerdict,
  indeterminateRules: readonly {
    readonly ruleId: string;
    readonly action: ApprovalAction;
    readonly seats: number;
    readonly errorCode: DeterministicErrorCode;
  }[],
): {
  readonly verdict: ApprovalAction;
  readonly requiredSeats: number;
  readonly usedFallbackDefault: boolean;
  readonly failClosedTriggered: boolean;
  readonly matchedRuleIds: readonly string[];
  readonly erroredRuleIds: readonly string[];
  readonly classifierErrors: readonly ApprovalClassifierErrorCode[];
  readonly deterministicErrors: readonly DeterministicErrorCode[];
} {
  if (indeterminateRules.length === 0) {
    return {
      verdict: combined.verdict,
      requiredSeats: combined.requiredSeats,
      usedFallbackDefault: combined.usedFallbackDefault,
      failClosedTriggered: combined.failClosedTriggered,
      matchedRuleIds: combined.matchedRuleIds,
      erroredRuleIds: combined.erroredRuleIds,
      classifierErrors: combined.classifierErrors,
      deterministicErrors: Object.freeze([]),
    };
  }

  let verdict = combined.verdict;
  let requiredSeats = combined.requiredSeats;
  const erroredSet = new Set<string>(combined.erroredRuleIds);
  const erroredList = [...combined.erroredRuleIds];
  const detErrors = new Array<DeterministicErrorCode>(indeterminateRules.length);

  for (let i = 0; i < indeterminateRules.length; i += 1) {
    const r = indeterminateRules[i]!;
    verdict = strictestAction(verdict, strictestAction("comment", r.action));
    requiredSeats = Math.max(requiredSeats, 1, r.seats);
    detErrors[i] = r.errorCode;
    if (!erroredSet.has(r.ruleId)) {
      erroredSet.add(r.ruleId);
      erroredList[erroredList.length] = r.ruleId;
    }
  }

  return {
    verdict,
    requiredSeats,
    usedFallbackDefault: false,
    failClosedTriggered: true,
    matchedRuleIds: combined.matchedRuleIds,
    erroredRuleIds: Object.freeze(erroredList),
    classifierErrors: combined.classifierErrors,
    deterministicErrors: Object.freeze(detErrors),
  };
}

function formatVerdictJson(combined: {
  readonly verdict: ApprovalAction;
  readonly requiredSeats: number;
  readonly matchedRuleIds: readonly string[];
  readonly classifierErrors: readonly ApprovalClassifierErrorCode[];
  readonly deterministicErrors: readonly DeterministicErrorCode[];
  readonly erroredRuleIds: readonly string[];
}): string {
  return JSON.stringify({
    verdict: combined.verdict,
    requiredSeats: combined.requiredSeats,
    matchedRuleIds: combined.matchedRuleIds,
    classifierErrors: combined.classifierErrors,
    ...(combined.deterministicErrors.length > 0 ? { deterministicErrors: combined.deterministicErrors } : {}),
    ...(combined.erroredRuleIds.length > 0 ? { erroredRuleIds: combined.erroredRuleIds } : {}),
  });
}

function hashUtf16(hash: ReturnType<typeof createHash>, value: string): void {
  const len = Buffer.allocUnsafe(4);
  len.writeUInt32BE(value.length, 0);
  hash.update(len);
  hash.update(Buffer.from(value, "utf16le"));
}

function hashOptionalUtf16(hash: ReturnType<typeof createHash>, value: string | null): void {
  if (value === null) {
    hash.update(Buffer.from([0]));
    return;
  }
  hash.update(Buffer.from([1]));
  hashUtf16(hash, value);
}

function hashFactsCount(hash: ReturnType<typeof createHash>, value: number): void {
  if (value === Number.POSITIVE_INFINITY) {
    hash.update(Buffer.from([0]));
    return;
  }
  hash.update(Buffer.from([1]));
  const buf = Buffer.allocUnsafe(8);
  buf.writeBigUInt64BE(BigInt(value), 0);
  hash.update(buf);
}

function hashOptionalCount(hash: ReturnType<typeof createHash>, value: number | null): void {
  if (value === null) {
    hash.update(Buffer.from([0]));
    return;
  }
  hash.update(Buffer.from([1]));
  hashFactsCount(hash, value);
}

function hashStringList(hash: ReturnType<typeof createHash>, items: readonly string[]): void {
  hashFactsCount(hash, items.length);
  let aggregateLength = 0;
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i]!;
    if (item.length > 64 * 1024) throw new Error("Facts fingerprint string exceeds size budget.");
    aggregateLength += item.length;
    if (aggregateLength > 4 * 1024 * 1024) {
      throw new Error("Facts fingerprint aggregate string size exceeds budget.");
    }
    hashUtf16(hash, item);
  }
}

function computeFactsFingerprint(facts: ApprovalFacts, validatedReceipt: ParsedGateReceipt | null): string {
  const hash = createHash("sha256");
  hashUtf16(hash, FACTS_FINGERPRINT_DOMAIN);
  hashStringList(hash, facts.changedPaths);
  hashFactsCount(hash, facts.totalChangedFiles);
  hashFactsCount(hash, facts.totalChangedLines);
  hashUtf16(hash, facts.baseBranch);
  hashUtf16(hash, facts.authorLogin);
  hashUtf16(hash, facts.authorAssociation);
  hashStringList(hash, facts.labels);
  hashStringList(hash, facts.collisionLabels);
  hash.update(Buffer.from([facts.isDraft ? 1 : 0]));
  hashStringList(hash, facts.touchedNeverEditPaths);
  hashFactsCount(hash, facts.failingChecks);
  hashFactsCount(hash, facts.pendingChecks);
  hashFactsCount(hash, facts.totalChecks);
  hash.update(Buffer.from([facts.ciGreen ? 1 : 0]));
  hashUtf16(hash, facts.gateSource);
  hash.update(Buffer.from([facts.gateSatisfied ? 1 : 0]));
  hash.update(Buffer.from([facts.hasCloudroomBootstrap ? 1 : 0]));

  if (validatedReceipt === null) {
    hash.update(Buffer.from([0]));
  } else {
    hash.update(Buffer.from([1]));
    hashUtf16(hash, validatedReceipt.repo);
    hashUtf16(hash, validatedReceipt.base);
    hashUtf16(hash, validatedReceipt.commit);
    hashUtf16(hash, validatedReceipt.gate);
    hashUtf16(hash, validatedReceipt.result);
    hashOptionalCount(hash, validatedReceipt.passedCount);
    hashOptionalCount(hash, validatedReceipt.failedCount);
    hashOptionalCount(hash, validatedReceipt.skippedCount);
    hashOptionalUtf16(hash, validatedReceipt.wall);
    hashOptionalUtf16(hash, validatedReceipt.host);
    hashOptionalUtf16(hash, validatedReceipt.bootstrap);
    hashOptionalUtf16(hash, validatedReceipt.notRun);
    hashOptionalUtf16(hash, validatedReceipt.sourceAuthor);
    hashOptionalUtf16(hash, validatedReceipt.sourceKind);
  }
  return hash.digest("hex");
}

function redactFactMetadata(values: readonly string[]): string[] {
  return values.map((value) =>
    hasAnyLineSecret(value) || isSecretFilename(value) ? "[redacted]" : value,
  );
}

function publicApprovalFacts(facts: ApprovalFacts): ApprovalFacts {
  return {
    ...facts,
    changedPaths: redactFactMetadata(facts.changedPaths),
    labels: redactFactMetadata(facts.labels),
    collisionLabels: redactFactMetadata(facts.collisionLabels),
    touchedNeverEditPaths: redactFactMetadata(facts.touchedNeverEditPaths),
  };
}

/**
 * Evaluate default-branch `.claude/approvals.yml` rules:
 * 1) validate/snapshot all untrusted inputs and compute free deterministic facts,
 * 2) run cached `(head_sha, classifier_sha)` LLM classifiers sequentially ONLY when free facts pass,
 * 3) fail closed on classifier or indeterminate deterministic errors and serialize audit/cache state.
 */
export async function evaluateApprovalsPolicy(
  input: EvaluateApprovalsPolicyInput,
): Promise<ApprovalDecision> {
  if (!isPlainRecord(input)) {
    throw new Error("evaluateApprovalsPolicy input must be a plain object.");
  }
  assertCleanObject(input, "input", 32);

  const signal = input.signal ?? null;
  if (signal !== null && !(signal instanceof AbortSignal)) {
    throw new Error("signal must be an AbortSignal.");
  }
  if (signal?.aborted) {
    throw createAbortError();
  }

  const nowMs = input.nowMs;
  if (nowMs !== undefined && typeof nowMs !== "function") {
    throw new Error("nowMs must be a function.");
  }

  const executor = input.executor;
  if (executor !== null && typeof executor !== "function") {
    throw new Error("executor must be a function or null.");
  }

  const loadFiles = input.loadFiles ?? null;
  if (loadFiles !== null && typeof loadFiles !== "function") {
    throw new Error("loadFiles must be a function.");
  }

  const store = input.store ?? null;
  if (
    store !== null &&
    (typeof store !== "object" || Array.isArray(store) || typeof store.getCachedClassifierResult !== "function")
  ) {
    throw new Error("store must expose getCachedClassifierResult().");
  }

  const classifierTimeoutMs = input.classifierTimeoutMs;
  if (
    classifierTimeoutMs !== undefined &&
    (typeof classifierTimeoutMs !== "number" || !Number.isFinite(classifierTimeoutMs) || classifierTimeoutMs <= 0)
  ) {
    throw new Error("classifierTimeoutMs must be a finite positive number.");
  }

  const maxDiffBytes = input.maxDiffBytes ?? DEFAULT_MAX_CLASSIFIER_DIFF_BYTES;
  if (typeof maxDiffBytes !== "number" || !Number.isSafeInteger(maxDiffBytes) || maxDiffBytes <= 0) {
    throw new Error("maxDiffBytes must be a positive safe integer.");
  }

  if (input.hasCloudroomBootstrap !== undefined && typeof input.hasCloudroomBootstrap !== "boolean") {
    throw new Error("hasCloudroomBootstrap must be a boolean.");
  }
  const hasCloudroomBootstrap = Boolean(input.hasCloudroomBootstrap);

  const parsedRepo = typeof input.repo === "string" && input.repo.length > 0 ? parseRepoSlug(input.repo) : null;
  if (!parsedRepo) {
    throw new Error("Invalid repository slug: expected owner/name.");
  }
  const repoSlug = parsedRepo.slug;
  const repoLower = repoSlug.toLowerCase();

  if (typeof input.baseSha !== "string" || !GIT_OR_SHA256_OID_RE.test(input.baseSha)) {
    throw new Error("Invalid baseSha: expected 40- or 64-character hexadecimal SHA.");
  }
  const baseShaLower = input.baseSha.toLowerCase();

  let policy: ApprovalsPolicy;
  try {
    policy = parseApprovalsPolicy(input.policyRaw);
  } catch {
    throw new Error("Invalid approvals policy definition.");
  }
  assertSecretFreePolicy(policy);

  const classifierSnapshots = snapshotClassifiersMap(input.classifiers);
  const classifierSources = new Array<{ path: string; sha: string }>(classifierSnapshots.size);
  let classifierIndex = 0;
  for (const entry of classifierSnapshots.values()) {
    if (!entry.ok) throw new Error("Invalid classifier definition.");
    classifierSources[classifierIndex] = { path: entry.def.path, sha: entry.def.sha };
    classifierIndex += 1;
  }
  const policyShaLower = computePolicyBundleSha(input.policyRaw, classifierSources);

  const { prSnapshot, promptPrSnapshot, headShaLower } = snapshotPrInfo(input.pr);
  const checkRunsSnapshot = snapshotCheckRuns(input.checkRuns);
  const receiptSnapshot = snapshotOptionalGateReceipt(input.sandboxGateReceipt);

  let runCache: ClassifierRunCache;
  if (input.runCache !== undefined) {
    if (!isClassifierRunCache(input.runCache)) {
      throw new Error("runCache must be a valid ClassifierRunCache.");
    }
    const scope = getClassifierRunCacheScope(input.runCache);
    if (
      scope.repo !== repoLower ||
      scope.prNumber !== prSnapshot.number ||
      scope.headSha !== headShaLower ||
      scope.baseSha !== baseShaLower
    ) {
      throw new Error("runCache scope does not match evaluation repository, PR number, headSha, or baseSha.");
    }
    runCache = input.runCache;
  } else {
    runCache = new ClassifierRunCache({
      repo: repoSlug,
      prNumber: prSnapshot.number,
      headSha: headShaLower,
      baseSha: baseShaLower,
    });
  }

  if (input.budget !== undefined && input.maxClassifierExecutions !== undefined) {
    throw new Error("Pass either budget or maxClassifierExecutions, not both.");
  }
  let budget: ClassifierExecutionBudget;
  if (input.budget !== undefined) {
    if (!isClassifierExecutionBudget(input.budget)) {
      throw new Error("budget must be a valid ClassifierExecutionBudget.");
    }
    getClassifierBudgetSnapshot(input.budget);
    budget = input.budget;
  } else {
    budget = new ClassifierExecutionBudget(input.maxClassifierExecutions ?? DEFAULT_MAX_CLASSIFIERS_PER_EVAL);
  }

  const comparisonKey = computeClassifierComparisonKey({
    repo: repoSlug,
    pr: promptPrSnapshot,
    baseSha: baseShaLower,
    maxDiffBytes,
  });

  const preloadedFiles = input.files === undefined ? null : snapshotPromptFiles(input.files);
  if (preloadedFiles !== null) {
    assertFilesConsistentWithChangedFiles(promptPrSnapshot.changedFiles, preloadedFiles);
    isClassifierEvidenceCompleteForCaching({
      changedFiles: promptPrSnapshot.changedFiles,
      files: preloadedFiles,
    });
  }

  // Step 1: evaluate free deterministic facts and all rule predicates before any LLM work.
  const facts = buildApprovalFacts(prSnapshot, checkRunsSnapshot, {
    repo: repoSlug,
    sandboxGateReceipt: receiptSnapshot,
    hasCloudroomBootstrap,
  });
  const validatedFactReceipt = snapshotOptionalGateReceipt(facts.sandboxGateReceipt);
  const deterministicEvaluations = new Array<{
    readonly rule: ApprovalsPolicy["rules"][number];
    readonly det: ReturnType<typeof evaluateDeterministicWhenDetailed>;
  }>(policy.rules.length);
  for (let i = 0; i < policy.rules.length; i += 1) {
    const rule = policy.rules[i]!;
    deterministicEvaluations[i] = {
      rule,
      det: evaluateDeterministicWhenDetailed(rule.when, facts),
    };
  }

  let cachedFiles: readonly ClassifierPromptFileInput[] | null = preloadedFiles;
  const memoizedLoadFiles: ClassifierFilesLoader | undefined =
    loadFiles === null
      ? undefined
      : async (loaderIn) => {
          const loaded = await loadFiles(loaderIn);
          if (loaderIn.signal.aborted || signal?.aborted) {
            throw createAbortError();
          }
          const snapped = snapshotPromptFiles(loaded);
          assertFilesConsistentWithChangedFiles(promptPrSnapshot.changedFiles, snapped);
          if (!loaderIn.signal.aborted && !signal?.aborted) {
            cachedFiles = snapped;
          }
          return snapped;
        };

  const ruleResults = new Array<EvaluatedApprovalRuleResult>(deterministicEvaluations.length);
  const combinerInputs = new Array<EvaluatedApprovalRuleInput>(deterministicEvaluations.length);
  const indeterminateRules: Array<{
    readonly ruleId: string;
    readonly action: ApprovalAction;
    readonly seats: number;
    readonly errorCode: DeterministicErrorCode;
  }> = [];
  let classifierCallCount = 0;
  let classifierCacheHits = 0;

  // Step 2: run cached classifiers sequentially ONLY on rules whose deterministic facts matched.
  for (let i = 0; i < deterministicEvaluations.length; i += 1) {
    if (signal?.aborted) {
      throw createAbortError();
    }

    const { rule, det } = deterministicEvaluations[i]!;
    if (!det.matched) {
      const detIndeterminate = det.indeterminate;
      const detCode = detIndeterminate ? (det.indeterminateCode ?? "deterministic_error") : null;
      if (detIndeterminate) {
        indeterminateRules[indeterminateRules.length] = {
          ruleId: rule.id,
          action: rule.action,
          seats: rule.seats,
          errorCode: detCode!,
        };
      }
      combinerInputs[i] = {
        ruleId: rule.id,
        action: rule.action,
        seats: rule.seats,
        deterministicMatched: false,
        classifier: rule.classifier ? { kind: "skipped" } : { kind: "none" },
      };
      ruleResults[i] = Object.freeze({
        ruleId: rule.id,
        action: rule.action,
        seats: rule.seats,
        deterministicMatched: false,
        deterministicIndeterminate: detIndeterminate,
        deterministicErrorCode: detCode,
        failedReasons: sanitizeDeterministicFailureReasons(det.failedReasons),
        classifierResult: null,
        classifierErrorCode: null,
        matched: false,
      });
      continue;
    }

    if (!rule.classifier) {
      combinerInputs[i] = {
        ruleId: rule.id,
        action: rule.action,
        seats: rule.seats,
        deterministicMatched: true,
        classifier: { kind: "none" },
      };
      ruleResults[i] = Object.freeze({
        ruleId: rule.id,
        action: rule.action,
        seats: rule.seats,
        deterministicMatched: true,
        deterministicIndeterminate: false,
        deterministicErrorCode: null,
        failedReasons: Object.freeze([]),
        classifierResult: null,
        classifierErrorCode: null,
        matched: true,
      });
      continue;
    }

    const clsEntry = classifierSnapshots.get(rule.classifier.name);
    const classifierArg: LoadedClassifier | null =
      clsEntry === undefined ? null : clsEntry.ok ? clsEntry.def : ({} as unknown as LoadedClassifier);
    const budgetRemaining = getClassifierBudgetSnapshot(budget).remaining;
    const usedBefore = getClassifierBudgetSnapshot(budget).used;

    const effectiveBudget =
      executor !== null || budgetRemaining <= 0 ? budget : new ClassifierExecutionBudget(1);
    const effectiveExecutor: ClassifierExecutor =
      executor ??
      (async () => ({
        ok: false,
        errorCode: "execution_failed",
        error: "Classifier executor is not configured.",
      }));
    const filesForCall = executor === null ? cachedFiles ?? Object.freeze([]) : cachedFiles ?? undefined;
    const loaderForCall = executor === null ? undefined : cachedFiles === null ? memoizedLoadFiles : undefined;

    const clsOutcome = await runClassifierWithCache({
      classifier: classifierArg,
      classifierName: rule.classifier.name,
      repo: repoSlug,
      pr: promptPrSnapshot,
      baseSha: baseShaLower,
      passingOutcome: rule.classifier.expect,
      maxDiffBytes,
      ...(filesForCall !== undefined ? { files: filesForCall } : {}),
      ...(loaderForCall !== undefined ? { loadFiles: loaderForCall } : {}),
      executor: effectiveExecutor,
      runCache,
      store,
      budget: effectiveBudget,
      ...(classifierTimeoutMs !== undefined ? { timeoutMs: classifierTimeoutMs } : {}),
      ...(signal !== null ? { signal } : {}),
      ...(nowMs !== undefined ? { nowMs } : {}),
    });

    if (signal?.aborted) {
      throw createAbortError();
    }

    const usedAfter = getClassifierBudgetSnapshot(budget).used;
    if (executor !== null && usedAfter > usedBefore) {
      classifierCallCount += usedAfter - usedBefore;
    }
    if (clsOutcome.ok && clsOutcome.cached) {
      classifierCacheHits += 1;
    }

    const classifierInput = toEvaluatedClassifierInput(clsOutcome);
    combinerInputs[i] = {
      ruleId: rule.id,
      action: rule.action,
      seats: rule.seats,
      deterministicMatched: true,
      classifier: classifierInput,
    };
    ruleResults[i] = Object.freeze({
      ruleId: rule.id,
      action: rule.action,
      seats: rule.seats,
      deterministicMatched: true,
      deterministicIndeterminate: false,
      deterministicErrorCode: null,
      failedReasons: buildRuleFailureReasons(rule.classifier.name, rule.classifier.expect, clsOutcome),
      classifierResult: clsOutcome,
      classifierErrorCode: clsOutcome.ok ? null : clsOutcome.errorCode,
      matched: clsOutcome.ok && clsOutcome.passed,
    });
  }

  if (signal?.aborted) {
    throw createAbortError();
  }

  // Step 3: fail-closed verdict combination, deterministic indeterminate escalation, & audit serialization.
  const combined = finalizeCombinedWithIndeterminate(
    combineApprovalRuleResults({ defaultAction: policy.default_action, rules: combinerInputs }),
    indeterminateRules,
  );

  const entries = listClassifierRunCacheEntries(runCache, comparisonKey);
  const classifierCacheObj: Record<string, PinnedCachedClassifierEntry> = {};
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i]!;
    Object.defineProperty(classifierCacheObj, entry.classifierSha, {
      value: entry,
      writable: true,
      enumerable: true,
      configurable: true,
    });
  }

  const classifierCacheJson = serializeClassifierRunCacheJson(runCache, comparisonKey);
  const verdictJson = formatVerdictJson(combined);
  const factsFingerprint = computeFactsFingerprint(facts, validatedFactReceipt);

  const decision: ApprovalDecision = Object.freeze({
    repo: repoSlug,
    prNumber: prSnapshot.number,
    headSha: headShaLower,
    baseBranch: prSnapshot.baseBranch,
    baseSha: baseShaLower,
    policySha: policyShaLower,
    maxDiffBytes,
    defaultAction: policy.default_action,
    comparisonKey,
    statusContext: policy.status_context,
    verdict: combined.verdict,
    requiredSeats: combined.requiredSeats,
    usedFallbackDefault: combined.usedFallbackDefault,
    failClosedTriggered: combined.failClosedTriggered,
    matchedRuleIds: combined.matchedRuleIds,
    erroredRuleIds: combined.erroredRuleIds,
    classifierErrors: combined.classifierErrors,
    deterministicErrors: combined.deterministicErrors,
    classifierCallCount,
    classifierCacheHits,
    ruleResults: Object.freeze(ruleResults),
    classifierCache: Object.freeze(classifierCacheObj),
    classifierCacheJson,
    verdictJson,
    facts: publicApprovalFacts(facts),
  });

  AUTHENTICATED_DECISIONS.set(decision, {
    repoSlug,
    repoLower,
    prNumber: prSnapshot.number,
    headShaLower,
    baseBranch: prSnapshot.baseBranch,
    baseShaLower,
    policyShaLower,
    maxDiffBytes,
    comparisonKey,
    factsFingerprint,
    verdict: combined.verdict,
    requiredSeats: combined.requiredSeats,
    failClosedTriggered: combined.failClosedTriggered,
    classifierErrorsCount: combined.classifierErrors.length,
    deterministicErrorsCount: combined.deterministicErrors.length,
    erroredRuleIdsCount: combined.erroredRuleIds.length,
  });

  return decision;
}
