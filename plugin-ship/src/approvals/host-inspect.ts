/**
 * Host-side Git + GitHub inspection for Ship Approvals (`room-cli ship approvals check`).
 *
 * Reads `.claude/approvals.yml` and `.claude/classifiers/<name>/def.yml` strictly from
 * the canonical default-branch commit SHA resolved from GitHub, rejecting mismatched
 * remotes, symlinks, non-blob entries, and incomplete paginated GitHub responses.
 */

import { defaultAuthorGitExec, defaultGhExec, ghFetchRepoMeta, parseGitHubRemoteUrl } from "../github/client.js";
import { parseRepoSlug } from "../github/repo-slug.js";
import type { ExecResult } from "../safety/git-exec.js";
import { parseApprovalsPolicy } from "./parser.js";

export interface ApprovalsHostDeps {
  gitExec?: (cwd: string, args: readonly string[]) => Promise<ExecResult>;
  ghExec?: (cwd: string, args: readonly string[], stdin?: string) => Promise<ExecResult>;
}

const VALID_BLOB_MODES = new Set(["100644", "100755"]);
const GIT_OID_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;

async function readBlobFromTree(
  cwd: string,
  ref: string,
  relPath: string,
  gitExec: (cwd: string, args: readonly string[]) => Promise<ExecResult>,
): Promise<{ found: true; content: string; oid: string } | { found: false }> {
  const lsRes = await gitExec(cwd, ["ls-tree", "-z", ref, "--", relPath]);
  if (lsRes.code !== 0) {
    throw new Error(`git ls-tree failed for ${relPath}: ${lsRes.stderr.trim() || `exit ${lsRes.code}`}`);
  }
  const entry = lsRes.stdout.split("\0").filter(Boolean)[0];
  if (!entry) {
    return { found: false };
  }
  // Format: "<mode> <type> <oid>\t<path>"
  const tabIdx = entry.indexOf("\t");
  if (tabIdx === -1) {
    throw new Error(`Unexpected git ls-tree output for ${relPath}.`);
  }
  const metaParts = entry.slice(0, tabIdx).split(" ");
  const mode = metaParts[0] ?? "";
  const objType = metaParts[1] ?? "";
  const oid = metaParts[2] ?? "";
  if (mode === "120000") {
    throw new Error(`Refused symlink at default-branch path "${relPath}".`);
  }
  if (!VALID_BLOB_MODES.has(mode) || objType !== "blob" || !GIT_OID_RE.test(oid)) {
    throw new Error(`Refused non-regular-file entry (${mode} ${objType}) at "${relPath}".`);
  }
  const catRes = await gitExec(cwd, ["cat-file", "blob", oid]);
  if (catRes.code !== 0) {
    throw new Error(`git cat-file failed for ${relPath}: ${catRes.stderr.trim() || `exit ${catRes.code}`}`);
  }
  return {
    found: true,
    content: catRes.stdout,
    oid: oid.toLowerCase(),
  };
}

