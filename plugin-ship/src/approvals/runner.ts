/**
 * Server-side orchestrator for `room-cli ship approvals check <pr>`.
 *
 * Connects host-inspected default-branch policy + PR context, `evaluateApprovalsPolicy`,
 * `ApprovalRunStore`, `reportApprovalDecision`, and `evaluateDevAutoMergeGuard`.
 */

import { randomUUID } from "node:crypto";
import type { ApprovalsMode } from "../contract.js";
import type { GateCheckRun, ParsedGateReceipt } from "../gates/container-gates.js";
import type { ApprovalRunRecord, ApprovalRunStore } from "../store/approval-runs.js";
import type { ClassifierPromptFileInput } from "./classifier-protocol.js";
import type { ClassifierExecutor } from "./classifiers.js";
import {
  evaluateApprovalsPolicy,
  evaluateDevAutoMergeGuard,
  type ApprovalDecision,
} from "./evaluator.js";
import type { ApprovalPrInfo } from "./facts.js";
import {
  loadAndValidateClassifiers,
  parseApprovalsPolicy,
  type ClassifierSource,
} from "./parser.js";
import {
  reportApprovalDecision,
  type ApprovalReportBotClient,
  type ApprovalReportResult,
} from "./reporter.js";

export interface InspectedApprovalsContext {
  readonly repo: string;
  readonly defaultBranch: string;
  readonly baseSha: string;
  readonly policyRaw: string;
  readonly classifiers: readonly ClassifierSource[];
  readonly pr: ApprovalPrInfo;
  readonly checkRuns: readonly GateCheckRun[];
  readonly files?: readonly ClassifierPromptFileInput[];
  readonly sandboxGateReceipt?: ParsedGateReceipt | null;
  readonly hasCloudroomBootstrap?: boolean;
}

export interface RunApprovalsCheckInput {
  readonly hostId: string;
  readonly root: string;
  readonly prNumber: number;
  readonly repo?: string;
  readonly remote?: string;
  readonly dryRun?: boolean;
  readonly post?: boolean;
  readonly automerge?: boolean;
  readonly effectiveMode?: ApprovalsMode;
  readonly allowDevAutomerge?: boolean;
  readonly signal?: AbortSignal;
  readonly nowMs?: () => number;
}

export interface RunApprovalsCheckDeps {
  resolveRepoConfig?: (repo: string) => {
    readonly approvalsMode: ApprovalsMode;
    readonly allowDevAutomerge: boolean;
  } | null;
  inspectApprovalsContext: (input: {
    root: string;
    prNumber: number;
    repo?: string;
    remote?: string;
  }) => Promise<InspectedApprovalsContext>;
  loadCheckRuns: (input: {
    root: string;
    repo: string;
    headSha: string;
  }) => Promise<readonly GateCheckRun[]>;
  mergePullRequest?: (input: {
    root: string;
    repo: string;
    prNumber: number;
    headSha: string;
    expectedBaseBranch: "dev";
  }) => Promise<{ merged: boolean; queued?: boolean; error: string | null }>;
  scanOutboundForLocalSecrets: (input: {
    root: string;
    text: string;
  }) => Promise<{ ok: boolean; matchedSource: string | null }>;
  botClient: ApprovalReportBotClient | null;
  executor?: ClassifierExecutor | null;
  approvalRunStore: Pick<ApprovalRunStore, "getCachedClassifierResult" | "insertApprovalRun">;
  appendAudit?: (entry: {
    watchId?: string | null;
    actor: string;
    action: string;
    outcome: string;
    detail?: Record<string, unknown>;
  }) => number;
  generateRunId?: () => string;
}

export interface AutoMergeOutcome {
  readonly requested: boolean;
  readonly allowed: boolean;
  readonly merged: boolean;
  readonly reason: string | null;
}

export interface ApprovalsCheckResult {
  readonly repo: string;
  readonly prNumber: number;
  readonly effectiveMode: ApprovalsMode;
  readonly dryRun: boolean;
  readonly decision: ApprovalDecision;
  readonly report: ApprovalReportResult | null;
  readonly automerge: AutoMergeOutcome;
  readonly runRecord: ApprovalRunRecord | null;
}

