/**
 * Single-caller classifier runner for PR approval rules (`PR 5B-3c2`).
 *
 * Trust boundary:
 * - Trusted in-process boundary: Node/V8 runtime globals and host-supplied adapters
 *   (`loadFiles`, `executor`, `store`, `nowMs`, `signal`), matching `seat-runner.ts`
 *   and `approval-runs.ts`. Rules execute sequentially against one `ClassifierRunCache`.
 * - Untrusted external data boundary (strictly validated & fail-closed): classifier YAML
 *   definitions, PR metadata/changedFiles/diffs, cached entries, and model outputs/errors.
 */
import { types } from "node:util";
import { parseRepoSlug } from "../github/repo-slug.js";
import { assertClassifierEvidenceConsistent } from "./evidence.js";
import { normalizePathForCheck } from "../safety/never-edit.js";
import { stripInvisible } from "../safety/invisible.js";
import { findSecrets } from "../safety/secrets.js";
import type { CachedClassifierEntry } from "../store/approval-runs.js";
import {
  type ClassifierExecutionBudget,
  type ClassifierRunCache,
  computeClassifierComparisonKey,
  containsUnsafeReasonSecret,
  getClassifierBudgetSnapshot,
  getClassifierRunCacheEntry,
  getClassifierRunCacheScope,
  isClassifierEvidenceCompleteForCaching,
  isClassifierExecutionBudget,
  isClassifierRunCache,
  isSafeClassifierReason,
  setClassifierRunCacheEntry,
  tryConsumeClassifierBudget,
  validateCachedEntryForClassifier,
} from "./classifier-cache.js";
import {
  type ClassifierPromptFileInput,
  type ClassifierPromptPrInfo,
  DEFAULT_MAX_CLASSIFIER_DIFF_BYTES,
  MAX_CHANGED_FILES_INPUT,
  MAX_PROMPT_FILES_INPUT,
  buildClassifierPromptDetails,
  parseClassifierReply,
} from "./classifier-protocol.js";
import { APPROVAL_CLASSIFIER_ERROR_CODES, type ApprovalClassifierErrorCode, type EvaluatedClassifierInput } from "./combiner.js";
import type { LoadedClassifier } from "./parser.js";

export const DEFAULT_CLASSIFIER_TIMEOUT_MS = 60_000;
export const MAX_CLASSIFIER_TIMEOUT_MS = 600_000;

const CLASSIFIER_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/u;
const OUTCOME_LABEL_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u;
const GIT_OR_SHA256_OID_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/iu;
const CONTROL_AND_BIDI_RE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/gu;
const SINGLE_LINE_CONTROL_RE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u;
const MULTILINE_CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/u;
const LINE_SPLIT_RE = /\r\n?|\n|\u2028|\u2029/gu;
const SAFE_ERROR_MAX_CHARS = 240;
const RAW_ERROR_MAX_SCAN_CHARS = 16_384;
const MAX_CLASSIFIER_DESCRIPTION_CHARS = 1_000;
const MAX_CLASSIFIER_PROMPT_CHARS = 16_000;
const MAX_CLASSIFIER_OUTCOMES = 10;
const RESERVED_LABELS = new Set(["__proto__", "constructor", "prototype"]);
const ALLOWLISTED_ERROR_CODES = new Set<string>(APPROVAL_CLASSIFIER_ERROR_CODES);

export interface ReadonlyClassifierPromptDef {
  readonly name: string;
  readonly description: string;
  readonly prompt: string;
  readonly outcomes: readonly string[];
}

export interface ReadonlyClassifierPromptChangedFile {
  readonly path: string;
  readonly previousPath?: string | null;
  readonly additions: number;
  readonly deletions: number;
}

export interface ReadonlyClassifierPromptPrInfo {
  readonly number: number;
  readonly title: string;
  readonly headBranch: string;
  readonly headSha: string;
  readonly baseBranch: string;
  readonly changedFiles: readonly ReadonlyClassifierPromptChangedFile[];
}

/** Execution input handed to the classifier backend adapter (`timeoutMs` intentionally omitted). */
export interface ClassifierExecutorInput {
  readonly classifier: ReadonlyClassifierPromptDef;
  readonly repo: string;
  readonly prNumber: number;
  readonly headSha: string;
  readonly baseSha: string;
  readonly prompt: string;
  readonly signal: AbortSignal;
}

export type ClassifierExecutorResult =
  | { readonly ok: true; readonly replyText: string }
  | { readonly ok: false; readonly error: string; readonly errorCode?: "timeout" | "execution_failed" };

export type ClassifierExecutor = (input: ClassifierExecutorInput) => Promise<ClassifierExecutorResult>;

export type ClassifierFilesLoader = (input: {
  readonly repo: string;
  readonly pr: ReadonlyClassifierPromptPrInfo;
  readonly baseSha: string;
  readonly maxDiffBytes: number;
  readonly signal: AbortSignal;
}) => Promise<readonly ClassifierPromptFileInput[]>;

export interface ClassifierCacheStoreReader {
  getCachedClassifierResult(repo: string, prNumber: number, headSha: string, classifierSha: string, comparisonKey?: string): CachedClassifierEntry | null;
}

export type ClassifierEvaluationSource = "run_cache" | "store_cache" | "live" | "error";

export type RunClassifierOutcome =
  | { readonly ok: true; readonly name: string; readonly outcome: string; readonly passed: boolean; readonly reason: string; readonly evaluatedAt: number; readonly cached: boolean; readonly cacheable: boolean; readonly source: "run_cache" | "store_cache" | "live"; readonly comparisonKey: string }
  | { readonly ok: false; readonly name: string; readonly errorCode: ApprovalClassifierErrorCode; readonly error: string; readonly evaluatedAt: number; readonly cached: false; readonly cacheable: false; readonly source: "error"; readonly comparisonKey?: string };

