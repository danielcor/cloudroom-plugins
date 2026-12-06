import { isAbsolute, posix } from "node:path";
import { types } from "node:util";
import { parseRepoSlug } from "../github/repo-slug.js";
import { stripInvisible } from "../safety/invisible.js";
import {
  buildReviewBrief,
  type FindingSeverity,
  type ParsedReviewFinding,
  type SeatContextMode,
} from "./briefs-parser.js";
import { mergeSeatFindings, type MergedReviewFinding } from "./merge.js";

/** Aggregate verdict produced by a single-seat review run. */
export type ReviewVerdict = "APPROVE" | "CHANGES" | "INCOMPLETE";

/** Categorized seat execution failure returned by a seat executor. */
export type SingleReviewErrorCategory =
  | "quota"
  | "auth"
  | "entitlement"
  | "unknown_model"
  | "timeout"
  | "other";

/** Resolved model/host execution route for a review seat. */
export interface SingleReviewSeatRoute {
  seatName: string;
  family: string;
  providerId: string;
  model: string;
  reasoningLevel: string;
  hostId: string | null;
  isCloud: boolean;
  routeId?: string;
  source: "dispatch" | "fallback" | "override";
}

/** Final outcome recorded for a single review seat. */
export interface SingleReviewSeatOutcome {
  seatName: string;
  family: string;
  providerId: string;
  model: string;
  reasoningLevel: string;
  hostId: string | null;
  context: SeatContextMode | null;
  ok: boolean;
  attempts: number;
  verdict: "APPROVE" | "CHANGES" | null;
  score: number | null;
  findings: ParsedReviewFinding[];
  error: string | null;
  threadIds: string[];
  environmentIds: string[];
}

/** Input delivered to a seat executor for one review attempt. */
export interface SingleReviewSeatAttemptInput {
  reviewRunId: string;
  seatName: string;
  route: SingleReviewSeatRoute;
  attempt: 1 | 2;
  contextMode: SeatContextMode;
  headSha: string;
  prompt: string;
}

/** Normalized result produced by a seat executor for one review attempt. */
export interface SingleReviewSeatAttemptResult {
  ok: boolean;
  replyText: string | null;
  error: string | null;
  errorCategory?: SingleReviewErrorCategory;
  threadId: string | null;
  environmentId: string | null;
}

/** Async adapter executing a single review attempt for a resolved seat route. */
export type SingleReviewSeatExecutor = (
  input: SingleReviewSeatAttemptInput,
) => Promise<SingleReviewSeatAttemptResult>;

/** Parameters passed to the underlying single-seat retry runner. */
export interface SingleReviewSeatRunnerParams {
  reviewRunId: string;
  route: SingleReviewSeatRoute;
  fallbackRoute?: SingleReviewSeatRoute | null;
  headSha: string;
  baseBrief: string;
  allowCheckout: boolean;
  allowSolFormat?: boolean;
  executor: SingleReviewSeatExecutor;
}

/** Adapter running one seat route with optional fallback retry (matches `runSeatWithRetry`). */
export type SingleReviewSeatRunner = (
  params: SingleReviewSeatRunnerParams,
) => Promise<SingleReviewSeatOutcome>;

/** Input parameters for running a single-seat PR review. */
export interface SingleReviewInput {
  reviewRunId: string;
  repoSlug: string;
  baseSha: string;
  headSha: string;
  intent: string;
  outOfScope?: string;
  checks?: string;
  diffText: string;
  seats: readonly SingleReviewSeatRoute[];
  fallbackPool?: readonly SingleReviewSeatRoute[];
  allowCheckout: boolean;
}

/** Structured verdict and normalized seat telemetry returned by `runSingleReview`. */
export interface SingleReviewOutput {
  verdict: ReviewVerdict;
  validSeats: number;
  targetSeats: number;
  meanScore: number | null;
  seatOutcomes: SingleReviewSeatOutcome[];
  findings: MergedReviewFinding[];
}

