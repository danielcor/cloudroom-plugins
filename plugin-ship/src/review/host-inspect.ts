/**
 * Host-side Git + GitHub inspection for Ship Reviews (`room-cli ship review <pr>`).
 *
 * Validates remote identity against `--repo`, pins `--hostname=github.com`, fetches
 * PR metadata and diff, and re-verifies head/base stability fail-closed.
 */

import { defaultAuthorGitExec, defaultGhExec, parseGitHubRemoteUrl } from "../github/client.js";
import { parseRepoSlug } from "../github/repo-slug.js";
import type { ExecResult } from "../safety/git-exec.js";

export interface ReviewHostDeps {
  gitExec?: (cwd: string, args: readonly string[]) => Promise<ExecResult>;
  ghExec?: (cwd: string, args: readonly string[], stdin?: string) => Promise<ExecResult>;
}

const GIT_OID_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;
export const MAX_REVIEW_DIFF_BYTES = 2 * 1024 * 1024;

export interface InspectedReviewContext {
  repo: string;
  prNumber: number;
  title: string;
  headBranch: string;
  baseBranch: string;
  headSha: string;
  baseSha: string;
  diffText: string;
}

async function fetchPrMetadata(
  root: string,
  repoSlug: string,
  prNumber: number,
  ghExec: (cwd: string, args: readonly string[], stdin?: string) => Promise<ExecResult>,
): Promise<Record<string, unknown>> {
  const res = await ghExec(root, [
    "api",
    "--hostname=github.com",
    `repos/${repoSlug}/pulls/${prNumber}`,
  ]);
  if (res.code !== 0) {
    throw new Error(`Failed to fetch PR #${prNumber} in ${repoSlug}: ${res.stderr.trim()}`);
  }
  const parsed = JSON.parse(res.stdout) as unknown;
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`Unexpected GitHub PR #${prNumber} response: expected object.`);
  }
  return parsed as Record<string, unknown>;
}

export async function inspectReviewContextAt(
  input: {
    root: string;
    prNumber: number;
    repo?: string;
    remote?: string;
  },
  deps: ReviewHostDeps = {},
): Promise<InspectedReviewContext> {
  const gitExec = deps.gitExec ?? defaultAuthorGitExec;
  const ghExec = deps.ghExec ?? defaultGhExec;
  const remote = input.remote?.trim() || "origin";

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

  const prBefore = await fetchPrMetadata(input.root, repoSlug, input.prNumber, ghExec);
  const headObj = (prBefore.head ?? {}) as Record<string, unknown>;
  const baseObj = (prBefore.base ?? {}) as Record<string, unknown>;
  const headSha = typeof headObj.sha === "string" ? headObj.sha.toLowerCase() : "";
  const baseSha = typeof baseObj.sha === "string" ? baseObj.sha.toLowerCase() : "";
  if (!GIT_OID_RE.test(headSha)) {
    throw new Error(`PR #${input.prNumber} has invalid head SHA.`);
  }
  if (!GIT_OID_RE.test(baseSha)) {
    throw new Error(`PR #${input.prNumber} has invalid base SHA.`);
  }
  const title = typeof prBefore.title === "string" ? prBefore.title : "";
  const headBranch = typeof headObj.ref === "string" ? headObj.ref : "";
  const baseBranch = typeof baseObj.ref === "string" ? baseObj.ref : "";

  // Fetch diff from pinned revisions (baseSha...headSha) so A -> B -> A cannot serve B's diff.
  const diffRes = await ghExec(input.root, [
    "api",
    "--hostname=github.com",
    "-H",
    "Accept: application/vnd.github.v3.diff",
    `repos/${repoSlug}/compare/${baseSha}...${headSha}`,
  ]);
  if (diffRes.code !== 0) {
    throw new Error(`Failed to fetch diff for PR #${input.prNumber}: ${diffRes.stderr.trim()}`);
  }
  const diffBytes = Buffer.byteLength(diffRes.stdout, "utf8");
  if (diffBytes > MAX_REVIEW_DIFF_BYTES) {
    throw new Error(
      `PR #${input.prNumber} diff (${diffBytes} bytes) exceeds maximum supported size (${MAX_REVIEW_DIFF_BYTES} bytes).`,
    );
  }

  // Re-verify PR head SHA, base SHA, and base branch did not mutate during diff collection.
  const prAfter = await fetchPrMetadata(input.root, repoSlug, input.prNumber, ghExec);
  const headAfterObj = (prAfter.head ?? {}) as Record<string, unknown>;
  const baseAfterObj = (prAfter.base ?? {}) as Record<string, unknown>;
  const headShaAfter = typeof headAfterObj.sha === "string" ? headAfterObj.sha.toLowerCase() : "";
  const baseShaAfter = typeof baseAfterObj.sha === "string" ? baseAfterObj.sha.toLowerCase() : "";
  const baseBranchAfter = typeof baseAfterObj.ref === "string" ? baseAfterObj.ref : "";
  if (headShaAfter !== headSha || baseShaAfter !== baseSha || baseBranchAfter !== baseBranch) {
    throw new Error(
      `PR #${input.prNumber} mutated during diff collection (head SHA, base SHA, or base branch changed); aborting fail-closed.`,
    );
  }

  return {
    repo: repoSlug,
    prNumber: input.prNumber,
    title,
    headBranch,
    baseBranch,
    headSha,
    baseSha,
    diffText: diffRes.stdout,
  };
}
