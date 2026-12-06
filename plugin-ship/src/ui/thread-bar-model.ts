import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { watchRecordSchema } from "../contract.js";
import { parseRepoSlug } from "../github/repo-slug.js";
import { stripInvisible } from "../safety/invisible.js";
import { normalizeWellFormedUtf16 } from "./badge-helpers.js";

const WATCH_ID_RE = /^[A-Za-z0-9._-]{1,128}$/u;
const GIT_OID_RE = /^(?:[0-9a-fA-F]{40}|[0-9a-fA-F]{64})$/u;
const CONTROL_CHARS_GLOBAL_RE = /[\x00-\x1f\x7f-\x9f\u2028\u2029]+/gu;
const DEFAULT_IGNORABLE_OR_CF_GLOBAL_RE = /[\p{Default_Ignorable_Code_Point}\p{Cf}]/gu;
const FORBIDDEN_IDENTIFIER_CHAR_RE =
  /[\s\x00-\x1f\x7f-\x9f\u2028\u2029\p{Default_Ignorable_Code_Point}\p{Cf}\u2800]/u;
const VISIBLE_BASE_CHAR_RE = /[^\p{M}\p{Z}\u2800]/u;

const MAX_IDENTIFIER_CHARS = 120;
const MAX_BRANCH_CHARS = 120;
const MAX_STATE_CHARS = 32;
const MAX_VERDICT_CHARS = 32;

function hasLoneSurrogate(value: string): boolean {
  return normalizeWellFormedUtf16(value) !== value;
}

/**
 * Validate a strict non-empty identifier without whitespace, controls, format/default-ignorable chars, visually blank chars, or lone surrogates.
 */
export function isStrictIdentifier(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length >= 1 &&
    value.length <= MAX_IDENTIFIER_CHARS &&
    !hasLoneSurrogate(value) &&
    !FORBIDDEN_IDENTIFIER_CHAR_RE.test(value) &&
    VISIBLE_BASE_CHAR_RE.test(value) &&
    stripInvisible(value) === value
  );
}

export const strictIdentifierSchema = z
  .string()
  .min(1)
  .max(MAX_IDENTIFIER_CHARS)
  .refine(
    isStrictIdentifier,
    "Identifier must contain visible characters and must not contain whitespace, control, invisible, default-ignorable, blank, or surrogate characters.",
  );

export const threadWatchSummarySchema = z
  .object({
    watch: watchRecordSchema.nullable(),
    latestReviewVerdict: z.string().nullable(),
    latestReviewScore: z.number().min(0).max(10).nullable(),
    latestApprovalVerdict: z.string().nullable(),
  })
  .strict();

export type ThreadWatchSummary = z.infer<typeof threadWatchSummarySchema>;

export const threadBarRpcContract = defineRpcContract({
  getThreadWatch: {
    input: z
      .object({
        threadId: strictIdentifierSchema,
        projectId: strictIdentifierSchema.optional(),
      })
      .strict(),
    output: threadWatchSummarySchema,
  },
});

export type ThreadBarRpcContract = typeof threadBarRpcContract;

export interface NormalizedThreadWatch {
  id: string;
  projectId: string | null;
  workerThreadId: string | null;
  repo: string;
  prNumber: number;
  headBranch: string;
  baseBranch: string;
  state: string;
  shortHeadSha: string | null;
}

export interface NormalizedThreadWatchSummary {
  watch: NormalizedThreadWatch | null;
  latestReviewVerdict: string | null;
  latestReviewScore: number | null;
  latestApprovalVerdict: string | null;
}

export interface ThreadWatchRequest {
  threadId: string;
  projectId?: string;
}

function sanitizeDisplayText(raw: string, maxCodePoints: number): string {
  // Replace lone surrogates before stripping invisible/default-ignorable chars so separated surrogates cannot fuse.
  const cleaned = stripInvisible(normalizeWellFormedUtf16(raw))
    .replace(DEFAULT_IGNORABLE_OR_CF_GLOBAL_RE, "")
    .replace(CONTROL_CHARS_GLOBAL_RE, " ")
    .replace(/\s+/gu, " ")
    .trim();
  if (!cleaned || !VISIBLE_BASE_CHAR_RE.test(cleaned)) {
    return "";
  }

  let out = "";
  let truncEnd = 0;
  let count = 0;
  const truncLimit = Math.max(maxCodePoints - 1, 0);

  for (const cp of cleaned) {
    count += 1;
    if (count > maxCodePoints) {
      const prefix = out.slice(0, truncEnd).trimEnd();
      if (!prefix || !VISIBLE_BASE_CHAR_RE.test(prefix)) {
        return "";
      }
      return `${prefix}…`;
    }
    out += cp;
    if (count <= truncLimit) {
      truncEnd = out.length;
    }
  }

  return out;
}

