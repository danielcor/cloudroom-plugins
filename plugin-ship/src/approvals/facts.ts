import {
  evaluateEffectiveGateStatus,
  type GateCheckRun,
  type ParsedGateReceipt,
} from "../gates/container-gates.js";
import { stripInvisible } from "../safety/invisible.js";
import { isNeverEditPath, isSecretFilename } from "../safety/never-edit.js";
import { findSecrets } from "../safety/secrets.js";
import { findCollisionLabels } from "../steward/state-machine.js";
import type { ApprovalWhen } from "./parser.js";

/** Maximum aggregate state evaluations permitted per `matchGlobPath` call before failing closed. */
export const MAX_GLOB_WORK_STEPS = 100_000;
/** Maximum cumulative glob work budget shared across all path predicates in one `evaluateDeterministicWhen` call. */
export const MAX_RULE_GLOB_WORK_STEPS = 250_000;

/** Changed file metadata supplied for deterministic approval rule evaluation. */
export interface ApprovalChangedFile {
  path: string;
  previousPath?: string | null;
  additions: number;
  deletions: number;
}

/** PR metadata snapshot evaluated by `buildApprovalFacts`. */
export interface ApprovalPrInfo {
  number: number;
  title: string;
  headBranch: string;
  headSha: string;
  baseBranch: string;
  authorLogin: string;
  authorAssociation: string;
  labels: readonly string[];
  collisionLabels?: readonly string[];
  isDraft: boolean;
  changedFiles: readonly ApprovalChangedFile[];
}

/** Deterministic PR facts derived without invoking any LLM classifier. */
export interface ApprovalFacts {
  changedPaths: string[];
  totalChangedFiles: number;
  totalChangedLines: number;
  baseBranch: string;
  authorLogin: string;
  authorAssociation: string;
  labels: string[];
  collisionLabels: string[];
  isDraft: boolean;
  touchedNeverEditPaths: string[];
  failingChecks: number;
  pendingChecks: number;
  totalChecks: number;
  ciGreen: boolean;
  sandboxGateReceipt: ParsedGateReceipt | null;
  gateSource: "github_checks" | "sandbox_receipt" | "none";
  gateSatisfied: boolean;
  hasCloudroomBootstrap: boolean;
}

const CTRL_RE = /[\x00-\x1F\x7F-\x9F\u2028\u2029]/u;
const GIT_SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/iu;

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

function normalizeSafeRelativePosixPath(raw: string): string | null {
  if (
    typeof raw !== "string" ||
    raw.length === 0 ||
    hasLoneSurrogate(raw) ||
    CTRL_RE.test(raw) ||
    stripInvisible(raw) !== raw
  ) {
    return null;
  }
  if (raw.includes("\\") || raw.startsWith("/") || raw.endsWith("/")) {
    return null;
  }
  const withoutDotPrefix = raw.replace(/^(?:\.\/)+/u, "");
  if (withoutDotPrefix.length === 0) {
    return null;
  }
  const rawSegments = withoutDotPrefix.split("/");
  if (rawSegments.some((s) => s === "" || s === "." || s === "..")) {
    return null;
  }
  return rawSegments.join("/");
}

