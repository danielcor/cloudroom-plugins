import type { CheckoutInspection } from "../contract.js";
import { parseGitHubRemoteUrl, parseRepoSlug, type PullRequestSummary, type RepoMeta } from "../github/client.js";
import { isNeverEditPath, isSecretFilename, normalizePathForCheck, stripInvisible } from "../safety/never-edit.js";

export interface PreflightIssue {
  code: string;
  message: string;
  paths?: string[];
}

export interface DecodedNulPathsResult {
  ok: boolean;
  paths: string[];
  invalidCount: number;
}

const FATAL_UTF8_DECODER = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/**
 * Decode a NUL-delimited Git path buffer strictly as UTF-8. Non-UTF-8 byte
 * sequences are counted rather than lossily replaced with U+FFFD so distinct
 * paths can never collide after decoding.
 */
export function decodeStrictUtf8NulPaths(raw: Uint8Array): DecodedNulPathsResult {
  const paths: string[] = [];
  let invalidCount = 0;
  let start = 0;
  for (let i = 0; i <= raw.length; i++) {
    if (i !== raw.length && raw[i] !== 0) continue;
    if (i > start) {
      const slice = raw.subarray(start, i);
      try {
        paths.push(FATAL_UTF8_DECODER.decode(slice));
      } catch {
        invalidCount += 1;
      }
    }
    start = i + 1;
  }
  return { ok: invalidCount === 0, paths, invalidCount };
}

export interface PublishPlanExistingPr {
  number: number;
  url: string;
  isDraft: boolean;
  /** Verified remote head commit OID of the existing PR, or `null` when unavailable. */
  headRefOid: string | null;
}

export interface PublishPlan {
  repoSlug: string;
  remote: string;
  expectedCurrentBranch: string;
  targetBranch: string;
  createBranch: boolean;
  baseBranch: string;
  /** Approved working-tree/index staging selection. */
  filesToStage: string[];
  /**
   * Exact commit-delta path set derived from the candidate index; must be verified with
   * `--no-renames --ignore-submodules=none --name-only -z` decoded strictly as UTF-8.
   */
  expectedCommitPaths: string[];
  /** Exact Git tree OID (`git write-tree`) of the approved candidate commit tree, or `null` when no commit will be created. */
  expectedTreeOid: string | null;
  /** Exact Git tree OID (`git write-tree`) of the pre-stage live index captured at inspection time. */
  expectedIndexTreeOid: string;
  expectedFileFingerprints: Record<string, string>;
  isPrivate: boolean;
  existingPr: PublishPlanExistingPr | null;
  expectedHeadSha: string;
  aheadCount: number;
}

export interface PreflightResult {
  ok: boolean;
  blockers: PreflightIssue[];
  warnings: PreflightIssue[];
  resolvedBaseBranch: string | null;
  plan: PublishPlan | null;
}

export interface PreflightInput {
  inspection: CheckoutInspection;
  remoteName: string;
  /** Raw single effective push URL from `git remote get-url --push --all <remote>`, distinct from sanitized inspection.remotes. */
  rawPushRemoteUrl: string;
  pushUrlCount: number;
  repoMeta: RepoMeta | null;
  existingPr: PullRequestSummary | null;
  aheadCount: number;
  diffSecretFinding: { kind: string; line: number } | null;
  localSecretMatchSource: string | null;
  fileFingerprints: Readonly<Record<string, string>>;
  directoryPaths: readonly string[];
  /** Strict UTF-8 paths from `git ls-files -z` (including assume-unchanged and skip-worktree entries). */
  trackedIndexPaths: readonly string[];
  /** Strict UTF-8 paths from `git diff --cached --no-renames --ignore-submodules=none --name-only -z`. */
  stagedFiles: readonly string[];
  /** Strict UTF-8 commit-delta paths computed in a disposable candidate index via `git diff --cached --no-renames --ignore-submodules=none --name-only -z`. */
  candidateCommitPaths: readonly string[];
  /** Git tree OID (`git write-tree`) of the inspected candidate index whose diff was scanned, or `null` when no commit delta exists. */
  candidateTreeOid: string | null;
  /** Git tree OID (`git write-tree`) of the live index at inspection time (before candidate staging). */
  indexTreeOid: string;
  /** True when any raw `-z` Git path buffer from status, index, or candidate diff contained invalid UTF-8 bytes. */
  hasInvalidUtf8Paths: boolean;
  requestedBranch?: string;
  baseBranch?: string;
  includeFiles?: readonly string[];
  nonInteractive?: boolean;
  allowPublicCommit?: boolean;
}

