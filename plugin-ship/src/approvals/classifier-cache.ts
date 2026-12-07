import { createHash } from "node:crypto";
import { types } from "node:util";
import { parseRepoSlug } from "../github/repo-slug.js";
import { stripInvisible } from "../safety/invisible.js";
import { isSecretFilename, normalizePathForCheck } from "../safety/never-edit.js";
import { findSecrets } from "../safety/secrets.js";
import type { CachedClassifierEntry } from "../store/approval-runs.js";
import {
  DEFAULT_MAX_CLASSIFIER_DIFF_BYTES,
  MAX_CHANGED_FILES_INPUT,
  MAX_CLASSIFIER_REASON_CHARS,
  MAX_PROMPT_FILES_INPUT,
  type ClassifierPromptFileChangeType,
  type ClassifierPromptFileInput,
  type ClassifierPromptPrInfo,
} from "./classifier-protocol.js";

/** Domain separator versioned into every SHA-256 comparison key. */
export const CLASSIFIER_COMPARISON_KEY_DOMAIN = "ship-approvals-classifier-comparison:v2";
/** Default per-evaluation budget of live classifier runs allowed across rules. */
export const DEFAULT_MAX_CLASSIFIERS_PER_EVAL = 5;
/** Hard upper bound allowed for `ClassifierExecutionBudget`. */
export const MAX_CLASSIFIERS_PER_EVAL = 50;

const MAX_OUTCOMES_COUNT = 50;
const GIT_OID_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/iu;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/iu;
const CLASSIFIER_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/u;
const OUTCOME_LABEL_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u;
const CANONICAL_ARRAY_INDEX_RE = /^(?:0|[1-9]\d{0,9})$/u;
const RESERVED_IDENTIFIER_NAMES: ReadonlySet<string> = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);
const VALID_CHANGE_TYPES: ReadonlySet<string> = new Set([
  "added",
  "deleted",
  "modified",
  "renamed",
]);

const REPLY_CTRL_RE = /[\x00-\x09\x0B\x0C\x0E-\x1F\x7F-\x9F\u2028\u2029]/u;
const DISALLOWED_IGN_RE = /[\u2800\p{Default_Ignorable_Code_Point}\p{Cf}]/u;
const NON_ASCII_SPACE_WHITESPACE_RE = /(?! )\p{White_Space}/u;
const PEM_ANY_MARKER_RE =
  /-----(?:BEGIN|END) [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----/u;

const COMPARISON_INPUT_KEYS: ReadonlySet<string> = new Set([
  "repo",
  "pr",
  "baseSha",
  "maxDiffBytes",
]);
const COMPARISON_INPUT_REQUIRED_KEYS: ReadonlySet<string> = new Set([
  "repo",
  "pr",
  "baseSha",
]);
const PR_COMPARISON_CONSUMED_KEYS: ReadonlySet<string> = new Set([
  "number",
  "title",
  "headBranch",
  "headSha",
  "baseBranch",
  "changedFiles",
]);
const CHANGED_FILE_CONSUMED_KEYS: ReadonlySet<string> = new Set([
  "path",
  "previousPath",
  "additions",
  "deletions",
]);
const CHANGED_FILE_REQUIRED_KEYS: ReadonlySet<string> = new Set([
  "path",
  "additions",
  "deletions",
]);
const CACHE_INIT_KEYS: ReadonlySet<string> = new Set([
  "repo",
  "prNumber",
  "headSha",
  "baseSha",
]);
const CACHE_ENTRY_KEYS: ReadonlySet<string> = new Set([
  "name",
  "classifierSha",
  "comparisonKey",
  "outcome",
  "passed",
  "reason",
  "evaluatedAt",
]);
const VALIDATE_OPTIONS_KEYS: ReadonlySet<string> = new Set([
  "classifierName",
  "classifierSha",
  "comparisonKey",
  "outcomes",
]);
const EVIDENCE_INPUT_KEYS: ReadonlySet<string> = new Set([
  "changedFiles",
  "files",
]);
const PROMPT_FILE_CONSUMED_KEYS: ReadonlySet<string> = new Set([
  "path",
  "changeType",
  "previousPath",
  "oldContent",
  "newContent",
  "isBinary",
]);
const PROMPT_FILE_REQUIRED_KEYS: ReadonlySet<string> = new Set([
  "path",
  "changeType",
  "oldContent",
  "newContent",
]);

/** Inputs whose exact prompt-visible diff state defines a classifier comparison key. */
export interface ClassifierComparisonKeyInput {
  repo: string;
  pr: ClassifierPromptPrInfo;
  baseSha: string;
  maxDiffBytes?: number;
}

/** Normalized identity scope binding a `ClassifierRunCache` instance to one PR comparison. */
export interface ClassifierRunCacheScope {
  readonly repo: string;
  readonly prNumber: number;
  readonly headSha: string;
  readonly baseSha: string;
}

/** Constructor input for `ClassifierRunCache`. */
export interface ClassifierRunCacheInit {
  repo: string;
  prNumber: number;
  headSha: string;
  baseSha: string;
}

/** Cache entry pinned to a mandatory 64-character hex comparison key. */
export interface PinnedCachedClassifierEntry extends CachedClassifierEntry {
  comparisonKey: string;
}

/** Untrusted cache entry fields verified for safe reuse (excluding caller-rule `passed`). */
export interface ValidatedCachedClassifierResult {
  readonly outcome: string;
  readonly reason: string;
  readonly evaluatedAt: number;
}

/** Expected identity and outcome constraints passed to `validateCachedEntryForClassifier`. */
export interface ValidateCachedEntryOptions {
  classifierName: string;
  classifierSha: string;
  comparisonKey: string;
  outcomes: readonly string[];
}

/** Diff metadata and fetched file contents inspected by `isClassifierEvidenceCompleteForCaching`. */
export interface ClassifierEvidenceCompletenessInput {
  changedFiles: ClassifierPromptPrInfo["changedFiles"];
  files: readonly ClassifierPromptFileInput[];
}

/** Immutable snapshot of a `ClassifierExecutionBudget`'s remaining allowance. */
export interface ClassifierBudgetSnapshot {
  readonly maxExecutions: number;
  readonly used: number;
  readonly remaining: number;
}

interface BudgetInternalState {
  readonly maxExecutions: number;
  usedExecutions: number;
}

interface RunCacheInternalState {
  readonly scope: ClassifierRunCacheScope;
  readonly entries: Map<string, PinnedCachedClassifierEntry>;
}

const BUDGET_STATE = new WeakMap<ClassifierExecutionBudget, BudgetInternalState>();
const RUN_CACHE_STATE = new WeakMap<ClassifierRunCache, RunCacheInternalState>();

function hasUnsafeNumericPropOnProto(proto: object): boolean {
  for (const key of Object.getOwnPropertyNames(proto)) {
    if (!CANONICAL_ARRAY_INDEX_RE.test(key)) {
      continue;
    }
    if (Number(key) < 0xffffffff) {
      return true;
    }
  }
  return false;
}

function assertCleanRuntimePrototype(): void {
  if (
    Object.getPrototypeOf(Object.prototype) !== null ||
    Object.getPrototypeOf(Array.prototype) !== Object.prototype ||
    hasUnsafeNumericPropOnProto(Array.prototype) ||
    hasUnsafeNumericPropOnProto(Object.prototype)
  ) {
    throw new Error("Unsafe runtime prototype state detected.");
  }
}

function isPlainObjectBase(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || types.isProxy(value) || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    return false;
  }
  return Object.getOwnPropertySymbols(value).length === 0;
}