const GIT_OID_RE = /^(?:[0-9a-fA-F]{40}|[0-9a-fA-F]{64})$/u;
const SINGLE_LINE_CTRL_RE = /[\x00-\x1F\x7F-\x9F\u2028\u2029]/u;
const META_DISALLOWED_CTRL_RE = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F-\x9F]/u;
const VALID_SEVERITIES: ReadonlySet<FindingSeverity> = new Set([
  "BLOCKER",
  "MAJOR",
  "MINOR",
  "NIT",
]);
const SEVERITY_RANK: Record<FindingSeverity, number> = {
  BLOCKER: 4,
  MAJOR: 3,
  MINOR: 2,
  NIT: 1,
};

const DEFAULT_THROWN_ERROR = "Single review seat runner threw an unexpected error.";
const MAX_SHORT_STRING_LEN = 256;
const MAX_ROUTES = 128;
const MAX_FINDINGS = 1_000;
const MAX_IDS = 128;

function hasLoneSurrogate(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) return true;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function toAsciiLower(value: string): string {
  return value.replace(/[A-Z]/gu, (ch) => String.fromCharCode(ch.charCodeAt(0) + 32));
}

function readDataPropNoGetter(
  obj: object,
  key: string,
): { ok: true; value: unknown } | { ok: false } {
  try {
    let cur: object | null = obj;
    for (let depth = 0; cur !== null && depth < 16; depth += 1) {
      if (types.isProxy(cur)) {
        return { ok: false };
      }
      const desc = Object.getOwnPropertyDescriptor(cur, key);
      if (desc !== undefined) {
        if (!("value" in desc)) {
          return { ok: false };
        }
        return { ok: true, value: desc.value };
      }
      cur = Object.getPrototypeOf(cur);
    }
    return cur === null ? { ok: true, value: undefined } : { ok: false };
  } catch {
    return { ok: false };
  }
}

function snapshotSafeArray(
  value: unknown,
  maxLen: number,
): { ok: true; items: unknown[] } | { ok: false } {
  let len: number;
  try {
    if (value === null || typeof value !== "object" || types.isProxy(value) || !Array.isArray(value)) {
      return { ok: false };
    }
    len = value.length;
    if (typeof len !== "number" || !Number.isSafeInteger(len) || len < 0 || len > maxLen) {
      return { ok: false };
    }
  } catch {
    return { ok: false };
  }

  const arr = value as unknown[];
  const items: unknown[] = [];
  for (let i = 0; i < len; i++) {
    try {
      const desc = Object.getOwnPropertyDescriptor(arr, String(i));
      if (!desc || !("value" in desc)) {
        return { ok: false };
      }
      items.push(desc.value);
    } catch {
      return { ok: false };
    }
  }
  return { ok: true, items };
}

function sanitizeSingleLineString(
  raw: unknown,
  maxLen: number | null = MAX_SHORT_STRING_LEN,
): string | null {
  if (
    typeof raw !== "string" ||
    hasLoneSurrogate(raw) ||
    SINGLE_LINE_CTRL_RE.test(raw) ||
    stripInvisible(raw) !== raw
  ) {
    return null;
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0 || (maxLen !== null && trimmed.length > maxLen)) {
    return null;
  }
  return trimmed;
}

function sanitizeOptionalMetadataText(
  raw: unknown,
): { ok: true; value: string | undefined } | { ok: false } {
  if (raw === undefined) {
    return { ok: true, value: undefined };
  }
  if (
    typeof raw !== "string" ||
    hasLoneSurrogate(raw) ||
    META_DISALLOWED_CTRL_RE.test(raw) ||
    stripInvisible(raw) !== raw
  ) {
    return { ok: false };
  }
  const collapsed = raw.replace(/[\r\n\t\u2028\u2029]+/gu, " ").trim();
  return { ok: true, value: collapsed.length > 0 ? collapsed : undefined };
}

function sanitizeOptionalHostId(raw: unknown): { ok: true; value: string | null } | { ok: false } {
  if (raw === null) {
    return { ok: true, value: null };
  }
  if (
    typeof raw !== "string" ||
    hasLoneSurrogate(raw) ||
    SINGLE_LINE_CTRL_RE.test(raw) ||
    stripInvisible(raw) !== raw
  ) {
    return { ok: false };
  }
  const trimmed = raw.trim();
  if (trimmed.length > MAX_SHORT_STRING_LEN) {
    return { ok: false };
  }
  return { ok: true, value: trimmed.length > 0 ? trimmed : null };
}

