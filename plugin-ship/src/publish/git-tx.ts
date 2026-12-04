import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  fsyncSync,
  ftruncateSync,
  futimesSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  OID_RE,
  assertSupportedGitVersion,
  buildEffectiveGitEnvs,
  checkWorktreeDotGit,
  createScratchGitDir,
  resolveWorktreeRoot,
  stripGitOutputLineDelimiter,
  type EffectiveGitEnvs,
} from "../../host.js";
import { defaultGitExec, mergeEnv, runProcess, SAFE_GIT_FLAGS, type ExecResult } from "../safety/git-exec.js";
import { checkGitDirPlain } from "../safety/merge-guard.js";
import { decodeStrictUtf8NulPaths, isValidGitBranchName } from "./preflight.js";

export const PUBLISH_LOCK_FILENAME = "ship-publish.lock";
export const PUBLISH_LOCK_OWNER_FILENAME = "ship-publish-lock-owner.json";
export const PUBLISH_REF_LOCKS_FILENAME = "ship-publish-ref-locks.json";
/**
 * Tracks Git-owned `.lock` files only after `git update-ref` prints `prepare: ok` and Ship
 * positively verifies ownership (`(dev, ino, sha256)`, `/proc/<pid>/fd` on reftable, and
 * post-stat child liveness). Killing `git update-ref` mid-`prepare` (before `prepare: ok`)
 * intentionally fails closed as operator recovery rather than speculatively unlinking
 * untracked Git locks that could belong to a concurrent live Git writer.
 */
export const PUBLISH_GIT_TX_LOCKS_FILENAME = "ship-publish-git-tx-locks.json";
export const PUBLISH_RECOVERY_FILENAME = "ship-publish-recovery.json";
const ABANDONED_LOCK_SENTINEL_PREFIX = "SHIP_ABANDONED_INDEX_LOCK_V1:";
const ABANDONED_REF_LOCK_SENTINEL_PREFIX = "SHIP_ABANDONED_REF_LOCK_V1:";
const MAX_OWNED_REF_LOCKS = 16;
const MAX_REFTABLE_LOCK_BYTES = 1024 * 1024;
const REFTABLE_TABLES_LIST_CONTENT_RE =
  /^(?:0x[0-9a-f]+-0x[0-9a-f]+-[0-9a-f]+\.ref\n)*(?:0(?:x[0-9a-f-]*(?:\.r?e?f?)?)?)?$/u;
export const DISPOSABLE_INDEX_GIT_ARGS = [
  "-c",
  "core.splitIndex=false",
  "-c",
  "splitIndex.sharedIndexExpire=never",
] as const;
export const DURABLE_GIT_FSYNC_ARGS = [
  "-c",
  "core.fsync=all",
  "-c",
  "core.fsyncMethod=fsync",
] as const;

const SHA256_HEX_RE = /^[0-9a-f]{64}$/u;
const EMPTY_FILE_SHA256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
const REF_TX_TIMEOUT_MS = 20_000;
const GIT_MUTATION_TIMEOUT_MS = 60_000;

export interface PublishLockOwnerRecord {
  version: 1;
  nonce: string;
  dev: number;
  ino: number;
  expectedCurrentBranch: string;
  expectedHeadSha: string;
  expectedIndexTreeOid: string;
  preparedDev?: number;
  preparedIno?: number;
  preparedIndexSha256?: string;
}

export interface OwnedRefLockEntry {
  branch: string;
  nonce: string;
  dev: number;
  ino: number;
}

export interface PublishRefLocksRecord {
  version: 1;
  locks: OwnedRefLockEntry[];
}

export type GitTxLockTarget =
  | { kind: "head" }
  | { kind: "branch"; branch: string }
  | { kind: "reftable"; scope: "common" | "worktree" };

export interface OwnedGitTxLockEntry {
  target: GitTxLockTarget;
  dev: number;
  ino: number;
  sha256: string;
}

export interface PublishGitTxLocksRecord {
  version: 1;
  pid: number;
  procStartTime?: string;
  prepared: true;
  locks: OwnedGitTxLockEntry[];
}

export interface PublishRecoveryRecord {
  version: 1;
  createBranch: boolean;
  expectedCurrentBranch: string;
  targetBranch: string;
  expectedHeadSha: string;
  targetOid: string;
  expectedIndexTreeOid: string;
  expectedTargetTreeOid: string;
  hasPreparedIndex: boolean;
  preparedIndexSha256?: string;
  preparedIndexMtimeSec?: number;
}

export type DirFsyncFn = (dirPath: string) => void;
export type FileFsyncFn = (filePath: string) => void;

export interface CheckoutPublishLockHandle {
  readonly lockPath: string;
  readonly fd: number;
  release(): void;
}

export type AtomicLockedPublishResult =
  | {
      ok: true;
      decision: "commit" | "abort";
      targetOid: string;
      stdout: string;
      stderr: string;
    }
  | {
      ok: false;
      stage:
        | "unsupported_ref_format"
        | "lock"
        | "pending_recovery"
        | "pre_stage_index_drift"
        | "stage_failed"
        | "commit_delta_mismatch"
        | "candidate_mismatch"
        | "candidate_rejected"
        | "commit_failed"
        | "object_sync"
        | "head_mismatch"
        | "journal_sync"
        | "start"
        | "prepare"
        | "symbolic_ref"
        | "finalize"
        | "index_install";
      observedIndexTree?: string;
      observedHeadSha?: string | null;
      targetOid?: string;
      recoveryPending?: boolean;
      stderr: string;
    };

export type PublishRecoveryResult =
  | {
      ok: true;
      action: "already_installed" | "installed_prepared_index" | "rolled_back" | "cleaned_uncommitted";
      headSha: string;
      retainedTargetBranch?: string;
    }
  | {
      ok: false;
      reason:
        | "lock_busy"
        | "unsupported_ref_format"
        | "missing_record"
        | "invalid_record"
        | "ref_not_committed"
        | "ref_drift"
        | "index_drift"
        | "invalid_index_lock"
        | "lock_failed"
        | "dir_sync_failed"
        | "tx_failed";
      stderr: string;
    };

export function defaultFsyncDirectory(dirPath: string): void {
  const fd = openSync(dirPath, fsConstants.O_RDONLY);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export function defaultFsyncFile(filePath: string): void {
  const fd = openSync(filePath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) {
      throw new Error(`Refusing non-regular file fsync target: ${filePath}`);
    }
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export function pathEntryExistsNoFollow(fullPath: string): boolean {
  try {
    lstatSync(fullPath);
    return true;
  } catch {
    return false;
  }
}

export function sha256FileNoFollow(filePath: string): string | null {
  let fd: number | null = null;
  try {
    fd = openSync(filePath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
    const st = fstatSync(fd);
    if (!st.isFile()) return null;
    const content = readFileSync(fd);
    return createHash("sha256").update(content).digest("hex");
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // Ignore cleanup close error
      }
    }
  }
}

export function readRegularUtf8FileNoFollow(filePath: string): string | null {
  let fd: number | null = null;
  try {
    fd = openSync(filePath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
    const st = fstatSync(fd);
    if (!st.isFile()) return null;
    return readFileSync(fd, "utf8");
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // Ignore cleanup close error
      }
    }
  }
}

export function writeFileAtomically(
  targetPath: string,
  dirToSync: string,
  bytes: Uint8Array,
  dirFsync: DirFsyncFn = defaultFsyncDirectory,
): void {
  const tmpPath = join(dirname(targetPath), `.ship-tmp-${process.pid}-${randomBytes(6).toString("hex")}`);
  let fd: number | null = null;
  let renamed = false;
  try {
    fd = openSync(
      tmpPath,
      fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | fsConstants.O_NOFOLLOW,
      0o600,
    );
    let written = 0;
    while (written < bytes.length) {
      written += writeSync(fd, bytes, written, bytes.length - written);
    }
    fsyncSync(fd);
    closeSync(fd);
    fd = null;
    renameSync(tmpPath, targetPath);
    renamed = true;
    dirFsync(dirToSync);
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // Ignore cleanup close error
      }
    }
    if (!renamed) {
      try {
        unlinkSync(tmpPath);
      } catch {
        // Ignore cleanup unlink error
      }
    }
  }
}

export function verifyAndRestoreIndexLockMtimeNoFollow(
  indexLockPath: string,
  expectedSha256: string,
  expectedMtimeSec: number,
  expectedIdentity?: { dev: number; ino: number },
): void {
  let fd: number | null = null;
  try {
    fd = openSync(indexLockPath, fsConstants.O_RDWR | fsConstants.O_NOFOLLOW);
    const st = fstatSync(fd);
    if (!st.isFile()) {
      throw new Error(`Refusing non-regular index.lock path: ${indexLockPath}`);
    }
    if (
      expectedIdentity !== undefined &&
      (st.dev !== expectedIdentity.dev || st.ino !== expectedIdentity.ino)
    ) {
      throw new Error("Pending index.lock device/inode did not match publish lock owner record.");
    }
    const actualSha256 = createHash("sha256").update(readFileSync(fd)).digest("hex");
    if (actualSha256 !== expectedSha256) {
      throw new Error("Pending index.lock SHA-256 did not match recovery record.");
    }
    futimesSync(fd, st.atimeMs / 1000, expectedMtimeSec);
    fsyncSync(fd);
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // Ignore cleanup close error
      }
    }
  }
}

function tryAcquireFlockOnFd(fd: number): { ok: true } | { ok: false; busy: boolean; error: string } {
  const attempt = (cmd: string, args: readonly string[]) =>
    spawnSync(cmd, args, {
      stdio: ["ignore", "ignore", "pipe", fd],
      encoding: "utf8",
      timeout: 5_000,
    });
  const isNotFound = (err: unknown): boolean =>
    Boolean(err && (err as NodeJS.ErrnoException).code === "ENOENT");

  let res = attempt("flock", ["-n", "-E", "75", "3"]);
  if (res.error && isNotFound(res.error)) {
    res = attempt("python3", [
      "-c",
      [
        "import errno, fcntl, sys",
        "try:",
        " fcntl.flock(3, fcntl.LOCK_EX | fcntl.LOCK_NB)",
        "except BlockingIOError:",
        " sys.exit(75)",
        "except OSError as e:",
        " sys.exit(75 if e.errno in (errno.EAGAIN, errno.EACCES, errno.EWOULDBLOCK) else 1)",
      ].join("\n"),
    ]);
  }
  if (res.error && isNotFound(res.error)) {
    res = attempt("perl", [
      "-e",
      'use Fcntl ":flock"; open(my $fh, "+<&=", 3) or exit 2; flock($fh, LOCK_EX | LOCK_NB) or exit 75;',
    ]);
  }

  if (res.error) {
    return { ok: false, busy: false, error: res.error.message };
  }
  if (res.status === 0) {
    return { ok: true };
  }
  if (res.status === 75) {
    return { ok: false, busy: true, error: "Another publish or recovery holds checkout lock." };
  }
  const detail = res.stderr?.trim() || `flock helper exited with status ${String(res.status)}`;
  return { ok: false, busy: false, error: detail };
}

/**
 * Acquire a per-checkout kernel `flock(2)` lock bound to an open file descriptor so
 * abnormal termination (including `SIGKILL`) immediately releases the lock without stale files.
 */
export function acquireCheckoutPublishLock(
  gitDir: string,
): { ok: true; lock: CheckoutPublishLockHandle } | { ok: false; error: string } {
  const lockPath = join(gitDir, PUBLISH_LOCK_FILENAME);
  for (let attempt = 0; attempt < 3; attempt++) {
    let fd: number | null = null;
    let handedOff = false;
    try {
      fd = openSync(
        lockPath,
        fsConstants.O_CREAT | fsConstants.O_RDWR | fsConstants.O_NOFOLLOW | (fsConstants.O_NONBLOCK ?? 0),
        0o600,
      );
      const st = fstatSync(fd);
      if (!st.isFile()) {
        return { ok: false, error: `Refusing non-regular checkout publish lock path: ${lockPath}` };
      }
      const flockRes = tryAcquireFlockOnFd(fd);
      if (!flockRes.ok) {
        return { ok: false, error: flockRes.error };
      }
      const pathStat = lstatSync(lockPath);
      if (!pathStat.isFile() || pathStat.dev !== st.dev || pathStat.ino !== st.ino) {
        continue;
      }
      const payload = Buffer.from(`${JSON.stringify({ pid: process.pid, startedAt: Date.now() })}\n`, "utf8");
      ftruncateSync(fd, 0);
      let written = 0;
      while (written < payload.length) {
        written += writeSync(fd, payload, written, payload.length - written, written);
      }
      const lockFd = fd;
      let released = false;
      const lock: CheckoutPublishLockHandle = {
        lockPath,
        fd: lockFd,
        release() {
          if (released) return;
          released = true;
          try {
            closeSync(lockFd);
          } catch {
            // Ignore cleanup close error
          }
        },
      };
      handedOff = true;
      return { ok: true, lock };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    } finally {
      if (fd !== null && !handedOff) {
        try {
          closeSync(fd);
        } catch {
          // Ignore cleanup close error
        }
      }
    }
  }
  return { ok: false, error: `Failed to acquire stable inode for checkout lock: ${lockPath}` };
}

export function releaseCheckoutPublishLock(lock: CheckoutPublishLockHandle): void {
  lock.release();
}

export async function fsyncObjectDirs(
  repoDir: string,
  commonDir: string,
  expectedHeadSha: string,
  expectedTreeOid: string,
  targetOid: string,
  envs: EffectiveGitEnvs,
  dirFsync: DirFsyncFn = defaultFsyncDirectory,
  fileFsync: FileFsyncFn = defaultFsyncFile,
): Promise<void> {
  const verErr = await assertSupportedGitVersion(repoDir, envs);
  if (verErr) {
    throw new Error(verErr.stderr.trim() || "Unsupported git version.");
  }

  const oids = new Set<string>([targetOid, expectedTreeOid]);
  const tempIdxDir = mkdtempSync(join(tmpdir(), "ship-difftree-idx-"));
  let diffRes: ExecResult;
  try {
    diffRes = await runProcess(
      "git",
      [
        ...SAFE_GIT_FLAGS,
        "-C",
        repoDir,
        "diff-tree",
        "-r",
        "-t",
        "--no-renames",
        "--full-index",
        "--no-commit-id",
        "--raw",
        "-z",
        "--end-of-options",
        expectedHeadSha,
        expectedTreeOid,
      ],
      {
        cwd: repoDir,
        env: { ...envs.childEnv, GIT_INDEX_FILE: join(tempIdxDir, "index") },
        timeoutMs: REF_TX_TIMEOUT_MS,
      },
    );
  } finally {
    try {
      rmSync(tempIdxDir, { recursive: true, force: true });
    } catch {
      // Best-effort scratch cleanup.
    }
  }
  if (diffRes.errorCode !== undefined || diffRes.code !== 0) {
    throw new Error(diffRes.stderr.trim() || "git diff-tree failed while syncing object directories.");
  }
  for (const tok of diffRes.stdout.split("\0")) {
    if (!tok.startsWith(":")) continue;
    const match = /^:\d{6} (\d{6}) [0-9a-f]+ ([0-9a-f]+) [A-Z]\d*$/u.exec(tok);
    if (!match) continue;
    const newMode = match[1]!;
    const newOid = match[2]!;
    if (newMode === "160000" || /^0+$/u.test(newOid) || !OID_RE.test(newOid)) continue;
    oids.add(newOid);
  }

  const objectsDir = join(commonDir, "objects");
  const sortedOids = [...oids].sort();
  for (const oid of sortedOids) {
    const looseObjPath = join(objectsDir, oid.slice(0, 2), oid.slice(2));
    if (pathEntryExistsNoFollow(looseObjPath)) {
      fileFsync(looseObjPath);
    }
  }

  const shards = [...new Set(sortedOids.map((oid) => oid.slice(0, 2)))];
  for (const shard of shards) {
    const shardDir = join(objectsDir, shard);
    if (pathEntryExistsNoFollow(shardDir)) {
      dirFsync(shardDir);
    }
  }
  const packDir = join(objectsDir, "pack");
  if (pathEntryExistsNoFollow(packDir)) {
    dirFsync(packDir);
  }
  dirFsync(objectsDir);
  dirFsync(commonDir);
}

