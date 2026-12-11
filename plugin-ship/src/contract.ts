import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

export const reviewModeSchema = z.enum(["triad", "sol-loop", "single"]);
export const reviewEffortSchema = z.enum(["low", "medium", "high", "max"]);
export const autoStewardSchema = z.enum(["manual", "auto"]);
export const approvalsModeSchema = z.enum(["off", "observe", "enforce"]);

export type ReviewMode = z.infer<typeof reviewModeSchema>;
export type ReviewEffort = z.infer<typeof reviewEffortSchema>;
export type AutoStewardMode = z.infer<typeof autoStewardSchema>;
export type ApprovalsMode = z.infer<typeof approvalsModeSchema>;

export const repoSlugSchema = z.string().regex(/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/u, "Must be owner/repo");
export const gitOidSchema = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u, "Must be a 40- or 64-char hex git OID");

export const PUBLISH_ERROR_CODES = [
  "pin_drift",
  "head_mismatch",
  "branch_mismatch",
  "remote_mismatch",
  "fingerprint_mismatch",
  "tree_oid_mismatch",
  "commit_delta_mismatch",
  "git_stage_failed",
  "git_commit_failed",
  "git_push_failed",
  "pr_create_failed",
  "transport_disconnected",
  "timeout",
  "mutation_failed",
  "unknown_outcome",
] as const;

export const publishErrorCodeSchema = z.enum(PUBLISH_ERROR_CODES);
export type PublishErrorCode = z.infer<typeof publishErrorCodeSchema>;

export const repoMetaSchema = z
  .object({
    slug: z.string(),
    owner: z.string(),
    name: z.string(),
    defaultBranch: z.string(),
    isPrivate: z.boolean(),
    isFork: z.boolean(),
    parentSlug: z.string().nullable(),
    viewerLogin: z.string(),
    viewerPermission: z.string(),
  })
  .strict();

export const pullRequestSummarySchema = z
  .object({
    number: z.number().int(),
    url: z.string(),
    title: z.string(),
    state: z.string(),
    isDraft: z.boolean(),
    headRefName: z.string(),
    headRefOid: z.string(),
    baseRefName: z.string(),
    authorLogin: z.string(),
    labels: z.array(z.string()),
    isCrossRepository: z.boolean(),
  })
  .strict();

export const remoteEntrySchema = z
  .object({
    name: z.string(),
    url: z.string(),
    kind: z.enum(["fetch", "push"]),
  })
  .strict();

export const inspectCheckoutOutputSchema = z
  .object({
    root: z.string(),
    gitDir: z.string(),
    commonDir: z.string(),
    headSha: z.string().nullable(),
    branch: z.string().nullable(),
    isDetached: z.boolean(),
    isClean: z.boolean(),
    inProgressOp: z.string().nullable(),
    remotes: z.array(remoteEntrySchema),
    changedFiles: z.array(z.string()),
    hardLinks: z.array(z.string()),
    submodules: z.array(z.string()),
    gitDirLinkIssue: z.string().nullable(),
  })
  .strict();

export type CheckoutInspection = z.infer<typeof inspectCheckoutOutputSchema>;

export const inspectPublishContextInputSchema = z
  .object({
    root: z.string().min(1).max(4096),
    remote: z.string().min(1).max(512).optional(),
    baseBranch: z.string().min(1).max(512).optional(),
    requestedBranch: z.string().min(1).max(512).optional(),
    includeFiles: z.array(z.string().max(4096)).max(50_000).optional(),
  })
  .strict();

