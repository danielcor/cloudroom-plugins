import { runProcess, SAFE_GIT_FLAGS, type ExecResult } from "../safety/git-exec.js";

export type GhExec = (cwd: string, args: readonly string[], stdin?: string) => Promise<ExecResult>;
export type AuthorGitExec = (cwd: string, args: readonly string[], env?: NodeJS.ProcessEnv) => Promise<ExecResult>;

const REPO_REDIRECT_ENV_KEYS = new Set([
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_IMPLICIT_WORK_TREE",
  "GIT_COMMON_DIR",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_NAMESPACE",
  "GIT_PREFIX",
  "GIT_SUPER_PREFIX",
]);

function buildSanitizedProcessEnv(): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined || REPO_REDIRECT_ENV_KEYS.has(k)) continue;
    clean[k] = v;
  }
  return clean;
}

export function defaultGhExec(cwd: string, args: readonly string[], stdin?: string): Promise<ExecResult> {
  return runProcess("gh", args, {
    cwd,
    stdin,
    timeoutMs: 60_000,
    env: {
      ...buildSanitizedProcessEnv(),
      GH_PROMPT_DISABLED: "1",
      GIT_TERMINAL_PROMPT: "0",
      NO_COLOR: "1",
    },
  });
}

/**
 * Author-identity Git runner preserving repository hooks/signing config for commit & push,
 * while retaining pager, fsmonitor, bare-repo, and external-diff hardening.
 */
export function defaultAuthorGitExec(
  cwd: string,
  args: readonly string[],
  env?: NodeJS.ProcessEnv,
): Promise<ExecResult> {
  return runProcess("git", [...SAFE_GIT_FLAGS, ...args], {
    cwd,
    timeoutMs: 60_000,
    env: env ?? {
      ...buildSanitizedProcessEnv(),
      GIT_TERMINAL_PROMPT: "0",
      GIT_TEST_COMMIT_GRAPH: "0",
      GIT_PAGER: "cat",
      GIT_NO_LAZY_FETCH: "1",
    },
  });
}

export interface ParsedRepoSlug {
  owner: string;
  name: string;
  slug: string;
}

export interface ParsedGitHubRemote extends ParsedRepoSlug {
  host: "github.com";
}

const VALID_GH_OWNER_RE = /^[A-Za-z0-9](?:[A-Za-z0-9_-]{0,98}[A-Za-z0-9_])?$/u;
const VALID_GH_NAME_RE = /^[A-Za-z0-9._-]{1,100}$/u;
const DISALLOWED_SLUG_CHARS_RE = /[\s\0\x00-\x1f\x7f]/u;

/** Strictly validate and split a GitHub `owner/name` repository slug. */
export function parseRepoSlug(slug: string): ParsedRepoSlug | null {
  if (!slug || DISALLOWED_SLUG_CHARS_RE.test(slug)) return null;
  const parts = slug.split("/");
  if (parts.length !== 2) return null;
  const owner = parts[0]!;
  const name = parts[1]!;
  if (!VALID_GH_OWNER_RE.test(owner)) return null;
  if (!VALID_GH_NAME_RE.test(name) || name === "." || name === ".." || name.startsWith("-")) {
    return null;
  }
  return { owner, name, slug: `${owner}/${name}` };
}

function cleanOwnerRepo(ownerRaw: string, nameRaw: string): ParsedGitHubRemote | null {
  const name = nameRaw.endsWith(".git") ? nameRaw.slice(0, -4) : nameRaw;
  const parsed = parseRepoSlug(`${ownerRaw}/${name}`);
  return parsed ? { host: "github.com", ...parsed } : null;
}

function isStandardPort(protocol: string, port: string): boolean {
  if (port === "") return true;
  if (protocol === "https:") return port === "443";
  if (protocol === "http:") return port === "80";
  if (protocol === "ssh:") return port === "22";
  return false;
}