export function fsyncRefBackendDirs(
  gitDir: string,
  commonDir: string,
  refFormat: "files" | "reftable",
  branches: readonly string[],
  dirFsync: DirFsyncFn = defaultFsyncDirectory,
  fileFsync: FileFsyncFn = defaultFsyncFile,
): void {
  const headPath = join(gitDir, "HEAD");
  if (pathEntryExistsNoFollow(headPath)) {
    fileFsync(headPath);
  }
  if (refFormat === "reftable") {
    for (const rtDir of new Set([join(commonDir, "reftable"), join(gitDir, "reftable")])) {
      const tablesList = join(rtDir, "tables.list");
      if (pathEntryExistsNoFollow(tablesList)) {
        fileFsync(tablesList);
      }
    }
  } else {
    for (const branch of new Set(branches)) {
      if (!branch) continue;
      const looseRef = join(commonDir, "refs", "heads", branch);
      if (pathEntryExistsNoFollow(looseRef)) {
        fileFsync(looseRef);
      }
    }
    const packedRefs = join(commonDir, "packed-refs");
    if (pathEntryExistsNoFollow(packedRefs)) {
      fileFsync(packedRefs);
    }
  }

  const dirs = new Set<string>();
  if (refFormat === "reftable") {
    const gitReftable = join(gitDir, "reftable");
    if (pathEntryExistsNoFollow(gitReftable)) dirs.add(gitReftable);
    const commonReftable = join(commonDir, "reftable");
    if (pathEntryExistsNoFollow(commonReftable)) dirs.add(commonReftable);
  } else {
    const refsDir = join(commonDir, "refs");
    const headsDir = join(refsDir, "heads");
    const branchSubdirs: string[] = [];
    for (const branch of branches) {
      if (!branch) continue;
      let cur = dirname(join(headsDir, branch));
      while (cur.startsWith(headsDir) && cur !== headsDir) {
        if (pathEntryExistsNoFollow(cur)) branchSubdirs.push(cur);
        const parent = dirname(cur);
        if (parent === cur) break;
        cur = parent;
      }
    }
    branchSubdirs.sort((a, b) => b.length - a.length);
    for (const d of branchSubdirs) dirs.add(d);
    if (pathEntryExistsNoFollow(headsDir)) dirs.add(headsDir);
    if (pathEntryExistsNoFollow(refsDir)) dirs.add(refsDir);
  }
  dirs.add(commonDir);
  dirs.add(gitDir);
  for (const dir of dirs) {
    dirFsync(dir);
  }
}

export async function readFrozenIndexFileTree(
  repoDir: string,
  gitDir: string,
  commonDir: string,
  headSha: string | null,
  sourceIndexPath: string,
  envs: EffectiveGitEnvs,
): Promise<{ ok: true; treeOid: string } | { ok: false; stderr: string }> {
  const verErr = await assertSupportedGitVersion(repoDir, envs);
  if (verErr) return { ok: false, stderr: verErr.stderr };

  let tempObjDir: string | null = null;
  let scratch: Awaited<ReturnType<typeof createScratchGitDir>> | null = null;
  try {
    tempObjDir = mkdtempSync(join(tmpdir(), "ship-frozen-obj-"));
    scratch = await createScratchGitDir(repoDir, gitDir, commonDir, headSha, envs, {
      copyIndexPreservingMtime: true,
      indexSourcePath: sourceIndexPath,
      tempObjectDir: tempObjDir,
    });
    const res = await runProcess(
      "git",
      [
        ...SAFE_GIT_FLAGS,
        "--git-dir",
        scratch.scratchDir,
        "--work-tree",
        repoDir,
        ...DISPOSABLE_INDEX_GIT_ARGS,
        "write-tree",
      ],
      {
        cwd: repoDir,
        env: scratch.scratchEnv,
        timeoutMs: REF_TX_TIMEOUT_MS,
      },
    );
    const treeOid = stripGitOutputLineDelimiter(res.stdout).trim();
    if (res.errorCode !== undefined || res.code !== 0 || !OID_RE.test(treeOid)) {
      return { ok: false, stderr: res.stderr.trim() || "failed to read frozen index tree" };
    }
    return { ok: true, treeOid };
  } catch (err) {
    return { ok: false, stderr: err instanceof Error ? err.message : String(err) };
  } finally {
    if (scratch) {
      await scratch.cleanup().catch(() => {});
    }
    if (tempObjDir) {
      try {
        rmSync(tempObjDir, { recursive: true, force: true });
      } catch {
        // Best-effort scratch cleanup.
      }
    }
  }
}

export async function isDirectGitBranchRef(
  repoDir: string,
  branchName: string,
  envs: EffectiveGitEnvs,
): Promise<boolean> {
  const verErr = await assertSupportedGitVersion(repoDir, envs);
  if (verErr) return false;
  const res = await runProcess(
    "git",
    [...SAFE_GIT_FLAGS, "-C", repoDir, "symbolic-ref", "-q", `refs/heads/${branchName}`],
    { cwd: repoDir, env: envs.childEnv, timeoutMs: REF_TX_TIMEOUT_MS },
  );
  // `git symbolic-ref -q <direct-ref>` exits 1; exit 0 means symbolic ref, >= 128 or error means invalid/missing.
  return res.errorCode === undefined && res.code === 1;
}

export async function readDirectSymrefNoRecurse(
  repoDir: string,
  refName: string,
  envs: EffectiveGitEnvs,
): Promise<string | null> {
  const verErr = await assertSupportedGitVersion(repoDir, envs);
  if (verErr) return null;
  const res = await runProcess(
    "git",
    [...SAFE_GIT_FLAGS, "-C", repoDir, "symbolic-ref", "--no-recurse", "-q", refName],
    { cwd: repoDir, env: envs.childEnv, timeoutMs: REF_TX_TIMEOUT_MS },
  );
  if (res.errorCode !== undefined || res.code !== 0) return null;
  const trimmed = stripGitOutputLineDelimiter(res.stdout);
  return trimmed.length > 0 ? trimmed : null;
}

export async function revParseCommitOid(
  repoDir: string,
  rev: string,
  envs: EffectiveGitEnvs,
): Promise<string | null> {
  const res = await defaultGitExec(
    repoDir,
    ["rev-parse", "--verify", "--quiet", "--end-of-options", rev],
    { env: envs.execGitEnv },
  );
  if (res.errorCode !== undefined || res.code !== 0) return null;
  const trimmed = stripGitOutputLineDelimiter(res.stdout).trim();
  return OID_RE.test(trimmed) ? trimmed : null;
}

export async function gitRefExists(
  repoDir: string,
  fullRef: string,
  envs: EffectiveGitEnvs,
): Promise<boolean> {
  const verErr = await assertSupportedGitVersion(repoDir, envs);
  if (verErr) return true;
  const showRefRes = await runProcess(
    "git",
    [...SAFE_GIT_FLAGS, "-C", repoDir, "show-ref", "--verify", "--quiet", "--", fullRef],
    { cwd: repoDir, env: envs.childEnv, timeoutMs: REF_TX_TIMEOUT_MS },
  );
  if (showRefRes.errorCode === undefined && showRefRes.code === 0) return true;
  return (await readDirectSymrefNoRecurse(repoDir, fullRef, envs)) !== null;
}

type InteractiveTxPrepareOutcome =
  | { action: "commit"; beforeCommit?: () => void }
  | {
      action: "abort";
      abortStage?:
        | "lock"
        | "symbolic_ref"
        | "ref_drift"
        | "head_mismatch"
        | "index_drift"
        | "invalid_index_lock"
        | "dir_sync_failed"
        | "tx_failed";
      abortStderr?: string;
    };

type InteractiveTxResult =
  | { ok: true; decision: "commit" | "abort"; stdout: string; stderr: string }
  | {
      ok: false;
      stage:
        | "start"
        | "prepare"
        | "finalize"
        | "lock"
        | "symbolic_ref"
        | "ref_drift"
        | "head_mismatch"
        | "index_drift"
        | "invalid_index_lock"
        | "dir_sync_failed"
        | "tx_failed";
      stdout: string;
      stderr: string;
    };

function readHeadSymrefTargetNoFollow(gitDir: string): string | null {
  const raw = readRegularUtf8FileNoFollow(join(gitDir, "HEAD"));
  if (raw === null) return null;
  const line = raw.replace(/\r?\n$/u, "");
  return line.startsWith("ref: ") ? line.slice(5).trim() : null;
}

/**
 * Runs an interactive `git update-ref --no-deref --stdin -z` transaction.
 *
 * Trust boundary: Git-owned `.lock` files are recorded in `ship-publish-git-tx-locks.json`
 * only AFTER `prepare: ok` is observed and ownership is positively verified (`(dev, ino, sha256)`,
 * `/proc/<pid>/fd` open-fd check on `reftable`, and post-stat child liveness). If the child is
 * killed during `prepare` before `prepare: ok`, untracked Git locks are intentionally left for
 * fail-closed operator cleanup rather than risking unlinking a concurrent live Git writer's lock.
 */
async function runInteractiveUpdateRef(opts: {
  repoDir: string;
  gitDir: string;
  commonDir: string;
  refFormat: "files" | "reftable";
  dirFsync: DirFsyncFn;
  lockHead: boolean;
  lockBranches: readonly string[];
  durable: boolean;
  commands: string;
  envs: EffectiveGitEnvs;
  checkProcessHoldsOpenInode?: (pid: number, dev: number, ino: number) => boolean | null;
  onPrepared: (ctx: { updateRefPid?: number }) => Promise<InteractiveTxPrepareOutcome> | InteractiveTxPrepareOutcome;
}): Promise<InteractiveTxResult> {
  const checkProcessHoldsOpenInode = opts.checkProcessHoldsOpenInode ?? doesProcessHoldOpenFileInode;
  const verErr = await assertSupportedGitVersion(opts.repoDir, opts.envs);
  if (verErr) {
    return { ok: false, stage: "start", stdout: "", stderr: verErr.stderr };
  }

  const uniqueBranches = [...new Set(opts.lockBranches)].filter((b) => isValidGitBranchName(b));
  const branchRefSet = new Set(uniqueBranches.map((b) => `refs/heads/${b}`));
  const reftableTargets: GitTxLockTarget[] =
    opts.refFormat === "reftable"
      ? [
          { kind: "reftable", scope: "common" },
          ...(opts.gitDir !== opts.commonDir ? [{ kind: "reftable" as const, scope: "worktree" as const }] : []),
        ]
      : [];

  const gitTxLocksPath = join(opts.gitDir, PUBLISH_GIT_TX_LOCKS_FILENAME);
  if (pathEntryExistsNoFollow(gitTxLocksPath)) {
    const existingClean = cleanupAbandonedGitTxLocks(opts.gitDir, opts.commonDir, opts.dirFsync);
    if (!existingClean.ok) {
      return {
        ok: false,
        stage: existingClean.reason === "dir_sync_failed" ? "dir_sync_failed" : "lock",
        stdout: "",
        stderr: existingClean.stderr,
      };
    }
  }

  const refTxArgs = [
    ...SAFE_GIT_FLAGS,
    ...(opts.durable ? DURABLE_GIT_FSYNC_ARGS : []),
    "-C",
    opts.repoDir,
    "update-ref",
    "--no-deref",
    "--stdin",
    "-z",
  ];

  const useGroup = process.platform !== "win32";
  const child = spawn("git", refTxArgs, {
    cwd: opts.repoDir,
    env: opts.envs.childEnv,
    detached: useGroup,
    stdio: ["pipe", "pipe", "pipe"],
  });

  let stdout = "";
  let stderr = "";
  let exitedCode: number | null = null;
  let closed = false;
  let childExited = false;
  let gitTxRecordWritten = false;
  const listeners = new Set<() => void>();
  const notify = (): void => {
    for (const fn of [...listeners]) fn();
  };
  const waitFor = (pred: () => boolean, timeoutMs = REF_TX_TIMEOUT_MS): Promise<boolean> =>
    new Promise((resolvePromise) => {
      if (pred() || closed) {
        resolvePromise(pred());
        return;
      }
      const timer = setTimeout(() => {
        cleanup();
        resolvePromise(false);
      }, timeoutMs);
      const check = () => {
        if (pred() || closed) {
          cleanup();
          resolvePromise(pred());
        }
      };
      const cleanup = () => {
        clearTimeout(timer);
        listeners.delete(check);
      };
      listeners.add(check);
    });

  const killChildGroup = () => {
    if (childExited || child.pid === undefined) return;
    try {
      if (useGroup) process.kill(-child.pid, "SIGKILL");
      else child.kill("SIGKILL");
    } catch {
      // Ignore already exited child.
    }
  };

  const writeStdin = (payload: string, closeStdin = false): boolean => {
    if (closed || childExited || !child.stdin?.writable || child.stdin.destroyed) {
      return false;
    }
    try {
      child.stdin.write(payload);
      if (closeStdin) {
        child.stdin.end();
      }
      return true;
    } catch (err) {
      stderr += err instanceof Error ? err.message : String(err);
      return false;
    }
  };

  const hasPendingSigkill = (pid: number): boolean => {
    try {
      const status = readFileSync(`/proc/${pid}/status`, "utf8");
      for (const line of status.split("\n")) {
        const match = /^(?:SigPnd|ShdPnd):\s*([0-9a-fA-F]+)\s*$/u.exec(line);
        if (match && (BigInt(`0x${match[1]!}`) & 0x100n) !== 0n) {
          return true;
        }
      }
      return false;
    } catch {
      return false;
    }
  };

  const abortAndClose = async (): Promise<void> => {
    if (closed) return;
    try {
      writeStdin("abort\0", true);
      await waitFor(() => closed, 2000);
    } catch {
      // Handled by finally cleanup.
    }
  };

  child.stdin?.on("error", (err) => {
    stderr += err.message;
  });
  child.stdout?.setEncoding("utf8");
  child.stderr?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => {
    stdout += chunk;
    notify();
  });
  child.stderr?.on("data", (chunk: string) => {
    stderr += chunk;
    notify();
  });
  child.on("exit", () => {
    childExited = true;
  });
  child.on("close", (code) => {
    exitedCode = code ?? 1;
    closed = true;
    notify();
  });
  child.on("error", (err) => {
    stderr += err.message;
    exitedCode = 1;
    closed = true;
    notify();
  });

  const removeGitTxLocksRecordAfterCleanExit = (): { ok: true } | { ok: false; stderr: string } => {
    try {
      if (pathEntryExistsNoFollow(gitTxLocksPath)) {
        unlinkSync(gitTxLocksPath);
        opts.dirFsync(opts.gitDir);
      }
      gitTxRecordWritten = false;
      return { ok: true };
    } catch (err) {
      return { ok: false, stderr: err instanceof Error ? err.message : String(err) };
    }
  };

  try {
    if (!writeStdin("start\0") || !(await waitFor(() => stdout.includes("start: ok\n")))) {
      return { ok: false, stage: "start", stdout, stderr };
    }

    const childPid = child.pid;
    const procStartTime = childPid !== undefined ? readProcStartTimeTicks(childPid) : undefined;
    const checkImplicitHead =
      !opts.lockHead &&
      (opts.refFormat === "files" || (opts.refFormat === "reftable" && opts.gitDir !== opts.commonDir));
    const readHeadSymrefForTx = async (): Promise<string | null> =>
      opts.refFormat === "files"
        ? readHeadSymrefTargetNoFollow(opts.gitDir)
        : readDirectSymrefNoRecurse(opts.repoDir, "HEAD", opts.envs);
    const headBeforePrepare = checkImplicitHead ? await readHeadSymrefForTx() : null;

    if (!writeStdin(`${opts.commands}prepare\0`) || !(await waitFor(() => stdout.includes("prepare: ok\n")))) {
      return { ok: false, stage: "prepare", stdout, stderr };
    }

    let implicitHeadLockedByGit = false;
    if (checkImplicitHead) {
      const headAfterPrepare = await readHeadSymrefForTx();
      if (headAfterPrepare !== headBeforePrepare) {
        await abortAndClose();
        return {
          ok: false,
          stage: "ref_drift",
          stdout,
          stderr: "HEAD changed concurrently during ref transaction prepare.",
        };
      }
      implicitHeadLockedByGit = headAfterPrepare !== null && branchRefSet.has(headAfterPrepare);
    }

    const effectiveTargets: GitTxLockTarget[] =
      opts.refFormat === "reftable"
        ? reftableTargets
        : [
            ...(opts.lockHead || implicitHeadLockedByGit ? [{ kind: "head" as const }] : []),
            ...uniqueBranches.map((branch): GitTxLockTarget => ({ kind: "branch", branch })),
          ];

    if (effectiveTargets.length > 0) {
      if (childPid === undefined) {
        await abortAndClose();
        return { ok: false, stage: "finalize", stdout, stderr: stderr || "Missing git update-ref process id." };
      }
      const preparedEntries: OwnedGitTxLockEntry[] = [];
      for (const target of effectiveTargets) {
        const lockPath = resolveGitTxLockPath(opts.gitDir, opts.commonDir, target);
        const isRequiredReftableTarget =
          target.kind === "reftable" &&
          ((target.scope === "common" && (uniqueBranches.length > 0 || opts.gitDir === opts.commonDir)) ||
            (target.scope === "worktree" &&
              (opts.lockHead || implicitHeadLockedByGit) &&
              opts.gitDir !== opts.commonDir));
        const statInfo = readRegularFileStatAndSha256NoFollow(lockPath);
        if (statInfo === null) {
          if (opts.refFormat === "files" || isRequiredReftableTarget) {
            await abortAndClose();
            return {
              ok: false,
              stage: "finalize",
              stdout,
              stderr: stderr || `Expected Git transaction lock missing after prepare: ${lockPath}`,
            };
          }
          continue;
        }
        if (target.kind === "head" && !opts.lockHead && statInfo.sha256 !== EMPTY_FILE_SHA256) {
          await abortAndClose();
          return {
            ok: false,
            stage: "finalize",
            stdout,
            stderr: stderr || `Implicit HEAD.lock had unexpected content after prepare: ${lockPath}`,
          };
        }
        if (target.kind === "reftable") {
          const heldByChild = checkProcessHoldsOpenInode(childPid, statInfo.dev, statInfo.ino);
          if (heldByChild !== true) {
            if (isRequiredReftableTarget) {
              await abortAndClose();
              return {
                ok: false,
                stage: "finalize",
                stdout,
                stderr:
                  stderr ||
                  (heldByChild === false
                    ? `Git update-ref process does not hold open required reftable lock: ${lockPath}`
                    : `Unable to verify git update-ref process owns required reftable lock: ${lockPath}`),
              };
            }
            // Optional worktree reftable lock not positively verified as held by child: never enroll it.
            continue;
          }
        }
        preparedEntries.push({ target, dev: statInfo.dev, ino: statInfo.ino, sha256: statInfo.sha256 });
      }
      if (preparedEntries.length === 0) {
        await abortAndClose();
        return {
          ok: false,
          stage: "finalize",
          stdout,
          stderr: stderr || "No Git transaction locks were observed after prepare.",
        };
      }
      if (
        closed ||
        childExited ||
        hasPendingSigkill(childPid) ||
        !isTrackedProcessAlive(childPid, procStartTime)
      ) {
        await abortAndClose();
        return {
          ok: false,
          stage: "finalize",
          stdout,
          stderr: stderr || "git update-ref exited before lock ownership verification.",
        };
      }
      if (preparedEntries.length > 0) {
        const preparedRecord: PublishGitTxLocksRecord = {
          version: 1,
          pid: childPid,
          ...(procStartTime !== undefined ? { procStartTime } : {}),
          prepared: true,
          locks: preparedEntries,
        };
        try {
          writeFileAtomically(
            gitTxLocksPath,
            opts.gitDir,
            Buffer.from(`${JSON.stringify(preparedRecord)}\n`, "utf8"),
            opts.dirFsync,
          );
          gitTxRecordWritten = true;
        } catch (err) {
          await abortAndClose();
          return {
            ok: false,
            stage: "dir_sync_failed",
            stdout,
            stderr: err instanceof Error ? err.message : String(err),
          };
        }
      }
    }

    const prep = await opts.onPrepared({ updateRefPid: childPid });
    if (prep.action === "abort") {
      if (prep.abortStage) {
        await abortAndClose();
        return {
          ok: false,
          stage: prep.abortStage,
          stdout,
          stderr: prep.abortStderr ?? stderr,
        };
      }
      if (!writeStdin("abort\0", true)) {
        await waitFor(() => closed, 2000);
        return { ok: false, stage: "finalize", stdout, stderr };
      }
      const finishedAbort = await waitFor(() => closed);
      if (!finishedAbort || exitedCode !== 0 || !stdout.includes("abort: ok\n")) {
        return { ok: false, stage: "finalize", stdout, stderr };
      }
      if (gitTxRecordWritten) {
        const cleanRes = removeGitTxLocksRecordAfterCleanExit();
        if (!cleanRes.ok) {
          return {
            ok: false,
            stage: "dir_sync_failed",
            stdout,
            stderr: cleanRes.stderr,
          };
        }
      }
      return { ok: true, decision: "abort", stdout, stderr };
    }

    if (childPid !== undefined && !closed && !childExited && hasPendingSigkill(childPid)) {
      await waitFor(() => closed, 2000);
    }
    if (
      closed ||
      childExited ||
      (childPid !== undefined && !isTrackedProcessAlive(childPid, procStartTime))
    ) {
      return {
        ok: false,
        stage: "finalize",
        stdout,
        stderr: stderr || "git update-ref exited before commit.",
      };
    }

    if (prep.beforeCommit) {
      try {
        prep.beforeCommit();
      } catch (err) {
        await abortAndClose();
        throw err;
      }
    }

    if (!writeStdin("commit\0", true)) {
      await waitFor(() => closed, 2000);
      return {
        ok: false,
        stage: "finalize",
        stdout,
        stderr: stderr || "git update-ref closed stdin before commit.",
      };
    }
    const finished = await waitFor(() => closed);
    if (!finished || exitedCode !== 0 || !stdout.includes("commit: ok\n")) {
      return { ok: false, stage: "finalize", stdout, stderr };
    }
    if (gitTxRecordWritten) {
      removeGitTxLocksRecordAfterCleanExit();
    }
    return { ok: true, decision: "commit", stdout, stderr };
  } finally {
    if (!closed) {
      killChildGroup();
      await waitFor(() => closed, 2000);
    }
    if (gitTxRecordWritten && closed) {
      cleanupAbandonedGitTxLocks(opts.gitDir, opts.commonDir, opts.dirFsync);
    }
  }
}