function matchSingleSegment(
  pattern: string,
  segment: string,
  budget: { remaining: number },
): "match" | "no_match" | "budget_exceeded" {
  if (
    pattern.length > 0 &&
    segment.length > 0 &&
    Math.ceil(pattern.length / 2) * Math.ceil(segment.length / 2) > budget.remaining
  ) {
    budget.remaining = -1;
    return "budget_exceeded";
  }

  // Iterative DP wildcard matcher over Unicode code points (* matches 0+ code points, ? matches 1 code point).
  const p = Array.from(pattern);
  const s = Array.from(segment);
  const m = p.length;
  const n = s.length;
  const cost = m * n;
  if (cost > budget.remaining) {
    budget.remaining = -1;
    return "budget_exceeded";
  }
  budget.remaining -= cost;

  let prev = new Array<boolean>(n + 1).fill(false);
  let curr = new Array<boolean>(n + 1).fill(false);
  prev[0] = true;

  for (let i = 1; i <= m; i++) {
    const pch = p[i - 1]!;
    curr.fill(false);
    if (pch === "*") {
      curr[0] = prev[0]!;
      for (let j = 1; j <= n; j++) {
        curr[j] = prev[j]! || curr[j - 1]!;
      }
    } else {
      for (let j = 1; j <= n; j++) {
        if (pch === "?" || pch === s[j - 1]!) {
          curr[j] = prev[j - 1]!;
        }
      }
    }
    const tmp = prev;
    prev = curr;
    curr = tmp;
  }
  return prev[n]! ? "match" : "no_match";
}

function evaluateGlobMatch(
  globPattern: string,
  filePath: string,
  sharedBudget?: { remaining: number },
): "match" | "no_match" | "invalid" | "budget_exceeded" {
  if (sharedBudget !== undefined) {
    if (sharedBudget.remaining <= 0) {
      return "budget_exceeded";
    }
    sharedBudget.remaining -= 1;
  }

  const normPattern = normalizeSafeRelativePosixPath(globPattern);
  const normPath = normalizeSafeRelativePosixPath(filePath);
  if (normPattern === null || normPath === null) return "invalid";

  const pSegs = normPattern.split("/");
  const fSegs = normPath.split("/");
  const m = pSegs.length;
  const n = fSegs.length;
  const callLimit =
    sharedBudget !== undefined
      ? Math.min(MAX_GLOB_WORK_STEPS, sharedBudget.remaining)
      : MAX_GLOB_WORK_STEPS;
  const callBudget = { remaining: callLimit };

  if (m * n > callBudget.remaining) {
    if (sharedBudget !== undefined) {
      sharedBudget.remaining = Math.max(0, sharedBudget.remaining - callLimit);
    }
    return "budget_exceeded";
  }
  callBudget.remaining -= m * n;

  let prev = new Array<boolean>(n + 1).fill(false);
  let curr = new Array<boolean>(n + 1).fill(false);
  prev[0] = true;

  for (let i = 1; i <= m; i++) {
    const pat = pSegs[i - 1]!;
    curr.fill(false);
    if (pat === "**") {
      curr[0] = prev[0]!;
      for (let j = 1; j <= n; j++) {
        curr[j] = prev[j]! || curr[j - 1]!;
      }
    } else {
      for (let j = 1; j <= n; j++) {
        if (!prev[j - 1]!) continue;
        const segRes = matchSingleSegment(pat, fSegs[j - 1]!, callBudget);
        if (segRes === "budget_exceeded") {
          if (sharedBudget !== undefined) {
            sharedBudget.remaining = Math.max(0, sharedBudget.remaining - callLimit);
          }
          return "budget_exceeded";
        }
        if (segRes === "match") curr[j] = true;
      }
    }
    const tmp = prev;
    prev = curr;
    curr = tmp;
  }

  if (sharedBudget !== undefined) {
    const spent = callLimit - callBudget.remaining;
    sharedBudget.remaining = Math.max(0, sharedBudget.remaining - spent);
  }
  return prev[n]! ? "match" : "no_match";
}

/**
 * Deterministic, ReDoS-safe, case-sensitive POSIX glob matcher over Unicode code points (`**`, `*`, `?`),
 * running in bounded `O(|pattern| × |path|)` product-time with a fail-closed `MAX_GLOB_WORK_STEPS` limit.
 * Rejects backslashes, control characters, lone UTF-16 surrogates, invisible characters, absolute paths, and `..` segments.
 */
export function matchGlobPath(globPattern: string, filePath: string): boolean {
  return evaluateGlobMatch(globPattern, filePath) === "match";
}

