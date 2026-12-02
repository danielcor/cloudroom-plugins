import { performance } from "node:perf_hooks";
import type { PluginInteractionRequest, PluginInteractionResult } from "@get-bb/plugin-sdk";
import type { CheckoutInspection } from "../contract.js";
import type { ShipStore } from "../db.js";
import type { PullRequestSummary, RepoMeta } from "../github/client.js";
import { stripInvisible } from "../safety/never-edit.js";
import { MAX_OUTBOUND_CHARS, validateCommitMessage } from "../safety/outbound-text.js";
import { findSecrets } from "../safety/secrets.js";
import { runPreflight, type PreflightIssue, type PreflightResult } from "./preflight.js";
import { synthesizeCommitMessage, synthesizePrTexts } from "./pr-texts.js";

export const CONFIRM_DWELL_MS = 3500;

const defaultMonotonicMs = (): number => performance.now();

const TITLE_CTRL_RE = /[\r\n\x00-\x1F\x7F\u2028\u2029]/u;
const BODY_CTRL_RE = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F\u2028\u2029]/u;

export interface InspectPublishContextOutput {
  inspection: CheckoutInspection;
  remoteName: string;
  /** Raw single effective push URL from `git remote get-url --push --all <remote>`. */
  rawPushRemoteUrl: string;
  pushUrlCount: number;
  repoMeta: RepoMeta | null;
  existingPr: PullRequestSummary | null;
  inspectedBaseBranch: string;
  aheadCount: number;
  commitSubjects: string[];
  diffText: string;
  diffSecretFinding: { kind: string; line: number } | null;
  localSecretMatchSource: string | null;
  fileFingerprints: Record<string, string>;
  directoryPaths: string[];
  /** Exact tracked paths from `git ls-files -z`. */
  trackedIndexPaths: string[];
  /** Exact pre-staged paths from `git diff --cached --name-only -z`. */
  stagedFiles: string[];
}

export interface PublishChangesInput {
  root: string;
  remote: string;
  expectedRemoteUrl: string;
  repoSlug: string;
  expectedCurrentBranch: string;
  targetBranch: string;
  createBranch: boolean;
  baseBranch: string;
  filesToStage: string[];
  /** Exact set of paths permitted in the created commit delta; host must abort on any extra or missing path. */
  expectedCommitPaths: string[];
  expectedFileFingerprints: Record<string, string>;
  /** Checkout tamper-detection pins captured prior to confirmation/mutation; host must re-verify inside mutation before using checkout state. */
  expectedPins: Record<string, string>;
  commitMessage: string;
  prTitle: string;
  prBody: string;
  draft: boolean;
  createPr: boolean;
  expectedHeadSha: string;
}

export interface PublishChangesOutput {
  ok: boolean;
  branch: string;
  headSha: string | null;
  committed: boolean;
  pushed: boolean;
  prNumber: number | null;
  prUrl: string | null;
  prCreated: boolean;
  error: string | null;
}

export type PublishAuditStore = Pick<ShipStore, "appendAudit">;

export interface PinSnapshotOutput {
  ok: boolean;
  pins: Record<string, string>;
  error: string | null;
}

export interface PinVerifyOutput {
  ok: boolean;
  driftedKey: string | null;
  reason: string | null;
}

export interface LocalSecretsScanOutput {
  ok: boolean;
  matchedSource: string | null;
}

export interface PublishConfirmPayload {
  repoSlug: string;
  isPrivate: boolean;
  remote: string;
  targetBranch: string;
  createBranch: boolean;
  baseBranch: string;
  filesToStage: string[];
  aheadCount: number;
  existingPrNumber: number | null;
  existingPrUrl: string | null;
  commitMessage: string;
  prTitle: string;
  prBody: string;
  draft: boolean;
  warnings: PreflightIssue[];
  dwellMs: number;
}

export interface PublishConfirmResponse {
  approved: boolean;
  prTitle?: string;
  prBody?: string;
  commitMessage?: string;
  draft?: boolean;
}

