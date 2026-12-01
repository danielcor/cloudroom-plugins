import { stripInvisible } from "../safety/never-edit.js";
import { validateCommentText } from "../safety/outbound-text.js";
import { findSecrets } from "../safety/secrets.js";
import { parseRepoSlug } from "./client.js";
import { PR_DISCUSSION_GRAPHQL_QUERY, type PrDiscussionGraphqlData } from "./comments.js";

export interface GitHubBotClientOptions {
  token: string;
  botLogin?: string;
  fetchImpl?: typeof fetch;
  apiBaseUrl?: string;
  timeoutMs?: number;
}

export interface CheckRunSummary {
  id: number;
  name: string;
  status: string;
  conclusion: string | null;
  htmlUrl: string | null;
}

export type ReviewEvent = "APPROVE" | "REQUEST_CHANGES" | "COMMENT";

export interface ReviewInlineCommentInput {
  path: string;
  line: number;
  side?: "LEFT" | "RIGHT";
  body: string;
}

export type CommitStatusState = "error" | "failure" | "pending" | "success";

const MAX_CHECK_RUN_PAGES = 10;
const GIT_OID_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/iu;
const VALID_USERNAME_RE = /^[A-Za-z0-9._-]+(?:\[bot\])?$/u;
const VALID_REVIEW_EVENTS = new Set<ReviewEvent>(["APPROVE", "REQUEST_CHANGES", "COMMENT"]);
const VALID_COMMIT_STATES = new Set<CommitStatusState>(["error", "failure", "pending", "success"]);
const STATUS_CTRL_RE = /[\x00-\x1F\x7F\u2028\u2029]/u;
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

function redactToken(text: string, token: string): string {
  if (!token) return text;
  const candidates = new Set<string>([
    token,
    encodeURIComponent(token),
    Buffer.from(token, "utf8").toString("base64"),
  ]);
  let out = text;
  for (const needle of candidates) {
    if (needle) {
      out = out.split(needle).join("[REDACTED]");
    }
  }
  return out;
}

function splitAndValidateRepoSlug(repo: string): { owner: string; name: string; slug: string } {
  const parsed = parseRepoSlug(repo);
  if (!parsed) {
    throw new Error(`Invalid repository slug "${repo}".`);
  }
  return parsed;
}

function assertPositiveInt(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`Invalid ${label}: expected positive integer.`);
  }
}

function assertGitOid(oid: string, label: string): void {
  if (!GIT_OID_RE.test(oid)) {
    throw new Error(`Invalid ${label}: expected 40- or 64-character hex SHA.`);
  }
}

function assertValidUsername(username: string): void {
  if (!username || username === "." || username === ".." || !VALID_USERNAME_RE.test(username)) {
    throw new Error(`Invalid GitHub username "${username}".`);
  }
}