function validateAndCloneRoute(raw: unknown): SingleReviewSeatRoute | null {
  if (raw === null || typeof raw !== "object" || types.isProxy(raw)) {
    return null;
  }

  const seatNameRead = readDataPropNoGetter(raw, "seatName");
  const familyRead = readDataPropNoGetter(raw, "family");
  const providerIdRead = readDataPropNoGetter(raw, "providerId");
  const modelRead = readDataPropNoGetter(raw, "model");
  const reasoningLevelRead = readDataPropNoGetter(raw, "reasoningLevel");
  const hostIdRead = readDataPropNoGetter(raw, "hostId");
  const isCloudRead = readDataPropNoGetter(raw, "isCloud");
  const routeIdRead = readDataPropNoGetter(raw, "routeId");
  const sourceRead = readDataPropNoGetter(raw, "source");

  if (
    !seatNameRead.ok ||
    !familyRead.ok ||
    !providerIdRead.ok ||
    !modelRead.ok ||
    !reasoningLevelRead.ok ||
    !hostIdRead.ok ||
    !isCloudRead.ok ||
    !routeIdRead.ok ||
    !sourceRead.ok
  ) {
    return null;
  }

  const seatName = sanitizeSingleLineString(seatNameRead.value);
  const family = sanitizeSingleLineString(familyRead.value);
  const providerId = sanitizeSingleLineString(providerIdRead.value);
  const model = sanitizeSingleLineString(modelRead.value);
  const reasoningLevel = sanitizeSingleLineString(reasoningLevelRead.value);
  const hostId = sanitizeOptionalHostId(hostIdRead.value);

  if (
    !seatName ||
    !family ||
    !providerId ||
    !model ||
    !reasoningLevel ||
    !hostId.ok ||
    typeof isCloudRead.value !== "boolean" ||
    (sourceRead.value !== "dispatch" &&
      sourceRead.value !== "fallback" &&
      sourceRead.value !== "override")
  ) {
    return null;
  }

  const cloned: SingleReviewSeatRoute = {
    seatName,
    family,
    providerId,
    model,
    reasoningLevel,
    hostId: hostId.value,
    isCloud: isCloudRead.value,
    source: sourceRead.value,
  };

  if (routeIdRead.value !== undefined) {
    if (typeof routeIdRead.value !== "string") {
      return null;
    }
    if (routeIdRead.value.trim().length > 0) {
      const cleanRouteId = sanitizeSingleLineString(routeIdRead.value);
      if (!cleanRouteId) {
        return null;
      }
      cloned.routeId = cleanRouteId;
    } else if (
      hasLoneSurrogate(routeIdRead.value) ||
      SINGLE_LINE_CTRL_RE.test(routeIdRead.value) ||
      stripInvisible(routeIdRead.value) !== routeIdRead.value
    ) {
      return null;
    }
  }

  return cloned;
}

function isCloudHostId(hostId: string | null | undefined): boolean {
  return typeof hostId === "string" && toAsciiLower(hostId.trim()) === "cloud";
}

function isQoderProvider(providerId: string): boolean {
  return toAsciiLower(providerId.trim()) === "qoder";
}

function canonicalHostTarget(route: SingleReviewSeatRoute): {
  isCloud: boolean;
  hostId: string | null;
} {
  if (route.isCloud || isCloudHostId(route.hostId)) {
    return { isCloud: true, hostId: null };
  }
  return { isCloud: false, hostId: route.hostId };
}

function isSameRouteTarget(a: SingleReviewSeatRoute, b: SingleReviewSeatRoute): boolean {
  if (a.routeId !== undefined && b.routeId !== undefined && a.routeId === b.routeId) {
    return true;
  }
  const hostA = canonicalHostTarget(a);
  const hostB = canonicalHostTarget(b);
  return (
    toAsciiLower(a.providerId) === toAsciiLower(b.providerId) &&
    toAsciiLower(a.model) === toAsciiLower(b.model) &&
    toAsciiLower(a.reasoningLevel) === toAsciiLower(b.reasoningLevel) &&
    hostA.isCloud === hostB.isCloud &&
    hostA.hostId === hostB.hostId
  );
}

