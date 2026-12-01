import { stripInvisible } from "../safety/never-edit.js";
import { parseRepoSlug } from "./client.js";

export const MAX_COMMENT_BYTES = 4096;
export const MAX_TOTAL_COMMENT_BYTES = 40_960;
export const MAX_COMMENT_ITEMS = 100;
export const MAX_UNIQUE_COMMENTERS = 30;
export const STEWARD_COLLISION_LABEL_PREFIXES = ["claude-pr-steward-", "claude-ship-"] as const;
export const TRUSTED_COLLABORATOR_PERMISSIONS = new Set(["admin", "maintain", "write"]);

const PRIORITIZED_AUTHOR_ASSOCIATIONS = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);
const MAX_TITLE_BYTES = 512;

export function findCollisionLabels(labels: readonly string[]): string[] {
  return labels.filter((label) => {
    const lower = label.toLowerCase();
    return STEWARD_COLLISION_LABEL_PREFIXES.some((prefix) => lower.startsWith(prefix));
  });
}

interface BlockquoteScanState {
  depth: number;
  inOpenTag: boolean;
}

function stripHtmlBlockquotesOnLine(
  line: string,
  state: BlockquoteScanState,
): { kept: string; modified: boolean } {
  let pos = 0;
  let modified = false;
  let kept = "";

  if (state.inOpenTag) {
    modified = true;
    const gt = line.indexOf(">");
    if (gt === -1) {
      return { kept: "", modified: true };
    }
    state.inOpenTag = false;
    pos = gt + 1;
  }

  const tagRe = /<\s*(\/)?\s*blockquote(?=[\s>/]|$)/giu;
  tagRe.lastIndex = pos;

  while (pos < line.length) {
    const match = tagRe.exec(line);
    if (!match) break;

    if (state.depth === 0) {
      kept += line.slice(pos, match.index);
    }
    modified = true;

    const afterKeyword = match.index + match[0].length;
    const gt = line.indexOf(">", afterKeyword);

    if (match[1] === "/") {
      state.depth = Math.max(0, state.depth - 1);
      if (gt === -1) {
        pos = line.length;
        break;
      }
      pos = gt + 1;
    } else {
      state.depth += 1;
      if (gt === -1) {
        state.inOpenTag = true;
        pos = line.length;
        break;
      }
      pos = gt + 1;
    }

    tagRe.lastIndex = pos;
  }

  if (state.depth === 0 && !state.inOpenTag && pos < line.length) {
    kept += line.slice(pos);
  } else if (state.depth > 0 || state.inOpenTag) {
    modified = true;
  }

  return { kept, modified };
}

/**
 * Strip markdown blockquotes (`> ...`) and HTML `<blockquote>...</blockquote>` blocks outside
 * CommonMark fenced code blocks so quoted untrusted instructions cannot ride inside a trusted reply.
 */
export function stripBlockquotes(body: string): string {
  const lines = body.split(/\r?\n/u);
  const kept: string[] = [];
  let fence: { char: string; len: number } | null = null;
  const htmlState: BlockquoteScanState = { depth: 0, inOpenTag: false };

  for (const line of lines) {
    if (fence !== null) {
      const closeMatch = /^ {0,3}(`+|~+)[ \t]*$/u.exec(line);
      if (closeMatch && closeMatch[1]![0] === fence.char && closeMatch[1]!.length >= fence.len) {
        fence = null;
      }
      kept.push(line);
      continue;
    }

    if (htmlState.depth === 0 && !htmlState.inOpenTag) {
      const openMatch = /^ {0,3}(`{3,}|~{3,})(.*)$/u.exec(line);
      if (openMatch) {
        const seq = openMatch[1]!;
        const info = openMatch[2]!;
        if (seq[0] === "~" || !info.includes("`")) {
          fence = { char: seq[0]!, len: seq.length };
          kept.push(line);
          continue;
        }
      }
    }

    const startsWithMdQuote = htmlState.depth === 0 && !htmlState.inOpenTag && /^\s*>/u.test(line);
    const { kept: cleanedLine, modified } = stripHtmlBlockquotesOnLine(line, htmlState);

    if (startsWithMdQuote) {
      continue;
    }
    if (modified && cleanedLine.trim() === "") {
      continue;
    }
    if (htmlState.depth === 0 && !htmlState.inOpenTag && /^\s*>/u.test(cleanedLine)) {
      continue;
    }
    kept.push(cleanedLine);
  }

  return kept.join("\n").replace(/\n{3,}/gu, "\n\n").trim();
}