export interface RunShipPublishOptions {
  hostId: string;
  root: string;
  threadId?: string | null;
  remote?: string;
  requestedBranch?: string;
  baseBranch?: string;
  includeFiles?: readonly string[];
  titleHint?: string;
  bodyHint?: string;
  commitMessageHint?: string;
  draft?: boolean;
  dryRun?: boolean;
  confirm?: boolean;
  skipConfirmation?: boolean;
  allowPublicCommit?: boolean;
  includeFooter?: boolean;
  minDwellMs?: number;
  /** Wall-clock time in ms used for audit timestamps (defaults to `Date.now`). */
  nowMs?: () => number;
  /** Monotonic clock in ms for confirmation dwell timing (defaults to `performance.now()`). */
  monotonicMs?: () => number;
}

export type ShipPublishResult =
  | { status: "blocked"; preflight: PreflightResult }
  | {
      status: "dry_run";
      preflight: PreflightResult;
      commitMessage: string;
      prTitle: string;
      prBody: string;
      usedFallback: boolean;
      fallbackReason: string | null;
    }
  | {
      status: "confirmation_required";
      preflight: PreflightResult;
      commitMessage: string;
      prTitle: string;
      prBody: string;
      reason: string;
    }
  | { status: "cancelled"; preflight: PreflightResult; reason: string }
  | { status: "rejected"; preflight: PreflightResult; reason: string }
  | { status: "unknown"; preflight: PreflightResult; reason: string }
  | { status: "failed"; preflight: PreflightResult; publish: PublishChangesOutput }
  | { status: "published"; preflight: PreflightResult; publish: PublishChangesOutput };

export interface ShipPublishDeps {
  inspectPublishContext: (input: {
    root: string;
    remote?: string;
    baseBranch?: string;
    requestedBranch?: string;
  }) => Promise<InspectPublishContextOutput>;
  publishChanges: (input: PublishChangesInput) => Promise<PublishChangesOutput>;
  requestInput: (req: PluginInteractionRequest) => Promise<PluginInteractionResult>;
  store: PublishAuditStore;
  computePins: (input: { root: string }) => Promise<PinSnapshotOutput>;
  verifyPins: (input: {
    root: string;
    expectedPins: Record<string, string>;
  }) => Promise<PinVerifyOutput>;
  scanOutboundForLocalSecrets: (input: {
    root: string;
    text: string;
  }) => Promise<LocalSecretsScanOutput>;
}

type OutboundTextValidation =
  | { ok: true }
  | { ok: false; action: "publish.invalid_pr_text" | "publish.secret_rejected"; reason: string; secretKind?: string };

function validateOutboundPrFields(prTitle: string, prBody: string): OutboundTextValidation {
  if (!prTitle || prTitle.length > 500) {
    return {
      ok: false,
      action: "publish.invalid_pr_text",
      reason: "PR title must be between 1 and 500 characters.",
    };
  }
  if (TITLE_CTRL_RE.test(prTitle) || stripInvisible(prTitle) !== prTitle) {
    return {
      ok: false,
      action: "publish.invalid_pr_text",
      reason: "PR title contains disallowed line breaks, control characters, or invisible characters.",
    };
  }
  if (!prBody || prBody.length > MAX_OUTBOUND_CHARS) {
    return {
      ok: false,
      action: "publish.invalid_pr_text",
      reason: `PR description must be between 1 and ${MAX_OUTBOUND_CHARS} characters.`,
    };
  }
  if (BODY_CTRL_RE.test(prBody) || stripInvisible(prBody) !== prBody) {
    return {
      ok: false,
      action: "publish.invalid_pr_text",
      reason: "PR description contains disallowed control or invisible characters.",
    };
  }
  const secretHit = findSecrets(prTitle)[0] ?? findSecrets(prBody)[0] ?? findSecrets(`${prTitle}\n${prBody}`)[0];
  if (secretHit) {
    return {
      ok: false,
      action: "publish.secret_rejected",
      reason: `Potential secret detected in PR title/description (${secretHit.kind}).`,
      secretKind: secretHit.kind,
    };
  }
  return { ok: true };
}