function snapshotPlainObject(
  value: unknown,
  consumedKeys: ReadonlySet<string>,
  requiredKeys: ReadonlySet<string>,
  label: string,
  rejectUnknownKeys: boolean,
): Record<string, unknown> {
  if (!isPlainObjectBase(value)) {
    throw new Error(`Invalid ${label}: expected plain object.`);
  }
  const out: Record<string, unknown> = Object.create(null);
  for (const key of Object.getOwnPropertyNames(value)) {
    const desc = Object.getOwnPropertyDescriptor(value, key);
    if (!desc || !Object.hasOwn(desc, "value")) {
      throw new Error(`Invalid ${label}: accessor properties are disallowed.`);
    }
    if (RESERVED_IDENTIFIER_NAMES.has(key)) {
      throw new Error(`Invalid ${label}: reserved key "${key}" is disallowed.`);
    }
    if (!consumedKeys.has(key)) {
      if (rejectUnknownKeys) {
        throw new Error(`Invalid ${label}: unexpected field "${key}".`);
      }
      continue;
    }
    if (!desc.enumerable) {
      throw new Error(`Invalid ${label}: consumed property must be an enumerable data property.`);
    }
    out[key] = desc.value;
  }
  for (const reqKey of requiredKeys) {
    if (!Object.hasOwn(out, reqKey)) {
      throw new Error(`Invalid ${label}: missing required field "${reqKey}".`);
    }
  }
  return out;
}

function snapshotDenseArray(value: unknown, maxLength: number, label: string): unknown[] {
  if (types.isProxy(value) || !Array.isArray(value)) {
    throw new Error(`Invalid ${label}: expected dense array.`);
  }
  if (Object.getPrototypeOf(value) !== Array.prototype) {
    throw new Error(`Invalid ${label}: unexpected array prototype.`);
  }
  if (Object.getOwnPropertySymbols(value).length > 0) {
    throw new Error(`Invalid ${label}: symbol properties are disallowed.`);
  }

  const lengthDesc = Object.getOwnPropertyDescriptor(value, "length");
  if (!lengthDesc || !Object.hasOwn(lengthDesc, "value")) {
    throw new Error(`Invalid ${label}: invalid array length descriptor.`);
  }
  const len = lengthDesc.value;
  if (typeof len !== "number" || !Number.isSafeInteger(len) || len < 0 || len > maxLength) {
    throw new Error(`Invalid ${label}: array length out of bounds.`);
  }

  const out = new Array<unknown>(len);
  let seenIndices = 0;
  for (const name of Object.getOwnPropertyNames(value)) {
    if (name === "length") {
      continue;
    }
    if (!CANONICAL_ARRAY_INDEX_RE.test(name)) {
      throw new Error(`Invalid ${label}: extra non-index array property.`);
    }
    const idx = Number(name);
    if (idx < 0 || idx >= len) {
      throw new Error(`Invalid ${label}: array index out of bounds.`);
    }
    const desc = Object.getOwnPropertyDescriptor(value, name);
    if (!desc || !desc.enumerable || !Object.hasOwn(desc, "value")) {
      throw new Error(`Invalid ${label}: array slot must be an enumerable data property.`);
    }
    out[idx] = desc.value;
    seenIndices += 1;
  }

  if (seenIndices !== len) {
    throw new Error(`Invalid ${label}: sparse arrays are disallowed.`);
  }
  return out;
}

