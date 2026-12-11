/**
 * Server-side orchestrator for `room-cli ship review <pr>`.
 *
 * Connects host-inspected PR diff context, `runSingleReview` / `runTriadReview`,
 * `ReviewRunStore`, and audit logging.
 */

import { randomUUID } from "node:crypto";
import type { ReviewMode } from "../contract.js";
import type { ReviewRunRecord, ReviewRunStore } from "../store/review-runs.js";
import type { InspectedReviewContext } from "./host-inspect.js";
import type { MergedReviewFinding } from "./merge.js";
import { runSeatWithRetry } from "./seat-runner.js";
import {
  runSingleReview,
  type SingleReviewOutput,
  type SingleReviewSeatExecutor,
  type SingleReviewSeatRoute,
} from "./single.js";
import {
  runTriadReview,
  type TriadReviewOutput,
  type TriadReviewSeatExecutor,
  type TriadReviewSeatRoute,
} from "./triad.js";

export interface RunShipReviewInput {
  readonly hostId: string;
  readonly root: string;
  readonly prNumber: number;
  readonly repo?: string;
  readonly remote?: string;
  readonly mode?: ReviewMode;
  readonly round?: number;
  readonly intent?: string;
  readonly dryRun?: boolean;
  readonly allowCheckout?: boolean;
  readonly signal?: AbortSignal;
  readonly nowMs?: () => number;
}

export interface RunShipReviewDeps {
  resolveRepoConfig?: (repo: string) => {
    readonly reviewMode: ReviewMode;
  } | null;
  defaultReviewMode: ReviewMode;
  inspectReviewContext: (input: {
    root: string;
    prNumber: number;
    repo?: string;
    remote?: string;
  }) => Promise<InspectedReviewContext>;
  seats?: readonly (SingleReviewSeatRoute & TriadReviewSeatRoute)[];
  fallbackPool?: readonly (SingleReviewSeatRoute & TriadReviewSeatRoute)[];
  executor?: (SingleReviewSeatExecutor & TriadReviewSeatExecutor) | null;
  reviewRunStore: Pick<ReviewRunStore, "insertReviewRun">;
  appendAudit?: (entry: {
    watchId?: string | null;
    actor: string;
    action: string;
    outcome: string;
    detail?: Record<string, unknown>;
  }) => number;
  generateRunId?: () => string;
}

export interface ShipReviewResult {
  readonly repo: string;
  readonly prNumber: number;
  readonly headSha: string;
  readonly baseSha: string;
  readonly mode: ReviewMode;
  readonly round: number;
  readonly dryRun: boolean;
  readonly diffBytes: number;
  readonly review: SingleReviewOutput | TriadReviewOutput | null;
  readonly findings: readonly MergedReviewFinding[];
  readonly runRecord: ReviewRunRecord | null;
}

export async function runShipReview(
  input: RunShipReviewInput,
  deps: RunShipReviewDeps,
): Promise<ShipReviewResult> {
  const dryRun = Boolean(input.dryRun);
  const round = input.round ?? 1;
  const nowMs = input.nowMs ?? (() => Date.now());

  const ctx = await deps.inspectReviewContext({
    root: input.root,
    prNumber: input.prNumber,
    ...(input.repo !== undefined ? { repo: input.repo } : {}),
    ...(input.remote !== undefined ? { remote: input.remote } : {}),
  });

  const resolvedConfig = deps.resolveRepoConfig?.(ctx.repo) ?? null;
  const mode: ReviewMode = input.mode ?? resolvedConfig?.reviewMode ?? deps.defaultReviewMode;
  const diffBytes = Buffer.byteLength(ctx.diffText, "utf8");

  if (dryRun) {
    deps.appendAudit?.({
      actor: "ship.review",
      action: "review.dry_run",
      outcome: "ok",
      detail: {
        repo: ctx.repo,
        prNumber: ctx.prNumber,
        headSha: ctx.headSha,
        baseSha: ctx.baseSha,
        mode,
        round,
        diffBytes,
      },
    });
    return {
      repo: ctx.repo,
      prNumber: ctx.prNumber,
      headSha: ctx.headSha,
      baseSha: ctx.baseSha,
      mode,
      round,
      dryRun: true,
      diffBytes,
      review: null,
      findings: [],
      runRecord: null,
    };
  }

  if (input.signal?.aborted) {
    throw new Error("Review cancelled.");
  }

  if (mode === "sol-loop") {
    throw new Error(
      'Review mode "sol-loop" is not yet implemented for direct CLI execution; use "single" or "triad".',
    );
  }

  const seats = deps.seats ?? [];
  if (!deps.executor || seats.length === 0) {
    throw new Error(
      `Review execution is not configured in this CLI (mode "${mode}" requires an active seat executor and route seats). Use --dry-run to inspect PR context.`,
    );
  }

  const baseExecutor = deps.executor;
  const cancellableExecutor: SingleReviewSeatExecutor & TriadReviewSeatExecutor = async (attemptInput) => {
    if (input.signal?.aborted) {
      throw new Error("Review cancelled.");
    }
    return baseExecutor(attemptInput);
  };

  const runId = deps.generateRunId ? deps.generateRunId() : `rev_${randomUUID()}`;
  const intent = (input.intent?.trim() || ctx.title.trim() || `PR #${ctx.prNumber}`).slice(0, 500);
  const commonInput = {
    reviewRunId: runId,
    repoSlug: ctx.repo,
    baseSha: ctx.baseSha,
    headSha: ctx.headSha,
    intent,
    diffText: ctx.diffText,
    seats,
    ...(deps.fallbackPool ? { fallbackPool: deps.fallbackPool } : {}),
    allowCheckout: Boolean(input.allowCheckout),
  };

  const review =
    mode === "triad"
      ? await runTriadReview(commonInput, cancellableExecutor, runSeatWithRetry)
      : await runSingleReview(commonInput, cancellableExecutor, runSeatWithRetry);

  if (input.signal?.aborted) {
    throw new Error("Review cancelled.");
  }

  const runRecord = deps.reviewRunStore.insertReviewRun({
    id: runId,
    repo: ctx.repo,
    prNumber: ctx.prNumber,
    headSha: ctx.headSha,
    baseSha: ctx.baseSha,
    mode,
    round,
    seatsJson: JSON.stringify(review.seatOutcomes),
    verdict: review.verdict,
    meanScore: review.meanScore,
    createdAt: nowMs(),
    findings: review.findings,
  });

  deps.appendAudit?.({
    actor: "ship.review",
    action: "review.run",
    outcome: review.verdict,
    detail: {
      reviewRunId: runId,
      repo: ctx.repo,
      prNumber: ctx.prNumber,
      headSha: ctx.headSha,
      baseSha: ctx.baseSha,
      mode,
      round,
      validSeats: review.validSeats,
      targetSeats: review.targetSeats,
      findingCount: review.findings.length,
    },
  });

  return {
    repo: ctx.repo,
    prNumber: ctx.prNumber,
    headSha: ctx.headSha,
    baseSha: ctx.baseSha,
    mode,
    round,
    dryRun: false,
    diffBytes,
    review,
    findings: review.findings,
    runRecord,
  };
}