export async function fetchPrCheckRunsAt(
  input: { root: string; repo: string; headSha: string },
  deps: ApprovalsHostDeps = {},
): Promise<Array<{ name?: string; status: string; conclusion: string | null }>> {
  const ghExec = deps.ghExec ?? defaultGhExec;
  const res = await ghExec(input.root, [
    "api",
    "--hostname=github.com",
    "--paginate",
    "--slurp",
    `repos/${input.repo}/commits/${input.headSha}/check-runs?per_page=100`,
  ]);
  if (res.code !== 0) {
    throw new Error(`Failed to fetch check runs for ${input.repo}@${input.headSha}: ${res.stderr.trim()}`);
  }
  const pages = JSON.parse(res.stdout || "[]") as unknown;
  if (!Array.isArray(pages) || pages.length === 0) {
    throw new Error("Unexpected GitHub check-runs response: expected at least one paginated page.");
  }

  let expectedTotal: number | null = null;
  const seenIds = new Set<number>();
  const runs: Array<{ name?: string; status: string; conclusion: string | null }> = [];
  for (const page of pages) {
    if (typeof page !== "object" || page === null || Array.isArray(page)) {
      throw new Error("Unexpected GitHub check-runs page: expected object.");
    }
    const pageRec = page as Record<string, unknown>;
    if (typeof pageRec.total_count !== "number" || !Number.isInteger(pageRec.total_count) || pageRec.total_count < 0) {
      throw new Error("Unexpected GitHub check-runs page: missing valid total_count.");
    }
    if (!Array.isArray(pageRec.check_runs)) {
      throw new Error("Unexpected GitHub check-runs page: missing check_runs array.");
    }
    if (expectedTotal !== null && pageRec.total_count !== expectedTotal) {
      throw new Error(
        `Inconsistent GitHub check-runs total_count across pages (${expectedTotal} vs ${pageRec.total_count}); aborting fail-closed.`,
      );
    }
    expectedTotal = pageRec.total_count;
    for (const item of pageRec.check_runs) {
      if (typeof item !== "object" || item === null || Array.isArray(item)) {
        throw new Error("Malformed check-run entry in GitHub check-runs response.");
      }
      const rec = item as Record<string, unknown>;
      if (typeof rec.id !== "number" || !Number.isInteger(rec.id) || rec.id <= 0) {
        throw new Error("GitHub check-run entry is missing a valid positive integer id.");
      }
      if (seenIds.has(rec.id)) {
        throw new Error(
          `Duplicate GitHub check-run id ${rec.id} across paginated response; aborting fail-closed.`,
        );
      }
      seenIds.add(rec.id);
      runs.push({
        ...(typeof rec.name === "string" ? { name: rec.name } : {}),
        status: typeof rec.status === "string" ? rec.status : "unknown",
        conclusion: typeof rec.conclusion === "string" ? rec.conclusion : null,
      });
    }
  }

  if (expectedTotal !== null && runs.length !== expectedTotal) {
    throw new Error(
      `Incomplete GitHub check-runs response for ${input.repo}@${input.headSha}: received ${runs.length} distinct runs of ${expectedTotal}.`,
    );
  }

  return runs;
}

async function fetchPrMetadata(
  root: string,
  repoSlug: string,
  prNumber: number,
  ghExec: (cwd: string, args: readonly string[], stdin?: string) => Promise<ExecResult>,
): Promise<Record<string, unknown>> {
  const prRes = await ghExec(root, [
    "api",
    "--hostname=github.com",
    `repos/${repoSlug}/pulls/${prNumber}`,
  ]);
  if (prRes.code !== 0) {
    throw new Error(`Failed to fetch PR #${prNumber} in ${repoSlug}: ${prRes.stderr.trim()}`);
  }
  const parsed = JSON.parse(prRes.stdout) as unknown;
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`Unexpected GitHub PR #${prNumber} response: expected object.`);
  }
  return parsed as Record<string, unknown>;
}

async function resolveDefaultBranchSha(
  root: string,
  repoSlug: string,
  defaultBranch: string,
  ghExec: (cwd: string, args: readonly string[], stdin?: string) => Promise<ExecResult>,
): Promise<string> {
  const branchRefRes = await ghExec(root, [
    "api",
    "--hostname=github.com",
    `repos/${repoSlug}/git/ref/heads/${encodeURIComponent(defaultBranch)}`,
  ]);
  if (branchRefRes.code !== 0) {
    throw new Error(
      `Failed to resolve default branch "${defaultBranch}" commit on GitHub: ${branchRefRes.stderr.trim()}`,
    );
  }
  const branchRefJson = JSON.parse(branchRefRes.stdout) as { object?: { sha?: unknown } };
  const sha = typeof branchRefJson?.object?.sha === "string" ? branchRefJson.object.sha.toLowerCase() : "";
  if (!GIT_OID_RE.test(sha)) {
    throw new Error(`GitHub returned invalid commit SHA for default branch "${defaultBranch}".`);
  }
  return sha;
}