function bindProvenanceReceipt(
  pr: ApprovalPrInfo,
  receipt: ParsedGateReceipt | null | undefined,
  repo: string | null | undefined,
): ParsedGateReceipt | null {
  if (!receipt || typeof receipt !== "object") return null;
  if (typeof pr.headSha !== "string" || !GIT_SHA_RE.test(pr.headSha)) return null;
  if (typeof receipt.commit !== "string" || receipt.commit.toLowerCase() !== pr.headSha.toLowerCase()) {
    return null;
  }
  if (typeof receipt.base !== "string" || receipt.base !== pr.baseBranch) {
    return null;
  }
  if (typeof repo === "string" && repo.trim() !== "") {
    if (typeof receipt.repo !== "string" || receipt.repo.trim().toLowerCase() !== repo.trim().toLowerCase()) {
      return null;
    }
  }
  return receipt;
}

function normalizeLabelForMatch(label: string): string {
  return stripInvisible(label).trim().toLowerCase();
}

function compareCodeUnit(a: string, b: string): number {
  return a === b ? 0 : a < b ? -1 : 1;
}

/**
 * Derive free, deterministic facts about a PR before any LLM classifier runs,
 * verifying sandbox receipt commit/base/repo provenance before accepting receipt pass status.
 */
export function buildApprovalFacts(
  pr: ApprovalPrInfo,
  checkRuns: readonly GateCheckRun[],
  options: {
    repo?: string | null;
    sandboxGateReceipt?: ParsedGateReceipt | null;
    hasCloudroomBootstrap?: boolean;
  } = {},
): ApprovalFacts {
  const changedPathsSet = new Set<string>();
  for (const file of pr.changedFiles) {
    changedPathsSet.add(typeof file.path === "string" ? file.path : "");
    if (file.previousPath !== undefined && file.previousPath !== null) {
      changedPathsSet.add(typeof file.previousPath === "string" ? file.previousPath : "");
    }
  }
  const changedPaths = [...changedPathsSet];

  let totalChangedLines = 0;
  for (const file of pr.changedFiles) {
    if (
      !Number.isSafeInteger(file.additions) ||
      file.additions < 0 ||
      !Number.isSafeInteger(file.deletions) ||
      file.deletions < 0
    ) {
      totalChangedLines = Number.POSITIVE_INFINITY;
      break;
    }
    const nextTotal = totalChangedLines + file.additions + file.deletions;
    if (!Number.isSafeInteger(nextTotal)) {
      totalChangedLines = Number.POSITIVE_INFINITY;
      break;
    }
    totalChangedLines = nextTotal;
  }

  const touchedNeverEditPaths = changedPaths.filter((p) => isNeverEditPath(p) || isSecretFilename(p));
  const provenanceMatchedReceipt = bindProvenanceReceipt(
    pr,
    options.sandboxGateReceipt,
    options.repo,
  );
  const gate = evaluateEffectiveGateStatus(checkRuns, provenanceMatchedReceipt);

  const collisionSet = new Set<string>(findCollisionLabels(pr.labels));
  for (const extra of pr.collisionLabels ?? []) {
    const norm = normalizeLabelForMatch(extra);
    if (norm.length > 0) collisionSet.add(norm);
  }

  return {
    changedPaths,
    totalChangedFiles: pr.changedFiles.length,
    totalChangedLines,
    baseBranch: pr.baseBranch,
    authorLogin: pr.authorLogin,
    authorAssociation: pr.authorAssociation,
    labels: [...pr.labels],
    collisionLabels: [...collisionSet].sort(compareCodeUnit),
    isDraft: pr.isDraft,
    touchedNeverEditPaths,
    failingChecks: gate.failingChecks,
    pendingChecks: gate.pendingChecks,
    totalChecks: gate.totalChecks,
    ciGreen: gate.ciGreen,
    sandboxGateReceipt: gate.receipt,
    gateSource: gate.gateSource,
    gateSatisfied: gate.gateSatisfied,
    hasCloudroomBootstrap: Boolean(options.hasCloudroomBootstrap),
  };
}