function createSentinelTempFile(
  dirPath: string,
  filePrefix: string,
  sentinelPrefix: string,
): { tmpPath: string; nonce: string; dev: number; ino: number } {
  const nonce = randomBytes(32).toString("hex");
  const sentinelBytes = Buffer.from(`${sentinelPrefix}${nonce}\n`, "utf8");
  const tmpPath = join(dirPath, `${filePrefix}-${process.pid}-${randomBytes(6).toString("hex")}`);
  let fd: number | null = null;
  let completed = false;
  try {
    fd = openSync(
      tmpPath,
      fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_RDWR | fsConstants.O_NOFOLLOW,
      0o600,
    );
    let written = 0;
    while (written < sentinelBytes.length) {
      written += writeSync(fd, sentinelBytes, written, sentinelBytes.length - written);
    }
    fsyncSync(fd);
    const st = fstatSync(fd);
    closeSync(fd);
    fd = null;
    completed = true;
    return { tmpPath, nonce, dev: st.dev, ino: st.ino };
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // Ignore cleanup close error.
      }
    }
    if (!completed && pathEntryExistsNoFollow(tmpPath)) {
      try {
        unlinkSync(tmpPath);
      } catch {
        // Ignore cleanup unlink error.
      }
    }
  }
}

export function parseAndValidateRecoveryRecord(
  recoveryPath: string,
): { ok: true; record: PublishRecoveryRecord } | { ok: false; reason: "missing_record" | "invalid_record"; stderr: string } {
  if (!pathEntryExistsNoFollow(recoveryPath)) {
    return { ok: false, reason: "missing_record", stderr: "Pending publish recovery record does not exist." };
  }
  const raw = readRegularUtf8FileNoFollow(recoveryPath);
  if (raw === null) {
    return { ok: false, reason: "invalid_record", stderr: "Recovery record is unreadable or a symlink." };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    return {
      ok: false,
      reason: "invalid_record",
      stderr: `Invalid recovery JSON: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { ok: false, reason: "invalid_record", stderr: "Recovery record is not a plain object." };
  }
  const obj = parsed as Record<string, unknown>;
  const hasPreparedIndex = obj.hasPreparedIndex === undefined ? true : obj.hasPreparedIndex;
  if (
    obj.version !== 1 ||
    typeof obj.createBranch !== "boolean" ||
    typeof obj.expectedCurrentBranch !== "string" ||
    !isValidGitBranchName(obj.expectedCurrentBranch) ||
    typeof obj.targetBranch !== "string" ||
    !isValidGitBranchName(obj.targetBranch) ||
    typeof obj.expectedHeadSha !== "string" ||
    !OID_RE.test(obj.expectedHeadSha) ||
    typeof obj.targetOid !== "string" ||
    !OID_RE.test(obj.targetOid) ||
    typeof obj.expectedIndexTreeOid !== "string" ||
    !OID_RE.test(obj.expectedIndexTreeOid) ||
    typeof obj.expectedTargetTreeOid !== "string" ||
    !OID_RE.test(obj.expectedTargetTreeOid) ||
    typeof hasPreparedIndex !== "boolean"
  ) {
    return { ok: false, reason: "invalid_record", stderr: "Recovery record failed schema validation." };
  }
  if (hasPreparedIndex) {
    if (
      typeof obj.preparedIndexSha256 !== "string" ||
      !SHA256_HEX_RE.test(obj.preparedIndexSha256) ||
      !isSafeNonNegInt(obj.preparedIndexMtimeSec)
    ) {
      return { ok: false, reason: "invalid_record", stderr: "Recovery record failed schema validation." };
    }
  } else if (obj.preparedIndexSha256 !== undefined || obj.preparedIndexMtimeSec !== undefined) {
    return { ok: false, reason: "invalid_record", stderr: "Recovery record failed schema validation." };
  }
  const oidLen = obj.expectedHeadSha.length;
  if (
    obj.targetOid.length !== oidLen ||
    obj.expectedIndexTreeOid.length !== oidLen ||
    obj.expectedTargetTreeOid.length !== oidLen
  ) {
    return { ok: false, reason: "invalid_record", stderr: "Recovery record contains mismatched OID lengths." };
  }
  if (obj.createBranch ? obj.targetBranch === obj.expectedCurrentBranch : obj.targetBranch !== obj.expectedCurrentBranch) {
    return { ok: false, reason: "invalid_record", stderr: "Recovery record branch fields contradict createBranch." };
  }
  return {
    ok: true,
    record: {
      version: 1,
      createBranch: obj.createBranch,
      expectedCurrentBranch: obj.expectedCurrentBranch,
      targetBranch: obj.targetBranch,
      expectedHeadSha: obj.expectedHeadSha,
      targetOid: obj.targetOid,
      expectedIndexTreeOid: obj.expectedIndexTreeOid,
      expectedTargetTreeOid: obj.expectedTargetTreeOid,
      hasPreparedIndex,
      ...(hasPreparedIndex
        ? {
            preparedIndexSha256: obj.preparedIndexSha256 as string,
            preparedIndexMtimeSec: obj.preparedIndexMtimeSec as number,
          }
        : {}),
    },
  };
}

function isSafeNonNegInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function parseAndValidateLockOwnerRecord(
  ownerPath: string,
): { ok: true; record: PublishLockOwnerRecord } | { ok: false; reason: "missing_record" | "invalid_record"; stderr: string } {
  if (!pathEntryExistsNoFollow(ownerPath)) {
    return { ok: false, reason: "missing_record", stderr: "Publish lock owner record does not exist." };
  }
  const raw = readRegularUtf8FileNoFollow(ownerPath);
  if (raw === null) {
    return { ok: false, reason: "invalid_record", stderr: "Lock owner record is unreadable or a symlink." };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    return {
      ok: false,
      reason: "invalid_record",
      stderr: `Invalid lock owner JSON: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { ok: false, reason: "invalid_record", stderr: "Lock owner record is not a plain object." };
  }
  const obj = parsed as Record<string, unknown>;
  if (
    obj.version !== 1 ||
    typeof obj.nonce !== "string" ||
    !SHA256_HEX_RE.test(obj.nonce) ||
    !isSafeNonNegInt(obj.dev) ||
    !isSafeNonNegInt(obj.ino) ||
    typeof obj.expectedCurrentBranch !== "string" ||
    !isValidGitBranchName(obj.expectedCurrentBranch) ||
    typeof obj.expectedHeadSha !== "string" ||
    !OID_RE.test(obj.expectedHeadSha) ||
    typeof obj.expectedIndexTreeOid !== "string" ||
    !OID_RE.test(obj.expectedIndexTreeOid) ||
    obj.expectedIndexTreeOid.length !== obj.expectedHeadSha.length
  ) {
    return { ok: false, reason: "invalid_record", stderr: "Lock owner record failed schema validation." };
  }
  const hasPrepDev = obj.preparedDev !== undefined;
  const hasPrepIno = obj.preparedIno !== undefined;
  const hasPrepSha = obj.preparedIndexSha256 !== undefined;
  if (hasPrepDev || hasPrepIno || hasPrepSha) {
    if (
      !hasPrepDev ||
      !hasPrepIno ||
      !hasPrepSha ||
      !isSafeNonNegInt(obj.preparedDev) ||
      !isSafeNonNegInt(obj.preparedIno) ||
      typeof obj.preparedIndexSha256 !== "string" ||
      !SHA256_HEX_RE.test(obj.preparedIndexSha256)
    ) {
      return { ok: false, reason: "invalid_record", stderr: "Lock owner record has invalid prepared index metadata." };
    }
  }
  return {
    ok: true,
    record: {
      version: 1,
      nonce: obj.nonce,
      dev: obj.dev,
      ino: obj.ino,
      expectedCurrentBranch: obj.expectedCurrentBranch,
      expectedHeadSha: obj.expectedHeadSha,
      expectedIndexTreeOid: obj.expectedIndexTreeOid,
      ...(hasPrepDev
        ? {
            preparedDev: obj.preparedDev as number,
            preparedIno: obj.preparedIno as number,
            preparedIndexSha256: obj.preparedIndexSha256 as string,
          }
        : {}),
    },
  };
}

function doesRegularFileMatchStat(
  filePath: string,
  checkStatAndBytes: (st: ReturnType<typeof fstatSync>, bytes: Buffer) => boolean,
): boolean {
  let fd: number | null = null;
  try {
    fd = openSync(filePath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | (fsConstants.O_NONBLOCK ?? 0));
    const st = fstatSync(fd);
    if (!st.isFile()) return false;
    return checkStatAndBytes(st, readFileSync(fd));
  } catch {
    return false;
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // Ignore cleanup close error
      }
    }
  }
}

function doesIndexLockMatchOwner(indexLockPath: string, owner: PublishLockOwnerRecord): boolean {
  return doesRegularFileMatchStat(indexLockPath, (st, bytes) => {
    const sentinel = Buffer.from(`${ABANDONED_LOCK_SENTINEL_PREFIX}${owner.nonce}\n`, "utf8");
    if (st.dev === owner.dev && st.ino === owner.ino && bytes.equals(sentinel)) {
      return true;
    }
    return (
      owner.preparedDev !== undefined &&
      owner.preparedIno !== undefined &&
      owner.preparedIndexSha256 !== undefined &&
      st.dev === owner.preparedDev &&
      st.ino === owner.preparedIno &&
      createHash("sha256").update(bytes).digest("hex") === owner.preparedIndexSha256
    );
  });
}

function doesPreparedIndexLockMatch(
  indexLockPath: string,
  expectedSha256: string | undefined,
  owner: PublishLockOwnerRecord | null,
): boolean {
  if (
    expectedSha256 === undefined ||
    owner === null ||
    owner.preparedDev === undefined ||
    owner.preparedIno === undefined ||
    owner.preparedIndexSha256 !== expectedSha256
  ) {
    return false;
  }
  return doesRegularFileMatchStat(
    indexLockPath,
    (st, bytes) =>
      st.dev === owner.preparedDev &&
      st.ino === owner.preparedIno &&
      createHash("sha256").update(bytes).digest("hex") === expectedSha256,
  );
}