function hasLoneSurrogate(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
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

function countCodePoints(value: string): number {
  let count = 0;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < value.length) {
      const next = value.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        i += 1;
      }
    }
    count += 1;
  }
  return count;
}

function trimAsciiSpaces(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && value.charCodeAt(start) === 0x20) {
    start += 1;
  }
  while (end > start && value.charCodeAt(end - 1) === 0x20) {
    end -= 1;
  }
  return value.slice(start, end);
}

function normalizeRepo(value: unknown, label: string): string {
  if (typeof value !== "string") {
    throw new Error(`Invalid ${label}: expected owner/name.`);
  }
  const parsed = parseRepoSlug(value);
  if (!parsed) {
    throw new Error(`Invalid ${label}: expected owner/name.`);
  }
  return parsed.slug.toLowerCase();
}

function normalizeGitOid(value: unknown, label: string): string {
  if (typeof value !== "string" || !GIT_OID_RE.test(value)) {
    throw new Error(`Invalid ${label}: expected 40- or 64-character hexadecimal SHA.`);
  }
  return value.toLowerCase();
}

function normalizeSha256Hex(value: unknown, label: string): string {
  if (typeof value !== "string" || !SHA256_HEX_RE.test(value)) {
    throw new Error(`Invalid ${label}: expected 64-character hexadecimal SHA-256.`);
  }
  return value.toLowerCase();
}

function normalizePositiveSafeInt(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw new Error(`Invalid ${label}: expected positive safe integer.`);
  }
  return value;
}

function normalizeNonNegativeSafeInt(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(`Invalid ${label}: expected non-negative safe integer.`);
  }
  return value === 0 ? 0 : value;
}

function assertValidClassifierName(value: unknown, label: string): string {
  if (
    typeof value !== "string" ||
    !CLASSIFIER_NAME_RE.test(value) ||
    RESERVED_IDENTIFIER_NAMES.has(value.toLowerCase())
  ) {
    throw new Error(`Invalid ${label}.`);
  }
  return value;
}

function buildOutcomeByLowerMap(allowedOutcomes: readonly string[]): Map<string, string> {
  const outcomesSnap = snapshotDenseArray(allowedOutcomes, MAX_OUTCOMES_COUNT, "outcomes");
  if (outcomesSnap.length === 0) {
    throw new Error("Invalid outcomes: expected non-empty array.");
  }
  const byLower = new Map<string, string>();
  for (let i = 0; i < outcomesSnap.length; i += 1) {
    const outcome = outcomesSnap[i];
    if (
      typeof outcome !== "string" ||
      !OUTCOME_LABEL_RE.test(outcome) ||
      RESERVED_IDENTIFIER_NAMES.has(outcome.toLowerCase())
    ) {
      throw new Error(`Invalid outcome label at index ${i}.`);
    }
    const lower = outcome.toLowerCase();
    if (byLower.has(lower)) {
      throw new Error(`Duplicate outcome label "${outcome}".`);
    }
    byLower.set(lower, outcome);
  }
  return byLower;
}

function readOptionalPreviousPath(snap: Record<string, unknown>, label: string): string | null {
  if (!Object.hasOwn(snap, "previousPath") || snap.previousPath === undefined || snap.previousPath === null) {
    return null;
  }
  if (typeof snap.previousPath !== "string" || snap.previousPath.length === 0) {
    throw new Error(`Invalid ${label}: previousPath must be a non-empty string or null.`);
  }
  return snap.previousPath;
}

/**
 * Returns `true` if `text` contains a detectable secret or PEM private key marker
 * either literally or after stripping invisible characters.
 */
export function containsUnsafeReasonSecret(text: string): boolean {
  if (PEM_ANY_MARKER_RE.test(text) || findSecrets(text).length > 0) {
    return true;
  }
  const stripped = stripInvisible(text);
  if (stripped !== text) {
    return PEM_ANY_MARKER_RE.test(stripped) || findSecrets(stripped).length > 0;
  }
  return false;
}

/**
 * Validates that a classifier reason is a single-line, ASCII-space-trimmed string
 * without lone surrogates, control/invisible characters, lookalike whitespace,
 * oversized length, or secret/PEM leakage.
 */
export function isSafeClassifierReason(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0) {
    return false;
  }
  if (
    hasLoneSurrogate(value) ||
    REPLY_CTRL_RE.test(value) ||
    DISALLOWED_IGN_RE.test(value) ||
    stripInvisible(value) !== value ||
    NON_ASCII_SPACE_WHITESPACE_RE.test(value)
  ) {
    return false;
  }
  if (value !== trimAsciiSpaces(value)) {
    return false;
  }
  if (countCodePoints(value) > MAX_CLASSIFIER_REASON_CHARS) {
    return false;
  }
  return !containsUnsafeReasonSecret(value);
}

function hashUint64(hash: ReturnType<typeof createHash>, value: number): void {
  const buf = Buffer.allocUnsafe(8);
  buf.writeBigUInt64BE(BigInt(value), 0);
  hash.update(buf);
}

function hashUtf16String(hash: ReturnType<typeof createHash>, value: string): void {
  if (value.length > 0xffffffff) {
    throw new Error("String exceeds maximum UTF-16 framing length.");
  }
  const lenBuf = Buffer.allocUnsafe(4);
  lenBuf.writeUInt32BE(value.length, 0);
  hash.update(lenBuf);
  // Encode UTF-16LE code units verbatim so unpaired surrogates never collapse to U+FFFD.
  hash.update(Buffer.from(value, "utf16le"));
}