function formatPathLabel(file: string): string {
  if (typeof file !== "string") return "(invalid path)";
  return file.length > 0 ? file : "(empty path)";
}

export const DETERMINISTIC_ERROR_CODES = Object.freeze([
  "glob_budget_exceeded",
  "invalid_path",
  "deterministic_error",
] as const);

export type DeterministicErrorCode = (typeof DETERMINISTIC_ERROR_CODES)[number];

const APPROVAL_RULE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/u;
const RESERVED_APPROVAL_RULE_IDS = new Set(["__proto__", "constructor", "prototype"]);

export function isValidApprovalRuleId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    !RESERVED_APPROVAL_RULE_IDS.has(value) &&
    APPROVAL_RULE_ID_RE.test(value) &&
    findSecrets(value).length === 0
  );
}

export interface DeterministicWhenEvaluation {
  readonly matched: boolean;
  readonly indeterminate: boolean;
  readonly indeterminateCode: DeterministicErrorCode | null;
  readonly failedReasons: string[];
}

/**
 * Evaluate free deterministic `when` conditions, distinguishing ordinary predicate misses
 * from fail-closed `indeterminate` results (such as shared glob work budget exhaustion or
 * unsupported/invalid file paths).
 */
export function evaluateDeterministicWhenDetailed(
  when: ApprovalWhen,
  facts: ApprovalFacts,
): DeterministicWhenEvaluation {
  const failedReasons: string[] = [];
  const globBudget = { remaining: MAX_RULE_GLOB_WORK_STEPS };
  let indeterminate = false;
  let indeterminateCode: DeterministicErrorCode | null = null;

  for (const [name, patterns] of [
    ["all_paths_match", when.all_paths_match],
    ["any_path_matches", when.any_path_matches],
    ["no_path_matches", when.no_path_matches],
  ] as const) {
    for (const pattern of patterns ?? []) {
      if (normalizeSafeRelativePosixPath(pattern) === null) {
        return {
          matched: false,
          indeterminate: true,
          indeterminateCode: "deterministic_error",
          failedReasons: [`${name}: invalid glob pattern`],
        };
      }
    }
  }

  for (const file of facts.changedPaths) {
    if (normalizeSafeRelativePosixPath(file) === null) {
      indeterminate = true;
      indeterminateCode = "invalid_path";
      break;
    }
  }

  if (when.all_paths_match) {
    if (facts.changedPaths.length === 0) {
      failedReasons.push("all_paths_match: PR has no changed file paths");
    } else {
      const nonMatching: string[] = [];
      let budgetExceeded = false;
      let sawInvalidPath = false;
      for (const file of facts.changedPaths) {
        let matchedFile = false;
        let fileHadInvalid = false;
        for (const pat of when.all_paths_match) {
          const res = evaluateGlobMatch(pat, file, globBudget);
          if (res === "budget_exceeded") {
            budgetExceeded = true;
            break;
          }
          if (res === "invalid") {
            indeterminateCode ??= normalizeSafeRelativePosixPath(pat) === null
            ? "deterministic_error"
            : "invalid_path";
            fileHadInvalid = true;
          }
          if (res === "match") {
            matchedFile = true;
            break;
          }
        }
        if (budgetExceeded) break;
        if (!matchedFile) {
          if (fileHadInvalid) sawInvalidPath = true;
          nonMatching.push(formatPathLabel(file));
        }
      }
      if (budgetExceeded) {
        indeterminate = true;
        if (indeterminateCode !== "deterministic_error") indeterminateCode = "glob_budget_exceeded";
        failedReasons.push("all_paths_match: glob evaluation work budget exceeded");
      } else if (nonMatching.length > 0) {
        if (sawInvalidPath) {
          indeterminate = true;
          indeterminateCode ??= "invalid_path";
        }
        failedReasons.push(`all_paths_match: ${nonMatching.slice(0, 3).join(", ")} outside allowed globs`);
      }
    }
  }

  if (when.any_path_matches) {
    let anyHit = false;
    let budgetExceeded = false;
    let sawInvalidPath = false;
    for (const file of facts.changedPaths) {
      for (const pat of when.any_path_matches) {
        const res = evaluateGlobMatch(pat, file, globBudget);
        if (res === "budget_exceeded") {
          budgetExceeded = true;
          break;
        }
        if (res === "invalid") {
          indeterminateCode ??= normalizeSafeRelativePosixPath(pat) === null
            ? "deterministic_error"
            : "invalid_path";
          sawInvalidPath = true;
        }
        if (res === "match") {
          anyHit = true;
          break;
        }
      }
      if (budgetExceeded || anyHit) break;
    }
    if (budgetExceeded) {
      indeterminate = true;
      if (indeterminateCode !== "deterministic_error") indeterminateCode = "glob_budget_exceeded";
      failedReasons.push("any_path_matches: glob evaluation work budget exceeded");
    } else if (!anyHit) {
      if (sawInvalidPath) {
        indeterminate = true;
        indeterminateCode ??= "invalid_path";
      }
      failedReasons.push("any_path_matches: no changed file matched");
    }
  }

  if (when.no_path_matches) {
    const blockedOrUnsafe: string[] = [];
    let budgetExceeded = false;
    let sawInvalidPath = false;
    for (const file of facts.changedPaths) {
      if (normalizeSafeRelativePosixPath(file) === null) {
        sawInvalidPath = true;
        blockedOrUnsafe.push(formatPathLabel(file));
        continue;
      }
      for (const pat of when.no_path_matches) {
        const res = evaluateGlobMatch(pat, file, globBudget);
        if (res === "budget_exceeded") {
          budgetExceeded = true;
          break;
        }
        if (res === "invalid") {
          indeterminateCode ??= normalizeSafeRelativePosixPath(pat) === null
            ? "deterministic_error"
            : "invalid_path";
          sawInvalidPath = true;
          blockedOrUnsafe.push(formatPathLabel(file));
          break;
        }
        if (res === "match") {
          blockedOrUnsafe.push(formatPathLabel(file));
          break;
        }
      }
      if (budgetExceeded) break;
    }
    if (budgetExceeded) {
      indeterminate = true;
      if (indeterminateCode !== "deterministic_error") indeterminateCode = "glob_budget_exceeded";
      failedReasons.push("no_path_matches: glob evaluation work budget exceeded");
    } else if (blockedOrUnsafe.length > 0) {
      if (sawInvalidPath) {
        indeterminate = true;
        indeterminateCode ??= "invalid_path";
      }
      failedReasons.push(
        `no_path_matches: excluded or unsafe file(s) touched (${blockedOrUnsafe.slice(0, 3).join(", ")})`,
      );
    }
  }

  if (when.max_changed_files !== undefined) {
    if (
      !Number.isSafeInteger(facts.totalChangedFiles) ||
      facts.totalChangedFiles < 0 ||
      facts.totalChangedFiles > when.max_changed_files
    ) {
      failedReasons.push(`max_changed_files: ${facts.totalChangedFiles} > ${when.max_changed_files}`);
    }
  }

  if (when.max_changed_lines !== undefined) {
    if (
      !Number.isSafeInteger(facts.totalChangedLines) ||
      facts.totalChangedLines < 0 ||
      facts.totalChangedLines > when.max_changed_lines
    ) {
      failedReasons.push(`max_changed_lines: ${facts.totalChangedLines} > ${when.max_changed_lines}`);
    }
  }

  if (when.base_branches) {
    if (!when.base_branches.includes(facts.baseBranch)) {
      failedReasons.push(`base_branches: "${facts.baseBranch}" not in [${when.base_branches.join(", ")}]`);
    }
  }

  if (when.authors) {
    const authorLower = facts.authorLogin.trim().toLowerCase();
    if (!authorLower || !when.authors.some((a) => a.trim().toLowerCase() === authorLower)) {
      failedReasons.push(`authors: "${facts.authorLogin}" not allowlisted`);
    }
  }

  if (when.author_associations) {
    const assocUpper = facts.authorAssociation.trim().toUpperCase();
    if (!assocUpper || !when.author_associations.some((a) => a.trim().toUpperCase() === assocUpper)) {
      failedReasons.push(`author_associations: "${facts.authorAssociation}" not allowlisted`);
    }
  }

  if (when.labels_include || when.labels_exclude) {
    const normalizedLabels = facts.labels.map(normalizeLabelForMatch).filter((l) => l.length > 0);
    const labelSet = new Set(normalizedLabels);

    if (when.labels_include) {
      const missing = when.labels_include.filter((req) => {
        const norm = normalizeLabelForMatch(req);
        return norm.length === 0 || !labelSet.has(norm);
      });
      if (missing.length > 0) {
        failedReasons.push(`labels_include: missing [${missing.join(", ")}]`);
      }
    }

    if (when.labels_exclude) {
      const excludedSet = new Set(
        when.labels_exclude.map(normalizeLabelForMatch).filter((l) => l.length > 0),
      );
      const present = facts.labels.filter((l) => excludedSet.has(normalizeLabelForMatch(l)));
      if (present.length > 0) {
        failedReasons.push(`labels_exclude: disallowed label(s) [${present.join(", ")}]`);
      }
    }
  }

  if (when.is_draft !== undefined && facts.isDraft !== when.is_draft) {
    failedReasons.push(`is_draft: expected ${when.is_draft}, got ${facts.isDraft}`);
  }

  if (when.ci_green !== undefined && facts.ciGreen !== when.ci_green) {
    failedReasons.push(
      `ci_green: expected ${when.ci_green}, got ${facts.ciGreen} (source=${facts.gateSource}, total=${facts.totalChecks}, failing=${facts.failingChecks}, pending=${facts.pendingChecks})`,
    );
  }

  if (when.gate_receipt_pass !== undefined) {
    const hasPassingReceipt =
      facts.sandboxGateReceipt !== null && facts.sandboxGateReceipt.result === "PASS";
    if (hasPassingReceipt !== when.gate_receipt_pass) {
      failedReasons.push(
        `gate_receipt_pass: expected ${when.gate_receipt_pass}, got ${hasPassingReceipt}`,
      );
    }
  }

  if (when.no_never_edit_paths !== undefined) {
    const hasNoNeverEditPaths = facts.touchedNeverEditPaths.length === 0;
    if (hasNoNeverEditPaths !== when.no_never_edit_paths) {
      failedReasons.push(
        when.no_never_edit_paths
          ? `no_never_edit_paths: protected/secret files touched (${facts.touchedNeverEditPaths.slice(0, 3).join(", ")})`
          : "no_never_edit_paths: expected protected/secret file(s) to be touched, got none",
      );
    }
  }

  if (indeterminateCode === "invalid_path" && failedReasons.length === 0) {
    failedReasons.push("changed_paths: unsupported or invalid changed file path");
  }

  return {
    matched: !indeterminate && failedReasons.length === 0,
    indeterminate,
    indeterminateCode: indeterminate ? (indeterminateCode ?? "deterministic_error") : null,
    failedReasons,
  };
}

/**
 * Evaluate free deterministic `when` conditions; any unmet condition returns `matched: false`.
 */
export function evaluateDeterministicWhen(
  when: ApprovalWhen,
  facts: ApprovalFacts,
): { matched: boolean; failedReasons: string[] } {
  const res = evaluateDeterministicWhenDetailed(when, facts);
  return {
    matched: res.matched,
    failedReasons: res.failedReasons,
  };
}