export function parseAndValidateRefLocksRecord(
  refLocksPath: string,
): { ok: true; record: PublishRefLocksRecord } | { ok: false; reason: "missing_record" | "invalid_record"; stderr: string } {
  if (!pathEntryExistsNoFollow(refLocksPath)) {
    return { ok: false, reason: "missing_record", stderr: "Publish ref-locks record does not exist." };
  }
  const raw = readRegularUtf8FileNoFollow(refLocksPath);
  if (raw === null) {
    return { ok: false, reason: "invalid_record", stderr: "Ref-locks record is unreadable or a symlink." };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    return {
      ok: false,
      reason: "invalid_record",
      stderr: `Invalid ref-locks JSON: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { ok: false, reason: "invalid_record", stderr: "Ref-locks record is not a plain object." };
  }
  const obj = parsed as Record<string, unknown>;
  if (obj.version !== 1 || !Array.isArray(obj.locks) || obj.locks.length > MAX_OWNED_REF_LOCKS) {
    return { ok: false, reason: "invalid_record", stderr: "Ref-locks record failed schema validation." };
  }
  const seenBranches = new Set<string>();
  const locks: OwnedRefLockEntry[] = [];
  for (const item of obj.locks) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      return { ok: false, reason: "invalid_record", stderr: "Ref-lock entry is not a plain object." };
    }
    const entry = item as Record<string, unknown>;
    if (
      typeof entry.branch !== "string" ||
      !isValidGitBranchName(entry.branch) ||
      seenBranches.has(entry.branch) ||
      typeof entry.nonce !== "string" ||
      !SHA256_HEX_RE.test(entry.nonce) ||
      !isSafeNonNegInt(entry.dev) ||
      !isSafeNonNegInt(entry.ino)
    ) {
      return { ok: false, reason: "invalid_record", stderr: "Ref-lock entry failed schema validation." };
    }
    seenBranches.add(entry.branch);
    locks.push({ branch: entry.branch, nonce: entry.nonce, dev: entry.dev, ino: entry.ino });
  }
  return { ok: true, record: { version: 1, locks } };
}

function doesRefLockMatchOwner(lockPath: string, entry: OwnedRefLockEntry): boolean {
  const sentinel = Buffer.from(`${ABANDONED_REF_LOCK_SENTINEL_PREFIX}${entry.nonce}\n`, "utf8");
  return doesRegularFileMatchStat(
    lockPath,
    (st, bytes) => st.dev === entry.dev && st.ino === entry.ino && bytes.equals(sentinel),
  );
}

function acquireOwnedRefLocks(
  gitDir: string,
  commonDir: string,
  branches: readonly string[],
  dirFsync: DirFsyncFn,
): { ok: true; lockPaths: string[] } | { ok: false; lockPaths: string[]; stderr: string } {
  const refLocksPath = join(gitDir, PUBLISH_REF_LOCKS_FILENAME);
  if (pathEntryExistsNoFollow(refLocksPath)) {
    return {
      ok: false,
      lockPaths: [],
      stderr: "Existing ship-publish-ref-locks.json must be reconciled before acquiring ref locks.",
    };
  }
  const uniqueBranches = [...new Set(branches)];
  if (uniqueBranches.length === 0) {
    return { ok: true, lockPaths: [] };
  }

  const entries: OwnedRefLockEntry[] = [];
  const lockPaths: string[] = [];
  for (const branch of uniqueBranches) {
    if (!isValidGitBranchName(branch)) {
      return { ok: false, lockPaths, stderr: `Invalid branch name for ref lock: ${branch}` };
    }
    const lockPath = join(commonDir, "refs", "heads", `${branch}.lock`);
    const lockDir = dirname(lockPath);
    let tmpPath: string | null = null;
    try {
      mkdirSync(lockDir, { recursive: true });
      const sentinel = createSentinelTempFile(lockDir, ".ship-ref-lock", ABANDONED_REF_LOCK_SENTINEL_PREFIX);
      tmpPath = sentinel.tmpPath;
      entries.push({ branch, nonce: sentinel.nonce, dev: sentinel.dev, ino: sentinel.ino });
      writeFileAtomically(refLocksPath, gitDir, Buffer.from(`${JSON.stringify({ version: 1, locks: entries })}\n`, "utf8"), dirFsync);
      linkSync(sentinel.tmpPath, lockPath);
      lockPaths.push(lockPath);
      unlinkSync(sentinel.tmpPath);
      tmpPath = null;
      dirFsync(lockDir);
    } catch (err) {
      if (tmpPath !== null && pathEntryExistsNoFollow(tmpPath)) {
        try {
          unlinkSync(tmpPath);
        } catch {
          // Ignore best-effort temp cleanup error.
        }
      }
      if (lockPaths.length < entries.length) {
        entries.pop();
        try {
          if (entries.length > 0) {
            writeFileAtomically(
              refLocksPath,
              gitDir,
              Buffer.from(`${JSON.stringify({ version: 1, locks: entries })}\n`, "utf8"),
              dirFsync,
            );
          } else if (pathEntryExistsNoFollow(refLocksPath)) {
            unlinkSync(refLocksPath);
            dirFsync(gitDir);
          }
        } catch {
          // Retain record if cleanup write/unlink fails so recovery sees consistent state.
        }
      }
      return {
        ok: false,
        lockPaths,
        stderr: err instanceof Error ? err.message : String(err),
      };
    }
  }
  return { ok: true, lockPaths };
}

function readProcStartTimeTicks(pid: number): string | undefined {
  if (process.platform !== "linux" || !Number.isSafeInteger(pid) || pid <= 0) return undefined;
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const rp = stat.lastIndexOf(")");
    if (rp === -1) return undefined;
    const fields = stat.slice(rp + 2).trim().split(/\s+/u);
    const startTime = fields[19];
    return startTime && /^\d+$/u.test(startTime) ? startTime : undefined;
  } catch {
    return undefined;
  }
}

function isTrackedProcessAlive(pid: number, procStartTime?: string): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  if (process.platform === "linux") {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      const rp = stat.lastIndexOf(")");
      if (rp === -1) return false;
      const fields = stat.slice(rp + 2).trim().split(/\s+/u);
      if (fields[0] === "Z" || fields[0] === "X") return false;
      return procStartTime === undefined ? true : fields[19] === procStartTime;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        return false;
      }
      // Fall through on non-ENOENT /proc errors (e.g., EACCES) instead of falsely treating a live PID as dead.
    }
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

function readRegularFileStatAndSha256NoFollow(
  filePath: string,
): { dev: number; ino: number; sha256: string } | null {
  let fd: number | null = null;
  try {
    fd = openSync(filePath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | (fsConstants.O_NONBLOCK ?? 0));
    const st = fstatSync(fd);
    if (!st.isFile()) return null;
    const sha256 = createHash("sha256").update(readFileSync(fd)).digest("hex");
    return { dev: st.dev, ino: st.ino, sha256 };
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // Ignore cleanup close error.
      }
    }
  }
}

function doesProcessHoldOpenFileInode(pid: number, dev: number, ino: number): boolean | null {
  if (process.platform !== "linux" || !Number.isSafeInteger(pid) || pid <= 0) return null;
  let fdNames: string[];
  try {
    fdNames = readdirSync(`/proc/${pid}/fd`);
  } catch {
    return null;
  }
  for (const name of fdNames) {
    try {
      const st = statSync(`/proc/${pid}/fd/${name}`);
      if (st.dev === dev && st.ino === ino) return true;
    } catch {
      // Ignore transient vanished fd entries.
    }
  }
  return false;
}

function resolveGitTxLockPath(gitDir: string, commonDir: string, target: GitTxLockTarget): string {
  if (target.kind === "head") return join(gitDir, "HEAD.lock");
  if (target.kind === "branch") return join(commonDir, "refs", "heads", `${target.branch}.lock`);
  return join(target.scope === "worktree" ? gitDir : commonDir, "reftable", "tables.list.lock");
}

function parseGitTxLockTarget(raw: unknown): GitTxLockTarget | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (obj.kind === "head") {
    return { kind: "head" };
  }
  if (obj.kind === "branch" && typeof obj.branch === "string" && isValidGitBranchName(obj.branch)) {
    return { kind: "branch", branch: obj.branch };
  }
  if (obj.kind === "reftable" && (obj.scope === "common" || obj.scope === "worktree")) {
    return { kind: "reftable", scope: obj.scope };
  }
  return null;
}

export function parseAndValidateGitTxLocksRecord(
  gitTxLocksPath: string,
): { ok: true; record: PublishGitTxLocksRecord } | { ok: false; reason: "missing_record" | "invalid_record"; stderr: string } {
  if (!pathEntryExistsNoFollow(gitTxLocksPath)) {
    return { ok: false, reason: "missing_record", stderr: "Publish git-tx-locks record does not exist." };
  }
  const raw = readRegularUtf8FileNoFollow(gitTxLocksPath);
  if (raw === null) {
    return { ok: false, reason: "invalid_record", stderr: "Git-tx-locks record is unreadable or a symlink." };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    return {
      ok: false,
      reason: "invalid_record",
      stderr: `Invalid git-tx-locks JSON: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { ok: false, reason: "invalid_record", stderr: "Git-tx-locks record is not a plain object." };
  }
  const obj = parsed as Record<string, unknown>;
  if (
    obj.version !== 1 ||
    !isSafeNonNegInt(obj.pid) ||
    obj.pid <= 0 ||
    (obj.procStartTime !== undefined && (typeof obj.procStartTime !== "string" || !/^\d+$/u.test(obj.procStartTime))) ||
    obj.prepared !== true ||
    !Array.isArray(obj.locks) ||
    obj.locks.length > MAX_OWNED_REF_LOCKS
  ) {
    return { ok: false, reason: "invalid_record", stderr: "Git-tx-locks record failed schema validation." };
  }
  const seenKeys = new Set<string>();
  const locks: OwnedGitTxLockEntry[] = [];
  for (const item of obj.locks) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      return { ok: false, reason: "invalid_record", stderr: "Git-tx-lock entry is not a plain object." };
    }
    const entry = item as Record<string, unknown>;
    const target = parseGitTxLockTarget(entry.target);
    if (!target) {
      return { ok: false, reason: "invalid_record", stderr: "Git-tx-lock target failed validation." };
    }
    const dedupeKey =
      target.kind === "head"
        ? "head"
        : target.kind === "branch"
          ? `branch:${target.branch}`
          : `reftable:${target.scope}`;
    if (seenKeys.has(dedupeKey)) {
      return { ok: false, reason: "invalid_record", stderr: "Duplicate target in git-tx-locks record." };
    }
    seenKeys.add(dedupeKey);
    if (
      !isSafeNonNegInt(entry.dev) ||
      !isSafeNonNegInt(entry.ino) ||
      typeof entry.sha256 !== "string" ||
      !SHA256_HEX_RE.test(entry.sha256)
    ) {
      return { ok: false, reason: "invalid_record", stderr: "Git-tx-lock stat metadata failed validation." };
    }
    locks.push({
      target,
      dev: entry.dev,
      ino: entry.ino,
      sha256: entry.sha256,
    });
  }
  return {
    ok: true,
    record: {
      version: 1,
      pid: obj.pid,
      ...(typeof obj.procStartTime === "string" ? { procStartTime: obj.procStartTime } : {}),
      prepared: true,
      locks,
    },
  };
}

function doesOwnedGitTxLockMatchEntry(
  lockPath: string,
  entry: OwnedGitTxLockEntry,
): boolean {
  return doesRegularFileMatchStat(lockPath, (st, bytes) => {
    if (st.dev !== entry.dev || st.ino !== entry.ino) return false;
    if (entry.target.kind === "reftable") {
      if (st.size < 0 || st.size > MAX_REFTABLE_LOCK_BYTES) return false;
      return (
        createHash("sha256").update(bytes).digest("hex") === entry.sha256 ||
        bytes.length === 0 ||
        REFTABLE_TABLES_LIST_CONTENT_RE.test(bytes.toString("utf8"))
      );
    }
    return createHash("sha256").update(bytes).digest("hex") === entry.sha256;
  });
}

function cleanupVerifiedLockEntries<T>(opts: {
  recordPath: string;
  gitDir: string;
  entries: readonly T[];
  resolvePath: (entry: T) => string;
  matchesOwner: (lockPath: string, entry: T) => boolean;
  describeMismatch: (entry: T) => string;
  dirFsync: DirFsyncFn;
}): { ok: true; cleanedCount: number } | { ok: false; reason: "lock_failed" | "dir_sync_failed"; stderr: string } {
  const presentByPath = new Map<string, T>();
  for (const entry of opts.entries) {
    const lockPath = opts.resolvePath(entry);
    if (pathEntryExistsNoFollow(lockPath)) {
      if (!opts.matchesOwner(lockPath, entry)) {
        return {
          ok: false,
          reason: "lock_failed",
          stderr: opts.describeMismatch(entry),
        };
      }
      presentByPath.set(lockPath, entry);
    }
  }

  let cleanedCount = 0;
  try {
    for (const entry of [...opts.entries].reverse()) {
      const lockPath = opts.resolvePath(entry);
      const verifiedEntry = presentByPath.get(lockPath);
      if (verifiedEntry !== undefined && pathEntryExistsNoFollow(lockPath)) {
        if (!opts.matchesOwner(lockPath, verifiedEntry)) {
          return {
            ok: false,
            reason: "lock_failed",
            stderr: `Existing lock ${lockPath} changed before cleanup unlink.`,
          };
        }
        unlinkSync(lockPath);
        cleanedCount += 1;
      }
      const lockDir = dirname(lockPath);
      if (pathEntryExistsNoFollow(lockDir)) {
        opts.dirFsync(lockDir);
      }
    }
    if (pathEntryExistsNoFollow(opts.recordPath)) {
      unlinkSync(opts.recordPath);
      opts.dirFsync(opts.gitDir);
    }
    return { ok: true, cleanedCount };
  } catch (err) {
    return {
      ok: false,
      reason: "dir_sync_failed",
      stderr: err instanceof Error ? err.message : String(err),
    };
  }
}

function cleanupAbandonedGitTxLocks(
  gitDir: string,
  commonDir: string,
  dirFsync: DirFsyncFn,
):
  | { ok: true; cleanedCount: number }
  | { ok: false; reason: "missing_record" | "invalid_record" | "lock_busy" | "lock_failed" | "dir_sync_failed"; stderr: string } {
  const gitTxLocksPath = join(gitDir, PUBLISH_GIT_TX_LOCKS_FILENAME);
  if (!pathEntryExistsNoFollow(gitTxLocksPath)) {
    return { ok: true, cleanedCount: 0 };
  }
  const parsed = parseAndValidateGitTxLocksRecord(gitTxLocksPath);
  if (!parsed.ok) return parsed;
  const record = parsed.record;

  if (isTrackedProcessAlive(record.pid, record.procStartTime)) {
    return {
      ok: false,
      reason: "lock_busy",
      stderr: `Git update-ref process (pid ${record.pid}) still holds transaction ref locks.`,
    };
  }

  return cleanupVerifiedLockEntries({
    recordPath: gitTxLocksPath,
    gitDir,
    entries: record.locks,
    resolvePath: (entry) => resolveGitTxLockPath(gitDir, commonDir, entry.target),
    matchesOwner: (lockPath, entry) => doesOwnedGitTxLockMatchEntry(lockPath, entry),
    describeMismatch: (entry) =>
      `Existing Git transaction lock ${resolveGitTxLockPath(gitDir, commonDir, entry.target)} does not match abandoned Ship transaction.`,
    dirFsync,
  });
}

function releaseOwnedRefLocks(
  gitDir: string,
  lockPaths: readonly string[],
  dirFsync: DirFsyncFn,
): { ok: true } | { ok: false; stderr: string } {
  const refLocksPath = join(gitDir, PUBLISH_REF_LOCKS_FILENAME);
  try {
    for (const lp of [...lockPaths].reverse()) {
      if (pathEntryExistsNoFollow(lp)) {
        unlinkSync(lp);
      }
      const lockDir = dirname(lp);
      if (pathEntryExistsNoFollow(lockDir)) {
        dirFsync(lockDir);
      }
    }
    if (pathEntryExistsNoFollow(refLocksPath)) {
      unlinkSync(refLocksPath);
      dirFsync(gitDir);
    }
    return { ok: true };
  } catch (err) {
    return {
      ok: false,
      stderr: err instanceof Error ? err.message : String(err),
    };
  }
}

function cleanupAbandonedRefLocks(
  gitDir: string,
  commonDir: string,
  dirFsync: DirFsyncFn,
):
  | { ok: true; cleanedCount: number }
  | { ok: false; reason: "missing_record" | "invalid_record" | "lock_failed" | "dir_sync_failed"; stderr: string } {
  const refLocksPath = join(gitDir, PUBLISH_REF_LOCKS_FILENAME);
  if (!pathEntryExistsNoFollow(refLocksPath)) {
    return { ok: true, cleanedCount: 0 };
  }
  const parsed = parseAndValidateRefLocksRecord(refLocksPath);
  if (!parsed.ok) return parsed;

  return cleanupVerifiedLockEntries({
    recordPath: refLocksPath,
    gitDir,
    entries: parsed.record.locks,
    resolvePath: (entry) => join(commonDir, "refs", "heads", `${entry.branch}.lock`),
    matchesOwner: (lockPath, entry) => doesRefLockMatchOwner(lockPath, entry),
    describeMismatch: (entry) =>
      `Existing ref lock refs/heads/${entry.branch}.lock does not belong to abandoned Ship publish transaction.`,
    dirFsync,
  });
}

function cleanupAbandonedPreJournalLock(
  gitDir: string,
  ownerPath: string,
  indexLockPath: string,
  dirFsync: DirFsyncFn,
):
  | { ok: true; headSha: string }
  | { ok: false; reason: "missing_record" | "invalid_record" | "invalid_index_lock" | "dir_sync_failed"; stderr: string } {
  const parsedOwner = parseAndValidateLockOwnerRecord(ownerPath);
  if (!parsedOwner.ok) return parsedOwner;
  const owner = parsedOwner.record;

  if (pathEntryExistsNoFollow(indexLockPath)) {
    if (!doesIndexLockMatchOwner(indexLockPath, owner)) {
      return {
        ok: false,
        reason: "invalid_index_lock",
        stderr: "Existing index.lock does not belong to abandoned Ship publish transaction.",
      };
    }
    try {
      unlinkSync(indexLockPath);
    } catch (err) {
      return {
        ok: false,
        reason: "dir_sync_failed",
        stderr: err instanceof Error ? err.message : String(err),
      };
    }
  }
  try {
    dirFsync(gitDir);
    if (pathEntryExistsNoFollow(ownerPath)) {
      unlinkSync(ownerPath);
      dirFsync(gitDir);
    }
  } catch (err) {
    return {
      ok: false,
      reason: "dir_sync_failed",
      stderr: err instanceof Error ? err.message : String(err),
    };
  }
  return { ok: true, headSha: owner.expectedHeadSha };
}