function hashOptionalUtf16String(hash: ReturnType<typeof createHash>, value: string | null): void {
  if (value === null) {
    hash.update(Buffer.from([0]));
    return;
  }
  hash.update(Buffer.from([1]));
  hashUtf16String(hash, value);
}

/**
 * Compute a lossless SHA-256 comparison key pinning classifier cache entries to exact
 * PR comparison metadata, diff byte budget, and changed-file summary entries.
 */
export function computeClassifierComparisonKey(input: ClassifierComparisonKeyInput): string {
  assertCleanRuntimePrototype();

  const inputSnap = snapshotPlainObject(
    input,
    COMPARISON_INPUT_KEYS,
    COMPARISON_INPUT_REQUIRED_KEYS,
    "comparison key input",
    true,
  );

  const normalizedRepo = normalizeRepo(inputSnap.repo, "repo");
  const normalizedBaseSha = normalizeGitOid(inputSnap.baseSha, "baseSha");
  const maxDiffBytes =
    Object.hasOwn(inputSnap, "maxDiffBytes") && inputSnap.maxDiffBytes !== undefined
      ? normalizePositiveSafeInt(inputSnap.maxDiffBytes, "maxDiffBytes")
      : DEFAULT_MAX_CLASSIFIER_DIFF_BYTES;

  const prSnap = snapshotPlainObject(
    inputSnap.pr,
    PR_COMPARISON_CONSUMED_KEYS,
    PR_COMPARISON_CONSUMED_KEYS,
    "PR metadata",
    false,
  );
  const prNumber = normalizePositiveSafeInt(prSnap.number, "PR number");
  const headSha = normalizeGitOid(prSnap.headSha, "PR headSha");
  if (typeof prSnap.baseBranch !== "string" || prSnap.baseBranch.length === 0) {
    throw new Error("Invalid PR baseBranch: expected non-empty string.");
  }
  if (typeof prSnap.headBranch !== "string" || prSnap.headBranch.length === 0) {
    throw new Error("Invalid PR headBranch: expected non-empty string.");
  }
  if (typeof prSnap.title !== "string") {
    throw new Error("Invalid PR title: expected string.");
  }

  const changedFilesSnap = snapshotDenseArray(
    prSnap.changedFiles,
    MAX_CHANGED_FILES_INPUT,
    "PR changedFiles",
  );
  const parsedChangedFiles = new Array<{
    readonly path: string;
    readonly previousPath: string | null;
    readonly additions: number;
    readonly deletions: number;
  }>(changedFilesSnap.length);

  for (let i = 0; i < changedFilesSnap.length; i += 1) {
    const fileSnap = snapshotPlainObject(
      changedFilesSnap[i],
      CHANGED_FILE_CONSUMED_KEYS,
      CHANGED_FILE_REQUIRED_KEYS,
      `PR changedFiles entry at index ${i}`,
      false,
    );
    const filePath = fileSnap.path;
    if (typeof filePath !== "string" || filePath.length === 0) {
      throw new Error(`Invalid PR changedFiles path at index ${i}.`);
    }
    const previousPath = readOptionalPreviousPath(fileSnap, `PR changedFiles entry at index ${i}`);
    const additions = normalizeNonNegativeSafeInt(fileSnap.additions, `PR changedFiles additions at index ${i}`);
    const deletions = normalizeNonNegativeSafeInt(fileSnap.deletions, `PR changedFiles deletions at index ${i}`);
    parsedChangedFiles[i] = { path: filePath, previousPath, additions, deletions };
  }

  const hash = createHash("sha256");
  hashUtf16String(hash, CLASSIFIER_COMPARISON_KEY_DOMAIN);
  hashUtf16String(hash, normalizedRepo);
  hashUint64(hash, prNumber);
  hashUtf16String(hash, headSha);
  hashUtf16String(hash, normalizedBaseSha);
  hashUtf16String(hash, prSnap.baseBranch);
  hashUtf16String(hash, prSnap.headBranch);
  hashUtf16String(hash, prSnap.title);
  hashUint64(hash, maxDiffBytes);
  hashUint64(hash, parsedChangedFiles.length);

  for (let i = 0; i < parsedChangedFiles.length; i += 1) {
    const entry = parsedChangedFiles[i]!;
    hashUtf16String(hash, entry.path);
    hashOptionalUtf16String(hash, entry.previousPath);
    hashUint64(hash, entry.additions);
    hashUint64(hash, entry.deletions);
  }

  return hash.digest("hex");
}

function getBudgetStateStrict(budget: unknown): BudgetInternalState {
  if (typeof budget !== "object" || budget === null || types.isProxy(budget)) {
    throw new Error("Invalid ClassifierExecutionBudget instance.");
  }
  const state = BUDGET_STATE.get(budget as ClassifierExecutionBudget);
  if (!state) {
    throw new Error("Invalid ClassifierExecutionBudget instance.");
  }
  return state;
}

/**
 * Bounded per-evaluation allowance for live classifier invocations with state isolated in a
 * module-private `WeakMap` and frozen instance properties.
 */