export const safeStringRecordSchema = z
  .custom<Record<string, string>>(
    (val) => {
      if (typeof val !== "object" || val === null || Array.isArray(val)) return false;
      const proto = Object.getPrototypeOf(val);
      if (proto !== Object.prototype && proto !== null) return false;
      if (Object.getOwnPropertySymbols(val).length > 0) return false;
      for (const key of Object.getOwnPropertyNames(val)) {
        const desc = Object.getOwnPropertyDescriptor(val, key);
        if (!desc || !desc.enumerable || !("value" in desc) || typeof desc.value !== "string") {
          return false;
        }
      }
      return true;
    },
    { message: "Expected a plain string record" },
  )
  .transform((src): Record<string, string> => {
    const out: Record<string, string> = {};
    for (const key of Object.keys(src)) {
      Object.defineProperty(out, key, {
        value: src[key]!,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return out;
  });

export const inspectPublishContextOutputSchema = z
  .object({
    inspection: inspectCheckoutOutputSchema,
    remoteName: z.string(),
    rawPushRemoteUrl: z.string(),
    pushUrlCount: z.number().int().min(0),
    repoMeta: repoMetaSchema.nullable(),
    existingPr: pullRequestSummarySchema.nullable(),
    inspectedBaseBranch: z.string(),
    inspectedBaseSha: gitOidSchema.nullable(),
    aheadCount: z.number().int(),
    commitSubjects: z.array(z.string()),
    diffText: z.string(),
    diffSecretFinding: z.object({ kind: z.string(), line: z.number().int() }).strict().nullable(),
    localSecretMatchSource: z.string().nullable(),
    fileFingerprints: safeStringRecordSchema,
    directoryPaths: z.array(z.string()),
    trackedIndexPaths: z.array(z.string()),
    stagedFiles: z.array(z.string()),
    candidateCommitPaths: z.array(z.string()),
    candidateTreeOid: z.string().nullable(),
    indexTreeOid: z.string(),
    hasInvalidUtf8Paths: z.boolean(),
  })
  .strict();

export const publishChangesInputSchema = z
  .object({
    root: z.string().min(1).max(4096),
    remote: z.string().min(1).max(512),
    expectedRemoteUrl: z.string().min(1).max(2048),
    repoSlug: repoSlugSchema,
    expectedCurrentBranch: z.string().min(1).max(512),
    targetBranch: z.string().min(1).max(512),
    createBranch: z.boolean(),
    baseBranch: z.string().min(1).max(512),
    expectedBaseSha: gitOidSchema,
    filesToStage: z.array(z.string().min(1).max(4096)).max(50_000),
    expectedCommitPaths: z.array(z.string().min(1).max(4096)).max(50_000),
    expectedTreeOid: gitOidSchema.nullable(),
    expectedIndexTreeOid: gitOidSchema,
    expectedFileFingerprints: safeStringRecordSchema,
    expectedPins: safeStringRecordSchema,
    commitMessage: z.string().max(8_000),
    prTitle: z.string().min(1).max(500),
    prBody: z.string().min(1).max(20_000),
    draft: z.boolean(),
    createPr: z.boolean(),
    expectedHeadSha: gitOidSchema,
  })
  .strict();

export const publishChangesOutputSchema = z
  .object({
    ok: z.boolean(),
    branch: z.string(),
    headSha: gitOidSchema.nullable(),
    observedHeadSha: gitOidSchema.nullable(),
    committed: z.boolean(),
    committedTreeOid: gitOidSchema.nullable(),
    pushed: z.boolean(),
    remoteHeadSha: gitOidSchema.nullable(),
    prNumber: z.number().int().positive().nullable(),
    prUrl: z.string().nullable(),
    prCreated: z.boolean(),
    errorCode: publishErrorCodeSchema.nullable().optional(),
    error: z.string().nullable(),
  })
  .strict();

export const hostContract = defineRpcContract({
  inspectCheckout: {
    experimental_retryable: true,
    input: z.object({ root: z.string().min(1).max(4096) }).strict(),
    output: inspectCheckoutOutputSchema,
  },
  inspectPublishContext: {
    experimental_retryable: true,
    input: inspectPublishContextInputSchema,
    output: inspectPublishContextOutputSchema,
  },
  publishChanges: {
    input: publishChangesInputSchema,
    output: publishChangesOutputSchema,
  },
  computePins: {
    experimental_retryable: true,
    input: z.object({ root: z.string().min(1).max(4096) }).strict(),
    output: z
      .object({
        ok: z.boolean(),
        pins: safeStringRecordSchema,
        error: z.string().nullable(),
      })
      .strict(),
  },
  verifyPins: {
    experimental_retryable: true,
    input: z
      .object({
        root: z.string().min(1).max(4096),
        expectedPins: safeStringRecordSchema,
      })
      .strict(),
    output: z
      .object({
        ok: z.boolean(),
        driftedKey: z.string().nullable(),
        reason: z.string().nullable(),
      })
      .strict(),
  },
  checkMergeSafe: {
    experimental_retryable: true,
    input: z
      .object({
        root: z.string().min(1).max(4096),
        targetRef: z.string().min(1).max(512),
        mode: z.enum(["base", "head"]),
        expectedTipSha: z.string().regex(/^[0-9a-f]{40}$/u).optional(),
      })
      .strict(),
    output: z
      .object({
        safe: z.boolean(),
        alreadyMerged: z.boolean(),
        reason: z.string().nullable(),
        blockedPaths: z.array(z.string()),
        noticePaths: z.array(z.string()),
        touchedPaths: z.array(z.string()),
      })
      .strict(),
  },
  scanOutboundForLocalSecrets: {
    experimental_retryable: true,
    input: z
      .object({
        root: z.string().min(1).max(4096),
        text: z.string().max(100_000),
      })
      .strict(),
    output: z
      .object({
        ok: z.boolean(),
        matchedSource: z.string().nullable(),
      })
      .strict(),
  },
  inspectApprovalsContext: {
    experimental_retryable: true,
    input: z
      .object({
        root: z.string().min(1).max(4096),
        prNumber: z.number().int().min(1),
        repo: repoSlugSchema.optional(),
        remote: z.string().min(1).max(512).optional(),
      })
      .strict(),
    output: z
      .object({
        repo: z.string(),
        defaultBranch: z.string(),
        baseSha: z.string(),
        policyRaw: z.string(),
        classifiers: z.array(
          z
            .object({
              name: z.string(),
              path: z.string(),
              sha: gitOidSchema,
              raw: z.string(),
            })
            .strict(),
        ),
        pr: z
          .object({
            number: z.number().int().min(1),
            title: z.string(),
            headBranch: z.string(),
            headSha: z.string(),
            baseBranch: z.string(),
            isDraft: z.boolean(),
            authorLogin: z.string(),
            authorAssociation: z.string(),
            labels: z.array(z.string()),
            changedFiles: z.array(
              z
                .object({
                  path: z.string(),
                  previousPath: z.string().optional(),
                  additions: z.number().int().min(0),
                  deletions: z.number().int().min(0),
                })
                .strict(),
            ),
          })
          .strict(),
        checkRuns: z.array(
          z
            .object({
              name: z.string().optional(),
              status: z.string(),
              conclusion: z.string().nullable(),
            })
            .strict(),
        ),
        hasCloudroomBootstrap: z.boolean().optional(),
      })
      .strict(),
  },
  fetchPrCheckRuns: {
    experimental_retryable: true,
    input: z
      .object({
        root: z.string().min(1).max(4096),
        repo: repoSlugSchema,
        headSha: gitOidSchema,
      })
      .strict(),
    output: z.array(
      z
        .object({
          name: z.string().optional(),
          status: z.string(),
          conclusion: z.string().nullable(),
        })
        .strict(),
    ),
  },
  inspectReviewContext: {
    experimental_retryable: true,
    input: z
      .object({
        root: z.string().min(1).max(4096),
        prNumber: z.number().int().min(1),
        repo: repoSlugSchema.optional(),
        remote: z.string().min(1).max(512).optional(),
      })
      .strict(),
    output: z
      .object({
        repo: z.string(),
        prNumber: z.number().int().min(1),
        title: z.string(),
        headBranch: z.string(),
        baseBranch: z.string(),
        headSha: gitOidSchema,
        baseSha: gitOidSchema,
        diffText: z.string(),
      })
      .strict(),
  },
});

export type ShipHostContract = typeof hostContract;

export const repoConfigSchema = z
  .object({
    repo: repoSlugSchema,
    enabled: z.boolean(),
    reviewMode: reviewModeSchema,
    reviewEffort: reviewEffortSchema,
    autoSteward: autoStewardSchema,
    approvalsMode: approvalsModeSchema,
    allowDevAutomerge: z.boolean(),
    trustedBots: z.array(z.string()),
    maxPushesPerCause: z.number().int().min(1).max(20),
    maxReviewRounds: z.number().int().min(1).max(10),
    updatedAt: z.number().int(),
  })
  .strict();

export type RepoConfig = z.infer<typeof repoConfigSchema>;

export const repoUpsertInputSchema = z
  .object({
    repo: repoSlugSchema,
    enabled: z.boolean().optional(),
    reviewMode: reviewModeSchema.optional(),
    reviewEffort: reviewEffortSchema.optional(),
    autoSteward: autoStewardSchema.optional(),
    approvalsMode: approvalsModeSchema.optional(),
    allowDevAutomerge: z.boolean().optional(),
    trustedBots: z.array(z.string().min(1).max(80)).max(32).optional(),
    maxPushesPerCause: z.number().int().min(1).max(20).optional(),
    maxReviewRounds: z.number().int().min(1).max(10).optional(),
  })
  .strict();

export const watchRecordSchema = z
  .object({
    id: z.string(),
    projectId: z.string().nullable(),
    hostId: z.string(),
    worktreePath: z.string(),
    repo: z.string(),
    prNumber: z.number().int(),
    headBranch: z.string(),
    headRemote: z.string(),
    baseBranch: z.string(),
    baseRemote: z.string(),
    authorLogin: z.string(),
    state: z.string(),
    lastHeadSha: z.string().nullable(),
    startedAt: z.number().int(),
    expiresAt: z.number().int(),
    lastWokeAt: z.number().int().nullable(),
    workerThreadId: z.string().nullable(),
    stopReason: z.string().nullable(),
  })
  .strict();

export type WatchRecord = z.infer<typeof watchRecordSchema>;

export const auditEntrySchema = z
  .object({
    id: z.number().int(),
    watchId: z.string().nullable(),
    ts: z.number().int(),
    actor: z.string(),
    action: z.string(),
    outcome: z.string(),
    detailJson: z.string(),
  })
  .strict();

export type AuditEntry = z.infer<typeof auditEntrySchema>;

export const shipStatusSchema = z
  .object({
    pluginVersion: z.string(),
    botConfigured: z.boolean(),
    botLogin: z.string(),
    defaultReviewMode: reviewModeSchema,
    defaultReviewEffort: reviewEffortSchema,
    pollIntervalSeconds: z.number().int(),
    watchMaxDays: z.number().int(),
    defaultMaxPushesPerCause: z.number().int(),
    repoCount: z.number().int(),
    activeWatchCount: z.number().int(),
  })
  .strict();

export type ShipStatus = z.infer<typeof shipStatusSchema>;

export const approvalRunRecordSchema = z
  .object({
    id: z.string(),
    repo: z.string(),
    prNumber: z.number().int().min(1),
    headSha: z.string(),
    policySha: z.string(),
    mode: approvalsModeSchema,
    verdictJson: z.string(),
    classifierCacheJson: z.string(),
    statusPosted: z.boolean(),
    reviewPosted: z.boolean(),
    createdAt: z.number().int(),
  })
  .strict();

export const reviewRunRecordSchema = z
  .object({
    id: z.string(),
    watchId: z.string().nullable(),
    repo: z.string(),
    prNumber: z.number().int().min(1),
    headSha: z.string(),
    baseSha: z.string(),
    mode: reviewModeSchema,
    round: z.number().int().min(1),
    seatsJson: z.string(),
    verdict: z.string(),
    meanScore: z.number().nullable(),
    createdAt: z.number().int(),
  })
  .strict();

export const rpcContract = defineRpcContract({
  status: {
    input: z.object({}).strict(),
    output: shipStatusSchema,
  },
  listRepos: {
    input: z.object({}).strict(),
    output: z.array(repoConfigSchema),
  },
  upsertRepo: {
    input: repoUpsertInputSchema,
    output: repoConfigSchema,
  },
  listWatches: {
    input: z
      .object({
        state: z.string().max(40).optional(),
        limit: z.number().int().min(1).max(200).optional(),
      })
      .strict(),
    output: z.array(watchRecordSchema),
  },
  listAudit: {
    input: z
      .object({
        watchId: z.string().max(120).optional(),
        limit: z.number().int().min(1).max(200).optional(),
      })
      .strict(),
    output: z.array(auditEntrySchema),
  },
  listApprovalRuns: {
    input: z
      .object({
        repo: repoSlugSchema.optional(),
        prNumber: z.number().int().min(1).optional(),
        headSha: gitOidSchema.optional(),
        limit: z.number().int().min(1).max(200).optional(),
      })
      .strict(),
    output: z.array(approvalRunRecordSchema),
  },
  listReviewRuns: {
    input: z
      .object({
        repo: repoSlugSchema.optional(),
        prNumber: z.number().int().min(1).optional(),
        headSha: gitOidSchema.optional(),
        limit: z.number().int().min(1).max(200).optional(),
      })
      .strict(),
    output: z.array(reviewRunRecordSchema),
  },
  getWatch: {
    input: z.object({ id: z.string().min(1).max(120) }).strict(),
    output: watchRecordSchema.nullable(),
  },
  pauseWatch: {
    input: z.object({ id: z.string().min(1).max(120) }).strict(),
    output: watchRecordSchema,
  },
  resumeWatch: {
    input: z.object({ id: z.string().min(1).max(120) }).strict(),
    output: watchRecordSchema,
  },
  stopWatch: {
    input: z
      .object({
        id: z.string().min(1).max(120),
        reason: z.string().max(500).optional(),
      })
      .strict(),
    output: watchRecordSchema,
  },
});

export type ShipRpcContract = typeof rpcContract;