async function resolveGitDirsAndFormat(
  repoDir: string,
  envs: EffectiveGitEnvs,
): Promise<
  | { ok: true; gitDir: string; commonDir: string; refFormat: "files" | "reftable" }
  | { ok: false; stage: "unsupported_ref_format"; stderr: string }
> {
  const dotGitIssue = await checkWorktreeDotGit(repoDir);
  if (dotGitIssue !== null) {
    return { ok: false, stage: "unsupported_ref_format", stderr: `Invalid checkout gitdir: ${dotGitIssue}` };
  }
  const gitOpts = { env: envs.execGitEnv };
  const [gitDirRes, commonDirRes] = await Promise.all([
    defaultGitExec(repoDir, ["rev-parse", "--path-format=absolute", "--git-dir"], gitOpts),
    defaultGitExec(repoDir, ["rev-parse", "--path-format=absolute", "--git-common-dir"], gitOpts),
  ]);
  const gitDir = stripGitOutputLineDelimiter(gitDirRes.stdout);
  const commonDir = stripGitOutputLineDelimiter(commonDirRes.stdout);
  if (
    gitDirRes.errorCode !== undefined ||
    commonDirRes.errorCode !== undefined ||
    gitDirRes.code !== 0 ||
    commonDirRes.code !== 0 ||
    gitDir === "" ||
    commonDir === ""
  ) {
    return { ok: false, stage: "unsupported_ref_format", stderr: "Could not resolve repository git-dir." };
  }
  const plainIssue = await checkGitDirPlain(gitDir, commonDir);
  if (plainIssue !== null) {
    return { ok: false, stage: "unsupported_ref_format", stderr: `Refusing non-plain git metadata path: ${plainIssue}` };
  }

  const verErr = await assertSupportedGitVersion(repoDir, envs);
  if (verErr) {
    return { ok: false, stage: "unsupported_ref_format", stderr: verErr.stderr };
  }
  const fmtRes = await runProcess("git", [...SAFE_GIT_FLAGS, "-C", repoDir, "rev-parse", "--show-ref-format"], {
    cwd: repoDir,
    env: envs.childEnv,
    timeoutMs: REF_TX_TIMEOUT_MS,
  });
  const refFormat = stripGitOutputLineDelimiter(fmtRes.stdout).trim();
  if (fmtRes.errorCode !== undefined || fmtRes.code !== 0 || (refFormat !== "files" && refFormat !== "reftable")) {
    return { ok: false, stage: "unsupported_ref_format", stderr: `Unsupported ref format: ${refFormat || "unknown"}` };
  }
  return { ok: true, gitDir, commonDir, refFormat };
}

export interface RecoverPendingPublishOptions {
  env?: NodeJS.ProcessEnv;
  fsyncDirectory?: DirFsyncFn;
  fsyncFile?: FileFsyncFn;
  checkProcessHoldsOpenInode?: (pid: number, dev: number, ino: number) => boolean | null;
  onAfterRollbackHeadRestore?: () => void;
  onBeforeFinishRenameCommit?: () => void;
}

function mapTxStageToRecoveryReason(
  stage: Exclude<InteractiveTxResult, { ok: true }>["stage"],
): "lock_failed" | "ref_drift" | "index_drift" | "invalid_index_lock" | "dir_sync_failed" | "tx_failed" {
  if (stage === "lock") return "lock_failed";
  if (stage === "ref_drift" || stage === "prepare") return "ref_drift";
  if (stage === "index_drift") return "index_drift";
  if (stage === "invalid_index_lock") return "invalid_index_lock";
  if (stage === "dir_sync_failed") return "dir_sync_failed";
  return "tx_failed";
}