export class ClassifierExecutionBudget {
  constructor(maxExecutions: number = DEFAULT_MAX_CLASSIFIERS_PER_EVAL) {
    assertCleanRuntimePrototype();
    if (new.target !== ClassifierExecutionBudget) {
      throw new Error("ClassifierExecutionBudget cannot be subclassed.");
    }
    if (
      typeof maxExecutions !== "number" ||
      !Number.isSafeInteger(maxExecutions) ||
      maxExecutions < 0 ||
      maxExecutions > MAX_CLASSIFIERS_PER_EVAL
    ) {
      throw new Error(
        `Invalid maxExecutions: expected integer between 0 and ${MAX_CLASSIFIERS_PER_EVAL}.`,
      );
    }
    BUDGET_STATE.set(this, {
      maxExecutions: maxExecutions === 0 ? 0 : maxExecutions,
      usedExecutions: 0,
    });
    Object.freeze(this);
  }

  get maxExecutions(): number {
    return getClassifierBudgetSnapshot(this).maxExecutions;
  }

  get used(): number {
    return getClassifierBudgetSnapshot(this).used;
  }

  get remaining(): number {
    return getClassifierBudgetSnapshot(this).remaining;
  }

  tryConsume(): boolean {
    return tryConsumeClassifierBudget(this);
  }
}

/** Type guard checking genuine non-proxy `ClassifierExecutionBudget` instances. */
export function isClassifierExecutionBudget(value: unknown): value is ClassifierExecutionBudget {
  return (
    typeof value === "object" &&
    value !== null &&
    !types.isProxy(value) &&
    BUDGET_STATE.has(value as ClassifierExecutionBudget)
  );
}

/** Non-overridable accessor reading `ClassifierExecutionBudget` counts directly from `WeakMap` state. */
export function getClassifierBudgetSnapshot(
  budget: ClassifierExecutionBudget,
): ClassifierBudgetSnapshot {
  assertCleanRuntimePrototype();
  const state = getBudgetStateStrict(budget);
  return Object.freeze({
    maxExecutions: state.maxExecutions,
    used: state.usedExecutions,
    remaining: state.maxExecutions - state.usedExecutions,
  });
}

/** Non-overridable consumer decrementing one live classifier budget slot if available. */
export function tryConsumeClassifierBudget(budget: ClassifierExecutionBudget): boolean {
  assertCleanRuntimePrototype();
  const state = getBudgetStateStrict(budget);
  if (state.usedExecutions >= state.maxExecutions) {
    return false;
  }
  state.usedExecutions += 1;
  return true;
}

function getRunCacheStateStrict(cache: unknown): RunCacheInternalState {
  if (typeof cache !== "object" || cache === null || types.isProxy(cache)) {
    throw new Error("Invalid ClassifierRunCache instance.");
  }
  const state = RUN_CACHE_STATE.get(cache as ClassifierRunCache);
  if (!state) {
    throw new Error("Invalid ClassifierRunCache instance.");
  }
  return state;
}

function makeRunCacheEntryMapKey(classifierSha: string, comparisonKey: string): string {
  return `${classifierSha}:${comparisonKey}`;
}

function clonePinnedCacheEntry(entry: PinnedCachedClassifierEntry): PinnedCachedClassifierEntry {
  return {
    name: entry.name,
    classifierSha: entry.classifierSha,
    comparisonKey: entry.comparisonKey,
    outcome: entry.outcome,
    passed: entry.passed,
    reason: entry.reason,
    evaluatedAt: entry.evaluatedAt,
  };
}

/**
 * In-memory per-evaluation classifier run cache scoped to `(repo, prNumber, headSha, baseSha)`,
 * keyed by `(classifierSha, comparisonKey)` with state isolated in a module-private `WeakMap`.
 */
export class ClassifierRunCache {
  constructor(init: ClassifierRunCacheInit) {
    assertCleanRuntimePrototype();
    if (new.target !== ClassifierRunCache) {
      throw new Error("ClassifierRunCache cannot be subclassed.");
    }
    const initSnap = snapshotPlainObject(
      init,
      CACHE_INIT_KEYS,
      CACHE_INIT_KEYS,
      "ClassifierRunCache init",
      true,
    );
    const scope: ClassifierRunCacheScope = Object.freeze({
      repo: normalizeRepo(initSnap.repo, "ClassifierRunCache repo"),
      prNumber: normalizePositiveSafeInt(initSnap.prNumber, "ClassifierRunCache prNumber"),
      headSha: normalizeGitOid(initSnap.headSha, "ClassifierRunCache headSha"),
      baseSha: normalizeGitOid(initSnap.baseSha, "ClassifierRunCache baseSha"),
    });
    RUN_CACHE_STATE.set(this, {
      scope,
      entries: new Map(),
    });
    Object.freeze(this);
  }

  get repo(): string {
    return getRunCacheStateStrict(this).scope.repo;
  }

  get prNumber(): number {
    return getRunCacheStateStrict(this).scope.prNumber;
  }

  get headSha(): string {
    return getRunCacheStateStrict(this).scope.headSha;
  }

  get baseSha(): string {
    return getRunCacheStateStrict(this).scope.baseSha;
  }

  get size(): number {
    return getRunCacheStateStrict(this).entries.size;
  }

  get(classifierSha: string, comparisonKey: string): PinnedCachedClassifierEntry | null {
    return getClassifierRunCacheEntry(this, classifierSha, comparisonKey);
  }

  set(entry: PinnedCachedClassifierEntry): void {
    setClassifierRunCacheEntry(this, entry);
  }

  toEntries(comparisonKey?: string): readonly PinnedCachedClassifierEntry[] {
    return listClassifierRunCacheEntries(this, comparisonKey);
  }

