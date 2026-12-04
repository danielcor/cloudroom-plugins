import { performance } from "node:perf_hooks";
import type { PluginInteractionRequest, PluginInteractionResult } from "@get-bb/plugin-sdk";
import { PUBLISH_ERROR_CODES, type CheckoutInspection, type PublishErrorCode } from "../contract.js";
import type { ShipStore } from "../db.js";
import type { PullRequestSummary, RepoMeta } from "../github/client.js";
import { stripInvisible } from "../safety/never-edit.js";
import { MAX_OUTBOUND_CHARS, validateCommitMessage } from "../safety/outbound-text.js";
import { findSecrets } from "../safety/secrets.js";
import {
  buildCanonicalPrUrl,
  runPreflight,
  validateAndCanonicalizePrUrl,
  type PreflightIssue,
  type PreflightResult,
  type PublishPlan,
} from "./preflight.js";
import { synthesizeCommitMessage, synthesizePrTexts } from "./pr-texts.js";

export { PUBLISH_ERROR_CODES, type PublishErrorCode };

export const CONFIRM_DWELL_MS = 3500;

const PUBLISH_ERROR_MESSAGES: Readonly<Record<PublishErrorCode, string>> = {
  pin_drift: "Checkout safety pins drifted before mutation.",
  head_mismatch: "Repository HEAD changed before mutation.",
  branch_mismatch: "Checked-out branch changed before mutation.",
  remote_mismatch: "Push remote destination changed before mutation.",
  fingerprint_mismatch: "Selected file contents changed before mutation.",
  tree_oid_mismatch: "Staged commit tree did not match the inspected candidate tree.",
  commit_delta_mismatch: "Staged commit delta did not match the approved paths.",
  git_stage_failed: "Failed to stage approved files.",
  git_commit_failed: "Failed to create publish commit.",
  git_push_failed: "Git push failed.",
  pr_create_failed: "Failed to create or update pull request.",
  transport_disconnected: "Publish transport disconnected; outcome is unknown.",
  timeout: "Publish operation timed out; outcome is unknown.",
  mutation_failed: "Publish mutation failed.",
  unknown_outcome: "Publish mutation was interrupted; outcome is unknown.",
};

type PublishErrorPhase = "unknown" | "pre_commit" | "push" | "pr_create" | "any";

const PUBLISH_ERROR_PHASES: Readonly<Record<PublishErrorCode, PublishErrorPhase>> = {
  pin_drift: "pre_commit",
  head_mismatch: "pre_commit",
  branch_mismatch: "pre_commit",
  remote_mismatch: "pre_commit",
  fingerprint_mismatch: "pre_commit",
  tree_oid_mismatch: "pre_commit",
  commit_delta_mismatch: "pre_commit",
  git_stage_failed: "pre_commit",
  git_commit_failed: "pre_commit",
  git_push_failed: "push",
  pr_create_failed: "pr_create",
  transport_disconnected: "unknown",
  timeout: "unknown",
  mutation_failed: "any",
  unknown_outcome: "unknown",
};
const GIT_OID_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;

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
  inspectedBaseSha: string | null;
  aheadCount: number;
  commitSubjects: string[];
  diffText: string;
  diffSecretFinding: { kind: string; line: number } | null;
  localSecretMatchSource: string | null;
  fileFingerprints: Record<string, string>;
  directoryPaths: string[];
  /** Strict UTF-8 paths from `git ls-files -z`. */
  trackedIndexPaths: string[];
  /** Strict UTF-8 pre-staged paths from `git diff --cached --no-renames --ignore-submodules=none --name-only -z`. */
  stagedFiles: string[];
  /**
   * Strict UTF-8 commit-delta paths computed in a disposable candidate index after staging approved paths
   * (preserving source index mtime across disposable copies so Git's racy-git smudge checks hold).
   * All disposable-index inspection commands (`write-tree`, `ls-files`, `add`, `diff --cached`) MUST pass
   * `-c core.splitIndex=false -c splitIndex.sharedIndexExpire=never` (and live `status` MUST use `--no-optional-locks`)
   * so inspection never writes/expires `<gitDir>/sharedindex.*` or mutates live `<gitDir>/index`.
   */
  candidateCommitPaths: string[];
  /** Git tree OID from `git write-tree` on the exact candidate index whose diff was scanned, or `null` when no commit delta exists. */
  candidateTreeOid: string | null;
  /** Git tree OID (`git write-tree`) of a frozen disposable copy of the live index at inspection time (with split-index writes/expiry disabled). */
  indexTreeOid: string;
  /** True when any raw `-z` Git path output from status, index, or candidate diff contained invalid UTF-8 bytes. */
  hasInvalidUtf8Paths: boolean;
}