const LEADING_SHIP_MARKER_RE = /^(<!-- cloudroom-ship(?: reviewed=(?:[0-9a-f]{40}|[0-9a-f]{64}))? -->(?:\r?\n|$))/u;

/**
 * Strip invisible/bidi characters and non-marker HTML comments (which hide prompt injections
 * in GitHub Markdown rendering), using a fixed-point loop to block nested comment reconstruction.
 * Preserves a single leading Ship marker.
 */
export function sanitizeHiddenMarkup(body: string): { text: string; mayHide: boolean } {
  const visible = stripInvisible(body);
  const hasInvisible = visible !== body;
  const markerMatch = LEADING_SHIP_MARKER_RE.exec(visible);
  const marker = markerMatch ? markerMatch[1]! : "";
  let cleanedRest = visible.slice(marker.length);
  const hasHiddenComment = /<!--/u.test(cleanedRest);

  let prev: string;
  do {
    prev = cleanedRest;
    cleanedRest = cleanedRest.replace(/<!--[\s\S]*?-->/gu, "");
  } while (cleanedRest !== prev && /<!--/u.test(cleanedRest));
  cleanedRest = cleanedRest.replace(/<!--[\s\S]*$/gu, "");

  return {
    text: `${marker}${cleanedRest}`,
    mayHide: hasInvisible || hasHiddenComment,
  };
}

/** Truncate `text` to at most `maxBytes` UTF-8 bytes without splitting surrogate pairs. */
export function truncateUtf8(text: string, maxBytes: number): { text: string; truncated: boolean } {
  if (maxBytes <= 0) return { text: "", truncated: text.length > 0 };
  if (Buffer.byteLength(text, "utf8") <= maxBytes) {
    return { text, truncated: false };
  }
  const suffix = "\n… [truncated]";
  const suffixBytes = Buffer.byteLength(suffix, "utf8");
  const budget = maxBytes > suffixBytes ? maxBytes - suffixBytes : maxBytes;
  const useSuffix = maxBytes > suffixBytes;

  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    let candidate = text.slice(0, mid);
    const lastCode = candidate.charCodeAt(candidate.length - 1);
    if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
      candidate = candidate.slice(0, -1);
    }
    if (Buffer.byteLength(candidate, "utf8") <= budget) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }

  let cut = text.slice(0, lo);
  if (cut.length > 0) {
    const lastCode = cut.charCodeAt(cut.length - 1);
    if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
      cut = cut.slice(0, -1);
    }
  }
  return {
    text: useSuffix ? `${cut}${suffix}` : cut,
    truncated: true,
  };
}

export interface RawPrCommentItem {
  id: string;
  kind: "issue_comment" | "review" | "review_comment";
  authorLogin: string | null;
  authorType?: string | null;
  body: string;
  createdAt: string;
  path?: string | null;
  line?: number | null;
  reviewId?: string | null;
  inReplyToId?: string | null;
  isMinimized?: boolean;
  authorAssociation?: string | null;
}

export interface RawPrDiscussion {
  pr: {
    number: number;
    url: string;
    title: string;
    body: string;
    state: string;
    isDraft: boolean;
    headRefName: string;
    headRefOid: string;
    baseRefName: string;
    baseRefOid: string;
    authorLogin: string;
    labels: string[];
    mergeStateStatus: string;
  };
  comments: RawPrCommentItem[];
}

export interface TrustedPrComment {
  id: string;
  kind: "issue_comment" | "review" | "review_comment";
  authorLogin: string;
  body: string;
  createdAt: string;
  path: string | null;
  line: number | null;
  reviewId: string | null;
  inReplyToId: string | null;
  mayHide: boolean;
  truncated: boolean;
  trustReason: "author" | "trusted_bot" | "collaborator";
}