  toCacheJson(comparisonKey?: string): string {
    return serializeClassifierRunCacheJson(this, comparisonKey);
  }
}

/** Type guard checking genuine non-proxy `ClassifierRunCache` instances. */
export function isClassifierRunCache(value: unknown): value is ClassifierRunCache {
  return (
    typeof value === "object" &&
    value !== null &&
    !types.isProxy(value) &&
    RUN_CACHE_STATE.has(value as ClassifierRunCache)
  );
}

/** Non-overridable accessor returning the frozen `(repo, prNumber, headSha, baseSha)` scope. */
export function getClassifierRunCacheScope(cache: ClassifierRunCache): ClassifierRunCacheScope {
  assertCleanRuntimePrototype();
  return getRunCacheStateStrict(cache).scope;
}

/** Non-overridable lookup by `(classifierSha, comparisonKey)` directly from `WeakMap` state. */
export function getClassifierRunCacheEntry(
  cache: ClassifierRunCache,
  classifierSha: string,
  comparisonKey: string,
): PinnedCachedClassifierEntry | null {
  assertCleanRuntimePrototype();
  const state = getRunCacheStateStrict(cache);
  const normSha = normalizeGitOid(classifierSha, "classifierSha");
  const normComp = normalizeSha256Hex(comparisonKey, "comparisonKey");
  const found = state.entries.get(makeRunCacheEntryMapKey(normSha, normComp));
  return found ? clonePinnedCacheEntry(found) : null;
}

/** Non-overridable setter storing a validated cache entry keyed by `(classifierSha, comparisonKey)`. */
export function setClassifierRunCacheEntry(
  cache: ClassifierRunCache,
  entry: PinnedCachedClassifierEntry,
): void {
  assertCleanRuntimePrototype();
  const state = getRunCacheStateStrict(cache);
  const snap = snapshotPlainObject(
    entry,
    CACHE_ENTRY_KEYS,
    CACHE_ENTRY_KEYS,
    "classifier cache entry",
    true,
  );

  const name = assertValidClassifierName(snap.name, "cache entry name");
  const classifierSha = normalizeGitOid(snap.classifierSha, "cache entry classifierSha");
  const comparisonKey = normalizeSha256Hex(snap.comparisonKey, "cache entry comparisonKey");
  if (
    typeof snap.outcome !== "string" ||
    !OUTCOME_LABEL_RE.test(snap.outcome) ||
    RESERVED_IDENTIFIER_NAMES.has(snap.outcome.toLowerCase())
  ) {
    throw new Error("Invalid cache entry outcome.");
  }
  if (typeof snap.passed !== "boolean") {
    throw new Error("Invalid cache entry passed flag: expected boolean.");
  }
  if (!isSafeClassifierReason(snap.reason)) {
    throw new Error("Invalid cache entry reason.");
  }
  const evaluatedAt = normalizeNonNegativeSafeInt(snap.evaluatedAt, "cache entry evaluatedAt");

  const stored: PinnedCachedClassifierEntry = Object.freeze({
    name,
    classifierSha,
    comparisonKey,
    outcome: snap.outcome,
    passed: snap.passed,
    reason: snap.reason,
    evaluatedAt,
  });
  const mapKey = makeRunCacheEntryMapKey(classifierSha, comparisonKey);
  state.entries.delete(mapKey);
  state.entries.set(mapKey, stored);
}

/** Non-overridable snapshot listing cloned entries (optionally filtered to one `comparisonKey`). */
export function listClassifierRunCacheEntries(
  cache: ClassifierRunCache,
  comparisonKey?: string,
): readonly PinnedCachedClassifierEntry[] {
  assertCleanRuntimePrototype();
  const state = getRunCacheStateStrict(cache);
  const normComp =
    comparisonKey !== undefined ? normalizeSha256Hex(comparisonKey, "comparisonKey") : null;
  const out: PinnedCachedClassifierEntry[] = [];
  for (const entry of state.entries.values()) {
    if (normComp !== null && entry.comparisonKey !== normComp) {
      continue;
    }
    out[out.length] = clonePinnedCacheEntry(entry);
  }
  return Object.freeze(out);
}

/**
 * Serialize validated cache entries as `{ [classifierSha]: entry }` compatible with
 * `ApprovalRunStore.insertApprovalRun`, keeping the newest write per `classifierSha`.
 */
export function serializeClassifierRunCacheJson(
  cache: ClassifierRunCache,
  comparisonKey?: string,
): string {
  const entries = listClassifierRunCacheEntries(cache, comparisonKey);
  const out: Record<string, PinnedCachedClassifierEntry> = Object.create(null);
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i]!;
    out[entry.classifierSha] = entry;
  }
  return JSON.stringify(out);
}

/**
 * Validate an untrusted persistent or in-memory cache entry against the target classifier's
 * name, SHA, comparison key, allowed outcomes, and reason safety constraints.
 * Returns canonical outcome casing plus sanitized `reason` & `evaluatedAt` (omitting `passed`
 * so callers recompute pass/fail for their own `expect` outcome), or `null` fail-closed.
 */