export interface RunClassifierWithCacheInput {
  readonly classifier: LoadedClassifier | null | undefined;
  readonly classifierName?: string;
  readonly repo: string;
  readonly pr: ClassifierPromptPrInfo;
  readonly baseSha: string;
  readonly passingOutcome: string;
  readonly maxDiffBytes?: number;
  readonly files?: readonly ClassifierPromptFileInput[];
  readonly loadFiles?: ClassifierFilesLoader;
  readonly executor: ClassifierExecutor;
  readonly runCache: ClassifierRunCache;
  readonly store?: ClassifierCacheStoreReader | null;
  readonly budget: ClassifierExecutionBudget;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly nowMs?: () => number;
}

interface SnapshotClassifierDef {
  readonly name: string;
  readonly description: string;
  readonly prompt: string;
  readonly outcomes: readonly string[];
  readonly fail_closed: boolean;
  readonly sha: string;
}

type StatusFailure = { readonly errorCode: "timeout" | "classifier_error"; readonly error: string };
type StepResult<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly errorCode: ApprovalClassifierErrorCode; readonly error: string };
type ScopeInfo = { readonly repo: string; readonly prNumber: number; readonly headSha: string; readonly baseSha: string };

interface RuntimeState {
  readonly signal: AbortSignal | null;
  readonly timeoutMs: number;
  readonly nativeDeadlineMs: number;
  readonly hasCustomClock: boolean;
  readonly startRawCustomMs: number;
  lastRawCustomMs: number;
  readOutcomeTimestamp(): number;
  readLiveCommitTimestamp(): number;
  lastSafeTimestamp(): number;
  checkIntrinsicStatus(): StatusFailure | null;
  checkStatus(preReadCustomMs?: number): StatusFailure | null;
  remainingNativeMs(): number;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value) || types.isProxy(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === null || proto === Object.prototype;
}

function assertEnumerableDataProps(target: object, label: string, skipLength: boolean): void {
  if (Object.getOwnPropertySymbols(target).length > 0) {
    throw new Error(`${label} symbol properties are disallowed.`);
  }
  for (const key of Object.getOwnPropertyNames(target)) {
    if (skipLength && key === "length") continue;
    if (RESERVED_LABELS.has(key)) {
      throw new Error(`${label}.${key} reserved key is disallowed.`);
    }
    const desc = Object.getOwnPropertyDescriptor(target, key);
    if (!desc || !Object.hasOwn(desc, "value") || !desc.enumerable) throw new Error(`${label}.${key} must be an enumerable own data property.`);
  }
}

function assertCleanObject(value: unknown, label: string): Record<string, unknown> {
  if (!isPlainRecord(value)) throw new Error(`${label} must be a plain object.`);
  assertEnumerableDataProps(value, label, false);
  return value;
}

function freezeObjectCopy<T extends Record<string, unknown>>(obj: T): T {
  const copy = {} as Record<string, unknown>;
  for (const key of Object.keys(obj)) Object.defineProperty(copy, key, { value: obj[key], writable: true, enumerable: true, configurable: true });
  return Object.freeze(copy) as T;
}

function snapshotDenseArray<T>(value: unknown, mapItem: (item: unknown, index: number) => T, label: string, maxLength?: number): readonly T[] {
  if (!Array.isArray(value) || types.isProxy(value) || Object.getPrototypeOf(value) !== Array.prototype) {
    throw new Error(`${label} must be an Array.`);
  }
  const len = value.length;
  if (!Number.isInteger(len) || len < 0 || (maxLength !== undefined && len > maxLength)) throw new Error(`${label} exceeds limit.`);
  assertEnumerableDataProps(value, label, true);
  if (Object.getOwnPropertyNames(value).length !== len + 1) throw new Error(`${label} must be dense.`);
  const out = new Array<T>(len);
  for (let i = 0; i < len; i += 1) {
    const desc = Object.getOwnPropertyDescriptor(value, String(i));
    if (!desc || !Object.hasOwn(desc, "value") || !desc.enumerable) throw new Error(`${label} must be dense.`);
    out[i] = mapItem(desc.value, i);
  }
  return Object.freeze(out);
}

function stripLoneSurrogates(text: string): string {
  let out = "";
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < text.length ? text.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) { i += 1; continue; }
      out += text.slice(start, i);
      start = i + 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      out += text.slice(start, i);
      start = i + 1;
    }
  }
  return start === 0 ? text : out + text.slice(start);
}

function truncateCodePoints(text: string, maxCodePoints: number): string {
  let cp = 0;
  let i = 0;
  while (i < text.length && cp < maxCodePoints) {
    const code = text.charCodeAt(i);
    const next = i + 1 < text.length ? text.charCodeAt(i + 1) : 0;
    i += code >= 0xd800 && code <= 0xdbff && next >= 0xdc00 && next <= 0xdfff ? 2 : 1;
    cp += 1;
  }
  return text.slice(0, i);
}

function hasAnyLineSecret(text: string): boolean {
  return findSecrets(text).length > 0 || text.split(LINE_SPLIT_RE).some(containsUnsafeReasonSecret);
}

