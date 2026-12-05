import { posix } from "node:path";
import {
  evaluateEffectiveGateStatus,
  type GateCheckRun,
  type ParsedGateReceipt,
} from "../gates/container-gates.js";
import { stripInvisible } from "../safety/invisible.js";
import { isNeverEditPath, isSecretFilename } from "../safety/never-edit.js";
import { findCollisionLabels } from "../steward/state-machine.js";
import type { ApprovalWhen } from "./parser.js";

/** Changed file metadata supplied for deterministic approval rule evaluation. */
export interface ApprovalChangedFile {
  path: string;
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

function normalizeSafeRelativePosixPath(raw: string): string | null {
  if (typeof raw !== "string" || raw.length === 0 || CTRL_RE.test(raw)) {
    return null;
  }
  if (stripInvisible(raw) !== raw) {
    return null;
  }
  const slashed = raw.replace(/\\/gu, "/");
  if (slashed.startsWith("/")) {
    return null;
  }
  const normalized = posix.normalize(slashed);
  if (
    normalized === "" ||
    normalized === "." ||
    normalized === ".." ||
    normalized.startsWith("../") ||
    normalized.startsWith("/")
  ) {
    return null;
  }
  const clean =
    normalized.endsWith("/") && normalized.length > 1
      ? normalized.slice(0, -1)
      : normalized;
  const segments = clean.split("/");
  if (segments.some((s) => s === "" || s === "." || s === "..")) {
    return null;
  }
  return clean;
}

function matchSingleSegment(pattern: string, segment: string): boolean {
  // Iterative DP wildcard matcher (* matches 0+ chars, ? matches 1 char) — linear-time, no ReDoS.
  const m = pattern.length;
  const n = segment.length;
  let prev = new Array<boolean>(n + 1).fill(false);
  let curr = new Array<boolean>(n + 1).fill(false);
  prev[0] = true;

  for (let i = 1; i <= m; i++) {
    const pch = pattern[i - 1]!;
    curr.fill(false);
    if (pch === "*") {
      curr[0] = prev[0]!;
      for (let j = 1; j <= n; j++) {
        curr[j] = prev[j]! || curr[j - 1]!;
      }
    } else {
      for (let j = 1; j <= n; j++) {
        if (pch === "?" || pch === segment[j - 1]!) {
          curr[j] = prev[j - 1]!;
        }
      }
    }
    const tmp = prev;
    prev = curr;
    curr = tmp;
  }
  return prev[n]!;
}

/**
 * Deterministic, ReDoS-safe, case-sensitive POSIX glob matcher supporting `**`, `*`, and `?`.
 * Rejects control characters, invisible characters, absolute paths, and `..` path traversals.
 */
export function matchGlobPath(globPattern: string, filePath: string): boolean {
  const normPattern = normalizeSafeRelativePosixPath(globPattern);
  const normPath = normalizeSafeRelativePosixPath(filePath);
  if (normPattern === null || normPath === null) return false;

  const pSegs = normPattern.split("/");
  const fSegs = normPath.split("/");
  const m = pSegs.length;
  const n = fSegs.length;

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
        if (prev[j - 1]! && matchSingleSegment(pat, fSegs[j - 1]!)) {
          curr[j] = true;
        }
      }
    }
    const tmp = prev;
    prev = curr;
    curr = tmp;
  }
  return prev[n]!;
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
  const changedPaths = pr.changedFiles.map((f) => f.path);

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
    totalChangedFiles: changedPaths.length,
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

/**
 * Evaluate free deterministic `when` conditions; any unmet condition returns `matched: false`.
 */
export function evaluateDeterministicWhen(
  when: ApprovalWhen,
  facts: ApprovalFacts,
): { matched: boolean; failedReasons: string[] } {
  const failedReasons: string[] = [];

  if (when.all_paths_match) {
    if (facts.changedPaths.length === 0) {
      failedReasons.push("all_paths_match: PR has no changed file paths");
    } else {
      const nonMatching = facts.changedPaths.filter(
        (file) => !when.all_paths_match!.some((pat) => matchGlobPath(pat, file)),
      );
      if (nonMatching.length > 0) {
        failedReasons.push(`all_paths_match: ${nonMatching.slice(0, 3).join(", ")} outside allowed globs`);
      }
    }
  }

  if (when.any_path_matches) {
    const anyHit = facts.changedPaths.some((file) =>
      when.any_path_matches!.some((pat) => matchGlobPath(pat, file)),
    );
    if (!anyHit) {
      failedReasons.push("any_path_matches: no changed file matched");
    }
  }

  if (when.no_path_matches) {
    const blockedOrUnsafe = facts.changedPaths.filter(
      (file) =>
        normalizeSafeRelativePosixPath(file) === null ||
        when.no_path_matches!.some((pat) => matchGlobPath(pat, file)),
    );
    if (blockedOrUnsafe.length > 0) {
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

  if (when.no_never_edit_paths && facts.touchedNeverEditPaths.length > 0) {
    failedReasons.push(
      `no_never_edit_paths: protected/secret files touched (${facts.touchedNeverEditPaths.slice(0, 3).join(", ")})`,
    );
  }

  return {
    matched: failedReasons.length === 0,
    failedReasons,
  };
}