const REF_CTRL_RE = /[\x00-\x1F\x7F]/u;
const REF_FORBIDDEN_CHARS_RE = /[~^:?*[\\]/u;
const GIT_OID_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;
const PUSH_PERMISSIONS = new Set(["admin", "maintain", "write"]);

function hasValidGitRefName(name: string): boolean {
  if (!name || name.startsWith("-") || name === "@") return false;
  if (REF_CTRL_RE.test(name) || /\p{White_Space}/u.test(name) || stripInvisible(name) !== name) return false;
  if (REF_FORBIDDEN_CHARS_RE.test(name)) return false;
  if (
    name.startsWith("/") ||
    name.endsWith("/") ||
    name.endsWith(".") ||
    name.includes("..") ||
    name.includes("//") ||
    name.includes("@{")
  ) {
    return false;
  }
  const parts = name.split("/");
  return parts.every((p) => p.length > 0 && !p.startsWith(".") && !p.endsWith(".lock"));
}

function hasDisallowedRemoteCredentials(rawUrl: string): boolean {
  const trimmed = rawUrl.trim();
  if (/^https?:\/\//iu.test(trimmed)) {
    if (/^https?:\/\/[^/?#]*@/iu.test(trimmed)) return true;
    try {
      const parsed = new URL(trimmed);
      return parsed.username !== "" || parsed.password !== "";
    } catch {
      return true;
    }
  }
  if (/^ssh:\/\//iu.test(trimmed)) {
    if (/^ssh:\/\/[^/?#@]*:[^/?#@]*@/iu.test(trimmed)) return true;
    try {
      const parsed = new URL(trimmed);
      return parsed.password !== "";
    } catch {
      return true;
    }
  }
  return false;
}

interface CanonicalGitHubDestination {
  transport: "https" | "http" | "ssh" | "scp";
  sshUser: string;
  host: "github.com";
  port: number;
  slugLower: string;
}

/** Build the canonical HTTPS GitHub pull request URL from validated repo slug and PR number. */
export function buildCanonicalPrUrl(repoSlug: string, prNumber: number): string {
  return `https://github.com/${repoSlug}/pull/${prNumber}`;
}

/**
 * Validate a GitHub PR URL strictly on the raw string without dot-segment or query
 * normalization, and return its canonical URL constructed from `repoSlug` + `prNumber`.
 */
export function validateAndCanonicalizePrUrl(
  url: unknown,
  repoSlug: string,
  expectedPrNumber: number | null,
): { ok: true; prNumber: number; canonicalUrl: string } | { ok: false } {
  if (typeof url !== "string" || !url || url !== url.trim()) {
    return { ok: false };
  }
  if (REF_CTRL_RE.test(url) || stripInvisible(url) !== url) {
    return { ok: false };
  }
  if (/[\\?%#]/u.test(url)) {
    return { ok: false };
  }
  const match = /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/pull\/([1-9][0-9]*)$/u.exec(url);
  if (!match) {
    return { ok: false };
  }
  const owner = match[1]!;
  const name = match[2]!;
  if (owner === "." || owner === ".." || name === "." || name === "..") {
    return { ok: false };
  }
  if (`${owner}/${name}`.toLowerCase() !== repoSlug.toLowerCase()) {
    return { ok: false };
  }
  const prNumber = Number(match[3]);
  if (!Number.isSafeInteger(prNumber) || prNumber <= 0) {
    return { ok: false };
  }
  if (expectedPrNumber !== null && prNumber !== expectedPrNumber) {
    return { ok: false };
  }
  return {
    ok: true,
    prNumber,
    canonicalUrl: buildCanonicalPrUrl(repoSlug, prNumber),
  };
}

function hasCleanRawRemotePath(trimmed: string): boolean {
  if (
    !trimmed ||
    trimmed.includes("::") ||
    REF_CTRL_RE.test(trimmed) ||
    /\s/u.test(trimmed) ||
    stripInvisible(trimmed) !== trimmed
  ) {
    return false;
  }
  if (/[\\?%#]/u.test(trimmed)) {
    return false;
  }
  if (!trimmed.includes("://")) {
    const scpMatch = /^(?:[A-Za-z0-9._-]+@)?github\.com:([^/\\?#\s:]+)\/([^/\\?#\s]+?)\/?$/iu.exec(trimmed);
    if (!scpMatch) return false;
    return scpMatch[1] !== "." && scpMatch[1] !== ".." && scpMatch[2] !== "." && scpMatch[2] !== "..";
  }
  const urlMatch = /^(?:https|http|ssh):\/\/[^/?#\\]+(\/[^?#\\]*)$/u.exec(trimmed);
  if (!urlMatch) return false;
  const rawPath = urlMatch[1]!;
  const pathMatch = /^\/([^/]+)\/([^/]+)\/?$/u.exec(rawPath);
  if (!pathMatch) return false;
  if (pathMatch[1] === "." || pathMatch[1] === ".." || pathMatch[2] === "." || pathMatch[2] === "..") {
    return false;
  }
  try {
    return new URL(trimmed).pathname === rawPath;
  } catch {
    return false;
  }
}

function canonicalizeGitHubDestination(rawUrl: string): CanonicalGitHubDestination | null {
  const trimmed = rawUrl.trim();
  if (!hasCleanRawRemotePath(trimmed)) return null;
  const parsedRemote = parseGitHubRemoteUrl(trimmed);
  if (!parsedRemote) return null;

  if (!trimmed.includes("://")) {
    const scpMatch = /^(?:([A-Za-z0-9._-]+)@)?github\.com:/iu.exec(trimmed);
    if (!scpMatch) return null;
    return {
      transport: "scp",
      sshUser: scpMatch[1] ?? "",
      host: "github.com",
      port: 22,
      slugLower: parsedRemote.slug.toLowerCase(),
    };
  }

  if (!/^(?:https|http|ssh):\/\//u.test(trimmed)) {
    return null;
  }

  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "https:") {
      return {
        transport: "https",
        sshUser: "",
        host: "github.com",
        port: parsed.port ? Number(parsed.port) : 443,
        slugLower: parsedRemote.slug.toLowerCase(),
      };
    }
    if (parsed.protocol === "http:") {
      return {
        transport: "http",
        sshUser: "",
        host: "github.com",
        port: parsed.port ? Number(parsed.port) : 80,
        slugLower: parsedRemote.slug.toLowerCase(),
      };
    }
    if (parsed.protocol === "ssh:") {
      return {
        transport: "ssh",
        sshUser: parsed.username,
        host: "github.com",
        port: parsed.port ? Number(parsed.port) : 22,
        slugLower: parsedRemote.slug.toLowerCase(),
      };
    }
    return null;
  } catch {
    return null;
  }
}

function sameCanonicalDestination(a: CanonicalGitHubDestination, b: CanonicalGitHubDestination): boolean {
  return (
    a.transport === b.transport &&
    a.sshUser === b.sshUser &&
    a.host === b.host &&
    a.port === b.port &&
    a.slugLower === b.slugLower
  );
}

/** Validate a Git branch name using Git-compatible ref rules without silent trimming. */
export function isValidGitBranchName(name: string): boolean {
  return name !== "HEAD" && hasValidGitRefName(name);
}

/** Validate a Git remote name using Git-compatible ref rules without silent trimming. */
export function isValidGitRemoteName(name: string): boolean {
  return hasValidGitRefName(name);
}

/** Suggest a safe `ship/<slug>` branch name derived from a hint or changed filenames. */
export function suggestShipBranchName(changedFiles: readonly string[], hint?: string): string {
  const raw = stripInvisible(hint?.trim() || changedFiles[0] || "changes");
  const withoutExt = raw.replace(/\.[^/.]+$/u, "");
  const slug = withoutExt
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 48)
    .replace(/-+$/u, "");
  const candidate = `ship/${slug || "changes"}`;
  return isValidGitBranchName(candidate) ? candidate : "ship/changes";
}

function isSafeRelativeFilePath(p: string): boolean {
  if (!p || p.includes("\0") || /[\r\n]/u.test(p)) return false;
  if (p.startsWith("/") || p.startsWith("\\") || p.endsWith("/") || p.endsWith("\\") || /^[A-Za-z]:/u.test(p)) {
    return false;
  }
  const rawSegs = p.split(/[\\/]/u);
  if (rawSegs.some((seg) => seg === "..")) return false;
  const norm = normalizePathForCheck(p);
  return norm !== "" && norm !== "." && norm !== ".." && !norm.startsWith("../");
}

function isValidRawPathArray(value: unknown): value is readonly string[] {
  if (!Array.isArray(value)) return false;
  for (let i = 0; i < value.length; i++) {
    const entry = value[i];
    if (typeof entry !== "string" || entry.length === 0 || entry.includes("\0")) {
      return false;
    }
  }
  return true;
}

function disambiguateBranchName(baseSuggested: string, defaultBranch: string, effectiveBase: string): string {
  if (baseSuggested !== defaultBranch && baseSuggested !== effectiveBase) {
    return baseSuggested;
  }
  const candidates = [`${baseSuggested}-update`, "ship/changes-update", "ship/update-branch"];
  return (
    candidates.find((c) => isValidGitBranchName(c) && c !== defaultBranch && c !== effectiveBase) ??
    "ship/update-branch"
  );
}

const VALID_FILE_FINGERPRINT_RE =
  /^(?:file:[01]:[0-9a-f]{64}|symlink:[0-9a-f]{64}|deleted|sha256:[^\0\r\n]+)$/u;
const DIR_FINGERPRINT_RE = /^(?:dir|directory)(?:$|:)/iu;

/** Validate that a file fingerprint represents an admissible inspected file, symlink, deletion, or directory. */
export function isValidFileFingerprint(fp: unknown): fp is string {
  if (typeof fp !== "string" || fp === "" || fp !== fp.trim() || /[\0\r\n]/u.test(fp)) {
    return false;
  }
  return VALID_FILE_FINGERPRINT_RE.test(fp) || DIR_FINGERPRINT_RE.test(fp);
}

const SAFE_INCOMPLETE_SECRET_SOURCE_RE =
  /^local_secrets_incomplete:(?:budget_exceeded|truncated|non_regular|unreadable|unreadable_dir|parse_error|unknown)$/u;

function isIncompleteSecretScanRefusal(input: PreflightInput): boolean {
  const source = input.localSecretMatchSource;
  return (
    typeof source === "string" &&
    source.startsWith("local_secrets_incomplete:") &&
    input.inspection.root === "" &&
    input.inspection.gitDir === "" &&
    input.inspection.commonDir === "" &&
    input.inspection.headSha === null &&
    input.inspection.branch === null &&
    input.inspection.remotes.length === 0 &&
    input.inspection.changedFiles.length === 0 &&
    input.remoteName === "" &&
    input.rawPushRemoteUrl === "" &&
    input.pushUrlCount === 0 &&
    input.repoMeta === null &&
    input.existingPr === null
  );
}

/** Evaluate deterministic safety and repository guardrails to produce a PublishPlan or blockers. */
export function runPreflight(input: PreflightInput): PreflightResult {
  if (isIncompleteSecretScanRefusal(input)) {
    const safeSource = SAFE_INCOMPLETE_SECRET_SOURCE_RE.test(input.localSecretMatchSource!)
      ? input.localSecretMatchSource!
      : "local_secrets_incomplete:unknown";
    return {
      ok: false,
      blockers: [
        {
          code: "secret_content_detected",
          message: `Potential secret detected in changes: local credential match (${safeSource})`,
        },
      ],
      warnings: [],
      resolvedBaseBranch: null,
      plan: null,
    };
  }

  const { inspection, repoMeta, existingPr } = input;
  const blockers: PreflightIssue[] = [];
  const warnings: PreflightIssue[] = [];

  if (!isValidGitRemoteName(input.remoteName)) {
    blockers.push({
      code: "invalid_remote_name",
      message: `Remote name "${input.remoteName}" is not a valid git remote name.`,
    });
  }

  const pushRemotes = inspection.remotes.filter((r) => r.name === input.remoteName && r.kind === "push");
  let verifiedPushUrl: string | null = null;
  let parsedPushRemote: ReturnType<typeof parseGitHubRemoteUrl> = null;

  if (
    !Number.isSafeInteger(input.pushUrlCount) ||
    input.pushUrlCount <= 0 ||
    (input.pushUrlCount === 1 && pushRemotes.length === 0)
  ) {
    blockers.push({
      code: "non_github_remote",
      message: `No supported GitHub.com push URL found for remote "${input.remoteName}".`,
    });
  } else if (input.pushUrlCount > 1 || pushRemotes.length > 1) {
    blockers.push({
      code: "ambiguous_push_remote",
      message: `Remote "${input.remoteName}" has multiple effective push URLs (${Math.max(input.pushUrlCount, pushRemotes.length)}); refusing ambiguous push destination.`,
    });
  } else {
    const inspectionPushUrl = pushRemotes[0]!.url;
    const rawPushUrl = input.rawPushRemoteUrl;
    const rawNoSurroundingSpace = typeof rawPushUrl === "string" && rawPushUrl === rawPushUrl.trim();
    const parsedRawRemote = rawNoSurroundingSpace ? parseGitHubRemoteUrl(rawPushUrl) : null;
    const parsedInspectionRemote = parseGitHubRemoteUrl(inspectionPushUrl);
    const canonRaw = rawNoSurroundingSpace ? canonicalizeGitHubDestination(rawPushUrl) : null;
    const canonInspection = canonicalizeGitHubDestination(inspectionPushUrl);

    if (!parsedRawRemote || !parsedInspectionRemote || !canonRaw || !canonInspection) {
      blockers.push({
        code: "non_github_remote",
        message: `Remote "${input.remoteName}" is not a supported GitHub.com repository.`,
      });
    } else if (hasDisallowedRemoteCredentials(rawPushUrl) || hasDisallowedRemoteCredentials(inspectionPushUrl)) {
      blockers.push({
        code: "non_github_remote",
        message: `Push destination for remote "${input.remoteName}" (${parsedRawRemote.slug}) must not contain embedded credentials.`,
      });
    } else if (!sameCanonicalDestination(canonRaw, canonInspection)) {
      blockers.push({
        code: "remote_url_mismatch",
        message: `Push destination for remote "${input.remoteName}" (${parsedRawRemote.slug}) does not match the inspected remote destination for ${parsedInspectionRemote.slug}.`,
      });
    } else if (!repoMeta) {
      blockers.push({
        code: "repo_metadata_unavailable",
        message: `GitHub repository metadata for "${parsedRawRemote.slug}" is missing.`,
      });
    } else {
      verifiedPushUrl = rawPushUrl;
      parsedPushRemote = parsedRawRemote;
      const parsedMetaSlug = parseRepoSlug(repoMeta.slug);
      const parsedOwnerName = parseRepoSlug(`${repoMeta.owner}/${repoMeta.name}`);
      if (
        !parsedMetaSlug ||
        !parsedOwnerName ||
        parsedMetaSlug.slug.toLowerCase() !== parsedPushRemote.slug.toLowerCase() ||
        parsedOwnerName.slug.toLowerCase() !== parsedPushRemote.slug.toLowerCase()
      ) {
        blockers.push({
          code: "repo_meta_mismatch",
          message: `GitHub repository metadata "${repoMeta.slug}" does not match push remote "${parsedPushRemote.slug}".`,
        });
      } else {
        if (repoMeta.isFork) {
          blockers.push({
            code: "fork_repo",
            message: repoMeta.parentSlug
              ? `Repository ${repoMeta.slug} is a fork of ${repoMeta.parentSlug}; fork publishing is blocked.`
              : `Repository ${repoMeta.slug} is a fork; fork publishing is blocked.`,
          });
        }
        const perm = repoMeta.viewerPermission.trim().toLowerCase();
        if (!PUSH_PERMISSIONS.has(perm)) {
          blockers.push({
            code: "insufficient_repo_permission",
            message: `GitHub user lacks push permission on ${repoMeta.slug} (permission: "${perm || "none"}").`,
          });
        }
      }
    }
  }

  const hasValidHeadSha = inspection.headSha !== null && GIT_OID_RE.test(inspection.headSha);
  if (inspection.isDetached || !inspection.branch || !hasValidHeadSha) {
    blockers.push({
      code: "detached_head",
      message: "Checkout is on a detached HEAD or has no valid commit SHA; check out a branch first.",
    });
  }

  if (inspection.inProgressOp !== null) {
    blockers.push({
      code: "in_progress_op",
      message: `A git ${inspection.inProgressOp} operation is currently in progress; finish or abort it first.`,
    });
  }

  if (inspection.gitDirLinkIssue !== null) {
    blockers.push({
      code: "git_dir_symlink",
      message: `Refusing checkout because git control file is a symlink or invalid: ${inspection.gitDirLinkIssue}`,
    });
  }

  if (!Number.isSafeInteger(input.aheadCount) || input.aheadCount < 0) {
    blockers.push({
      code: "invalid_ahead_count",
      message: `Ahead commit count must be a non-negative integer (got ${String(input.aheadCount)}).`,
    });
  }

  if (existingPr?.isCrossRepository) {
    blockers.push({
      code: "cross_repo_pr",
      message: `PR #${existingPr.number} is a cross-repository pull request; cross-repository publishing is blocked.`,
    });
  }

  const defaultBranch = repoMeta ? repoMeta.defaultBranch : "main";
  const explicitBase = input.baseBranch ?? "";
  const requested = input.requestedBranch ?? "";
  const prMatchesCurrentBranch =
    existingPr !== null &&
    existingPr.state.toUpperCase() === "OPEN" &&
    !existingPr.isCrossRepository &&
    inspection.branch !== null &&
    existingPr.headRefName === inspection.branch;

  const effectiveBase =
    explicitBase !== ""
      ? explicitBase
      : prMatchesCurrentBranch && (requested === "" || requested === inspection.branch) && existingPr.baseRefName
        ? existingPr.baseRefName
        : defaultBranch;

  const resolvedBaseBranch = isValidGitBranchName(effectiveBase) ? effectiveBase : null;
  if (resolvedBaseBranch === null) {
    blockers.push({
      code: "invalid_base_branch",
      message: `Base branch "${effectiveBase}" is not a valid git branch name.`,
    });
  }

  const inspectedChangedSet = new Set(inspection.changedFiles);
  const filesToStage = [
    ...new Set(input.includeFiles !== undefined ? [...input.includeFiles] : [...inspection.changedFiles]),
  ];
  if (input.includeFiles !== undefined) {
    const uninspectedFiles = filesToStage.filter((f) => !inspectedChangedSet.has(f));
    if (uninspectedFiles.length > 0) {
      blockers.push({
        code: "uninspected_file_path",
        message: `Requested file(s) did not match inspected changed files: ${uninspectedFiles.join(", ")}`,
        paths: uninspectedFiles,
      });
    }
  }

  const onDefaultOrBase =
    inspection.branch !== null && (inspection.branch === defaultBranch || inspection.branch === effectiveBase);

  let targetBranch = inspection.branch ?? "";
  let createBranch = false;

  if (onDefaultOrBase) {
    createBranch = true;
    if (requested !== "") {
      if (!isValidGitBranchName(requested)) {
        blockers.push({
          code: "invalid_branch_name",
          message: `Requested branch "${requested}" is not a valid git branch name.`,
        });
      } else if (requested === defaultBranch || requested === effectiveBase) {
        blockers.push({
          code: "cannot_publish_default_branch",
          message: `Refusing to push directly to default/base branch "${requested}".`,
        });
      } else {
        targetBranch = requested;
      }
    } else {
      targetBranch = disambiguateBranchName(suggestShipBranchName(filesToStage), defaultBranch, effectiveBase);
      warnings.push({
        code: "create_branch_from_default",
        message: `Currently on "${inspection.branch}"; creating branch "${targetBranch}" targeting "${effectiveBase}".`,
      });
    }
  } else if (requested !== "" && requested !== inspection.branch) {
    createBranch = true;
    if (!isValidGitBranchName(requested)) {
      blockers.push({
        code: "invalid_branch_name",
        message: `Requested branch "${requested}" is not a valid git branch name.`,
      });
    } else if (requested === defaultBranch || requested === effectiveBase) {
      blockers.push({
        code: "cannot_publish_default_branch",
        message: `Refusing to push directly to default/base branch "${requested}".`,
      });
    } else {
      targetBranch = requested;
    }
  } else if (targetBranch !== "" && !isValidGitBranchName(targetBranch)) {
    blockers.push({
      code: "invalid_branch_name",
      message: `Current branch "${targetBranch}" is not a valid git branch name.`,
    });
  }

  const effectiveExistingPr =
    !createBranch && prMatchesCurrentBranch && existingPr.headRefName === targetBranch ? existingPr : null;

  if (
    effectiveExistingPr &&
    explicitBase !== "" &&
    effectiveExistingPr.baseRefName !== "" &&
    explicitBase !== effectiveExistingPr.baseRefName
  ) {
    blockers.push({
      code: "base_branch_mismatch",
      message: `Requested base branch "${explicitBase}" does not match existing PR #${effectiveExistingPr.number} base "${effectiveExistingPr.baseRefName}".`,
    });
  }

  let safeExistingPrHeadRefOid: string | null = null;
  if (effectiveExistingPr && repoMeta) {
    const rawHeadRefOid = effectiveExistingPr.headRefOid;
    const headRefOidEmpty = rawHeadRefOid === "";
    const headRefOidValid =
      typeof rawHeadRefOid === "string" &&
      GIT_OID_RE.test(rawHeadRefOid) &&
      (!hasValidHeadSha || rawHeadRefOid.length === inspection.headSha!.length);
    if (
      !Number.isSafeInteger(effectiveExistingPr.number) ||
      effectiveExistingPr.number <= 0 ||
      typeof effectiveExistingPr.isDraft !== "boolean" ||
      (!headRefOidEmpty && !headRefOidValid) ||
      !validateAndCanonicalizePrUrl(effectiveExistingPr.url, repoMeta.slug, effectiveExistingPr.number).ok
    ) {
      blockers.push({
        code: "invalid_existing_pr",
        message: "Existing pull request metadata contains an invalid number, head SHA, or URL.",
      });
    } else if (headRefOidValid) {
      safeExistingPrHeadRefOid = rawHeadRefOid;
    }
  }

  const invalidPaths = filesToStage.filter((f) => !isSafeRelativeFilePath(f));
  if (invalidPaths.length > 0) {
    blockers.push({
      code: "invalid_file_path",
      message: `Refusing unsafe or non-relative file path(s): ${invalidPaths.join(", ")}`,
      paths: invalidPaths,
    });
  }

  const rawFileSet = new Set(filesToStage);
  const normFiles = filesToStage.map((f) => normalizePathForCheck(f));
  const normFileSet = new Set(normFiles);

  const hardlinkHits = input.includeFiles !== undefined
    ? inspection.hardLinks.filter((p) => rawFileSet.has(p) || normFileSet.has(normalizePathForCheck(p)))
    : inspection.hardLinks;
  if (hardlinkHits.length > 0) {
    blockers.push({
      code: "hardlink_changed_file",
      message: `Changed file(s) have multiple hard links (nlink > 1): ${hardlinkHits.join(", ")}`,
      paths: hardlinkHits,
    });
  }

  const submoduleHits = input.includeFiles !== undefined
    ? inspection.submodules.filter((sub) => {
        const subRawNoSlash = sub.replace(/\/+$/u, "");
        const subNorm = normalizePathForCheck(sub).replace(/\/+$/u, "");
        if (rawFileSet.has(sub) || rawFileSet.has(subRawNoSlash)) return true;
        if (!subNorm) return false;
        return normFiles.some((nf) => nf === subNorm || nf.startsWith(`${subNorm}/`));
      })
    : inspection.submodules;
  if (submoduleHits.length > 0) {
    blockers.push({
      code: "submodule_changed",
      message: `Dirty or modified submodule(s) present: ${submoduleHits.join(", ")}`,
      paths: submoduleHits,
    });
  }

  const secretFiles = filesToStage.filter((f) => isSecretFilename(f));
  if (secretFiles.length > 0) {
    blockers.push({
      code: "secret_filename",
      message: `Refusing to stage secret/credential filename(s): ${secretFiles.join(", ")}`,
      paths: secretFiles,
    });
  }

  const neverEditFiles = filesToStage.filter((f) => isNeverEditPath(f));
  if (neverEditFiles.length > 0) {
    blockers.push({
      code: "never_edit_path",
      message: `Refusing to auto-stage protected config/CI path(s): ${neverEditFiles.join(", ")}`,
      paths: neverEditFiles,
    });
  }

  const expectedFileFingerprints: Record<string, string> = {};
  const missingFingerprints: string[] = [];
  for (const file of filesToStage) {
    const fp = Object.hasOwn(input.fileFingerprints, file) ? input.fileFingerprints[file] : undefined;
    if (!isValidFileFingerprint(fp)) {
      missingFingerprints.push(file);
      continue;
    }
    Object.defineProperty(expectedFileFingerprints, file, {
      value: fp,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  if (missingFingerprints.length > 0) {
    blockers.push({
      code: "missing_file_fingerprint",
      message: `Missing or invalid content fingerprint for staged file(s): ${missingFingerprints.join(", ")}`,
      paths: missingFingerprints,
    });
  }

  const candidateTreeOidShapeValid =
    input.candidateTreeOid === null ||
    (typeof input.candidateTreeOid === "string" &&
      GIT_OID_RE.test(input.candidateTreeOid) &&
      (!hasValidHeadSha || input.candidateTreeOid.length === inspection.headSha!.length));

  const indexTreeOidShapeValid =
    typeof input.indexTreeOid === "string" &&
    GIT_OID_RE.test(input.indexTreeOid) &&
    (!hasValidHeadSha || input.indexTreeOid.length === inspection.headSha!.length);

  const indexStateValid =
    isValidRawPathArray(input.directoryPaths) &&
    isValidRawPathArray(input.trackedIndexPaths) &&
    isValidRawPathArray(input.stagedFiles) &&
    isValidRawPathArray(input.candidateCommitPaths) &&
    candidateTreeOidShapeValid &&
    indexTreeOidShapeValid &&
    typeof input.hasInvalidUtf8Paths === "boolean";

  if (!indexStateValid) {
    blockers.push({
      code: "index_state_unavailable",
      message:
        "Valid Git index state (directoryPaths, trackedIndexPaths, stagedFiles, candidateCommitPaths, candidateTreeOid, indexTreeOid, and UTF-8 validity) is required for publish preflight.",
    });
  } else if (input.hasInvalidUtf8Paths) {
    blockers.push({
      code: "invalid_utf8_path",
      message:
        "Repository contains non-UTF-8 path(s) in Git status or index; refusing to compare or stage lossy paths.",
    });
  }

  const dirRawSet = new Set(
    indexStateValid ? input.directoryPaths.map((d) => d.replace(/\/+$/u, "")) : [],
  );
  const directoryPathsHit: string[] = [];

  for (const file of filesToStage) {
    const fileRawNoSlash = file.replace(/\/+$/u, "");
    const isExplicitDir = dirRawSet.has(file) || dirRawSet.has(fileRawNoSlash);
    const fp = Object.hasOwn(input.fileFingerprints, file) ? input.fileFingerprints[file] : undefined;
    const hasDirFingerprint = typeof fp === "string" && DIR_FINGERPRINT_RE.test(fp);
    if (isExplicitDir || hasDirFingerprint) {
      directoryPathsHit.push(file);
    }
  }
  if (directoryPathsHit.length > 0) {
    blockers.push({
      code: "directory_path_selected",
      message: `Refusing to stage path(s) that resolve to a directory: ${directoryPathsHit.join(", ")}`,
      paths: directoryPathsHit,
    });
  }

  let expectedCommitPaths: string[] = [];
  let expectedTreeOid: string | null = null;

  // Bidirectional index conflict & pre-staged contamination guards:
  // Staging a file must never implicitly remove unselected tracked descendants (D/F)
  // or unselected tracked ancestors (F/D), nor commit unrelated pre-staged entries.
  if (indexStateValid) {
    const dirHitSet = new Set(directoryPathsHit);
    const nonDirSelectedFiles = new Set(filesToStage.filter((file) => !dirHitSet.has(file)));
    if (nonDirSelectedFiles.size > 0) {
      const unselectedReplacedDescendants: string[] = [];
      const allKnownPaths = new Set([
        ...inspection.changedFiles,
        ...inspection.submodules,
        ...input.trackedIndexPaths,
        ...input.stagedFiles,
      ]);
      for (const other of allKnownPaths) {
        if (rawFileSet.has(other)) continue;
        let slash = other.indexOf("/");
        while (slash !== -1) {
          const prefix = other.slice(0, slash);
          if (prefix.length > 0 && nonDirSelectedFiles.has(prefix)) {
            unselectedReplacedDescendants.push(other);
            break;
          }
          slash = other.indexOf("/", slash + 1);
        }
      }
      if (unselectedReplacedDescendants.length > 0) {
        blockers.push({
          code: "unselected_replaced_descendants",
          message: `Selected file(s) replace a directory without selecting all descendants: ${unselectedReplacedDescendants.join(", ")}`,
          paths: unselectedReplacedDescendants,
        });
      }
    }

    if (filesToStage.length > 0) {
      const ancestorIndexPaths = new Set([
        ...input.trackedIndexPaths,
        ...input.stagedFiles,
        ...inspection.submodules.map((s) => s.replace(/\/+$/u, "")),
      ]);
      const unselectedReplacedAncestors = new Set<string>();
      for (const selected of filesToStage) {
        let slash = selected.indexOf("/");
        while (slash !== -1) {
          const prefix = selected.slice(0, slash);
          if (prefix.length > 0 && ancestorIndexPaths.has(prefix) && !rawFileSet.has(prefix)) {
            unselectedReplacedAncestors.add(prefix);
          }
          slash = selected.indexOf("/", slash + 1);
        }
      }
      if (unselectedReplacedAncestors.size > 0) {
        const paths = [...unselectedReplacedAncestors];
        blockers.push({
          code: "unselected_replaced_ancestors",
          message: `Selected path(s) would implicitly delete unselected tracked ancestor(s): ${paths.join(", ")}`,
          paths,
        });
      }

      const unselectedStagedFiles = [...new Set(input.stagedFiles.filter((p) => !rawFileSet.has(p)))];
      if (unselectedStagedFiles.length > 0) {
        blockers.push({
          code: "unselected_staged_files",
          message: `Git index contains pre-staged path(s) outside the approved selection: ${unselectedStagedFiles.join(", ")}`,
          paths: unselectedStagedFiles,
        });
      }
    }

    expectedCommitPaths = [...new Set(input.candidateCommitPaths)];
    const unexpectedCommitDeltaPaths = expectedCommitPaths.filter((p) => !rawFileSet.has(p));
    if (unexpectedCommitDeltaPaths.length > 0) {
      blockers.push({
        code: "unexpected_commit_delta_paths",
        message: `Candidate commit delta contains path(s) outside the approved selection: ${unexpectedCommitDeltaPaths.join(", ")}`,
        paths: unexpectedCommitDeltaPaths,
      });
    }

    if (expectedCommitPaths.length > 0 && input.candidateTreeOid === null) {
      blockers.push({
        code: "missing_candidate_tree_oid",
        message: "Candidate Git tree OID (git write-tree) is required when committing staged paths.",
      });
    }
    expectedTreeOid = expectedCommitPaths.length > 0 ? input.candidateTreeOid : null;

    if (expectedCommitPaths.length === 0 && input.aheadCount === 0 && !effectiveExistingPr) {
      blockers.push({
        code: "nothing_to_ship",
        message: "Working tree is clean and branch has no unpushed commits ahead of the base branch.",
      });
    }
  }

  const secretDetails: string[] = [];
  if (input.diffSecretFinding) {
    secretDetails.push(`${input.diffSecretFinding.kind} (line ${input.diffSecretFinding.line})`);
  }
  if (input.localSecretMatchSource && input.localSecretMatchSource.trim() !== "") {
    secretDetails.push(`local credential match (${input.localSecretMatchSource})`);
  }
  if (secretDetails.length > 0) {
    blockers.push({
      code: "secret_content_detected",
      message: `Potential secret detected in changes: ${secretDetails.join("; ")}`,
    });
  }

  if (
    repoMeta &&
    !repoMeta.isPrivate &&
    expectedCommitPaths.length > 0 &&
    input.nonInteractive &&
    !input.allowPublicCommit
  ) {
    blockers.push({
      code: "public_repo_auto_commit_refused",
      message: `Refusing non-interactive auto-commit of ${expectedCommitPaths.length} file(s) on public repository ${repoMeta.slug}. Pass --allow-public-commit or confirm interactively.`,
      paths: expectedCommitPaths,
    });
  }

  if (
    blockers.length > 0 ||
    verifiedPushUrl === null ||
    !parsedPushRemote ||
    !repoMeta ||
    !inspection.headSha ||
    !inspection.branch ||
    !targetBranch ||
    !indexTreeOidShapeValid ||
    (expectedCommitPaths.length > 0 && expectedTreeOid === null)
  ) {
    return { ok: false, blockers, warnings, resolvedBaseBranch, plan: null };
  }

  const safeExistingPr: PublishPlanExistingPr | null =
    effectiveExistingPr !== null
      ? {
          number: effectiveExistingPr.number,
          url: buildCanonicalPrUrl(repoMeta.slug, effectiveExistingPr.number),
          isDraft: effectiveExistingPr.isDraft,
          headRefOid: safeExistingPrHeadRefOid,
        }
      : null;

  return {
    ok: true,
    blockers: [],
    warnings,
    resolvedBaseBranch,
    plan: {
      repoSlug: repoMeta.slug,
      remote: input.remoteName,
      expectedCurrentBranch: inspection.branch,
      targetBranch,
      createBranch,
      baseBranch: effectiveBase,
      filesToStage,
      expectedCommitPaths,
      expectedTreeOid,
      expectedIndexTreeOid: input.indexTreeOid,
      expectedFileFingerprints,
      isPrivate: repoMeta.isPrivate,
      existingPr: safeExistingPr,
      expectedHeadSha: inspection.headSha,
      aheadCount: input.aheadCount,
    },
  };
}