function matchesRouteIdentity(
  outcomeRoute: {
    family: string;
    providerId: string;
    model: string;
    reasoningLevel: string;
    hostId: string | null;
  },
  expected: SingleReviewSeatRoute,
): boolean {
  return (
    outcomeRoute.family === expected.family &&
    outcomeRoute.providerId === expected.providerId &&
    outcomeRoute.model === expected.model &&
    outcomeRoute.reasoningLevel === expected.reasoningLevel &&
    outcomeRoute.hostId === expected.hostId
  );
}

/** Case-preserving repository path canonicalization matching `briefs-parser.ts`. */
function canonicalizeRepoPath(filePath: string): string {
  const clean = stripInvisible(filePath).replace(/^(?:\.\/)+/u, "");
  return posix.normalize(clean).replace(/^\/+/u, "");
}

function isValidRelativeFindingPath(file: unknown): file is string {
  if (
    typeof file !== "string" ||
    !file ||
    hasLoneSurrogate(file) ||
    SINGLE_LINE_CTRL_RE.test(file) ||
    stripInvisible(file) !== file ||
    file.startsWith("/") ||
    file.startsWith("\\") ||
    isAbsolute(file) ||
    posix.isAbsolute(file)
  ) {
    return false;
  }
  if (file.endsWith("/") || file.endsWith("/.")) return false;
  if (file === "." || file === ".." || /(?:^|[\\/])\.\.(?:[\\/]|$)/u.test(file)) {
    return false;
  }
  const canonical = canonicalizeRepoPath(file);
  if (
    !canonical ||
    canonical === "." ||
    canonical === ".." ||
    canonical.startsWith("../") ||
    canonical.startsWith("/") ||
    canonical.startsWith("\\") ||
    canonical.endsWith("/") ||
    /^[A-Za-z]:[\\/]/u.test(canonical)
  ) {
    return false;
  }
  return true;
}

function validateFinding(raw: unknown): ParsedReviewFinding | null {
  if (raw === null || typeof raw !== "object" || types.isProxy(raw)) {
    return null;
  }
  const idRead = readDataPropNoGetter(raw, "id");
  const severityRead = readDataPropNoGetter(raw, "severity");
  const fileRead = readDataPropNoGetter(raw, "file");
  const lineRead = readDataPropNoGetter(raw, "line");
  const claimRead = readDataPropNoGetter(raw, "claim");
  const evidenceRead = readDataPropNoGetter(raw, "evidence");
  const fixRead = readDataPropNoGetter(raw, "fix");

  if (
    !idRead.ok ||
    !severityRead.ok ||
    !fileRead.ok ||
    !lineRead.ok ||
    !claimRead.ok ||
    !evidenceRead.ok ||
    !fixRead.ok
  ) {
    return null;
  }

  const id = sanitizeSingleLineString(idRead.value, null);
  const severity = severityRead.value;
  // Preserve parser finding path bytes verbatim (e.g. valid trailing spaces) instead of trimming.
  const file = isValidRelativeFindingPath(fileRead.value) ? fileRead.value : null;
  const line = lineRead.value;
  const claim = sanitizeSingleLineString(claimRead.value, null);
  const evidence = sanitizeSingleLineString(evidenceRead.value, null);
  const fix = sanitizeSingleLineString(fixRead.value, null);

  if (
    !id ||
    typeof severity !== "string" ||
    !VALID_SEVERITIES.has(severity as FindingSeverity) ||
    file === null ||
    (line !== null && (typeof line !== "number" || !Number.isSafeInteger(line) || line < 1)) ||
    !claim ||
    !evidence ||
    !fix
  ) {
    return null;
  }

  return {
    id,
    severity: severity as FindingSeverity,
    file,
    line,
    claim,
    evidence,
    fix,
  };
}

