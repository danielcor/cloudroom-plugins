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

/** Aggregate verdict produced by a Triad multi-family review run. */
export type TriadReviewVerdict = "APPROVE" | "CHANGES" | "INCOMPLETE";

/** Categorized seat execution failure returned by a seat executor. */
export type TriadReviewErrorCategory =
  | "quota"
  | "auth"
  | "entitlement"
  | "unknown_model"
  | "timeout"
  | "other";

/** Resolved model/host execution route for a Triad review seat. */
export interface TriadReviewSeatRoute {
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

/** Final outcome recorded for a single Triad review seat. */
export interface TriadReviewSeatOutcome {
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
export interface TriadReviewSeatAttemptInput {
  reviewRunId: string;
  seatName: string;
  route: TriadReviewSeatRoute;
  attempt: 1 | 2;
  contextMode: SeatContextMode;
  headSha: string;
  prompt: string;
}

/** Normalized result produced by a seat executor for one review attempt. */
export interface TriadReviewSeatAttemptResult {
  ok: boolean;
  replyText: string | null;
  error: string | null;
  errorCategory?: TriadReviewErrorCategory;
  threadId: string | null;
  environmentId: string | null;
}

/** Async adapter executing a single review attempt for a resolved seat route. */
export type TriadReviewSeatExecutor = (
  input: TriadReviewSeatAttemptInput,
) => Promise<TriadReviewSeatAttemptResult>;

/** Parameters passed to the underlying single-seat retry runner. */
export interface TriadReviewSeatRunnerParams {
  reviewRunId: string;
  route: TriadReviewSeatRoute;
  fallbackRoute?: TriadReviewSeatRoute | null;
  headSha: string;
  baseBrief: string;
  allowCheckout: boolean;
  allowSolFormat?: boolean;
  executor: TriadReviewSeatExecutor;
}

/** Adapter running one seat route with optional fallback retry (matches `runSeatWithRetry`). */
export type TriadReviewSeatRunner = (
  params: TriadReviewSeatRunnerParams,
) => Promise<TriadReviewSeatOutcome>;

/** Input parameters for running a 3-family Triad PR review. */
export interface TriadReviewInput {
  reviewRunId: string;
  repoSlug: string;
  baseSha: string;
  headSha: string;
  intent: string;
  outOfScope?: string;
  checks?: string;
  diffText: string;
  seats: readonly TriadReviewSeatRoute[];
  fallbackPool?: readonly TriadReviewSeatRoute[];
  allowCheckout: boolean;
}

/** Structured verdict, valid-seat count, mean score, and merged findings returned by `runTriadReview`. */
export interface TriadReviewOutput {
  verdict: TriadReviewVerdict;
  validSeats: number;
  targetSeats: number;
  meanScore: number | null;
  seatOutcomes: TriadReviewSeatOutcome[];
  findings: MergedReviewFinding[];
}

const TARGET_TRIAD_SEATS = 3;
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

const DEFAULT_THROWN_ERROR = "Triad review seat runner threw an unexpected error.";
const MAX_SHORT_STRING_LEN = 256;
const MAX_ROUTES = 128;
const MAX_FINDINGS = 1_000;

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

function getSafeArrayLength(value: unknown, maxLen?: number): number | null {
  try {
    if (value === null || typeof value !== "object" || types.isProxy(value) || !Array.isArray(value)) {
      return null;
    }
    const len = value.length;
    if (
      typeof len !== "number" ||
      !Number.isSafeInteger(len) ||
      len < 0 ||
      (maxLen !== undefined && len > maxLen)
    ) {
      return null;
    }
    return len;
  } catch {
    return null;
  }
}

function readOwnArrayElement(
  arr: unknown[],
  index: number,
): { ok: true; value: unknown } | { ok: false } {
  try {
    const desc = Object.getOwnPropertyDescriptor(arr, String(index));
    if (!desc || !("value" in desc)) {
      return { ok: false };
    }
    return { ok: true, value: desc.value };
  } catch {
    return { ok: false };
  }
}

function snapshotSafeArray(
  value: unknown,
  maxLen: number,
): { ok: true; items: unknown[] } | { ok: false } {
  const len = getSafeArrayLength(value, maxLen);
  if (len === null) {
    return { ok: false };
  }

  const arr = value as unknown[];
  const items: unknown[] = [];
  for (let i = 0; i < len; i++) {
    const elem = readOwnArrayElement(arr, i);
    if (!elem.ok) {
      return { ok: false };
    }
    items.push(elem.value);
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

function validateAndCloneRoute(raw: unknown): TriadReviewSeatRoute | null {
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

  if (isCloudRead.value && hostId.value !== null && !isCloudHostId(hostId.value)) {
    return null;
  }

  const effectiveIsCloud =
    isCloudRead.value || hostId.value === null || isCloudHostId(hostId.value);
  const cloned: TriadReviewSeatRoute = {
    seatName,
    family,
    providerId,
    model,
    reasoningLevel,
    hostId: effectiveIsCloud ? null : hostId.value,
    isCloud: effectiveIsCloud,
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

function isSameRouteTarget(a: TriadReviewSeatRoute, b: TriadReviewSeatRoute): boolean {
  if (a.routeId !== undefined && b.routeId !== undefined && a.routeId === b.routeId) {
    return true;
  }
  return (
    toAsciiLower(a.providerId) === toAsciiLower(b.providerId) &&
    toAsciiLower(a.model) === toAsciiLower(b.model) &&
    toAsciiLower(a.reasoningLevel) === toAsciiLower(b.reasoningLevel) &&
    a.isCloud === b.isCloud &&
    a.hostId === b.hostId
  );
}

function areSeatsCompatible(a: TriadReviewSeatRoute, b: TriadReviewSeatRoute): boolean {
  return (
    toAsciiLower(a.family) !== toAsciiLower(b.family) &&
    a.seatName !== b.seatName &&
    !isSameRouteTarget(a, b)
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
  expected: TriadReviewSeatRoute,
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

function snapshotIdList(raw: unknown, maxEntries: number): string[] | null {
  const snap = snapshotSafeArray(raw, maxEntries);
  if (!snap.ok) return null;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of snap.items) {
    const clean = sanitizeSingleLineString(item, null);
    if (!clean || seen.has(clean)) return null;
    seen.add(clean);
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

function incompleteTriadOutput(seatOutcomes: TriadReviewSeatOutcome[] = []): TriadReviewOutput {
  return {
    verdict: "INCOMPLETE",
    validSeats: 0,
    targetSeats: TARGET_TRIAD_SEATS,
    meanScore: null,
    seatOutcomes,
    findings: [],
  };
}

function buildFailedSeatOutcome(
  primarySeat: TriadReviewSeatRoute,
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
): TriadReviewSeatOutcome {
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
  primarySeat: TriadReviewSeatRoute,
  fallbackRoute: TriadReviewSeatRoute | null,
  allowCheckout: boolean,
): TriadReviewSeatOutcome {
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

  const executedRoute =
    typeof familyRead.value === "string" &&
    typeof providerIdRead.value === "string" &&
    typeof modelRead.value === "string" &&
    typeof reasoningLevelRead.value === "string" &&
    (hostIdRead.value === null || typeof hostIdRead.value === "string")
      ? {
          family: familyRead.value,
          providerId: providerIdRead.value,
          model: modelRead.value,
          reasoningLevel: reasoningLevelRead.value,
          hostId: hostIdRead.value,
        }
      : null;

  const matchesPrimary =
    executedRoute !== null && matchesRouteIdentity(executedRoute, primarySeat);
  const matchesFallback =
    executedRoute !== null &&
    fallbackRoute !== null &&
    matchesRouteIdentity(executedRoute, fallbackRoute);

  const validAttemptCount =
    attemptsRead.value === 0 || attemptsRead.value === 1 || attemptsRead.value === 2
      ? attemptsRead.value
      : null;

  const snappedThreadIds =
    validAttemptCount !== null ? snapshotIdList(threadIdsRead.value, validAttemptCount) : null;
  const snappedEnvironmentIds =
    validAttemptCount !== null ? snapshotIdList(environmentIdsRead.value, validAttemptCount) : null;

  const hasValidAttribution =
    typeof seatNameRead.value === "string" &&
    seatNameRead.value === primarySeat.seatName &&
    executedRoute !== null &&
    snappedThreadIds !== null &&
    snappedEnvironmentIds !== null &&
    ((validAttemptCount === 0 || validAttemptCount === 1)
      ? matchesPrimary
      : validAttemptCount === 2 && (matchesPrimary || matchesFallback));

  const failNormalized = (reason: string): TriadReviewSeatOutcome =>
    hasValidAttribution && executedRoute !== null && typeof attemptsRead.value === "number"
      ? buildFailedSeatOutcome(primarySeat, reason, {
          family: executedRoute.family,
          providerId: executedRoute.providerId,
          model: executedRoute.model,
          reasoningLevel: executedRoute.reasoningLevel,
          hostId: executedRoute.hostId,
          attempts: attemptsRead.value,
          threadIds: snappedThreadIds!,
          environmentIds: snappedEnvironmentIds!,
        })
      : buildFailedSeatOutcome(primarySeat, reason);

  if (!okRead.value) {
    return failNormalized(
      hasValidAttribution
        ? sanitizeErrorText(errorRead.value, "Review seat failed.")
        : "Seat runner returned an invalid failure outcome.",
    );
  }

  if (errorRead.value !== null) {
    return failNormalized("Successful seat outcome must not include an error.");
  }

  if (typeof seatNameRead.value !== "string" || seatNameRead.value !== primarySeat.seatName) {
    return failNormalized("Seat outcome seatName did not match requested primary seat.");
  }
  const seatName = seatNameRead.value;

  if (executedRoute === null) {
    return failNormalized("Seat outcome route identity fields are invalid.");
  }

  if (attemptsRead.value !== 1 && attemptsRead.value !== 2) {
    return failNormalized("Successful seat outcome must report 1 or 2 attempts.");
  }

  const context = contextRead.value;
  if (context !== "checkout" && context !== "diff-only") {
    return failNormalized("Seat outcome missing valid execution context.");
  }

  const canPrimaryUseCheckout =
    allowCheckout && !primarySeat.isCloud && !isQoderProvider(primarySeat.providerId);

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

  const threadIds = snappedThreadIds;
  const environmentIds = snappedEnvironmentIds;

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
 * Run a hardened 3-family Triad PR review selecting up to three distinct-family seats and matching
 * distinct-family fallbacks, running them concurrently with fail-closed postcondition checks, and
 * canonically merging cross-seat findings.
 */
export async function runTriadReview(
  input: TriadReviewInput,
  executor: TriadReviewSeatExecutor,
  runSeat: TriadReviewSeatRunner,
): Promise<TriadReviewOutput> {
  if (
    input === null ||
    typeof input !== "object" ||
    types.isProxy(input) ||
    typeof executor !== "function" ||
    typeof runSeat !== "function"
  ) {
    return incompleteTriadOutput();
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
    return incompleteTriadOutput();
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
    return incompleteTriadOutput();
  }

  const seatsLen = getSafeArrayLength(seatsRead.value);
  if (seatsLen === null || seatsLen === 0) {
    return incompleteTriadOutput();
  }

  const seatsArr = seatsRead.value as unknown[];
  const pool: TriadReviewSeatRoute[] = [];
  let distinctSeats: TriadReviewSeatRoute[] = [];
  const primaryLimit = Math.min(seatsLen, MAX_ROUTES);

  for (let i = 0; i < primaryLimit; i++) {
    const elem = readOwnArrayElement(seatsArr, i);
    if (!elem.ok) {
      return incompleteTriadOutput();
    }
    const route = validateAndCloneRoute(elem.value);
    if (!route) {
      return incompleteTriadOutput();
    }

    let triple: TriadReviewSeatRoute[] | null = null;
    for (let a = 0; a < pool.length && triple === null; a++) {
      const seatA = pool[a]!;
      if (!areSeatsCompatible(seatA, route)) continue;
      for (let b = a + 1; b < pool.length; b++) {
        const seatB = pool[b]!;
        if (areSeatsCompatible(seatA, seatB) && areSeatsCompatible(seatB, route)) {
          triple = [seatA, seatB, route];
          break;
        }
      }
    }

    if (triple !== null) {
      distinctSeats = triple;
      break;
    }
    pool.push(route);
  }

  if (distinctSeats.length === 0) {
    let pair: TriadReviewSeatRoute[] | null = null;
    for (let a = 0; a < pool.length && pair === null; a++) {
      for (let b = a + 1; b < pool.length; b++) {
        if (areSeatsCompatible(pool[a]!, pool[b]!)) {
          pair = [pool[a]!, pool[b]!];
          break;
        }
      }
    }
    distinctSeats = pair ?? (pool.length > 0 ? [pool[0]!] : []);
  }

  if (distinctSeats.length === 0 || (distinctSeats.length < TARGET_TRIAD_SEATS && seatsLen > MAX_ROUTES)) {
    return incompleteTriadOutput();
  }

  const selectedFamilies = new Set(distinctSeats.map((s) => toAsciiLower(s.family)));
  const distinctFallbacks: TriadReviewSeatRoute[] = [];
  if (fallbackPoolRead.value !== undefined) {
    const fallbackLen = getSafeArrayLength(fallbackPoolRead.value);
    if (fallbackLen === null) {
      return incompleteTriadOutput();
    }
    const fallbackArr = fallbackPoolRead.value as unknown[];
    const seenFallbackFamilies = new Set<string>();
    const fallbackLimit = Math.min(fallbackLen, MAX_ROUTES);
    for (let i = 0; i < fallbackLimit && distinctFallbacks.length < distinctSeats.length; i++) {
      const elem = readOwnArrayElement(fallbackArr, i);
      if (!elem.ok) {
        return incompleteTriadOutput();
      }
      const candidate = validateAndCloneRoute(elem.value);
      if (!candidate) {
        return incompleteTriadOutput();
      }
      const candFam = toAsciiLower(candidate.family);
      if (selectedFamilies.has(candFam) || seenFallbackFamilies.has(candFam)) {
        continue;
      }
      if (
        distinctSeats.some((s) => isSameRouteTarget(candidate, s)) ||
        distinctFallbacks.some((fb) => isSameRouteTarget(candidate, fb))
      ) {
        continue;
      }
      seenFallbackFamilies.add(candFam);
      distinctFallbacks.push(candidate);
    }
    if (distinctFallbacks.length < distinctSeats.length && fallbackLen > MAX_ROUTES) {
      return incompleteTriadOutput();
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

  const seatOutcomes = await Promise.all(
    distinctSeats.map(async (route, idx): Promise<TriadReviewSeatOutcome> => {
      const assignedFallback = distinctFallbacks[idx] ?? null;
      let rawOutcome: unknown;
      try {
        rawOutcome = await runSeat({
          reviewRunId,
          route: { ...route },
          fallbackRoute: assignedFallback ? { ...assignedFallback } : null,
          headSha,
          baseBrief,
          allowCheckout,
          allowSolFormat: false,
          executor,
        });
      } catch (err) {
        return buildFailedSeatOutcome(route, formatSafeThrownError(err));
      }
      return validateAndNormalizeSeatOutcome(
        rawOutcome,
        route,
        assignedFallback,
        allowCheckout,
      );
    }),
  );

  const valid = seatOutcomes.filter((s) => s.ok);
  const validFamilies = new Set(valid.map((s) => toAsciiLower(s.family)));
  const meanScore =
    valid.length > 0
      ? Math.round((valid.reduce((acc, s) => acc + s.score!, 0) / valid.length) * 100) / 100
      : null;
  const findings = mergeSeatFindings(valid);

  const verdict: TriadReviewVerdict =
    findings.length > 0
      ? "CHANGES"
      : valid.length < TARGET_TRIAD_SEATS || validFamilies.size < TARGET_TRIAD_SEATS
        ? "INCOMPLETE"
        : "APPROVE";

  return {
    verdict,
    validSeats: valid.length,
    targetSeats: TARGET_TRIAD_SEATS,
    meanScore,
    seatOutcomes,
    findings,
  };
}