function safeErrorMessage(err: unknown, fallback: string): string {
  try {
    let raw: string | null = null;
    if (typeof err === "string") {
      raw = err;
    } else if (err !== null && typeof err === "object" && !types.isProxy(err)) {
      const desc = Object.getOwnPropertyDescriptor(err, "message");
      if (desc !== undefined && Object.hasOwn(desc, "value") && typeof desc.value === "string") {
        raw = desc.value;
      }
    }
    if (raw === null) return fallback;
    if (raw.length > RAW_ERROR_MAX_SCAN_CHARS) return `${fallback} (details redacted)`;
    const stripped = stripInvisible(raw);
    const sanitized = stripLoneSurrogates(stripped.replace(CONTROL_AND_BIDI_RE, " ")).trim();
    if (sanitized.length === 0) return fallback;
    // Scan raw, stripped, and full sanitized text before truncating so surrogate-split tokens cannot escape truncation.
    if (hasAnyLineSecret(raw) || hasAnyLineSecret(stripped) || hasAnyLineSecret(sanitized)) return `${fallback} (details redacted)`;
    const cleaned = truncateCodePoints(sanitized, SAFE_ERROR_MAX_CHARS).trim();
    return cleaned.length === 0 ? fallback : hasAnyLineSecret(cleaned) ? `${fallback} (details redacted)` : cleaned;
  } catch {
    return fallback;
  }
}

function extractFullReasonBody(replyText: string): string | null {
  const normalized = replyText.endsWith("\r\n") ? replyText.slice(0, -2) : replyText.endsWith("\n") ? replyText.slice(0, -1) : replyText;
  const lfIdx = normalized.indexOf("\n");
  if (lfIdx === -1) return null;
  const line2 = normalized.slice(lfIdx + 1);
  if (!line2.startsWith("REASON: ")) return null;
  let start = "REASON: ".length;
  let end = line2.length;
  while (start < end && line2.charCodeAt(start) === 0x20) start += 1;
  while (end > start && line2.charCodeAt(end - 1) === 0x20) end -= 1;
  return line2.slice(start, end);
}

function hasUnsafeReplyOrReasonSecret(replyText: string, truncatedReason: string): boolean {
  const fullReasonBody = extractFullReasonBody(replyText);
  return fullReasonBody === null || hasAnyLineSecret(replyText) || hasAnyLineSecret(fullReasonBody) || !isSafeClassifierReason(truncatedReason);
}

function validateLabel(raw: unknown, re: RegExp, label: string): string {
  if (typeof raw !== "string" || !re.test(raw) || RESERVED_LABELS.has(raw.toLowerCase()) || hasAnyLineSecret(raw)) {
    throw new Error(`${label} must be a valid safe identifier.`);
  }
  return raw;
}

function validateSafeDefText(raw: unknown, maxLen: number, multiline: boolean, label: string): string {
  const ctrlRe = multiline ? MULTILINE_CONTROL_RE : SINGLE_LINE_CONTROL_RE;
  if (typeof raw !== "string" || raw.length === 0 || raw.length > maxLen || raw.trim().length === 0 || (!multiline && raw !== raw.trim()) || stripLoneSurrogates(raw) !== raw || ctrlRe.test(raw) || stripInvisible(raw) !== raw) {
    throw new Error(`${label} is invalid or contains disallowed characters.`);
  }
  if (hasAnyLineSecret(raw)) {
    throw new Error(`${label} rejected because it contains unsafe secret content.`);
  }
  return raw;
}

function snapshotPrInfo(raw: unknown): ReadonlyClassifierPromptPrInfo {
  const obj = assertCleanObject(raw, "pr");
  if (typeof obj.number !== "number" || !Number.isSafeInteger(obj.number) || obj.number <= 0) throw new Error("pr.number must be a positive integer.");
  if (typeof obj.title !== "string" || typeof obj.headBranch !== "string" || obj.headBranch.length === 0 || typeof obj.baseBranch !== "string" || obj.baseBranch.length === 0) {
    throw new Error("pr string metadata invalid.");
  }
  if (typeof obj.headSha !== "string" || !GIT_OR_SHA256_OID_RE.test(obj.headSha)) throw new Error("pr.headSha invalid.");
  const changedFiles = snapshotDenseArray<ReadonlyClassifierPromptChangedFile>(
    obj.changedFiles,
    (item, idx) => {
      const f = assertCleanObject(item, `pr.changedFiles[${idx}]`);
      if (typeof f.path !== "string" || f.path.length === 0) throw new Error(`pr.changedFiles[${idx}].path invalid.`);
      if (f.previousPath !== undefined && f.previousPath !== null && (typeof f.previousPath !== "string" || f.previousPath.length === 0)) {
        throw new Error(`pr.changedFiles[${idx}].previousPath invalid.`);
      }
      if (typeof f.additions !== "number" || !Number.isSafeInteger(f.additions) || f.additions < 0 || typeof f.deletions !== "number" || !Number.isSafeInteger(f.deletions) || f.deletions < 0) {
        throw new Error(`pr.changedFiles[${idx}] counts invalid.`);
      }
      return freezeObjectCopy(f) as unknown as ReadonlyClassifierPromptChangedFile;
    },
    "pr.changedFiles",
    MAX_CHANGED_FILES_INPUT,
  );
  return Object.freeze({ number: obj.number, title: obj.title, headBranch: obj.headBranch, headSha: obj.headSha, baseBranch: obj.baseBranch, changedFiles });
}

function snapshotPromptFiles(raw: unknown): readonly ClassifierPromptFileInput[] {
  return snapshotDenseArray<ClassifierPromptFileInput>(
    raw,
    (item, idx) => {
      const f = assertCleanObject(item, `files[${idx}]`);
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
      if (f.isBinary !== undefined && typeof f.isBinary !== "boolean") throw new Error(`files[${idx}].isBinary invalid.`);
      const prevPath = f.previousPath === undefined ? null : f.previousPath;
      if (
        (f.changeType === "added" && (f.oldContent !== null || prevPath !== null)) ||
        (f.changeType === "deleted" && (f.newContent !== null || prevPath !== null)) ||
        (f.changeType === "modified" && prevPath !== null)
      ) {
        throw new Error(`files[${idx}] has invalid fields for changeType "${f.changeType}".`);
      }
      return freezeObjectCopy(f) as unknown as ClassifierPromptFileInput;
    },
    "files",
    MAX_PROMPT_FILES_INPUT,
  );
}