function snapshotIdList(raw: unknown): string[] | null {
  const snap = snapshotSafeArray(raw, MAX_IDS);
  if (!snap.ok) return null;
  const out: string[] = [];
  for (const item of snap.items) {
    const clean = sanitizeSingleLineString(item, null);
    if (!clean) return null;
    out.push(clean);
  }
  return out;
}

function sanitizeErrorText(raw: unknown, fallback: string): string {
  if (typeof raw !== "string" || hasLoneSurrogate(raw) || stripInvisible(raw) !== raw) {
    return fallback;
  }
  const clean = raw.replace(/[\x00-\x1F\x7F-\x9F\u2028\u2029]+/gu, " ").trim();
  return clean.length > 0 ? clean : fallback;
}

function formatSafeThrownError(err: unknown): string {
  if (typeof err === "string") {
    return sanitizeErrorText(err, DEFAULT_THROWN_ERROR);
  }
  if (err !== null && typeof err === "object" && !types.isProxy(err)) {
    const msgRead = readDataPropNoGetter(err, "message");
    if (msgRead.ok && typeof msgRead.value === "string") {
      return sanitizeErrorText(msgRead.value, DEFAULT_THROWN_ERROR);
    }
  }
  return DEFAULT_THROWN_ERROR;
}

function incompleteOutput(seatOutcomes: SingleReviewSeatOutcome[] = []): SingleReviewOutput {
  return {
    verdict: "INCOMPLETE",
    validSeats: 0,
    targetSeats: 1,
    meanScore: null,
    seatOutcomes,
    findings: [],
  };
}

function buildFailedSeatOutcome(
  primarySeat: SingleReviewSeatRoute,
  error: string,
  overrides: {
    family?: string;
    providerId?: string;
    model?: string;
    reasoningLevel?: string;
    hostId?: string | null;
    attempts?: number;
    threadIds?: string[];
    environmentIds?: string[];
  } = {},
): SingleReviewSeatOutcome {
  return {
    seatName: primarySeat.seatName,
    family: overrides.family ?? primarySeat.family,
    providerId: overrides.providerId ?? primarySeat.providerId,
    model: overrides.model ?? primarySeat.model,
    reasoningLevel: overrides.reasoningLevel ?? primarySeat.reasoningLevel,
    hostId: overrides.hostId !== undefined ? overrides.hostId : primarySeat.hostId,
    context: null,
    ok: false,
    attempts: overrides.attempts ?? 0,
    verdict: null,
    score: null,
    findings: [],
    error,
    threadIds: overrides.threadIds ?? [],
    environmentIds: overrides.environmentIds ?? [],
  };
}

function isValidScoreForVerdict(
  verdict: "APPROVE" | "CHANGES",
  score: number,
  findings: readonly ParsedReviewFinding[],
): boolean {
  if (verdict === "APPROVE") {
    return findings.length === 0 && score === 10;
  }
  if (findings.length === 0) {
    return false;
  }
  let maxRank = 0;
  for (const finding of findings) {
    const rank = SEVERITY_RANK[finding.severity];
    if (rank > maxRank) maxRank = rank;
  }
  if (maxRank === 4) {
    return score >= 0 && score <= 4;
  }
  if (maxRank === 3) {
    return score >= 5 && score <= 7;
  }
  return score >= 8 && score <= 9;
}