export interface FilteredPrDiscussion {
  pr: {
    number: number;
    url: string;
    title: string;
    body: string;
    mayHideBody: boolean;
    state: string;
    isDraft: boolean;
    headRefName: string;
    headRefOid: string;
    baseRefName: string;
    baseRefOid: string;
    authorLogin: string;
    labels: string[];
    mergeStateStatus: string;
  };
  items: TrustedPrComment[];
  excludedCount: number;
  truncatedCount: number;
  droppedForBudgetCount: number;
  collisionLabels: string[];
}

export interface FilterCommentsInput {
  discussion: RawPrDiscussion;
  collaboratorPermissions: Record<string, string>;
  trustedBots?: readonly string[];
  authorLogin?: string | null;
}

interface TrustedBotMatcher {
  explicitSuffixKeys: Set<string>;
  bareKeys: Set<string>;
}

function normalizeBotKey(login: string): string {
  return login.trim().toLowerCase().replace(/\[bot\]$/u, "");
}

function buildTrustedBotMatcher(trustedBots: readonly string[]): TrustedBotMatcher {
  const explicitSuffixKeys = new Set<string>();
  const bareKeys = new Set<string>();
  for (const raw of trustedBots) {
    const lower = raw.trim().toLowerCase();
    const base = normalizeBotKey(lower);
    if (!base) continue;
    if (lower.endsWith("[bot]")) {
      explicitSuffixKeys.add(base);
    } else {
      bareKeys.add(base);
    }
  }
  return { explicitSuffixKeys, bareKeys };
}

function isTrustedBot(
  loginLower: string,
  authorType: string | null | undefined,
  matcher: TrustedBotMatcher,
): boolean {
  const typeNorm = authorType?.trim() ?? "";
  if (typeNorm !== "" && typeNorm !== "Bot") {
    return false;
  }
  const baseKey = normalizeBotKey(loginLower);
  if (matcher.explicitSuffixKeys.has(baseKey)) {
    return typeNorm === "Bot" || loginLower.endsWith("[bot]");
  }
  return matcher.bareKeys.has(baseKey);
}

function normalizePermissionMap(perms: Record<string, string>): Map<string, string> {
  const map = new Map<string, string>();
  for (const [k, v] of Object.entries(perms)) {
    map.set(k.trim().toLowerCase(), v.trim().toLowerCase());
  }
  return map;
}

/**
 * Filter, sanitize, and budget-cap PR discussion items according to Ship's collaborator trust boundary.
 */