function snapshotClassifierDef(raw: unknown): SnapshotClassifierDef {
  const obj = assertCleanObject(raw, "classifier");
  if (obj.version !== 1) throw new Error("classifier.version must be 1.");
  const name = validateLabel(obj.name, CLASSIFIER_NAME_RE, "classifier.name");
  const description = validateSafeDefText(obj.description, MAX_CLASSIFIER_DESCRIPTION_CHARS, true, "classifier.description");
  const prompt = validateSafeDefText(obj.prompt, MAX_CLASSIFIER_PROMPT_CHARS, true, "classifier.prompt");
  validateSafeDefText(obj.path, 4_096, false, "classifier.path");
  if (typeof obj.fail_closed !== "boolean") throw new Error("classifier.fail_closed must be a boolean.");
  if (typeof obj.sha !== "string" || !GIT_OR_SHA256_OID_RE.test(obj.sha)) throw new Error("classifier.sha invalid.");
  const seenLower = new Set<string>();
  const outcomes = snapshotDenseArray<string>(
    obj.outcomes,
    (item, idx) => {
      const label = validateLabel(item, OUTCOME_LABEL_RE, `classifier.outcomes[${idx}]`);
      const lower = label.toLowerCase();
      if (seenLower.has(lower)) throw new Error("classifier.outcomes contains duplicate labels.");
      seenLower.add(lower);
      return label;
    },
    "classifier.outcomes",
    MAX_CLASSIFIER_OUTCOMES,
  );
  if (outcomes.length === 0) throw new Error("classifier.outcomes must not be empty.");
  return Object.freeze({ name, description, prompt, outcomes, fail_closed: obj.fail_closed, sha: obj.sha.toLowerCase() });
}

function snapshotExecutorResult(raw: unknown): ClassifierExecutorResult {
  const obj = assertCleanObject(raw, "executor result");
  if (typeof obj.ok !== "boolean") throw new Error("executor result ok must be a boolean.");
  if (obj.ok) {
    if (typeof obj.replyText !== "string") throw new Error("executor result replyText must be a string.");
    return Object.freeze({ ok: true as const, replyText: obj.replyText });
  }
  if (typeof obj.error !== "string") throw new Error("executor result error must be a string.");
  if (obj.errorCode !== undefined && obj.errorCode !== "timeout" && obj.errorCode !== "execution_failed") throw new Error("invalid executor errorCode.");
  return Object.freeze({ ok: false as const, errorCode: obj.errorCode === "timeout" ? "timeout" : "execution_failed", error: obj.error });
}

function readRawCustomClock(nowMsFn: () => number): number {
  const raw = nowMsFn();
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0 || raw > Number.MAX_SAFE_INTEGER) {
    throw new Error("nowMs must return a finite safe non-negative number.");
  }
  return raw;
}

function createRuntimeState(signal: AbortSignal | null, timeoutMs: number, nowMsFn: (() => number) | null, fallbackTs: number, nativeStartMs: number): { readonly state: RuntimeState; readonly initialCustomMs: number | undefined } {
  const nativeDeadlineMs = nativeStartMs + timeoutMs;
  const hasCustomClock = nowMsFn !== null;
  let initialCustomMs: number | undefined;
  let startRawCustomMs = 0;
  let lastRawCustomMs = 0;
  let lastTimestamp = fallbackTs;
  if (nowMsFn !== null) {
    initialCustomMs = readRawCustomClock(nowMsFn);
    startRawCustomMs = initialCustomMs;
    lastRawCustomMs = initialCustomMs;
    lastTimestamp = Math.floor(initialCustomMs);
  }
  const checkIntrinsicStatus = (): StatusFailure | null => {
    if (performance.now() >= nativeDeadlineMs || (hasCustomClock && state.lastRawCustomMs - startRawCustomMs >= timeoutMs)) {
      return { errorCode: "timeout", error: `Classifier timed out after ${timeoutMs}ms.` };
    }
    return signal?.aborted ? { errorCode: "classifier_error", error: "Classifier evaluation aborted." } : null;
  };
  const state: RuntimeState = {
    signal,
    timeoutMs,
    nativeDeadlineMs,
    hasCustomClock,
    startRawCustomMs,
    lastRawCustomMs,
    readOutcomeTimestamp() {
      if (nowMsFn === null) return (lastTimestamp = Math.max(lastTimestamp, Math.floor(Date.now())));
      try {
        const raw = readRawCustomClock(nowMsFn);
        state.lastRawCustomMs = Math.max(state.lastRawCustomMs, raw);
        lastTimestamp = Math.max(lastTimestamp, Math.floor(raw));
      } catch {
        // Preserve already-decided errorCode.
      }
      return lastTimestamp;
    },
    readLiveCommitTimestamp() {
      if (nowMsFn === null) return (lastTimestamp = Math.max(lastTimestamp, Math.floor(Date.now())));
      const raw = readRawCustomClock(nowMsFn);
      state.lastRawCustomMs = Math.max(state.lastRawCustomMs, raw);
      lastTimestamp = Math.max(lastTimestamp, Math.floor(raw));
      return raw;
    },
    lastSafeTimestamp: () => lastTimestamp,
    checkIntrinsicStatus,
    checkStatus(preReadCustomMs?: number) {
      const pre = checkIntrinsicStatus();
      if (pre !== null) return pre;
      let sample = preReadCustomMs;
      if (sample === undefined && nowMsFn !== null) {
        try { sample = readRawCustomClock(nowMsFn); } catch (err) { return { errorCode: "classifier_error", error: safeErrorMessage(err, "Classifier clock failed.") }; }
      }
      if (sample !== undefined) {
        state.lastRawCustomMs = Math.max(state.lastRawCustomMs, sample);
        lastTimestamp = Math.max(lastTimestamp, Math.floor(sample));
      }
      return checkIntrinsicStatus();
    },
    remainingNativeMs: () => Math.ceil(Math.max(1, nativeDeadlineMs - performance.now())),
  };
  return { state, initialCustomMs };
}