async function recoverPendingPublishLocked(
  repoDir: string,
  gitDir: string,
  commonDir: string,
  refFormat: "files" | "reftable",
  mode: "finish" | "rollback",
  envs: EffectiveGitEnvs,
  opts: RecoverPendingPublishOptions = {},
): Promise<PublishRecoveryResult> {
  const dirFsync = opts.fsyncDirectory ?? defaultFsyncDirectory;
  const fileFsync = opts.fsyncFile ?? defaultFsyncFile;
  const recoveryPath = join(gitDir, PUBLISH_RECOVERY_FILENAME);
  const ownerPath = join(gitDir, PUBLISH_LOCK_OWNER_FILENAME);
  const refLocksPath = join(gitDir, PUBLISH_REF_LOCKS_FILENAME);
  const gitTxLocksPath = join(gitDir, PUBLISH_GIT_TX_LOCKS_FILENAME);
  const indexLockPath = join(gitDir, "index.lock");

  const hasRecovery = pathEntryExistsNoFollow(recoveryPath);
  const hasOwner = pathEntryExistsNoFollow(ownerPath);
  const hasRefLocks = pathEntryExistsNoFollow(refLocksPath);
  const hasGitTxLocks = pathEntryExistsNoFollow(gitTxLocksPath);

  if (!hasRecovery && (hasOwner || hasRefLocks || hasGitTxLocks)) {
    if (hasOwner) {
      const parsedOwner = parseAndValidateLockOwnerRecord(ownerPath);
      if (!parsedOwner.ok) {
        return { ok: false, reason: parsedOwner.reason, stderr: parsedOwner.stderr };
      }
    }
    if (hasRefLocks) {
      const parsedRefLocks = parseAndValidateRefLocksRecord(refLocksPath);
      if (!parsedRefLocks.ok) {
        return { ok: false, reason: parsedRefLocks.reason, stderr: parsedRefLocks.stderr };
      }
    }
    if (hasGitTxLocks) {
      const parsedGitTx = parseAndValidateGitTxLocksRecord(gitTxLocksPath);
      if (!parsedGitTx.ok) {
        return { ok: false, reason: parsedGitTx.reason, stderr: parsedGitTx.stderr };
      }
    }
    if (mode === "finish") {
      return {
        ok: false,
        reason: "ref_not_committed",
        stderr: "Publish crashed before ref commit; run rollback recovery to clean abandoned lock.",
      };
    }
    if (hasGitTxLocks) {
      const cleanGitTx = cleanupAbandonedGitTxLocks(gitDir, commonDir, dirFsync);
      if (!cleanGitTx.ok) {
        return { ok: false, reason: cleanGitTx.reason, stderr: cleanGitTx.stderr };
      }
    }
    if (hasRefLocks) {
      const cleanRef = cleanupAbandonedRefLocks(gitDir, commonDir, dirFsync);
      if (!cleanRef.ok) {
        return { ok: false, reason: cleanRef.reason, stderr: cleanRef.stderr };
      }
    }
    if (hasOwner) {
      const cleanPreJournal = cleanupAbandonedPreJournalLock(gitDir, ownerPath, indexLockPath, dirFsync);
      if (!cleanPreJournal.ok) {
        return { ok: false, reason: cleanPreJournal.reason, stderr: cleanPreJournal.stderr };
      }
      return { ok: true, action: "cleaned_uncommitted", headSha: cleanPreJournal.headSha };
    }
    const headSha = (await revParseCommitOid(repoDir, "HEAD^{commit}", envs)) ?? "";
    return { ok: true, action: "cleaned_uncommitted", headSha };
  }

  if (hasRecovery && hasGitTxLocks) {
    const cleanGitTx = cleanupAbandonedGitTxLocks(gitDir, commonDir, dirFsync);
    if (!cleanGitTx.ok) {
      return { ok: false, reason: cleanGitTx.reason, stderr: cleanGitTx.stderr };
    }
  }

  if (hasRecovery && hasRefLocks) {
    const cleanRef = cleanupAbandonedRefLocks(gitDir, commonDir, dirFsync);
    if (!cleanRef.ok) {
      return { ok: false, reason: cleanRef.reason, stderr: cleanRef.stderr };
    }
  }

  const parsed = parseAndValidateRecoveryRecord(recoveryPath);
  if (!parsed.ok) return parsed;
  const record = parsed.record;

  let ownerRecord: PublishLockOwnerRecord | null = null;
  if (pathEntryExistsNoFollow(ownerPath)) {
    const parsedOwner = parseAndValidateLockOwnerRecord(ownerPath);
    if (!parsedOwner.ok) {
      return { ok: false, reason: parsedOwner.reason, stderr: parsedOwner.stderr };
    }
    ownerRecord = parsedOwner.record;
  }

  const liveIndexPath = join(gitDir, "index");
  const indexLockPresent = pathEntryExistsNoFollow(indexLockPath);
  if (indexLockPresent) {
    if (record.hasPreparedIndex) {
      if (!doesPreparedIndexLockMatch(indexLockPath, record.preparedIndexSha256, ownerRecord)) {
        return {
          ok: false,
          reason: "invalid_index_lock",
          stderr: "Pending prepared index.lock did not match owner device/inode and recovery SHA-256.",
        };
      }
      const lockTreeRes = await readFrozenIndexFileTree(
        repoDir,
        gitDir,
        commonDir,
        record.targetOid,
        indexLockPath,
        envs,
      );
      if (!lockTreeRes.ok || lockTreeRes.treeOid !== record.expectedTargetTreeOid) {
        return {
          ok: false,
          reason: "invalid_index_lock",
          stderr: `Pending index.lock tree ${lockTreeRes.ok ? lockTreeRes.treeOid : lockTreeRes.stderr} did not match expected ${record.expectedTargetTreeOid}.`,
        };
      }
    } else if (ownerRecord === null || !doesIndexLockMatchOwner(indexLockPath, ownerRecord)) {
      return {
        ok: false,
        reason: "invalid_index_lock",
        stderr: "Pending sentinel index.lock did not match publish lock owner record.",
      };
    }
  }

  const checkCommittedState = async (): Promise<boolean> => {
    const headSym = await readDirectSymrefNoRecurse(repoDir, "HEAD", envs);
    if (headSym !== `refs/heads/${record.targetBranch}`) return false;
    if (!(await isDirectGitBranchRef(repoDir, record.targetBranch, envs))) return false;
    if ((await revParseCommitOid(repoDir, `refs/heads/${record.targetBranch}^{commit}`, envs)) !== record.targetOid) {
      return false;
    }
    if ((await revParseCommitOid(repoDir, `${record.targetOid}^{tree}`, envs)) !== record.expectedTargetTreeOid) {
      return false;
    }
    if (record.targetOid !== record.expectedHeadSha) {
      if ((await revParseCommitOid(repoDir, `${record.targetOid}^1`, envs)) !== record.expectedHeadSha) return false;
    }
    if (record.createBranch) {
      if (!(await isDirectGitBranchRef(repoDir, record.expectedCurrentBranch, envs))) return false;
      if (
        (await revParseCommitOid(repoDir, `refs/heads/${record.expectedCurrentBranch}^{commit}`, envs)) !==
        record.expectedHeadSha
      ) {
        return false;
      }
    }
    return true;
  };

  // After createBranch rollback restores HEAD to expectedCurrentBranch, retain targetBranch safely (another worktree may check it out).
  const checkRollbackHeadRestored = async (): Promise<boolean> => {
    if (!record.createBranch) return false;
    const headSym = await readDirectSymrefNoRecurse(repoDir, "HEAD", envs);
    if (headSym !== `refs/heads/${record.expectedCurrentBranch}`) return false;
    if (!(await isDirectGitBranchRef(repoDir, record.expectedCurrentBranch, envs))) return false;
    if (
      (await revParseCommitOid(repoDir, `refs/heads/${record.expectedCurrentBranch}^{commit}`, envs)) !==
      record.expectedHeadSha
    ) {
      return false;
    }
    return gitRefExists(repoDir, `refs/heads/${record.targetBranch}`, envs);
  };

  const checkUncommittedState = async (): Promise<boolean> => {
    const headSym = await readDirectSymrefNoRecurse(repoDir, "HEAD", envs);
    if (headSym !== `refs/heads/${record.expectedCurrentBranch}`) return false;
    if (!(await isDirectGitBranchRef(repoDir, record.expectedCurrentBranch, envs))) return false;
    if (
      (await revParseCommitOid(repoDir, `refs/heads/${record.expectedCurrentBranch}^{commit}`, envs)) !==
      record.expectedHeadSha
    ) {
      return false;
    }
    if (record.createBranch) {
      return !(await gitRefExists(repoDir, `refs/heads/${record.targetBranch}`, envs));
    }
    return record.targetOid !== record.expectedHeadSha;
  };

  const checkPartialCreateBranchHeadOnly = async (): Promise<boolean> => {
    if (!record.createBranch) return false;
    const headSym = await readDirectSymrefNoRecurse(repoDir, "HEAD", envs);
    if (headSym !== `refs/heads/${record.targetBranch}`) return false;
    if (await gitRefExists(repoDir, `refs/heads/${record.targetBranch}`, envs)) return false;
    if (!(await isDirectGitBranchRef(repoDir, record.expectedCurrentBranch, envs))) return false;
    return (
      (await revParseCommitOid(repoDir, `refs/heads/${record.expectedCurrentBranch}^{commit}`, envs)) ===
      record.expectedHeadSha
    );
  };

  const readLiveIndexTree = (headRef: string | null) =>
    readFrozenIndexFileTree(repoDir, gitDir, commonDir, headRef, liveIndexPath, envs);

  const liveTreeRes = await readLiveIndexTree(record.expectedHeadSha);
  if (!liveTreeRes.ok) {
    return { ok: false, reason: "index_drift", stderr: liveTreeRes.stderr };
  }
  const liveIndexTree = liveTreeRes.treeOid;

  const cleanupJournalAndVerifiedLock = (
    unlinkPreparedIfPresent: boolean,
  ):
    | { ok: true }
    | { ok: false; reason: "dir_sync_failed" | "invalid_index_lock"; stderr: string } => {
    try {
      fsyncRefBackendDirs(
        gitDir,
        commonDir,
        refFormat,
        [record.targetBranch, record.expectedCurrentBranch],
        dirFsync,
        fileFsync,
      );
      if (pathEntryExistsNoFollow(indexLockPath) && (!record.hasPreparedIndex || unlinkPreparedIfPresent)) {
        if (record.hasPreparedIndex) {
          if (!doesPreparedIndexLockMatch(indexLockPath, record.preparedIndexSha256, ownerRecord)) {
            return {
              ok: false,
              reason: "invalid_index_lock",
              stderr: "Pending prepared index.lock no longer matches owner device/inode and recovery SHA-256.",
            };
          }
          unlinkSync(indexLockPath);
          dirFsync(gitDir);
        } else if (ownerRecord !== null && doesIndexLockMatchOwner(indexLockPath, ownerRecord)) {
          unlinkSync(indexLockPath);
          dirFsync(gitDir);
        } else if (indexLockPresent) {
          return {
            ok: false,
            reason: "invalid_index_lock",
            stderr: "Pending sentinel index.lock no longer matches publish lock owner record.",
          };
        }
        // If !record.hasPreparedIndex && !indexLockPresent initially, our sentinel was
        // already removed before recovery started and a concurrent Git process now owns
        // index.lock; leave it untouched and finish removing Ship's stale journal/owner files.
      }
      unlinkSync(recoveryPath);
      if (pathEntryExistsNoFollow(ownerPath)) unlinkSync(ownerPath);
      dirFsync(gitDir);
      return { ok: true };
    } catch (err) {
      return {
        ok: false,
        reason: "dir_sync_failed",
        stderr: err instanceof Error ? err.message : String(err),
      };
    }
  };

  if (mode === "finish") {
    if (await checkUncommittedState()) {
      return {
        ok: false,
        reason: "ref_not_committed",
        stderr: "Cannot finish index install because ref transaction did not commit.",
      };
    }
    if (await checkPartialCreateBranchHeadOnly()) {
      return {
        ok: false,
        reason: "ref_not_committed",
        stderr: "Target branch ref is missing after partial create-branch update; run rollback recovery to restore HEAD.",
      };
    }
    if (!(await checkCommittedState())) {
      return { ok: false, reason: "ref_drift", stderr: "Repository refs drifted from committed recovery state." };
    }

    if (!record.hasPreparedIndex || !indexLockPresent) {
      const expectedFinishLiveTree = record.hasPreparedIndex
        ? record.expectedTargetTreeOid
        : record.expectedIndexTreeOid;
      if (liveIndexTree !== expectedFinishLiveTree) {
        return {
          ok: false,
          reason: record.hasPreparedIndex ? "invalid_index_lock" : "index_drift",
          stderr: record.hasPreparedIndex
            ? "Pending index.lock is missing and live index does not match target tree."
            : `Live index tree ${liveIndexTree} drifted from expected tree ${expectedFinishLiveTree}.`,
        };
      }
      const acquiredLocks: string[] = [];
      try {
        const verifyInstalled = await runInteractiveUpdateRef({
          repoDir,
          gitDir,
          commonDir,
          refFormat,
          dirFsync,
          lockHead: false,
          lockBranches: [record.targetBranch],
          durable: false,
          commands: `verify refs/heads/${record.targetBranch}\0${record.targetOid}\0`,
          envs,
          ...(opts.checkProcessHoldsOpenInode !== undefined
            ? { checkProcessHoldsOpenInode: opts.checkProcessHoldsOpenInode }
            : {}),
          onPrepared: async () => {
            if (record.createBranch && refFormat === "files") {
              const lockRes = acquireOwnedRefLocks(gitDir, commonDir, [record.expectedCurrentBranch], dirFsync);
              acquiredLocks.push(...lockRes.lockPaths);
              if (!lockRes.ok) {
                return { action: "abort", abortStage: "lock", abortStderr: lockRes.stderr };
              }
            }
            if (!(await checkCommittedState())) {
              return { action: "abort", abortStage: "ref_drift", abortStderr: "Refs drifted before stale journal cleanup." };
            }
            const lockedTree = await readLiveIndexTree(record.targetOid);
            if (!lockedTree.ok || lockedTree.treeOid !== expectedFinishLiveTree) {
              return {
                action: "abort",
                abortStage: "index_drift",
                abortStderr: "Live index drifted before stale journal cleanup.",
              };
            }
            if (!record.hasPreparedIndex && pathEntryExistsNoFollow(indexLockPath)) {
              if (ownerRecord === null || !doesIndexLockMatchOwner(indexLockPath, ownerRecord)) {
                return {
                  action: "abort",
                  abortStage: "invalid_index_lock",
                  abortStderr: "Pending sentinel index.lock drifted before journal cleanup.",
                };
              }
            }
            return { action: "commit" };
          },
        });
        if (!verifyInstalled.ok) {
          return { ok: false, reason: mapTxStageToRecoveryReason(verifyInstalled.stage), stderr: verifyInstalled.stderr };
        }
        if (acquiredLocks.length > 0) {
          const refRel = releaseOwnedRefLocks(gitDir, acquiredLocks.splice(0), dirFsync);
          if (!refRel.ok) {
            return { ok: false, reason: "dir_sync_failed", stderr: refRel.stderr };
          }
        }
      } finally {
        if (acquiredLocks.length > 0) {
          releaseOwnedRefLocks(gitDir, acquiredLocks.splice(0), dirFsync);
        }
      }
      const cleanFin = cleanupJournalAndVerifiedLock(false);
      if (!cleanFin.ok) return cleanFin;
      return { ok: true, action: "already_installed", headSha: record.targetOid };
    }

    if (liveIndexTree !== record.expectedIndexTreeOid) {
      return {
        ok: false,
        reason: "index_drift",
        stderr: `Live index tree ${liveIndexTree} drifted from expected pre-stage tree ${record.expectedIndexTreeOid}.`,
      };
    }

    const acquiredLocks: string[] = [];
    let renameSucceeded = false;
    let postRenameDirSyncSucceeded = false;
    let invalidIndexLockDuringRename = false;
    let renameErrorMsg: string | null = null;
    try {
      let tx: InteractiveTxResult;
      try {
        tx = await runInteractiveUpdateRef({
          repoDir,
          gitDir,
          commonDir,
          refFormat,
          dirFsync,
          lockHead: false,
          lockBranches: [record.targetBranch],
          durable: false,
          commands: `verify refs/heads/${record.targetBranch}\0${record.targetOid}\0`,
          envs,
          ...(opts.checkProcessHoldsOpenInode !== undefined
            ? { checkProcessHoldsOpenInode: opts.checkProcessHoldsOpenInode }
            : {}),
          onPrepared: async () => {
            if (record.createBranch && refFormat === "files") {
              const lockRes = acquireOwnedRefLocks(gitDir, commonDir, [record.expectedCurrentBranch], dirFsync);
              acquiredLocks.push(...lockRes.lockPaths);
              if (!lockRes.ok) {
                return { action: "abort", abortStage: "lock", abortStderr: lockRes.stderr };
              }
            }
            if (!(await checkCommittedState())) {
              return { action: "abort", abortStage: "ref_drift", abortStderr: "Refs drifted under recovery lock." };
            }
            const lockedLiveTree = await readLiveIndexTree(record.targetOid);
            if (!lockedLiveTree.ok || lockedLiveTree.treeOid !== record.expectedIndexTreeOid) {
              return { action: "abort", abortStage: "index_drift", abortStderr: "Live index drifted under recovery lock." };
            }
            const lockedLockTree = await readFrozenIndexFileTree(
              repoDir,
              gitDir,
              commonDir,
              record.targetOid,
              indexLockPath,
              envs,
            );
            if (
              !doesPreparedIndexLockMatch(indexLockPath, record.preparedIndexSha256, ownerRecord) ||
              !lockedLockTree.ok ||
              lockedLockTree.treeOid !== record.expectedTargetTreeOid
            ) {
              return {
                action: "abort",
                abortStage: "invalid_index_lock",
                abortStderr: "index.lock failed verification under lock.",
              };
            }
            return {
              action: "commit",
              beforeCommit: () => {
                try {
                  opts.onBeforeFinishRenameCommit?.();
                  if (
                    ownerRecord === null ||
                    ownerRecord.preparedDev === undefined ||
                    ownerRecord.preparedIno === undefined ||
                    ownerRecord.preparedIndexSha256 !== record.preparedIndexSha256
                  ) {
                    invalidIndexLockDuringRename = true;
                    throw new Error("Pending prepared index.lock owner metadata is missing or mismatched.");
                  }
                  // Verify SHA-256 and owner (dev, ino) on the opened O_NOFOLLOW fd and restore the
                  // prepared index's floored mtime onto index.lock right before rename for TOCTOU & racy-git safety.
                  try {
                    verifyAndRestoreIndexLockMtimeNoFollow(
                      indexLockPath,
                      record.preparedIndexSha256!,
                      record.preparedIndexMtimeSec!,
                      { dev: ownerRecord.preparedDev, ino: ownerRecord.preparedIno },
                    );
                  } catch (verifyErr) {
                    invalidIndexLockDuringRename = true;
                    throw verifyErr;
                  }
                  // Mutual-exclusion scope boundary: normal Git processes open index.lock with O_CREAT | O_EXCL
                  // and cannot overwrite an existing lockfile. Because POSIX rename(2) operates by path rather than
                  // file descriptor (matching Git's own commit_lock_file()), a hostile replacement during
                  // fsyncSync/renameSync lies outside lockfile mutual exclusion; the post-rename inode check ensures
                  // recovery fails closed rather than deleting the journal if the installed inode differs.
                  renameSync(indexLockPath, liveIndexPath);
                  const installedStat = lstatSync(liveIndexPath);
                  if (
                    !installedStat.isFile() ||
                    installedStat.dev !== ownerRecord.preparedDev ||
                    installedStat.ino !== ownerRecord.preparedIno
                  ) {
                    invalidIndexLockDuringRename = true;
                    throw new Error("Installed live index device/inode did not match verified prepared index.lock.");
                  }
                  renameSucceeded = true;
                  fsyncRefBackendDirs(
                    gitDir,
                    commonDir,
                    refFormat,
                    [record.targetBranch, record.expectedCurrentBranch],
                    dirFsync,
                    fileFsync,
                  );
                  postRenameDirSyncSucceeded = true;
                } catch (err) {
                  renameErrorMsg = err instanceof Error ? err.message : String(err);
                  throw err;
                }
              },
            };
          },
        });
      } catch (err) {
        return {
          ok: false,
          reason:
            invalidIndexLockDuringRename && !renameSucceeded
              ? "invalid_index_lock"
              : renameSucceeded && !postRenameDirSyncSucceeded
                ? "dir_sync_failed"
                : "tx_failed",
          stderr: renameErrorMsg ?? (err instanceof Error ? err.message : String(err)),
        };
      }
      if (!tx.ok) {
        return { ok: false, reason: mapTxStageToRecoveryReason(tx.stage), stderr: tx.stderr };
      }
      if (!postRenameDirSyncSucceeded) {
        return {
          ok: false,
          reason: "tx_failed",
          stderr: "Index installation did not complete.",
        };
      }
      if (acquiredLocks.length > 0) {
        const refRel = releaseOwnedRefLocks(gitDir, acquiredLocks.splice(0), dirFsync);
        if (!refRel.ok) {
          return {
            ok: false,
            reason: "dir_sync_failed",
            stderr: refRel.stderr,
          };
        }
      }
      try {
        unlinkSync(recoveryPath);
        if (pathEntryExistsNoFollow(ownerPath)) unlinkSync(ownerPath);
        dirFsync(gitDir);
      } catch (err) {
        return {
          ok: false,
          reason: "dir_sync_failed",
          stderr: err instanceof Error ? err.message : String(err),
        };
      }
      return { ok: true, action: "installed_prepared_index", headSha: record.targetOid };
    } finally {
      if (acquiredLocks.length > 0) {
        releaseOwnedRefLocks(gitDir, acquiredLocks.splice(0), dirFsync);
      }
    }
  }

  // mode === "rollback": clean stale post-unlink journal safely when prepared index is gone,
  // otherwise validate live pre-stage index and remaining index.lock (prepared or sentinel).
  if (record.hasPreparedIndex && !indexLockPresent) {
    const isUncommitted = await checkUncommittedState();
    const isHeadRestored = !isUncommitted && (await checkRollbackHeadRestored());
    const isNoCommitAtHead =
      !isUncommitted &&
      !isHeadRestored &&
      !record.createBranch &&
      record.targetOid === record.expectedHeadSha &&
      (await checkCommittedState());

    if ((isUncommitted || isHeadRestored || isNoCommitAtHead) && liveIndexTree === record.expectedIndexTreeOid) {
      const cleanStaleTx = await runInteractiveUpdateRef({
        repoDir,
        gitDir,
        commonDir,
        refFormat,
        dirFsync,
        lockHead: false,
        lockBranches: [record.expectedCurrentBranch],
        durable: false,
        commands: `verify refs/heads/${record.expectedCurrentBranch}\0${record.expectedHeadSha}\0`,
        envs,
        ...(opts.checkProcessHoldsOpenInode !== undefined
          ? { checkProcessHoldsOpenInode: opts.checkProcessHoldsOpenInode }
          : {}),
        onPrepared: async () => {
          const stillValid = isUncommitted
            ? await checkUncommittedState()
            : isHeadRestored
              ? await checkRollbackHeadRestored()
              : await checkCommittedState();
          if (!stillValid) {
            return {
              action: "abort",
              abortStage: "ref_drift",
              abortStderr: "Ref state drifted before stale rollback cleanup.",
            };
          }
          const lockedTree = await readLiveIndexTree(record.expectedHeadSha);
          if (!lockedTree.ok || lockedTree.treeOid !== record.expectedIndexTreeOid) {
            return {
              action: "abort",
              abortStage: "index_drift",
              abortStderr: "Live index drifted before stale rollback cleanup.",
            };
          }
          return { action: "commit" };
        },
      });
      if (!cleanStaleTx.ok) {
        return { ok: false, reason: mapTxStageToRecoveryReason(cleanStaleTx.stage), stderr: cleanStaleTx.stderr };
      }
      const cleanStaleFiles = cleanupJournalAndVerifiedLock(false);
      if (!cleanStaleFiles.ok) return cleanStaleFiles;
      if (isHeadRestored || isNoCommitAtHead) {
        return {
          ok: true,
          action: "rolled_back",
          headSha: record.expectedHeadSha,
          ...(record.createBranch ? { retainedTargetBranch: record.targetBranch } : {}),
        };
      }
      return { ok: true, action: "cleaned_uncommitted", headSha: record.expectedHeadSha };
    }
    return {
      ok: false,
      reason: "invalid_index_lock",
      stderr: "Cannot roll back safely because pending index.lock is missing.",
    };
  }

  if (liveIndexTree !== record.expectedIndexTreeOid) {
    return {
      ok: false,
      reason: "index_drift",
      stderr: `Cannot roll back safely because live index ${liveIndexTree} != ${record.expectedIndexTreeOid}.`,
    };
  }

  const verifyIndexPreconditionsLocked = async (): Promise<InteractiveTxPrepareOutcome | null> => {
    const lockedLiveTree = await readLiveIndexTree(record.expectedHeadSha);
    if (!lockedLiveTree.ok || lockedLiveTree.treeOid !== record.expectedIndexTreeOid) {
      return { action: "abort", abortStage: "index_drift", abortStderr: "Live index drifted under rollback lock." };
    }
    if (record.hasPreparedIndex) {
      const lockedLockTree = await readFrozenIndexFileTree(
        repoDir,
        gitDir,
        commonDir,
        record.expectedHeadSha,
        indexLockPath,
        envs,
      );
      if (
        !doesPreparedIndexLockMatch(indexLockPath, record.preparedIndexSha256, ownerRecord) ||
        !lockedLockTree.ok ||
        lockedLockTree.treeOid !== record.expectedTargetTreeOid
      ) {
        return { action: "abort", abortStage: "invalid_index_lock", abortStderr: "Pending index.lock drifted under lock." };
      }
    } else if (pathEntryExistsNoFollow(indexLockPath)) {
      if (ownerRecord === null || !doesIndexLockMatchOwner(indexLockPath, ownerRecord)) {
        return {
          action: "abort",
          abortStage: "invalid_index_lock",
          abortStderr: "Pending sentinel index.lock drifted under lock.",
        };
      }
    }
    return null;
  };

  const cleanupLockAndJournalAfterRollback = () => cleanupJournalAndVerifiedLock(true);

  const runTxWithShipRefLocks = async (
    txOpts: {
      lockHead: boolean;
      lockBranches: readonly string[];
      durable: boolean;
      commands: string;
    },
    shipBranches: readonly string[],
    onPreparedLocked: () => Promise<InteractiveTxPrepareOutcome>,
  ): Promise<PublishRecoveryResult | null> => {
    const acquiredLocks: string[] = [];
    try {
      const res = await runInteractiveUpdateRef({
        repoDir,
        gitDir,
        commonDir,
        refFormat,
        dirFsync,
        lockHead: txOpts.lockHead,
        lockBranches: txOpts.lockBranches,
        durable: txOpts.durable,
        commands: txOpts.commands,
        envs,
        ...(opts.checkProcessHoldsOpenInode !== undefined
          ? { checkProcessHoldsOpenInode: opts.checkProcessHoldsOpenInode }
          : {}),
        onPrepared: async () => {
          if (refFormat === "files" && shipBranches.length > 0) {
            const lockRes = acquireOwnedRefLocks(gitDir, commonDir, shipBranches, dirFsync);
            acquiredLocks.push(...lockRes.lockPaths);
            if (!lockRes.ok) {
              return { action: "abort", abortStage: "lock", abortStderr: lockRes.stderr };
            }
          }
          return onPreparedLocked();
        },
      });
      if (!res.ok) {
        return { ok: false, reason: mapTxStageToRecoveryReason(res.stage), stderr: res.stderr };
      }
      if (acquiredLocks.length > 0) {
        const refRel = releaseOwnedRefLocks(gitDir, acquiredLocks.splice(0), dirFsync);
        if (!refRel.ok) {
          return { ok: false, reason: "dir_sync_failed", stderr: refRel.stderr };
        }
      }
      return null;
    } finally {
      if (acquiredLocks.length > 0) {
        releaseOwnedRefLocks(gitDir, acquiredLocks.splice(0), dirFsync);
      }
    }
  };

  if (await checkUncommittedState()) {
    const cleanErr = await runTxWithShipRefLocks(
      {
        lockHead: false,
        lockBranches: [record.expectedCurrentBranch],
        durable: false,
        commands: `verify refs/heads/${record.expectedCurrentBranch}\0${record.expectedHeadSha}\0`,
      },
      [],
      async () => {
        if (!(await checkUncommittedState())) {
          return {
            action: "abort",
            abortStage: "ref_drift",
            abortStderr: "Ref state drifted from uncommitted recovery state.",
          };
        }
        const idxErr = await verifyIndexPreconditionsLocked();
        if (idxErr) return idxErr;
        return { action: "commit" };
      },
    );
    if (cleanErr) return cleanErr;
    const cleanFiles = cleanupLockAndJournalAfterRollback();
    if (!cleanFiles.ok) return cleanFiles;
    return { ok: true, action: "cleaned_uncommitted", headSha: record.expectedHeadSha };
  }

  if (!record.createBranch) {
    if (!(await checkCommittedState())) {
      return { ok: false, reason: "ref_drift", stderr: "Committed branch state drifted before rollback." };
    }
    const rbCmds =
      record.targetOid !== record.expectedHeadSha
        ? `update refs/heads/${record.targetBranch}\0${record.expectedHeadSha}\0${record.targetOid}\0`
        : `verify refs/heads/${record.targetBranch}\0${record.expectedHeadSha}\0`;
    const rbErr = await runTxWithShipRefLocks(
      {
        lockHead: false,
        lockBranches: [record.targetBranch],
        durable: true,
        commands: rbCmds,
      },
      [],
      async () => {
        if (!(await checkCommittedState())) {
          return {
            action: "abort",
            abortStage: "ref_drift",
            abortStderr: "Committed branch state drifted under rollback lock.",
          };
        }
        const idxErr = await verifyIndexPreconditionsLocked();
        if (idxErr) return idxErr;
        return { action: "commit" };
      },
    );
    if (rbErr) return rbErr;
    const cleanFiles = cleanupLockAndJournalAfterRollback();
    if (!cleanFiles.ok) return cleanFiles;
    return { ok: true, action: "rolled_back", headSha: record.expectedHeadSha };
  }

  const committed = await checkCommittedState();
  const partialHeadOnly = !committed && (await checkPartialCreateBranchHeadOnly());
  const headRestored = !committed && !partialHeadOnly && (await checkRollbackHeadRestored());
  if (!committed && !partialHeadOnly && !headRestored) {
    return { ok: false, reason: "ref_drift", stderr: "Created branch state drifted before rollback." };
  }

  if (committed || partialHeadOnly) {
    const restoreErr = await runTxWithShipRefLocks(
      {
        lockHead: true,
        lockBranches: [record.expectedCurrentBranch],
        durable: true,
        commands:
          `symref-update HEAD\0refs/heads/${record.expectedCurrentBranch}\0ref\0refs/heads/${record.targetBranch}\0` +
          `verify refs/heads/${record.expectedCurrentBranch}\0${record.expectedHeadSha}\0`,
      },
      [record.targetBranch],
      async () => {
        const expectedOk = committed
          ? await checkCommittedState()
          : await checkPartialCreateBranchHeadOnly();
        if (!expectedOk) {
          return {
            action: "abort",
            abortStage: "ref_drift",
            abortStderr: "Refs drifted under createBranch rollback HEAD-restore lock.",
          };
        }
        const idxErr = await verifyIndexPreconditionsLocked();
        if (idxErr) return idxErr;
        return { action: "commit" };
      },
    );
    if (restoreErr) return restoreErr;
    try {
      opts.onAfterRollbackHeadRestore?.();
    } catch (err) {
      return {
        ok: false,
        reason: "tx_failed",
        stderr: err instanceof Error ? err.message : String(err),
      };
    }
  } else {
    const resumeErr = await runTxWithShipRefLocks(
      {
        lockHead: false,
        lockBranches: [record.expectedCurrentBranch],
        durable: false,
        commands: `verify refs/heads/${record.expectedCurrentBranch}\0${record.expectedHeadSha}\0`,
      },
      [],
      async () => {
        if (!(await checkRollbackHeadRestored())) {
          return {
            action: "abort",
            abortStage: "ref_drift",
            abortStderr: "Restored HEAD drifted before rollback cleanup.",
          };
        }
        const idxErr = await verifyIndexPreconditionsLocked();
        if (idxErr) return idxErr;
        return { action: "commit" };
      },
    );
    if (resumeErr) return resumeErr;
  }

  const cleanFiles = cleanupLockAndJournalAfterRollback();
  if (!cleanFiles.ok) return cleanFiles;
  return {
    ok: true,
    action: "rolled_back",
    headSha: record.expectedHeadSha,
    ...(committed || headRestored ? { retainedTargetBranch: record.targetBranch } : {}),
  };
}

