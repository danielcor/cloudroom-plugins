import {
  buildToolFreeBrief,
  parseReviewReply,
  type ParsedReviewFinding,
  type SeatContextMode,
} from "./briefs-parser.js";

/** Resolved model/host execution route for a single review seat. */
export interface ReviewSeatRoute {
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

/** Final outcome recorded for a review seat after up to two execution attempts. */
export interface SeatOutcome {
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

/** Categorized seat execution failure returned by a seat executor. */
export type SeatErrorCategory =
  | "quota"
  | "auth"
  | "entitlement"
  | "unknown_model"
  | "timeout"
  | "other";

/** Input delivered to a seat executor for one review attempt. */
export interface SeatExecutionInput {
  reviewRunId: string;
  seatName: string;
  route: ReviewSeatRoute;
  attempt: 1 | 2;
  contextMode: SeatContextMode;
  headSha: string;
  prompt: string;
}

/** Normalized result produced by a seat executor for one review attempt. */
export interface SeatExecutionResult {
  ok: boolean;
  replyText: string | null;
  error: string | null;
  errorCategory?: SeatErrorCategory;
  threadId: string | null;
  environmentId: string | null;
}

/** Async adapter executing a single review attempt for a resolved seat route. */
export type SeatExecutor = (input: SeatExecutionInput) => Promise<SeatExecutionResult>;

/** Parameters controlling single-seat execution and bounded single retry. */
export interface RunSeatWithRetryInput {
  reviewRunId: string;
  route: ReviewSeatRoute;
  fallbackRoute?: ReviewSeatRoute | null;
  headSha: string;
  baseBrief: string;
  allowCheckout: boolean;
  allowSolFormat?: boolean;
  executor: SeatExecutor;
}

const GIT_OID_RE = /^(?:[0-9a-fA-F]{40}|[0-9a-fA-F]{64})$/u;
const FALLBACK_ERROR_CATEGORIES: ReadonlySet<string> = new Set([
  "quota",
  "auth",
  "entitlement",
  "unknown_model",
]);
const VALID_ERROR_CATEGORIES: ReadonlySet<string> = new Set([
  "quota",
  "auth",
  "entitlement",
  "unknown_model",
  "timeout",
  "other",
]);

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isCloudHostId(hostId: string | null | undefined): boolean {
  return typeof hostId === "string" && hostId.trim().toLowerCase() === "cloud";
}

function formatFailureReason(value: unknown, fallback: string): string {
  return isNonEmptyString(value) ? value.trim() : fallback;
}

function formatThrownError(err: unknown): string {
  try {
    if (err instanceof Error) {
      const message = err.message;
      if (isNonEmptyString(message)) return message.trim();
      const name = err.name;
      return isNonEmptyString(name) ? name.trim() : "Error";
    }
    if (isNonEmptyString(err)) return err.trim();
    const str = String(err);
    return str.trim().length > 0 ? str.trim() : "executor threw an unknown error";
  } catch {
    return "executor threw an unstringifiable error";
  }
}

function pushUniqueNonEmpty(list: string[], value: unknown): void {
  if (!isNonEmptyString(value)) return;
  const trimmed = value.trim();
  if (!list.includes(trimmed)) {
    list.push(trimmed);
  }
}

interface RouteFields {
  seatName: string;
  family: string;
  providerId: string;
  model: string;
  reasoningLevel: string;
  hostId: string | null;
}

const EMPTY_ROUTE_FIELDS: RouteFields = {
  seatName: "",
  family: "",
  providerId: "",
  model: "",
  reasoningLevel: "",
  hostId: null,
};

type SafeRead = { ok: true; value: unknown } | { ok: false };

function readPropSafe(obj: object, key: string): SafeRead {
  try {
    return { ok: true, value: (obj as Record<string, unknown>)[key] };
  } catch {
    return { ok: false };
  }
}

function readDiagnosticString(read: SafeRead): string {
  return read.ok && isNonEmptyString(read.value) ? read.value.trim() : "";
}

function captureRouteSnapshot(
  route: unknown,
  seatNameOverride?: string,
): { ok: true; route: ReviewSeatRoute } | { ok: false; diagnostics: RouteFields } {
  if (!route || typeof route !== "object") {
    return {
      ok: false,
      diagnostics:
        seatNameOverride !== undefined && isNonEmptyString(seatNameOverride)
          ? { ...EMPTY_ROUTE_FIELDS, seatName: seatNameOverride.trim() }
          : { ...EMPTY_ROUTE_FIELDS },
    };
  }

  const seatNameRead: SafeRead =
    seatNameOverride !== undefined
      ? { ok: true, value: seatNameOverride }
      : readPropSafe(route, "seatName");
  const familyRead = readPropSafe(route, "family");
  const providerIdRead = readPropSafe(route, "providerId");
  const modelRead = readPropSafe(route, "model");
  const reasoningLevelRead = readPropSafe(route, "reasoningLevel");
  const hostIdRead = readPropSafe(route, "hostId");
  const isCloudRead = readPropSafe(route, "isCloud");
  const sourceRead = readPropSafe(route, "source");
  const routeIdRead = readPropSafe(route, "routeId");

  const normalizedHostId =
    hostIdRead.ok && isNonEmptyString(hostIdRead.value) ? hostIdRead.value.trim() : null;

  const diagnostics: RouteFields = {
    seatName: readDiagnosticString(seatNameRead),
    family: readDiagnosticString(familyRead),
    providerId: readDiagnosticString(providerIdRead),
    model: readDiagnosticString(modelRead),
    reasoningLevel: readDiagnosticString(reasoningLevelRead),
    hostId: normalizedHostId,
  };

  if (
    !seatNameRead.ok ||
    !familyRead.ok ||
    !providerIdRead.ok ||
    !modelRead.ok ||
    !reasoningLevelRead.ok ||
    !hostIdRead.ok ||
    !isCloudRead.ok ||
    !sourceRead.ok ||
    !routeIdRead.ok ||
    !isNonEmptyString(seatNameRead.value) ||
    !isNonEmptyString(familyRead.value) ||
    !isNonEmptyString(providerIdRead.value) ||
    !isNonEmptyString(modelRead.value) ||
    !isNonEmptyString(reasoningLevelRead.value) ||
    typeof isCloudRead.value !== "boolean" ||
    (hostIdRead.value !== null && typeof hostIdRead.value !== "string") ||
    (sourceRead.value !== "dispatch" &&
      sourceRead.value !== "fallback" &&
      sourceRead.value !== "override") ||
    (routeIdRead.value !== undefined && typeof routeIdRead.value !== "string")
  ) {
    return { ok: false, diagnostics };
  }

  const cloned: ReviewSeatRoute = {
    seatName: seatNameRead.value.trim(),
    family: familyRead.value.trim(),
    providerId: providerIdRead.value.trim(),
    model: modelRead.value.trim(),
    reasoningLevel: reasoningLevelRead.value.trim(),
    hostId: normalizedHostId,
    isCloud: isCloudRead.value,
    source: sourceRead.value,
  };
  if (isNonEmptyString(routeIdRead.value)) {
    cloned.routeId = routeIdRead.value.trim();
  }
  return { ok: true, route: cloned };
}

function buildFailedOutcome(
  routeFields: RouteFields,
  attempts: number,
  error: string,
  threadIds: string[] = [],
  environmentIds: string[] = [],
): SeatOutcome {
  return {
    seatName: routeFields.seatName,
    family: routeFields.family,
    providerId: routeFields.providerId,
    model: routeFields.model,
    reasoningLevel: routeFields.reasoningLevel,
    hostId: routeFields.hostId,
    context: null,
    ok: false,
    attempts,
    verdict: null,
    score: null,
    findings: [],
    error,
    threadIds,
    environmentIds,
  };
}

function buildSuccessOutcome(
  seatName: string,
  route: ReviewSeatRoute,
  attempts: number,
  context: SeatContextMode,
  verdict: "APPROVE" | "CHANGES",
  score: number | null,
  findings: readonly ParsedReviewFinding[],
  threadIds: string[],
  environmentIds: string[],
): SeatOutcome {
  return {
    seatName,
    family: route.family,
    providerId: route.providerId,
    model: route.model,
    reasoningLevel: route.reasoningLevel,
    hostId: route.hostId,
    context,
    ok: true,
    attempts,
    verdict,
    score,
    findings: findings.map((f) => ({ ...f })),
    error: null,
    threadIds,
    environmentIds,
  };
}

async function invokeExecutorSafely(
  executor: SeatExecutor,
  input: SeatExecutionInput,
): Promise<SeatExecutionResult> {
  try {
    const res = await executor({ ...input, route: { ...input.route } });
    if (!res || typeof res !== "object") {
      return {
        ok: false,
        replyText: null,
        error: "executor returned invalid result",
        errorCategory: "other",
        threadId: null,
        environmentId: null,
      };
    }

    const record = res as unknown as Record<string, unknown>;
    const rawOk = record.ok;
    const rawReplyText = record.replyText;
    const rawError = record.error;
    const rawErrorCategory = record.errorCategory;
    const rawThreadId = record.threadId;
    const rawEnvironmentId = record.environmentId;

    const threadId = typeof rawThreadId === "string" ? rawThreadId : null;
    const environmentId = typeof rawEnvironmentId === "string" ? rawEnvironmentId : null;

    if (typeof rawOk !== "boolean") {
      return {
        ok: false,
        replyText: null,
        error: "executor returned invalid result: non-boolean ok",
        errorCategory: "other",
        threadId,
        environmentId,
      };
    }

    const category =
      rawOk === false &&
      typeof rawErrorCategory === "string" &&
      VALID_ERROR_CATEGORIES.has(rawErrorCategory)
        ? (rawErrorCategory as SeatErrorCategory)
        : undefined;

    return {
      ok: rawOk,
      replyText: typeof rawReplyText === "string" ? rawReplyText : null,
      error: typeof rawError === "string" ? rawError : null,
      ...(category ? { errorCategory: category } : {}),
      threadId,
      environmentId,
    };
  } catch (err) {
    return {
      ok: false,
      replyText: null,
      error: `executor threw: ${formatThrownError(err)}`,
      errorCategory: "other",
      threadId: null,
      environmentId: null,
    };
  }
}

/** Return true when the provider is `qoder`, which is restricted to tool-free `diff-only` mode. */
export function isQoderProvider(providerId: string): boolean {
  return typeof providerId === "string" && providerId.trim().toLowerCase() === "qoder";
}

/**
 * Execute a single review seat with fail-closed context gating, strict reply parsing,
 * and at most one tool-free `diff-only` retry (swapping to `fallbackRoute` only for
 * quota/auth/entitlement/unknown_model executor failures).
 */
export async function runSeatWithRetry(opts: RunSeatWithRetryInput): Promise<SeatOutcome> {
  if (!opts || typeof opts !== "object") {
    return buildFailedOutcome(EMPTY_ROUTE_FIELDS, 0, "invalid input");
  }
  const routeRead = readPropSafe(opts, "route");
  const primarySnap = captureRouteSnapshot(routeRead.ok ? routeRead.value : undefined);
  if (!primarySnap.ok) {
    return buildFailedOutcome(primarySnap.diagnostics, 0, "invalid primary seat route");
  }
  const primaryRoute = primarySnap.route;

  const reviewRunIdRead = readPropSafe(opts, "reviewRunId");
  if (!reviewRunIdRead.ok || !isNonEmptyString(reviewRunIdRead.value)) {
    return buildFailedOutcome(primaryRoute, 0, "invalid reviewRunId");
  }
  const headShaRead = readPropSafe(opts, "headSha");
  if (
    !headShaRead.ok ||
    typeof headShaRead.value !== "string" ||
    !GIT_OID_RE.test(headShaRead.value)
  ) {
    return buildFailedOutcome(primaryRoute, 0, "invalid headSha");
  }
  const baseBriefRead = readPropSafe(opts, "baseBrief");
  if (!baseBriefRead.ok || !isNonEmptyString(baseBriefRead.value)) {
    return buildFailedOutcome(primaryRoute, 0, "invalid baseBrief");
  }
  const executorRead = readPropSafe(opts, "executor");
  if (!executorRead.ok || typeof executorRead.value !== "function") {
    return buildFailedOutcome(primaryRoute, 0, "invalid executor");
  }

  const allowCheckoutRead = readPropSafe(opts, "allowCheckout");
  const allowSolFormatRead = readPropSafe(opts, "allowSolFormat");
  const fallbackRouteRead = readPropSafe(opts, "fallbackRoute");

  const reviewRunId = reviewRunIdRead.value.trim();
  const headSha = headShaRead.value;
  const baseBrief = baseBriefRead.value;
  const executor = executorRead.value as SeatExecutor;
  const allowCheckout = allowCheckoutRead.ok && allowCheckoutRead.value === true;
  const allowSolFormat = allowSolFormatRead.ok && allowSolFormatRead.value === true;
  const fallbackSnap =
    fallbackRouteRead.ok && fallbackRouteRead.value
      ? captureRouteSnapshot(fallbackRouteRead.value, primaryRoute.seatName)
      : null;
  const fallbackRoute = fallbackSnap?.ok ? fallbackSnap.route : null;

  const canUseCheckoutAttempt1 =
    allowCheckout &&
    primaryRoute.isCloud === false &&
    !isCloudHostId(primaryRoute.hostId) &&
    !isQoderProvider(primaryRoute.providerId);
  const attempt1Context: SeatContextMode = canUseCheckoutAttempt1 ? "checkout" : "diff-only";
  const attempt1Allowed: readonly SeatContextMode[] =
    attempt1Context === "checkout" ? ["checkout", "diff-only"] : ["diff-only"];
  const attempt1Prompt =
    attempt1Context === "checkout" ? baseBrief : buildToolFreeBrief(baseBrief);

  const threadIds: string[] = [];
  const environmentIds: string[] = [];

  const res1 = await invokeExecutorSafely(executor, {
    reviewRunId,
    seatName: primaryRoute.seatName,
    route: primaryRoute,
    attempt: 1,
    contextMode: attempt1Context,
    headSha,
    prompt: attempt1Prompt,
  });
  pushUniqueNonEmpty(threadIds, res1.threadId);
  pushUniqueNonEmpty(environmentIds, res1.environmentId);

  let firstFailureReason: string;
  if (res1.ok) {
    if (res1.replyText !== null) {
      const parsed1 = parseReviewReply(res1.replyText, {
        expectedHeadSha: headSha,
        allowedContexts: attempt1Allowed,
        allowSolFormat,
      });
      if (parsed1.ok && parsed1.verdict !== null && parsed1.context !== null) {
        return buildSuccessOutcome(
          primaryRoute.seatName,
          primaryRoute,
          1,
          parsed1.context,
          parsed1.verdict,
          parsed1.score,
          parsed1.findings,
          threadIds,
          environmentIds,
        );
      }
      firstFailureReason = `invalid reply: ${formatFailureReason(parsed1.error, "parse failed")}`;
    } else {
      firstFailureReason = "seat returned ok without reply text";
    }
  } else {
    firstFailureReason = formatFailureReason(res1.error, "seat failed without reply");
  }

  const canSwapFallback =
    !res1.ok &&
    typeof res1.errorCategory === "string" &&
    FALLBACK_ERROR_CATEGORIES.has(res1.errorCategory) &&
    fallbackRoute !== null;
  const retryRoute = canSwapFallback && fallbackRoute ? fallbackRoute : primaryRoute;

  const res2 = await invokeExecutorSafely(executor, {
    reviewRunId,
    seatName: primaryRoute.seatName,
    route: retryRoute,
    attempt: 2,
    contextMode: "diff-only",
    headSha,
    prompt: buildToolFreeBrief(baseBrief),
  });
  pushUniqueNonEmpty(threadIds, res2.threadId);
  pushUniqueNonEmpty(environmentIds, res2.environmentId);

  let secondFailureReason: string;
  if (res2.ok) {
    if (res2.replyText !== null) {
      const parsed2 = parseReviewReply(res2.replyText, {
        expectedHeadSha: headSha,
        allowedContexts: ["diff-only"],
        allowSolFormat,
      });
      if (parsed2.ok && parsed2.verdict !== null && parsed2.context !== null) {
        return buildSuccessOutcome(
          primaryRoute.seatName,
          retryRoute,
          2,
          parsed2.context,
          parsed2.verdict,
          parsed2.score,
          parsed2.findings,
          threadIds,
          environmentIds,
        );
      }
      secondFailureReason = `invalid reply: ${formatFailureReason(parsed2.error, "parse failed")}`;
    } else {
      secondFailureReason = "retry seat returned ok without reply text";
    }
  } else {
    secondFailureReason = formatFailureReason(res2.error, "retry seat failed without reply");
  }

  return buildFailedOutcome(
    { ...retryRoute, seatName: primaryRoute.seatName },
    2,
    `attempt 1: ${firstFailureReason}; attempt 2: ${secondFailureReason}`,
    threadIds,
    environmentIds,
  );
}
