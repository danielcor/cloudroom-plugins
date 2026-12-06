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
  if (err instanceof Error) {
    return isNonEmptyString(err.message) ? err.message.trim() : err.name || "Error";
  }
  if (isNonEmptyString(err)) return err.trim();
  const str = String(err);
  return str.trim().length > 0 ? str.trim() : "executor threw an unknown error";
}

function pushUniqueNonEmpty(list: string[], value: unknown): void {
  if (!isNonEmptyString(value)) return;
  const trimmed = value.trim();
  if (!list.includes(trimmed)) {
    list.push(trimmed);
  }
}

function snapshotRoute(
  route: ReviewSeatRoute | null | undefined,
  seatNameOverride?: string,
): ReviewSeatRoute | null {
  if (!route || typeof route !== "object") return null;
  const rawSeatName = seatNameOverride !== undefined ? seatNameOverride : route.seatName;
  if (
    !isNonEmptyString(rawSeatName) ||
    !isNonEmptyString(route.family) ||
    !isNonEmptyString(route.providerId) ||
    !isNonEmptyString(route.model) ||
    !isNonEmptyString(route.reasoningLevel) ||
    typeof route.isCloud !== "boolean"
  ) {
    return null;
  }
  if (route.hostId !== null && typeof route.hostId !== "string") {
    return null;
  }
  if (route.source !== "dispatch" && route.source !== "fallback" && route.source !== "override") {
    return null;
  }
  if (route.routeId !== undefined && typeof route.routeId !== "string") {
    return null;
  }

  const normalizedHostId = isNonEmptyString(route.hostId) ? route.hostId.trim() : null;
  const cloned: ReviewSeatRoute = {
    seatName: rawSeatName.trim(),
    family: route.family.trim(),
    providerId: route.providerId.trim(),
    model: route.model.trim(),
    reasoningLevel: route.reasoningLevel.trim(),
    hostId: normalizedHostId,
    isCloud: route.isCloud,
    source: route.source,
  };
  if (isNonEmptyString(route.routeId)) {
    cloned.routeId = route.routeId.trim();
  }
  return cloned;
}

function safeFallbackRouteFields(route: ReviewSeatRoute | null | undefined): {
  seatName: string;
  family: string;
  providerId: string;
  model: string;
  reasoningLevel: string;
  hostId: string | null;
} {
  const obj = route && typeof route === "object" ? route : null;
  return {
    seatName: isNonEmptyString(obj?.seatName) ? obj.seatName.trim() : "",
    family: isNonEmptyString(obj?.family) ? obj.family.trim() : "",
    providerId: isNonEmptyString(obj?.providerId) ? obj.providerId.trim() : "",
    model: isNonEmptyString(obj?.model) ? obj.model.trim() : "",
    reasoningLevel: isNonEmptyString(obj?.reasoningLevel) ? obj.reasoningLevel.trim() : "",
    hostId: isNonEmptyString(obj?.hostId) ? obj.hostId.trim() : null,
  };
}

function buildFailedOutcome(
  routeFields: {
    seatName: string;
    family: string;
    providerId: string;
    model: string;
    reasoningLevel: string;
    hostId: string | null;
  },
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
    const category =
      typeof res.errorCategory === "string" && VALID_ERROR_CATEGORIES.has(res.errorCategory)
        ? (res.errorCategory as SeatErrorCategory)
        : undefined;
    return {
      ok: res.ok === true,
      replyText: typeof res.replyText === "string" ? res.replyText : null,
      error: typeof res.error === "string" ? res.error : null,
      ...(category ? { errorCategory: category } : {}),
      threadId: typeof res.threadId === "string" ? res.threadId : null,
      environmentId: typeof res.environmentId === "string" ? res.environmentId : null,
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
  const primaryRoute = snapshotRoute(opts?.route);
  if (!primaryRoute) {
    return buildFailedOutcome(
      safeFallbackRouteFields(opts?.route),
      0,
      "invalid primary seat route",
    );
  }
  if (!isNonEmptyString(opts.reviewRunId)) {
    return buildFailedOutcome(primaryRoute, 0, "invalid reviewRunId");
  }
  if (typeof opts.headSha !== "string" || !GIT_OID_RE.test(opts.headSha)) {
    return buildFailedOutcome(primaryRoute, 0, "invalid headSha");
  }
  if (!isNonEmptyString(opts.baseBrief)) {
    return buildFailedOutcome(primaryRoute, 0, "invalid baseBrief");
  }
  if (typeof opts.executor !== "function") {
    return buildFailedOutcome(primaryRoute, 0, "invalid executor");
  }

  const reviewRunId = opts.reviewRunId.trim();
  const headSha = opts.headSha;
  const baseBrief = opts.baseBrief;
  const allowCheckout = opts.allowCheckout === true;
  const allowSolFormat = opts.allowSolFormat === true;
  const fallbackRoute = opts.fallbackRoute
    ? snapshotRoute(opts.fallbackRoute, primaryRoute.seatName)
    : null;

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

  const res1 = await invokeExecutorSafely(opts.executor, {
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

  const res2 = await invokeExecutorSafely(opts.executor, {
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