export async function inspectApprovalsContextAt(
  input: {
    root: string;
    prNumber: number;
    repo?: string;
    remote?: string;
  },
  deps: ApprovalsHostDeps = {},
) {
  const gitExec = deps.gitExec ?? defaultAuthorGitExec;
  const ghExec = deps.ghExec ?? defaultGhExec;
  const remote = input.remote?.trim() || "origin";

  // Always resolve the remote URL and bind it to the target GitHub repo slug.
  const urlRes = await gitExec(input.root, ["remote", "get-url", "--", remote]);
  if (urlRes.code !== 0) {
    throw new Error(`Failed to resolve remote "${remote}": ${urlRes.stderr.trim() || `exit ${urlRes.code}`}`);
  }
  const remoteParsed = parseGitHubRemoteUrl(urlRes.stdout.trim());
  if (!remoteParsed) {
    throw new Error(`Remote "${remote}" is not a recognized GitHub URL.`);
  }

  let repoSlug = remoteParsed.slug;
  if (input.repo !== undefined) {
    const requestedParsed = parseRepoSlug(input.repo.trim());
    if (!requestedParsed) {
      throw new Error(`Invalid GitHub repository slug "${input.repo}".`);
    }
    if (requestedParsed.slug.toLowerCase() !== remoteParsed.slug.toLowerCase()) {
      throw new Error(
        `Remote "${remote}" points to "${remoteParsed.slug}", which does not match requested repo "${requestedParsed.slug}".`,
      );
    }
    repoSlug = requestedParsed.slug;
  }

  const parsedSlug = parseRepoSlug(repoSlug)!;
  const repoMeta = await ghFetchRepoMeta(input.root, parsedSlug.owner, parsedSlug.name, ghExec);
  const defaultBranch = repoMeta.defaultBranch;

  // Resolve the canonical default-branch commit SHA directly from GitHub so policy
  // reads are bound to that exact commit rather than a racy FETCH_HEAD.
  const baseSha = await resolveDefaultBranchSha(input.root, repoSlug, defaultBranch, ghExec);

  const fetchRes = await gitExec(input.root, [
    "fetch",
    "--no-tags",
    "--",
    remote,
    baseSha,
  ]);
  if (fetchRes.code !== 0) {
    // Fallback to fetching the default branch ref when the remote disallows direct SHA fetch.
    const branchFetchRes = await gitExec(input.root, [
      "fetch",
      "--no-tags",
      "--",
      remote,
      `refs/heads/${defaultBranch}`,
    ]);
    if (branchFetchRes.code !== 0) {
      throw new Error(
        `Failed to fetch default branch "${defaultBranch}" (${baseSha}) from "${remote}": ${branchFetchRes.stderr.trim() || `exit ${branchFetchRes.code}`}`,
      );
    }
  }

  const verifyCommitRes = await gitExec(input.root, ["cat-file", "-t", baseSha]);
  if (verifyCommitRes.code !== 0 || verifyCommitRes.stdout.trim() !== "commit") {
    throw new Error(`Canonical default-branch commit ${baseSha} is not present after fetch.`);
  }

  const policyBlob = await readBlobFromTree(input.root, baseSha, ".claude/approvals.yml", gitExec);
  if (!policyBlob.found) {
    throw new Error(`Default branch "${defaultBranch}" (${baseSha}) does not contain .claude/approvals.yml.`);
  }
  const policyRaw = policyBlob.content;

  // Discover referenced classifiers from the parsed policy and load them from baseSha.
  const parsedPolicy = parseApprovalsPolicy(policyRaw);
  const classifierNames = new Set<string>();
  for (const rule of parsedPolicy.rules) {
    if (rule.classifier) {
      classifierNames.add(rule.classifier.name);
    }
  }

  const classifiers: Array<{ name: string; path: string; sha: string; raw: string }> = [];
  for (const name of classifierNames) {
    const relPath = `.claude/classifiers/${name}/def.yml`;
    const blob = await readBlobFromTree(input.root, baseSha, relPath, gitExec);
    if (blob.found) {
      classifiers.push({ name, path: relPath, sha: blob.oid, raw: blob.content });
    }
  }

  // Fetch PR metadata from GitHub.
  const prJson = await fetchPrMetadata(input.root, repoSlug, input.prNumber, ghExec);
  const headObj = (prJson.head ?? {}) as Record<string, unknown>;
  const baseObj = (prJson.base ?? {}) as Record<string, unknown>;
  const userObj = (prJson.user ?? {}) as Record<string, unknown>;
  const headSha = typeof headObj.sha === "string" ? headObj.sha.toLowerCase() : "";
  if (!GIT_OID_RE.test(headSha)) {
    throw new Error(`PR #${input.prNumber} has invalid head SHA.`);
  }
  const prBaseSha = typeof baseObj.sha === "string" ? baseObj.sha.toLowerCase() : "";
  if (!GIT_OID_RE.test(prBaseSha)) {
    throw new Error(`PR #${input.prNumber} has invalid base SHA.`);
  }
  const title = typeof prJson.title === "string" ? prJson.title : "";
  const headBranch = typeof headObj.ref === "string" ? headObj.ref : "";
  const baseBranch = typeof baseObj.ref === "string" ? baseObj.ref : "";
  const authorLogin = typeof userObj.login === "string" ? userObj.login : "";
  const authorAssociation =
    typeof prJson.author_association === "string" ? prJson.author_association : "NONE";
  const isDraft = Boolean(prJson.draft);
  if (
    typeof prJson.changed_files !== "number" ||
    !Number.isInteger(prJson.changed_files) ||
    prJson.changed_files < 0
  ) {
    throw new Error(`PR #${input.prNumber} metadata is missing a valid changed_files count.`);
  }
  const expectedChangedFiles = prJson.changed_files;
  const labelsRaw = Array.isArray(prJson.labels) ? prJson.labels : [];
  const labels = labelsRaw
    .map((l) => (typeof l === "object" && l !== null && typeof (l as Record<string, unknown>).name === "string"
      ? (l as Record<string, unknown>).name as string
      : null))
    .filter((x): x is string => x !== null);

  // Fetch all paginated PR changed files using --slurp so multi-page responses parse cleanly.
  const filesRes = await ghExec(input.root, [
    "api",
    "--hostname=github.com",
    "--paginate",
    "--slurp",
    `repos/${repoSlug}/pulls/${input.prNumber}/files?per_page=100`,
  ]);
  if (filesRes.code !== 0) {
    throw new Error(`Failed to fetch files for PR #${input.prNumber}: ${filesRes.stderr.trim()}`);
  }
  const filePages = JSON.parse(filesRes.stdout || "[]") as unknown;
  if (!Array.isArray(filePages)) {
    throw new Error("Unexpected GitHub PR files response: expected paginated array.");
  }
  const changedFiles: Array<{ path: string; previousPath?: string; additions: number; deletions: number }> = [];
  const seenFilenames = new Set<string>();
  for (const page of filePages) {
    if (!Array.isArray(page)) {
      throw new Error("Unexpected GitHub PR files page: expected array.");
    }
    for (const f of page) {
      if (typeof f !== "object" || f === null || Array.isArray(f)) {
        throw new Error(`Malformed file entry in PR #${input.prNumber} files response.`);
      }
      const rec = f as Record<string, unknown>;
      if (typeof rec.filename !== "string" || rec.filename.length === 0) {
        throw new Error(`PR #${input.prNumber} file entry is missing a valid filename.`);
      }
      if (seenFilenames.has(rec.filename)) {
        throw new Error(`Duplicate file entry "${rec.filename}" in PR #${input.prNumber} files response.`);
      }
      seenFilenames.add(rec.filename);
      if (typeof rec.additions !== "number" || !Number.isInteger(rec.additions) || rec.additions < 0) {
        throw new Error(`PR #${input.prNumber} file "${rec.filename}" has invalid additions count.`);
      }
      if (typeof rec.deletions !== "number" || !Number.isInteger(rec.deletions) || rec.deletions < 0) {
        throw new Error(`PR #${input.prNumber} file "${rec.filename}" has invalid deletions count.`);
      }
      if (rec.previous_filename !== undefined && typeof rec.previous_filename !== "string") {
        throw new Error(`PR #${input.prNumber} file "${rec.filename}" has invalid previous_filename.`);
      }
      if (rec.status === "renamed" && (typeof rec.previous_filename !== "string" || rec.previous_filename.length === 0)) {
        throw new Error(`PR #${input.prNumber} renamed file "${rec.filename}" is missing previous_filename.`);
      }
      const previousPath =
        typeof rec.previous_filename === "string" && rec.previous_filename.length > 0
          ? rec.previous_filename
          : undefined;
      changedFiles.push({
        path: rec.filename,
        ...(previousPath !== undefined ? { previousPath } : {}),
        additions: rec.additions,
        deletions: rec.deletions,
      });
    }
  }

  if (changedFiles.length !== expectedChangedFiles) {
    throw new Error(
      `Incomplete PR #${input.prNumber} file list: received ${changedFiles.length} of ${expectedChangedFiles} changed files.`,
    );
  }

  const checkRuns = await fetchPrCheckRunsAt({ root: input.root, repo: repoSlug, headSha }, deps);

  // Re-verify default-branch policy tip and PR metadata did not mutate during collection.
  const policyTipAfter = await resolveDefaultBranchSha(input.root, repoSlug, defaultBranch, ghExec);
  if (policyTipAfter !== baseSha) {
    throw new Error(
      `Default branch "${defaultBranch}" moved during evidence collection (${baseSha} -> ${policyTipAfter}); aborting fail-closed.`,
    );
  }
  const prAfter = await fetchPrMetadata(input.root, repoSlug, input.prNumber, ghExec);
  const headAfter = typeof (prAfter.head as Record<string, unknown> | undefined)?.sha === "string"
    ? ((prAfter.head as Record<string, unknown>).sha as string).toLowerCase()
    : "";
  const baseAfterObj = (prAfter.base ?? {}) as Record<string, unknown>;
  const baseShaAfter = typeof baseAfterObj.sha === "string" ? baseAfterObj.sha.toLowerCase() : "";
  const baseAfter = typeof baseAfterObj.ref === "string" ? baseAfterObj.ref : "";
  const draftAfter = Boolean(prAfter.draft);
  const labelsAfterRaw = Array.isArray(prAfter.labels) ? prAfter.labels : [];
  const labelsAfter = labelsAfterRaw
    .map((l) => (typeof l === "object" && l !== null && typeof (l as Record<string, unknown>).name === "string"
      ? (l as Record<string, unknown>).name as string
      : null))
    .filter((x): x is string => x !== null);
  const sortedBefore = [...labels].sort();
  const sortedAfter = [...labelsAfter].sort();
  const labelsUnchanged =
    sortedBefore.length === sortedAfter.length &&
    sortedBefore.every((label, i) => label === sortedAfter[i]);
  if (
    headAfter !== headSha ||
    baseShaAfter !== prBaseSha ||
    baseAfter !== baseBranch ||
    draftAfter !== isDraft ||
    !labelsUnchanged
  ) {
    throw new Error(
      `PR #${input.prNumber} mutated during evidence collection (head SHA, base SHA, base branch, draft state, or labels changed); aborting fail-closed.`,
    );
  }

  return {
    repo: repoSlug,
    defaultBranch,
    baseSha,
    policyRaw,
    classifiers,
    pr: {
      number: input.prNumber,
      title,
      headBranch,
      headSha,
      baseBranch,
      isDraft,
      authorLogin,
      authorAssociation,
      labels,
      changedFiles,
    },
    checkRuns,
  };
}