export function filterTrustedPrComments(input: FilterCommentsInput): FilteredPrDiscussion {
  const { discussion, trustedBots = [], authorLogin } = input;
  const prAuthorLower = discussion.pr.authorLogin.trim().toLowerCase();
  const explicitAuthorLower = authorLogin?.trim().toLowerCase() || "";
  const botMatcher = buildTrustedBotMatcher(trustedBots);
  const perms = normalizePermissionMap(input.collaboratorPermissions);
  const collisionLabels = findCollisionLabels(discussion.pr.labels);

  const sanitizedPrTitle = sanitizeHiddenMarkup(discussion.pr.title ?? "");
  const cleanPrTitle = truncateUtf8(sanitizedPrTitle.text.replace(/[\r\n]+/gu, " ").trim(), MAX_TITLE_BYTES);
  const sanitizedPrBody = sanitizeHiddenMarkup(discussion.pr.body ?? "");
  const strippedPrBody = truncateUtf8(stripBlockquotes(sanitizedPrBody.text), MAX_COMMENT_BYTES);

  const items: TrustedPrComment[] = [];
  let excludedCount = 0;
  let truncatedCount = 0;
  let droppedForBudgetCount = 0;
  let totalBytes = 0;

  for (const raw of discussion.comments) {
    if (raw.isMinimized) continue;

    const login = raw.authorLogin?.trim() ?? "";
    const loginLower = login.toLowerCase();
    if (!loginLower) {
      excludedCount += 1;
      continue;
    }

    let trustReason: TrustedPrComment["trustReason"] | null = null;
    if (loginLower === prAuthorLower || (explicitAuthorLower !== "" && loginLower === explicitAuthorLower)) {
      trustReason = "author";
    } else if (isTrustedBot(loginLower, raw.authorType, botMatcher)) {
      trustReason = "trusted_bot";
    } else {
      const perm = perms.get(loginLower);
      if (perm && TRUSTED_COLLABORATOR_PERMISSIONS.has(perm)) {
        trustReason = "collaborator";
      }
    }

    if (!trustReason) {
      excludedCount += 1;
      continue;
    }

    const sanitized = sanitizeHiddenMarkup(raw.body ?? "");
    const stripped = stripBlockquotes(sanitized.text);
    const bounded = truncateUtf8(stripped, MAX_COMMENT_BYTES);

    if (items.length >= MAX_COMMENT_ITEMS) {
      droppedForBudgetCount += 1;
      continue;
    }

    const itemBytes = Buffer.byteLength(bounded.text, "utf8");
    if (totalBytes + itemBytes > MAX_TOTAL_COMMENT_BYTES) {
      const remaining = MAX_TOTAL_COMMENT_BYTES - totalBytes;
      if (remaining < 64) {
        droppedForBudgetCount += 1;
        continue;
      }
      const squeezed = truncateUtf8(stripped, Math.min(MAX_COMMENT_BYTES, remaining));
      totalBytes += Buffer.byteLength(squeezed.text, "utf8");
      if (squeezed.truncated) truncatedCount += 1;
      items.push({
        id: raw.id,
        kind: raw.kind,
        authorLogin: login,
        body: squeezed.text,
        createdAt: raw.createdAt,
        path: raw.path ?? null,
        line: raw.line ?? null,
        reviewId: raw.reviewId ?? null,
        inReplyToId: raw.inReplyToId ?? null,
        mayHide: sanitized.mayHide,
        truncated: squeezed.truncated,
        trustReason,
      });
      continue;
    }

    totalBytes += itemBytes;
    if (bounded.truncated) truncatedCount += 1;

    items.push({
      id: raw.id,
      kind: raw.kind,
      authorLogin: login,
      body: bounded.text,
      createdAt: raw.createdAt,
      path: raw.path ?? null,
      line: raw.line ?? null,
      reviewId: raw.reviewId ?? null,
      inReplyToId: raw.inReplyToId ?? null,
      mayHide: sanitized.mayHide,
      truncated: bounded.truncated,
      trustReason,
    });
  }

  return {
    pr: {
      number: discussion.pr.number,
      url: discussion.pr.url,
      title: cleanPrTitle.text,
      body: strippedPrBody.text,
      mayHideBody: sanitizedPrBody.mayHide || sanitizedPrTitle.mayHide,
      state: discussion.pr.state,
      isDraft: discussion.pr.isDraft,
      headRefName: discussion.pr.headRefName,
      headRefOid: discussion.pr.headRefOid,
      baseRefName: discussion.pr.baseRefName,
      baseRefOid: discussion.pr.baseRefOid,
      authorLogin: discussion.pr.authorLogin,
      labels: discussion.pr.labels,
      mergeStateStatus: discussion.pr.mergeStateStatus,
    },
    items,
    excludedCount,
    truncatedCount,
    droppedForBudgetCount,
    collisionLabels,
  };
}