export function validateCachedEntryForClassifier(
  rawEntry: unknown,
  options: ValidateCachedEntryOptions,
): ValidatedCachedClassifierResult | null {
  assertCleanRuntimePrototype();

  const optSnap = snapshotPlainObject(
    options,
    VALIDATE_OPTIONS_KEYS,
    VALIDATE_OPTIONS_KEYS,
    "cache validation options",
    true,
  );
  const expectedName = assertValidClassifierName(optSnap.classifierName, "classifierName");
  const expectedSha = normalizeGitOid(optSnap.classifierSha, "classifierSha");
  const expectedComparisonKey = normalizeSha256Hex(optSnap.comparisonKey, "comparisonKey");
  const outcomesByLower = buildOutcomeByLowerMap(optSnap.outcomes as readonly string[]);

  if (!isPlainObjectBase(rawEntry)) {
    return null;
  }
  const ownKeys = Object.getOwnPropertyNames(rawEntry);
  if (ownKeys.length !== CACHE_ENTRY_KEYS.size) {
    return null;
  }

  const snap: Record<string, unknown> = Object.create(null);
  for (let i = 0; i < ownKeys.length; i += 1) {
    const key = ownKeys[i]!;
    if (RESERVED_IDENTIFIER_NAMES.has(key) || !CACHE_ENTRY_KEYS.has(key)) {
      return null;
    }
    const desc = Object.getOwnPropertyDescriptor(rawEntry, key);
    if (!desc || !desc.enumerable || !Object.hasOwn(desc, "value")) {
      return null;
    }
    snap[key] = desc.value;
  }

  if (snap.name !== expectedName) {
    return null;
  }
  if (typeof snap.classifierSha !== "string" || !GIT_OID_RE.test(snap.classifierSha)) {
    return null;
  }
  if (snap.classifierSha.toLowerCase() !== expectedSha) {
    return null;
  }
  if (typeof snap.comparisonKey !== "string" || !SHA256_HEX_RE.test(snap.comparisonKey)) {
    return null;
  }
  if (snap.comparisonKey.toLowerCase() !== expectedComparisonKey) {
    return null;
  }
  if (typeof snap.passed !== "boolean") {
    return null;
  }
  if (typeof snap.outcome !== "string") {
    return null;
  }
  const canonicalOutcome = outcomesByLower.get(snap.outcome.toLowerCase());
  if (!canonicalOutcome) {
    return null;
  }
  if (!isSafeClassifierReason(snap.reason)) {
    return null;
  }
  if (typeof snap.evaluatedAt !== "number" || !Number.isSafeInteger(snap.evaluatedAt) || snap.evaluatedAt < 0) {
    return null;
  }

  return Object.freeze({
    outcome: canonicalOutcome,
    reason: snap.reason,
    evaluatedAt: snap.evaluatedAt === 0 ? 0 : snap.evaluatedAt,
  });
}

function addSummaryPrevMapping(
  map: Map<string, Set<string | null>>,
  key: string,
  prevPath: string | null,
): void {
  let set = map.get(key);
  if (!set) {
    set = new Set<string | null>();
    map.set(key, set);
  }
  set.add(prevPath);
}

function reconcileFileWithSummary(
  path: string,
  changeType: ClassifierPromptFileChangeType,
  previousPath: string | null,
  summaryPrevByExactPath: ReadonlyMap<string, ReadonlySet<string | null>>,
  summaryPrevByNormPath: ReadonlyMap<string, ReadonlySet<string | null>>,
): "ok" | "withheld_secret_file" | "withheld_conflict" {
  const exactSummarySet = summaryPrevByExactPath.get(path);
  const summaryPrevSet =
    exactSummarySet !== undefined
      ? exactSummarySet
      : summaryPrevByNormPath.get(normalizePathForCheck(path, true));

  let effectivePreviousPath = previousPath;
  if (previousPath === null && summaryPrevSet && summaryPrevSet.size === 1) {
    const onlySummaryPrev = summaryPrevSet.values().next().value as string | null;
    if (onlySummaryPrev !== null && changeType === "renamed") {
      effectivePreviousPath = onlySummaryPrev;
    }
  }

  let hasSecretPath =
    isSecretFilename(path) || (previousPath !== null && isSecretFilename(previousPath));
  if (!hasSecretPath && summaryPrevSet) {
    for (const candidatePrev of summaryPrevSet) {
      if (candidatePrev !== null && isSecretFilename(candidatePrev)) {
        hasSecretPath = true;
        break;
      }
    }
  }
  if (hasSecretPath) {
    return "withheld_secret_file";
  }

  let hasConflict = false;
  if (summaryPrevSet) {
    if (summaryPrevSet.size > 1) {
      hasConflict = true;
    } else {
      const onlySummaryPrev = summaryPrevSet.values().next().value as string | null;
      if (onlySummaryPrev !== null) {
        if (previousPath !== null && previousPath !== onlySummaryPrev) {
          hasConflict = true;
        } else if (changeType !== "renamed") {
          hasConflict = true;
        } else {
          effectivePreviousPath = onlySummaryPrev;
        }
      } else if (previousPath !== null || changeType === "renamed") {
        hasConflict = true;
      }
    }
  }
  if (changeType === "renamed" && effectivePreviousPath === null) {
    hasConflict = true;
  }

  return hasConflict ? "withheld_conflict" : "ok";
}

/**
 * Verify that loaded PR diff evidence covers every entry in `changedFiles` without
 * duplicate/unpinned files, rename metadata conflicts, or omitted (`null`) non-binary
 * text sides before persisting a classifier outcome into the run cache.
 */