export async function runApprovalsCheck(
  input: RunApprovalsCheckInput,
  deps: RunApprovalsCheckDeps,
): Promise<ApprovalsCheckResult> {
  const dryRun = Boolean(input.dryRun);
  const postRequested = Boolean(input.post);
  const automergeRequested = Boolean(input.automerge);
  const nowMs = input.nowMs ?? (() => Date.now());

  const ctx = await deps.inspectApprovalsContext({
    root: input.root,
    prNumber: input.prNumber,
    ...(input.repo !== undefined ? { repo: input.repo } : {}),
    ...(input.remote !== undefined ? { remote: input.remote } : {}),
  });

  const resolvedConfig = deps.resolveRepoConfig?.(ctx.repo) ?? null;
  const configuredMode: ApprovalsMode = input.effectiveMode ?? resolvedConfig?.approvalsMode ?? "observe";
  const allowDevAutomerge = input.allowDevAutomerge ?? resolvedConfig?.allowDevAutomerge ?? false;

  const parsedPolicy = parseApprovalsPolicy(ctx.policyRaw);
  const effectiveMode: ApprovalsMode =
    configuredMode === "enforce" && parsedPolicy.mode === "observe" ? "observe" : configuredMode;
  const classifierRule = parsedPolicy.rules.find((r) => r.classifier !== undefined);
  if (classifierRule && !deps.executor) {
    throw new Error(
      `Classifier-backed approval rules are not yet supported in this CLI (rule "${classifierRule.id}" uses classifier "${classifierRule.classifier!.name}").`,
    );
  }
  const classifiers = loadAndValidateClassifiers(parsedPolicy, ctx.classifiers);

  const decision = await evaluateApprovalsPolicy({
    repo: ctx.repo,
    policyRaw: ctx.policyRaw,
    classifiers,
    pr: ctx.pr,
    baseSha: ctx.baseSha,
    checkRuns: ctx.checkRuns,
    ...(ctx.files !== undefined ? { files: ctx.files } : {}),
    ...(ctx.sandboxGateReceipt !== undefined ? { sandboxGateReceipt: ctx.sandboxGateReceipt } : {}),
    ...(ctx.hasCloudroomBootstrap !== undefined ? { hasCloudroomBootstrap: ctx.hasCloudroomBootstrap } : {}),
    store: deps.approvalRunStore,
    executor: deps.executor ?? null,
    ...(input.signal ? { signal: input.signal } : {}),
    nowMs,
  });

  let report: ApprovalReportResult | null = null;
  if (postRequested && !dryRun) {
    report = await reportApprovalDecision({
      repo: decision.repo,
      prNumber: decision.prNumber,
      root: input.root,
      effectiveMode,
      decision,
      botClient: deps.botClient,
      scanOutboundForLocalSecrets: deps.scanOutboundForLocalSecrets,
    });
  }

  let automerge: AutoMergeOutcome = {
    requested: automergeRequested,
    allowed: false,
    merged: false,
    reason: null,
  };

  if (automergeRequested) {
    if (dryRun) {
      automerge = {
        requested: true,
        allowed: false,
        merged: false,
        reason: "Skipped auto-merge in dry-run mode.",
      };
    } else if (!allowDevAutomerge) {
      automerge = {
        requested: true,
        allowed: false,
        merged: false,
        reason: "Repo does not have allowDevAutomerge enabled.",
      };
    } else if (effectiveMode !== "enforce") {
      automerge = {
        requested: true,
        allowed: false,
        merged: false,
        reason: `Auto-merge requires approvals mode "enforce" (current: "${effectiveMode}").`,
      };
    } else {
      if (!deps.mergePullRequest) {
        automerge = {
          requested: true,
          allowed: false,
          merged: false,
          reason: "Auto-merge is disabled: no base-branch-pinning merge backend is configured.",
        };
      } else {
        const allowed = await evaluateDevAutoMergeGuard({
          repo: decision.repo,
          baseSha: decision.baseSha,
          policySha: decision.policySha,
          mode: "enforce",
          pr: ctx.pr,
          decision,
          loadCheckRuns: ({ repo, headSha }) =>
            deps.loadCheckRuns({ root: input.root, repo, headSha }),
          ...(ctx.sandboxGateReceipt !== undefined ? { sandboxGateReceipt: ctx.sandboxGateReceipt } : {}),
          ...(ctx.hasCloudroomBootstrap !== undefined ? { hasCloudroomBootstrap: ctx.hasCloudroomBootstrap } : {}),
        });

        if (!allowed) {
          automerge = {
            requested: true,
            allowed: false,
            merged: false,
            reason: "Blocked by dev-only auto-merge guard.",
          };
        } else {
          const mergeRes = await deps.mergePullRequest({
            root: input.root,
            repo: decision.repo,
            prNumber: decision.prNumber,
            headSha: decision.headSha,
            expectedBaseBranch: "dev",
          });
          automerge = {
            requested: true,
            allowed: true,
            merged: Boolean(mergeRes.merged && !mergeRes.queued),
            reason: mergeRes.queued
              ? (mergeRes.error ?? "Merge was queued rather than completed.")
              : mergeRes.error,
          };
        }
      }
    }
  }

  let runRecord: ApprovalRunRecord | null = null;
  if (!dryRun) {
    const runId = deps.generateRunId ? deps.generateRunId() : `apr_${randomUUID()}`;
    runRecord = deps.approvalRunStore.insertApprovalRun({
      id: runId,
      repo: decision.repo,
      prNumber: decision.prNumber,
      headSha: decision.headSha,
      policySha: decision.policySha,
      mode: effectiveMode,
      verdictJson: decision.verdictJson,
      classifierCacheJson: decision.classifierCacheJson,
      statusPosted: report?.statusPosted ?? false,
      reviewPosted: report?.reviewPosted ?? false,
      createdAt: nowMs(),
    });
  }

  deps.appendAudit?.({
    actor: "ship.approvals",
    action: dryRun ? "approvals.check.dry_run" : "approvals.check",
    outcome: decision.verdict,
    detail: {
      repo: decision.repo,
      prNumber: decision.prNumber,
      headSha: decision.headSha,
      effectiveMode,
      requiredSeats: decision.requiredSeats,
      failClosedTriggered: decision.failClosedTriggered,
      statusPosted: report?.statusPosted ?? false,
      reviewPosted: report?.reviewPosted ?? false,
      automergeAllowed: automerge.allowed,
      automergeMerged: automerge.merged,
    },
  });

  return {
    repo: decision.repo,
    prNumber: decision.prNumber,
    effectiveMode,
    dryRun,
    decision,
    report,
    automerge,
    runRecord,
  };
}
