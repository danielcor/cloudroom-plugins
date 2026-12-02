import type { CheckoutInspection } from "../contract.js";
import { parseGitHubRemoteUrl, parseRepoSlug, type PullRequestSummary, type RepoMeta } from "../github/client.js";
import { isNeverEditPath, isSecretFilename, normalizePathForCheck, stripInvisible } from "../safety/never-edit.js";

export interface PreflightIssue {
  code: string;
  message: string;
  paths?: string[];
}

export interface PublishPlanExistingPr {
  number: number;
  url: string;
  isDraft: boolean;
}

export interface PublishPlan {
  repoSlug: string;
  remote: string;
  remoteUrl: string;
  expectedCurrentBranch: string;
  targetBranch: string;
  createBranch: boolean;
  baseBranch: string;
  filesToStage: string[];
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
  remoteUrl: string;
  pushUrlCount: number;
  repoMeta: RepoMeta | null;
  existingPr: PullRequestSummary | null;
  aheadCount: number;
  diffSecretFinding: { kind: string; line: number } | null;
  localSecretMatchSource: string | null;
  fileFingerprints: Readonly<Record<string, string>>;
  directoryPaths: readonly string[];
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

/** Evaluate deterministic safety and repository guardrails to produce a PublishPlan or blockers. */
export function runPreflight(input: PreflightInput): PreflightResult {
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
    verifiedPushUrl = pushRemotes[0]!.url;
    parsedPushRemote = parseGitHubRemoteUrl(verifiedPushUrl);
    const parsedInputRemote = parseGitHubRemoteUrl(input.remoteUrl);
    if (!parsedPushRemote || !parsedInputRemote) {
      blockers.push({
        code: "non_github_remote",
        message: `Remote "${input.remoteName}" is not a supported GitHub.com repository.`,
      });
    } else if (
      verifiedPushUrl.trim() !== input.remoteUrl.trim() ||
      parsedPushRemote.slug.toLowerCase() !== parsedInputRemote.slug.toLowerCase()
    ) {
      blockers.push({
        code: "remote_url_mismatch",
        message: `Push destination for remote "${input.remoteName}" (${parsedPushRemote.slug}) does not match the inspected remote URL for ${parsedInputRemote.slug}.`,
      });
    } else if (hasDisallowedRemoteCredentials(verifiedPushUrl)) {
      blockers.push({
        code: "non_github_remote",
        message: `Push destination for remote "${input.remoteName}" (${parsedPushRemote.slug}) must not contain embedded credentials.`,
      });
    } else if (!repoMeta) {
      blockers.push({
        code: "repo_metadata_unavailable",
        message: `GitHub repository metadata for "${parsedPushRemote.slug}" is missing.`,
      });
    } else {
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

  if (filesToStage.length === 0 && input.aheadCount === 0 && !effectiveExistingPr) {
    blockers.push({
      code: "nothing_to_ship",
      message: "Working tree is clean and branch has no unpushed commits ahead of the base branch.",
    });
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
    if (typeof fp !== "string" || fp.trim() === "" || /[\0\r\n]/u.test(fp)) {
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

  const dirRawSet = new Set(input.directoryPaths.map((d) => d.replace(/\/+$/u, "")));
  const directoryPathsHit: string[] = [];

  for (const file of filesToStage) {
    const fileRawNoSlash = file.replace(/\/+$/u, "");
    const isExplicitDir = dirRawSet.has(file) || dirRawSet.has(fileRawNoSlash);
    const fp = Object.hasOwn(input.fileFingerprints, file) ? input.fileFingerprints[file] : undefined;
    const hasDirFingerprint = typeof fp === "string" && /^(?:dir|directory)(?:$|:)/iu.test(fp);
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

  // S11: When a regular file replaces a tracked directory, `git add` silently
  // removes tracked descendants from the index. Require every changed descendant
  // or submodule under a selected non-directory path to be explicitly selected,
  // fingerprinted, and safety-checked.
  const dirHitSet = new Set(directoryPathsHit);
  const nonDirSelectedFiles = new Set(filesToStage.filter((file) => !dirHitSet.has(file)));
  if (nonDirSelectedFiles.size > 0) {
    const unselectedReplacedDescendants: string[] = [];
    const allKnownPaths = new Set([
      ...input.inspection.changedFiles,
      ...input.inspection.submodules,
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

  if (repoMeta && !repoMeta.isPrivate && filesToStage.length > 0 && input.nonInteractive && !input.allowPublicCommit) {
    blockers.push({
      code: "public_repo_auto_commit_refused",
      message: `Refusing non-interactive auto-commit of ${filesToStage.length} file(s) on public repository ${repoMeta.slug}. Pass --allow-public-commit or confirm interactively.`,
      paths: filesToStage,
    });
  }

  if (
    blockers.length > 0 ||
    verifiedPushUrl === null ||
    !parsedPushRemote ||
    !repoMeta ||
    !inspection.headSha ||
    !inspection.branch ||
    !targetBranch
  ) {
    return { ok: false, blockers, warnings, resolvedBaseBranch, plan: null };
  }

  const safeExistingPr: PublishPlanExistingPr | null =
    effectiveExistingPr !== null
      ? {
          number: effectiveExistingPr.number,
          url: effectiveExistingPr.url,
          isDraft: effectiveExistingPr.isDraft,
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
      remoteUrl: verifiedPushUrl,
      expectedCurrentBranch: inspection.branch,
      targetBranch,
      createBranch,
      baseBranch: effectiveBase,
      filesToStage,
      expectedFileFingerprints,
      isPrivate: repoMeta.isPrivate,
      existingPr: safeExistingPr,
      expectedHeadSha: inspection.headSha,
      aheadCount: input.aheadCount,
    },
  };
}