function validateAndNormalizeSeatOutcome(
  rawOutcome: unknown,
  primarySeat: SingleReviewSeatRoute,
  fallbackRoute: SingleReviewSeatRoute | null,
  allowCheckout: boolean,
): SingleReviewSeatOutcome {
  if (rawOutcome === null || typeof rawOutcome !== "object" || types.isProxy(rawOutcome)) {
    return buildFailedSeatOutcome(primarySeat, "Seat runner returned a malformed outcome.");
  }

  const okRead = readDataPropNoGetter(rawOutcome, "ok");
  const seatNameRead = readDataPropNoGetter(rawOutcome, "seatName");
  const familyRead = readDataPropNoGetter(rawOutcome, "family");
  const providerIdRead = readDataPropNoGetter(rawOutcome, "providerId");
  const modelRead = readDataPropNoGetter(rawOutcome, "model");
  const reasoningLevelRead = readDataPropNoGetter(rawOutcome, "reasoningLevel");
  const hostIdRead = readDataPropNoGetter(rawOutcome, "hostId");
  const contextRead = readDataPropNoGetter(rawOutcome, "context");
  const attemptsRead = readDataPropNoGetter(rawOutcome, "attempts");
  const verdictRead = readDataPropNoGetter(rawOutcome, "verdict");
  const scoreRead = readDataPropNoGetter(rawOutcome, "score");
  const findingsRead = readDataPropNoGetter(rawOutcome, "findings");
  const errorRead = readDataPropNoGetter(rawOutcome, "error");
  const threadIdsRead = readDataPropNoGetter(rawOutcome, "threadIds");
  const environmentIdsRead = readDataPropNoGetter(rawOutcome, "environmentIds");

  if (
    !okRead.ok ||
    !seatNameRead.ok ||
    !familyRead.ok ||
    !providerIdRead.ok ||
    !modelRead.ok ||
    !reasoningLevelRead.ok ||
    !hostIdRead.ok ||
    !contextRead.ok ||
    !attemptsRead.ok ||
    !verdictRead.ok ||
    !scoreRead.ok ||
    !findingsRead.ok ||
    !errorRead.ok ||
    !threadIdsRead.ok ||
    !environmentIdsRead.ok ||
    typeof okRead.value !== "boolean"
  ) {
    return buildFailedSeatOutcome(primarySeat, "Seat runner outcome omitted required fields.");
  }

  const family = sanitizeSingleLineString(familyRead.value, null) ?? undefined;
  const providerId = sanitizeSingleLineString(providerIdRead.value, null) ?? undefined;
  const model = sanitizeSingleLineString(modelRead.value, null) ?? undefined;
  const reasoningLevel = sanitizeSingleLineString(reasoningLevelRead.value, null) ?? undefined;
  const hostIdRes = sanitizeOptionalHostId(hostIdRead.value);
  const attempts =
    typeof attemptsRead.value === "number" &&
    Number.isSafeInteger(attemptsRead.value) &&
    attemptsRead.value >= 0
      ? attemptsRead.value
      : 0;
  const snappedThreadIds = snapshotIdList(threadIdsRead.value);
  const snappedEnvironmentIds = snapshotIdList(environmentIdsRead.value);
  const threadIds = snappedThreadIds ?? [];
  const environmentIds = snappedEnvironmentIds ?? [];

  const failNormalized = (reason: string): SingleReviewSeatOutcome =>
    buildFailedSeatOutcome(primarySeat, reason, {
      family,
      providerId,
      model,
      reasoningLevel,
      hostId: hostIdRes.ok ? hostIdRes.value : primarySeat.hostId,
      attempts,
      threadIds,
      environmentIds,
    });

  if (!okRead.value) {
    return failNormalized(sanitizeErrorText(errorRead.value, "Review seat failed."));
  }

  if (errorRead.value !== null) {
    return failNormalized("Successful seat outcome must not include an error.");
  }

  if (typeof seatNameRead.value !== "string" || seatNameRead.value !== primarySeat.seatName) {
    return failNormalized("Seat outcome seatName did not match requested primary seat.");
  }
  const seatName = seatNameRead.value;

  if (
    typeof familyRead.value !== "string" ||
    typeof providerIdRead.value !== "string" ||
    typeof modelRead.value !== "string" ||
    typeof reasoningLevelRead.value !== "string" ||
    (hostIdRead.value !== null && typeof hostIdRead.value !== "string")
  ) {
    return failNormalized("Seat outcome route identity fields are invalid.");
  }

  const executedRoute = {
    family: familyRead.value,
    providerId: providerIdRead.value,
    model: modelRead.value,
    reasoningLevel: reasoningLevelRead.value,
    hostId: hostIdRead.value,
  };
  const matchesPrimary = matchesRouteIdentity(executedRoute, primarySeat);
  const matchesFallback =
    fallbackRoute !== null && matchesRouteIdentity(executedRoute, fallbackRoute);

  if (attemptsRead.value !== 1 && attemptsRead.value !== 2) {
    return failNormalized("Successful seat outcome must report 1 or 2 attempts.");
  }

  const context = contextRead.value;
  if (context !== "checkout" && context !== "diff-only") {
    return failNormalized("Seat outcome missing valid execution context.");
  }

  const canPrimaryUseCheckout =
    allowCheckout &&
    primarySeat.isCloud === false &&
    !isCloudHostId(primarySeat.hostId) &&
    !isQoderProvider(primarySeat.providerId);

  if (attemptsRead.value === 1) {
    if (!matchesPrimary) {
      return failNormalized("Attempt 1 success must match the primary seat route.");
    }
    if (context !== "diff-only" && !(canPrimaryUseCheckout && context === "checkout")) {
      return failNormalized("Seat outcome reported disallowed execution context.");
    }
  } else {
    if (!matchesPrimary && !matchesFallback) {
      return failNormalized("Seat outcome route identity did not match primary or fallback route.");
    }
    if (context !== "diff-only") {
      return failNormalized("Retry attempt 2 must use diff-only context.");
    }
  }

  const verdict = verdictRead.value;
  if (verdict !== "APPROVE" && verdict !== "CHANGES") {
    return failNormalized("Seat outcome missing valid APPROVE or CHANGES verdict.");
  }

  const score = scoreRead.value;
  if (typeof score !== "number" || !Number.isSafeInteger(score) || score < 0 || score > 10) {
    return failNormalized("Seat outcome missing valid integer score (0-10).");
  }

  if (snappedThreadIds === null || snappedEnvironmentIds === null) {
    return failNormalized("Seat outcome contains malformed thread or environment IDs.");
  }

  const findingsSnap = snapshotSafeArray(findingsRead.value, MAX_FINDINGS);
  if (!findingsSnap.ok) {
    return failNormalized("Seat outcome contains a malformed findings list.");
  }
  const validatedFindings: ParsedReviewFinding[] = [];
  for (const item of findingsSnap.items) {
    const validated = validateFinding(item);
    if (!validated) {
      return failNormalized("Seat outcome contains an invalid finding entry.");
    }
    validatedFindings.push(validated);
  }

  if (!isValidScoreForVerdict(verdict, score, validatedFindings)) {
    return failNormalized("Seat outcome verdict, findings, and score band are inconsistent.");
  }

  return {
    seatName,
    family: executedRoute.family,
    providerId: executedRoute.providerId,
    model: executedRoute.model,
    reasoningLevel: executedRoute.reasoningLevel,
    hostId: executedRoute.hostId,
    context,
    ok: true,
    attempts: attemptsRead.value,
    verdict,
    score,
    findings: validatedFindings,
    error: null,
    threadIds,
    environmentIds,
  };
}