function runCancellableStep<TInput, TResult>(
  state: RuntimeState,
  prepareInput: (signal: AbortSignal) => TInput,
  invoke: (input: TInput) => Promise<unknown>,
  validateAndSnapshot: (raw: unknown) => TResult,
  failureCode: "execution_failed" | "classifier_error",
  failureFallback: string,
  beforeInvoke?: () => { readonly ok: true } | { readonly ok: false; readonly errorCode: ApprovalClassifierErrorCode; readonly error: string },
): Promise<StepResult<TResult>> {
  return new Promise<StepResult<TResult>>((resolve) => {
    const initialStatus = state.checkStatus();
    if (initialStatus !== null) return resolve({ ok: false, ...initialStatus });

    const stepController = new AbortController();
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const settle = (res: StepResult<TResult>): void => {
      if (settled) return;
      settled = true;
      if (timer !== null) { clearTimeout(timer); timer = null; }
      state.signal?.removeEventListener("abort", onAbort);
      if (!res.ok) stepController.abort();
      resolve(res);
    };
    const onAbort = (): void => {
      stepController.abort();
      settle({ ok: false, ...(state.checkStatus() ?? { errorCode: "classifier_error" as const, error: "Classifier evaluation aborted." }) });
    };
    const onTimer = (): void => {
      if (settled) return;
      const remaining = state.nativeDeadlineMs - performance.now();
      if (remaining > 0) {
        const nextTimer = setTimeout(onTimer, Math.min(MAX_CLASSIFIER_TIMEOUT_MS, Math.ceil(remaining)));
        if (settled) clearTimeout(nextTimer);
        else timer = nextTimer;
        return;
      }
      settle({ ok: false, errorCode: "timeout", error: `Classifier timed out after ${state.timeoutMs}ms.` });
    };

    state.signal?.addEventListener("abort", onAbort, { once: true });
    let preparedInput: TInput;
    try {
      preparedInput = prepareInput(stepController.signal);
    } catch (err) {
      settle({ ok: false, ...(state.checkStatus() ?? { errorCode: "classifier_error", error: safeErrorMessage(err, failureFallback) }) });
      return;
    }

    if (settled) return;
    timer = setTimeout(onTimer, Math.min(MAX_CLASSIFIER_TIMEOUT_MS, state.remainingNativeMs()));
    if (settled) { clearTimeout(timer); timer = null; return; }

    const finalIntrinsic = state.checkIntrinsicStatus();
    if (finalIntrinsic !== null) return settle({ ok: false, ...finalIntrinsic });
    if (beforeInvoke) {
      const pre = beforeInvoke();
      if (!pre.ok) return settle({ ok: false, errorCode: pre.errorCode, error: pre.error });
    }

    let rawPromise: Promise<unknown>;
    try {
      rawPromise = Promise.resolve(invoke(preparedInput));
    } catch (err) {
      settle({ ok: false, ...(state.checkStatus() ?? { errorCode: failureCode, error: safeErrorMessage(err, failureFallback) }) });
      return;
    }

    rawPromise.then(
      (rawValue) => {
        if (settled) return;
        const intrinsic = state.checkIntrinsicStatus();
        if (intrinsic !== null) return settle({ ok: false, ...intrinsic });
        let snapshotted: TResult;
        try {
          snapshotted = validateAndSnapshot(rawValue);
        } catch (err) {
          settle({ ok: false, ...(state.checkStatus() ?? { errorCode: "classifier_error", error: safeErrorMessage(err, failureFallback) }) });
          return;
        }
        const postStatus = state.checkStatus();
        settle(postStatus !== null ? { ok: false, ...postStatus } : { ok: true, value: snapshotted });
      },
      (err) => {
        if (settled) return;
        settle({ ok: false, ...(state.checkStatus() ?? { errorCode: failureCode, error: safeErrorMessage(err, failureFallback) }) });
      },
    );
  });
}

function makeErrorOutcome(name: string, errorCode: ApprovalClassifierErrorCode, error: string, evaluatedAt: number, comparisonKey?: string): RunClassifierOutcome {
  return Object.freeze({ ok: false as const, name, errorCode, error, evaluatedAt, cached: false as const, cacheable: false as const, source: "error" as const, ...(comparisonKey !== undefined ? { comparisonKey } : {}) });
}

function finishFailedStep(state: RuntimeState, classifierName: string, step: { readonly errorCode: ApprovalClassifierErrorCode; readonly error: string }, comparisonKey: string): RunClassifierOutcome {
  if (step.errorCode === "timeout") return makeErrorOutcome(classifierName, "timeout", step.error, state.lastSafeTimestamp(), comparisonKey);
  const postErr = state.checkIntrinsicStatus();
  return postErr !== null
    ? makeErrorOutcome(classifierName, postErr.errorCode, postErr.error, state.lastSafeTimestamp(), comparisonKey)
    : makeErrorOutcome(classifierName, step.errorCode, step.error, state.readOutcomeTimestamp(), comparisonKey);
}

function makeCacheHitOutcome(classifierName: string, validated: { readonly outcome: string; readonly reason: string; readonly evaluatedAt: number }, rawOutcome: string | null, passed: boolean, source: "run_cache" | "store_cache", comparisonKey: string, state: RuntimeState): RunClassifierOutcome {
  if ((rawOutcome !== null && hasAnyLineSecret(rawOutcome)) || hasAnyLineSecret(validated.outcome)) {
    return makeErrorOutcome(classifierName, "classifier_error", "Cached classifier outcome rejected because it contained unsafe secret content.", state.readOutcomeTimestamp(), comparisonKey);
  }
  return Object.freeze({ ok: true as const, name: classifierName, outcome: validated.outcome, passed, reason: validated.reason, evaluatedAt: validated.evaluatedAt, cached: true, cacheable: true, source, comparisonKey });
}

