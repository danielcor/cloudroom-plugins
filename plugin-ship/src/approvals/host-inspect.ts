/**
 * Host-side Git + GitHub inspection for Ship Approvals (`room-cli ship approvals check`).
 *
 * Reads `.claude/approvals.yml` and `.claude/classifiers/<name>/def.yml` strictly from
 * `FETCH_HEAD` of the repository's default branch, rejecting symlinks and non-blob entries.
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
    `repos/${input.repo}/commits/${input.headSha}/check-runs`,
    "--jq",
    ".check_runs // []",
  ]);
  if (res.code !== 0) {
    throw new Error(`Failed to fetch check runs for ${input.repo}@${input.headSha}: ${res.stderr.trim()}`);
  }
  const raw = JSON.parse(res.stdout || "[]") as unknown;
  if (!Array.isArray(raw)) {
    throw new Error("Unexpected GitHub check-runs response: expected array.");
  }
  return raw.map((item) => {
    const rec = (typeof item === "object" && item !== null ? item : {}) as Record<string, unknown>;
    return {
      name: typeof rec.name === "string" ? rec.name : "",
      status: typeof rec.status === "string" ? rec.status : "unknown",
      conclusion: typeof rec.conclusion === "string" ? rec.conclusion : null,
    };
  });
}

export async function mergePullRequestAt(
  input: { root: string; repo: string; prNumber: number; headSha: string },
  deps: ApprovalsHostDeps = {},
): Promise<{ merged: boolean; error: string | null }> {
  const ghExec = deps.ghExec ?? defaultGhExec;
  const res = await ghExec(input.root, [
    "pr",
    "merge",
    String(input.prNumber),
    "--repo",
    input.repo,
    "--match-head-commit",
    input.headSha,
    "--squash",
  ]);
  if (res.code !== 0) {
    return {
      merged: false,
      error: res.stderr.trim() || res.stdout.trim() || `gh pr merge exited with code ${res.code}`,
    };
  }
  return { merged: true, error: null };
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

  let repoSlug = input.repo?.trim();
  if (!repoSlug) {
    const urlRes = await gitExec(input.root, ["remote", "get-url", "--", remote]);
    if (urlRes.code !== 0) {
      throw new Error(`Failed to resolve remote "${remote}": ${urlRes.stderr.trim() || `exit ${urlRes.code}`}`);
    }
    const parsed = parseGitHubRemoteUrl(urlRes.stdout.trim());
    if (!parsed) {
      throw new Error(`Remote "${remote}" is not a recognized GitHub URL.`);
    }
    repoSlug = parsed.slug;
  }

  const parsedSlug = parseRepoSlug(repoSlug);
  if (!parsedSlug) {
    throw new Error(`Invalid GitHub repository slug "${repoSlug}".`);
  }
  repoSlug = parsedSlug.slug;

  const repoMeta = await ghFetchRepoMeta(input.root, parsedSlug.owner, parsedSlug.name, ghExec);
  const defaultBranch = repoMeta.defaultBranch;

  const fetchRes = await gitExec(input.root, [
    "fetch",
    "--no-tags",
    "--",
    remote,
    `refs/heads/${defaultBranch}`,
  ]);
  if (fetchRes.code !== 0) {
    throw new Error(
      `Failed to fetch default branch "${defaultBranch}" from "${remote}": ${fetchRes.stderr.trim() || `exit ${fetchRes.code}`}`,
    );
  }

  const baseShaRes = await gitExec(input.root, ["rev-parse", "--verify", "FETCH_HEAD"]);
  if (baseShaRes.code !== 0 || !GIT_OID_RE.test(baseShaRes.stdout.trim())) {
    throw new Error(`Failed to resolve FETCH_HEAD SHA: ${baseShaRes.stderr.trim()}`);
  }
  const baseSha = baseShaRes.stdout.trim().toLowerCase();

  const policyBlob = await readBlobFromTree(input.root, baseSha, ".claude/approvals.yml", gitExec);
  if (!policyBlob.found) {
    throw new Error(`Default branch "${defaultBranch}" does not contain .claude/approvals.yml.`);
  }
  const policyRaw = policyBlob.content;

  // Discover referenced classifiers from the parsed policy and load them from FETCH_HEAD.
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
  const prRes = await ghExec(input.root, ["api", `repos/${repoSlug}/pulls/${input.prNumber}`]);
  if (prRes.code !== 0) {
    throw new Error(`Failed to fetch PR #${input.prNumber} in ${repoSlug}: ${prRes.stderr.trim()}`);
  }
  const prJson = JSON.parse(prRes.stdout) as Record<string, unknown>;
  const headObj = (prJson.head ?? {}) as Record<string, unknown>;
  const baseObj = (prJson.base ?? {}) as Record<string, unknown>;
  const userObj = (prJson.user ?? {}) as Record<string, unknown>;
  const headSha = typeof headObj.sha === "string" ? headObj.sha.toLowerCase() : "";
  if (!GIT_OID_RE.test(headSha)) {
    throw new Error(`PR #${input.prNumber} has invalid head SHA.`);
  }
  const title = typeof prJson.title === "string" ? prJson.title : "";
  const headBranch = typeof headObj.ref === "string" ? headObj.ref : "";
  const baseBranch = typeof baseObj.ref === "string" ? baseObj.ref : "";
  const authorLogin = typeof userObj.login === "string" ? userObj.login : "";
  const authorAssociation =
    typeof prJson.author_association === "string" ? prJson.author_association : "NONE";
  const isDraft = Boolean(prJson.draft);
  const labelsRaw = Array.isArray(prJson.labels) ? prJson.labels : [];
  const labels = labelsRaw
    .map((l) => (typeof l === "object" && l !== null && typeof (l as Record<string, unknown>).name === "string"
      ? (l as Record<string, unknown>).name as string
      : null))
    .filter((x): x is string => x !== null);

  // Fetch PR changed files.
  const filesRes = await ghExec(input.root, [
    "api",
    "--paginate",
    `repos/${repoSlug}/pulls/${input.prNumber}/files`,
  ]);
  if (filesRes.code !== 0) {
    throw new Error(`Failed to fetch files for PR #${input.prNumber}: ${filesRes.stderr.trim()}`);
  }
  const filesRaw = JSON.parse(filesRes.stdout || "[]") as unknown;
  if (!Array.isArray(filesRaw)) {
    throw new Error("Unexpected GitHub PR files response: expected array.");
  }
  const changedFiles = filesRaw.map((f) => {
    const rec = (typeof f === "object" && f !== null ? f : {}) as Record<string, unknown>;
    return {
      path: typeof rec.filename === "string" ? rec.filename : "",
      additions: typeof rec.additions === "number" && Number.isInteger(rec.additions) && rec.additions >= 0
        ? rec.additions
        : 0,
      deletions: typeof rec.deletions === "number" && Number.isInteger(rec.deletions) && rec.deletions >= 0
        ? rec.deletions
        : 0,
    };
  });

  const checkRuns = await fetchPrCheckRunsAt({ root: input.root, repo: repoSlug, headSha }, deps);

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