export const PR_DISCUSSION_GRAPHQL_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      number
      url
      title
      body
      state
      isDraft
      headRefName
      headRefOid
      baseRefName
      baseRefOid
      mergeStateStatus
      author { __typename login }
      labels(first: 50) { nodes { name } }
      comments(last: 100) {
        nodes {
          id
          body
          createdAt
          isMinimized
          authorAssociation
          author { __typename login }
        }
      }
      reviews(last: 100) {
        nodes {
          id
          body
          createdAt
          isMinimized
          authorAssociation
          author { __typename login }
        }
      }
      reviewThreads(last: 100) {
        nodes {
          comments(last: 50) {
            nodes {
              id
              body
              createdAt
              path
              line
              isMinimized
              authorAssociation
              pullRequestReview { id }
              replyTo { id }
              author { __typename login }
            }
          }
        }
      }
    }
  }
}`;

interface GraphqlAuthorNode {
  __typename?: string | null;
  login?: string | null;
}

export interface PrDiscussionGraphqlData {
  repository?: {
    pullRequest?: {
      number: number;
      url: string;
      title: string;
      body: string;
      state: string;
      isDraft: boolean;
      headRefName: string;
      headRefOid: string;
      baseRefName: string;
      baseRefOid: string;
      mergeStateStatus?: string;
      author?: GraphqlAuthorNode | null;
      labels?: { nodes?: Array<{ name?: string | null } | null> | null } | null;
      comments?: {
        nodes?: Array<{
          id: string;
          body: string;
          createdAt: string;
          isMinimized?: boolean;
          authorAssociation?: string | null;
          author?: GraphqlAuthorNode | null;
        } | null> | null;
      } | null;
      reviews?: {
        nodes?: Array<{
          id: string;
          body: string;
          createdAt: string;
          isMinimized?: boolean;
          authorAssociation?: string | null;
          author?: GraphqlAuthorNode | null;
        } | null> | null;
      } | null;
      reviewThreads?: {
        nodes?: Array<{
          comments?: {
            nodes?: Array<{
              id: string;
              body: string;
              createdAt: string;
              path?: string | null;
              line?: number | null;
              isMinimized?: boolean;
              authorAssociation?: string | null;
              pullRequestReview?: { id?: string | null } | null;
              replyTo?: { id?: string | null } | null;
              author?: GraphqlAuthorNode | null;
            } | null> | null;
          } | null;
        } | null> | null;
      } | null;
    } | null;
  } | null;
}

function compareCommentsChronologically(a: RawPrCommentItem, b: RawPrCommentItem): number {
  const ta = Date.parse(a.createdAt);
  const tb = Date.parse(b.createdAt);
  if (Number.isFinite(ta) && Number.isFinite(tb) && ta !== tb) {
    return ta - tb;
  }
  const cmp = a.createdAt.localeCompare(b.createdAt);
  return cmp !== 0 ? cmp : a.id.localeCompare(b.id);
}

function selectCommentersForPermissionLookup(
  comments: readonly RawPrCommentItem[],
  prAuthorLower: string,
  extraAuthorLower: string,
  botMatcher: TrustedBotMatcher,
): string[] {
  const seen = new Map<string, { login: string; prioritized: boolean }>();
  const order: string[] = [];

  for (let i = comments.length - 1; i >= 0; i--) {
    const c = comments[i]!;
    if (c.isMinimized) continue;
    const login = c.authorLogin?.trim() ?? "";
    const lower = login.toLowerCase();
    if (!lower) continue;
    if (lower === prAuthorLower || (extraAuthorLower !== "" && lower === extraAuthorLower)) continue;
    if (isTrustedBot(lower, c.authorType, botMatcher)) continue;

    const assocUpper = (c.authorAssociation ?? "").toUpperCase();
    const isPrioritized = PRIORITIZED_AUTHOR_ASSOCIATIONS.has(assocUpper);
    const existing = seen.get(lower);
    if (existing) {
      if (isPrioritized) existing.prioritized = true;
      continue;
    }
    seen.set(lower, { login, prioritized: isPrioritized });
    order.push(lower);
  }

  const prioritizedLogins: string[] = [];
  const otherLogins: string[] = [];
  for (const lower of order) {
    const entry = seen.get(lower)!;
    if (entry.prioritized) {
      prioritizedLogins.push(entry.login);
    } else {
      otherLogins.push(entry.login);
    }
  }
  return [...prioritizedLogins, ...otherLogins].slice(0, MAX_UNIQUE_COMMENTERS);
}

export async function fetchPrDiscussion(opts: {
  repo: string;
  prNumber: number;
  trustedBots?: readonly string[];
  authorLogin?: string | null;
  runGraphql: (query: string, variables: { owner: string; name: string; number: number }) => Promise<PrDiscussionGraphqlData>;
  fetchCollaboratorPermission: (repo: string, username: string) => Promise<string>;
}): Promise<FilteredPrDiscussion> {
  const parsedSlug = parseRepoSlug(opts.repo);
  if (!parsedSlug) {
    throw new Error(`Invalid repository slug "${opts.repo}".`);
  }
  if (!Number.isSafeInteger(opts.prNumber) || opts.prNumber <= 0) {
    throw new Error(`Invalid PR number "${String(opts.prNumber)}".`);
  }

  const data = await opts.runGraphql(PR_DISCUSSION_GRAPHQL_QUERY, {
    owner: parsedSlug.owner,
    name: parsedSlug.name,
    number: opts.prNumber,
  });
  const pr = data.repository?.pullRequest;
  if (!pr) {
    throw new Error(`Pull request ${parsedSlug.slug}#${opts.prNumber} not found.`);
  }

  const comments: RawPrCommentItem[] = [];
  for (const c of pr.comments?.nodes ?? []) {
    if (!c) continue;
    comments.push({
      id: c.id,
      kind: "issue_comment",
      authorLogin: c.author?.login ?? null,
      authorType: c.author?.__typename ?? null,
      body: c.body ?? "",
      createdAt: c.createdAt,
      isMinimized: c.isMinimized,
      authorAssociation: c.authorAssociation,
    });
  }
  for (const r of pr.reviews?.nodes ?? []) {
    if (!r || r.body?.trim() === "") continue;
    comments.push({
      id: r.id,
      kind: "review",
      authorLogin: r.author?.login ?? null,
      authorType: r.author?.__typename ?? null,
      body: r.body,
      createdAt: r.createdAt,
      isMinimized: r.isMinimized,
      authorAssociation: r.authorAssociation,
    });
  }
  const seenThreadCommentIds = new Set<string>();
  for (const thread of pr.reviewThreads?.nodes ?? []) {
    for (const tc of thread?.comments?.nodes ?? []) {
      if (!tc || seenThreadCommentIds.has(tc.id)) continue;
      seenThreadCommentIds.add(tc.id);
      comments.push({
        id: tc.id,
        kind: "review_comment",
        authorLogin: tc.author?.login ?? null,
        authorType: tc.author?.__typename ?? null,
        body: tc.body ?? "",
        createdAt: tc.createdAt,
        path: tc.path ?? null,
        line: tc.line ?? null,
        reviewId: tc.pullRequestReview?.id ?? null,
        inReplyToId: tc.replyTo?.id ?? null,
        isMinimized: tc.isMinimized,
        authorAssociation: tc.authorAssociation,
      });
    }
  }

  comments.sort(compareCommentsChronologically);

  const prAuthorLower = (pr.author?.login ?? "").trim().toLowerCase();
  const extraAuthorLower = opts.authorLogin?.trim().toLowerCase() ?? "";
  const botMatcher = buildTrustedBotMatcher(opts.trustedBots ?? []);
  const selectedLogins = selectCommentersForPermissionLookup(
    comments,
    prAuthorLower,
    extraAuthorLower,
    botMatcher,
  );

  const collaboratorPermissions: Record<string, string> = {};
  const entries = await Promise.all(
    selectedLogins.map(async (login) => {
      const perm = await opts.fetchCollaboratorPermission(parsedSlug.slug, login).catch(() => "none");
      return [login, perm] as const;
    }),
  );
  for (const [login, perm] of entries) {
    collaboratorPermissions[login] = perm;
  }

  return filterTrustedPrComments({
    discussion: {
      pr: {
        number: pr.number,
        url: pr.url,
        title: pr.title,
        body: pr.body ?? "",
        state: pr.state,
        isDraft: Boolean(pr.isDraft),
        headRefName: pr.headRefName,
        headRefOid: pr.headRefOid,
        baseRefName: pr.baseRefName,
        baseRefOid: pr.baseRefOid,
        authorLogin: pr.author?.login ?? "",
        labels: (pr.labels?.nodes ?? []).map((l) => l?.name ?? "").filter(Boolean),
        mergeStateStatus: pr.mergeStateStatus ?? "UNKNOWN",
      },
      comments,
    },
    collaboratorPermissions,
    trustedBots: opts.trustedBots,
    authorLogin: opts.authorLogin,
  });
}