export interface PublishChangesInput {
  root: string;
  remote: string;
  expectedRemoteUrl: string;
  repoSlug: string;
  expectedCurrentBranch: string;
  /**
   * Checked-out target branch ref name. Host MUST NEVER stage onto live `<gitDir>/index` before acquiring
   * `<gitDir>/index.lock`, and MUST refuse to start if a pending `<gitDir>/ship-publish-recovery.json` exists
   * (failing closed without deleting it). All disposable-index Git commands MUST pass
   * `-c core.splitIndex=false -c splitIndex.sharedIndexExpire=never` so split-index shared files backing the live
   * index are never pruned or mutated on abort, staged bytes copied into `<gitDir>/index.lock` MUST be flattened
   * (`git -c core.splitIndex=false -c splitIndex.sharedIndexExpire=never update-index --no-split-index`) into a
   * self-contained index, and `<gitDir>/index.lock` MUST preserve the prepared disposable index's floored timestamp
   * (`futimesSync`) before `fsync` so racy-git worktree edit checks still trigger after installation. Execute the atomic
   * `git update-ref` transaction (with `--no-recurse` direct-ref verification and, on `createBranch && files`, exclusive
   * `<commonDir>/refs/heads/<expectedCurrentBranch>.lock`), persist `<gitDir>/ship-publish-recovery.json` with strict
   * directory `fsync` before `commit\0` when `filesToStage.length > 0` (aborting before `commit\0` on error), install
   * `<gitDir>/index.lock` onto `<gitDir>/index` under a re-acquired `verify HEAD <targetOid>` ref lock with strict
   * directory `fsync`, retain both `<gitDir>/index.lock` and `<gitDir>/ship-publish-recovery.json` on `commit\0`/drift/rename/dir-fsync
   * failure (reporting `unknown_outcome`), and push unambiguously using `<targetOid>^{commit}:refs/heads/<targetBranch>`.
   * When skipping push (`pushed: false`) on an existing PR with no commit delta, host MUST live-verify remote
   * `refs/heads/<targetBranch>` inside mutation and return the observed OID in `PublishChangesOutput.remoteHeadSha`
   * (pushing or failing with `git_push_failed` if drifted).
   */
  targetBranch: string;
  createBranch: boolean;
  baseBranch: string;
  expectedBaseSha: string;
  filesToStage: string[];
  /**
   * Exact set of paths permitted in the created commit delta, verified with
   * `--no-renames --ignore-submodules=none --name-only -z` decoded strictly as UTF-8
   * (distinct from `filesToStage` when staging restores or resolves pre-staged diffs).
   */
  expectedCommitPaths: string[];
  /**
   * Exact Git tree OID (`git write-tree`) bound from inspect -> preflight -> commit -> push, or `null`
   * when `expectedCommitPaths` is empty. When non-null, host MUST:
   * 1. fail closed if `<gitDir>/ship-publish-recovery.json` exists (without deleting it); otherwise acquire
   *    `<gitDir>/index.lock` exclusively via `O_CREAT | O_EXCL | O_WRONLY | O_NOFOLLOW` (fail closed on `EEXIST`),
   *    copy `<gitDir>/index` (if present) to a disposable `<tmpIndex>` while preserving floored source index timestamps
   *    so Git's racy-git smudge checks remain intact across second boundaries, and verify via
   *    `git -c core.splitIndex=false -c splitIndex.sharedIndexExpire=never write-tree` with `GIT_INDEX_FILE=<tmpIndex>`
   *    that the frozen live index equals `expectedIndexTreeOid` (aborting with `tree_oid_mismatch` and unlinking only
   *    our own lock without modifying live `<gitDir>/index` or `<gitDir>/sharedindex.*` on drift),
   * 2. when `filesToStage.length > 0`, run all disposable-index commands (`ls-files`, `add`, `update-index`, `diff --cached`,
   *    `write-tree`) against `<tmpIndex>` with `-c core.splitIndex=false -c splitIndex.sharedIndexExpire=never`, flatten via
   *    `update-index --no-split-index` so live `<gitDir>/sharedindex.*` is untouched and the result is self-contained, verify
   *    `diff --cached --no-renames --ignore-submodules=none --name-only -z <expectedHeadSha>` decoded strictly as UTF-8
   *    matches `expectedCommitPaths` (else `commit_delta_mismatch`) and `write-tree === expectedTreeOid` (else `tree_oid_mismatch`),
   *    then write `<tmpIndex>` into our held `<gitDir>/index.lock` fd, apply the prepared disposable index's floored timestamp
   *    (`atime`, `min(postAddMtimeSec, finalDispMtimeSec)`) via `futimesSync` so racy-git worktree edits remain detectable
   *    after rename, then `fsync` + `close` (leaving live `<gitDir>/index` untouched),
   * 3. commit directly from `<expectedTreeOid>` with parent `<expectedHeadSha>` (`git commit-tree <expectedTreeOid> -p <expectedHeadSha>`)
   *    and verify `<verifiedCommitOid>^{tree} === expectedTreeOid` and parent `<expectedHeadSha>`,
   * 4. execute the atomic `git update-ref` transaction (`start\0` ... `prepare\0` ... `commit\0`/`abort\0`) while `<gitDir>/index.lock` is held:
   *    - when `createBranch === false` (`targetBranch === expectedCurrentBranch`): run `git update-ref --stdin -z`
   *      (`start\0update HEAD\0<verifiedCommitOid>\0<expectedHeadSha>\0prepare\0`); at `prepare: ok`, verify
   *      `git symbolic-ref --no-recurse -q HEAD === refs/heads/<targetBranch>` AND verify `refs/heads/<targetBranch>` is a direct
   *      (non-symbolic) ref (`git symbolic-ref -q refs/heads/<targetBranch>` exits `1`, aborting with `branch_mismatch` otherwise), then `commit\0`,
   *    - when `createBranch === true` (`targetBranch !== expectedCurrentBranch`): verify `git rev-parse --show-ref-format`
   *      is `"files"` or `"reftable"` (fail closed otherwise) and run `git update-ref --no-deref --stdin -z`
   *      (fail closed if Git lacks `symref-update`; never fall back to `git symbolic-ref`) with
   *      `start\0create refs/heads/<targetBranch>\0<verifiedCommitOid>\0symref-update HEAD\0refs/heads/<targetBranch>\0ref\0refs/heads/<expectedCurrentBranch>\0prepare\0`;
   *      at `prepare: ok`, on `"files"` acquire `<commonDir>/refs/heads/<expectedCurrentBranch>.lock` exclusively
   *      (`O_CREAT | O_EXCL | O_WRONLY | O_NOFOLLOW`, creating parent dirs if packed; fail closed on `EEXIST`), then under the source lock
   *      (or global reftable lock) verify `refs/heads/<expectedCurrentBranch>` is a direct ref (`git symbolic-ref -q refs/heads/<expectedCurrentBranch>` exits `1`,
   *      else `abort\0` + `branch_mismatch`) AND `git rev-parse --verify refs/heads/<expectedCurrentBranch>^{commit} === expectedHeadSha`
   *      (else `abort\0` + `head_mismatch`), then `commit\0`,
   * 5. when `filesToStage.length > 0`, BEFORE dispatching `commit\0` on the prepared transaction, atomically persist
   *    `<gitDir>/ship-publish-recovery.json` (temp file via `O_CREAT | O_EXCL | O_WRONLY | O_NOFOLLOW` + `fsync` + `close` + `rename` + strict dir `fsync`,
   *    never swallowing directory `fsync` errors: on persist/sync failure, abort the ref transaction before `commit\0` so `HEAD` never advances)
   *    containing `{ version: 1, createBranch, expectedCurrentBranch, targetBranch, expectedHeadSha, targetOid, expectedIndexTreeOid, expectedTargetTreeOid, preparedIndexSha256 }`;
   *    once `commit\0` is dispatched, NEVER unlink `<gitDir>/index.lock` or `<gitDir>/ship-publish-recovery.json` in `finally` or error paths.
   *    After `commit: ok` (exit `0`), release any source ref lock and install `<gitDir>/index.lock` via the exact locked finish path:
   *    re-acquire a `verify HEAD <targetOid>` ref lock (`git update-ref --stdin -z`), re-verify direct `HEAD -> refs/heads/<targetBranch>` at `<targetOid>`,
   *    expected parent/tree, live `<gitDir>/index === expectedIndexTreeOid`, and `index.lock` SHA-256/tree under the held lock, atomically `rename`
   *    `<gitDir>/index.lock` onto `<gitDir>/index`, run strict `<gitDir>` directory `fsync` while holding the lock (retaining `<gitDir>/ship-publish-recovery.json`
   *    and reporting `unknown_outcome` on any ref drift, rename failure, or post-rename dir `fsync` failure, and retaining `<gitDir>/index.lock` too whenever rename did not run),
   *    commit the `verify` lock, and only after post-rename dir `fsync` succeeds, unlink `<gitDir>/ship-publish-recovery.json` followed by strict `<gitDir>` dir `fsync`.
   *    Verified recovery from `<gitDir>/ship-publish-recovery.json` MUST validate non-symlink files, OID/SHA-256 bindings, and frozen index trees with
   *    split-index writes/expiry disabled: (a) finish-install checks committed `HEAD`/branch refs and `expectedTargetTreeOid` under a `verify HEAD <targetOid>` lock,
   *    on stale post-rename recovery (`already_installed`) runs strict `<gitDir>` dir `fsync` before unlinking the journal (followed by dir `fsync`), or verifies live
   *    `<gitDir>/index === expectedIndexTreeOid`, renames `index.lock` onto `index` under the lock, runs strict dir `fsync`, unlinks the journal, and dir-syncs;
   *    (b) pre-push rollback verifies valid `index.lock` and live `<gitDir>/index === expectedIndexTreeOid` (or cleans a stale journal when only `unlink(recoveryPath)`
   *    remained after ref revert), CAS-rolls back committed `HEAD` (`update HEAD <expectedHeadSha> <targetOid>` when `!createBranch`; single atomic `--no-deref`
   *    `symref-update HEAD refs/heads/<expectedCurrentBranch> ref refs/heads/<targetBranch>` under dual branch locks/`reftable` when `createBranch`, retaining the
   *    unpushed `refs/heads/<targetBranch>` ref cleanly so another worktree cannot lose its checked-out branch, and resuming safely via `verify HEAD <expectedHeadSha>`
   *    without touching `targetBranch` if interrupted after `HEAD` restore), or verifies uncommitted state under `verify HEAD <expectedHeadSha>` before unlinking `index.lock`
   *    (with strict dir `fsync`) and unlinking the journal (with strict dir `fsync`); and
   *    (c) fails closed without deleting `index.lock` or mutating refs on any ref drift, symbolic branch, tampered `index.lock`, or unexpected live index tree, and
   * 6. push unambiguously using `<verifiedCommitOid>^{commit}:refs/heads/<targetBranch>`.
   */
  expectedTreeOid: string | null;
  /**
   * Exact Git tree OID (`git write-tree`) of the pre-stage live index captured at inspection time;
   * host MUST verify the frozen live index still equals `expectedIndexTreeOid` under `<gitDir>/index.lock`
   * (with `-c core.splitIndex=false -c splitIndex.sharedIndexExpire=never`) before staging in a disposable index or swapping `<gitDir>/index`.
   */
  expectedIndexTreeOid: string;
  expectedFileFingerprints: Record<string, string>;
  /** Checkout tamper-detection pins captured prior to confirmation/mutation; host must re-verify inside mutation before using checkout state. */
  expectedPins: Record<string, string>;
  commitMessage: string;
  prTitle: string;
  prBody: string;
  draft: boolean;
  createPr: boolean;
  /**
   * Expected current HEAD OID (parent of any created commit, and exact commit OID pushed when not committing;
   * when `expectedCommitPaths` is empty, execute the same locked disposable-index verification against `expectedIndexTreeOid`
   * with `-c core.splitIndex=false -c splitIndex.sharedIndexExpire=never` (and if `filesToStage.length > 0`, stage into `<tmpIndex>`,
   * flatten via `update-index --no-split-index`, preserve prepared timestamp via `futimesSync` on `index.lock`, strictly dir-sync
   * `<gitDir>/ship-publish-recovery.json` before `commit\0`, retain `index.lock` + journal on partial/drift/dir-fsync failure,
   * and verify resulting tree equals `<expectedHeadSha>^{tree}`), run the atomic `git update-ref` transaction with `verify HEAD\0<expectedHeadSha>\0` under `--stdin -z`
   * when `!createBranch` or `create refs/heads/<targetBranch>\0<expectedHeadSha>\0` + `symref-update HEAD` under `--no-deref --stdin -z` when `createBranch`,
   * verify `--no-recurse` direct target/source ref and `<expectedHeadSha>` under locks, atomically swap `<gitDir>/index.lock` onto `<gitDir>/index`
   * under a re-acquired `verify HEAD` lock with strict dir `fsync` only after `commit: ok` when `filesToStage.length > 0`, unlink the recovery journal only after
   * post-rename dir `fsync` succeeds, and push `<expectedHeadSha>^{commit}:refs/heads/<targetBranch>`).
   */
  expectedHeadSha: string;
}