/**
 * Run a hardened single-seat review orchestrating brief construction, single-seat execution with
 * bounded distinct fallback selection, fail-closed postcondition checks, and canonical finding merge.
 */
export async function runSingleReview(
  input: SingleReviewInput,
  executor: SingleReviewSeatExecutor,
  runSeat: SingleReviewSeatRunner,
): Promise<SingleReviewOutput> {
  if (
    input === null ||
    typeof input !== "object" ||
    types.isProxy(input) ||
    typeof executor !== "function" ||
    typeof runSeat !== "function"
  ) {
    return incompleteOutput();
  }

  const reviewRunIdRead = readDataPropNoGetter(input, "reviewRunId");
  const repoSlugRead = readDataPropNoGetter(input, "repoSlug");
  const baseShaRead = readDataPropNoGetter(input, "baseSha");
  const headShaRead = readDataPropNoGetter(input, "headSha");
  const intentRead = readDataPropNoGetter(input, "intent");
  const outOfScopeRead = readDataPropNoGetter(input, "outOfScope");
  const checksRead = readDataPropNoGetter(input, "checks");
  const diffTextRead = readDataPropNoGetter(input, "diffText");
  const seatsRead = readDataPropNoGetter(input, "seats");
  const fallbackPoolRead = readDataPropNoGetter(input, "fallbackPool");
  const allowCheckoutRead = readDataPropNoGetter(input, "allowCheckout");

  if (
    !reviewRunIdRead.ok ||
    !repoSlugRead.ok ||
    !baseShaRead.ok ||
    !headShaRead.ok ||
    !intentRead.ok ||
    !outOfScopeRead.ok ||
    !checksRead.ok ||
    !diffTextRead.ok ||
    !seatsRead.ok ||
    !fallbackPoolRead.ok ||
    !allowCheckoutRead.ok
  ) {
    return incompleteOutput();
  }

  const reviewRunId = sanitizeSingleLineString(reviewRunIdRead.value);
  const parsedRepo =
    typeof repoSlugRead.value === "string" ? parseRepoSlug(repoSlugRead.value) : null;
  const baseSha =
    typeof baseShaRead.value === "string" && GIT_OID_RE.test(baseShaRead.value)
      ? baseShaRead.value
      : null;
  const headSha =
    typeof headShaRead.value === "string" && GIT_OID_RE.test(headShaRead.value)
      ? headShaRead.value
      : null;
  const intent = sanitizeSingleLineString(intentRead.value, null);
  const outOfScopeRes = sanitizeOptionalMetadataText(outOfScopeRead.value);
  const checksRes = sanitizeOptionalMetadataText(checksRead.value);
  const diffText =
    typeof diffTextRead.value === "string" && !hasLoneSurrogate(diffTextRead.value)
      ? diffTextRead.value
      : null;
  const allowCheckout = allowCheckoutRead.value;

  if (
    !reviewRunId ||
    !parsedRepo ||
    !baseSha ||
    !headSha ||
    !intent ||
    !outOfScopeRes.ok ||
    !checksRes.ok ||
    diffText === null ||
    typeof allowCheckout !== "boolean"
  ) {
    return incompleteOutput();
  }

  const seatsSnap = snapshotSafeArray(seatsRead.value, MAX_ROUTES);
  if (!seatsSnap.ok || seatsSnap.items.length === 0) {
    return incompleteOutput();
  }

  const seats: SingleReviewSeatRoute[] = [];
  for (const item of seatsSnap.items) {
    const route = validateAndCloneRoute(item);
    if (!route) {
      return incompleteOutput();
    }
    seats.push(route);
  }
  const primarySeat = seats[0]!;

  let fallbackRoute: SingleReviewSeatRoute | null = null;
  if (fallbackPoolRead.value !== undefined) {
    const fallbackSnap = snapshotSafeArray(fallbackPoolRead.value, MAX_ROUTES);
    if (!fallbackSnap.ok) {
      return incompleteOutput();
    }
    for (const item of fallbackSnap.items) {
      const candidate = validateAndCloneRoute(item);
      if (!candidate) {
        return incompleteOutput();
      }
      if (!fallbackRoute && !isSameRouteTarget(candidate, primarySeat)) {
        fallbackRoute = candidate;
      }
    }
  }

  const baseBrief = buildReviewBrief({
    repoSlug: parsedRepo.slug,
    baseSha,
    headSha,
    intent,
    outOfScope: outOfScopeRes.value,
    checks: checksRes.value,
    diffText,
  });

  let rawOutcome: unknown;
  try {
    rawOutcome = await runSeat({
      reviewRunId,
      route: { ...primarySeat },
      fallbackRoute: fallbackRoute ? { ...fallbackRoute } : null,
      headSha,
      baseBrief,
      allowCheckout,
      allowSolFormat: false,
      executor,
    });
  } catch (err) {
    return incompleteOutput([buildFailedSeatOutcome(primarySeat, formatSafeThrownError(err))]);
  }

  const normalizedOutcome = validateAndNormalizeSeatOutcome(
    rawOutcome,
    primarySeat,
    fallbackRoute,
    allowCheckout,
  );
  if (!normalizedOutcome.ok || normalizedOutcome.verdict === null) {
    return incompleteOutput([normalizedOutcome]);
  }

  const findings = mergeSeatFindings([normalizedOutcome]);
  return {
    verdict: normalizedOutcome.verdict,
    validSeats: 1,
    targetSeats: 1,
    meanScore: normalizedOutcome.score,
    seatOutcomes: [normalizedOutcome],
    findings,
  };
}