/** Finish or roll back an interrupted publish transaction while holding `<gitDir>/ship-publish.lock`. */
export async function recoverPendingPublishAt(
  root: string,
  mode: "finish" | "rollback",
  opts: RecoverPendingPublishOptions = {},
): Promise<PublishRecoveryResult> {
  const topRoot = await resolveWorktreeRoot(root, opts.env);
  const envs = buildEffectiveGitEnvs(opts.env);
  const resolved = await resolveGitDirsAndFormat(topRoot, envs);
  if (!resolved.ok) {
    return { ok: false, reason: "unsupported_ref_format", stderr: resolved.stderr };
  }
  const { gitDir, commonDir, refFormat } = resolved;
  const publishLock = acquireCheckoutPublishLock(gitDir);
  if (!publishLock.ok) {
    return { ok: false, reason: "lock_busy", stderr: publishLock.error };
  }
  try {
    return await recoverPendingPublishLocked(topRoot, gitDir, commonDir, refFormat, mode, envs, opts);
  } finally {
    releaseCheckoutPublishLock(publishLock.lock);
  }
}

export async function runAtomicLockedPublishTransaction(opts: {
  repoDir: string;
  createBranch: boolean;
  targetBranch: string;
  expectedCurrentBranch: string;
  expectedHeadSha: string;
  expectedIndexTreeOid: string;
  expectedTreeOid: string | null;
  filesToStage: readonly string[];
  expectedCommitPaths: readonly string[];
  commitMessage?: string;
  env?: NodeJS.ProcessEnv;
  lockAlreadyHeld?: boolean;
  fsyncDirectory?: DirFsyncFn;
  fsyncFile?: FileFsyncFn;
  execCommitTree?: (args: readonly string[], stdin: string) => Promise<ExecResult>;
  checkProcessHoldsOpenInode?: (pid: number, dev: number, ino: number) => boolean | null;
  onBeforePopulateIndexLock?: (ctx: { disposableIdxPath: string }) => void;
  onBeforeCommit?: (ctx: {
    candidateTreeOid: string;
  }) => Promise<{ ok: true } | { ok: false; stderr: string }>;
  onAfterIndexLockAcquired?: () => void;
  onBeforeFinishRenameCommit?: () => void;
  onPrepared?: (ctx: {
    gitDir: string;
    commonDir: string;
    refFormat: "files" | "reftable";
    targetOid: string;
    candidateTreeOid: string;
    updateRefPid?: number;
  }) => Promise<"commit" | "abort"> | "commit" | "abort";
  onBeforeIndexRename?: (ctx: {
    gitDir: string;
    commonDir: string;
    targetOid: string;
    indexLockPath: string;
    liveIndexPath: string;
    recoveryPath: string;
  }) => void;
}): Promise<AtomicLockedPublishResult> {
  const dirFsync = opts.fsyncDirectory ?? defaultFsyncDirectory;
  const fileFsync = opts.fsyncFile ?? defaultFsyncFile;
  const envs = buildEffectiveGitEnvs(opts.env);
  const resolved = await resolveGitDirsAndFormat(opts.repoDir, envs);
  if (!resolved.ok) {
    return { ok: false, stage: "unsupported_ref_format", stderr: resolved.stderr };
  }
  const { gitDir, commonDir, refFormat } = resolved;

  let ownedPublishLock: CheckoutPublishLockHandle | null = null;
  if (!opts.lockAlreadyHeld) {
    const pubLock = acquireCheckoutPublishLock(gitDir);
    if (!pubLock.ok) {
      return { ok: false, stage: "lock", stderr: pubLock.error };
    }
    ownedPublishLock = pubLock.lock;
  }

  const liveIndexPath = join(gitDir, "index");
  const indexLockPath = join(gitDir, "index.lock");
  const recoveryPath = join(gitDir, PUBLISH_RECOVERY_FILENAME);
  const ownerPath = join(gitDir, PUBLISH_LOCK_OWNER_FILENAME);
  const refLocksPath = join(gitDir, PUBLISH_REF_LOCKS_FILENAME);
  const gitTxLocksPath = join(gitDir, PUBLISH_GIT_TX_LOCKS_FILENAME);
  let indexLockUnlinkArmed = false;
  let ownerUnlinkArmed = false;
  let currentOwnerRecord: PublishLockOwnerRecord | null = null;
  let lockTmpPath: string | null = null;
  let stagedTmpPath: string | null = null;
  let stagedTmpMoved = false;
  const acquiredRefLocks: string[] = [];
  let scratch: Awaited<ReturnType<typeof createScratchGitDir>> | null = null;
  let tempObjDir: string | null = null;

  try {
    if (pathEntryExistsNoFollow(recoveryPath)) {
      return {
        ok: false,
        stage: "pending_recovery",
        recoveryPending: true,
        stderr: `Refusing publish while pending recovery record exists: ${recoveryPath}`,
      };
    }

    // Reconcile any abandoned Git update-ref locks BEFORE cleaning ref/index locks.
    if (pathEntryExistsNoFollow(gitTxLocksPath)) {
      const cleanGitTx = cleanupAbandonedGitTxLocks(gitDir, commonDir, dirFsync);
      if (!cleanGitTx.ok) {
        return {
          ok: false,
          stage: "lock",
          stderr: cleanGitTx.stderr,
        };
      }
    }

    // Reconcile any pre-journal abandoned ref locks BEFORE cleaning owner / index locks.
    if (pathEntryExistsNoFollow(refLocksPath)) {
      const cleanRefLocks = cleanupAbandonedRefLocks(gitDir, commonDir, dirFsync);
      if (!cleanRefLocks.ok) {
        return {
          ok: false,
          stage: "lock",
          stderr: cleanRefLocks.stderr,
        };
      }
    }

    // Reconcile any pre-journal abandoned Ship lock before checking/acquiring `<gitDir>/index.lock`.
    if (pathEntryExistsNoFollow(ownerPath)) {
      const cleanAbandoned = cleanupAbandonedPreJournalLock(gitDir, ownerPath, indexLockPath, dirFsync);
      if (!cleanAbandoned.ok) {
        return {
          ok: false,
          stage: "lock",
          stderr: cleanAbandoned.stderr,
        };
      }
    }

    // Install `<gitDir>/index.lock` atomically via linkSync ONLY after durably recording ownership.
    let initialOwnerRecord: PublishLockOwnerRecord;
    try {
      const sentinel = createSentinelTempFile(gitDir, ".ship-idx-lock", ABANDONED_LOCK_SENTINEL_PREFIX);
      lockTmpPath = sentinel.tmpPath;
      initialOwnerRecord = {
        version: 1,
        nonce: sentinel.nonce,
        dev: sentinel.dev,
        ino: sentinel.ino,
        expectedCurrentBranch: opts.expectedCurrentBranch,
        expectedHeadSha: opts.expectedHeadSha,
        expectedIndexTreeOid: opts.expectedIndexTreeOid,
      };
      currentOwnerRecord = initialOwnerRecord;
      writeFileAtomically(ownerPath, gitDir, Buffer.from(`${JSON.stringify(initialOwnerRecord)}\n`, "utf8"), dirFsync);
      ownerUnlinkArmed = true;
      linkSync(sentinel.tmpPath, indexLockPath);
      indexLockUnlinkArmed = true;
      unlinkSync(sentinel.tmpPath);
      lockTmpPath = null;
      dirFsync(gitDir);
      opts.onAfterIndexLockAcquired?.();
    } catch (err) {
      return {
        ok: false,
        stage: "lock",
        stderr: err instanceof Error ? err.message : String(err),
      };
    }

    if (pathEntryExistsNoFollow(recoveryPath)) {
      return {
        ok: false,
        stage: "pending_recovery",
        recoveryPending: true,
        stderr: `Refusing publish while pending recovery record exists: ${recoveryPath}`,
      };
    }

    const preStageFrozen = await readFrozenIndexFileTree(
      opts.repoDir,
      gitDir,
      commonDir,
      opts.expectedHeadSha,
      liveIndexPath,
      envs,
    );
    if (!preStageFrozen.ok) {
      return {
        ok: false,
        stage: "stage_failed",
        stderr: preStageFrozen.stderr,
      };
    }
    if (preStageFrozen.treeOid !== opts.expectedIndexTreeOid) {
      return {
        ok: false,
        stage: "pre_stage_index_drift",
        observedIndexTree: preStageFrozen.treeOid,
        stderr: `Pre-stage live index drifted: expected ${opts.expectedIndexTreeOid}, got ${preStageFrozen.treeOid}`,
      };
    }

    try {
      if (opts.expectedTreeOid === null) {
        tempObjDir = mkdtempSync(join(tmpdir(), "ship-empty-stage-obj-"));
      }
      scratch = await createScratchGitDir(opts.repoDir, gitDir, commonDir, opts.expectedHeadSha, envs, {
        copyIndexPreservingMtime: true,
        indexSourcePath: liveIndexPath,
        ...(tempObjDir ? { tempObjectDir: tempObjDir } : {}),
      });
    } catch (err) {
      return {
        ok: false,
        stage: "stage_failed",
        stderr: err instanceof Error ? err.message : String(err),
      };
    }
    const disposableIdxPath = join(scratch.scratchDir, "index");

    let postAddMtimeSec = Number.POSITIVE_INFINITY;
    if (opts.filesToStage.length > 0) {
      const lsRes = await runProcess(
        "git",
        [
          ...SAFE_GIT_FLAGS,
          "--git-dir",
          scratch.scratchDir,
          "--work-tree",
          opts.repoDir,
          ...DISPOSABLE_INDEX_GIT_ARGS,
          "ls-files",
          "-z",
        ],
        { cwd: opts.repoDir, env: scratch.scratchEnv, binary: true, timeoutMs: GIT_MUTATION_TIMEOUT_MS },
      );
      const trackedRes = decodeStrictUtf8NulPaths(lsRes.stdoutBuffer ?? Buffer.alloc(0));
      if (lsRes.errorCode !== undefined || lsRes.code !== 0 || !trackedRes.ok) {
        return {
          ok: false,
          stage: "stage_failed",
          stderr: lsRes.stderr.trim() || "Failed to list tracked index files during staging.",
        };
      }
      const trackedSet = new Set(trackedRes.paths);
      const pathsToAdd = opts.filesToStage.filter(
        (p) => pathEntryExistsNoFollow(join(opts.repoDir, p.replace(/\/+$/u, ""))) || trackedSet.has(p),
      );
      if (pathsToAdd.length > 0) {
        const addRes = await runProcess(
          "git",
          [
            ...SAFE_GIT_FLAGS,
            "--git-dir",
            scratch.scratchDir,
            "--work-tree",
            opts.repoDir,
            ...DISPOSABLE_INDEX_GIT_ARGS,
            ...DURABLE_GIT_FSYNC_ARGS,
            "add",
            "--pathspec-from-file=-",
            "--pathspec-file-nul",
          ],
          {
            cwd: opts.repoDir,
            env: scratch.scratchEnv,
            stdin: `${pathsToAdd.join("\0")}\0`,
            timeoutMs: GIT_MUTATION_TIMEOUT_MS,
          },
        );
        if (addRes.errorCode !== undefined || addRes.code !== 0) {
          return {
            ok: false,
            stage: "stage_failed",
            stderr: addRes.stderr.trim() || "git add failed while staging approved files.",
          };
        }
      }
      if (existsSync(disposableIdxPath)) {
        postAddMtimeSec = Math.floor(lstatSync(disposableIdxPath).mtimeMs / 1000);
        const flattenRes = await runProcess(
          "git",
          [
            ...SAFE_GIT_FLAGS,
            "--git-dir",
            scratch.scratchDir,
            "--work-tree",
            opts.repoDir,
            ...DISPOSABLE_INDEX_GIT_ARGS,
            ...DURABLE_GIT_FSYNC_ARGS,
            "update-index",
            "--no-split-index",
          ],
          { cwd: opts.repoDir, env: scratch.scratchEnv, timeoutMs: GIT_MUTATION_TIMEOUT_MS },
        );
        if (flattenRes.errorCode !== undefined || flattenRes.code !== 0) {
          return {
            ok: false,
            stage: "stage_failed",
            stderr: flattenRes.stderr.trim() || "Failed to flatten disposable split index.",
          };
        }
      }
    }

    const expectedTargetTree =
      opts.expectedTreeOid ?? (await revParseCommitOid(opts.repoDir, `${opts.expectedHeadSha}^{tree}`, envs));
    if (expectedTargetTree === null) {
      return {
        ok: false,
        stage: "candidate_mismatch",
        stderr: "Could not resolve expected HEAD tree OID.",
      };
    }

    const candDiffRes = await runProcess(
      "git",
      [
        ...SAFE_GIT_FLAGS,
        "--git-dir",
        scratch.scratchDir,
        "--work-tree",
        opts.repoDir,
        ...DISPOSABLE_INDEX_GIT_ARGS,
        "diff",
        "--cached",
        "--no-renames",
        "--ignore-submodules=none",
        "--name-only",
        "-z",
        "--end-of-options",
        opts.expectedHeadSha,
        "--",
      ],
      { cwd: opts.repoDir, env: scratch.scratchEnv, binary: true, timeoutMs: GIT_MUTATION_TIMEOUT_MS },
    );
    const candDelta = decodeStrictUtf8NulPaths(candDiffRes.stdoutBuffer ?? Buffer.alloc(0));
    const expectedPathsSorted = [...new Set(opts.expectedCommitPaths)].sort();
    const actualPathsSorted = [...candDelta.paths].sort();
    if (
      candDiffRes.errorCode !== undefined ||
      candDiffRes.code !== 0 ||
      !candDelta.ok ||
      actualPathsSorted.length !== expectedPathsSorted.length ||
      actualPathsSorted.some((p, i) => p !== expectedPathsSorted[i])
    ) {
      return {
        ok: false,
        stage: "commit_delta_mismatch",
        stderr: candDiffRes.stderr.trim() || "Staged commit delta paths did not match expectedCommitPaths.",
      };
    }

    const writeTreeRes = await runProcess(
      "git",
      [
        ...SAFE_GIT_FLAGS,
        "--git-dir",
        scratch.scratchDir,
        "--work-tree",
        opts.repoDir,
        ...DISPOSABLE_INDEX_GIT_ARGS,
        ...DURABLE_GIT_FSYNC_ARGS,
        "write-tree",
      ],
      { cwd: opts.repoDir, env: scratch.scratchEnv, timeoutMs: GIT_MUTATION_TIMEOUT_MS },
    );
    const candTree = stripGitOutputLineDelimiter(writeTreeRes.stdout).trim();
    if (writeTreeRes.errorCode !== undefined || writeTreeRes.code !== 0 || candTree !== expectedTargetTree) {
      return {
        ok: false,
        stage: "candidate_mismatch",
        stderr: `Candidate index tree mismatch: got ${candTree || "none"}, expected ${expectedTargetTree}`,
      };
    }

    if (opts.onBeforeCommit) {
      const preCommitCheck = await opts.onBeforeCommit({ candidateTreeOid: candTree });
      if (!preCommitCheck.ok) {
        return {
          ok: false,
          stage: "candidate_rejected",
          stderr: preCommitCheck.stderr,
        };
      }
    }

    let hasPreparedIndex = false;
    let preparedIndexSha256 = "";
    let preparedIndexMtimeSec = 0;
    if (opts.filesToStage.length > 0 && existsSync(disposableIdxPath)) {
      opts.onBeforePopulateIndexLock?.({ disposableIdxPath });
      const dispStat = lstatSync(disposableIdxPath);
      preparedIndexMtimeSec = Math.min(postAddMtimeSec, Math.floor(dispStat.mtimeMs / 1000));
      const preparedAtimeSec = dispStat.atimeMs / 1000;
      const stagedBytes = readFileSync(disposableIdxPath);
      const stagedSha = createHash("sha256").update(stagedBytes).digest("hex");
      const candidateStagedTmp = join(gitDir, `.ship-staged-${process.pid}-${randomBytes(6).toString("hex")}`);
      let stagedFd: number | null = null;
      let stagedDev = 0;
      let stagedIno = 0;
      try {
        stagedFd = openSync(
          candidateStagedTmp,
          fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | fsConstants.O_NOFOLLOW,
          0o600,
        );
        stagedTmpPath = candidateStagedTmp;
        let written = 0;
        while (written < stagedBytes.length) {
          written += writeSync(stagedFd, stagedBytes, written, stagedBytes.length - written);
        }
        futimesSync(stagedFd, preparedAtimeSec, preparedIndexMtimeSec);
        fsyncSync(stagedFd);
        const st = fstatSync(stagedFd);
        stagedDev = st.dev;
        stagedIno = st.ino;
      } finally {
        if (stagedFd !== null) {
          closeSync(stagedFd);
          stagedFd = null;
        }
      }
      const updatedOwner: PublishLockOwnerRecord = {
        ...initialOwnerRecord,
        preparedDev: stagedDev,
        preparedIno: stagedIno,
        preparedIndexSha256: stagedSha,
      };
      writeFileAtomically(ownerPath, gitDir, Buffer.from(`${JSON.stringify(updatedOwner)}\n`, "utf8"), dirFsync);
      currentOwnerRecord = updatedOwner;
      renameSync(candidateStagedTmp, indexLockPath);
      stagedTmpMoved = true;
      dirFsync(gitDir);
      preparedIndexSha256 = stagedSha;
      hasPreparedIndex = true;
    }

    let targetOid = opts.expectedHeadSha;
    if (opts.expectedTreeOid !== null) {
      const commitArgs = ["commit-tree", opts.expectedTreeOid, "-p", opts.expectedHeadSha];
      const commitRes = opts.execCommitTree
        ? await opts.execCommitTree(commitArgs, opts.commitMessage ?? "")
        : await runProcess(
            "git",
            [...SAFE_GIT_FLAGS, ...DURABLE_GIT_FSYNC_ARGS, "-C", opts.repoDir, ...commitArgs],
            {
              cwd: opts.repoDir,
              env: mergeEnv(envs.childEnv, undefined),
              stdin: opts.commitMessage ?? "",
              timeoutMs: GIT_MUTATION_TIMEOUT_MS,
            },
          );
      targetOid = stripGitOutputLineDelimiter(commitRes.stdout).trim();
      if (commitRes.errorCode !== undefined || commitRes.code !== 0 || !OID_RE.test(targetOid)) {
        return {
          ok: false,
          stage: "commit_failed",
          stderr: commitRes.stderr.trim() || "git commit-tree failed to create commit.",
        };
      }
      const [createdTree, createdParent] = await Promise.all([
        revParseCommitOid(opts.repoDir, `${targetOid}^{tree}`, envs),
        revParseCommitOid(opts.repoDir, `${targetOid}^1`, envs),
      ]);
      if (createdTree !== expectedTargetTree || createdParent !== opts.expectedHeadSha) {
        return {
          ok: false,
          stage: "commit_failed",
          stderr: `Created commit ${targetOid} tree/parent mismatch.`,
        };
      }
      try {
        await fsyncObjectDirs(
          opts.repoDir,
          commonDir,
          opts.expectedHeadSha,
          expectedTargetTree,
          targetOid,
          envs,
          dirFsync,
          fileFsync,
        );
      } catch (err) {
        return {
          ok: false,
          stage: "object_sync",
          stderr: err instanceof Error ? err.message : String(err),
        };
      }
    } else if (opts.createBranch) {
      try {
        const objectsDir = join(commonDir, "objects");
        const shard = opts.expectedHeadSha.slice(0, 2);
        const looseObjPath = join(objectsDir, shard, opts.expectedHeadSha.slice(2));
        if (pathEntryExistsNoFollow(looseObjPath)) {
          fileFsync(looseObjPath);
        }
        const shardDir = join(objectsDir, shard);
        if (pathEntryExistsNoFollow(shardDir)) {
          dirFsync(shardDir);
        }
        dirFsync(objectsDir);
        dirFsync(commonDir);
      } catch (err) {
        return {
          ok: false,
          stage: "object_sync",
          stderr: err instanceof Error ? err.message : String(err),
        };
      }
    }

    const txCommands = opts.createBranch
      ? `create refs/heads/${opts.targetBranch}\0${targetOid}\0` +
        `symref-update HEAD\0refs/heads/${opts.targetBranch}\0ref\0refs/heads/${opts.expectedCurrentBranch}\0`
      : opts.expectedTreeOid !== null
        ? `update refs/heads/${opts.targetBranch}\0${targetOid}\0${opts.expectedHeadSha}\0`
        : `verify refs/heads/${opts.targetBranch}\0${opts.expectedHeadSha}\0`;

    const needsRecoveryJournal = hasPreparedIndex || opts.createBranch || opts.expectedTreeOid !== null;
    let intendedCommitWithJournal = false;
    let journalSyncError: string | null = null;
    let observedHeadSha: string | null = null;
    let txRes: InteractiveTxResult;
    try {
      txRes = await runInteractiveUpdateRef({
        repoDir: opts.repoDir,
        gitDir,
        commonDir,
        refFormat,
        dirFsync,
        lockHead: opts.createBranch,
        lockBranches: [opts.targetBranch],
        durable: true,
        commands: txCommands,
        envs,
        ...(opts.checkProcessHoldsOpenInode !== undefined
          ? { checkProcessHoldsOpenInode: opts.checkProcessHoldsOpenInode }
          : {}),
        onPrepared: async ({ updateRefPid }) => {
          if (opts.createBranch && refFormat === "files") {
            const lockRes = acquireOwnedRefLocks(gitDir, commonDir, [opts.expectedCurrentBranch], dirFsync);
            acquiredRefLocks.push(...lockRes.lockPaths);
            if (!lockRes.ok) {
              return { action: "abort", abortStage: "lock", abortStderr: lockRes.stderr };
            }
          }

          const branchToCheckDirect = opts.createBranch ? opts.expectedCurrentBranch : opts.targetBranch;
          if (!opts.createBranch) {
            const directSym = await readDirectSymrefNoRecurse(opts.repoDir, "HEAD", envs);
            if (directSym !== `refs/heads/${opts.targetBranch}`) {
              return {
                action: "abort",
                abortStage: "symbolic_ref",
                abortStderr: `HEAD no longer points directly to refs/heads/${opts.targetBranch}.`,
              };
            }
          }
          if (!(await isDirectGitBranchRef(opts.repoDir, branchToCheckDirect, envs))) {
            return {
              action: "abort",
              abortStage: "symbolic_ref",
              abortStderr: `Refusing publish because refs/heads/${branchToCheckDirect} is symbolic or invalid.`,
            };
          }

          if (opts.createBranch) {
            const liveSourceSha = await revParseCommitOid(
              opts.repoDir,
              `refs/heads/${opts.expectedCurrentBranch}^{commit}`,
              envs,
            );
            if (liveSourceSha !== opts.expectedHeadSha) {
              observedHeadSha = liveSourceSha !== opts.expectedHeadSha ? liveSourceSha : null;
              return {
                action: "abort",
                abortStage: "head_mismatch",
                abortStderr: `Source branch refs/heads/${opts.expectedCurrentBranch} moved before commit.`,
              };
            }
          }

          const decision = opts.onPrepared
            ? await opts.onPrepared({
                gitDir,
                commonDir,
                refFormat,
                targetOid,
                candidateTreeOid: candTree,
                ...(updateRefPid !== undefined ? { updateRefPid } : {}),
              })
            : "commit";
          if (decision === "abort") {
            return { action: "abort" };
          }

          return {
            action: "commit",
            beforeCommit: () => {
              if (!needsRecoveryJournal) return;
              const record: PublishRecoveryRecord = {
                version: 1,
                createBranch: opts.createBranch,
                expectedCurrentBranch: opts.expectedCurrentBranch,
                targetBranch: opts.targetBranch,
                expectedHeadSha: opts.expectedHeadSha,
                targetOid,
                expectedIndexTreeOid: opts.expectedIndexTreeOid,
                expectedTargetTreeOid: expectedTargetTree,
                hasPreparedIndex,
                ...(hasPreparedIndex
                  ? {
                      preparedIndexSha256,
                      preparedIndexMtimeSec,
                    }
                  : {}),
              };
              try {
                writeFileAtomically(recoveryPath, gitDir, Buffer.from(`${JSON.stringify(record)}\n`, "utf8"), dirFsync);
              } catch (err) {
                journalSyncError = err instanceof Error ? err.message : String(err);
                try {
                  if (pathEntryExistsNoFollow(recoveryPath)) {
                    unlinkSync(recoveryPath);
                  }
                } catch {
                  // Ignore best-effort cleanup before abort.
                }
                throw err;
              }
              // Once commit\0 is dispatched with a journal, retain index.lock, owner, & journal on error.
              indexLockUnlinkArmed = false;
              ownerUnlinkArmed = false;
              intendedCommitWithJournal = true;
            },
          };
        },
      });
    } catch (err) {
      if (journalSyncError !== null) {
        return {
          ok: false,
          stage: "journal_sync",
          stderr: journalSyncError,
        };
      }
      throw err;
    }

    if (!txRes.ok) {
      if (txRes.stage === "dir_sync_failed" && !intendedCommitWithJournal) {
        return {
          ok: false,
          stage: "journal_sync",
          stderr: txRes.stderr,
        };
      }
      if (
        txRes.stage === "start" ||
        txRes.stage === "prepare" ||
        txRes.stage === "lock" ||
        txRes.stage === "symbolic_ref" ||
        txRes.stage === "head_mismatch"
      ) {
        return {
          ok: false,
          stage: txRes.stage,
          ...(observedHeadSha !== null ? { observedHeadSha } : {}),
          stderr: txRes.stderr,
        };
      }
      return {
        ok: false,
        stage: "finalize",
        ...(intendedCommitWithJournal ? { targetOid, recoveryPending: true } : {}),
        stderr: txRes.stderr,
      };
    }

    if (txRes.decision === "abort") {
      return { ok: true, decision: "abort", targetOid, stdout: txRes.stdout, stderr: txRes.stderr };
    }

    if (acquiredRefLocks.length > 0) {
      const refRelease = releaseOwnedRefLocks(gitDir, acquiredRefLocks.splice(0), dirFsync);
      if (!refRelease.ok) {
        return {
          ok: false,
          stage: "index_install",
          targetOid,
          ...(intendedCommitWithJournal ? { recoveryPending: true } : {}),
          stderr: refRelease.stderr,
        };
      }
    }

    try {
      fsyncRefBackendDirs(
        gitDir,
        commonDir,
        refFormat,
        [opts.targetBranch, opts.expectedCurrentBranch],
        dirFsync,
        fileFsync,
      );
    } catch (err) {
      return {
        ok: false,
        stage: "index_install",
        targetOid,
        ...(intendedCommitWithJournal ? { recoveryPending: true } : {}),
        stderr: err instanceof Error ? err.message : String(err),
      };
    }

    if (hasPreparedIndex) {
      try {
        opts.onBeforeIndexRename?.({
          gitDir,
          commonDir,
          targetOid,
          indexLockPath,
          liveIndexPath,
          recoveryPath,
        });
      } catch (err) {
        return {
          ok: false,
          stage: "index_install",
          targetOid,
          recoveryPending: true,
          stderr: err instanceof Error ? err.message : String(err),
        };
      }

      const installRes = await recoverPendingPublishLocked(
        opts.repoDir,
        gitDir,
        commonDir,
        refFormat,
        "finish",
        envs,
        {
          fsyncDirectory: dirFsync,
          fsyncFile: fileFsync,
          ...(opts.checkProcessHoldsOpenInode !== undefined
            ? { checkProcessHoldsOpenInode: opts.checkProcessHoldsOpenInode }
            : {}),
          onBeforeFinishRenameCommit: opts.onBeforeFinishRenameCommit,
        },
      );
      if (!installRes.ok) {
        return {
          ok: false,
          stage: "index_install",
          targetOid,
          recoveryPending: true,
          stderr: installRes.stderr,
        };
      }
    } else if (intendedCommitWithJournal) {
      try {
        if (pathEntryExistsNoFollow(indexLockPath)) {
          if (!doesIndexLockMatchOwner(indexLockPath, initialOwnerRecord)) {
            return {
              ok: false,
              stage: "index_install",
              targetOid,
              recoveryPending: true,
              stderr: "Pending sentinel index.lock did not match Ship publish owner record.",
            };
          }
          unlinkSync(indexLockPath);
          dirFsync(gitDir);
        }
        if (pathEntryExistsNoFollow(recoveryPath)) unlinkSync(recoveryPath);
        if (pathEntryExistsNoFollow(ownerPath)) unlinkSync(ownerPath);
        dirFsync(gitDir);
      } catch (err) {
        return {
          ok: false,
          stage: "index_install",
          targetOid,
          recoveryPending: true,
          stderr: err instanceof Error ? err.message : String(err),
        };
      }
    }

    return { ok: true, decision: "commit", targetOid, stdout: txRes.stdout, stderr: txRes.stderr };
  } finally {
    if (lockTmpPath !== null && pathEntryExistsNoFollow(lockTmpPath)) {
      try {
        unlinkSync(lockTmpPath);
      } catch {
        // Ignore cleanup unlink error.
      }
    }
    if (stagedTmpPath !== null && !stagedTmpMoved && pathEntryExistsNoFollow(stagedTmpPath)) {
      try {
        unlinkSync(stagedTmpPath);
      } catch {
        // Ignore cleanup unlink error.
      }
    }
    if (acquiredRefLocks.length > 0) {
      releaseOwnedRefLocks(gitDir, acquiredRefLocks.splice(0), dirFsync);
    }
    let indexLockRemovalSynced = true;
    if (indexLockUnlinkArmed && pathEntryExistsNoFollow(indexLockPath)) {
      if (currentOwnerRecord !== null && doesIndexLockMatchOwner(indexLockPath, currentOwnerRecord)) {
        try {
          unlinkSync(indexLockPath);
          dirFsync(gitDir);
        } catch {
          indexLockRemovalSynced = false;
        }
      } else {
        indexLockRemovalSynced = false;
      }
    }
    if (
      ownerUnlinkArmed &&
      indexLockRemovalSynced &&
      (!indexLockUnlinkArmed || !pathEntryExistsNoFollow(indexLockPath)) &&
      pathEntryExistsNoFollow(ownerPath)
    ) {
      try {
        unlinkSync(ownerPath);
        dirFsync(gitDir);
      } catch {
        // Retain owner record if unlink or dirFsync fails so recovery stays consistent.
      }
    }
    if (scratch) {
      await scratch.cleanup().catch(() => {});
    }
    if (tempObjDir) {
      try {
        rmSync(tempObjDir, { recursive: true, force: true });
      } catch {
        // Best-effort scratch cleanup; never override transaction outcome.
      }
    }
    if (ownedPublishLock) {
      releaseCheckoutPublishLock(ownedPublishLock);
    }
  }
}