function readOwnEnumerableStringProp(value: unknown, key: string): string | null {
  if (!isPlainRecord(value)) return null;
  const desc = Object.getOwnPropertyDescriptor(value, key);
  return desc !== undefined && Object.hasOwn(desc, "value") && desc.enumerable && typeof desc.value === "string"
    ? desc.value
    : null;
}

function tryLookupCachedOutcome(runCache: ClassifierRunCache, store: ClassifierCacheStoreReader | null, scope: ScopeInfo, classifier: SnapshotClassifierDef, comparisonKey: string, canonicalPassingOutcome: string, state: RuntimeState): RunClassifierOutcome | null {
  const opts = { classifierName: classifier.name, classifierSha: classifier.sha, comparisonKey, outcomes: classifier.outcomes };
  const runEntry = getClassifierRunCacheEntry(runCache, classifier.sha, comparisonKey);
  if (runEntry !== null) {
    const validated = validateCachedEntryForClassifier(runEntry, opts);
    if (validated !== null) {
      const rawOutcome = readOwnEnumerableStringProp(runEntry, "outcome");
      return makeCacheHitOutcome(classifier.name, validated, rawOutcome, validated.outcome.toLowerCase() === canonicalPassingOutcome.toLowerCase(), "run_cache", comparisonKey, state);
    }
  }
  if (store === null) return null;

  let rawStoreOutcome: string | null = null;
  let validated: { readonly outcome: string; readonly reason: string; readonly evaluatedAt: number } | null = null;
  try {
    const rawStoreEntry = store.getCachedClassifierResult(scope.repo, scope.prNumber, scope.headSha, classifier.sha, comparisonKey);
    // Validate & snapshot rawStoreEntry via own data descriptors BEFORE post-store nowMs().
    if (rawStoreEntry !== null && rawStoreEntry !== undefined) {
      validated = validateCachedEntryForClassifier(rawStoreEntry, opts);
      if (validated !== null) {
        rawStoreOutcome = readOwnEnumerableStringProp(rawStoreEntry, "outcome");
      }
    }
  } catch (err) {
    const status = state.checkStatus();
    return makeErrorOutcome(classifier.name, status?.errorCode ?? "classifier_error", status?.error ?? safeErrorMessage(err, "Classifier store cache lookup failed."), status ? state.lastSafeTimestamp() : state.readOutcomeTimestamp(), comparisonKey);
  }

  const postStoreStatus = state.checkStatus();
  if (postStoreStatus !== null) return makeErrorOutcome(classifier.name, postStoreStatus.errorCode, postStoreStatus.error, state.lastSafeTimestamp(), comparisonKey);
  if (validated === null) return null;

  const passed = validated.outcome.toLowerCase() === canonicalPassingOutcome.toLowerCase();
  const outcome = makeCacheHitOutcome(classifier.name, validated, rawStoreOutcome, passed, "store_cache", comparisonKey, state);
  if (outcome.ok) setClassifierRunCacheEntry(runCache, { name: classifier.name, classifierSha: classifier.sha, comparisonKey, outcome: validated.outcome, passed, reason: validated.reason, evaluatedAt: validated.evaluatedAt });
  return outcome;
}