export function isClassifierEvidenceCompleteForCaching(
  input: ClassifierEvidenceCompletenessInput,
): boolean {
  assertCleanRuntimePrototype();

  const inputSnap = snapshotPlainObject(
    input,
    EVIDENCE_INPUT_KEYS,
    EVIDENCE_INPUT_KEYS,
    "classifier evidence input",
    true,
  );
  const changedFilesSnap = snapshotDenseArray(
    inputSnap.changedFiles,
    MAX_CHANGED_FILES_INPUT,
    "PR changedFiles",
  );
  const promptFilesSnap = snapshotDenseArray(
    inputSnap.files,
    MAX_PROMPT_FILES_INPUT,
    "prompt files",
  );

  const changedExactPaths = new Set<string>();
  const exactPathsByNormPath = new Map<string, Set<string>>();
  const summaryPrevByExactPath = new Map<string, Set<string | null>>();
  const summaryPrevByNormPath = new Map<string, Set<string | null>>();
  let hasDuplicateChangedPath = false;

  for (let i = 0; i < changedFilesSnap.length; i += 1) {
    const fileSnap = snapshotPlainObject(
      changedFilesSnap[i],
      CHANGED_FILE_CONSUMED_KEYS,
      CHANGED_FILE_REQUIRED_KEYS,
      `PR changedFiles entry at index ${i}`,
      false,
    );
    const path = fileSnap.path;
    if (typeof path !== "string" || path.length === 0) {
      throw new Error(`Invalid PR changedFiles path at index ${i}.`);
    }
    const prevPath = readOptionalPreviousPath(fileSnap, `PR changedFiles entry at index ${i}`);
    normalizeNonNegativeSafeInt(fileSnap.additions, `PR changedFiles additions at index ${i}`);
    normalizeNonNegativeSafeInt(fileSnap.deletions, `PR changedFiles deletions at index ${i}`);

    if (changedExactPaths.has(path)) {
      hasDuplicateChangedPath = true;
    }
    changedExactPaths.add(path);

    const normPath = normalizePathForCheck(path, true);
    let exactSet = exactPathsByNormPath.get(normPath);
    if (!exactSet) {
      exactSet = new Set<string>();
      exactPathsByNormPath.set(normPath, exactSet);
    }
    exactSet.add(path);
    addSummaryPrevMapping(summaryPrevByExactPath, path, prevPath);
    addSummaryPrevMapping(summaryPrevByNormPath, normPath, prevPath);
  }

  let complete = !hasDuplicateChangedPath;
  const claimedTargets = new Set<string>();

  for (let i = 0; i < promptFilesSnap.length; i += 1) {
    const fileSnap = snapshotPlainObject(
      promptFilesSnap[i],
      PROMPT_FILE_CONSUMED_KEYS,
      PROMPT_FILE_REQUIRED_KEYS,
      `prompt file entry at index ${i}`,
      false,
    );
    const path = fileSnap.path;
    if (typeof path !== "string" || path.length === 0) {
      throw new Error(`Invalid prompt file path at index ${i}.`);
    }
    const rawChangeType = fileSnap.changeType;
    if (typeof rawChangeType !== "string" || !VALID_CHANGE_TYPES.has(rawChangeType)) {
      throw new Error(`Invalid prompt file changeType at index ${i}.`);
    }
    const changeType = rawChangeType as ClassifierPromptFileChangeType;
    const previousPath = readOptionalPreviousPath(fileSnap, `prompt file entry at index ${i}`);

    let isBinary = false;
    if (Object.hasOwn(fileSnap, "isBinary") && fileSnap.isBinary !== undefined) {
      if (typeof fileSnap.isBinary !== "boolean") {
        throw new Error(`Invalid prompt file isBinary at index ${i}.`);
      }
      isBinary = fileSnap.isBinary;
    }
    const oldContent = fileSnap.oldContent;
    const newContent = fileSnap.newContent;
    if (
      (oldContent !== null && typeof oldContent !== "string") ||
      (newContent !== null && typeof newContent !== "string")
    ) {
      throw new Error(`Invalid prompt file content at index ${i}: expected string or null.`);
    }
    if (
      (changeType === "added" && (oldContent !== null || previousPath !== null)) ||
      (changeType === "deleted" && (newContent !== null || previousPath !== null)) ||
      (changeType === "modified" && previousPath !== null)
    ) {
      throw new Error(`Invalid prompt file fields for changeType "${changeType}" at index ${i}.`);
    }

    if (!complete) {
      continue;
    }

    let matchedTarget: string | null = null;
    if (changedExactPaths.has(path)) {
      matchedTarget = path;
    } else {
      const normPath = normalizePathForCheck(path, true);
      const candidates = exactPathsByNormPath.get(normPath);
      if (candidates && candidates.size === 1) {
        matchedTarget = candidates.values().next().value as string;
      }
    }
    if (matchedTarget === null || claimedTargets.has(matchedTarget)) {
      complete = false;
      continue;
    }
    claimedTargets.add(matchedTarget);

    const reconcileOutcome = reconcileFileWithSummary(
      path,
      changeType,
      previousPath,
      summaryPrevByExactPath,
      summaryPrevByNormPath,
    );
    if (reconcileOutcome === "withheld_conflict") {
      complete = false;
      continue;
    }
    if (reconcileOutcome === "withheld_secret_file" || isBinary) {
      continue;
    }

    if (changeType === "added") {
      if (newContent === null) complete = false;
    } else if (changeType === "deleted") {
      if (oldContent === null) complete = false;
    } else if (oldContent === null || newContent === null) {
      complete = false;
    }
  }

  return complete && claimedTargets.size === changedExactPaths.size;
}