function assertValidRef(ref: string): void {
  if (!ref || ref.startsWith("/") || /[\0\r\n?#\s]/u.test(ref)) {
    throw new Error(`Invalid Git ref "${ref}".`);
  }
}

function normalizeApiBaseUrl(rawUrl: string): { baseUrl: string; origin: string } {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid GitHub API base URL "${rawUrl}".`);
  }
  if (parsed.username !== "" || parsed.password !== "" || parsed.search !== "" || parsed.hash !== "") {
    throw new Error("GitHub API base URL must not contain credentials, query strings, or fragments.");
  }
  if (parsed.protocol === "http:") {
    if (!LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
      throw new Error("Plaintext http:// GitHub API base URL is only allowed for loopback hosts.");
    }
  } else if (parsed.protocol !== "https:") {
    throw new Error(`Unsupported GitHub API base URL protocol "${parsed.protocol}".`);
  }
  return {
    baseUrl: parsed.href.replace(/\/+$/u, ""),
    origin: parsed.origin,
  };
}

function validateTargetUrl(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error("Invalid commit status targetUrl.");
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error(`Unsupported commit status targetUrl protocol "${parsed.protocol}".`);
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new Error("Commit status targetUrl must not contain embedded credentials.");
  }
  return parsed.toString();
}

function extractNextLinkUrl(linkHeader: string | null): string | null {
  if (!linkHeader) return null;
  for (const part of linkHeader.split(",")) {
    const match = /^\s*<([^>]+)>\s*(?:;\s*(.*))?$/u.exec(part);
    if (!match) continue;
    const href = match[1]!;
    const params = match[2] ?? "";
    const relMatch = /(?:^|;)\s*rel\s*=\s*(?:"([^"]*)"|([^;\s]*))/iu.exec(params);
    const relValue = (relMatch?.[1] ?? relMatch?.[2] ?? "").toLowerCase();
    const relTokens = relValue.split(/\s+/u).filter(Boolean);
    if (relTokens.includes("next")) {
      return href;
    }
  }
  return null;
}

/**
 * Dedicated GitHub REST/GraphQL client authenticating solely with the configured
 * Ship bot PAT so PR reviews, Commit Statuses, and approvals do not run as the PR author.
 */
export class GitHubBotClient {
  readonly botLogin: string;
  private readonly token: string;
  private readonly fetchImpl: typeof fetch;
  private readonly apiBaseUrl: string;
  private readonly apiOrigin: string;
  private readonly timeoutMs: number;
  private verifiedViewerLogin: string | null = null;

  constructor(opts: GitHubBotClientOptions) {
    this.token = opts.token.trim();
    this.botLogin = (opts.botLogin ?? "").trim();
    this.fetchImpl = opts.fetchImpl ?? fetch;
    const normalizedBase = normalizeApiBaseUrl(opts.apiBaseUrl ?? "https://api.github.com");
    this.apiBaseUrl = normalizedBase.baseUrl;
    this.apiOrigin = normalizedBase.origin;
    const timeoutMs = opts.timeoutMs ?? 30_000;
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      throw new Error("GitHubBotClient timeoutMs must be a positive finite number.");
    }
    this.timeoutMs = timeoutMs;
  }

  private resolveRequestUrl(pathOrUrl: string): { url: string; label: string } {
    if (/^https?:\/\//iu.test(pathOrUrl)) {
      let parsed: URL;
      try {
        parsed = new URL(pathOrUrl);
      } catch {
        throw new Error("Invalid GitHub pagination URL.");
      }
      if (parsed.origin !== this.apiOrigin || !parsed.href.startsWith(`${this.apiBaseUrl}/`)) {
        throw new Error(`Refused cross-origin GitHub pagination URL "${parsed.origin}".`);
      }
      return { url: parsed.href, label: parsed.pathname };
    }
    const cleanPath = pathOrUrl.startsWith("/") ? pathOrUrl : `/${pathOrUrl}`;
    return { url: `${this.apiBaseUrl}${cleanPath}`, label: cleanPath };
  }

  private async requestJson<T>(
    method: string,
    pathOrUrl: string,
    body?: unknown,
    allow404 = false,
  ): Promise<{ status: number; data: T | null; linkHeader: string | null }> {
    if (!this.token) {
      throw new Error("GitHub bot token is not configured.");
    }
    if (/[\r\n\0]/u.test(this.token)) {
      throw new Error("GitHub bot token contains invalid control characters.");
    }

    const { url, label } = this.resolveRequestUrl(pathOrUrl);
    let res: Response;
    let rawText: string;
    try {
      res = await this.fetchImpl(url, {
        method,
        redirect: "error",
        signal: AbortSignal.timeout(this.timeoutMs),
        headers: {
          Authorization: `Bearer ${this.token}`,
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28",
          "User-Agent": "cloudroom-plugin-ship",
          ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      if (allow404 && res.status === 404) {
        return { status: 404, data: null, linkHeader: null };
      }
      rawText = await res.text();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`GitHub bot API ${method} ${label} request failed: ${redactToken(msg, this.token)}`);
    }

    if (!res.ok) {
      const safeDetail = redactToken(rawText, this.token).slice(0, 400);
      throw new Error(`GitHub bot API ${method} ${label} failed (${res.status}): ${safeDetail}`);
    }

    const linkHeader = typeof res.headers?.get === "function" ? res.headers.get("link") : null;
    if (!rawText) {
      return { status: res.status, data: null, linkHeader };
    }

    try {
      return { status: res.status, data: JSON.parse(rawText) as T, linkHeader };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`GitHub bot API ${method} ${label} returned invalid JSON: ${redactToken(msg, this.token)}`);
    }
  }

  async getViewerLogin(): Promise<{ login: string; id: number }> {
    const { data } = await this.requestJson<{ login: string; id: number }>("GET", "/user");
    if (!data?.login) {
      throw new Error("GitHub /user response did not include login.");
    }
    this.verifiedViewerLogin = data.login;
    return { login: data.login, id: data.id };
  }

  private async assertWriteIdentity(): Promise<void> {
    if (!this.botLogin) {
      throw new Error("Refused GitHub bot write: botLogin must be configured to verify bot identity.");
    }
    const viewerLogin = this.verifiedViewerLogin ?? (await this.getViewerLogin()).login;
    if (viewerLogin.toLowerCase() !== this.botLogin.toLowerCase()) {
      throw new Error(
        `Refused GitHub bot write: authenticated viewer "${viewerLogin}" does not match configured botLogin "${this.botLogin}".`,
      );
    }
  }

  async getCollaboratorPermission(repo: string, username: string): Promise<string> {
    const { owner, name } = splitAndValidateRepoSlug(repo);
    assertValidUsername(username);
    const { status, data } = await this.requestJson<{ permission?: string }>(
      "GET",
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/collaborators/${encodeURIComponent(username)}/permission`,
      undefined,
      true,
    );
    if (status === 404 || !data?.permission) return "none";
    return data.permission.toLowerCase();
  }

  async getCheckRuns(repo: string, ref: string): Promise<CheckRunSummary[]> {
    const { owner, name } = splitAndValidateRepoSlug(repo);
    assertValidRef(ref);

    type RawCheckRunPage = {
      check_runs?: Array<{
        id: number;
        name: string;
        status: string;
        conclusion: string | null;
        html_url?: string | null;
      }>;
    };

    const results: CheckRunSummary[] = [];
    const seenIds = new Set<number>();
    const visitedUrls = new Set<string>();
    let nextTarget: string | null =
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/commits/${encodeURIComponent(ref)}/check-runs?per_page=100`;

    for (let page = 0; page < MAX_CHECK_RUN_PAGES && nextTarget !== null; page++) {
      if (visitedUrls.has(nextTarget)) {
        throw new Error("GitHub check-runs pagination loop detected.");
      }
      visitedUrls.add(nextTarget);

      const { data, linkHeader } = await this.requestJson<RawCheckRunPage>("GET", nextTarget);
      for (const r of data?.check_runs ?? []) {
        if (seenIds.has(r.id)) continue;
        seenIds.add(r.id);
        results.push({
          id: r.id,
          name: r.name,
          status: r.status,
          conclusion: r.conclusion ?? null,
          htmlUrl: r.html_url ?? null,
        });
      }
      nextTarget = extractNextLinkUrl(linkHeader);
    }

    return results;
  }

  async postIssueComment(repo: string, prNumber: number, body: string): Promise<{ id: number; url: string }> {
    const { owner, name } = splitAndValidateRepoSlug(repo);
    assertPositiveInt(prNumber, "PR number");
    const valid = validateCommentText(body);
    if (!valid.ok) {
      throw new Error(`Refused to post PR comment: ${valid.reason}`);
    }
    await this.assertWriteIdentity();
    const { data } = await this.requestJson<{ id: number; html_url?: string }>(
      "POST",
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/issues/${prNumber}/comments`,
      { body },
    );
    return { id: data?.id ?? 0, url: data?.html_url ?? "" };
  }

  async postReviewReply(repo: string, prNumber: number, commentId: number, body: string): Promise<{ id: number; url: string }> {
    const { owner, name } = splitAndValidateRepoSlug(repo);
    assertPositiveInt(prNumber, "PR number");
    assertPositiveInt(commentId, "review comment ID");
    const valid = validateCommentText(body);
    if (!valid.ok) {
      throw new Error(`Refused to post review reply: ${valid.reason}`);
    }
    await this.assertWriteIdentity();
    const { data } = await this.requestJson<{ id: number; html_url?: string }>(
      "POST",
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/pulls/${prNumber}/comments/${commentId}/replies`,
      { body },
    );
    return { id: data?.id ?? 0, url: data?.html_url ?? "" };
  }

  async submitReview(
    repo: string,
    prNumber: number,
    input: {
      commitId: string;
      event: ReviewEvent;
      body?: string;
      comments?: ReviewInlineCommentInput[];
    },
  ): Promise<{ id: number; state: string }> {
    const { owner, name } = splitAndValidateRepoSlug(repo);
    assertPositiveInt(prNumber, "PR number");
    assertGitOid(input.commitId, "commitId");
    if (!VALID_REVIEW_EVENTS.has(input.event)) {
      throw new Error(`Invalid review event "${String(input.event)}".`);
    }

    const inlineComments = input.comments ?? [];
    if (input.event !== "APPROVE") {
      if (input.body === undefined || input.body === "") {
        throw new Error(`Refused to submit ${input.event} review: body is required.`);
      }
      const valid = validateCommentText(input.body);
      if (!valid.ok) {
        throw new Error(`Refused to submit PR review: ${valid.reason}`);
      }
    } else if (input.body !== undefined && input.body !== "") {
      const valid = validateCommentText(input.body);
      if (!valid.ok) {
        throw new Error(`Refused to submit PR review: ${valid.reason}`);
      }
    }

    for (const c of inlineComments) {
      if (!c.path || c.path.trim() === "" || c.path.includes("\0")) {
        throw new Error("Refused inline review comment: invalid path.");
      }
      assertPositiveInt(c.line, `inline comment line on ${c.path}`);
      if (c.side !== undefined && c.side !== "LEFT" && c.side !== "RIGHT") {
        throw new Error(`Refused inline review comment on ${c.path}: invalid side "${String(c.side)}".`);
      }
      const valid = validateCommentText(c.body, { requireMarker: false });
      if (!valid.ok) {
        throw new Error(`Refused inline review comment on ${c.path}: ${valid.reason}`);
      }
    }

    await this.assertWriteIdentity();
    const { data } = await this.requestJson<{ id: number; state?: string }>(
      "POST",
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/pulls/${prNumber}/reviews`,
      {
        commit_id: input.commitId,
        event: input.event,
        ...(input.body ? { body: input.body } : {}),
        ...(inlineComments.length > 0
          ? {
              comments: inlineComments.map((c) => ({
                path: c.path,
                line: c.line,
                side: c.side ?? "RIGHT",
                body: c.body,
              })),
            }
          : {}),
      },
    );
    return { id: data?.id ?? 0, state: data?.state ?? input.event };
  }

  async postCommitStatus(
    repo: string,
    sha: string,
    input: {
      state: CommitStatusState;
      context: string;
      description: string;
      targetUrl?: string;
    },
  ): Promise<{ id: number; state: string }> {
    const { owner, name } = splitAndValidateRepoSlug(repo);
    assertGitOid(sha, "commit SHA");
    if (!VALID_COMMIT_STATES.has(input.state)) {
      throw new Error(`Invalid commit status state "${String(input.state)}".`);
    }
    if (
      input.context.trim() === "" ||
      STATUS_CTRL_RE.test(input.context) ||
      stripInvisible(input.context) !== input.context
    ) {
      throw new Error("Refused to post commit status: invalid or empty context.");
    }
    if (
      STATUS_CTRL_RE.test(input.description) ||
      stripInvisible(input.description) !== input.description
    ) {
      throw new Error("Refused to post commit status: description contains disallowed control or invisible characters.");
    }

    const safeTargetUrl = input.targetUrl !== undefined ? validateTargetUrl(input.targetUrl) : undefined;
    for (const [field, value] of [
      ["context", input.context],
      ["description", input.description],
      ["targetUrl", safeTargetUrl ?? ""],
    ] as const) {
      const secretHits = findSecrets(value);
      if (secretHits.length > 0) {
        throw new Error(`Refused to post commit status: potential secret detected in ${field} (${secretHits[0]!.kind})`);
      }
    }

    await this.assertWriteIdentity();
    const truncatedDescription = Array.from(input.description).slice(0, 140).join("");
    const { data } = await this.requestJson<{ id: number; state?: string }>(
      "POST",
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/statuses/${encodeURIComponent(sha)}`,
      {
        state: input.state,
        context: input.context,
        description: truncatedDescription,
        ...(safeTargetUrl ? { target_url: safeTargetUrl } : {}),
      },
    );
    return { id: data?.id ?? 0, state: data?.state ?? input.state };
  }

  private async executeGraphql<T>(query: string, variables: Record<string, unknown> = {}): Promise<T> {
    const { data } = await this.requestJson<{ data?: T; errors?: Array<{ message?: string }> }>(
      "POST",
      "/graphql",
      { query, variables },
    );
    if (data?.errors && data.errors.length > 0) {
      const detail = redactToken(data.errors.map((e) => e.message ?? "unknown").join("; "), this.token);
      throw new Error(`GitHub GraphQL error: ${detail}`);
    }
    if (data?.data === undefined) {
      throw new Error("GitHub GraphQL response missing data.");
    }
    return data.data;
  }

  async graphql<T>(query: string, variables: Record<string, unknown> = {}): Promise<T> {
    await this.assertWriteIdentity();
    return this.executeGraphql<T>(query, variables);
  }

  async queryPrDiscussion(owner: string, name: string, prNumber: number): Promise<PrDiscussionGraphqlData> {
    const parsedSlug = splitAndValidateRepoSlug(`${owner}/${name}`);
    assertPositiveInt(prNumber, "PR number");
    return this.executeGraphql<PrDiscussionGraphqlData>(PR_DISCUSSION_GRAPHQL_QUERY, {
      owner: parsedSlug.owner,
      name: parsedSlug.name,
      number: prNumber,
    });
  }
}