export async function runClassifierWithCache(input: RunClassifierWithCacheInput): Promise<RunClassifierOutcome> {
  const initialFallbackTimestamp = Math.floor(Date.now());
  const nativeStartMs = performance.now();
  let resolvedName = "<unknown>";
  let comparisonKey: string | undefined;
  let state: RuntimeState | null = null;

  try {
    if (!isPlainRecord(input)) throw new Error("input must be a plain object.");
    if (input.classifierName !== undefined) resolvedName = validateLabel(input.classifierName, CLASSIFIER_NAME_RE, "classifierName");

    const { repo, baseSha, runCache, budget, executor } = input;
    const nowMsFn = input.nowMs ?? null;
    if (nowMsFn !== null && typeof nowMsFn !== "function") throw new Error("nowMs must be a function.");
    const rawTimeout = input.timeoutMs;
    if (rawTimeout !== undefined && (typeof rawTimeout !== "number" || !Number.isFinite(rawTimeout) || rawTimeout <= 0)) throw new Error("timeoutMs invalid.");
    const timeoutMs = rawTimeout === undefined ? DEFAULT_CLASSIFIER_TIMEOUT_MS : Math.min(MAX_CLASSIFIER_TIMEOUT_MS, Math.max(1, Math.ceil(rawTimeout)));
    const signal = input.signal ?? null;
    if (signal !== null && !(signal instanceof AbortSignal)) throw new Error("signal must be an AbortSignal.");
    if (!isClassifierRunCache(runCache)) throw new Error("runCache must be a valid ClassifierRunCache.");
    const scope = getClassifierRunCacheScope(runCache);
    if (!isClassifierExecutionBudget(budget)) throw new Error("budget must be a valid ClassifierExecutionBudget.");
    getClassifierBudgetSnapshot(budget);
    if (typeof executor !== "function") throw new Error("executor must be a function.");
    const loadFilesFn = input.loadFiles ?? null;
    if (loadFilesFn !== null && typeof loadFilesFn !== "function") throw new Error("loadFiles must be a function.");
    const store = input.store ?? null;
    if (store !== null && (typeof store !== "object" || Array.isArray(store) || typeof store.getCachedClassifierResult !== "function")) throw new Error("store invalid.");

    const parsedRepo = typeof repo === "string" && repo.length > 0 ? parseRepoSlug(repo) : null;
    if (!parsedRepo || parsedRepo.slug.toLowerCase() !== scope.repo) throw new Error("repo does not match runCache scope.");
    if (typeof baseSha !== "string" || !GIT_OR_SHA256_OID_RE.test(baseSha) || baseSha.toLowerCase() !== scope.baseSha) throw new Error("baseSha scope mismatch.");
    const pr = snapshotPrInfo(input.pr);
    if (pr.number !== scope.prNumber || pr.headSha.toLowerCase() !== scope.headSha) throw new Error("pr scope mismatch.");

    const passingOutcomeRaw = validateLabel(input.passingOutcome, OUTCOME_LABEL_RE, "passingOutcome");
    const maxDiffBytes = input.maxDiffBytes ?? DEFAULT_MAX_CLASSIFIER_DIFF_BYTES;
    if (typeof maxDiffBytes !== "number" || !Number.isSafeInteger(maxDiffBytes) || maxDiffBytes <= 0) throw new Error("maxDiffBytes invalid.");
    const preloadedFiles = input.files === undefined ? null : snapshotPromptFiles(input.files);
    let preloadedCacheable: boolean | null = null;
    const hasContradictoryBinaryEvidence = (files: readonly ClassifierPromptFileInput[]): boolean =>
      files.some((file) => {
        if (!(file.isBinary === true || file.oldContent?.includes("\0") || file.newContent?.includes("\0"))) {
          return false;
        }
        const exact = pr.changedFiles.find((changed) => changed.path === file.path);
        const normalized = normalizePathForCheck(file.path, true);
        const normalizedMatches = pr.changedFiles.filter(
          (changed) => normalizePathForCheck(changed.path, true) === normalized,
        );
        const changed = exact ?? (normalizedMatches.length === 1 ? normalizedMatches[0] : undefined);
        return changed !== undefined && (changed.additions !== 0 || changed.deletions !== 0);
      });
    const contradictoryBinaryEvidence = preloadedFiles !== null && hasContradictoryBinaryEvidence(preloadedFiles);

    let classifier: SnapshotClassifierDef | null = null;
    let canonicalPassingOutcome: string | null = null;
    if (input.classifier !== null && input.classifier !== undefined) {
      classifier = snapshotClassifierDef(input.classifier);
      if (input.classifierName !== undefined && classifier.name !== resolvedName) throw new Error("classifier.name does not match classifierName.");
      resolvedName = classifier.name;
      canonicalPassingOutcome = classifier.outcomes.find((o) => o.toLowerCase() === passingOutcomeRaw.toLowerCase()) ?? null;
      if (canonicalPassingOutcome === null) throw new Error(`passingOutcome "${passingOutcomeRaw}" not in classifier.`);
      comparisonKey = computeClassifierComparisonKey({ repo, pr, baseSha, maxDiffBytes });
    }

    if (signal?.aborted) return makeErrorOutcome(resolvedName, "classifier_error", "Classifier evaluation aborted.", initialFallbackTimestamp, comparisonKey);
    const runtime = createRuntimeState(signal, timeoutMs, nowMsFn, initialFallbackTimestamp, nativeStartMs);
    state = runtime.state;
    const finishFail = (fail: StatusFailure): RunClassifierOutcome => makeErrorOutcome(resolvedName, fail.errorCode, fail.error, state!.lastSafeTimestamp(), comparisonKey);

    const setupStatus = state.checkStatus(runtime.initialCustomMs);
    if (setupStatus !== null) return finishFail(setupStatus);
    if (classifier === null || canonicalPassingOutcome === null || comparisonKey === undefined) {
      return makeErrorOutcome(resolvedName, "missing_definition", `Classifier "${resolvedName}" definition is missing.`, state.readOutcomeTimestamp());
    }

    let invalidPreloadedEvidence = contradictoryBinaryEvidence;
    if (preloadedFiles !== null && !invalidPreloadedEvidence) {
      try {
        assertClassifierEvidenceConsistent(pr.changedFiles, preloadedFiles);
        preloadedCacheable = isClassifierEvidenceCompleteForCaching(
          { changedFiles: pr.changedFiles, files: preloadedFiles },
          true,
        );
      } catch {
        invalidPreloadedEvidence = true;
      }
    }
    const evidenceStatus = state.checkIntrinsicStatus();
    if (evidenceStatus !== null) return finishFail(evidenceStatus);
    const cachedOutcome = invalidPreloadedEvidence
      ? makeErrorOutcome(resolvedName, "classifier_error", "Classifier diff evidence is incomplete.", state.readOutcomeTimestamp(), comparisonKey)
      : tryLookupCachedOutcome(runCache, store, scope, classifier, comparisonKey, canonicalPassingOutcome, state);
    if (cachedOutcome !== null) return cachedOutcome;

    const budgetSnapshot = getClassifierBudgetSnapshot(budget);
    if (budgetSnapshot.remaining <= 0) {
      return makeErrorOutcome(classifier.name, "budget_exceeded", `Classifier execution budget exhausted (max ${budgetSnapshot.maxExecutions}).`, state.readOutcomeTimestamp(), comparisonKey);
    }

    let resolvedFiles = preloadedFiles;
    if (resolvedFiles === null) {
      if (loadFilesFn === null) throw new Error("Either files or loadFiles must be provided when classifier cache misses.");
      const loadStep = await runCancellableStep(state, (stepSig) => Object.freeze({ repo, pr, baseSha, maxDiffBytes, signal: stepSig }), (loaderIn) => loadFilesFn(loaderIn), snapshotPromptFiles, "classifier_error", "Failed to load PR files for classifier.");
      if (!loadStep.ok) return finishFailedStep(state, classifier.name, loadStep, comparisonKey);
      const postLoad = state.checkIntrinsicStatus();
      if (postLoad !== null) return finishFail(postLoad);
      resolvedFiles = loadStep.value;
      let invalidLoadedEvidence = hasContradictoryBinaryEvidence(resolvedFiles);
      if (!invalidLoadedEvidence) {
        try {
          assertClassifierEvidenceConsistent(pr.changedFiles, resolvedFiles);
        } catch {
          invalidLoadedEvidence = true;
        }
      }
      const evidenceStatus = state.checkIntrinsicStatus();
      if (evidenceStatus !== null) return finishFail(evidenceStatus);
      if (invalidLoadedEvidence) {
        return makeErrorOutcome(classifier.name, "classifier_error", "Classifier diff evidence is incomplete.", state.readOutcomeTimestamp(), comparisonKey);
      }
    }

    const promptClassifier: ReadonlyClassifierPromptDef = Object.freeze({ name: classifier.name, description: classifier.description, outcomes: classifier.outcomes, prompt: classifier.prompt });
    let prompt: string;
    let promptTruncated: boolean;
    let promptIncomplete: boolean;
    try {
      const built = buildClassifierPromptDetails({ classifier: { name: classifier.name, description: classifier.description, outcomes: [...classifier.outcomes], prompt: classifier.prompt }, repo, pr, files: resolvedFiles, maxDiffBytes });
      prompt = built.prompt;
      promptTruncated = built.truncated;
      promptIncomplete = built.incompleteEvidence;
    } catch (err) {
      const promptStatus = state.checkStatus();
      if (promptStatus !== null) return finishFail(promptStatus);
      throw err;
    }
    const cacheable =
      (preloadedCacheable !== null ? preloadedCacheable : isClassifierEvidenceCompleteForCaching({ changedFiles: pr.changedFiles, files: resolvedFiles })) &&
      !promptTruncated &&
      !promptIncomplete;

    const execStep = await runCancellableStep(
      state,
      (stepSig) => Object.freeze({ classifier: promptClassifier, repo, prNumber: pr.number, headSha: pr.headSha, baseSha, prompt, signal: stepSig }),
      (execIn) => executor(execIn),
      snapshotExecutorResult,
      "execution_failed",
      "Classifier execution failed.",
      () => (tryConsumeClassifierBudget(budget) ? { ok: true } : { ok: false, errorCode: "budget_exceeded", error: `Classifier execution budget exhausted (max ${budgetSnapshot.maxExecutions}).` }),
    );
    if (!execStep.ok) return finishFailedStep(state, classifier.name, execStep, comparisonKey);
    const postExec = state.checkIntrinsicStatus();
    if (postExec !== null) return finishFail(postExec);
    if (!execStep.value.ok) {
      const errCode = execStep.value.errorCode ?? "execution_failed";
      return makeErrorOutcome(classifier.name, errCode, safeErrorMessage(execStep.value.error, "Classifier execution failed."), errCode === "timeout" ? state.lastSafeTimestamp() : state.readOutcomeTimestamp(), comparisonKey);
    }

    const parsedReply = parseClassifierReply(execStep.value.replyText, classifier.outcomes);
    if (!parsedReply.ok) return makeErrorOutcome(classifier.name, parsedReply.errorCode, safeErrorMessage(parsedReply.error, "Invalid classifier reply."), state.readOutcomeTimestamp(), comparisonKey);
    if (hasAnyLineSecret(parsedReply.outcome) || hasUnsafeReplyOrReasonSecret(execStep.value.replyText, parsedReply.reason)) {
      return makeErrorOutcome(classifier.name, "classifier_error", "Classifier reply rejected because output, verdict, or reason contained unsafe secret content.", state.readOutcomeTimestamp(), comparisonKey);
    }

    const passed = parsedReply.outcome.toLowerCase() === canonicalPassingOutcome.toLowerCase();
    const preCommitIntrinsic = state.checkIntrinsicStatus();
    if (preCommitIntrinsic !== null) return finishFail(preCommitIntrinsic);
    const rawCommitClock = state.readLiveCommitTimestamp();
    const commitStatus = state.checkStatus(rawCommitClock);
    if (commitStatus !== null) return finishFail(commitStatus);

    const evaluatedAt = state.lastSafeTimestamp();
    if (cacheable) {
      setClassifierRunCacheEntry(runCache, { name: classifier.name, classifierSha: classifier.sha, comparisonKey, outcome: parsedReply.outcome, passed, reason: parsedReply.reason, evaluatedAt });
    }
    return Object.freeze({ ok: true as const, name: classifier.name, outcome: parsedReply.outcome, passed, reason: parsedReply.reason, evaluatedAt, cached: false, cacheable, source: "live" as const, comparisonKey });
  } catch (err) {
    return makeErrorOutcome(resolvedName, "classifier_error", safeErrorMessage(err, "Classifier runner encountered an error."), state ? state.lastSafeTimestamp() : initialFallbackTimestamp, comparisonKey);
  }
}

export function toEvaluatedClassifierInput(outcome: RunClassifierOutcome): EvaluatedClassifierInput {
  const snap = assertCleanObject(outcome, "outcome");
  if (typeof snap.ok !== "boolean") throw new Error("outcome.ok must be a boolean.");
  if (snap.ok) {
    if (typeof snap.passed !== "boolean") throw new Error("outcome.passed must be a boolean when ok is true.");
    return snap.passed ? { kind: "passed" } : { kind: "failed" };
  }
  if (typeof snap.errorCode !== "string" || !ALLOWLISTED_ERROR_CODES.has(snap.errorCode)) {
    throw new Error("outcome.errorCode must be an allowlisted ApprovalClassifierErrorCode.");
  }
  return { kind: "error", errorCode: snap.errorCode as ApprovalClassifierErrorCode };
}