function sanitizeExistingPrTitle(rawTitle: string): string {
  return stripInvisible(rawTitle)
    .replace(/[\r\n\x00-\x1F\x7F\u2028\u2029]+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
}

function cloneStringRecord(src: Readonly<Record<string, string>>): Record<string, string> {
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
}

function isValidPinsMap(pins: unknown): pins is Record<string, string> {
  if (typeof pins !== "object" || pins === null || Array.isArray(pins)) return false;
  const keys = Object.keys(pins);
  if (keys.length === 0) return false;
  for (const key of keys) {
    if (key.length === 0 || key.includes("\0")) return false;
    const val = (pins as Record<string, unknown>)[key];
    if (typeof val !== "string" || val.length === 0 || val.includes("\0")) return false;
  }
  return true;
}

function sanitizeMutationError(err: unknown): string {
  const raw = err instanceof Error ? err.message : typeof err === "string" ? err : "";
  let scrubbed = stripInvisible(raw)
    .replace(/[\r\n\x00-\x1F\x7F\u2028\u2029]+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim()
    .replace(/:\/\/[^/\s@]+@/gu, "://[redacted]@")
    .replace(/\b[A-Za-z0-9._-]+:[^/\s@]+@/gu, "[redacted]@");
  if (!scrubbed) return "transport interrupted";
  if (findSecrets(scrubbed).length > 0) {
    return "error details redacted due to potential secret content";
  }
  if (scrubbed.length > 300) {
    scrubbed = `${scrubbed.slice(0, 297)}...`;
  }
  return scrubbed;
}

/**
 * Deterministic publish orchestrator: resolves base/target context, runs preflight
 * guardrails, synthesizes commit/PR text, enforces mandatory local-secret scans before
 * preview/card exposure and after edits, enforces interactive confirmation + monotonic
 * dwell timing, verifies checkout pins & file fingerprints, forwards pins/commit paths to
 * mutation, and records structured audit entries including unknown transport outcomes.
 */
export async function runShipPublish(
  opts: RunShipPublishOptions,
  deps: ShipPublishDeps,
): Promise<ShipPublishResult> {
  const actor = opts.threadId ? "thread" : "cli";
  const nowMs = opts.nowMs ?? Date.now;
  const monotonicMs = opts.monotonicMs ?? defaultMonotonicMs;
  const minDwellMs =
    opts.minDwellMs !== undefined && Number.isFinite(opts.minDwellMs) && opts.minDwellMs >= 0
      ? opts.minDwellMs
      : CONFIRM_DWELL_MS;
  const nonInteractive = !opts.threadId || Boolean(opts.skipConfirmation);

  const inspectContextForBase = (baseBranchOverride?: string) =>
    deps.inspectPublishContext({
      root: opts.root,
      ...(opts.remote ? { remote: opts.remote } : {}),
      ...(baseBranchOverride
        ? { baseBranch: baseBranchOverride }
        : opts.baseBranch
          ? { baseBranch: opts.baseBranch }
          : {}),
      ...(opts.requestedBranch ? { requestedBranch: opts.requestedBranch } : {}),
    });

  const runPreflightWithContext = (context: InspectPublishContextOutput): PreflightResult =>
    runPreflight({
      inspection: context.inspection,
      remoteName: context.remoteName,
      rawPushRemoteUrl: context.rawPushRemoteUrl,
      pushUrlCount: context.pushUrlCount,
      repoMeta: context.repoMeta,
      existingPr: context.existingPr,
      aheadCount: context.aheadCount,
      diffSecretFinding: context.diffSecretFinding,
      localSecretMatchSource: context.localSecretMatchSource,
      fileFingerprints: context.fileFingerprints,
      directoryPaths: context.directoryPaths,
      trackedIndexPaths: context.trackedIndexPaths,
      stagedFiles: context.stagedFiles,
      requestedBranch: opts.requestedBranch,
      baseBranch: opts.baseBranch,
      includeFiles: opts.includeFiles,
      nonInteractive,
      allowPublicCommit: opts.allowPublicCommit,
    });

  let ctx = await inspectContextForBase();
  let preflight = runPreflightWithContext(ctx);

  if (preflight.resolvedBaseBranch !== null && ctx.inspectedBaseBranch !== preflight.resolvedBaseBranch) {
    ctx = await inspectContextForBase(preflight.resolvedBaseBranch);
    preflight = runPreflightWithContext(ctx);
  }

  if (!preflight.ok || !preflight.plan) {
    deps.store.appendAudit({
      ts: nowMs(),
      actor,
      action: "publish.preflight_blocked",
      outcome: "blocked",
      detail: {
        hostId: opts.hostId,
        blockers: preflight.blockers.map((b) => b.code),
      },
    });
    return { status: "blocked", preflight };
  }

  const plan = preflight.plan;
  if (ctx.inspectedBaseBranch !== plan.baseBranch) {
    const reason = `Inspected base branch "${ctx.inspectedBaseBranch}" does not match resolved base branch "${plan.baseBranch}".`;
    deps.store.appendAudit({
      ts: nowMs(),
      actor,
      action: "publish.base_mismatch",
      outcome: "rejected",
      detail: {
        repo: plan.repoSlug,
        branch: plan.targetBranch,
        inspectedBaseBranch: ctx.inspectedBaseBranch,
        expectedBaseBranch: plan.baseBranch,
      },
    });
    return { status: "rejected", preflight, reason };
  }

  if (
    typeof deps.computePins !== "function" ||
    typeof deps.verifyPins !== "function" ||
    typeof deps.scanOutboundForLocalSecrets !== "function"
  ) {
    const reason =
      "Mandatory publish safety dependencies (computePins, verifyPins, scanOutboundForLocalSecrets) are missing.";
    deps.store.appendAudit({
      ts: nowMs(),
      actor,
      action: "publish.safety_deps_missing",
      outcome: "rejected",
      detail: { repo: plan.repoSlug, branch: plan.targetBranch, reason },
    });
    return { status: "rejected", preflight, reason };
  }

  let commitMessage = "";
  if (plan.filesToStage.length > 0) {
    const commitSynth = synthesizeCommitMessage({
      branch: plan.targetBranch,
      changedFiles: plan.filesToStage,
      hint: opts.commitMessageHint,
    });
    if (!commitSynth.ok) {
      const reason = `Invalid commit message: ${commitSynth.reason}`;
      deps.store.appendAudit({
        ts: nowMs(),
        actor,
        action: "publish.invalid_commit_msg",
        outcome: "rejected",
        detail: { repo: plan.repoSlug, branch: plan.targetBranch, reason },
      });
      return { status: "rejected", preflight, reason };
    }
    commitMessage = commitSynth.message;
  }

  const textSynth = synthesizePrTexts({
    branch: plan.targetBranch,
    commitSubjects: ctx.commitSubjects,
    changedFiles: plan.filesToStage,
    diffText: ctx.diffText,
    titleHint: opts.titleHint,
    bodyHint: opts.bodyHint,
    includeFooter: opts.includeFooter,
  });

  let prTitle: string;
  if (plan.existingPr) {
    if (opts.titleHint !== undefined && opts.titleHint.trim() !== "") {
      prTitle = opts.titleHint.trim();
    } else {
      prTitle = sanitizeExistingPrTitle(ctx.existingPr?.title ?? "") || textSynth.title;
    }
  } else {
    prTitle = textSynth.title;
  }
  let prBody = textSynth.body;
  let draft = opts.draft ?? plan.existingPr?.isDraft ?? false;

  const checkPrFields = (): boolean => {
    const textCheck = validateOutboundPrFields(prTitle, prBody);
    if (textCheck.ok) return true;
    deps.store.appendAudit({
      ts: nowMs(),
      actor,
      action: textCheck.action,
      outcome: "rejected",
      detail: {
        repo: plan.repoSlug,
        branch: plan.targetBranch,
        ...(textCheck.secretKind ? { kind: textCheck.secretKind } : { reason: textCheck.reason }),
      },
    });
    rejectedReason = textCheck.reason;
    return false;
  };

  let rejectedReason = "";
  if (!checkPrFields()) {
    return { status: "rejected", preflight, reason: rejectedReason };
  }

  const scanOutboundLocalSecrets = async (): Promise<{ ok: true } | { ok: false; reason: string }> => {
    const textToScan = [plan.filesToStage.length > 0 ? commitMessage : "", prTitle, prBody]
      .filter(Boolean)
      .join("\n");
    const localScan = await deps.scanOutboundForLocalSecrets({ root: opts.root, text: textToScan });
    if (!localScan.ok) {
      const matchedSource = localScan.matchedSource ?? "unknown";
      const reason = `Potential local secret or incomplete credential scan blocked outbound publish text (${matchedSource}).`;
      deps.store.appendAudit({
        ts: nowMs(),
        actor,
        action: "publish.secret_rejected",
        outcome: "rejected",
        detail: { repo: plan.repoSlug, branch: plan.targetBranch, matchedSource },
      });
      return { ok: false, reason };
    }
    return { ok: true };
  };

  const preExposeScan = await scanOutboundLocalSecrets();
  if (!preExposeScan.ok) {
    return { status: "rejected", preflight, reason: preExposeScan.reason };
  }

  if (opts.dryRun) {
    return {
      status: "dry_run",
      preflight,
      commitMessage,
      prTitle,
      prBody,
      usedFallback: textSynth.usedFallback,
      fallbackReason: textSynth.fallbackReason,
    };
  }

  const capturePinSnapshot = async (): Promise<{ ok: true; snap: PinSnapshotOutput } | { ok: false; reason: string }> => {
    const snap = await deps.computePins({ root: opts.root });
    if (!snap.ok || !isValidPinsMap(snap.pins)) {
      const reason = snap.error || "Failed to capture checkout tamper-detection pins.";
      deps.store.appendAudit({
        ts: nowMs(),
        actor,
        action: "publish.pins_failed",
        outcome: "rejected",
        detail: { repo: plan.repoSlug, branch: plan.targetBranch, reason },
      });
      return { ok: false, reason };
    }
    return { ok: true, snap: { ...snap, pins: cloneStringRecord(snap.pins) } };
  };

  let pinSnap: PinSnapshotOutput;

  if (opts.threadId && !opts.skipConfirmation) {
    const pinCapture = await capturePinSnapshot();
    if (!pinCapture.ok) {
      return { status: "rejected", preflight, reason: pinCapture.reason };
    }
    pinSnap = pinCapture.snap;

    const requestedAtMonotonicMs = monotonicMs();
    const payload: PublishConfirmPayload = {
      repoSlug: plan.repoSlug,
      isPrivate: plan.isPrivate,
      remote: plan.remote,
      targetBranch: plan.targetBranch,
      createBranch: plan.createBranch,
      baseBranch: plan.baseBranch,
      filesToStage: plan.filesToStage,
      aheadCount: plan.aheadCount,
      existingPrNumber: plan.existingPr?.number ?? null,
      existingPrUrl: plan.existingPr?.url ?? null,
      commitMessage,
      prTitle,
      prBody,
      draft,
      warnings: preflight.warnings,
      dwellMs: minDwellMs,
    };

    const res = await deps.requestInput({
      threadId: opts.threadId,
      rendererId: "ship-publish-confirm",
      title: "Confirm Ship & Publish PR",
      payload: payload as unknown as PluginInteractionRequest["payload"],
      describeSubmission: (val) => {
        const obj =
          typeof val === "object" && val !== null && !Array.isArray(val)
            ? (val as Partial<PublishConfirmResponse>)
            : {};
        return {
          title: obj.approved === true ? `Approved push to ${plan.targetBranch}` : "Cancelled publish",
          detail: `Repo: \`${plan.repoSlug}\` → \`${plan.baseBranch}\` (${plan.filesToStage.length} file(s) staged)`,
        };
      },
    });

    if (res.outcome !== "submitted") {
      const cancelReason = res.reason || res.outcome;
      deps.store.appendAudit({
        ts: nowMs(),
        actor,
        action: "publish.cancelled",
        outcome: "cancelled",
        detail: { repo: plan.repoSlug, branch: plan.targetBranch, reason: cancelReason },
      });
      return { status: "cancelled", preflight, reason: cancelReason };
    }

    const rawSub = res.value;
    const isPlainObj = typeof rawSub === "object" && rawSub !== null && !Array.isArray(rawSub);
    const sub = (isPlainObj ? rawSub : {}) as Record<string, unknown>;
    if (sub.approved !== true) {
      deps.store.appendAudit({
        ts: nowMs(),
        actor,
        action: "publish.cancelled",
        outcome: "cancelled",
        detail: { repo: plan.repoSlug, branch: plan.targetBranch, reason: "user_declined" },
      });
      return { status: "cancelled", preflight, reason: "user_declined" };
    }

    const submittedAtMonotonicMs = monotonicMs();
    const elapsedMs = submittedAtMonotonicMs - requestedAtMonotonicMs;
    if (
      !Number.isFinite(requestedAtMonotonicMs) ||
      !Number.isFinite(submittedAtMonotonicMs) ||
      !Number.isFinite(elapsedMs) ||
      elapsedMs < minDwellMs
    ) {
      const reason = `Confirmation submitted before ${(minDwellMs / 1000).toFixed(1)}s dwell period elapsed.`;
      deps.store.appendAudit({
        ts: nowMs(),
        actor,
        action: "publish.dwell_rejected",
        outcome: "rejected",
        detail: {
          repo: plan.repoSlug,
          branch: plan.targetBranch,
          monotonicClockStartMs: Number.isFinite(requestedAtMonotonicMs) ? requestedAtMonotonicMs : null,
          monotonicClockEndMs: Number.isFinite(submittedAtMonotonicMs) ? submittedAtMonotonicMs : null,
          elapsedMs: Number.isFinite(elapsedMs) ? elapsedMs : null,
          minDwellMs,
        },
      });
      return { status: "rejected", preflight, reason };
    }

    if (
      (sub.prTitle !== undefined && typeof sub.prTitle !== "string") ||
      (sub.prBody !== undefined && typeof sub.prBody !== "string") ||
      (sub.commitMessage !== undefined && typeof sub.commitMessage !== "string") ||
      (sub.draft !== undefined && typeof sub.draft !== "boolean")
    ) {
      const reason = "Confirmation payload contained malformed field types.";
      deps.store.appendAudit({
        ts: nowMs(),
        actor,
        action: "publish.invalid_pr_text",
        outcome: "rejected",
        detail: { repo: plan.repoSlug, branch: plan.targetBranch, reason },
      });
      return { status: "rejected", preflight, reason };
    }

    if (typeof sub.prTitle === "string") prTitle = sub.prTitle.trim();
    if (typeof sub.prBody === "string") prBody = sub.prBody.trim();
    if (typeof sub.commitMessage === "string" && plan.filesToStage.length > 0) {
      commitMessage = sub.commitMessage.trim();
    }
    if (typeof sub.draft === "boolean") draft = sub.draft;

    if (!checkPrFields()) {
      return { status: "rejected", preflight, reason: rejectedReason };
    }

    if (plan.filesToStage.length > 0) {
      const cmCheck = validateCommitMessage(commitMessage);
      if (!cmCheck.ok) {
        const reason = `Invalid commit message: ${cmCheck.reason}`;
        deps.store.appendAudit({
          ts: nowMs(),
          actor,
          action: "publish.invalid_commit_msg",
          outcome: "rejected",
          detail: { repo: plan.repoSlug, branch: plan.targetBranch, reason },
        });
        return { status: "rejected", preflight, reason };
      }
    }

    const postEditScan = await scanOutboundLocalSecrets();
    if (!postEditScan.ok) {
      return { status: "rejected", preflight, reason: postEditScan.reason };
    }
  } else if (!opts.skipConfirmation && !opts.confirm) {
    return {
      status: "confirmation_required",
      preflight,
      commitMessage,
      prTitle,
      prBody,
      reason: "Pass --confirm to publish without an interactive confirmation card, or run inside a Cloudroom thread.",
    };
  } else {
    const pinCapture = await capturePinSnapshot();
    if (!pinCapture.ok) {
      return { status: "rejected", preflight, reason: pinCapture.reason };
    }
    pinSnap = pinCapture.snap;
  }

  const expectedPins = cloneStringRecord(pinSnap.pins);
  const pinVerify = await deps.verifyPins({ root: opts.root, expectedPins: cloneStringRecord(expectedPins) });
  if (!pinVerify.ok) {
    const reason = pinVerify.reason || `Checkout pin drift detected (${pinVerify.driftedKey ?? "unknown"}).`;
    deps.store.appendAudit({
      ts: nowMs(),
      actor,
      action: "publish.pin_drift",
      outcome: "rejected",
      detail: {
        repo: plan.repoSlug,
        branch: plan.targetBranch,
        driftedKey: pinVerify.driftedKey,
        reason,
      },
    });
    return { status: "rejected", preflight, reason };
  }

  let rawPublish: PublishChangesOutput;
  try {
    rawPublish = await deps.publishChanges({
      root: opts.root,
      remote: plan.remote,
      expectedRemoteUrl: plan.remoteUrl,
      repoSlug: plan.repoSlug,
      expectedCurrentBranch: plan.expectedCurrentBranch,
      targetBranch: plan.targetBranch,
      createBranch: plan.createBranch,
      baseBranch: plan.baseBranch,
      filesToStage: [...plan.filesToStage],
      expectedCommitPaths: [...plan.expectedCommitPaths],
      expectedFileFingerprints: cloneStringRecord(plan.expectedFileFingerprints),
      expectedPins: cloneStringRecord(expectedPins),
      commitMessage,
      prTitle,
      prBody,
      draft,
      createPr: plan.existingPr === null,
      expectedHeadSha: plan.expectedHeadSha,
    });
  } catch (err) {
    const sanitizedError = sanitizeMutationError(err);
    const reason = `Publish outcome unknown after mutation interruption: ${sanitizedError}`;
    deps.store.appendAudit({
      ts: nowMs(),
      actor,
      action: "publish.unknown_outcome",
      outcome: "unknown",
      detail: {
        repo: plan.repoSlug,
        branch: plan.targetBranch,
        expectedHeadSha: plan.expectedHeadSha,
        error: sanitizedError,
      },
    });
    return { status: "unknown", preflight, reason };
  }

  const publish: PublishChangesOutput =
    rawPublish.ok && !rawPublish.prCreated && plan.existingPr
      ? {
          ...rawPublish,
          prNumber: rawPublish.prNumber ?? plan.existingPr.number,
          prUrl: rawPublish.prUrl ?? plan.existingPr.url,
        }
      : rawPublish;

  deps.store.appendAudit({
    ts: nowMs(),
    actor,
    action: publish.ok ? "publish.succeeded" : "publish.failed",
    outcome: publish.ok ? "ok" : "error",
    detail: {
      repo: plan.repoSlug,
      branch: publish.branch,
      headSha: publish.headSha,
      prNumber: publish.prNumber,
      prCreated: publish.prCreated,
      ...(publish.error ? { error: publish.error } : {}),
    },
  });

  return publish.ok
    ? { status: "published", preflight, publish }
    : { status: "failed", preflight, publish };
}