export interface PublishChangesOutput {
  ok: boolean;
  /** Planned `targetBranch` or `expectedCurrentBranch` (never an unvalidated raw ref string). */
  branch: string;
  /**
   * Last verified publish commit OID (newly created verified commit when `committed` is `true`,
   * `expectedHeadSha` when `!committed && pushed`, or `expectedHeadSha | null` when `!committed && !pushed`).
   */
  headSha: string | null;
  /**
   * Live checkout `HEAD` OID observed during pre-mutation drift checks (`head_mismatch`, `branch_mismatch`, `pin_drift`),
   * or `null` when not reporting checkout drift; distinct from `headSha`.
   */
  observedHeadSha: string | null;
  committed: boolean;
  /** Verified tree OID (`<headSha>^{tree}`) of the created commit (`expectedTreeOid`), or `null` when `committed` is `false`. */
  committedTreeOid: string | null;
  pushed: boolean;
  /**
   * Live remote `refs/heads/<targetBranch>` OID observed by host during mutation, or `null` when not observed;
   * required to equal `expectedHeadSha` before accepting `ok: true, pushed: false`.
   */
  remoteHeadSha: string | null;
  prNumber: number | null;
  prUrl: string | null;
  prCreated: boolean;
  errorCode?: PublishErrorCode | null;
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
  expectedCommitPaths: string[];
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

export interface UnknownPublishObservation {
  headSha: string | null;
  committed: boolean;
  pushed: boolean;
  remoteHeadSha: string | null;
  prNumber: number | null;
  prUrl: string | null;
  prCreated: boolean;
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
  | {
      status: "unknown";
      preflight: PreflightResult;
      errorCode: PublishErrorCode;
      reason: string;
      observed?: UnknownPublishObservation;
    }
  | { status: "failed"; preflight: PreflightResult; publish: PublishChangesOutput }
  | { status: "published"; preflight: PreflightResult; publish: PublishChangesOutput };

export interface ShipPublishDeps {
  inspectPublishContext: (input: {
    root: string;
    remote?: string;
    baseBranch?: string;
    requestedBranch?: string;
    includeFiles?: readonly string[];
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

function resolveAllowedErrorCode(candidate: unknown, fallback: PublishErrorCode): PublishErrorCode {
  if (typeof candidate === "string" && Object.hasOwn(PUBLISH_ERROR_MESSAGES, candidate)) {
    return candidate as PublishErrorCode;
  }
  return fallback;
}

function readOwnDataProperty(
  obj: object,
  key: string,
): { ok: true; present: boolean; value: unknown } | { ok: false } {
  const desc = Object.getOwnPropertyDescriptor(obj, key);
  if (!desc) {
    return { ok: true, present: false, value: undefined };
  }
  if (desc.get !== undefined || desc.set !== undefined || !("value" in desc)) {
    return { ok: false };
  }
  return { ok: true, present: true, value: desc.value };
}

function classifyThrownMutationError(err: unknown): PublishErrorCode {
  try {
    if (typeof err === "object" && err !== null) {
      const codeField = readOwnDataProperty(err, "code");
      if (codeField.ok && codeField.present && typeof codeField.value === "string") {
        const code = codeField.value;
        if (Object.hasOwn(PUBLISH_ERROR_MESSAGES, code)) {
          return code as PublishErrorCode;
        }
        if (code === "ETIMEDOUT" || code === "ABORT_ERR") {
          return "timeout";
        }
        if (code === "ECONNRESET" || code === "EPIPE" || code === "ERR_IPC_CHANNEL_CLOSED") {
          return "transport_disconnected";
        }
      }
    }
  } catch {
    return "unknown_outcome";
  }
  return "unknown_outcome";
}

type ValidatedPublishProjection =
  | { kind: "malformed" }
  | { kind: "unknown"; errorCode: PublishErrorCode; observed?: UnknownPublishObservation }
  | { kind: "terminal"; publish: PublishChangesOutput; errorCode: PublishErrorCode | null };

function parseOptionalGitOid(
  value: unknown,
  expectedLength: number,
): { ok: true; oid: string | null } | { ok: false } {
  if (value === null) {
    return { ok: true, oid: null };
  }
  if (typeof value === "string" && GIT_OID_RE.test(value) && value.length === expectedLength) {
    return { ok: true, oid: value };
  }
  return { ok: false };
}

function validateAndProjectPublishOutput(raw: unknown, plan: PublishPlan): ValidatedPublishProjection {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { kind: "malformed" };
  }

  const requiredKeys = [
    "ok",
    "branch",
    "headSha",
    "observedHeadSha",
    "committed",
    "committedTreeOid",
    "pushed",
    "remoteHeadSha",
    "prNumber",
    "prUrl",
    "prCreated",
    "error",
  ] as const;

  const props: Record<string, unknown> = Object.create(null);
  for (const key of requiredKeys) {
    const field = readOwnDataProperty(raw, key);
    if (!field.ok || !field.present) {
      return { kind: "malformed" };
    }
    props[key] = field.value;
  }

  const errorCodeField = readOwnDataProperty(raw, "errorCode");
  if (!errorCodeField.ok) {
    return { kind: "malformed" };
  }
  const rawErrorCode = errorCodeField.present ? errorCodeField.value : undefined;

  if (
    typeof props.ok !== "boolean" ||
    typeof props.committed !== "boolean" ||
    typeof props.pushed !== "boolean" ||
    typeof props.prCreated !== "boolean"
  ) {
    return { kind: "malformed" };
  }
  if (typeof props.branch !== "string") {
    return { kind: "malformed" };
  }
  const branchValid = props.ok
    ? props.branch === plan.targetBranch
    : props.branch === plan.targetBranch || props.branch === plan.expectedCurrentBranch;
  if (!branchValid) {
    return { kind: "malformed" };
  }

  const expectedOidLength = plan.expectedHeadSha.length;
  const parsedHeadSha = parseOptionalGitOid(props.headSha, expectedOidLength);
  const parsedObservedHeadSha = parseOptionalGitOid(props.observedHeadSha, expectedOidLength);
  const parsedCommittedTreeOid = parseOptionalGitOid(props.committedTreeOid, expectedOidLength);
  const parsedRemoteHeadSha = parseOptionalGitOid(props.remoteHeadSha, expectedOidLength);
  if (
    !parsedHeadSha.ok ||
    !parsedObservedHeadSha.ok ||
    !parsedCommittedTreeOid.ok ||
    !parsedRemoteHeadSha.ok
  ) {
    return { kind: "malformed" };
  }
  const headSha = parsedHeadSha.oid;
  const observedHeadSha = parsedObservedHeadSha.oid;
  const committedTreeOid = parsedCommittedTreeOid.oid;
  const remoteHeadSha = parsedRemoteHeadSha.oid;

  let rawPrNumber: number | null = null;
  if (props.prNumber !== null) {
    if (typeof props.prNumber === "number" && Number.isSafeInteger(props.prNumber) && props.prNumber > 0) {
      rawPrNumber = props.prNumber;
    } else {
      return { kind: "malformed" };
    }
  }

  let canonicalPrUrl: string | null = null;
  if (props.prUrl !== null) {
    const validatedUrl = validateAndCanonicalizePrUrl(props.prUrl, plan.repoSlug, rawPrNumber);
    if (!validatedUrl.ok) {
      return { kind: "malformed" };
    }
    canonicalPrUrl = validatedUrl.canonicalUrl;
  }

  if (props.error !== null && typeof props.error !== "string") {
    return { kind: "malformed" };
  }
  if (rawErrorCode !== undefined && rawErrorCode !== null && typeof rawErrorCode !== "string") {
    return { kind: "malformed" };
  }

  const expectsStage = plan.filesToStage.length > 0;
  const expectsCommit = plan.expectedCommitPaths.length > 0;
  const expectsCreatePr = plan.existingPr === null;
  const remoteTipVerifiedAtMutation =
    plan.existingPr !== null &&
    !expectsCommit &&
    !plan.createBranch &&
    plan.existingPr.headRefOid !== null &&
    plan.existingPr.headRefOid === plan.expectedHeadSha &&
    remoteHeadSha !== null &&
    remoteHeadSha === plan.expectedHeadSha;

  if (props.ok) {
    if ((rawErrorCode !== undefined && rawErrorCode !== null) || props.error !== null) {
      return { kind: "malformed" };
    }

    const expectsPush = !remoteTipVerifiedAtMutation;

    if (expectsCommit) {
      if (
        !props.committed ||
        headSha === null ||
        headSha === plan.expectedHeadSha ||
        committedTreeOid === null ||
        committedTreeOid !== plan.expectedTreeOid
      ) {
        return { kind: "malformed" };
      }
    } else {
      if (props.committed || headSha !== plan.expectedHeadSha || committedTreeOid !== null) {
        return { kind: "malformed" };
      }
    }

    if (observedHeadSha !== null && observedHeadSha !== headSha) {
      return { kind: "malformed" };
    }

    if (expectsPush && !props.pushed) {
      return { kind: "malformed" };
    }
    if (props.pushed && remoteHeadSha !== null && remoteHeadSha !== headSha) {
      return { kind: "malformed" };
    }

    let prNumber: number | null;
    let prUrl: string | null;
    if (expectsCreatePr) {
      if (!props.prCreated || rawPrNumber === null || canonicalPrUrl === null) {
        return { kind: "malformed" };
      }
      prNumber = rawPrNumber;
      prUrl = buildCanonicalPrUrl(plan.repoSlug, rawPrNumber);
    } else {
      if (props.prCreated) {
        return { kind: "malformed" };
      }
      const existingPrNumber = plan.existingPr!.number;
      if (rawPrNumber !== null && rawPrNumber !== existingPrNumber) {
        return { kind: "malformed" };
      }
      if (props.prUrl !== null && !validateAndCanonicalizePrUrl(props.prUrl, plan.repoSlug, existingPrNumber).ok) {
        return { kind: "malformed" };
      }
      prNumber = existingPrNumber;
      prUrl = buildCanonicalPrUrl(plan.repoSlug, existingPrNumber);
    }

    return {
      kind: "terminal",
      errorCode: null,
      publish: {
        ok: true,
        branch: plan.targetBranch,
        headSha,
        observedHeadSha,
        committed: props.committed,
        committedTreeOid,
        pushed: props.pushed,
        remoteHeadSha,
        prNumber,
        prUrl,
        prCreated: props.prCreated,
        errorCode: null,
        error: null,
      },
    };
  }

  const errorCode = resolveAllowedErrorCode(rawErrorCode, "mutation_failed");
  const errorPhase = PUBLISH_ERROR_PHASES[errorCode];

  if (errorPhase === "pre_commit") {
    if (props.committed || props.pushed || props.prCreated) {
      return { kind: "malformed" };
    }
    if ((errorCode === "git_stage_failed" || errorCode === "fingerprint_mismatch") && !expectsStage) {
      return { kind: "malformed" };
    }
    if (errorCode === "git_commit_failed" && !expectsCommit) {
      return { kind: "malformed" };
    }
    if (
      errorCode === "head_mismatch" &&
      (headSha !== null || (observedHeadSha !== null && observedHeadSha === plan.expectedHeadSha))
    ) {
      return { kind: "malformed" };
    }
    if (errorCode === "branch_mismatch" && headSha !== null) {
      return { kind: "malformed" };
    }
  } else if (errorPhase === "push") {
    if (props.pushed || props.prCreated || (expectsCommit && !props.committed)) {
      return { kind: "malformed" };
    }
  } else if (errorPhase === "pr_create") {
    if (props.prCreated || (!props.pushed && !remoteTipVerifiedAtMutation)) {
      return { kind: "malformed" };
    }
  } else if (errorPhase === "unknown") {
    if (props.pushed && (headSha === null || remoteHeadSha !== headSha)) {
      return { kind: "malformed" };
    }
  }

  if ((props.committed || props.pushed || props.prCreated) && props.branch !== plan.targetBranch) {
    return { kind: "malformed" };
  }

  if (props.committed) {
    if (
      !expectsCommit ||
      headSha === null ||
      headSha === plan.expectedHeadSha ||
      committedTreeOid === null ||
      committedTreeOid !== plan.expectedTreeOid
    ) {
      return { kind: "malformed" };
    }
  } else {
    if (committedTreeOid !== null || (headSha !== null && headSha !== plan.expectedHeadSha)) {
      return { kind: "malformed" };
    }
  }

  if (props.pushed) {
    if (expectsCommit) {
      if (!props.committed) {
        return { kind: "malformed" };
      }
    } else if (headSha !== plan.expectedHeadSha) {
      return { kind: "malformed" };
    }
    if (remoteHeadSha !== null && remoteHeadSha !== headSha) {
      return { kind: "malformed" };
    }
  }

  if ((props.committed || props.pushed) && observedHeadSha !== null && observedHeadSha !== headSha) {
    return { kind: "malformed" };
  }

  let failedPrNumber: number | null = null;
  let failedPrUrl: string | null = null;
  if (props.prCreated) {
    if (!expectsCreatePr || !props.pushed || rawPrNumber === null || canonicalPrUrl === null) {
      return { kind: "malformed" };
    }
    failedPrNumber = rawPrNumber;
    failedPrUrl = buildCanonicalPrUrl(plan.repoSlug, rawPrNumber);
  } else if (expectsCreatePr) {
    if (errorPhase === "unknown" && (rawPrNumber !== null || props.prUrl !== null)) {
      if (
        !props.pushed ||
        headSha === null ||
        remoteHeadSha !== headSha ||
        rawPrNumber === null ||
        canonicalPrUrl === null
      ) {
        return { kind: "malformed" };
      }
      failedPrNumber = rawPrNumber;
      failedPrUrl = canonicalPrUrl;
    } else if (rawPrNumber !== null || props.prUrl !== null) {
      return { kind: "malformed" };
    }
  } else {
    const existingPrNumber = plan.existingPr!.number;
    if (rawPrNumber !== null && rawPrNumber !== existingPrNumber) {
      return { kind: "malformed" };
    }
    if (props.prUrl !== null) {
      const prUrlCheck = validateAndCanonicalizePrUrl(props.prUrl, plan.repoSlug, existingPrNumber);
      if (!prUrlCheck.ok) {
        return { kind: "malformed" };
      }
      failedPrUrl = prUrlCheck.canonicalUrl;
    }
    failedPrNumber = rawPrNumber;
  }

  if (errorPhase === "unknown") {
    return {
      kind: "unknown",
      errorCode,
      observed: {
        headSha,
        committed: props.committed,
        pushed: props.pushed,
        remoteHeadSha,
        prNumber: failedPrNumber,
        prUrl: failedPrUrl,
        prCreated: props.prCreated,
      },
    };
  }

  return {
    kind: "terminal",
    errorCode,
    publish: {
      ok: false,
      branch: props.branch,
      headSha,
      observedHeadSha,
      committed: props.committed,
      committedTreeOid,
      pushed: props.pushed,
      remoteHeadSha,
      prNumber: failedPrNumber,
      prUrl: failedPrUrl,
      prCreated: props.prCreated,
      errorCode,
      error: PUBLISH_ERROR_MESSAGES[errorCode],
    },
  };
}

/**
 * Deterministic publish orchestrator: resolves base/target context, runs preflight
 * guardrails, synthesizes commit/PR text, enforces mandatory local-secret scans before
 * preview/card exposure and after edits, enforces interactive confirmation + monotonic
 * dwell timing, verifies checkout pins & file fingerprints, forwards pins/commit paths to
 * mutation, and records allowlisted audit outcomes without echoing raw mutation errors.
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
      ...(opts.includeFiles !== undefined ? { includeFiles: [...opts.includeFiles] } : {}),
    });

  const runPreflightWithContext = (
    context: InspectPublishContextOutput,
  ): { preflight: PreflightResult; verifiedPushRemoteUrl: string | null } => {
    const rawPushRemoteUrl = context.rawPushRemoteUrl;
    const preflight = runPreflight({
      inspection: context.inspection,
      remoteName: context.remoteName,
      rawPushRemoteUrl,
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
      candidateCommitPaths: context.candidateCommitPaths,
      candidateTreeOid: context.candidateTreeOid,
      indexTreeOid: context.indexTreeOid,
      hasInvalidUtf8Paths: context.hasInvalidUtf8Paths,
      requestedBranch: opts.requestedBranch,
      baseBranch: opts.baseBranch,
      includeFiles: opts.includeFiles,
      nonInteractive,
      allowPublicCommit: opts.allowPublicCommit,
    });
    return {
      preflight,
      verifiedPushRemoteUrl: preflight.ok && preflight.plan ? rawPushRemoteUrl : null,
    };
  };

  let ctx = await inspectContextForBase();
  let { preflight, verifiedPushRemoteUrl } = runPreflightWithContext(ctx);

  if (preflight.resolvedBaseBranch !== null && ctx.inspectedBaseBranch !== preflight.resolvedBaseBranch) {
    ctx = await inspectContextForBase(preflight.resolvedBaseBranch);
    ({ preflight, verifiedPushRemoteUrl } = runPreflightWithContext(ctx));
  }

  if (!preflight.ok || !preflight.plan || verifiedPushRemoteUrl === null) {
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

  const expectedBaseSha = ctx.inspectedBaseSha;
  if (
    typeof expectedBaseSha !== "string" ||
    !GIT_OID_RE.test(expectedBaseSha) ||
    expectedBaseSha.length !== plan.expectedHeadSha.length
  ) {
    const reason = `Inspected remote base commit OID for "${plan.baseBranch}" is missing or invalid.`;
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
  if (plan.expectedCommitPaths.length > 0) {
    const commitSynth = synthesizeCommitMessage({
      branch: plan.targetBranch,
      changedFiles: plan.expectedCommitPaths,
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
    changedFiles: plan.expectedCommitPaths,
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
    const textToScan = [plan.expectedCommitPaths.length > 0 ? commitMessage : "", prTitle, prBody]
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
      expectedCommitPaths: plan.expectedCommitPaths,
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
          detail: `Repo: \`${plan.repoSlug}\` → \`${plan.baseBranch}\` (${plan.expectedCommitPaths.length} file(s) in commit)`,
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
    if (typeof sub.commitMessage === "string" && plan.expectedCommitPaths.length > 0) {
      commitMessage = sub.commitMessage.trim();
    }
    if (typeof sub.draft === "boolean") draft = sub.draft;

    if (!checkPrFields()) {
      return { status: "rejected", preflight, reason: rejectedReason };
    }

    if (plan.expectedCommitPaths.length > 0) {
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

  const recordUnknownOutcome = (
    errorCode: PublishErrorCode,
    observed?: UnknownPublishObservation,
  ): ShipPublishResult => {
    const reason = PUBLISH_ERROR_MESSAGES[errorCode];
    deps.store.appendAudit({
      ts: nowMs(),
      actor,
      action: "publish.unknown_outcome",
      outcome: "unknown",
      detail: {
        repo: plan.repoSlug,
        branch: plan.targetBranch,
        expectedHeadSha: plan.expectedHeadSha,
        ...(observed
          ? {
              ...(observed.headSha !== null ? { headSha: observed.headSha } : {}),
              committed: observed.committed,
              pushed: observed.pushed,
              ...(observed.remoteHeadSha !== null ? { remoteHeadSha: observed.remoteHeadSha } : {}),
              ...(observed.prNumber !== null ? { prNumber: observed.prNumber } : {}),
              ...(observed.prUrl !== null ? { prUrl: observed.prUrl } : {}),
              prCreated: observed.prCreated,
            }
          : {}),
        errorCode,
        error: reason,
      },
    });
    return {
      status: "unknown",
      preflight,
      errorCode,
      reason,
      ...(observed ? { observed } : {}),
    };
  };

  let rawPublish: PublishChangesOutput;
  try {
    rawPublish = await deps.publishChanges({
      root: opts.root,
      remote: plan.remote,
      expectedRemoteUrl: verifiedPushRemoteUrl,
      repoSlug: plan.repoSlug,
      expectedCurrentBranch: plan.expectedCurrentBranch,
      targetBranch: plan.targetBranch,
      createBranch: plan.createBranch,
      baseBranch: plan.baseBranch,
      expectedBaseSha,
      filesToStage: [...plan.filesToStage],
      expectedCommitPaths: [...plan.expectedCommitPaths],
      expectedTreeOid: plan.expectedTreeOid,
      expectedIndexTreeOid: plan.expectedIndexTreeOid,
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
    return recordUnknownOutcome(classifyThrownMutationError(err));
  }

  let projected: ValidatedPublishProjection;
  try {
    projected = validateAndProjectPublishOutput(rawPublish, plan);
  } catch {
    return recordUnknownOutcome("unknown_outcome");
  }
  if (projected.kind === "malformed") {
    return recordUnknownOutcome("unknown_outcome");
  }
  if (projected.kind === "unknown") {
    return recordUnknownOutcome(projected.errorCode, projected.observed);
  }

  const { publish, errorCode: publishErrorCode } = projected;

  deps.store.appendAudit({
    ts: nowMs(),
    actor,
    action: publish.ok ? "publish.succeeded" : "publish.failed",
    outcome: publish.ok ? "ok" : "error",
    detail: {
      repo: plan.repoSlug,
      branch: publish.branch,
      headSha: publish.headSha,
      ...(publish.observedHeadSha ? { observedHeadSha: publish.observedHeadSha } : {}),
      ...(publish.remoteHeadSha ? { remoteHeadSha: publish.remoteHeadSha } : {}),
      prNumber: publish.prNumber,
      prCreated: publish.prCreated,
      ...(publishErrorCode ? { errorCode: publishErrorCode, error: publish.error } : {}),
    },
  });

  return publish.ok
    ? { status: "published", preflight, publish }
    : { status: "failed", preflight, publish };
}