/**
 * Validate `threadId` and optional `projectId` props into a strict RPC input payload.
 * Returns `null` when props fail validation so callers fail closed without hitting the backend.
 */
export function buildThreadWatchRequest(
  threadId: unknown,
  projectId: unknown,
): ThreadWatchRequest | null {
  if (!isStrictIdentifier(threadId)) {
    return null;
  }
  if (projectId === undefined || projectId === "") {
    return { threadId };
  }
  if (!isStrictIdentifier(projectId)) {
    return null;
  }
  return { threadId, projectId };
}

/**
 * Verify that a normalized watch is positively bound to the requested thread or project without project conflicts.
 */
export function matchesThreadWatchRequest(
  watch: NormalizedThreadWatch,
  req: ThreadWatchRequest,
): boolean {
  if (req.projectId !== undefined && watch.projectId !== null && watch.projectId !== req.projectId) {
    return false;
  }
  const threadMatch = watch.workerThreadId !== null && watch.workerThreadId === req.threadId;
  const projectMatch =
    req.projectId !== undefined && watch.projectId !== null && watch.projectId === req.projectId;
  return threadMatch || projectMatch;
}

/**
 * Validate and sanitize an untrusted `getThreadWatch` RPC payload for safe UI consumption and navigation.
 * Returns `null` on schema mismatch or domain invariant violations (unsafe watch ID, invalid IDs/repo/PR/SHA/score, or empty required text).
 */
export function parseThreadWatchSummary(raw: unknown): NormalizedThreadWatchSummary | null {
  const parsed = threadWatchSummarySchema.safeParse(raw);
  if (!parsed.success) {
    return null;
  }

  const data = parsed.data;
  if (data.watch === null) {
    return {
      watch: null,
      latestReviewVerdict: null,
      latestReviewScore: null,
      latestApprovalVerdict: null,
    };
  }

  const rawWatch = data.watch;
  if (!WATCH_ID_RE.test(rawWatch.id) || rawWatch.id === "." || rawWatch.id === "..") {
    return null;
  }
  if (rawWatch.projectId !== null && !isStrictIdentifier(rawWatch.projectId)) {
    return null;
  }
  if (rawWatch.workerThreadId !== null && !isStrictIdentifier(rawWatch.workerThreadId)) {
    return null;
  }
  if (hasLoneSurrogate(rawWatch.repo)) {
    return null;
  }
  const parsedRepo = parseRepoSlug(rawWatch.repo);
  if (!parsedRepo) {
    return null;
  }
  if (!Number.isSafeInteger(rawWatch.prNumber) || rawWatch.prNumber < 1) {
    return null;
  }

  let shortHeadSha: string | null = null;
  if (rawWatch.lastHeadSha !== null) {
    if (!GIT_OID_RE.test(rawWatch.lastHeadSha)) {
      return null;
    }
    shortHeadSha = rawWatch.lastHeadSha.slice(0, 7).toLowerCase();
  }

  const headBranch = sanitizeDisplayText(rawWatch.headBranch, MAX_BRANCH_CHARS);
  const baseBranch = sanitizeDisplayText(rawWatch.baseBranch, MAX_BRANCH_CHARS);
  const state = sanitizeDisplayText(rawWatch.state, MAX_STATE_CHARS);
  if (!headBranch || !baseBranch || !state) {
    return null;
  }

  const latestReviewVerdict =
    data.latestReviewVerdict === null
      ? null
      : sanitizeDisplayText(data.latestReviewVerdict, MAX_VERDICT_CHARS) || null;
  const latestApprovalVerdict =
    data.latestApprovalVerdict === null
      ? null
      : sanitizeDisplayText(data.latestApprovalVerdict, MAX_VERDICT_CHARS) || null;

  const latestReviewScore =
    data.latestReviewScore === null
      ? null
      : data.latestReviewScore === 0
        ? 0
        : data.latestReviewScore;

  return {
    watch: {
      id: rawWatch.id,
      projectId: rawWatch.projectId,
      workerThreadId: rawWatch.workerThreadId,
      repo: parsedRepo.slug,
      prNumber: rawWatch.prNumber,
      headBranch,
      baseBranch,
      state,
      shortHeadSha,
    },
    latestReviewVerdict,
    latestReviewScore,
    latestApprovalVerdict,
  };
}