/**
 * Parse a GitHub.com remote URL (`git@github.com:owner/repo`, `ssh://git@github.com/owner/repo`,
 * or `https://(user@)?github.com/owner/repo(.git)`). Returns null for non-GitHub or ambiguous remotes.
 */
export function parseGitHubRemoteUrl(url: string): ParsedGitHubRemote | null {
  const trimmed = url.trim();
  if (!trimmed || DISALLOWED_SLUG_CHARS_RE.test(trimmed)) return null;

  const scpMatch = /^(?:[A-Za-z0-9._-]+@)?github\.com:([^/\s?#]+)\/([^/\s?#]+?)\/?$/iu.exec(trimmed);
  if (scpMatch) {
    return cleanOwnerRepo(scpMatch[1]!, scpMatch[2]!);
  }

  if (!/^(?:https?|ssh):\/\//iu.test(trimmed)) {
    return null;
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  if (parsed.protocol !== "https:" && parsed.protocol !== "http:" && parsed.protocol !== "ssh:") {
    return null;
  }
  if (parsed.hostname.toLowerCase() !== "github.com") {
    return null;
  }
  if (!isStandardPort(parsed.protocol, parsed.port)) {
    return null;
  }
  if (parsed.search !== "" || parsed.hash !== "") {
    return null;
  }
  if (!parsed.pathname.startsWith("/") || parsed.pathname.includes("//") || parsed.pathname.includes("%")) {
    return null;
  }

  const cleanPath = parsed.pathname.slice(1).replace(/\/$/u, "");
  const parts = cleanPath.split("/");
  if (parts.length !== 2) return null;
  return cleanOwnerRepo(parts[0]!, parts[1]!);
}

export interface RepoMeta {
  slug: string;
  owner: string;
  name: string;
  defaultBranch: string;
  isPrivate: boolean;
  isFork: boolean;
  parentSlug: string | null;
  viewerLogin: string;
  viewerPermission: string;
}

export interface PullRequestSummary {
  number: number;
  url: string;
  title: string;
  state: string;
  isDraft: boolean;
  headRefName: string;
  headRefOid: string;
  baseRefName: string;
  authorLogin: string;
  labels: string[];
  isCrossRepository: boolean;
}

const REPO_META_GRAPHQL = `query($owner: String!, $name: String!) {
  viewer { login }
  repository(owner: $owner, name: $name) {
    nameWithOwner
    isPrivate
    isFork
    viewerPermission
    defaultBranchRef { name }
    parent { nameWithOwner }
  }
}`;

interface RepoMetaGraphqlPayload {
  data?: {
    viewer?: { login?: string | null } | null;
    repository?: {
      nameWithOwner?: string;
      isPrivate?: boolean;
      isFork?: boolean;
      viewerPermission?: string | null;
      defaultBranchRef?: { name?: string | null } | null;
      parent?: { nameWithOwner?: string | null } | null;
    } | null;
  };
  errors?: Array<{ message?: string }>;
}

function formatExecError(label: string, res: ExecResult): string {
  const detail = res.stderr.trim() || (res.errorCode ? `${res.errorCode}` : `exit ${res.code}`);
  return `${label}: ${detail}`;
}

export async function ghFetchRepoMeta(
  cwd: string,
  owner: string,
  name: string,
  execGh: GhExec = defaultGhExec,
): Promise<RepoMeta> {
  const parsedSlug = parseRepoSlug(`${owner}/${name}`);
  if (!parsedSlug) {
    throw new Error(`Invalid GitHub repository "${owner}/${name}".`);
  }

  const res = await execGh(cwd, [
    "api",
    "--hostname=github.com",
    "graphql",
    "-f",
    `owner=${parsedSlug.owner}`,
    "-f",
    `name=${parsedSlug.name}`,
    "-f",
    `query=${REPO_META_GRAPHQL}`,
  ]);
  if (res.errorCode !== undefined || res.code !== 0) {
    throw new Error(formatExecError("gh api graphql repo lookup failed", res));
  }

  let parsed: RepoMetaGraphqlPayload;
  try {
    parsed = JSON.parse(res.stdout) as RepoMetaGraphqlPayload;
  } catch (err) {
    throw new Error(`gh api graphql returned invalid JSON: ${err instanceof Error ? err.message : String(err)}`);
  }

  if (parsed.errors && parsed.errors.length > 0) {
    throw new Error(`GitHub GraphQL error: ${parsed.errors.map((e) => e.message ?? "unknown").join("; ")}`);
  }
  const repo = parsed.data?.repository;
  if (!repo) {
    throw new Error(`GitHub repository ${parsedSlug.slug} was not found or is inaccessible.`);
  }

  return {
    slug: repo.nameWithOwner || parsedSlug.slug,
    owner: parsedSlug.owner,
    name: parsedSlug.name,
    defaultBranch: repo.defaultBranchRef?.name || "main",
    isPrivate: Boolean(repo.isPrivate),
    isFork: Boolean(repo.isFork),
    parentSlug: repo.parent?.nameWithOwner ?? null,
    viewerLogin: parsed.data?.viewer?.login ?? "",
    viewerPermission: (repo.viewerPermission ?? "NONE").toLowerCase(),
  };
}

interface RawGhRestPrItem {
  number: number;
  html_url: string;
  title: string;
  state: string;
  draft?: boolean;
  head?: {
    ref?: string;
    sha?: string;
    repo?: { full_name?: string | null } | null;
  } | null;
  base?: {
    ref?: string;
  } | null;
  user?: { login?: string | null } | null;
  labels?: Array<{ name?: string | null }>;
}

export async function ghFindOpenPr(
  cwd: string,
  slug: string,
  headBranch: string,
  execGh: GhExec = defaultGhExec,
): Promise<PullRequestSummary | null> {
  const parsedSlug = parseRepoSlug(slug);
  if (!parsedSlug) {
    throw new Error(`Invalid repository slug "${slug}".`);
  }
  if (!headBranch || headBranch.startsWith("-") || /[\0\s:~^?*[\]\\]/u.test(headBranch)) {
    throw new Error(`Invalid branch name "${headBranch}".`);
  }

  const res = await execGh(cwd, [
    "api",
    "--hostname=github.com",
    "-X",
    "GET",
    "-f",
    "state=open",
    "-f",
    `head=${parsedSlug.owner}:${headBranch}`,
    "-f",
    "per_page=20",
    `/repos/${parsedSlug.owner}/${parsedSlug.name}/pulls`,
  ]);
  if (res.errorCode !== undefined || res.code !== 0) {
    throw new Error(formatExecError("gh api pulls lookup failed", res));
  }

  let items: unknown;
  try {
    items = JSON.parse(res.stdout);
  } catch (err) {
    throw new Error(`gh api pulls returned invalid JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!Array.isArray(items)) {
    throw new Error("gh api pulls returned unexpected non-array JSON payload.");
  }

  const slugLower = parsedSlug.slug.toLowerCase();
  const pr = (items as RawGhRestPrItem[]).find(
    (item) =>
      item &&
      (item.state ?? "").toUpperCase() === "OPEN" &&
      item.head?.ref === headBranch &&
      item.head?.repo?.full_name?.toLowerCase() === slugLower,
  );
  if (!pr) return null;

  return {
    number: pr.number,
    url: pr.html_url,
    title: pr.title,
    state: (pr.state ?? "OPEN").toUpperCase(),
    isDraft: Boolean(pr.draft),
    headRefName: pr.head?.ref ?? headBranch,
    headRefOid: pr.head?.sha ?? "",
    baseRefName: pr.base?.ref ?? "",
    authorLogin: pr.user?.login ?? "",
    labels: (pr.labels ?? []).map((l) => l.name ?? "").filter(Boolean),
    isCrossRepository: false,
  };
}
