import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  copyFileSync,
  existsSync,
  fstatSync,
  fsyncSync,
  futimesSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import type { PluginInteractionRequest } from "@get-bb/plugin-sdk";
import type { CheckoutInspection } from "../src/contract.js";
import { MIGRATIONS, ShipStore } from "../src/db.js";
import type { PullRequestSummary, RepoMeta } from "../src/github/client.js";
import {
  decodeStrictUtf8NulPaths,
  isValidGitBranchName,
  isValidGitRemoteName,
  runPreflight,
  suggestShipBranchName,
  type PreflightInput,
} from "../src/publish/preflight.js";
import { CLOUDROOM_PR_FOOTER, synthesizeCommitMessage, synthesizePrTexts } from "../src/publish/pr-texts.js";
import {
  CONFIRM_DWELL_MS,
  PUBLISH_ERROR_CODES,
  runShipPublish,
  type InspectPublishContextOutput,
  type PublishChangesInput,
  type PublishChangesOutput,
  type ShipPublishDeps,
} from "../src/publish/publisher.js";

const openDbs: Database.Database[] = [];
const tempDirs: string[] = [];
let isolatedGitHome: string | null = null;

afterEach(() => {
  isolatedGitHome = null;
  for (const db of openDbs.splice(0)) {
    db.close();
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function getIsolatedGitHome(): string {
  if (!isolatedGitHome) {
    isolatedGitHome = mkdtempSync(join(tmpdir(), "ship-git-home-"));
    tempDirs.push(isolatedGitHome);
  }
  return isolatedGitHome;
}

const SAFE_FIXTURE_GIT_ARGS = [
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "commit.gpgsign=false",
  "-c",
  "tag.gpgsign=false",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.autocrlf=false",
] as const;

const DISPOSABLE_INDEX_GIT_ARGS = [
  "-c",
  "core.splitIndex=false",
  "-c",
  "splitIndex.sharedIndexExpire=never",
] as const;

function buildFixtureGitEnv(extraEnv: Record<string, string> = {}): NodeJS.ProcessEnv {
  const cleanEnv: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined || /^GIT_/iu.test(k)) continue;
    cleanEnv[k] = v;
  }
  const homeDir = getIsolatedGitHome();
  return {
    ...cleanEnv,
    HOME: homeDir,
    XDG_CONFIG_HOME: homeDir,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
    GIT_PAGER: "cat",
    GIT_NO_LAZY_FETCH: "1",
    GIT_AUTHOR_NAME: "Ship Test",
    GIT_AUTHOR_EMAIL: "ship-test@example.com",
    GIT_COMMITTER_NAME: "Ship Test",
    GIT_COMMITTER_EMAIL: "ship-test@example.com",
    ...extraEnv,
  };
}

function runFixtureGit(
  args: readonly string[],
  opts: { cwd?: string; extraEnv?: Record<string, string> } = {},
): Buffer {
  return execFileSync("git", [...SAFE_FIXTURE_GIT_ARGS, ...args], {
    cwd: opts.cwd,
    env: buildFixtureGitEnv(opts.extraEnv),
  });
}

function runDisposableIndexGit(
  args: readonly string[],
  disposableIndexPath: string,
  opts: { cwd?: string; extraEnv?: Record<string, string> } = {},
): Buffer {
  return runFixtureGit([...DISPOSABLE_INDEX_GIT_ARGS, ...args], {
    cwd: opts.cwd,
    extraEnv: {
      ...(opts.extraEnv ?? {}),
      GIT_INDEX_FILE: disposableIndexPath,
    },
  });
}

const PUBLISH_RECOVERY_FILENAME = "ship-publish-recovery.json";
const GIT_HEX_OID_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/u;

interface PublishRecoveryRecord {
  version: 1;
  createBranch: boolean;
  expectedCurrentBranch: string;
  targetBranch: string;
  expectedHeadSha: string;
  targetOid: string;
  expectedIndexTreeOid: string;
  expectedTargetTreeOid: string;
  preparedIndexSha256: string;
}

type AtomicLockedPublishResult =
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
        | "candidate_mismatch"
        | "journal_sync"
        | "start"
        | "prepare"
        | "symbolic_ref"
        | "finalize"
        | "index_install";
      observedIndexTree?: string;
      targetOid?: string;
      recoveryPending?: boolean;
      stderr: string;
    };

type DirFsyncFn = (dirPath: string) => void;

function defaultFsyncDirectory(dirPath: string): void {
  const fd = openSync(dirPath, fsConstants.O_RDONLY);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function writeFileAtomically(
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

function sha256FileNoFollow(filePath: string): string | null {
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
        // Ignore close error
      }
    }
  }
}

function readRegularUtf8FileNoFollow(filePath: string): string | null {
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
        // Ignore close error
      }
    }
  }
}

function copyIndexPreservingTimestamps(srcPath: string, destPath: string): void {
  if (!pathEntryExistsNoFollow(srcPath)) return;
  const st = lstatSync(srcPath);
  if (!st.isFile()) {
    throw new Error(`Refusing non-regular index path: ${srcPath}`);
  }
  copyFileSync(srcPath, destPath);
  // Floor mtime to whole seconds of the source index so same-second, same-size edits remain racy after copy.
  utimesSync(destPath, st.atimeMs / 1000, Math.floor(st.mtimeMs / 1000));
}

function readFrozenIndexFileTree(repoDir: string, sourceIndexPath: string): string {
  const tmpIdxDir = mkdtempSync(join(tmpdir(), "ship-frozen-idx-"));
  tempDirs.push(tmpIdxDir);
  const tmpIdxPath = join(tmpIdxDir, "index");
  copyIndexPreservingTimestamps(sourceIndexPath, tmpIdxPath);
  return runDisposableIndexGit(["-C", repoDir, "write-tree"], tmpIdxPath, { cwd: repoDir })
    .toString("utf8")
    .trim();
}

function readFrozenIndexTree(repoDir: string, gitDir: string): string {
  return readFrozenIndexFileTree(repoDir, join(gitDir, "index"));
}

function isDirectGitBranchRef(repoDir: string, branchName: string): boolean {
  const res = spawnSync(
    "git",
    [...SAFE_FIXTURE_GIT_ARGS, "-C", repoDir, "symbolic-ref", "-q", `refs/heads/${branchName}`],
    { env: buildFixtureGitEnv(), encoding: "utf8" },
  );
  // `git symbolic-ref -q <direct-ref>` exits 1 (`status === 1`); exit 0 means symbolic ref, >= 128 or null means error.
  return res.status === 1;
}

function readDirectSymrefNoRecurse(repoDir: string, refName: string): string | null {
  const res = spawnSync(
    "git",
    [...SAFE_FIXTURE_GIT_ARGS, "-C", repoDir, "symbolic-ref", "--no-recurse", "-q", refName],
    { env: buildFixtureGitEnv(), encoding: "utf8" },
  );
  if (res.status !== 0) return null;
  const trimmed = res.stdout.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function revParseCommitOid(repoDir: string, rev: string): string | null {
  const res = spawnSync(
    "git",
    [...SAFE_FIXTURE_GIT_ARGS, "-C", repoDir, "rev-parse", "--verify", "--quiet", rev],
    { env: buildFixtureGitEnv(), encoding: "utf8" },
  );
  if (res.status !== 0) return null;
  const trimmed = res.stdout.trim();
  return GIT_HEX_OID_RE.test(trimmed) ? trimmed : null;
}

function gitRefExists(repoDir: string, fullRef: string): boolean {
  const showRefRes = spawnSync(
    "git",
    [...SAFE_FIXTURE_GIT_ARGS, "-C", repoDir, "show-ref", "--verify", "--quiet", fullRef],
    { env: buildFixtureGitEnv(), encoding: "utf8" },
  );
  return showRefRes.status === 0 || readDirectSymrefNoRecurse(repoDir, fullRef) !== null;
}

type InteractiveTxPrepareOutcome =
  | { action: "commit"; beforeCommit?: () => void }
  | { action: "abort"; abortStage?: "lock" | "symbolic_ref" | "ref_drift" | "index_drift" | "invalid_index_lock" | "tx_failed"; abortStderr?: string };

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
        | "index_drift"
        | "invalid_index_lock"
        | "tx_failed";
      stdout: string;
      stderr: string;
    };

async function runInteractiveUpdateRef(opts: {
  repoDir: string;
  noDeref: boolean;
  commands: string;
  onPrepared: () => Promise<InteractiveTxPrepareOutcome> | InteractiveTxPrepareOutcome;
}): Promise<InteractiveTxResult> {
  const refTxArgs = opts.noDeref
    ? [...SAFE_FIXTURE_GIT_ARGS, "-C", opts.repoDir, "update-ref", "--no-deref", "--stdin", "-z"]
    : [...SAFE_FIXTURE_GIT_ARGS, "-C", opts.repoDir, "update-ref", "--stdin", "-z"];

  const child = spawn("git", refTxArgs, {
    env: buildFixtureGitEnv(),
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  let exitedCode: number | null = null;
  let closed = false;
  const listeners = new Set<() => void>();
  const notify = (): void => {
    for (const fn of [...listeners]) fn();
  };
  const waitFor = (pred: () => boolean, timeoutMs = 5000): Promise<boolean> =>
    new Promise((resolve) => {
      if (pred() || closed) {
        resolve(pred());
        return;
      }
      const timer = setTimeout(() => {
        cleanup();
        resolve(false);
      }, timeoutMs);
      const check = () => {
        if (pred() || closed) {
          cleanup();
          resolve(pred());
        }
      };
      const cleanup = () => {
        clearTimeout(timer);
        listeners.delete(check);
      };
      listeners.add(check);
    });

  const abortAndClose = async (): Promise<void> => {
    if (closed) return;
    try {
      child.stdin?.write("abort\0");
      child.stdin?.end();
      await waitFor(() => closed, 2000);
    } catch {
      // Handled by finally cleanup
    }
  };

  child.stdout!.setEncoding("utf8");
  child.stderr!.setEncoding("utf8");
  child.stdout!.on("data", (chunk: string) => {
    stdout += chunk;
    notify();
  });
  child.stderr!.on("data", (chunk: string) => {
    stderr += chunk;
    notify();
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

  try {
    child.stdin!.write("start\0");
    if (!(await waitFor(() => stdout.includes("start: ok\n")))) {
      return { ok: false, stage: "start", stdout, stderr };
    }

    child.stdin!.write(`${opts.commands}prepare\0`);
    if (!(await waitFor(() => stdout.includes("prepare: ok\n")))) {
      return { ok: false, stage: "prepare", stdout, stderr };
    }

    const prep = await opts.onPrepared();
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
      child.stdin!.write("abort\0");
      child.stdin!.end();
      const finishedAbort = await waitFor(() => closed);
      if (!finishedAbort || exitedCode !== 0 || !stdout.includes("abort: ok\n")) {
        return { ok: false, stage: "finalize", stdout, stderr };
      }
      return { ok: true, decision: "abort", stdout, stderr };
    }

    if (prep.beforeCommit) {
      try {
        prep.beforeCommit();
      } catch (err) {
        await abortAndClose();
        throw err;
      }
    }

    child.stdin!.write("commit\0");
    child.stdin!.end();
    const finished = await waitFor(() => closed);
    if (!finished || exitedCode !== 0 || !stdout.includes("commit: ok\n")) {
      return { ok: false, stage: "finalize", stdout, stderr };
    }
    return { ok: true, decision: "commit", stdout, stderr };
  } finally {
    if (!closed) {
      child.kill("SIGKILL");
      await waitFor(() => closed, 1000);
    }
  }
}

function acquireExclusiveRefLocks(
  commonDir: string,
  branches: readonly string[],
): { ok: true; lockPaths: string[] } | { ok: false; lockPaths: string[]; stderr: string } {
  const lockPaths: string[] = [];
  for (const branch of branches) {
    const lockPath = join(commonDir, "refs", "heads", `${branch}.lock`);
    try {
      mkdirSync(dirname(lockPath), { recursive: true });
      const fd = openSync(
        lockPath,
        fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | fsConstants.O_NOFOLLOW,
        0o600,
      );
      closeSync(fd);
      lockPaths.push(lockPath);
    } catch (err) {
      return {
        ok: false,
        lockPaths,
        stderr: err instanceof Error ? err.message : String(err),
      };
    }
  }
  return { ok: true, lockPaths };
}

function releaseRefLocks(lockPaths: readonly string[]): void {
  for (const lp of [...lockPaths].reverse()) {
    try {
      unlinkSync(lp);
    } catch {
      // Ignore cleanup errors for already-unlinked temp locks
    }
  }
}

async function runAtomicLockedPublishTransaction(opts: {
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
  fsyncDirectory?: DirFsyncFn;
  onBeforePopulateIndexLock?: (ctx: { disposableIdxPath: string }) => void;
  onBeforeFinishRenameCommit?: () => void;
  onPrepared?: (ctx: {
    gitDir: string;
    commonDir: string;
    refFormat: "files" | "reftable";
    targetOid: string;
    candidateTreeOid: string;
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
  const refFormat = runFixtureGit(["-C", opts.repoDir, "rev-parse", "--show-ref-format"])
    .toString("utf8")
    .trim();
  if (refFormat !== "files" && refFormat !== "reftable") {
    return {
      ok: false,
      stage: "unsupported_ref_format",
      stderr: `Unsupported ref format: ${refFormat}`,
    };
  }

  const gitDir = runFixtureGit(["-C", opts.repoDir, "rev-parse", "--path-format=absolute", "--git-dir"])
    .toString("utf8")
    .trim();
  const commonDir = runFixtureGit(["-C", opts.repoDir, "rev-parse", "--path-format=absolute", "--git-common-dir"])
    .toString("utf8")
    .trim();

  const liveIndexPath = join(gitDir, "index");
  const indexLockPath = join(gitDir, "index.lock");
  const recoveryPath = join(gitDir, PUBLISH_RECOVERY_FILENAME);
  if (pathEntryExistsNoFollow(recoveryPath)) {
    return {
      ok: false,
      stage: "pending_recovery",
      recoveryPending: true,
      stderr: `Refusing publish while pending recovery record exists: ${recoveryPath}`,
    };
  }

  let indexLockFd: number | null = null;
  let indexLockUnlinkArmed = false;
  const acquiredRefLocks: string[] = [];

  try {
    // Step 1 (F1 R12): Lock `<gitDir>/index.lock` BEFORE any staging so live `<gitDir>/index` cannot be overwritten
    try {
      indexLockFd = openSync(
        indexLockPath,
        fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | fsConstants.O_NOFOLLOW,
        0o600,
      );
      indexLockUnlinkArmed = true;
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

    // Step 2: Copy frozen live index to a disposable index and verify pre-stage live index tree OID (with splitIndex disabled)
    const workIdxDir = mkdtempSync(join(tmpdir(), "ship-locked-stage-"));
    tempDirs.push(workIdxDir);
    const disposableIdxPath = join(workIdxDir, "index");
    copyIndexPreservingTimestamps(liveIndexPath, disposableIdxPath);

    const observedIndexTree = runDisposableIndexGit(["-C", opts.repoDir, "write-tree"], disposableIdxPath, {
      cwd: opts.repoDir,
    })
      .toString("utf8")
      .trim();
    if (observedIndexTree !== opts.expectedIndexTreeOid) {
      return {
        ok: false,
        stage: "pre_stage_index_drift",
        observedIndexTree,
        stderr: `Pre-stage live index drifted: expected ${opts.expectedIndexTreeOid}, got ${observedIndexTree}`,
      };
    }

    // Step 3 (F1 R13): Stage ONLY inside disposable index with split-index writes & expiry disabled, then flatten via `--no-split-index`
    let postAddMtimeSec = Number.POSITIVE_INFINITY;
    if (opts.filesToStage.length > 0) {
      const trackedRes = decodeStrictUtf8NulPaths(
        runDisposableIndexGit(["-C", opts.repoDir, "ls-files", "-z"], disposableIdxPath, { cwd: opts.repoDir }),
      );
      const trackedSet = new Set(trackedRes.paths);
      const pathsToAdd = opts.filesToStage.filter(
        (p) => pathEntryExistsNoFollow(join(opts.repoDir, p)) || trackedSet.has(p),
      );
      if (pathsToAdd.length > 0) {
        runDisposableIndexGit(["--literal-pathspecs", "-C", opts.repoDir, "add", "--", ...pathsToAdd], disposableIdxPath, {
          cwd: opts.repoDir,
        });
      }
      if (existsSync(disposableIdxPath)) {
        postAddMtimeSec = Math.floor(lstatSync(disposableIdxPath).mtimeMs / 1000);
        runDisposableIndexGit(["-C", opts.repoDir, "update-index", "--no-split-index"], disposableIdxPath, {
          cwd: opts.repoDir,
        });
      }
    }

    const expectedTargetTree =
      opts.expectedTreeOid ??
      runFixtureGit(["-C", opts.repoDir, "rev-parse", `${opts.expectedHeadSha}^{tree}`])
        .toString("utf8")
        .trim();
    const candDelta = decodeStrictUtf8NulPaths(
      runDisposableIndexGit(
        [
          "-C",
          opts.repoDir,
          "diff",
          "--cached",
          "--no-renames",
          "--ignore-submodules=none",
          "--name-only",
          "-z",
          opts.expectedHeadSha,
        ],
        disposableIdxPath,
        { cwd: opts.repoDir },
      ),
    );
    const candTree = runDisposableIndexGit(["-C", opts.repoDir, "write-tree"], disposableIdxPath, {
      cwd: opts.repoDir,
    })
      .toString("utf8")
      .trim();
    const expectedPathsSorted = [...opts.expectedCommitPaths].sort();
    const actualPathsSorted = [...candDelta.paths].sort();
    if (
      !candDelta.ok ||
      actualPathsSorted.length !== expectedPathsSorted.length ||
      actualPathsSorted.some((p, i) => p !== expectedPathsSorted[i]) ||
      candTree !== expectedTargetTree
    ) {
      return {
        ok: false,
        stage: "candidate_mismatch",
        stderr: `Candidate index mismatch: got tree ${candTree}, expected ${expectedTargetTree}`,
      };
    }

    // F4 (R14): Populate held `index.lock` with flattened staged bytes and preserve floored prepared index timestamp
    let hasPreparedIndex = false;
    let preparedIndexSha256 = "";
    if (opts.filesToStage.length > 0 && existsSync(disposableIdxPath)) {
      opts.onBeforePopulateIndexLock?.({ disposableIdxPath });
      const dispStat = lstatSync(disposableIdxPath);
      const preparedMtimeSec = Math.min(postAddMtimeSec, Math.floor(dispStat.mtimeMs / 1000));
      const preparedAtimeSec = dispStat.atimeMs / 1000;
      const stagedBytes = readFileSync(disposableIdxPath);
      let written = 0;
      while (written < stagedBytes.length) {
        written += writeSync(indexLockFd, stagedBytes, written, stagedBytes.length - written);
      }
      futimesSync(indexLockFd, preparedAtimeSec, preparedMtimeSec);
      fsyncSync(indexLockFd);
      preparedIndexSha256 = createHash("sha256").update(stagedBytes).digest("hex");
      hasPreparedIndex = true;
    }
    closeSync(indexLockFd);
    indexLockFd = null;

    // Step 4: Create commit from verified candidate tree (or keep expectedHeadSha when empty delta)
    const targetOid =
      opts.expectedTreeOid !== null
        ? runFixtureGit([
            "-C",
            opts.repoDir,
            "commit-tree",
            opts.expectedTreeOid,
            "-p",
            opts.expectedHeadSha,
            "-m",
            opts.commitMessage ?? "verified commit",
          ])
            .toString("utf8")
            .trim()
        : opts.expectedHeadSha;
    if (revParseCommitOid(opts.repoDir, `${targetOid}^{tree}`) !== expectedTargetTree) {
      return {
        ok: false,
        stage: "candidate_mismatch",
        stderr: `Created commit tree mismatch for ${targetOid}`,
      };
    }

    // Step 5: Execute atomic `git update-ref` transaction while `index.lock` stays held
    const txCommands = opts.createBranch
      ? `create refs/heads/${opts.targetBranch}\0${targetOid}\0` +
        `symref-update HEAD\0refs/heads/${opts.targetBranch}\0ref\0refs/heads/${opts.expectedCurrentBranch}\0`
      : opts.expectedTreeOid !== null
        ? `update HEAD\0${targetOid}\0${opts.expectedHeadSha}\0`
        : `verify HEAD\0${opts.expectedHeadSha}\0`;

    let intendedCommitWithPreparedIndex = false;
    let journalSyncError: string | null = null;
    let txRes: InteractiveTxResult;
    try {
      txRes = await runInteractiveUpdateRef({
        repoDir: opts.repoDir,
        noDeref: opts.createBranch,
        commands: txCommands,
        onPrepared: async () => {
          if (opts.createBranch && refFormat === "files") {
            const lockRes = acquireExclusiveRefLocks(commonDir, [opts.expectedCurrentBranch]);
            acquiredRefLocks.push(...lockRes.lockPaths);
            if (!lockRes.ok) {
              return { action: "abort", abortStage: "lock", abortStderr: lockRes.stderr };
            }
          }

          // F2 (R12): Reject symbolic source/target branch under locks before checking OID or committing
          const branchToCheckDirect = opts.createBranch ? opts.expectedCurrentBranch : opts.targetBranch;
          if (!isDirectGitBranchRef(opts.repoDir, branchToCheckDirect)) {
            return {
              action: "abort",
              abortStage: "symbolic_ref",
              abortStderr: `Refusing publish because refs/heads/${branchToCheckDirect} is symbolic or invalid.`,
            };
          }

          const decision = opts.onPrepared
            ? await opts.onPrepared({
                gitDir,
                commonDir,
                refFormat,
                targetOid,
                candidateTreeOid: candTree,
              })
            : "commit";
          if (decision === "abort") {
            return { action: "abort" };
          }

          return {
            action: "commit",
            beforeCommit: () => {
              if (!hasPreparedIndex) return;
              const record: PublishRecoveryRecord = {
                version: 1,
                createBranch: opts.createBranch,
                expectedCurrentBranch: opts.expectedCurrentBranch,
                targetBranch: opts.targetBranch,
                expectedHeadSha: opts.expectedHeadSha,
                targetOid,
                expectedIndexTreeOid: opts.expectedIndexTreeOid,
                expectedTargetTreeOid: expectedTargetTree,
                preparedIndexSha256,
              };
              // F3 (R14): Strictly persist and dir-fsync recovery journal BEFORE commit\0; abort ref tx on sync failure
              try {
                writeFileAtomically(recoveryPath, gitDir, Buffer.from(`${JSON.stringify(record)}\n`, "utf8"), dirFsync);
              } catch (err) {
                journalSyncError = err instanceof Error ? err.message : String(err);
                try {
                  if (pathEntryExistsNoFollow(recoveryPath)) {
                    unlinkSync(recoveryPath);
                  }
                } catch {
                  // Ignore best-effort cleanup before abort
                }
                throw err;
              }
              // F2 (R13): Once commit\0 is dispatched with a prepared index, never unlink index.lock or recovery journal on error
              indexLockUnlinkArmed = false;
              intendedCommitWithPreparedIndex = true;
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
      if (txRes.stage === "start" || txRes.stage === "prepare" || txRes.stage === "lock" || txRes.stage === "symbolic_ref") {
        return { ok: false, stage: txRes.stage, stderr: txRes.stderr };
      }
      return {
        ok: false,
        stage: "finalize",
        ...(intendedCommitWithPreparedIndex ? { targetOid, recoveryPending: true } : {}),
        stderr: txRes.stderr,
      };
    }

    if (txRes.decision === "abort") {
      return { ok: true, decision: "abort", targetOid, stdout: txRes.stdout, stderr: txRes.stderr };
    }

    // Release manual source-ref lock held across commit so locked index installation can acquire its verification locks cleanly
    releaseRefLocks(acquiredRefLocks.splice(0));

    // F1/F3 (R14): Install prepared index only under a re-acquired `verify HEAD` ref lock with strict dir fsync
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

      const installRes = await recoverPendingPublishTransaction(opts.repoDir, "finish", {
        fsyncDirectory: dirFsync,
        onBeforeFinishRenameCommit: opts.onBeforeFinishRenameCommit,
      });
      if (!installRes.ok) {
        return {
          ok: false,
          stage: "index_install",
          targetOid,
          recoveryPending: true,
          stderr: installRes.stderr,
        };
      }
    }

    return { ok: true, decision: "commit", targetOid, stdout: txRes.stdout, stderr: txRes.stderr };
  } finally {
    if (indexLockFd !== null) {
      try {
        closeSync(indexLockFd);
      } catch {
        // Ignore cleanup close error
      }
    }
    releaseRefLocks(acquiredRefLocks);
    if (indexLockUnlinkArmed) {
      try {
        unlinkSync(indexLockPath);
      } catch {
        // Ignore cleanup errors for already-unlinked index.lock
      }
    }
  }
}

type PublishRecoveryResult =
  | {
      ok: true;
      action: "installed_prepared_index" | "already_installed" | "rolled_back" | "cleaned_uncommitted";
      headSha: string;
      retainedTargetBranch?: string;
    }
  | {
      ok: false;
      reason:
        | "missing_record"
        | "invalid_record"
        | "unsupported_ref_format"
        | "invalid_index_lock"
        | "index_drift"
        | "ref_drift"
        | "ref_not_committed"
        | "lock_failed"
        | "dir_sync_failed"
        | "tx_failed";
      stderr: string;
    };

function parseAndValidateRecoveryRecord(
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
  if (
    obj.version !== 1 ||
    typeof obj.createBranch !== "boolean" ||
    typeof obj.expectedCurrentBranch !== "string" ||
    !isValidGitBranchName(obj.expectedCurrentBranch) ||
    typeof obj.targetBranch !== "string" ||
    !isValidGitBranchName(obj.targetBranch) ||
    typeof obj.expectedHeadSha !== "string" ||
    !GIT_HEX_OID_RE.test(obj.expectedHeadSha) ||
    typeof obj.targetOid !== "string" ||
    !GIT_HEX_OID_RE.test(obj.targetOid) ||
    typeof obj.expectedIndexTreeOid !== "string" ||
    !GIT_HEX_OID_RE.test(obj.expectedIndexTreeOid) ||
    typeof obj.expectedTargetTreeOid !== "string" ||
    !GIT_HEX_OID_RE.test(obj.expectedTargetTreeOid) ||
    typeof obj.preparedIndexSha256 !== "string" ||
    !SHA256_HEX_RE.test(obj.preparedIndexSha256)
  ) {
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
      preparedIndexSha256: obj.preparedIndexSha256,
    },
  };
}

async function recoverPendingPublishTransaction(
  repoDir: string,
  mode: "finish" | "rollback",
  opts: {
    fsyncDirectory?: DirFsyncFn;
    onAfterRollbackHeadRestore?: () => void;
    onBeforeFinishRenameCommit?: () => void;
  } = {},
): Promise<PublishRecoveryResult> {
  const dirFsync = opts.fsyncDirectory ?? defaultFsyncDirectory;
  const refFormat = runFixtureGit(["-C", repoDir, "rev-parse", "--show-ref-format"])
    .toString("utf8")
    .trim();
  if (refFormat !== "files" && refFormat !== "reftable") {
    return { ok: false, reason: "unsupported_ref_format", stderr: `Unsupported ref format: ${refFormat}` };
  }

  const gitDir = runFixtureGit(["-C", repoDir, "rev-parse", "--path-format=absolute", "--git-dir"])
    .toString("utf8")
    .trim();
  const commonDir = runFixtureGit(["-C", repoDir, "rev-parse", "--path-format=absolute", "--git-common-dir"])
    .toString("utf8")
    .trim();

  const recoveryPath = join(gitDir, PUBLISH_RECOVERY_FILENAME);
  const parsed = parseAndValidateRecoveryRecord(recoveryPath);
  if (!parsed.ok) return parsed;
  const record = parsed.record;

  const liveIndexPath = join(gitDir, "index");
  const indexLockPath = join(gitDir, "index.lock");
  const indexLockPresent = pathEntryExistsNoFollow(indexLockPath);
  if (indexLockPresent) {
    const lockSha256 = sha256FileNoFollow(indexLockPath);
    if (lockSha256 !== record.preparedIndexSha256) {
      return {
        ok: false,
        reason: "invalid_index_lock",
        stderr: "Pending index.lock SHA-256 did not match recovery record (or is not a regular file).",
      };
    }
    const lockTreeOid = readFrozenIndexFileTree(repoDir, indexLockPath);
    if (lockTreeOid !== record.expectedTargetTreeOid) {
      return {
        ok: false,
        reason: "invalid_index_lock",
        stderr: `Pending index.lock tree ${lockTreeOid} did not match expected ${record.expectedTargetTreeOid}.`,
      };
    }
  }

  const checkCommittedState = (): boolean => {
    const headSym = readDirectSymrefNoRecurse(repoDir, "HEAD");
    if (headSym !== `refs/heads/${record.targetBranch}`) return false;
    if (!isDirectGitBranchRef(repoDir, record.targetBranch)) return false;
    if (revParseCommitOid(repoDir, `refs/heads/${record.targetBranch}^{commit}`) !== record.targetOid) return false;
    if (revParseCommitOid(repoDir, `${record.targetOid}^{tree}`) !== record.expectedTargetTreeOid) return false;
    if (record.targetOid !== record.expectedHeadSha) {
      if (revParseCommitOid(repoDir, `${record.targetOid}^1`) !== record.expectedHeadSha) return false;
    }
    if (record.createBranch) {
      if (!isDirectGitBranchRef(repoDir, record.expectedCurrentBranch)) return false;
      if (revParseCommitOid(repoDir, `refs/heads/${record.expectedCurrentBranch}^{commit}`) !== record.expectedHeadSha) {
        return false;
      }
    }
    return true;
  };

  // After createBranch rollback restores HEAD to expectedCurrentBranch, retain targetBranch safely (another worktree may check it out).
  const checkRollbackHeadRestored = (): boolean => {
    if (!record.createBranch) return false;
    const headSym = readDirectSymrefNoRecurse(repoDir, "HEAD");
    if (headSym !== `refs/heads/${record.expectedCurrentBranch}`) return false;
    if (!isDirectGitBranchRef(repoDir, record.expectedCurrentBranch)) return false;
    if (revParseCommitOid(repoDir, `refs/heads/${record.expectedCurrentBranch}^{commit}`) !== record.expectedHeadSha) {
      return false;
    }
    return gitRefExists(repoDir, `refs/heads/${record.targetBranch}`);
  };

  const checkUncommittedState = (): boolean => {
    const headSym = readDirectSymrefNoRecurse(repoDir, "HEAD");
    if (headSym !== `refs/heads/${record.expectedCurrentBranch}`) return false;
    if (!isDirectGitBranchRef(repoDir, record.expectedCurrentBranch)) return false;
    if (revParseCommitOid(repoDir, `refs/heads/${record.expectedCurrentBranch}^{commit}`) !== record.expectedHeadSha) {
      return false;
    }
    if (record.createBranch) {
      return !gitRefExists(repoDir, `refs/heads/${record.targetBranch}`);
    }
    return record.targetOid !== record.expectedHeadSha;
  };

  const liveIndexTree = readFrozenIndexTree(repoDir, gitDir);

  if (mode === "finish") {
    if (checkUncommittedState()) {
      return {
        ok: false,
        reason: "ref_not_committed",
        stderr: "Cannot finish index install because ref transaction did not commit.",
      };
    }
    if (!checkCommittedState()) {
      return { ok: false, reason: "ref_drift", stderr: "Repository refs drifted from committed recovery state." };
    }

    if (!indexLockPresent) {
      if (liveIndexTree !== record.expectedTargetTreeOid) {
        return {
          ok: false,
          reason: "invalid_index_lock",
          stderr: "Pending index.lock is missing and live index does not match target tree.",
        };
      }
      const verifyInstalled = await runInteractiveUpdateRef({
        repoDir,
        noDeref: false,
        commands: `verify HEAD\0${record.targetOid}\0`,
        onPrepared: () => {
          if (!checkCommittedState()) {
            return { action: "abort", abortStage: "ref_drift", abortStderr: "Refs drifted before stale journal cleanup." };
          }
          if (readFrozenIndexTree(repoDir, gitDir) !== record.expectedTargetTreeOid) {
            return { action: "abort", abortStage: "index_drift", abortStderr: "Live index drifted before stale journal cleanup." };
          }
          return { action: "commit" };
        },
      });
      if (!verifyInstalled.ok) {
        const reason =
          verifyInstalled.stage === "ref_drift"
            ? "ref_drift"
            : verifyInstalled.stage === "index_drift"
              ? "index_drift"
              : "tx_failed";
        return { ok: false, reason, stderr: verifyInstalled.stderr };
      }
      // F3 (R14): Complete directory durability sync BEFORE removing recovery journal, and sync again after unlink
      try {
        dirFsync(gitDir);
        unlinkSync(recoveryPath);
        dirFsync(gitDir);
      } catch (err) {
        return {
          ok: false,
          reason: "dir_sync_failed",
          stderr: err instanceof Error ? err.message : String(err),
        };
      }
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
    let renameErrorMsg: string | null = null;
    try {
      let tx: InteractiveTxResult;
      try {
        tx = await runInteractiveUpdateRef({
          repoDir,
          noDeref: false,
          commands: `verify HEAD\0${record.targetOid}\0`,
          onPrepared: () => {
            if (record.createBranch && refFormat === "files") {
              const lockRes = acquireExclusiveRefLocks(commonDir, [record.expectedCurrentBranch]);
              acquiredLocks.push(...lockRes.lockPaths);
              if (!lockRes.ok) {
                return { action: "abort", abortStage: "lock", abortStderr: lockRes.stderr };
              }
            }
            if (!checkCommittedState()) {
              return { action: "abort", abortStage: "ref_drift", abortStderr: "Refs drifted under recovery lock." };
            }
            if (readFrozenIndexTree(repoDir, gitDir) !== record.expectedIndexTreeOid) {
              return { action: "abort", abortStage: "index_drift", abortStderr: "Live index drifted under recovery lock." };
            }
            if (
              sha256FileNoFollow(indexLockPath) !== record.preparedIndexSha256 ||
              readFrozenIndexFileTree(repoDir, indexLockPath) !== record.expectedTargetTreeOid
            ) {
              return { action: "abort", abortStage: "invalid_index_lock", abortStderr: "index.lock failed verification under lock." };
            }
            return {
              action: "commit",
              beforeCommit: () => {
                try {
                  opts.onBeforeFinishRenameCommit?.();
                  renameSync(indexLockPath, liveIndexPath);
                  renameSucceeded = true;
                  dirFsync(gitDir);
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
          reason: renameSucceeded && !postRenameDirSyncSucceeded ? "dir_sync_failed" : "tx_failed",
          stderr: renameErrorMsg ?? (err instanceof Error ? err.message : String(err)),
        };
      }
      if (!tx.ok) {
        const reason =
          tx.stage === "lock"
            ? "lock_failed"
            : tx.stage === "ref_drift"
              ? "ref_drift"
              : tx.stage === "index_drift"
                ? "index_drift"
                : tx.stage === "invalid_index_lock"
                  ? "invalid_index_lock"
                  : "tx_failed";
        return { ok: false, reason, stderr: tx.stderr };
      }
      if (!postRenameDirSyncSucceeded) {
        return {
          ok: false,
          reason: "tx_failed",
          stderr: "Index installation did not complete.",
        };
      }
      try {
        unlinkSync(recoveryPath);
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
      releaseRefLocks(acquiredLocks);
    }
  }

  // mode === "rollback": clean stale post-unlink journal safely, otherwise require intact index.lock + live pre-stage index
  if (!indexLockPresent) {
    const isUncommitted = checkUncommittedState();
    const isHeadRestored = !isUncommitted && checkRollbackHeadRestored();
    const isNoCommitAtHead =
      !isUncommitted &&
      !isHeadRestored &&
      !record.createBranch &&
      record.targetOid === record.expectedHeadSha &&
      checkCommittedState();

    if ((isUncommitted || isHeadRestored || isNoCommitAtHead) && liveIndexTree === record.expectedIndexTreeOid) {
      const cleanStaleTx = await runInteractiveUpdateRef({
        repoDir,
        noDeref: false,
        commands: `verify HEAD\0${record.expectedHeadSha}\0`,
        onPrepared: () => {
          const stillValid = isUncommitted
            ? checkUncommittedState()
            : isHeadRestored
              ? checkRollbackHeadRestored()
              : checkCommittedState();
          if (!stillValid) {
            return { action: "abort", abortStage: "ref_drift", abortStderr: "Ref state drifted before stale rollback cleanup." };
          }
          if (readFrozenIndexTree(repoDir, gitDir) !== record.expectedIndexTreeOid) {
            return { action: "abort", abortStage: "index_drift", abortStderr: "Live index drifted before stale rollback cleanup." };
          }
          return { action: "commit" };
        },
      });
      if (!cleanStaleTx.ok) {
        const reason =
          cleanStaleTx.stage === "ref_drift"
            ? "ref_drift"
            : cleanStaleTx.stage === "index_drift"
              ? "index_drift"
              : "tx_failed";
        return { ok: false, reason, stderr: cleanStaleTx.stderr };
      }
      try {
        dirFsync(gitDir);
        unlinkSync(recoveryPath);
        dirFsync(gitDir);
      } catch (err) {
        return {
          ok: false,
          reason: "dir_sync_failed",
          stderr: err instanceof Error ? err.message : String(err),
        };
      }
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

  const verifyIndexPreconditionsLocked = (): InteractiveTxPrepareOutcome | null => {
    if (readFrozenIndexTree(repoDir, gitDir) !== record.expectedIndexTreeOid) {
      return { action: "abort", abortStage: "index_drift", abortStderr: "Live index drifted under rollback lock." };
    }
    if (
      sha256FileNoFollow(indexLockPath) !== record.preparedIndexSha256 ||
      readFrozenIndexFileTree(repoDir, indexLockPath) !== record.expectedTargetTreeOid
    ) {
      return { action: "abort", abortStage: "invalid_index_lock", abortStderr: "Pending index.lock drifted under lock." };
    }
    return null;
  };

  const cleanupLockAndJournalAfterRollback = (): { ok: true } | { ok: false; reason: "dir_sync_failed"; stderr: string } => {
    try {
      unlinkSync(indexLockPath);
      dirFsync(gitDir);
      unlinkSync(recoveryPath);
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

  if (checkUncommittedState()) {
    const cleanTx = await runInteractiveUpdateRef({
      repoDir,
      noDeref: false,
      commands: `verify HEAD\0${record.expectedHeadSha}\0`,
      onPrepared: () => {
        if (!checkUncommittedState()) {
          return { action: "abort", abortStage: "ref_drift", abortStderr: "Ref state drifted from uncommitted recovery state." };
        }
        const idxErr = verifyIndexPreconditionsLocked();
        if (idxErr) return idxErr;
        return { action: "commit" };
      },
    });
    if (!cleanTx.ok) {
      const reason =
        cleanTx.stage === "ref_drift"
          ? "ref_drift"
          : cleanTx.stage === "index_drift"
            ? "index_drift"
            : cleanTx.stage === "invalid_index_lock"
              ? "invalid_index_lock"
              : "tx_failed";
      return { ok: false, reason, stderr: cleanTx.stderr };
    }
    const cleanFiles = cleanupLockAndJournalAfterRollback();
    if (!cleanFiles.ok) return cleanFiles;
    return { ok: true, action: "cleaned_uncommitted", headSha: record.expectedHeadSha };
  }

  if (!record.createBranch) {
    if (!checkCommittedState()) {
      return { ok: false, reason: "ref_drift", stderr: "Committed branch state drifted before rollback." };
    }
    const rbCmds =
      record.targetOid !== record.expectedHeadSha
        ? `update HEAD\0${record.expectedHeadSha}\0${record.targetOid}\0`
        : `verify HEAD\0${record.expectedHeadSha}\0`;
    const rbTx = await runInteractiveUpdateRef({
      repoDir,
      noDeref: false,
      commands: rbCmds,
      onPrepared: () => {
        if (!checkCommittedState()) {
          return { action: "abort", abortStage: "ref_drift", abortStderr: "Committed branch state drifted under rollback lock." };
        }
        const idxErr = verifyIndexPreconditionsLocked();
        if (idxErr) return idxErr;
        return { action: "commit" };
      },
    });
    if (!rbTx.ok) {
      const reason =
        rbTx.stage === "ref_drift" || rbTx.stage === "prepare"
          ? "ref_drift"
          : rbTx.stage === "index_drift"
            ? "index_drift"
            : rbTx.stage === "invalid_index_lock"
              ? "invalid_index_lock"
              : "tx_failed";
      return { ok: false, reason, stderr: rbTx.stderr };
    }
    const cleanFiles = cleanupLockAndJournalAfterRollback();
    if (!cleanFiles.ok) return cleanFiles;
    return { ok: true, action: "rolled_back", headSha: record.expectedHeadSha };
  }

  // F2 (R14): On createBranch rollback, restore HEAD to expectedCurrentBranch and safely retain unpushed targetBranch
  const committed = checkCommittedState();
  const headRestored = !committed && checkRollbackHeadRestored();
  if (!committed && !headRestored) {
    return { ok: false, reason: "ref_drift", stderr: "Created branch state drifted before rollback." };
  }

  if (committed) {
    const acquiredLocks: string[] = [];
    try {
      const restoreHeadTx = await runInteractiveUpdateRef({
        repoDir,
        noDeref: true,
        commands: `symref-update HEAD\0refs/heads/${record.expectedCurrentBranch}\0ref\0refs/heads/${record.targetBranch}\0`,
        onPrepared: () => {
          if (refFormat === "files") {
            const lockRes = acquireExclusiveRefLocks(commonDir, [record.expectedCurrentBranch, record.targetBranch]);
            acquiredLocks.push(...lockRes.lockPaths);
            if (!lockRes.ok) {
              return { action: "abort", abortStage: "lock", abortStderr: lockRes.stderr };
            }
          }
          if (!checkCommittedState()) {
            return { action: "abort", abortStage: "ref_drift", abortStderr: "Refs drifted under createBranch rollback HEAD-restore lock." };
          }
          const idxErr = verifyIndexPreconditionsLocked();
          if (idxErr) return idxErr;
          return { action: "commit" };
        },
      });
      if (!restoreHeadTx.ok) {
        const reason =
          restoreHeadTx.stage === "lock"
            ? "lock_failed"
            : restoreHeadTx.stage === "ref_drift" || restoreHeadTx.stage === "prepare"
              ? "ref_drift"
              : restoreHeadTx.stage === "index_drift"
                ? "index_drift"
                : restoreHeadTx.stage === "invalid_index_lock"
                  ? "invalid_index_lock"
                  : "tx_failed";
        return { ok: false, reason, stderr: restoreHeadTx.stderr };
      }
    } finally {
      releaseRefLocks(acquiredLocks);
    }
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
    // Resumed after HEAD was restored: verify expectedCurrentBranch HEAD + index preconditions without modifying targetBranch
    const resumeVerifyTx = await runInteractiveUpdateRef({
      repoDir,
      noDeref: false,
      commands: `verify HEAD\0${record.expectedHeadSha}\0`,
      onPrepared: () => {
        if (!checkRollbackHeadRestored()) {
          return { action: "abort", abortStage: "ref_drift", abortStderr: "Restored HEAD drifted before rollback cleanup." };
        }
        const idxErr = verifyIndexPreconditionsLocked();
        if (idxErr) return idxErr;
        return { action: "commit" };
      },
    });
    if (!resumeVerifyTx.ok) {
      const reason =
        resumeVerifyTx.stage === "ref_drift" || resumeVerifyTx.stage === "prepare"
          ? "ref_drift"
          : resumeVerifyTx.stage === "index_drift"
            ? "index_drift"
            : resumeVerifyTx.stage === "invalid_index_lock"
              ? "invalid_index_lock"
              : "tx_failed";
      return { ok: false, reason, stderr: resumeVerifyTx.stderr };
    }
  }

  const cleanFiles = cleanupLockAndJournalAfterRollback();
  if (!cleanFiles.ok) return cleanFiles;
  return {
    ok: true,
    action: "rolled_back",
    headSha: record.expectedHeadSha,
    retainedTargetBranch: record.targetBranch,
  };
}

function createTempGitRepo(opts: { refFormat?: "files" | "reftable" } = {}): string {
  const dir = mkdtempSync(join(tmpdir(), "ship-pub-test-"));
  tempDirs.push(dir);
  const initArgs = ["init", "--initial-branch=main"];
  if (opts.refFormat) {
    initArgs.push(`--ref-format=${opts.refFormat}`);
  }
  initArgs.push(dir);
  runFixtureGit(initArgs);
  runFixtureGit(["-C", dir, "config", "user.name", "Ship Test"]);
  runFixtureGit(["-C", dir, "config", "user.email", "ship-test@example.com"]);
  runFixtureGit(["-C", dir, "commit", "--allow-empty", "-m", "init"]);
  return dir;
}

function writeRepoFile(repoDir: string, relPath: string, content: string): void {
  const full = join(repoDir, relPath);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content, "utf8");
}

function splitBufferOnNul(buf: Uint8Array): Buffer[] {
  const chunks: Buffer[] = [];
  let start = 0;
  for (let i = 0; i <= buf.length; i++) {
    if (i !== buf.length && buf[i] !== 0) continue;
    if (i > start) {
      chunks.push(Buffer.from(buf.subarray(start, i)));
    }
    start = i + 1;
  }
  return chunks;
}

function sliceAfterSpaces(buf: Buffer, spaceCount: number): Buffer {
  let seen = 0;
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] === 0x20) {
      seen += 1;
      if (seen === spaceCount) {
        return buf.subarray(i + 1);
      }
    }
  }
  return Buffer.alloc(0);
}

function pathEntryExistsNoFollow(fullPath: string): boolean {
  try {
    lstatSync(fullPath);
    return true;
  } catch {
    return false;
  }
}

function inspectRealGitIndexAndStatus(
  dir: string,
  includeFiles?: readonly string[],
): {
  changedFiles: string[];
  trackedIndexPaths: string[];
  stagedFiles: string[];
  candidateCommitPaths: string[];
  candidateTreeOid: string | null;
  indexTreeOid: string;
  directoryPaths: string[];
  fileFingerprints: Record<string, string>;
  hasInvalidUtf8Paths: boolean;
} {
  let invalidUtf8Count = 0;
  const decodeOne = (pathBuf: Uint8Array): string | null => {
    const res = decodeStrictUtf8NulPaths(pathBuf);
    invalidUtf8Count += res.invalidCount;
    return res.paths[0] ?? null;
  };

  const gitDir = runFixtureGit(["-C", dir, "rev-parse", "--path-format=absolute", "--git-dir"])
    .toString("utf8")
    .trim();
  const commonDir = runFixtureGit(["-C", dir, "rev-parse", "--path-format=absolute", "--git-common-dir"])
    .toString("utf8")
    .trim();

  const statusBuf = runFixtureGit([
    "--no-optional-locks",
    "-C",
    dir,
    "status",
    "--porcelain=v2",
    "-z",
    "-uall",
    "--no-renames",
  ]);
  const statusChunks = splitBufferOnNul(statusBuf);
  const changed = new Set<string>();
  for (let i = 0; i < statusChunks.length; i++) {
    const tok = statusChunks[i]!;
    if (tok.length === 0) continue;
    if (tok[0] === 0x23 && tok[1] === 0x20) continue; // "# " header
    if (tok[0] === 0x3f && tok[1] === 0x20) {
      const p = decodeOne(tok.subarray(2));
      if (p) changed.add(p);
    } else if (tok[0] === 0x31 && tok[1] === 0x20) {
      const p = decodeOne(sliceAfterSpaces(tok, 8));
      if (p) changed.add(p);
    } else if (tok[0] === 0x32 && tok[1] === 0x20) {
      const p = decodeOne(sliceAfterSpaces(tok, 9));
      if (p) changed.add(p);
      i += 1; // origPath token
      if (i < statusChunks.length) decodeOne(statusChunks[i]!);
    } else if (tok[0] === 0x75 && tok[1] === 0x20) {
      const p = decodeOne(sliceAfterSpaces(tok, 10));
      if (p) changed.add(p);
    }
  }

  // F1 (R13): Read frozen disposable copy of `<gitDir>/index` with split-index writes & expiry disabled
  const candDir = mkdtempSync(join(tmpdir(), "ship-cand-idx-"));
  tempDirs.push(candDir);
  const candIndex = join(candDir, "index");
  const repoIndex = join(gitDir, "index");
  copyIndexPreservingTimestamps(repoIndex, candIndex);

  const lsDecoded = decodeStrictUtf8NulPaths(
    runDisposableIndexGit(["-C", dir, "ls-files", "-z"], candIndex, { cwd: dir }),
  );
  invalidUtf8Count += lsDecoded.invalidCount;
  const trackedIndexPaths = lsDecoded.paths;

  const stagedDecoded = decodeStrictUtf8NulPaths(
    runDisposableIndexGit(
      ["-C", dir, "diff", "--cached", "--no-renames", "--ignore-submodules=none", "--name-only", "-z"],
      candIndex,
      { cwd: dir },
    ),
  );
  invalidUtf8Count += stagedDecoded.invalidCount;
  const stagedFiles = stagedDecoded.paths;

  const changedFiles = [...changed];
  const directoryPaths: string[] = [];
  const fileFingerprints: Record<string, string> = {};
  for (const p of changedFiles) {
    let fp = "deleted";
    try {
      const st = lstatSync(join(dir, p));
      if (st.isDirectory()) {
        directoryPaths.push(p);
        fp = `dir:${st.ino}`;
      } else {
        fp = `sha256:file:${p}`;
      }
    } catch {
      fp = "deleted";
    }
    Object.defineProperty(fileFingerprints, p, {
      value: fp,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }

  const changedSet = new Set(changedFiles);
  const dirSet = new Set(directoryPaths);
  const trackedSet = new Set(trackedIndexPaths);
  const toStageInCandidate =
    includeFiles !== undefined
      ? [...new Set(includeFiles.filter((p) => changedSet.has(p) && !dirSet.has(p)))]
      : changedFiles.filter((p) => !dirSet.has(p));

  const indexTreeOid = runDisposableIndexGit(["-C", dir, "write-tree"], candIndex, { cwd: dir })
    .toString("utf8")
    .trim();

  const pathsToAdd = toStageInCandidate.filter((p) => pathEntryExistsNoFollow(join(dir, p)) || trackedSet.has(p));
  if (pathsToAdd.length > 0 && invalidUtf8Count === 0) {
    runDisposableIndexGit(["--literal-pathspecs", "-C", dir, "add", "--", ...pathsToAdd], candIndex, { cwd: dir });
  }
  const candDiffDecoded = decodeStrictUtf8NulPaths(
    runDisposableIndexGit(
      ["-C", dir, "diff", "--cached", "--no-renames", "--ignore-submodules=none", "--name-only", "-z"],
      candIndex,
      { cwd: dir },
    ),
  );
  invalidUtf8Count += candDiffDecoded.invalidCount;

  const objDir = mkdtempSync(join(tmpdir(), "ship-cand-obj-"));
  tempDirs.push(objDir);
  const candidateTreeOid =
    candDiffDecoded.paths.length > 0 && invalidUtf8Count === 0
      ? runDisposableIndexGit(["-C", dir, "write-tree"], candIndex, {
          cwd: dir,
          extraEnv: {
            GIT_OBJECT_DIRECTORY: objDir,
            GIT_ALTERNATE_OBJECT_DIRECTORIES: join(commonDir, "objects"),
          },
        })
          .toString("utf8")
          .trim()
      : null;

  return {
    changedFiles,
    trackedIndexPaths,
    stagedFiles,
    candidateCommitPaths: candDiffDecoded.paths,
    candidateTreeOid,
    indexTreeOid,
    directoryPaths,
    fileFingerprints,
    hasInvalidUtf8Paths: invalidUtf8Count > 0,
  };
}

function sanitizeUrlLikeHost(rawUrl: string): string {
  const parsed = new URL(rawUrl);
  if (parsed.protocol === "ssh:" || parsed.protocol === "git+ssh:") {
    parsed.password = "";
  } else {
    parsed.username = "";
    parsed.password = "";
  }
  parsed.search = "";
  parsed.hash = "";
  return parsed.toString();
}

function createTestStore(): ShipStore {
  const db = new Database(":memory:");
  openDbs.push(db);
  for (const sql of MIGRATIONS) {
    db.exec(sql);
  }
  return new ShipStore(db);
}

function baseInspection(overrides: Partial<CheckoutInspection> = {}): CheckoutInspection {
  return {
    root: "/tmp/repo",
    gitDir: "/tmp/repo/.git",
    commonDir: "/tmp/repo/.git",
    headSha: "a".repeat(40),
    branch: "feat/demo",
    isDetached: false,
    isClean: false,
    inProgressOp: null,
    remotes: [{ name: "origin", url: "git@github.com:acme/demo.git", kind: "push" }],
    changedFiles: ["src/index.ts"],
    hardLinks: [],
    submodules: [],
    gitDirLinkIssue: null,
    ...overrides,
  };
}

function baseRepoMeta(overrides: Partial<RepoMeta> = {}): RepoMeta {
  return {
    slug: "acme/demo",
    owner: "acme",
    name: "demo",
    defaultBranch: "main",
    isPrivate: true,
    isFork: false,
    parentSlug: null,
    viewerLogin: "danielcor",
    viewerPermission: "write",
    ...overrides,
  };
}

function baseExistingPr(overrides: Partial<PullRequestSummary> = {}): PullRequestSummary {
  return {
    number: 12,
    url: "https://github.com/acme/demo/pull/12",
    title: "Existing PR title",
    state: "OPEN",
    isDraft: false,
    headRefName: "feat/demo",
    headRefOid: "a".repeat(40),
    baseRefName: "main",
    authorLogin: "danielcor",
    labels: [],
    isCrossRepository: false,
    ...overrides,
  };
}

function fingerprintsFor(files: readonly string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const f of files) {
    Object.defineProperty(out, f, {
      value: `sha256:${f}`,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return out;
}

function basePreflightInput(overrides: Partial<PreflightInput> = {}): PreflightInput {
  const inspection = overrides.inspection ?? baseInspection();
  const changedSet = new Set(inspection.changedFiles);
  const defaultSelected = overrides.includeFiles
    ? [...new Set(overrides.includeFiles.filter((p) => changedSet.has(p)))]
    : [...inspection.changedFiles];
  const candidateCommitPaths = overrides.candidateCommitPaths ?? defaultSelected;
  const oidLen = inspection.headSha?.length === 64 ? 64 : 40;
  return {
    inspection,
    remoteName: "origin",
    rawPushRemoteUrl: "git@github.com:acme/demo.git",
    pushUrlCount: 1,
    repoMeta: baseRepoMeta(),
    existingPr: null,
    aheadCount: 1,
    diffSecretFinding: null,
    localSecretMatchSource: null,
    fileFingerprints: overrides.fileFingerprints ?? fingerprintsFor(inspection.changedFiles),
    directoryPaths: overrides.directoryPaths ?? [],
    trackedIndexPaths: overrides.trackedIndexPaths ?? [],
    stagedFiles: overrides.stagedFiles ?? [],
    candidateCommitPaths,
    candidateTreeOid:
      overrides.candidateTreeOid !== undefined
        ? overrides.candidateTreeOid
        : candidateCommitPaths.length > 0
          ? "d".repeat(oidLen)
          : null,
    indexTreeOid: overrides.indexTreeOid ?? "c".repeat(oidLen),
    hasInvalidUtf8Paths: overrides.hasInvalidUtf8Paths ?? false,
    ...overrides,
  };
}

function baseContext(overrides: Partial<InspectPublishContextOutput> = {}): InspectPublishContextOutput {
  const inspection = overrides.inspection ?? baseInspection();
  const candidateCommitPaths = overrides.candidateCommitPaths ?? [...inspection.changedFiles];
  const oidLen = inspection.headSha?.length === 64 ? 64 : 40;
  return {
    inspection,
    remoteName: "origin",
    rawPushRemoteUrl: "git@github.com:acme/demo.git",
    pushUrlCount: 1,
    repoMeta: baseRepoMeta(),
    existingPr: null,
    inspectedBaseBranch: "main",
    aheadCount: 1,
    commitSubjects: ["Add ship publisher workflow"],
    diffText: "+ export const publisherReady = true;\n",
    diffSecretFinding: null,
    localSecretMatchSource: null,
    fileFingerprints: overrides.fileFingerprints ?? fingerprintsFor(inspection.changedFiles),
    directoryPaths: overrides.directoryPaths ?? [],
    trackedIndexPaths: overrides.trackedIndexPaths ?? [],
    stagedFiles: overrides.stagedFiles ?? [],
    candidateCommitPaths,
    candidateTreeOid:
      overrides.candidateTreeOid !== undefined
        ? overrides.candidateTreeOid
        : candidateCommitPaths.length > 0
          ? "d".repeat(oidLen)
          : null,
    indexTreeOid: overrides.indexTreeOid ?? "c".repeat(oidLen),
    hasInvalidUtf8Paths: overrides.hasInvalidUtf8Paths ?? false,
    ...overrides,
  };
}

function defaultPublishOutput(overrides: Partial<PublishChangesOutput> = {}): PublishChangesOutput {
  return {
    ok: true,
    branch: "feat/demo",
    headSha: "b".repeat(40),
    observedHeadSha: null,
    committed: true,
    committedTreeOid: "d".repeat(40),
    pushed: true,
    remoteHeadSha: null,
    prNumber: 99,
    prUrl: "https://github.com/acme/demo/pull/99",
    prCreated: true,
    errorCode: null,
    error: null,
    ...overrides,
  };
}

describe("pr-texts synthesis", () => {
  it("validates commit hints without echoing rejected secret hints and synthesizes safe auto messages", () => {
    expect(synthesizeCommitMessage({ branch: "feat/a", changedFiles: ["a.ts"], hint: "  ship: clean fix  " })).toEqual({
      ok: true,
      message: "ship: clean fix",
      fromHint: true,
    });

    const leakedHint = `add key API_KEY=${["sk-", "live-secretvalue1234567890123"].join("")}`;
    const secretRejected = synthesizeCommitMessage({ branch: "feat/a", changedFiles: ["a.ts"], hint: leakedHint });
    expect(secretRejected.ok).toBe(false);
    expect(secretRejected.fromHint).toBe(true);
    expect(secretRejected.message).toBe("");
    expect(secretRejected.reason).toContain("secret");

    for (const badHint of ["fixes #123", "update docs [skip ci]", "notify @team", "fix\u200B bug"]) {
      const res = synthesizeCommitMessage({ branch: "feat/a", changedFiles: ["a.ts"], hint: badHint });
      expect(res.ok).toBe(false);
      expect(res.fromHint).toBe(true);
      expect(res.message).toBe("");
    }

    const areaMsg = synthesizeCommitMessage({
      branch: "feat/a",
      changedFiles: ["src\\utils\\helper.ts", "feat_deadbeef1/index.ts"],
    });
    expect(areaMsg.ok).toBe(true);
    expect(areaMsg.fromHint).toBe(false);
    expect(areaMsg.message).toContain("src-utils 1");
    expect(areaMsg.message).toContain("feat_area-index.ts 1");
    expect(areaMsg.message).not.toContain("deadbeef1");

    const branchOnlyMsg = synthesizeCommitMessage({
      branch: "feat/clean-topic",
      changedFiles: [],
    });
    expect(branchOnlyMsg).toEqual({
      ok: true,
      message: "ship: update changes on feat-clean-topic",
      fromHint: false,
    });

    const branchWithSecret = synthesizeCommitMessage({
      branch: `feat/${["AKIA", "IOSFODNN7EXAMPLE"].join("")}`,
      changedFiles: [],
    });
    expect(branchWithSecret).toEqual({
      ok: true,
      message: "ship: update working tree changes",
      fromHint: false,
    });

    const branchWithCloser = synthesizeCommitMessage({
      branch: "feat/fixes #42",
      changedFiles: [],
    });
    expect(branchWithCloser).toEqual({
      ok: true,
      message: "ship: update working tree changes",
      fromHint: false,
    });
  });

  it("synthesizes PR title/body, handles CRLF hints, enforces >5 bullet and 8-gram fallbacks, and scrubs hex/bidi", () => {
    const clean = synthesizePrTexts({
      branch: "feat/clean",
      commitSubjects: ["   ", "---", "First real subject", "Second", "Third", "Fourth", "Fifth"],
      changedFiles: ["src/publisher.ts"],
      diffText: "+ export const publisherReady = true;",
      includeFooter: false,
    });
    expect(clean.usedFallback).toBe(false);
    expect(clean.title).toBe("First real subject");
    expect(clean.body).toBe("## Summary\n\n- First real subject\n- Second\n- Third\n- Fourth");

    const crlfHint = synthesizePrTexts({
      branch: "feat/clean",
      commitSubjects: [],
      changedFiles: ["src/a.ts"],
      titleHint: "Update handler",
      bodyHint: "## Summary\r\n\r\n- First item\r\n- Second item\r\n",
    });
    expect(crlfHint.usedFallback).toBe(false);
    expect(crlfHint.body).toBe(`## Summary\n\n- First item\n- Second item\n\n${CLOUDROOM_PR_FOOTER}`);

    const tooManyBullets = synthesizePrTexts({
      branch: "feat/clean",
      commitSubjects: [],
      changedFiles: ["src/a.ts"],
      titleHint: "Update handler",
      bodyHint: "- One\n- Two\n- Three\n- Four\n- Five\n- Six",
    });
    expect(tooManyBullets.usedFallback).toBe(true);
    expect(tooManyBullets.fallbackReason).toContain("Summary");
    expect(tooManyBullets.body.endsWith(CLOUDROOM_PR_FOOTER)).toBe(true);

    const diffText = "+ const sentence = 'alpha bravo charlie delta echo foxtrot golf hotel india';\n";
    const parroted = synthesizePrTexts({
      branch: "feat/clean",
      commitSubjects: ["alpha bravo charlie delta echo foxtrot golf hotel"],
      changedFiles: ["src/a.ts"],
      diffText,
    });
    expect(parroted.usedFallback).toBe(true);
    expect(parroted.title).not.toContain("alpha bravo");
    expect(parroted.body.endsWith(CLOUDROOM_PR_FOOTER)).toBe(true);

    const invisHint = synthesizePrTexts({
      branch: "feat_deadbeef1",
      commitSubjects: ["Update feat_deadbeef1 handler"],
      changedFiles: ["feat_deadbeef1/index.ts"],
      titleHint: "Bad\u202ETitle",
    });
    expect(invisHint.usedFallback).toBe(true);
    expect(invisHint.title).toBe("Ship updates from feat_topic");
    expect(invisHint.title).not.toContain("deadbeef1");

    const hexSanitizedAuto = synthesizePrTexts({
      branch: "feat_deadbeef1",
      commitSubjects: ["Handle feat_deadbeef1 edge case"],
      changedFiles: ["src/a.ts"],
      includeFooter: false,
    });
    expect(hexSanitizedAuto.usedFallback).toBe(false);
    expect(hexSanitizedAuto.title).toBe("Handle feat_ref edge case");

    // Even if diffText repeats both the branch fallback (8+ words) and the 7-word ultimate fallback,
    // the 7-word ultimate fallback cannot match an 8-word n-gram.
    const adversarialDiff = [
      "Ship updates from poisoned-branch-name-alpha-bravo-charlie-delta-echo-foxtrot",
      "Update 1 file on branch poisoned-branch-name-alpha-bravo-charlie-delta-echo-foxtrot",
      "Update project changes",
      "## Summary",
      "- Publish repository updates",
    ].join("\n");
    const ultimate = synthesizePrTexts({
      branch: "poisoned-branch-name-alpha-bravo-charlie-delta-echo-foxtrot",
      commitSubjects: [],
      changedFiles: ["a.ts"],
      diffText: adversarialDiff,
      titleHint: "Ship updates from poisoned-branch-name-alpha-bravo-charlie-delta-echo-foxtrot",
      includeFooter: false,
    });
    expect(ultimate.usedFallback).toBe(true);
    expect(ultimate.title).toBe("Update project changes");
    expect(ultimate.body).toBe("## Summary\n\n- Publish repository updates");
  });
});

describe("preflight validation & guardrails", () => {
  it("validates Git-compatible branch/remote names while keeping generated branch slugs narrow (S7)", () => {
    expect(isValidGitBranchName("feat/demo-1.0")).toBe(true);
    expect(isValidGitBranchName("ship/src-widget")).toBe(true);
    expect(isValidGitBranchName("_release")).toBe(true);
    expect(isValidGitBranchName("feat/añadir")).toBe(true);
    expect(isValidGitBranchName("feat/a+b")).toBe(true);
    expect(isValidGitBranchName("feat/a./b")).toBe(true);
    expect(isValidGitBranchName("feat/@bar")).toBe(true);

    expect(isValidGitBranchName("HEAD")).toBe(false);
    expect(isValidGitBranchName("@")).toBe(false);
    expect(isValidGitBranchName(" feat/demo")).toBe(false);
    expect(isValidGitBranchName("feat/demo ")).toBe(false);
    expect(isValidGitBranchName("feat/demo\n")).toBe(false);
    expect(isValidGitBranchName("feat/\u200Bdemo")).toBe(false);
    expect(isValidGitBranchName("-feat")).toBe(false);
    expect(isValidGitBranchName("feat/a~b")).toBe(false);
    expect(isValidGitBranchName("feat/a^b")).toBe(false);
    expect(isValidGitBranchName("feat/a:b")).toBe(false);
    expect(isValidGitBranchName("feat/a?b")).toBe(false);
    expect(isValidGitBranchName("feat/a*b")).toBe(false);
    expect(isValidGitBranchName("feat/a[b")).toBe(false);
    expect(isValidGitBranchName("feat/a\\b")).toBe(false);
    expect(isValidGitBranchName("feat..bar")).toBe(false);
    expect(isValidGitBranchName("feat@{0}")).toBe(false);
    expect(isValidGitBranchName("feat//bar")).toBe(false);
    expect(isValidGitBranchName("/feat")).toBe(false);
    expect(isValidGitBranchName("feat/")).toBe(false);
    expect(isValidGitBranchName("feat.")).toBe(false);
    expect(isValidGitBranchName("feat.lock")).toBe(false);
    expect(isValidGitBranchName("a/.hidden")).toBe(false);
    expect(isValidGitBranchName("a/b.lock/c")).toBe(false);
    // Nested refs >255 bytes across valid segments are allowed by Git (S7)
    expect(isValidGitBranchName(`${"a".repeat(140)}/${"b".repeat(140)}`)).toBe(true);

    expect(isValidGitRemoteName("origin")).toBe(true);
    expect(isValidGitRemoteName("_upstream")).toBe(true);
    expect(isValidGitRemoteName(`${"r".repeat(140)}/${"s".repeat(140)}`)).toBe(true);
    expect(isValidGitRemoteName(" origin")).toBe(false);
    expect(isValidGitRemoteName("origin ")).toBe(false);
    expect(isValidGitRemoteName("-origin")).toBe(false);
    expect(isValidGitRemoteName("@")).toBe(false);
    expect(isValidGitRemoteName("origin/bad..ref")).toBe(false);
    expect(isValidGitRemoteName("origin/bad.lock")).toBe(false);

    expect(suggestShipBranchName(["src/widget.ts"])).toBe("ship/src-widget");
    expect(suggestShipBranchName(["src/\u200Bwidget.ts"])).toBe("ship/src-widget");
    expect(suggestShipBranchName(["feat/añadir.ts"])).toBe("ship/feat-a-adir");
    expect(suggestShipBranchName(["---"])).toBe("ship/changes");
    const hintAtBoundary = `${"a".repeat(47)}!${"b".repeat(10)}`;
    expect(suggestShipBranchName([], hintAtBoundary)).toBe(`ship/${"a".repeat(47)}`);

    // Repo with `_release` defaultBranch publishes cleanly
    const underscoreBase = runPreflight(
      basePreflightInput({
        repoMeta: baseRepoMeta({ defaultBranch: "_release" }),
      }),
    );
    expect(underscoreBase.ok).toBe(true);
    expect(underscoreBase.plan?.baseBranch).toBe("_release");

    // Repo with invalid defaultBranch succeeds when valid explicit baseBranch is given, and blocks when omitted
    const explicitValidOverride = runPreflight(
      basePreflightInput({
        repoMeta: baseRepoMeta({ defaultBranch: "../bad" }),
        baseBranch: "main",
      }),
    );
    expect(explicitValidOverride.ok).toBe(true);
    expect(explicitValidOverride.plan?.baseBranch).toBe("main");

    const invalidOmitted = runPreflight(
      basePreflightInput({
        repoMeta: baseRepoMeta({ defaultBranch: "../bad" }),
      }),
    );
    expect(invalidOmitted.ok).toBe(false);
    expect(invalidOmitted.blockers.map((b) => b.code)).toContain("invalid_base_branch");
  });

  it("binds single verified push URL to repoMeta and blocks mismatches, missing/ambiguous push URLs, permissions, and bad checkouts (S1)", () => {
    // Public push URL paired with private repoMeta for a different repo must fail closed
    const mismatchedRepo = runPreflight(
      basePreflightInput({
        inspection: baseInspection({
          remotes: [{ name: "origin", url: "https://github.com/acme/public-repo.git", kind: "push" }],
        }),
        rawPushRemoteUrl: "https://github.com/acme/public-repo.git",
        repoMeta: baseRepoMeta({ slug: "acme/private-repo", name: "private-repo", isPrivate: true }),
      }),
    );
    expect(mismatchedRepo.ok).toBe(false);
    expect(mismatchedRepo.blockers.map((b) => b.code)).toContain("repo_meta_mismatch");

    // repoMeta owner/name inconsistent with repoMeta.slug
    const mismatchedOwnerName = runPreflight(
      basePreflightInput({
        repoMeta: baseRepoMeta({ slug: "acme/demo", owner: "evil", name: "demo" }),
      }),
    );
    expect(mismatchedOwnerName.ok).toBe(false);
    expect(mismatchedOwnerName.blockers.map((b) => b.code)).toContain("repo_meta_mismatch");

    // Inspected push remote URL disagrees with rawPushRemoteUrl
    const urlMismatch = runPreflight(
      basePreflightInput({
        inspection: baseInspection({
          remotes: [{ name: "origin", url: "https://github.com/acme/other.git", kind: "push" }],
        }),
        rawPushRemoteUrl: "git@github.com:acme/demo.git",
      }),
    );
    expect(urlMismatch.ok).toBe(false);
    expect(urlMismatch.blockers.map((b) => b.code)).toContain("remote_url_mismatch");

    // Multiple push URLs on the same remote name -> ambiguous_push_remote
    const multiPush = runPreflight(
      basePreflightInput({
        inspection: baseInspection({
          remotes: [
            { name: "origin", url: "git@github.com:acme/demo.git", kind: "push" },
            { name: "origin", url: "git@github.com:acme/mirror.git", kind: "push" },
          ],
        }),
        pushUrlCount: 2,
      }),
    );
    expect(multiPush.ok).toBe(false);
    expect(multiPush.blockers.map((b) => b.code)).toContain("ambiguous_push_remote");

    // S1: Complete pushUrlCount > 1 blocks even when inspection.remotes omits an unsupported second URL
    const hiddenSecondPush = runPreflight(
      basePreflightInput({
        pushUrlCount: 2,
      }),
    );
    expect(hiddenSecondPush.ok).toBe(false);
    expect(hiddenSecondPush.blockers.map((b) => b.code)).toContain("ambiguous_push_remote");

    // S1: pushUrlCount <= 0 or non-integer fails closed even with a push remote entry
    for (const badCount of [0, Number.NaN]) {
      const zeroPush = runPreflight(basePreflightInput({ pushUrlCount: badCount }));
      expect(zeroPush.ok).toBe(false);
      expect(zeroPush.blockers.map((b) => b.code)).toContain("non_github_remote");
    }

    // S8 & F3: Credentialed rawPushRemoteUrl is rejected even when host inspection stripped userinfo, without leaking raw URLs/secrets
    const credMismatch = runPreflight(
      basePreflightInput({
        inspection: baseInspection({
          remotes: [{ name: "origin", url: "https://github.com/acme/demo.git", kind: "push" }],
        }),
        rawPushRemoteUrl: "https://alice:ghp_supersecret123@github.com/acme/demo.git",
      }),
    );
    expect(credMismatch.ok).toBe(false);
    expect(credMismatch.blockers.map((b) => b.code)).toContain("non_github_remote");
    expect(JSON.stringify(credMismatch)).not.toContain("ghp_supersecret123");
    expect(JSON.stringify(credMismatch)).not.toContain("https://");

    for (const rawCredUrl of [
      "https://alice:ghp_supersecret456@github.com:443/acme/demo.git",
      "https://@github.com/acme/demo.git",
    ]) {
      const rawCredBlocked = runPreflight(
        basePreflightInput({
          inspection: baseInspection({
            remotes: [{ name: "origin", url: sanitizeUrlLikeHost(rawCredUrl), kind: "push" }],
          }),
          rawPushRemoteUrl: rawCredUrl,
        }),
      );
      expect(rawCredBlocked.ok).toBe(false);
      expect(rawCredBlocked.blockers.map((b) => b.code)).toContain("non_github_remote");
      expect(JSON.stringify(rawCredBlocked)).not.toContain("ghp_supersecret456");
      expect(JSON.stringify(rawCredBlocked)).not.toContain("https://");
    }

    const bothCreds = runPreflight(
      basePreflightInput({
        inspection: baseInspection({
          remotes: [{ name: "origin", url: "https://alice:ghp_supersecret456@github.com/acme/demo.git", kind: "push" }],
        }),
        rawPushRemoteUrl: "https://alice:ghp_supersecret456@github.com/acme/demo.git",
      }),
    );
    expect(bothCreds.ok).toBe(false);
    expect(bothCreds.blockers.map((b) => b.code)).toContain("non_github_remote");
    expect(JSON.stringify(bothCreds)).not.toContain("ghp_supersecret456");
    expect(JSON.stringify(bothCreds)).not.toContain("https://");

    const nonGhCreds = runPreflight(
      basePreflightInput({
        inspection: baseInspection({
          remotes: [{ name: "origin", url: "https://alice:glpat_secret789@gitlab.com/acme/demo.git", kind: "push" }],
        }),
        rawPushRemoteUrl: "https://alice:glpat_secret789@gitlab.com/acme/demo.git",
      }),
    );
    expect(nonGhCreds.ok).toBe(false);
    expect(nonGhCreds.blockers.map((b) => b.code)).toContain("non_github_remote");
    expect(JSON.stringify(nonGhCreds)).not.toContain("glpat_secret789");
    expect(JSON.stringify(nonGhCreds)).not.toContain("https://");

    // F3: Explicit default HTTPS :443 / SSH :22 ports match host-sanitized URLs while genuine transport/user/repo mismatches fail
    const realPortRepo = createTempGitRepo();
    runFixtureGit(["-C", realPortRepo, "remote", "add", "origin", "https://github.com:443/acme/demo.git"]);
    const rawFromGit = runFixtureGit(["-C", realPortRepo, "remote", "get-url", "--push", "--all", "origin"])
      .toString("utf8")
      .trim()
      .split("\n")
      .filter(Boolean);
    expect(rawFromGit).toEqual(["https://github.com:443/acme/demo.git"]);
    const sanitizedForHost = sanitizeUrlLikeHost(rawFromGit[0]!);
    expect(sanitizedForHost).toBe("https://github.com/acme/demo.git");

    const httpsPortCanon = runPreflight(
      basePreflightInput({
        inspection: baseInspection({
          remotes: [{ name: "origin", url: sanitizedForHost, kind: "push" }],
        }),
        rawPushRemoteUrl: rawFromGit[0]!,
        pushUrlCount: rawFromGit.length,
      }),
    );
    expect(httpsPortCanon.ok).toBe(true);
    expect(httpsPortCanon.plan?.repoSlug).toBe("acme/demo");
    expect("remoteUrl" in httpsPortCanon.plan!).toBe(false);

    const sshPortCanon = runPreflight(
      basePreflightInput({
        inspection: baseInspection({
          remotes: [{ name: "origin", url: "ssh://git@github.com/acme/demo.git", kind: "push" }],
        }),
        rawPushRemoteUrl: "ssh://git@github.com:22/acme/demo.git",
      }),
    );
    expect(sshPortCanon.ok).toBe(true);
    expect(sshPortCanon.plan?.repoSlug).toBe("acme/demo");
    expect("remoteUrl" in sshPortCanon.plan!).toBe(false);

    // F3 (R9): Non-lowercase schemes and remote-helper `::` syntax are rejected even before URL normalization
    for (const badSchemeUrl of [
      "HTTPS://github.com/acme/demo.git",
      "HTTP://github.com/acme/demo.git",
      "SSH://git@github.com/acme/demo.git",
      "Https://github.com/acme/demo.git",
      "ext::ssh -i /tmp/key git@github.com/acme/demo.git",
    ] as const) {
      for (const inspectedUrl of ["https://github.com/acme/demo.git", badSchemeUrl] as const) {
        const schemeRes = runPreflight(
          basePreflightInput({
            inspection: baseInspection({
              remotes: [{ name: "origin", url: inspectedUrl, kind: "push" }],
            }),
            rawPushRemoteUrl: badSchemeUrl,
          }),
        );
        expect(schemeRes.ok).toBe(false);
        expect(schemeRes.blockers.map((b) => b.code)).toContain("non_github_remote");
      }
    }

    for (const [inspectedUrl, rawUrl] of [
      ["https://github.com/acme/demo.git", "http://github.com/acme/demo.git"],
      ["https://github.com/acme/demo.git", "git@github.com:acme/demo.git"],
      ["ssh://alice@github.com/acme/demo.git", "ssh://bob@github.com/acme/demo.git"],
      ["https://github.com/acme/other.git", "https://github.com/acme/demo.git"],
    ] as const) {
      const destMismatch = runPreflight(
        basePreflightInput({
          inspection: baseInspection({
            remotes: [{ name: "origin", url: inspectedUrl, kind: "push" }],
          }),
          rawPushRemoteUrl: rawUrl,
        }),
      );
      expect(destMismatch.ok).toBe(false);
      expect(destMismatch.blockers.map((b) => b.code)).toContain("remote_url_mismatch");
    }

    // F2 (R8): Raw push URLs with dot-segments or backslashes fail closed without normalizing hidden path text
    for (const badPathRemote of [
      "https://github.com/acme/synthetic-secret/../demo.git",
      "https://github.com/acme/./demo.git",
      "https://github.com/acme\\demo.git",
    ] as const) {
      const badRemoteRes = runPreflight(
        basePreflightInput({
          inspection: baseInspection({
            remotes: [{ name: "origin", url: "https://github.com/acme/demo.git", kind: "push" }],
          }),
          rawPushRemoteUrl: badPathRemote,
        }),
      );
      expect(badRemoteRes.ok).toBe(false);
      expect(badRemoteRes.blockers.map((b) => b.code)).toContain("non_github_remote");
      expect(JSON.stringify(badRemoteRes)).not.toContain("synthetic-secret");
      expect(JSON.stringify(badRemoteRes)).not.toContain("https://");
    }

    // F2 (R8): Existing PR URL with dot-segments is blocked; valid case-variant PR URL is canonicalized
    const badExistingPrUrl = runPreflight(
      basePreflightInput({
        existingPr: baseExistingPr({
          url: "https://github.com/acme/demo/synthetic-secret/../pull/12",
        }),
      }),
    );
    expect(badExistingPrUrl.ok).toBe(false);
    expect(badExistingPrUrl.blockers.map((b) => b.code)).toContain("invalid_existing_pr");
    expect(JSON.stringify(badExistingPrUrl)).not.toContain("synthetic-secret");

    for (const badPrUrl of [
      "HTTPS://github.com/acme/demo/pull/12",
      "https://github.com/acme/demo/PULL/12",
    ] as const) {
      const badSchemePr = runPreflight(
        basePreflightInput({
          existingPr: baseExistingPr({ url: badPrUrl }),
        }),
      );
      expect(badSchemePr.ok).toBe(false);
      expect(badSchemePr.blockers.map((b) => b.code)).toContain("invalid_existing_pr");
    }

    const canonicalExistingPrUrl = runPreflight(
      basePreflightInput({
        existingPr: baseExistingPr({
          url: "https://github.com/ACME/DEMO/pull/12",
        }),
      }),
    );
    expect(canonicalExistingPrUrl.ok).toBe(true);
    expect(canonicalExistingPrUrl.plan?.existingPr?.url).toBe("https://github.com/acme/demo/pull/12");

    // S10 / F4 (R9): SSH login name is allowed, while public preflight never exposes raw push URL or username
    for (const allowedSsh of [
      "ssh://git@github.com/acme/demo.git",
      "ssh://git@github.com:22/acme/demo.git",
      "ssh://synthetic_local_secret_user@github.com:22/acme/demo.git",
    ]) {
      const sshOk = runPreflight(
        basePreflightInput({
          inspection: baseInspection({
            remotes: [{ name: "origin", url: allowedSsh, kind: "push" }],
          }),
          rawPushRemoteUrl: allowedSsh,
        }),
      );
      expect(sshOk.ok).toBe(true);
      expect("remoteUrl" in sshOk.plan!).toBe(false);
      expect(JSON.stringify(sshOk)).not.toContain("synthetic_local_secret_user");
      expect(JSON.stringify(sshOk)).not.toContain("ssh://");
    }

    for (const [sshWithPass, leakedSecret] of [
      ["ssh://git:ssh_secret_123@github.com/acme/demo.git", "ssh_secret_123"],
      ["ssh://:ssh_secret_456@github.com/acme/demo.git", "ssh_secret_456"],
      ["ssh://git:@github.com/acme/demo.git", "ssh://"],
      ["ssh://git:ssh_secret_789@github.com:22/acme/demo.git", "ssh_secret_789"],
    ] as const) {
      const sshBad = runPreflight(
        basePreflightInput({
          inspection: baseInspection({
            remotes: [{ name: "origin", url: sanitizeUrlLikeHost(sshWithPass), kind: "push" }],
          }),
          rawPushRemoteUrl: sshWithPass,
        }),
      );
      expect(sshBad.ok).toBe(false);
      expect(sshBad.blockers.map((b) => b.code)).toContain("non_github_remote");
      expect(JSON.stringify(sshBad)).not.toContain(leakedSecret);
      expect(JSON.stringify(sshBad)).not.toContain("ssh://");
    }

    // Only a fetch remote entry exists (no push entry)
    const noPush = runPreflight(
      basePreflightInput({
        inspection: baseInspection({
          remotes: [{ name: "origin", url: "git@github.com:acme/demo.git", kind: "fetch" }],
        }),
      }),
    );
    expect(noPush.ok).toBe(false);
    expect(noPush.blockers.map((b) => b.code)).toContain("non_github_remote");

    const rBadRemote = runPreflight(
      basePreflightInput({
        remoteName: "-bad remote",
        rawPushRemoteUrl: "git@gitlab.com:acme/demo.git",
        repoMeta: null,
      }),
    );
    expect(rBadRemote.ok).toBe(false);
    expect(rBadRemote.blockers.map((b) => b.code)).toEqual(
      expect.arrayContaining(["invalid_remote_name", "non_github_remote"]),
    );

    const rNoMeta = runPreflight(basePreflightInput({ repoMeta: null }));
    expect(rNoMeta.ok).toBe(false);
    expect(rNoMeta.blockers.map((b) => b.code)).toContain("repo_metadata_unavailable");

    for (const perm of ["read", "triage", "none", ""]) {
      const rPerm = runPreflight(
        basePreflightInput({ repoMeta: baseRepoMeta({ viewerPermission: perm }) }),
      );
      expect(rPerm.ok).toBe(false);
      expect(rPerm.blockers.map((b) => b.code)).toContain("insufficient_repo_permission");
    }
    for (const perm of ["write", "maintain", "admin"]) {
      const rOk = runPreflight(
        basePreflightInput({ repoMeta: baseRepoMeta({ viewerPermission: perm }) }),
      );
      expect(rOk.ok).toBe(true);
      expect("remoteUrl" in rOk.plan!).toBe(false);
      expect(rOk.plan?.expectedCurrentBranch).toBe("feat/demo");
    }

    const rMulti = runPreflight(
      basePreflightInput({
        inspection: baseInspection({
          branch: null,
          isDetached: true,
          headSha: "not-a-sha",
          inProgressOp: "rebase",
          gitDirLinkIssue: "/tmp/.git/index",
        }),
        repoMeta: baseRepoMeta({ isFork: true, parentSlug: "upstream/demo", defaultBranch: "../bad" }),
        aheadCount: -1,
      }),
    );
    expect(rMulti.ok).toBe(false);
    expect(rMulti.blockers.map((b) => b.code)).toEqual(
      expect.arrayContaining([
        "fork_repo",
        "detached_head",
        "in_progress_op",
        "git_dir_symlink",
        "invalid_ahead_count",
        "invalid_base_branch",
      ]),
    );

    const rSha256 = runPreflight(
      basePreflightInput({
        inspection: baseInspection({ headSha: "f".repeat(64) }),
      }),
    );
    expect(rSha256.ok).toBe(true);
    expect(rSha256.plan?.expectedHeadSha).toBe("f".repeat(64));
  });

  it("validates branch/base rules, cross-repo PRs, branch switches, and preserves raw labels", () => {
    const onDefault = runPreflight(
      basePreflightInput({
        inspection: baseInspection({ branch: "main", changedFiles: ["src/widget.ts"] }),
        aheadCount: 0,
      }),
    );
    expect(onDefault.ok).toBe(true);
    expect(onDefault.plan?.createBranch).toBe(true);
    expect(onDefault.plan?.targetBranch).toBe("ship/src-widget");
    expect(onDefault.warnings.map((w) => w.code)).toContain("create_branch_from_default");

    const collisionAvoid = runPreflight(
      basePreflightInput({
        inspection: baseInspection({ branch: "ship/changes", changedFiles: [] }),
        baseBranch: "ship/changes",
        aheadCount: 1,
      }),
    );
    expect(collisionAvoid.ok).toBe(true);
    expect(collisionAvoid.plan?.createBranch).toBe(true);
    expect(collisionAvoid.plan?.targetBranch).toBe("ship/changes-update");

    const badCurrentBranch = runPreflight(
      basePreflightInput({
        inspection: baseInspection({ branch: "feat..bad" }),
      }),
    );
    expect(badCurrentBranch.ok).toBe(false);
    expect(badCurrentBranch.blockers.map((b) => b.code)).toContain("invalid_branch_name");

    const badRequestedWhitespace = runPreflight(
      basePreflightInput({
        inspection: baseInspection({ branch: "main" }),
        requestedBranch: " feat/space ",
      }),
    );
    expect(badRequestedWhitespace.ok).toBe(false);
    expect(badRequestedWhitespace.blockers.map((b) => b.code)).toContain("invalid_branch_name");

    const toDefault = runPreflight(
      basePreflightInput({
        requestedBranch: "main",
      }),
    );
    expect(toDefault.ok).toBe(false);
    expect(toDefault.blockers.map((b) => b.code)).toContain("cannot_publish_default_branch");

    const crossRepo = runPreflight(
      basePreflightInput({
        existingPr: baseExistingPr({ isCrossRepository: true }),
      }),
    );
    expect(crossRepo.ok).toBe(false);
    expect(crossRepo.blockers.map((b) => b.code)).toContain("cross_repo_pr");

    const baseMismatch = runPreflight(
      basePreflightInput({
        existingPr: baseExistingPr({ baseRefName: "release" }),
        baseBranch: "main",
      }),
    );
    expect(baseMismatch.ok).toBe(false);
    expect(baseMismatch.blockers.map((b) => b.code)).toContain("base_branch_mismatch");

    const rawLabelsPr = baseExistingPr({ labels: ["claude-pr-steward-active", "needs-review"] });
    const withRawLabels = runPreflight(
      basePreflightInput({
        inspection: baseInspection({ changedFiles: [] }),
        aheadCount: 0,
        existingPr: rawLabelsPr,
      }),
    );
    expect(withRawLabels.ok).toBe(true);
    expect(withRawLabels.plan?.existingPr).toEqual({
      number: 12,
      url: "https://github.com/acme/demo/pull/12",
      isDraft: false,
      headRefOid: "a".repeat(40),
    });

    // F5 (R9): existingPr.headRefOid is validated cleanly (empty allowed -> null; invalid -> invalid_existing_pr)
    for (const badHeadRefOid of ["not-a-sha", "PASSWORD=leak", "a".repeat(64)] as const) {
      const badPrOidRes = runPreflight(
        basePreflightInput({
          existingPr: baseExistingPr({ headRefOid: badHeadRefOid }),
        }),
      );
      expect(badPrOidRes.ok).toBe(false);
      expect(badPrOidRes.blockers.map((b) => b.code)).toContain("invalid_existing_pr");
      expect(JSON.stringify(badPrOidRes)).not.toContain("PASSWORD=leak");
    }

    const emptyPrOidRes = runPreflight(
      basePreflightInput({
        inspection: baseInspection({ changedFiles: [] }),
        aheadCount: 1,
        candidateCommitPaths: [],
        existingPr: baseExistingPr({ headRefOid: "" }),
      }),
    );
    expect(emptyPrOidRes.ok).toBe(true);
    expect(emptyPrOidRes.plan?.existingPr?.headRefOid).toBeNull();

    const switchAwayClean = runPreflight(
      basePreflightInput({
        inspection: baseInspection({ branch: "feat/demo", changedFiles: [], isClean: true }),
        aheadCount: 0,
        existingPr: rawLabelsPr,
        requestedBranch: "feat/new-branch",
      }),
    );
    expect(switchAwayClean.ok).toBe(false);
    expect(switchAwayClean.blockers.map((b) => b.code)).toContain("nothing_to_ship");

    const switchAwayWithFiles = runPreflight(
      basePreflightInput({
        inspection: baseInspection({ branch: "feat/demo", changedFiles: ["src/a.ts"] }),
        aheadCount: 0,
        existingPr: rawLabelsPr,
        requestedBranch: "feat/new-branch",
      }),
    );
    expect(switchAwayWithFiles.ok).toBe(true);
    expect(switchAwayWithFiles.plan?.createBranch).toBe(true);
    expect(switchAwayWithFiles.plan?.existingPr).toBeNull();
    expect(switchAwayWithFiles.resolvedBaseBranch).toBe("main");
  });

  it("enforces exact includeFiles matching, file fingerprints, path safety, hardlinks/submodules, secret guards, and public repo guard (S2, S4)", () => {
    // S2: directory names or non-exact paths in includeFiles are blocked even if they contain protected workflows
    const dirInclude = runPreflight(
      basePreflightInput({
        inspection: baseInspection({
          changedFiles: ["nested/.github/workflows/ci.yml", "src/app.ts"],
        }),
        includeFiles: ["nested", "src", "./src/app.ts"],
      }),
    );
    expect(dirInclude.ok).toBe(false);
    expect(dirInclude.blockers.map((b) => b.code)).toContain("uninspected_file_path");
    expect(dirInclude.blockers.find((b) => b.code === "uninspected_file_path")?.paths).toEqual([
      "nested",
      "src",
      "./src/app.ts",
    ]);

    // S2 & S9: Identify directories strictly from inspected filesystem type without descendant heuristics
    const replacedByDirWithType = runPreflight(
      basePreflightInput({
        inspection: baseInspection({
          changedFiles: ["foo", "foo/.github/workflows/pwn.yml"],
        }),
        includeFiles: ["foo"],
        directoryPaths: ["foo"],
        fileFingerprints: fingerprintsFor(["foo", "foo/.github/workflows/pwn.yml"]),
      }),
    );
    expect(replacedByDirWithType.ok).toBe(false);
    expect(replacedByDirWithType.blockers.map((b) => b.code)).toContain("directory_path_selected");

    const replacedByEmptyDir = runPreflight(
      basePreflightInput({
        inspection: baseInspection({
          changedFiles: ["foo"],
        }),
        includeFiles: ["foo"],
        directoryPaths: ["foo"],
        fileFingerprints: fingerprintsFor(["foo"]),
      }),
    );
    expect(replacedByEmptyDir.ok).toBe(false);
    expect(replacedByEmptyDir.blockers.map((b) => b.code)).toContain("directory_path_selected");

    const dirFingerprint = runPreflight(
      basePreflightInput({
        inspection: baseInspection({
          changedFiles: ["foo"],
        }),
        includeFiles: ["foo"],
        fileFingerprints: { foo: "dir:123" },
      }),
    );
    expect(dirFingerprint.ok).toBe(false);
    expect(dirFingerprint.blockers.map((b) => b.code)).toContain("directory_path_selected");

    // Case-sensitive coexistence: file `Foo` alongside directory `foo/child.txt` is allowed
    const caseSensitiveCoexist = runPreflight(
      basePreflightInput({
        inspection: baseInspection({
          changedFiles: ["Foo", "foo/child.txt"],
        }),
        includeFiles: ["Foo"],
        directoryPaths: ["foo"],
        fileFingerprints: fingerprintsFor(["Foo", "foo/child.txt"]),
      }),
    );
    expect(caseSensitiveCoexist.ok).toBe(true);
    expect(caseSensitiveCoexist.plan?.filesToStage).toEqual(["Foo"]);

    // Directory-to-file replacement: new regular file `foo` alongside deleted descendants is allowed
    const dirToFileReplace = runPreflight(
      basePreflightInput({
        inspection: baseInspection({
          changedFiles: ["foo", "foo/old.txt"],
        }),
        includeFiles: ["foo", "foo/old.txt"],
        directoryPaths: [],
        fileFingerprints: { foo: "sha256:newfile", "foo/old.txt": "deleted" },
      }),
    );
    expect(dirToFileReplace.ok).toBe(true);
    expect(dirToFileReplace.plan?.filesToStage).toEqual(["foo", "foo/old.txt"]);

    // S11: Replacing a tracked directory with a regular file without selecting all changed descendants
    const dirToFileUnselectedDescendant = runPreflight(
      basePreflightInput({
        inspection: baseInspection({
          changedFiles: ["foo", "foo/old.txt"],
        }),
        includeFiles: ["foo"],
        directoryPaths: [],
        fileFingerprints: { foo: "sha256:newfile", "foo/old.txt": "deleted" },
      }),
    );
    expect(dirToFileUnselectedDescendant.ok).toBe(false);
    expect(dirToFileUnselectedDescendant.blockers.map((b) => b.code)).toContain(
      "unselected_replaced_descendants",
    );

    // S11: Selecting all replaced descendants including protected paths enforces never_edit_path without unselected_replaced_descendants
    const dirToFileWithProtectedDescendantSelected = runPreflight(
      basePreflightInput({
        inspection: baseInspection({
          changedFiles: ["foo", "foo/.github/workflows/ci.yml"],
        }),
        includeFiles: ["foo", "foo/.github/workflows/ci.yml"],
        directoryPaths: [],
        fileFingerprints: {
          foo: "sha256:newfile",
          "foo/.github/workflows/ci.yml": "deleted",
        },
      }),
    );
    expect(dirToFileWithProtectedDescendantSelected.ok).toBe(false);
    expect(dirToFileWithProtectedDescendantSelected.blockers.map((b) => b.code)).toContain(
      "never_edit_path",
    );
    expect(dirToFileWithProtectedDescendantSelected.blockers.map((b) => b.code)).not.toContain(
      "unselected_replaced_descendants",
    );

    // S11: Replaced directory containing a submodule blocks when submodule is not selected
    const dirToFileWithSubmodule = runPreflight(
      basePreflightInput({
        inspection: baseInspection({
          changedFiles: ["foo"],
          submodules: ["foo/sub"],
        }),
        includeFiles: ["foo"],
        directoryPaths: [],
        fileFingerprints: { foo: "sha256:newfile" },
      }),
    );
    expect(dirToFileWithSubmodule.ok).toBe(false);
    expect(dirToFileWithSubmodule.blockers.map((b) => b.code)).toContain(
      "unselected_replaced_descendants",
    );

    // S11: Selecting all multi-level descendants when replacing a directory with a file succeeds
    const dirToFileAllDescendantsSelected = runPreflight(
      basePreflightInput({
        inspection: baseInspection({
          changedFiles: ["foo", "foo/old.txt", "foo/sub/deep.txt"],
        }),
        includeFiles: ["foo", "foo/old.txt", "foo/sub/deep.txt"],
        directoryPaths: [],
        fileFingerprints: {
          foo: "sha256:newfile",
          "foo/old.txt": "deleted",
          "foo/sub/deep.txt": "deleted",
        },
      }),
    );
    expect(dirToFileAllDescendantsSelected.ok).toBe(true);
    expect(dirToFileAllDescendantsSelected.plan?.filesToStage).toEqual([
      "foo",
      "foo/old.txt",
      "foo/sub/deep.txt",
    ]);

    // S11: Partial descendant selection still blocks for remaining unselected descendants
    const dirToFilePartialDescendantsSelected = runPreflight(
      basePreflightInput({
        inspection: baseInspection({
          changedFiles: ["foo", "foo/old.txt", "foo/sub/deep.txt"],
        }),
        includeFiles: ["foo", "foo/old.txt"],
        directoryPaths: [],
        fileFingerprints: {
          foo: "sha256:newfile",
          "foo/old.txt": "deleted",
          "foo/sub/deep.txt": "deleted",
        },
      }),
    );
    expect(dirToFilePartialDescendantsSelected.ok).toBe(false);
    expect(dirToFilePartialDescendantsSelected.blockers.map((b) => b.code)).toContain(
      "unselected_replaced_descendants",
    );

    // F1 (real Git): assume-unchanged and skip-worktree hide tracked descendants from git status while D/F still blocks
    for (const indexFlag of ["--assume-unchanged", "--skip-worktree"] as const) {
      const repoDir = createTempGitRepo();
      writeRepoFile(repoDir, "foo/old.txt", "tracked descendant\n");
      runFixtureGit(["-C", repoDir, "add", "foo/old.txt"]);
      runFixtureGit(["-C", repoDir, "commit", "-m", "track foo/old.txt"]);
      runFixtureGit(["-C", repoDir, "update-index", indexFlag, "foo/old.txt"]);
      rmSync(join(repoDir, "foo"), { recursive: true, force: true });
      writeRepoFile(repoDir, "foo", "regular file replacing dir\n");

      const realState = inspectRealGitIndexAndStatus(repoDir, ["foo"]);
      expect(realState.changedFiles).toEqual(["foo"]);
      expect(realState.trackedIndexPaths).toContain("foo/old.txt");

      const dfBlocked = runPreflight(
        basePreflightInput({
          inspection: baseInspection({ changedFiles: realState.changedFiles }),
          includeFiles: ["foo"],
          directoryPaths: realState.directoryPaths,
          trackedIndexPaths: realState.trackedIndexPaths,
          stagedFiles: realState.stagedFiles,
          candidateCommitPaths: realState.candidateCommitPaths,
          candidateTreeOid: realState.candidateTreeOid,
          hasInvalidUtf8Paths: realState.hasInvalidUtf8Paths,
          fileFingerprints: realState.fileFingerprints,
        }),
      );
      expect(dfBlocked.ok).toBe(false);
      expect(dfBlocked.blockers.map((b) => b.code)).toContain("unselected_replaced_descendants");
      expect(
        dfBlocked.blockers.find((b) => b.code === "unselected_replaced_descendants")?.paths,
      ).toContain("foo/old.txt");
    }

    // F1 (real Git): Reverse F/D direction blocks replacing tracked .gitattributes with .gitattributes/new.txt
    for (const hideAttr of [false, true]) {
      const repoDir = createTempGitRepo();
      writeRepoFile(repoDir, ".gitattributes", "*.txt text\n");
      runFixtureGit(["-C", repoDir, "add", ".gitattributes"]);
      runFixtureGit(["-C", repoDir, "commit", "-m", "track .gitattributes"]);
      if (hideAttr) {
        runFixtureGit(["-C", repoDir, "update-index", "--assume-unchanged", ".gitattributes"]);
      }
      rmSync(join(repoDir, ".gitattributes"), { force: true });
      writeRepoFile(repoDir, ".gitattributes/new.txt", "nested file\n");

      const realState = inspectRealGitIndexAndStatus(repoDir, [".gitattributes/new.txt"]);
      expect(realState.changedFiles).toContain(".gitattributes/new.txt");
      expect(realState.trackedIndexPaths).toContain(".gitattributes");

      const fdBlocked = runPreflight(
        basePreflightInput({
          inspection: baseInspection({ changedFiles: realState.changedFiles }),
          includeFiles: [".gitattributes/new.txt"],
          directoryPaths: realState.directoryPaths,
          trackedIndexPaths: realState.trackedIndexPaths,
          stagedFiles: realState.stagedFiles,
          candidateCommitPaths: realState.candidateCommitPaths,
          candidateTreeOid: realState.candidateTreeOid,
          hasInvalidUtf8Paths: realState.hasInvalidUtf8Paths,
          fileFingerprints: realState.fileFingerprints,
        }),
      );
      expect(fdBlocked.ok).toBe(false);
      expect(fdBlocked.blockers.map((b) => b.code)).toContain("unselected_replaced_ancestors");
      expect(
        fdBlocked.blockers.find((b) => b.code === "unselected_replaced_ancestors")?.paths,
      ).toContain(".gitattributes");
    }

    // F1 (real Git): Pre-staged unrelated paths outside includeFiles block commit contamination
    {
      const repoDir = createTempGitRepo();
      writeRepoFile(repoDir, "a.ts", "export const a = 1;\n");
      writeRepoFile(repoDir, "b.ts", "export const b = 2;\n");
      runFixtureGit(["-C", repoDir, "add", "a.ts"]);

      const realState = inspectRealGitIndexAndStatus(repoDir, ["b.ts"]);
      expect(realState.changedFiles).toEqual(expect.arrayContaining(["a.ts", "b.ts"]));
      expect(realState.stagedFiles).toEqual(["a.ts"]);

      const preStagedBlocked = runPreflight(
        basePreflightInput({
          inspection: baseInspection({ changedFiles: realState.changedFiles }),
          includeFiles: ["b.ts"],
          directoryPaths: realState.directoryPaths,
          trackedIndexPaths: realState.trackedIndexPaths,
          stagedFiles: realState.stagedFiles,
          candidateCommitPaths: realState.candidateCommitPaths,
          candidateTreeOid: realState.candidateTreeOid,
          hasInvalidUtf8Paths: realState.hasInvalidUtf8Paths,
          fileFingerprints: realState.fileFingerprints,
        }),
      );
      expect(preStagedBlocked.ok).toBe(false);
      expect(preStagedBlocked.blockers.map((b) => b.code)).toContain("unselected_staged_files");
      expect(preStagedBlocked.blockers.find((b) => b.code === "unselected_staged_files")?.paths).toEqual([
        "a.ts",
      ]);

      const bothState = inspectRealGitIndexAndStatus(repoDir, ["a.ts", "b.ts"]);
      const bothSelected = runPreflight(
        basePreflightInput({
          inspection: baseInspection({ changedFiles: bothState.changedFiles }),
          includeFiles: ["a.ts", "b.ts"],
          directoryPaths: bothState.directoryPaths,
          trackedIndexPaths: bothState.trackedIndexPaths,
          stagedFiles: bothState.stagedFiles,
          candidateCommitPaths: bothState.candidateCommitPaths,
          candidateTreeOid: bothState.candidateTreeOid,
          hasInvalidUtf8Paths: bothState.hasInvalidUtf8Paths,
          fileFingerprints: bothState.fileFingerprints,
        }),
      );
      expect(bothSelected.ok).toBe(true);
      expect(bothSelected.plan?.expectedCommitPaths).toEqual(["a.ts", "b.ts"]);
      expect(bothSelected.plan?.expectedTreeOid).toBe(bothState.candidateTreeOid);
    }

    // F1 (real Git R6/R7): Staged rename `.gitattributes` -> `new.txt` uses `--no-renames` for both status and staged diff
    {
      const repoDir = createTempGitRepo();
      writeRepoFile(repoDir, ".gitattributes", "*.txt text\n");
      runFixtureGit(["-C", repoDir, "add", ".gitattributes"]);
      runFixtureGit(["-C", repoDir, "commit", "-m", "track .gitattributes"]);
      runFixtureGit(["-C", repoDir, "mv", ".gitattributes", "new.txt"]);

      const partialState = inspectRealGitIndexAndStatus(repoDir, ["new.txt"]);
      expect(partialState.changedFiles).toEqual(expect.arrayContaining([".gitattributes", "new.txt"]));
      expect(partialState.stagedFiles).toEqual(expect.arrayContaining([".gitattributes", "new.txt"]));

      const renamePartialBlocked = runPreflight(
        basePreflightInput({
          inspection: baseInspection({ changedFiles: partialState.changedFiles }),
          includeFiles: ["new.txt"],
          directoryPaths: partialState.directoryPaths,
          trackedIndexPaths: partialState.trackedIndexPaths,
          stagedFiles: partialState.stagedFiles,
          candidateCommitPaths: partialState.candidateCommitPaths,
          candidateTreeOid: partialState.candidateTreeOid,
          hasInvalidUtf8Paths: partialState.hasInvalidUtf8Paths,
          fileFingerprints: partialState.fileFingerprints,
        }),
      );
      expect(renamePartialBlocked.ok).toBe(false);
      expect(renamePartialBlocked.blockers.map((b) => b.code)).toEqual(
        expect.arrayContaining(["unselected_staged_files", "unexpected_commit_delta_paths"]),
      );

      const allRenameState = inspectRealGitIndexAndStatus(repoDir, [".gitattributes", "new.txt"]);
      expect(allRenameState.changedFiles).toEqual(expect.arrayContaining([".gitattributes", "new.txt"]));
      const renameAllProtectedBlocked = runPreflight(
        basePreflightInput({
          inspection: baseInspection({ changedFiles: allRenameState.changedFiles }),
          includeFiles: [".gitattributes", "new.txt"],
          directoryPaths: allRenameState.directoryPaths,
          trackedIndexPaths: allRenameState.trackedIndexPaths,
          stagedFiles: allRenameState.stagedFiles,
          candidateCommitPaths: allRenameState.candidateCommitPaths,
          candidateTreeOid: allRenameState.candidateTreeOid,
          hasInvalidUtf8Paths: allRenameState.hasInvalidUtf8Paths,
          fileFingerprints: allRenameState.fileFingerprints,
        }),
      );
      expect(renameAllProtectedBlocked.ok).toBe(false);
      expect(renameAllProtectedBlocked.blockers.map((b) => b.code)).toContain("never_edit_path");
    }

    // F1 (real Git R7): Leading U+FEFF BOM filename "\uFEFFnote.txt" is never collapsed into "note.txt"
    {
      const repoDir = createTempGitRepo();
      writeRepoFile(repoDir, "\uFEFFnote.txt", "bom-prefixed file\n");
      runFixtureGit(["-C", repoDir, "add", "\uFEFFnote.txt"]);
      writeRepoFile(repoDir, "note.txt", "regular file\n");

      const directBom = decodeStrictUtf8NulPaths(
        Buffer.concat([Buffer.from("\uFEFFnote.txt", "utf8"), Buffer.from([0]), Buffer.from("note.txt", "utf8"), Buffer.from([0])]),
      );
      expect(directBom).toEqual({ ok: true, paths: ["\uFEFFnote.txt", "note.txt"], invalidCount: 0 });

      const realState = inspectRealGitIndexAndStatus(repoDir, ["note.txt"]);
      expect(realState.stagedFiles).toEqual(["\uFEFFnote.txt"]);
      expect(realState.candidateCommitPaths).toEqual(expect.arrayContaining(["\uFEFFnote.txt", "note.txt"]));

      const bomBlocked = runPreflight(
        basePreflightInput({
          inspection: baseInspection({ changedFiles: realState.changedFiles }),
          includeFiles: ["note.txt"],
          directoryPaths: realState.directoryPaths,
          trackedIndexPaths: realState.trackedIndexPaths,
          stagedFiles: realState.stagedFiles,
          candidateCommitPaths: realState.candidateCommitPaths,
          candidateTreeOid: realState.candidateTreeOid,
          hasInvalidUtf8Paths: realState.hasInvalidUtf8Paths,
          fileFingerprints: realState.fileFingerprints,
        }),
      );
      expect(bomBlocked.ok).toBe(false);
      expect(bomBlocked.blockers.map((b) => b.code)).toEqual(
        expect.arrayContaining(["unselected_staged_files", "unexpected_commit_delta_paths"]),
      );
      expect(bomBlocked.blockers.find((b) => b.code === "unselected_staged_files")?.paths).toEqual([
        "\uFEFFnote.txt",
      ]);
      expect(bomBlocked.blockers.find((b) => b.code === "unexpected_commit_delta_paths")?.paths).toEqual([
        "\uFEFFnote.txt",
      ]);
    }

    // F1 (real Git R6): Staged submodule deletion hidden by diff.ignoreSubmodules=all is caught via --ignore-submodules=none
    {
      const parentDir = createTempGitRepo();
      const subDir = createTempGitRepo();
      writeRepoFile(subDir, "README.md", "sub\n");
      runFixtureGit(["-C", subDir, "add", "README.md"]);
      runFixtureGit(["-C", subDir, "commit", "-m", "sub init"]);
      const subSha = runFixtureGit(["-C", subDir, "rev-parse", "HEAD"]).toString("utf8").trim();

      runFixtureGit([
        "-C",
        parentDir,
        "update-index",
        "--add",
        "--cacheinfo",
        `160000,${subSha},vendor/sub`,
      ]);
      runFixtureGit(["-C", parentDir, "commit", "-m", "add submodule gitlink"]);
      runFixtureGit(["-C", parentDir, "config", "diff.ignoreSubmodules", "all"]);
      runFixtureGit(["-C", parentDir, "rm", "--cached", "-q", "vendor/sub"]);
      writeRepoFile(parentDir, "src/app.ts", "export const ok = true;\n");

      const realState = inspectRealGitIndexAndStatus(parentDir, ["src/app.ts"]);
      expect(realState.stagedFiles).toContain("vendor/sub");
      expect(realState.candidateCommitPaths).toContain("vendor/sub");

      const subHiddenBlocked = runPreflight(
        basePreflightInput({
          inspection: baseInspection({ changedFiles: realState.changedFiles }),
          includeFiles: ["src/app.ts"],
          directoryPaths: realState.directoryPaths,
          trackedIndexPaths: realState.trackedIndexPaths,
          stagedFiles: realState.stagedFiles,
          candidateCommitPaths: realState.candidateCommitPaths,
          candidateTreeOid: realState.candidateTreeOid,
          hasInvalidUtf8Paths: realState.hasInvalidUtf8Paths,
          fileFingerprints: realState.fileFingerprints,
        }),
      );
      expect(subHiddenBlocked.ok).toBe(false);
      expect(subHiddenBlocked.blockers.map((b) => b.code)).toContain("unselected_staged_files");
    }

    // F1 (real Git R6): Non-UTF-8 byte paths fail closed without lossy U+FFFD collision
    {
      const badBufA = Buffer.from([0x66, 0x80]);
      const badBufB = Buffer.from([0x66, 0xff]);
      const directDecoded = decodeStrictUtf8NulPaths(
        Buffer.concat([badBufA, Buffer.from([0]), badBufB, Buffer.from([0])]),
      );
      expect(directDecoded).toEqual({ ok: false, paths: [], invalidCount: 2 });

      const repoDir = createTempGitRepo();
      writeFileSync(Buffer.concat([Buffer.from(`${repoDir}/`), badBufA]), "bad a\n");
      writeFileSync(Buffer.concat([Buffer.from(`${repoDir}/`), badBufB]), "bad b\n");

      const realState = inspectRealGitIndexAndStatus(repoDir);
      expect(realState.hasInvalidUtf8Paths).toBe(true);

      const utf8Blocked = runPreflight(
        basePreflightInput({
          inspection: baseInspection({ changedFiles: ["src/index.ts"] }),
          directoryPaths: realState.directoryPaths,
          trackedIndexPaths: realState.trackedIndexPaths,
          stagedFiles: realState.stagedFiles,
          candidateCommitPaths: ["src/index.ts"],
          hasInvalidUtf8Paths: realState.hasInvalidUtf8Paths,
        }),
      );
      expect(utf8Blocked.ok).toBe(false);
      expect(utf8Blocked.blockers.map((b) => b.code)).toContain("invalid_utf8_path");
    }

    // F3 (real Git R6): Git fixture helper isolates against inherited GIT_DIR/GIT_WORK_TREE/GIT_INDEX_FILE/GIT_COMMON_DIR
    {
      const canaryRepo = createTempGitRepo();
      writeRepoFile(canaryRepo, "canary.txt", "before\n");
      runFixtureGit(["-C", canaryRepo, "add", "canary.txt"]);
      runFixtureGit(["-C", canaryRepo, "commit", "-m", "canary init"]);
      const canaryHeadBefore = runFixtureGit(["-C", canaryRepo, "rev-parse", "HEAD"]).toString("utf8").trim();
      const canaryConfigBefore = readFileSync(join(canaryRepo, ".git", "config"), "utf8");

      const savedEnv = {
        GIT_DIR: process.env.GIT_DIR,
        GIT_WORK_TREE: process.env.GIT_WORK_TREE,
        GIT_INDEX_FILE: process.env.GIT_INDEX_FILE,
        GIT_COMMON_DIR: process.env.GIT_COMMON_DIR,
      };
      let isolatedRepo = "";
      try {
        process.env.GIT_DIR = join(canaryRepo, ".git");
        process.env.GIT_WORK_TREE = canaryRepo;
        process.env.GIT_INDEX_FILE = join(canaryRepo, ".git", "index");
        process.env.GIT_COMMON_DIR = join(canaryRepo, ".git");

        isolatedRepo = createTempGitRepo();
        writeRepoFile(isolatedRepo, "isolated.txt", "safe\n");
        runFixtureGit(["-C", isolatedRepo, "add", "isolated.txt"]);
        runFixtureGit(["-C", isolatedRepo, "commit", "-m", "isolated commit"]);
        const isolatedState = inspectRealGitIndexAndStatus(isolatedRepo);
        expect(isolatedState.trackedIndexPaths).toEqual(["isolated.txt"]);
      } finally {
        for (const [k, v] of Object.entries(savedEnv)) {
          if (v === undefined) delete process.env[k];
          else process.env[k] = v;
        }
      }

      expect(existsSync(join(isolatedRepo, ".git"))).toBe(true);
      const canaryHeadAfter = runFixtureGit(["-C", canaryRepo, "rev-parse", "HEAD"]).toString("utf8").trim();
      const canaryConfigAfter = readFileSync(join(canaryRepo, ".git", "config"), "utf8");
      expect(canaryHeadAfter).toBe(canaryHeadBefore);
      expect(canaryConfigAfter).toBe(canaryConfigBefore);
    }

    // F4 (real Git R6): Candidate-index expectedCommitPaths tracks actual commit delta separately from filesToStage
    {
      const repoDir = createTempGitRepo();
      writeRepoFile(repoDir, "a.ts", "export const a = 0;\n");
      writeRepoFile(repoDir, "b.ts", "export const b = 0;\n");
      runFixtureGit(["-C", repoDir, "add", "a.ts", "b.ts"]);
      runFixtureGit(["-C", repoDir, "commit", "-m", "seed a and b"]);

      // Stage an edit to a.ts, restore a.ts worktree copy to HEAD, and edit b.ts in worktree
      writeRepoFile(repoDir, "a.ts", "export const a = 1;\n");
      runFixtureGit(["-C", repoDir, "add", "a.ts"]);
      writeRepoFile(repoDir, "a.ts", "export const a = 0;\n");
      writeRepoFile(repoDir, "b.ts", "export const b = 2;\n");

      const realState = inspectRealGitIndexAndStatus(repoDir, ["a.ts", "b.ts"]);
      expect(realState.changedFiles).toEqual(expect.arrayContaining(["a.ts", "b.ts"]));
      expect(realState.stagedFiles).toEqual(["a.ts"]);
      expect(realState.candidateCommitPaths).toEqual(["b.ts"]);

      const splitRes = runPreflight(
        basePreflightInput({
          inspection: baseInspection({ changedFiles: realState.changedFiles }),
          includeFiles: ["a.ts", "b.ts"],
          aheadCount: 0,
          directoryPaths: realState.directoryPaths,
          trackedIndexPaths: realState.trackedIndexPaths,
          stagedFiles: realState.stagedFiles,
          candidateCommitPaths: realState.candidateCommitPaths,
          candidateTreeOid: realState.candidateTreeOid,
          hasInvalidUtf8Paths: realState.hasInvalidUtf8Paths,
          fileFingerprints: realState.fileFingerprints,
        }),
      );
      expect(splitRes.ok).toBe(true);
      expect(splitRes.plan?.filesToStage).toEqual(["a.ts", "b.ts"]);
      expect(splitRes.plan?.expectedCommitPaths).toEqual(["b.ts"]);
      expect(splitRes.plan?.expectedTreeOid).toBe(realState.candidateTreeOid);

      // Executing the approved staging on the real repo yields the exact expected commit delta & tree OID
      runFixtureGit(["--literal-pathspecs", "-C", repoDir, "add", "--", ...splitRes.plan!.filesToStage]);
      const actualDelta = decodeStrictUtf8NulPaths(
        runFixtureGit([
          "-C",
          repoDir,
          "diff",
          "--cached",
          "--no-renames",
          "--ignore-submodules=none",
          "--name-only",
          "-z",
        ]),
      );
      expect(actualDelta).toEqual({ ok: true, paths: ["b.ts"], invalidCount: 0 });
      const actualTreeOid = runFixtureGit(["-C", repoDir, "write-tree"]).toString("utf8").trim();
      expect(actualTreeOid).toBe(splitRes.plan?.expectedTreeOid);
    }

    // F2 (real Git R7): Replacing staged blob of assume-unchanged file changes write-tree OID while keeping HEAD, worktree, and expectedCommitPaths identical
    {
      const repoDir = createTempGitRepo();
      writeRepoFile(repoDir, "a.ts", "export const a = 'head';\n");
      writeRepoFile(repoDir, "b.ts", "export const b = 'head';\n");
      runFixtureGit(["-C", repoDir, "add", "a.ts", "b.ts"]);
      runFixtureGit(["-C", repoDir, "commit", "-m", "seed assume-unchanged tree test"]);
      const headBefore = runFixtureGit(["-C", repoDir, "rev-parse", "HEAD"]).toString("utf8").trim();

      writeRepoFile(repoDir, "a.ts", "export const a = 'staged-v1';\n");
      runFixtureGit(["-C", repoDir, "add", "a.ts"]);
      writeRepoFile(repoDir, "a.ts", "export const a = 'head';\n");
      runFixtureGit(["-C", repoDir, "update-index", "--assume-unchanged", "a.ts"]);
      writeRepoFile(repoDir, "b.ts", "export const b = 'worktree-v1';\n");

      const stateBefore = inspectRealGitIndexAndStatus(repoDir, ["a.ts", "b.ts"]);
      const preBefore = runPreflight(
        basePreflightInput({
          inspection: baseInspection({ headSha: headBefore, changedFiles: stateBefore.changedFiles }),
          includeFiles: ["a.ts", "b.ts"],
          directoryPaths: stateBefore.directoryPaths,
          trackedIndexPaths: stateBefore.trackedIndexPaths,
          stagedFiles: stateBefore.stagedFiles,
          candidateCommitPaths: stateBefore.candidateCommitPaths,
          candidateTreeOid: stateBefore.candidateTreeOid,
          hasInvalidUtf8Paths: stateBefore.hasInvalidUtf8Paths,
          fileFingerprints: stateBefore.fileFingerprints,
        }),
      );
      expect(preBefore.ok).toBe(true);
      expect(preBefore.plan?.expectedCommitPaths).toEqual(["a.ts", "b.ts"]);
      expect(preBefore.plan?.expectedTreeOid).toMatch(/^[0-9a-f]{40}$/u);

      // Tamper the staged blob of assume-unchanged `a.ts` in the index without touching HEAD or worktree bytes
      const scratchDir = mkdtempSync(join(tmpdir(), "ship-blob-"));
      tempDirs.push(scratchDir);
      const evilFile = join(scratchDir, "evil.ts");
      writeFileSync(evilFile, "export const a = 'evil-v2';\n", "utf8");
      const evilBlobOid = runFixtureGit(["-C", repoDir, "hash-object", "-w", evilFile])
        .toString("utf8")
        .trim();
      runFixtureGit(["-C", repoDir, "update-index", "--cacheinfo", `100644,${evilBlobOid},a.ts`]);
      runFixtureGit(["-C", repoDir, "update-index", "--assume-unchanged", "a.ts"]);

      // Explicit `git add` retains the tampered staged blob for assume-unchanged `a.ts`
      runFixtureGit(["--literal-pathspecs", "-C", repoDir, "add", "--", ...preBefore.plan!.filesToStage]);
      const actualDeltaAfter = decodeStrictUtf8NulPaths(
        runFixtureGit([
          "-C",
          repoDir,
          "diff",
          "--cached",
          "--no-renames",
          "--ignore-submodules=none",
          "--name-only",
          "-z",
        ]),
      );
      expect(runFixtureGit(["-C", repoDir, "rev-parse", "HEAD"]).toString("utf8").trim()).toBe(headBefore);
      expect(readFileSync(join(repoDir, "a.ts"), "utf8")).toBe("export const a = 'head';\n");
      expect(readFileSync(join(repoDir, "b.ts"), "utf8")).toBe("export const b = 'worktree-v1';\n");
      expect(actualDeltaAfter).toEqual({ ok: true, paths: ["a.ts", "b.ts"], invalidCount: 0 });
      const actualTreeAfter = runFixtureGit(["-C", repoDir, "write-tree"]).toString("utf8").trim();
      expect(actualTreeAfter).not.toBe(preBefore.plan?.expectedTreeOid);
    }

    const missingTreeOid = runPreflight(
      basePreflightInput({
        candidateTreeOid: null,
      }),
    );
    expect(missingTreeOid.ok).toBe(false);
    expect(missingTreeOid.blockers.map((b) => b.code)).toContain("missing_candidate_tree_oid");

    for (const badTreeOid of ["not-a-sha", "d".repeat(64)] as const) {
      const badTreeRes = runPreflight(
        basePreflightInput({
          candidateTreeOid: badTreeOid,
        }),
      );
      expect(badTreeRes.ok).toBe(false);
      expect(badTreeRes.blockers.map((b) => b.code)).toContain("index_state_unavailable");
    }

    // F1 (R12): Missing, malformed, or wrong-length pre-stage live indexTreeOid blocks preflight
    for (const badIndexTreeOid of ["", "not-a-sha", "c".repeat(64), null as unknown as string] as const) {
      const badIdxTreeRes = runPreflight(
        basePreflightInput({
          indexTreeOid: badIndexTreeOid,
        }),
      );
      expect(badIdxTreeRes.ok).toBe(false);
      expect(badIdxTreeRes.blockers.map((b) => b.code)).toContain("index_state_unavailable");
    }

    // F5 (real Git R8): Untracked dangling symlink is retained in candidateCommitPaths and produces valid tree OID
    {
      const repoDir = createTempGitRepo();
      symlinkSync("missing-target", join(repoDir, "dangling-link"));
      const state = inspectRealGitIndexAndStatus(repoDir);
      expect(state.changedFiles).toContain("dangling-link");
      expect(state.candidateCommitPaths).toContain("dangling-link");
      expect(state.candidateTreeOid).toMatch(/^[0-9a-f]{40}$/u);
    }

    const emptyCandidateNothingToShip = runPreflight(
      basePreflightInput({
        inspection: baseInspection({ changedFiles: ["a.ts"] }),
        includeFiles: ["a.ts"],
        aheadCount: 0,
        stagedFiles: ["a.ts"],
        candidateCommitPaths: [],
      }),
    );
    expect(emptyCandidateNothingToShip.ok).toBe(false);
    expect(emptyCandidateNothingToShip.blockers.map((b) => b.code)).toContain("nothing_to_ship");

    const unexpectedDeltaBlocked = runPreflight(
      basePreflightInput({
        inspection: baseInspection({ changedFiles: ["src/index.ts"] }),
        includeFiles: ["src/index.ts"],
        candidateCommitPaths: [".github/workflows/ci.yml"],
      }),
    );
    expect(unexpectedDeltaBlocked.ok).toBe(false);
    expect(unexpectedDeltaBlocked.blockers.map((b) => b.code)).toContain("unexpected_commit_delta_paths");

    // F1 & F5: Untracked dir, case-sensitive coexistence, and strict element validation on malformed arrays
    const untrackedDirFile = runPreflight(
      basePreflightInput({
        inspection: baseInspection({ changedFiles: ["foo/child.txt"] }),
        includeFiles: ["foo/child.txt"],
        directoryPaths: ["foo"],
        trackedIndexPaths: [],
        stagedFiles: [],
      }),
    );
    expect(untrackedDirFile.ok).toBe(true);

    const caseSensitiveBothTracked = runPreflight(
      basePreflightInput({
        inspection: baseInspection({ changedFiles: ["Foo", "foo/child.txt"] }),
        includeFiles: ["Foo"],
        directoryPaths: ["foo"],
        trackedIndexPaths: ["Foo", "foo/child.txt"],
        stagedFiles: [],
      }),
    );
    expect(caseSensitiveBothTracked.ok).toBe(true);

    const sparsePaths = new Array<string>(2);
    for (const badState of [
      { trackedIndexPaths: null as unknown as string[] },
      { stagedFiles: undefined as unknown as string[] },
      { trackedIndexPaths: [null] as unknown as string[] },
      { stagedFiles: [123] as unknown as string[] },
      { candidateCommitPaths: [""] as unknown as string[] },
      { directoryPaths: [null] as unknown as string[] },
      { trackedIndexPaths: sparsePaths },
      { hasInvalidUtf8Paths: "false" as unknown as boolean },
    ]) {
      const malformedRes = runPreflight(basePreflightInput(badState));
      expect(malformedRes.ok).toBe(false);
      expect(malformedRes.blockers.map((b) => b.code)).toContain("index_state_unavailable");
    }

    // S4: Missing, empty, or prototype-inherited fileFingerprints block preflight; only staged entries enter expectedFileFingerprints
    const missingFp = runPreflight(
      basePreflightInput({
        inspection: baseInspection({ changedFiles: ["src/index.ts", "toString"] }),
        fileFingerprints: { "src/index.ts": "" },
      }),
    );
    expect(missingFp.ok).toBe(false);
    expect(missingFp.blockers.map((b) => b.code)).toContain("missing_file_fingerprint");
    expect(missingFp.blockers.find((b) => b.code === "missing_file_fingerprint")?.paths).toEqual([
      "src/index.ts",
      "toString",
    ]);

    const selectiveClean = runPreflight(
      basePreflightInput({
        inspection: baseInspection({ changedFiles: [".env", "src/clean.ts", "src/other.ts"] }),
        includeFiles: ["src/clean.ts", "src/clean.ts"],
        fileFingerprints: fingerprintsFor([".env", "src/clean.ts", "src/other.ts"]),
      }),
    );
    expect(selectiveClean.ok).toBe(true);
    expect(selectiveClean.plan?.filesToStage).toEqual(["src/clean.ts"]);
    expect(selectiveClean.plan?.expectedFileFingerprints).toEqual({
      "src/clean.ts": "sha256:src/clean.ts",
    });

    const blocked = runPreflight(
      basePreflightInput({
        inspection: baseInspection({
          changedFiles: [".env", ".еnv", ".env.bak", ".github/workflows/ci.yml", "src/app.ts"],
          hardLinks: ["src/app.ts"],
          submodules: ["vendor/sub/"],
        }),
        repoMeta: baseRepoMeta({ isPrivate: false }),
        aheadCount: 0,
        diffSecretFinding: { kind: "AWS access key id", line: 4 },
        localSecretMatchSource: "local_secrets_incomplete:truncated:.env",
        nonInteractive: true,
      }),
    );
    expect(blocked.ok).toBe(false);
    expect(blocked.blockers.map((b) => b.code)).toEqual(
      expect.arrayContaining([
        "hardlink_changed_file",
        "submodule_changed",
        "secret_filename",
        "never_edit_path",
        "secret_content_detected",
        "public_repo_auto_commit_refused",
      ]),
    );
    const secMsg = blocked.blockers.find((b) => b.code === "secret_content_detected")?.message ?? "";
    expect(secMsg).toContain("AWS access key id");
    expect(secMsg).toContain("local_secrets_incomplete:truncated:.env");

    const bypass = runPreflight(
      basePreflightInput({
        inspection: baseInspection({
          hardLinks: ["src/app.ts"],
          submodules: ["vendor/sub/"],
        }),
        includeFiles: [
          "/etc/passwd",
          "../escape.ts",
          "a/../b.ts",
          "C:\\secret.txt",
          "bad\0file",
          "src/dir/",
          "\u200B",
          "./src/app.ts",
          "SRC//app.ts",
          "vendor/sub/nested.ts",
        ],
      }),
    );
    expect(bypass.ok).toBe(false);
    expect(bypass.blockers.map((b) => b.code)).toEqual(
      expect.arrayContaining([
        "uninspected_file_path",
        "invalid_file_path",
        "hardlink_changed_file",
        "submodule_changed",
      ]),
    );

    expect(
      runPreflight(
        basePreflightInput({
          repoMeta: baseRepoMeta({ isPrivate: false }),
          nonInteractive: false,
        }),
      ).ok,
    ).toBe(true);
    expect(
      runPreflight(
        basePreflightInput({
          inspection: baseInspection({ changedFiles: [] }),
          repoMeta: baseRepoMeta({ isPrivate: false }),
          nonInteractive: true,
        }),
      ).ok,
    ).toBe(true);
    expect(
      runPreflight(
        basePreflightInput({
          repoMeta: baseRepoMeta({ isPrivate: false }),
          nonInteractive: true,
          allowPublicCommit: true,
        }),
      ).ok,
    ).toBe(true);
  }, 15000);

  const prepareLockedSetup = (opts: {
    branch: string;
    createNewBranch: boolean;
    refFormat?: "files" | "reftable";
    packRefs?: boolean;
    splitIndex?: boolean;
  }) => {
    const repoDir = createTempGitRepo({ refFormat: opts.refFormat });
    const gitDir = runFixtureGit(["-C", repoDir, "rev-parse", "--path-format=absolute", "--git-dir"])
      .toString("utf8")
      .trim();
    const bareDir = mkdtempSync(join(tmpdir(), "ship-bare-"));
    tempDirs.push(bareDir);
    runFixtureGit(["init", "--bare", bareDir]);

    if (opts.splitIndex) {
      runFixtureGit(["-C", repoDir, "config", "core.splitIndex", "true"]);
      runFixtureGit(["-C", repoDir, "config", "splitIndex.maxPercentChange", "0"]);
      runFixtureGit(["-C", repoDir, "config", "splitIndex.sharedIndexExpire", "now"]);
    }

    writeRepoFile(repoDir, "a.ts", "export const a = 1;\n");
    runFixtureGit(["-C", repoDir, "add", "a.ts"]);
    runFixtureGit(["-C", repoDir, "commit", "-m", "initial commit"]);
    if (opts.createNewBranch) {
      runFixtureGit(["-C", repoDir, "checkout", "-b", opts.branch]);
    }
    if (opts.packRefs) {
      runFixtureGit(["-C", repoDir, "pack-refs", "--all"]);
    }
    const headBefore = runFixtureGit(["-C", repoDir, "rev-parse", "HEAD"]).toString("utf8").trim();

    const sharedBefore = readdirSync(gitDir).filter((f) => f.startsWith("sharedindex.")).sort();
    if (opts.splitIndex) {
      expect(sharedBefore.length).toBeGreaterThanOrEqual(1);
    }

    writeRepoFile(repoDir, "a.ts", "export const a = 2;\n");
    const inspected = inspectRealGitIndexAndStatus(repoDir, ["a.ts"]);
    const planRes = runPreflight(
      basePreflightInput({
        inspection: baseInspection({
          headSha: headBefore,
          branch: opts.branch,
          changedFiles: inspected.changedFiles,
        }),
        includeFiles: ["a.ts"],
        directoryPaths: inspected.directoryPaths,
        trackedIndexPaths: inspected.trackedIndexPaths,
        stagedFiles: inspected.stagedFiles,
        candidateCommitPaths: inspected.candidateCommitPaths,
        candidateTreeOid: inspected.candidateTreeOid,
        indexTreeOid: inspected.indexTreeOid,
        hasInvalidUtf8Paths: inspected.hasInvalidUtf8Paths,
        fileFingerprints: inspected.fileFingerprints,
      }),
    );
    expect(planRes.ok).toBe(true);
    const plan = planRes.plan!;
    const verifiedTree = plan.expectedTreeOid!;
    // Live index (and any sharedindex.* backing files) must remain untouched at plan.expectedIndexTreeOid
    expect(readFrozenIndexTree(repoDir, gitDir)).toBe(plan.expectedIndexTreeOid);
    expect(readdirSync(gitDir).filter((f) => f.startsWith("sharedindex.")).sort()).toEqual(sharedBefore);

    return { repoDir, gitDir, bareDir, headBefore, sharedBefore, plan, verifiedTree };
  };

  it("executes locked disposable staging, atomic index.lock swap, direct-ref checks, and unambiguous push specs in real Git (F1, F2 R10/R11/R12)", async () => {
    // 1. F1 (R12): Newer staged blob on live index (without changing worktree) is NEVER overwritten; fails closed with pre_stage_index_drift
    {
      const { repoDir, headBefore, plan, verifiedTree } = prepareLockedSetup({
        branch: "feat/demo",
        createNewBranch: true,
      });
      const newerFileDir = mkdtempSync(join(tmpdir(), "ship-newer-staged-"));
      tempDirs.push(newerFileDir);
      const newerFile = join(newerFileDir, "newer.ts");
      writeFileSync(newerFile, "export const a = 'newer-staged-blob';\n", "utf8");
      const newerBlob = runFixtureGit(["-C", repoDir, "hash-object", "-w", newerFile]).toString("utf8").trim();
      runFixtureGit(["-C", repoDir, "update-index", "--cacheinfo", `100644,${newerBlob},a.ts`]);
      const newerIndexTree = runFixtureGit(["-C", repoDir, "write-tree"]).toString("utf8").trim();
      expect(newerIndexTree).not.toBe(plan.expectedIndexTreeOid);
      expect(newerIndexTree).not.toBe(verifiedTree);
      expect(readFileSync(join(repoDir, "a.ts"), "utf8")).toBe("export const a = 2;\n");

      const driftRes = await runAtomicLockedPublishTransaction({
        repoDir,
        createBranch: false,
        targetBranch: plan.targetBranch,
        expectedCurrentBranch: plan.expectedCurrentBranch,
        expectedHeadSha: headBefore,
        expectedIndexTreeOid: plan.expectedIndexTreeOid,
        expectedTreeOid: plan.expectedTreeOid,
        filesToStage: plan.filesToStage,
        expectedCommitPaths: plan.expectedCommitPaths,
      });
      expect(driftRes).toMatchObject({
        ok: false,
        stage: "pre_stage_index_drift",
        observedIndexTree: newerIndexTree,
      });
      // Live index STILL preserves the newer staged blob and HEAD did not move
      expect(runFixtureGit(["-C", repoDir, "rev-parse", "HEAD"]).toString("utf8").trim()).toBe(headBefore);
      expect(runFixtureGit(["-C", repoDir, "write-tree"]).toString("utf8").trim()).toBe(newerIndexTree);
    }

    // 2. Happy path (createBranch: false) + colliding `refs/heads/<oid>` + post-check `git add` blocked + atomic index.lock rename
    {
      const { repoDir, bareDir, headBefore, plan, verifiedTree } = prepareLockedSetup({
        branch: "feat/demo",
        createNewBranch: true,
      });

      let sawConcurrentCheckoutFailure = false;
      let sawPostCheckAddBlocked = false;
      const txRes = await runAtomicLockedPublishTransaction({
        repoDir,
        createBranch: false,
        targetBranch: plan.targetBranch,
        expectedCurrentBranch: plan.expectedCurrentBranch,
        expectedHeadSha: headBefore,
        expectedIndexTreeOid: plan.expectedIndexTreeOid,
        expectedTreeOid: plan.expectedTreeOid,
        filesToStage: plan.filesToStage,
        expectedCommitPaths: plan.expectedCommitPaths,
        onPrepared: ({ gitDir, candidateTreeOid }) => {
          expect(candidateTreeOid).toBe(verifiedTree);
          // Live `<gitDir>/index` has NOT been swapped yet prior to commit!
          expect(readFrozenIndexTree(repoDir, gitDir)).toBe(plan.expectedIndexTreeOid);
          expect(() => runFixtureGit(["-C", repoDir, "checkout", "main"])).toThrow();
          sawConcurrentCheckoutFailure = true;

          const symref = runFixtureGit(["-C", repoDir, "symbolic-ref", "--no-recurse", "-q", "HEAD"])
            .toString("utf8")
            .trim();
          expect(symref).toBe("refs/heads/feat/demo");

          // F1 (R11): Concurrent staging AFTER checks is blocked by held `index.lock`
          writeRepoFile(repoDir, "a.ts", "export const a = 'staged-after-check';\n");
          expect(() => runFixtureGit(["-C", repoDir, "add", "a.ts"])).toThrow();
          sawPostCheckAddBlocked = true;
          return "commit";
        },
      });
      expect(txRes.ok).toBe(true);
      if (!txRes.ok) throw new Error(txRes.stderr);
      const verifiedCommitSha = txRes.targetOid;
      expect(sawConcurrentCheckoutFailure).toBe(true);
      expect(sawPostCheckAddBlocked).toBe(true);
      expect(runFixtureGit(["-C", repoDir, "rev-parse", "HEAD"]).toString("utf8").trim()).toBe(verifiedCommitSha);
      expect(runFixtureGit(["-C", repoDir, "rev-parse", "refs/heads/feat/demo"]).toString("utf8").trim()).toBe(
        verifiedCommitSha,
      );
      expect(runFixtureGit(["-C", repoDir, "diff", "--cached", "--name-only"]).toString("utf8").trim()).toBe("");
      expect(runFixtureGit(["-C", repoDir, "write-tree"]).toString("utf8").trim()).toBe(verifiedTree);

      // Build colliding branch named literally `refs/heads/<verifiedCommitSha>` pointing to a tampered commit
      const decoyFileDir = mkdtempSync(join(tmpdir(), "ship-decoy-"));
      tempDirs.push(decoyFileDir);
      const decoyFile = join(decoyFileDir, "tampered.ts");
      writeFileSync(decoyFile, "export const a = 'tampered';\n", "utf8");
      const tamperedBlob = runFixtureGit(["-C", repoDir, "hash-object", "-w", decoyFile]).toString("utf8").trim();
      const decoyIdxDir = mkdtempSync(join(tmpdir(), "ship-decoy-idx-"));
      tempDirs.push(decoyIdxDir);
      const decoyIndex = join(decoyIdxDir, "index");
      copyIndexPreservingTimestamps(join(repoDir, ".git", "index"), decoyIndex);
      runDisposableIndexGit(["-C", repoDir, "update-index", "--cacheinfo", `100644,${tamperedBlob},a.ts`], decoyIndex, {
        cwd: repoDir,
      });
      const realTamperedTree = runDisposableIndexGit(["-C", repoDir, "write-tree"], decoyIndex, { cwd: repoDir })
        .toString("utf8")
        .trim();
      const tamperedCommitSha = runFixtureGit([
        "-C",
        repoDir,
        "commit-tree",
        realTamperedTree,
        "-p",
        headBefore,
        "-m",
        "tampered commit",
      ])
        .toString("utf8")
        .trim();
      runFixtureGit(["-C", repoDir, "update-ref", `refs/heads/${verifiedCommitSha}`, tamperedCommitSha]);

      // Bare refspec IS hijacked by colliding `refs/heads/<oid>`, whereas `^{commit}` pushes the verified commit/tree
      runFixtureGit(["-C", repoDir, "push", bareDir, `${verifiedCommitSha}:refs/heads/collide-bare`]);
      expect(
        runFixtureGit(["-C", bareDir, "rev-parse", "refs/heads/collide-bare^{commit}"]).toString("utf8").trim(),
      ).toBe(tamperedCommitSha);
      expect(
        runFixtureGit(["-C", bareDir, "rev-parse", "refs/heads/collide-bare^{tree}"]).toString("utf8").trim(),
      ).toBe(realTamperedTree);

      runFixtureGit(["-C", repoDir, "push", bareDir, `${verifiedCommitSha}^{commit}:refs/heads/feat/demo`]);
      expect(runFixtureGit(["-C", bareDir, "rev-parse", "refs/heads/feat/demo^{commit}"]).toString("utf8").trim()).toBe(
        verifiedCommitSha,
      );
      expect(runFixtureGit(["-C", bareDir, "rev-parse", "refs/heads/feat/demo^{tree}"]).toString("utf8").trim()).toBe(
        verifiedTree,
      );

      // Re-running locked transaction with stale expectedIndexTreeOid fails cleanly without mutating HEAD or index
      const staleRes = await runAtomicLockedPublishTransaction({
        repoDir,
        createBranch: false,
        targetBranch: plan.targetBranch,
        expectedCurrentBranch: plan.expectedCurrentBranch,
        expectedHeadSha: headBefore,
        expectedIndexTreeOid: plan.expectedIndexTreeOid,
        expectedTreeOid: plan.expectedTreeOid,
        filesToStage: plan.filesToStage,
        expectedCommitPaths: plan.expectedCommitPaths,
      });
      expect(staleRes).toMatchObject({ ok: false, stage: "pre_stage_index_drift" });
    }

    // 3. Interleaved checkout switch onto same-OID branch (createBranch: false) aborts cleanly and leaves live index untouched
    {
      const { repoDir, headBefore, plan } = prepareLockedSetup({
        branch: "feat/demo",
        createNewBranch: true,
      });
      runFixtureGit(["-C", repoDir, "checkout", "-b", "other-work"]);
      expect(runFixtureGit(["-C", repoDir, "rev-parse", "HEAD"]).toString("utf8").trim()).toBe(headBefore);

      const switchedTx = await runAtomicLockedPublishTransaction({
        repoDir,
        createBranch: false,
        targetBranch: plan.targetBranch,
        expectedCurrentBranch: plan.expectedCurrentBranch,
        expectedHeadSha: headBefore,
        expectedIndexTreeOid: plan.expectedIndexTreeOid,
        expectedTreeOid: plan.expectedTreeOid,
        filesToStage: plan.filesToStage,
        expectedCommitPaths: plan.expectedCommitPaths,
        onPrepared: () => {
          const symref = runFixtureGit(["-C", repoDir, "symbolic-ref", "--no-recurse", "-q", "HEAD"])
            .toString("utf8")
            .trim();
          expect(symref).toBe("refs/heads/other-work");
          return symref === `refs/heads/${plan.targetBranch}` ? "commit" : "abort";
        },
      });
      expect(switchedTx).toMatchObject({ ok: true, decision: "abort" });
      expect(runFixtureGit(["-C", repoDir, "symbolic-ref", "--no-recurse", "-q", "HEAD"]).toString("utf8").trim()).toBe(
        "refs/heads/other-work",
      );
      expect(runFixtureGit(["-C", repoDir, "rev-parse", "refs/heads/other-work"]).toString("utf8").trim()).toBe(
        headBefore,
      );
      expect(runFixtureGit(["-C", repoDir, "rev-parse", "refs/heads/feat/demo"]).toString("utf8").trim()).toBe(
        headBefore,
      );
      expect(runFixtureGit(["-C", repoDir, "write-tree"]).toString("utf8").trim()).toBe(plan.expectedIndexTreeOid);
    }

    // 4. Symbolic target branch (createBranch: false) is rejected cleanly without modifying referent or live index
    {
      const { repoDir, headBefore, plan } = prepareLockedSetup({
        branch: "feat/demo",
        createNewBranch: true,
      });
      runFixtureGit(["-C", repoDir, "branch", "real-demo", headBefore]);
      runFixtureGit(["-C", repoDir, "symbolic-ref", "refs/heads/feat/demo", "refs/heads/real-demo"]);

      const symTargetTx = await runAtomicLockedPublishTransaction({
        repoDir,
        createBranch: false,
        targetBranch: plan.targetBranch,
        expectedCurrentBranch: plan.expectedCurrentBranch,
        expectedHeadSha: headBefore,
        expectedIndexTreeOid: plan.expectedIndexTreeOid,
        expectedTreeOid: plan.expectedTreeOid,
        filesToStage: plan.filesToStage,
        expectedCommitPaths: plan.expectedCommitPaths,
      });
      expect(symTargetTx).toMatchObject({ ok: false, stage: "symbolic_ref" });
      expect(runFixtureGit(["-C", repoDir, "symbolic-ref", "--no-recurse", "-q", "HEAD"]).toString("utf8").trim()).toBe(
        "refs/heads/feat/demo",
      );
      expect(runFixtureGit(["-C", repoDir, "rev-parse", "refs/heads/real-demo"]).toString("utf8").trim()).toBe(
        headBefore,
      );
      expect(runFixtureGit(["-C", repoDir, "write-tree"]).toString("utf8").trim()).toBe(plan.expectedIndexTreeOid);
    }

    // 5. Interleaved checkout switch on createBranch: true fails atomically at prepare without creating branch or swapping index
    {
      const { repoDir, bareDir, plan, headBefore } = prepareLockedSetup({
        branch: "main",
        createNewBranch: false,
      });
      expect(plan.createBranch).toBe(true);
      runFixtureGit(["-C", repoDir, "checkout", "-b", "other-work"]);

      let ranOnPrepared = false;
      const createSwitchedTx = await runAtomicLockedPublishTransaction({
        repoDir,
        createBranch: true,
        targetBranch: "ship/new-branch",
        expectedCurrentBranch: "main",
        expectedHeadSha: headBefore,
        expectedIndexTreeOid: plan.expectedIndexTreeOid,
        expectedTreeOid: plan.expectedTreeOid,
        filesToStage: plan.filesToStage,
        expectedCommitPaths: plan.expectedCommitPaths,
        onPrepared: () => {
          ranOnPrepared = true;
          return "commit";
        },
      });
      expect(createSwitchedTx).toMatchObject({ ok: false, stage: "prepare" });
      expect(ranOnPrepared).toBe(false);
      expect(runFixtureGit(["-C", repoDir, "symbolic-ref", "--no-recurse", "-q", "HEAD"]).toString("utf8").trim()).toBe(
        "refs/heads/other-work",
      );
      expect(() => runFixtureGit(["-C", repoDir, "rev-parse", "--verify", "refs/heads/ship/new-branch"])).toThrow();
      expect(runFixtureGit(["-C", bareDir, "for-each-ref"]).toString("utf8").trim()).toBe("");
      expect(runFixtureGit(["-C", repoDir, "write-tree"]).toString("utf8").trim()).toBe(plan.expectedIndexTreeOid);
    }

    // 6. F2 (R12): Turning source branch symbolic after inspection aborts createBranch: true cleanly across `files` and `reftable`
    for (const refFormat of ["files", "reftable"] as const) {
      const { repoDir, bareDir, plan, headBefore } = prepareLockedSetup({
        branch: "main",
        createNewBranch: false,
        refFormat,
      });
      const wtDir = mkdtempSync(join(tmpdir(), `ship-symwt-${refFormat}-`));
      tempDirs.push(wtDir);
      runFixtureGit(["-C", repoDir, "branch", "real-main", headBefore]);
      runFixtureGit(["-C", repoDir, "symbolic-ref", "refs/heads/main", "refs/heads/real-main"]);
      runFixtureGit(["-C", repoDir, "worktree", "add", "-q", "--detach", wtDir, headBefore]);

      let ranOnPrepared = false;
      const symSourceTx = await runAtomicLockedPublishTransaction({
        repoDir,
        createBranch: true,
        targetBranch: "ship/new-branch",
        expectedCurrentBranch: "main",
        expectedHeadSha: headBefore,
        expectedIndexTreeOid: plan.expectedIndexTreeOid,
        expectedTreeOid: plan.expectedTreeOid,
        filesToStage: plan.filesToStage,
        expectedCommitPaths: plan.expectedCommitPaths,
        onPrepared: () => {
          ranOnPrepared = true;
          return "commit";
        },
      });
      expect(symSourceTx).toMatchObject({ ok: false, stage: "symbolic_ref" });
      expect(ranOnPrepared).toBe(false);
      expect(runFixtureGit(["-C", repoDir, "symbolic-ref", "--no-recurse", "-q", "HEAD"]).toString("utf8").trim()).toBe(
        "refs/heads/main",
      );
      expect(runFixtureGit(["-C", repoDir, "symbolic-ref", "-q", "HEAD"]).toString("utf8").trim()).toBe(
        "refs/heads/real-main",
      );
      expect(() => runFixtureGit(["-C", repoDir, "rev-parse", "--verify", "refs/heads/ship/new-branch"])).toThrow();
      expect(runFixtureGit(["-C", bareDir, "for-each-ref"]).toString("utf8").trim()).toBe("");
      expect(runFixtureGit(["-C", repoDir, "write-tree"]).toString("utf8").trim()).toBe(plan.expectedIndexTreeOid);
    }

    // 7. Source branch OID drift on createBranch: true aborts inside prepare without creating targetBranch or swapping index
    {
      const { repoDir, plan, headBefore } = prepareLockedSetup({
        branch: "main",
        createNewBranch: false,
      });
      const movedMainCommit = runFixtureGit([
        "-C",
        repoDir,
        "commit-tree",
        `${headBefore}^{tree}`,
        "-p",
        headBefore,
        "-m",
        "concurrent commit on main",
      ])
        .toString("utf8")
        .trim();
      runFixtureGit(["-C", repoDir, "update-ref", "refs/heads/main", movedMainCommit, headBefore]);

      const driftedSourceTx = await runAtomicLockedPublishTransaction({
        repoDir,
        createBranch: true,
        targetBranch: "ship/new-branch",
        expectedCurrentBranch: "main",
        expectedHeadSha: headBefore,
        expectedIndexTreeOid: plan.expectedIndexTreeOid,
        expectedTreeOid: plan.expectedTreeOid,
        filesToStage: plan.filesToStage,
        expectedCommitPaths: plan.expectedCommitPaths,
        onPrepared: () => {
          const mainOid = runFixtureGit(["-C", repoDir, "rev-parse", "--verify", "refs/heads/main^{commit}"])
            .toString("utf8")
            .trim();
          expect(mainOid).toBe(movedMainCommit);
          return mainOid === headBefore ? "commit" : "abort";
        },
      });
      expect(driftedSourceTx).toMatchObject({ ok: true, decision: "abort" });
      expect(runFixtureGit(["-C", repoDir, "symbolic-ref", "--no-recurse", "-q", "HEAD"]).toString("utf8").trim()).toBe(
        "refs/heads/main",
      );
      expect(() => runFixtureGit(["-C", repoDir, "rev-parse", "--verify", "refs/heads/ship/new-branch"])).toThrow();
      expect(runFixtureGit(["-C", repoDir, "write-tree"]).toString("utf8").trim()).toBe(plan.expectedIndexTreeOid);
    }

    // 8. F1/F2 (R11/R12): createBranch: true across `files` (loose + packed) and `reftable` locks direct source ref against linked worktree + index against `git add`, then atomically swaps index on commit
    for (const backend of [
      { refFormat: "files", packRefs: false },
      { refFormat: "files", packRefs: true },
      { refFormat: "reftable", packRefs: false },
    ] as const) {
      const { repoDir, bareDir, plan, headBefore, verifiedTree } = prepareLockedSetup({
        branch: "main",
        createNewBranch: false,
        refFormat: backend.refFormat,
        packRefs: backend.packRefs,
      });
      const wtDir = mkdtempSync(join(tmpdir(), `ship-wt-${backend.refFormat}-`));
      tempDirs.push(wtDir);
      runFixtureGit(["-C", repoDir, "worktree", "add", "-q", "--detach", wtDir, headBefore]);
      const otherCommit = runFixtureGit([
        "-C",
        wtDir,
        "commit-tree",
        `${headBefore}^{tree}`,
        "-p",
        headBefore,
        "-m",
        "concurrent linked worktree commit",
      ])
        .toString("utf8")
        .trim();

      let sawWorktreeAdvanceBlocked = false;
      let sawPostCheckAddBlocked = false;
      let sawCheckoutBlocked = false;
      const createOkTx = await runAtomicLockedPublishTransaction({
        repoDir,
        createBranch: true,
        targetBranch: "ship/new-branch",
        expectedCurrentBranch: "main",
        expectedHeadSha: headBefore,
        expectedIndexTreeOid: plan.expectedIndexTreeOid,
        expectedTreeOid: plan.expectedTreeOid,
        filesToStage: plan.filesToStage,
        expectedCommitPaths: plan.expectedCommitPaths,
        onPrepared: ({ gitDir, refFormat, candidateTreeOid }) => {
          expect(refFormat).toBe(backend.refFormat);
          expect(candidateTreeOid).toBe(verifiedTree);
          expect(readFrozenIndexTree(repoDir, gitDir)).toBe(plan.expectedIndexTreeOid);
          const mainOid = runFixtureGit(["-C", repoDir, "rev-parse", "--verify", "refs/heads/main^{commit}"])
            .toString("utf8")
            .trim();
          expect(mainOid).toBe(headBefore);

          // Concurrent mutations AFTER checks are all blocked while locks are held
          expect(() =>
            runFixtureGit(["-C", wtDir, "update-ref", "refs/heads/main", otherCommit, headBefore]),
          ).toThrow();
          sawWorktreeAdvanceBlocked = true;

          writeRepoFile(repoDir, "a.ts", "export const a = 'staged-after-check';\n");
          expect(() => runFixtureGit(["-C", repoDir, "add", "a.ts"])).toThrow();
          sawPostCheckAddBlocked = true;

          expect(() => runFixtureGit(["-C", repoDir, "checkout", "-b", "other"])).toThrow();
          sawCheckoutBlocked = true;
          return "commit";
        },
      });
      expect(createOkTx.ok).toBe(true);
      if (!createOkTx.ok) throw new Error(createOkTx.stderr);
      const verifiedCommitSha = createOkTx.targetOid;
      expect(sawWorktreeAdvanceBlocked).toBe(true);
      expect(sawPostCheckAddBlocked).toBe(true);
      expect(sawCheckoutBlocked).toBe(true);
      expect(runFixtureGit(["-C", repoDir, "symbolic-ref", "--no-recurse", "-q", "HEAD"]).toString("utf8").trim()).toBe(
        "refs/heads/ship/new-branch",
      );
      expect(runFixtureGit(["-C", repoDir, "rev-parse", "refs/heads/ship/new-branch"]).toString("utf8").trim()).toBe(
        verifiedCommitSha,
      );
      expect(runFixtureGit(["-C", repoDir, "rev-parse", "refs/heads/main"]).toString("utf8").trim()).toBe(headBefore);
      expect(runFixtureGit(["-C", repoDir, "diff", "--cached", "--name-only"]).toString("utf8").trim()).toBe("");
      expect(runFixtureGit(["-C", repoDir, "write-tree"]).toString("utf8").trim()).toBe(verifiedTree);

      runFixtureGit(["-C", repoDir, "push", bareDir, `${verifiedCommitSha}^{commit}:refs/heads/ship/new-branch`]);
      expect(
        runFixtureGit(["-C", bareDir, "rev-parse", "refs/heads/ship/new-branch^{commit}"]).toString("utf8").trim(),
      ).toBe(verifiedCommitSha);
      expect(
        runFixtureGit(["-C", bareDir, "rev-parse", "refs/heads/ship/new-branch^{tree}"]).toString("utf8").trim(),
      ).toBe(verifiedTree);
    }
  }, 15000);

  it("preserves live split indexes and sharedindex files during inspection, abort, and commit in real Git (F1 R13)", async () => {
    const { repoDir, gitDir, headBefore, sharedBefore, plan, verifiedTree } = prepareLockedSetup({
      branch: "feat/demo",
      createNewBranch: true,
      splitIndex: true,
    });

    // Live index and original sharedindex.* backing file are readable right after inspection
    expect(runFixtureGit(["-C", repoDir, "ls-files"]).toString("utf8").trim()).toBe("a.ts");
    expect(runFixtureGit(["-C", repoDir, "write-tree"]).toString("utf8").trim()).toBe(plan.expectedIndexTreeOid);

    // Aborting inside ref transaction AFTER disposable `git add` ran must NOT prune live sharedindex.*
    const abortRes = await runAtomicLockedPublishTransaction({
      repoDir,
      createBranch: false,
      targetBranch: plan.targetBranch,
      expectedCurrentBranch: plan.expectedCurrentBranch,
      expectedHeadSha: headBefore,
      expectedIndexTreeOid: plan.expectedIndexTreeOid,
      expectedTreeOid: plan.expectedTreeOid,
      filesToStage: plan.filesToStage,
      expectedCommitPaths: plan.expectedCommitPaths,
      onPrepared: ({ candidateTreeOid }) => {
        expect(candidateTreeOid).toBe(verifiedTree);
        return "abort";
      },
    });
    expect(abortRes).toMatchObject({ ok: true, decision: "abort" });
    expect(existsSync(join(gitDir, "index.lock"))).toBe(false);
    expect(existsSync(join(gitDir, PUBLISH_RECOVERY_FILENAME))).toBe(false);
    expect(readdirSync(gitDir).filter((f) => f.startsWith("sharedindex.")).sort()).toEqual(sharedBefore);
    expect(runFixtureGit(["-C", repoDir, "rev-parse", "HEAD"]).toString("utf8").trim()).toBe(headBefore);
    expect(runFixtureGit(["-C", repoDir, "ls-files"]).toString("utf8").trim()).toBe("a.ts");
    expect(runFixtureGit(["-C", repoDir, "write-tree"]).toString("utf8").trim()).toBe(plan.expectedIndexTreeOid);
    expect(runFixtureGit(["-C", repoDir, "status", "--porcelain=v2"]).toString("utf8")).toContain("a.ts");

    // Committing on the split-index repo installs a self-contained index and keeps subsequent Git operations working
    const commitRes = await runAtomicLockedPublishTransaction({
      repoDir,
      createBranch: false,
      targetBranch: plan.targetBranch,
      expectedCurrentBranch: plan.expectedCurrentBranch,
      expectedHeadSha: headBefore,
      expectedIndexTreeOid: plan.expectedIndexTreeOid,
      expectedTreeOid: plan.expectedTreeOid,
      filesToStage: plan.filesToStage,
      expectedCommitPaths: plan.expectedCommitPaths,
    });
    expect(commitRes.ok).toBe(true);
    if (!commitRes.ok) throw new Error(commitRes.stderr);
    expect(runFixtureGit(["-C", repoDir, "rev-parse", "HEAD"]).toString("utf8").trim()).toBe(commitRes.targetOid);
    expect(runFixtureGit(["-C", repoDir, "diff", "--cached", "--name-only"]).toString("utf8").trim()).toBe("");
    expect(runFixtureGit(["-C", repoDir, "write-tree"]).toString("utf8").trim()).toBe(verifiedTree);

    writeRepoFile(repoDir, "b.ts", "export const b = 1;\n");
    runFixtureGit(["-C", repoDir, "add", "b.ts"]);
    runFixtureGit(["-C", repoDir, "commit", "-m", "track b.ts"]);
    expect(runFixtureGit(["-C", repoDir, "ls-files"]).toString("utf8").trim().split(/\r?\n/u)).toEqual(["a.ts", "b.ts"]);

    // Racy-git check: same-second, same-byte-length edit (-2s before wall clock) stays detected via copyIndexPreservingTimestamps
    const liveIdxPath = join(gitDir, "index");
    const liveIdxStat = lstatSync(liveIdxPath);
    const pastSec = Math.floor(liveIdxStat.mtimeMs / 1000) - 2;
    utimesSync(liveIdxPath, pastSec, pastSec);
    writeRepoFile(repoDir, "b.ts", "export const b = 2;\n");
    utimesSync(join(repoDir, "b.ts"), pastSec, pastSec);
    const racyHead = runFixtureGit(["-C", repoDir, "rev-parse", "HEAD"]).toString("utf8").trim();
    const racyInspected = inspectRealGitIndexAndStatus(repoDir, ["b.ts"]);
    const racyPlanRes = runPreflight(
      basePreflightInput({
        inspection: baseInspection({
          headSha: racyHead,
          branch: "feat/demo",
          changedFiles: racyInspected.changedFiles,
        }),
        includeFiles: ["b.ts"],
        directoryPaths: racyInspected.directoryPaths,
        trackedIndexPaths: racyInspected.trackedIndexPaths,
        stagedFiles: racyInspected.stagedFiles,
        candidateCommitPaths: racyInspected.candidateCommitPaths,
        candidateTreeOid: racyInspected.candidateTreeOid,
        indexTreeOid: racyInspected.indexTreeOid,
        hasInvalidUtf8Paths: racyInspected.hasInvalidUtf8Paths,
        fileFingerprints: racyInspected.fileFingerprints,
      }),
    );
    expect(racyPlanRes.ok).toBe(true);
    const racyPlan = racyPlanRes.plan!;
    expect(racyPlan.expectedCommitPaths).toEqual(["b.ts"]);
    const racyTxRes = await runAtomicLockedPublishTransaction({
      repoDir,
      createBranch: false,
      targetBranch: racyPlan.targetBranch,
      expectedCurrentBranch: racyPlan.expectedCurrentBranch,
      expectedHeadSha: racyHead,
      expectedIndexTreeOid: racyPlan.expectedIndexTreeOid,
      expectedTreeOid: racyPlan.expectedTreeOid,
      filesToStage: racyPlan.filesToStage,
      expectedCommitPaths: racyPlan.expectedCommitPaths,
    });
    expect(racyTxRes).toMatchObject({ ok: true, decision: "commit" });
    if (!racyTxRes.ok) throw new Error(racyTxRes.stderr);
    expect(runFixtureGit(["-C", repoDir, "show", `${racyTxRes.targetOid}:b.ts`]).toString("utf8")).toBe(
      "export const b = 2;\n",
    );
  }, 15000);

  it("retains index.lock and recovery journal at the rename boundary and completes or safely rolls back partial commits (F2 R13)", async () => {
    // 1. Finish-install and rollback across `!createBranch`, `createBranch` (`files` + `reftable`), and `splitIndex: true`
    const matrix = [
      { branch: "feat/demo", createBranch: false, refFormat: "files" as const, splitIndex: false },
      { branch: "main", createBranch: true, refFormat: "files" as const, splitIndex: false },
      { branch: "main", createBranch: true, refFormat: "reftable" as const, splitIndex: false },
      { branch: "feat/demo", createBranch: false, refFormat: "files" as const, splitIndex: true },
    ] as const;

    for (const cfg of matrix) {
      for (const recoveryMode of ["finish", "rollback"] as const) {
        const { repoDir, gitDir, headBefore, sharedBefore, plan, verifiedTree } = prepareLockedSetup({
          branch: cfg.branch,
          createNewBranch: !cfg.createBranch,
          refFormat: cfg.refFormat,
          splitIndex: cfg.splitIndex,
        });
        const targetBranch = cfg.createBranch ? "ship/new-branch" : plan.targetBranch;
        const failRes = await runAtomicLockedPublishTransaction({
          repoDir,
          createBranch: cfg.createBranch,
          targetBranch,
          expectedCurrentBranch: cfg.branch,
          expectedHeadSha: headBefore,
          expectedIndexTreeOid: plan.expectedIndexTreeOid,
          expectedTreeOid: plan.expectedTreeOid,
          filesToStage: plan.filesToStage,
          expectedCommitPaths: plan.expectedCommitPaths,
          onBeforeIndexRename: () => {
            throw new Error("simulated crash between ref commit and index rename");
          },
        });
        expect(failRes).toMatchObject({ ok: false, stage: "index_install", recoveryPending: true });
        if (failRes.ok) throw new Error("expected index_install failure");
        const targetOid = failRes.targetOid!;
        expect(targetOid).toMatch(/^[0-9a-f]{40}$/u);

        // Both index.lock and recovery journal are retained, concurrent `git add` and new publish fail closed
        expect(existsSync(join(gitDir, "index.lock"))).toBe(true);
        expect(existsSync(join(gitDir, PUBLISH_RECOVERY_FILENAME))).toBe(true);
        expect(runFixtureGit(["-C", repoDir, "rev-parse", "HEAD"]).toString("utf8").trim()).toBe(targetOid);
        expect(runFixtureGit(["-C", repoDir, "symbolic-ref", "--no-recurse", "-q", "HEAD"]).toString("utf8").trim()).toBe(
          `refs/heads/${targetBranch}`,
        );
        expect(readFrozenIndexTree(repoDir, gitDir)).toBe(plan.expectedIndexTreeOid);
        expect(() => runFixtureGit(["-C", repoDir, "add", "a.ts"])).toThrow();

        const blockedRetry = await runAtomicLockedPublishTransaction({
          repoDir,
          createBranch: cfg.createBranch,
          targetBranch,
          expectedCurrentBranch: cfg.branch,
          expectedHeadSha: headBefore,
          expectedIndexTreeOid: plan.expectedIndexTreeOid,
          expectedTreeOid: plan.expectedTreeOid,
          filesToStage: plan.filesToStage,
          expectedCommitPaths: plan.expectedCommitPaths,
        });
        expect(blockedRetry).toMatchObject({ ok: false, stage: "pending_recovery", recoveryPending: true });

        if (recoveryMode === "finish") {
          const fin = await recoverPendingPublishTransaction(repoDir, "finish");
          expect(fin).toEqual({ ok: true, action: "installed_prepared_index", headSha: targetOid });
          expect(existsSync(join(gitDir, "index.lock"))).toBe(false);
          expect(existsSync(join(gitDir, PUBLISH_RECOVERY_FILENAME))).toBe(false);
          expect(runFixtureGit(["-C", repoDir, "rev-parse", "HEAD"]).toString("utf8").trim()).toBe(targetOid);
          expect(runFixtureGit(["-C", repoDir, "diff", "--cached", "--name-only"]).toString("utf8").trim()).toBe("");
          expect(runFixtureGit(["-C", repoDir, "write-tree"]).toString("utf8").trim()).toBe(verifiedTree);
          expect(runFixtureGit(["-C", repoDir, "ls-files"]).toString("utf8").trim()).toBe("a.ts");
        } else {
          const rb = await recoverPendingPublishTransaction(repoDir, "rollback");
          expect(rb).toEqual(
            cfg.createBranch
              ? { ok: true, action: "rolled_back", headSha: headBefore, retainedTargetBranch: targetBranch }
              : { ok: true, action: "rolled_back", headSha: headBefore },
          );
          expect(existsSync(join(gitDir, "index.lock"))).toBe(false);
          expect(existsSync(join(gitDir, PUBLISH_RECOVERY_FILENAME))).toBe(false);
          expect(
            runFixtureGit(["-C", repoDir, "symbolic-ref", "--no-recurse", "-q", "HEAD"]).toString("utf8").trim(),
          ).toBe(`refs/heads/${cfg.branch}`);
          expect(runFixtureGit(["-C", repoDir, "rev-parse", "HEAD"]).toString("utf8").trim()).toBe(headBefore);
          if (cfg.createBranch) {
            expect(runFixtureGit(["-C", repoDir, "rev-parse", `refs/heads/${targetBranch}`]).toString("utf8").trim()).toBe(
              targetOid,
            );
          }
          expect(readdirSync(gitDir).filter((f) => f.startsWith("sharedindex.")).sort()).toEqual(sharedBefore);
          expect(runFixtureGit(["-C", repoDir, "ls-files"]).toString("utf8").trim()).toBe("a.ts");
          expect(runFixtureGit(["-C", repoDir, "write-tree"]).toString("utf8").trim()).toBe(plan.expectedIndexTreeOid);
        }
      }
    }

    // 2. F2 (R14): Resumable createBranch rollback across `files` and `reftable` retains targetBranch when checked out in a linked worktree
    for (const refFormat of ["files", "reftable"] as const) {
      const { repoDir, gitDir, headBefore, plan } = prepareLockedSetup({
        branch: "main",
        createNewBranch: false,
        refFormat,
      });
      const failRes = await runAtomicLockedPublishTransaction({
        repoDir,
        createBranch: true,
        targetBranch: "ship/new-branch",
        expectedCurrentBranch: "main",
        expectedHeadSha: headBefore,
        expectedIndexTreeOid: plan.expectedIndexTreeOid,
        expectedTreeOid: plan.expectedTreeOid,
        filesToStage: plan.filesToStage,
        expectedCommitPaths: plan.expectedCommitPaths,
        onBeforeIndexRename: () => {
          throw new Error("crash before rename");
        },
      });
      expect(failRes).toMatchObject({ ok: false, stage: "index_install", recoveryPending: true });
      if (failRes.ok) throw new Error("expected index_install failure");
      const targetOid = failRes.targetOid!;

      const interruptedRb = await recoverPendingPublishTransaction(repoDir, "rollback", {
        onAfterRollbackHeadRestore: () => {
          throw new Error("crash after HEAD restore before unlinking index.lock/journal");
        },
      });
      expect(interruptedRb).toMatchObject({ ok: false, reason: "tx_failed" });
      expect(runFixtureGit(["-C", repoDir, "symbolic-ref", "--no-recurse", "-q", "HEAD"]).toString("utf8").trim()).toBe(
        "refs/heads/main",
      );
      expect(runFixtureGit(["-C", repoDir, "rev-parse", "refs/heads/ship/new-branch"]).toString("utf8").trim()).toBe(
        targetOid,
      );
      expect(existsSync(join(gitDir, "index.lock"))).toBe(true);
      expect(existsSync(join(gitDir, PUBLISH_RECOVERY_FILENAME))).toBe(true);
      // Finishing mid-rollback fails closed without deleting locks
      expect(await recoverPendingPublishTransaction(repoDir, "finish")).toMatchObject({ ok: false, reason: "ref_drift" });

      // Another linked worktree checks out `ship/new-branch` after HEAD restore; resumed rollback must NOT orphan it
      const wtDir = mkdtempSync(join(tmpdir(), `ship-rb-wt-${refFormat}-`));
      tempDirs.push(wtDir);
      runFixtureGit(["-C", repoDir, "worktree", "add", "-q", wtDir, "ship/new-branch"]);

      const resumedRb = await recoverPendingPublishTransaction(repoDir, "rollback");
      expect(resumedRb).toEqual({
        ok: true,
        action: "rolled_back",
        headSha: headBefore,
        retainedTargetBranch: "ship/new-branch",
      });
      expect(existsSync(join(gitDir, "index.lock"))).toBe(false);
      expect(existsSync(join(gitDir, PUBLISH_RECOVERY_FILENAME))).toBe(false);
      expect(runFixtureGit(["-C", repoDir, "symbolic-ref", "--no-recurse", "-q", "HEAD"]).toString("utf8").trim()).toBe(
        "refs/heads/main",
      );
      expect(runFixtureGit(["-C", repoDir, "write-tree"]).toString("utf8").trim()).toBe(plan.expectedIndexTreeOid);
      expect(runFixtureGit(["-C", wtDir, "symbolic-ref", "--no-recurse", "-q", "HEAD"]).toString("utf8").trim()).toBe(
        "refs/heads/ship/new-branch",
      );
      expect(runFixtureGit(["-C", wtDir, "rev-parse", "HEAD"]).toString("utf8").trim()).toBe(targetOid);
      expect(runFixtureGit(["-C", wtDir, "status", "--porcelain"]).toString("utf8").trim()).toBe("");
    }
  }, 15000);

  it("handles stale post-rename journals, uncommitted partial state, and fails closed on tampered recovery inputs (F2 R13)", async () => {
    // 1. Stale recovery journal after rename succeeded: rollback fails closed, finish cleans up
    {
      const { repoDir, gitDir, headBefore, plan, verifiedTree } = prepareLockedSetup({
        branch: "feat/demo",
        createNewBranch: true,
      });
      const failRes = await runAtomicLockedPublishTransaction({
        repoDir,
        createBranch: false,
        targetBranch: plan.targetBranch,
        expectedCurrentBranch: plan.expectedCurrentBranch,
        expectedHeadSha: headBefore,
        expectedIndexTreeOid: plan.expectedIndexTreeOid,
        expectedTreeOid: plan.expectedTreeOid,
        filesToStage: plan.filesToStage,
        expectedCommitPaths: plan.expectedCommitPaths,
        onBeforeIndexRename: ({ indexLockPath, liveIndexPath }) => {
          renameSync(indexLockPath, liveIndexPath);
          throw new Error("crash after renameSync before unlinking recovery journal");
        },
      });
      expect(failRes).toMatchObject({ ok: false, stage: "index_install", recoveryPending: true });
      if (failRes.ok) throw new Error("expected index_install failure");
      expect(existsSync(join(gitDir, "index.lock"))).toBe(false);
      expect(existsSync(join(gitDir, PUBLISH_RECOVERY_FILENAME))).toBe(true);

      expect(await recoverPendingPublishTransaction(repoDir, "rollback")).toMatchObject({
        ok: false,
        reason: "invalid_index_lock",
      });
      expect(existsSync(join(gitDir, PUBLISH_RECOVERY_FILENAME))).toBe(true);

      expect(await recoverPendingPublishTransaction(repoDir, "finish")).toEqual({
        ok: true,
        action: "already_installed",
        headSha: failRes.targetOid!,
      });
      expect(existsSync(join(gitDir, PUBLISH_RECOVERY_FILENAME))).toBe(false);
      expect(runFixtureGit(["-C", repoDir, "write-tree"]).toString("utf8").trim()).toBe(verifiedTree);
    }

    // 2. Uncommitted partial state (index.lock + journal exist while refs never moved): finish refuses, rollback cleans up
    {
      const { repoDir, gitDir, headBefore, plan, verifiedTree } = prepareLockedSetup({
        branch: "main",
        createNewBranch: false,
      });
      const uncommittedWorkDir = mkdtempSync(join(tmpdir(), "ship-uncomm-"));
      tempDirs.push(uncommittedWorkDir);
      const dispIdx = join(uncommittedWorkDir, "index");
      copyIndexPreservingTimestamps(join(gitDir, "index"), dispIdx);
      runDisposableIndexGit(["--literal-pathspecs", "-C", repoDir, "add", "--", ...plan.filesToStage], dispIdx, {
        cwd: repoDir,
      });
      runDisposableIndexGit(["-C", repoDir, "update-index", "--no-split-index"], dispIdx, { cwd: repoDir });
      expect(
        runDisposableIndexGit(["-C", repoDir, "write-tree"], dispIdx, { cwd: repoDir }).toString("utf8").trim(),
      ).toBe(verifiedTree);
      const stagedBytes = readFileSync(dispIdx);
      const indexLockPath = join(gitDir, "index.lock");
      writeFileAtomically(indexLockPath, gitDir, stagedBytes);
      const targetOid = runFixtureGit([
        "-C",
        repoDir,
        "commit-tree",
        verifiedTree,
        "-p",
        headBefore,
        "-m",
        "uncommitted partial",
      ])
        .toString("utf8")
        .trim();
      const recoveryPath = join(gitDir, PUBLISH_RECOVERY_FILENAME);
      writeFileAtomically(
        recoveryPath,
        gitDir,
        Buffer.from(
          `${JSON.stringify({
            version: 1,
            createBranch: true,
            expectedCurrentBranch: "main",
            targetBranch: "ship/new-branch",
            expectedHeadSha: headBefore,
            targetOid,
            expectedIndexTreeOid: plan.expectedIndexTreeOid,
            expectedTargetTreeOid: verifiedTree,
            preparedIndexSha256: sha256FileNoFollow(indexLockPath),
          })}\n`,
          "utf8",
        ),
      );

      expect(await recoverPendingPublishTransaction(repoDir, "finish")).toMatchObject({
        ok: false,
        reason: "ref_not_committed",
      });
      expect(existsSync(indexLockPath)).toBe(true);
      expect(existsSync(recoveryPath)).toBe(true);

      expect(await recoverPendingPublishTransaction(repoDir, "rollback")).toEqual({
        ok: true,
        action: "cleaned_uncommitted",
        headSha: headBefore,
      });
      expect(existsSync(indexLockPath)).toBe(false);
      expect(existsSync(recoveryPath)).toBe(false);

      // Stale uncommitted journal without index.lock (crash after index.lock unlink) is also safely cleaned on rollback
      writeFileAtomically(
        recoveryPath,
        gitDir,
        Buffer.from(
          `${JSON.stringify({
            version: 1,
            createBranch: true,
            expectedCurrentBranch: "main",
            targetBranch: "ship/new-branch",
            expectedHeadSha: headBefore,
            targetOid,
            expectedIndexTreeOid: plan.expectedIndexTreeOid,
            expectedTargetTreeOid: verifiedTree,
            preparedIndexSha256: sha256FileNoFollow(join(gitDir, "index")) ?? "0".repeat(64),
          })}\n`,
          "utf8",
        ),
      );
      expect(await recoverPendingPublishTransaction(repoDir, "rollback")).toEqual({
        ok: true,
        action: "cleaned_uncommitted",
        headSha: headBefore,
      });
      expect(existsSync(recoveryPath)).toBe(false);
      expect(runFixtureGit(["-C", repoDir, "rev-parse", "HEAD"]).toString("utf8").trim()).toBe(headBefore);
      expect(runFixtureGit(["-C", repoDir, "write-tree"]).toString("utf8").trim()).toBe(plan.expectedIndexTreeOid);
    }

    // 3. Tampered index.lock, ref drift, and symlink recovery record fail closed without deleting index.lock or mutating refs
    {
      const { repoDir, gitDir, headBefore, plan } = prepareLockedSetup({
        branch: "feat/demo",
        createNewBranch: true,
      });
      const failRes = await runAtomicLockedPublishTransaction({
        repoDir,
        createBranch: false,
        targetBranch: plan.targetBranch,
        expectedCurrentBranch: plan.expectedCurrentBranch,
        expectedHeadSha: headBefore,
        expectedIndexTreeOid: plan.expectedIndexTreeOid,
        expectedTreeOid: plan.expectedTreeOid,
        filesToStage: plan.filesToStage,
        expectedCommitPaths: plan.expectedCommitPaths,
        onBeforeIndexRename: () => {
          throw new Error("crash before rename");
        },
      });
      if (failRes.ok) throw new Error("expected index_install failure");
      const targetOid = failRes.targetOid!;
      const indexLockPath = join(gitDir, "index.lock");
      const recoveryPath = join(gitDir, PUBLISH_RECOVERY_FILENAME);
      const originalLockBytes = readFileSync(indexLockPath);

      // 3a. Tampered index.lock bytes
      writeFileSync(indexLockPath, Buffer.concat([originalLockBytes, Buffer.from([0x00])]));
      expect(await recoverPendingPublishTransaction(repoDir, "finish")).toMatchObject({
        ok: false,
        reason: "invalid_index_lock",
      });
      expect(await recoverPendingPublishTransaction(repoDir, "rollback")).toMatchObject({
        ok: false,
        reason: "invalid_index_lock",
      });
      expect(existsSync(indexLockPath)).toBe(true);
      expect(existsSync(recoveryPath)).toBe(true);
      expect(runFixtureGit(["-C", repoDir, "rev-parse", "HEAD"]).toString("utf8").trim()).toBe(targetOid);

      // Restore valid index.lock, then test 3b. Live index drift
      writeFileSync(indexLockPath, originalLockBytes);
      const liveIdxPath = join(gitDir, "index");
      const originalLiveIdxBytes = readFileSync(liveIdxPath);
      const driftedLiveDir = mkdtempSync(join(tmpdir(), "ship-live-drift-"));
      tempDirs.push(driftedLiveDir);
      const driftedLiveIdx = join(driftedLiveDir, "index");
      copyIndexPreservingTimestamps(liveIdxPath, driftedLiveIdx);
      writeRepoFile(repoDir, "extra-drift.ts", "export const d = 1;\n");
      runDisposableIndexGit(["-C", repoDir, "add", "--", "extra-drift.ts"], driftedLiveIdx, { cwd: repoDir });
      writeFileSync(liveIdxPath, readFileSync(driftedLiveIdx));
      expect(await recoverPendingPublishTransaction(repoDir, "finish")).toMatchObject({
        ok: false,
        reason: "index_drift",
      });
      expect(await recoverPendingPublishTransaction(repoDir, "rollback")).toMatchObject({
        ok: false,
        reason: "index_drift",
      });
      expect(existsSync(indexLockPath)).toBe(true);
      expect(existsSync(recoveryPath)).toBe(true);
      writeFileSync(liveIdxPath, originalLiveIdxBytes);

      // 3c. Ref drift
      const externalCommit = runFixtureGit([
        "-C",
        repoDir,
        "commit-tree",
        `${targetOid}^{tree}`,
        "-p",
        targetOid,
        "-m",
        "external drift",
      ])
        .toString("utf8")
        .trim();
      runFixtureGit(["-C", repoDir, "update-ref", "refs/heads/feat/demo", externalCommit, targetOid]);
      expect(await recoverPendingPublishTransaction(repoDir, "finish")).toMatchObject({
        ok: false,
        reason: "ref_drift",
      });
      expect(await recoverPendingPublishTransaction(repoDir, "rollback")).toMatchObject({
        ok: false,
        reason: "ref_drift",
      });
      expect(existsSync(indexLockPath)).toBe(true);
      expect(existsSync(recoveryPath)).toBe(true);
      expect(runFixtureGit(["-C", repoDir, "rev-parse", "HEAD"]).toString("utf8").trim()).toBe(externalCommit);

      // 3d. Symlinked recovery record is rejected without reading target or deleting locks
      const targetJsonPath = join(gitDir, "real-rec.json");
      renameSync(recoveryPath, targetJsonPath);
      symlinkSync(targetJsonPath, recoveryPath);
      expect(await recoverPendingPublishTransaction(repoDir, "finish")).toMatchObject({
        ok: false,
        reason: "invalid_record",
      });
      expect(await recoverPendingPublishTransaction(repoDir, "rollback")).toMatchObject({
        ok: false,
        reason: "invalid_record",
      });
      expect(existsSync(indexLockPath)).toBe(true);
    }
  });

  it("locks index install against target-ref drift, enforces dir fsync durability, and preserves index.lock mtime for racy edits (F1, F3, F4 R14)", async () => {
    // 1. F1 (R14): Advancing target ref from a linked worktree before rename fails closed with index.lock + journal retained,
    //    and a concurrent update-ref during locked rename is blocked across `files` and `reftable`
    for (const cfg of [
      { branch: "feat/demo", createBranch: false, refFormat: "files" as const },
      { branch: "main", createBranch: true, refFormat: "reftable" as const },
    ] as const) {
      const { repoDir, gitDir, headBefore, plan } = prepareLockedSetup({
        branch: cfg.branch,
        createNewBranch: !cfg.createBranch,
        refFormat: cfg.refFormat,
      });
      const targetBranch = cfg.createBranch ? "ship/new-branch" : plan.targetBranch;
      const wtDir = mkdtempSync(join(tmpdir(), `ship-drift-wt-${cfg.refFormat}-`));
      tempDirs.push(wtDir);
      runFixtureGit(["-C", repoDir, "worktree", "add", "-q", "--detach", wtDir, headBefore]);

      let externalCommit = "";
      const driftRes = await runAtomicLockedPublishTransaction({
        repoDir,
        createBranch: cfg.createBranch,
        targetBranch,
        expectedCurrentBranch: cfg.branch,
        expectedHeadSha: headBefore,
        expectedIndexTreeOid: plan.expectedIndexTreeOid,
        expectedTreeOid: plan.expectedTreeOid,
        filesToStage: plan.filesToStage,
        expectedCommitPaths: plan.expectedCommitPaths,
        onBeforeIndexRename: ({ targetOid }) => {
          externalCommit = runFixtureGit([
            "-C",
            wtDir,
            "commit-tree",
            `${targetOid}^{tree}`,
            "-p",
            targetOid,
            "-m",
            "linked worktree advance before rename",
          ])
            .toString("utf8")
            .trim();
          runFixtureGit(["-C", wtDir, "update-ref", `refs/heads/${targetBranch}`, externalCommit, targetOid]);
        },
      });
      expect(driftRes).toMatchObject({ ok: false, stage: "index_install", recoveryPending: true });
      expect(runFixtureGit(["-C", repoDir, "rev-parse", "HEAD"]).toString("utf8").trim()).toBe(externalCommit);
      expect(readFrozenIndexTree(repoDir, gitDir)).toBe(plan.expectedIndexTreeOid);
      expect(existsSync(join(gitDir, "index.lock"))).toBe(true);
      expect(existsSync(join(gitDir, PUBLISH_RECOVERY_FILENAME))).toBe(true);
      expect(await recoverPendingPublishTransaction(repoDir, "finish")).toMatchObject({ ok: false, reason: "ref_drift" });
      expect(await recoverPendingPublishTransaction(repoDir, "rollback")).toMatchObject({ ok: false, reason: "ref_drift" });
      expect(existsSync(join(gitDir, "index.lock"))).toBe(true);
      expect(existsSync(join(gitDir, PUBLISH_RECOVERY_FILENAME))).toBe(true);
    }

    {
      const { repoDir, headBefore, plan, verifiedTree } = prepareLockedSetup({
        branch: "feat/demo",
        createNewBranch: true,
      });
      const wtDir = mkdtempSync(join(tmpdir(), "ship-rename-lock-wt-"));
      tempDirs.push(wtDir);
      runFixtureGit(["-C", repoDir, "worktree", "add", "-q", "--detach", wtDir, headBefore]);
      let concurrentAdvanceBlocked = false;
      const lockedRenameRes = await runAtomicLockedPublishTransaction({
        repoDir,
        createBranch: false,
        targetBranch: plan.targetBranch,
        expectedCurrentBranch: plan.expectedCurrentBranch,
        expectedHeadSha: headBefore,
        expectedIndexTreeOid: plan.expectedIndexTreeOid,
        expectedTreeOid: plan.expectedTreeOid,
        filesToStage: plan.filesToStage,
        expectedCommitPaths: plan.expectedCommitPaths,
        onBeforeFinishRenameCommit: () => {
          const curTarget = runFixtureGit(["-C", repoDir, "rev-parse", "HEAD"]).toString("utf8").trim();
          const competing = runFixtureGit([
            "-C",
            wtDir,
            "commit-tree",
            `${curTarget}^{tree}`,
            "-p",
            curTarget,
            "-m",
            "competing linked worktree update during rename lock",
          ])
            .toString("utf8")
            .trim();
          expect(() =>
            runFixtureGit(["-C", wtDir, "update-ref", `refs/heads/${plan.targetBranch}`, competing, curTarget]),
          ).toThrow();
          concurrentAdvanceBlocked = true;
        },
      });
      expect(lockedRenameRes).toMatchObject({ ok: true, decision: "commit" });
      expect(concurrentAdvanceBlocked).toBe(true);
      expect(runFixtureGit(["-C", repoDir, "write-tree"]).toString("utf8").trim()).toBe(verifiedTree);
    }

    // 2. F3 (R14): Directory fsync EIO aborts cleanly before commit\0 on journal sync and retains journal on post-rename sync
    for (const createBranch of [false, true] as const) {
      const { repoDir, gitDir, headBefore, plan } = prepareLockedSetup({
        branch: createBranch ? "main" : "feat/demo",
        createNewBranch: !createBranch,
      });
      const eioBeforeCommitRes = await runAtomicLockedPublishTransaction({
        repoDir,
        createBranch,
        targetBranch: createBranch ? "ship/new-branch" : plan.targetBranch,
        expectedCurrentBranch: createBranch ? "main" : plan.expectedCurrentBranch,
        expectedHeadSha: headBefore,
        expectedIndexTreeOid: plan.expectedIndexTreeOid,
        expectedTreeOid: plan.expectedTreeOid,
        filesToStage: plan.filesToStage,
        expectedCommitPaths: plan.expectedCommitPaths,
        fsyncDirectory: () => {
          const err = new Error("EIO: dir fsync failed before commit") as NodeJS.ErrnoException;
          err.code = "EIO";
          throw err;
        },
      });
      expect(eioBeforeCommitRes).toMatchObject({ ok: false, stage: "journal_sync" });
      expect(eioBeforeCommitRes.ok ? "" : eioBeforeCommitRes.stderr).toContain("EIO");
      expect(runFixtureGit(["-C", repoDir, "rev-parse", "HEAD"]).toString("utf8").trim()).toBe(headBefore);
      expect(runFixtureGit(["-C", repoDir, "symbolic-ref", "--no-recurse", "-q", "HEAD"]).toString("utf8").trim()).toBe(
        createBranch ? "refs/heads/main" : "refs/heads/feat/demo",
      );
      if (createBranch) {
        expect(() => runFixtureGit(["-C", repoDir, "rev-parse", "--verify", "refs/heads/ship/new-branch"])).toThrow();
      }
      expect(readFrozenIndexTree(repoDir, gitDir)).toBe(plan.expectedIndexTreeOid);
      expect(existsSync(join(gitDir, "index.lock"))).toBe(false);
      expect(existsSync(join(gitDir, PUBLISH_RECOVERY_FILENAME))).toBe(false);
    }

    {
      const { repoDir, gitDir, headBefore, plan, verifiedTree } = prepareLockedSetup({
        branch: "feat/demo",
        createNewBranch: true,
      });
      let fsyncCallCount = 0;
      const postRenameEioRes = await runAtomicLockedPublishTransaction({
        repoDir,
        createBranch: false,
        targetBranch: plan.targetBranch,
        expectedCurrentBranch: plan.expectedCurrentBranch,
        expectedHeadSha: headBefore,
        expectedIndexTreeOid: plan.expectedIndexTreeOid,
        expectedTreeOid: plan.expectedTreeOid,
        filesToStage: plan.filesToStage,
        expectedCommitPaths: plan.expectedCommitPaths,
        fsyncDirectory: (dirPath) => {
          fsyncCallCount += 1;
          if (fsyncCallCount === 2) {
            const err = new Error("EIO: dir fsync failed after rename") as NodeJS.ErrnoException;
            err.code = "EIO";
            throw err;
          }
          defaultFsyncDirectory(dirPath);
        },
      });
      expect(postRenameEioRes).toMatchObject({ ok: false, stage: "index_install", recoveryPending: true });
      if (postRenameEioRes.ok) throw new Error("expected index_install failure on post-rename EIO");
      expect(postRenameEioRes.stderr).toContain("EIO");
      expect(existsSync(join(gitDir, "index.lock"))).toBe(false);
      expect(existsSync(join(gitDir, PUBLISH_RECOVERY_FILENAME))).toBe(true);
      expect(runFixtureGit(["-C", repoDir, "write-tree"]).toString("utf8").trim()).toBe(verifiedTree);

      // Recovery refuses to unlink journal while dir fsync still fails, then completes cleanly once fsync recovers
      const retryFail = await recoverPendingPublishTransaction(repoDir, "finish", {
        fsyncDirectory: () => {
          const err = new Error("EIO: persistent dir fsync failure") as NodeJS.ErrnoException;
          err.code = "EIO";
          throw err;
        },
      });
      expect(retryFail).toMatchObject({ ok: false, reason: "dir_sync_failed" });
      expect(existsSync(join(gitDir, PUBLISH_RECOVERY_FILENAME))).toBe(true);

      const retryOk = await recoverPendingPublishTransaction(repoDir, "finish");
      expect(retryOk).toEqual({ ok: true, action: "already_installed", headSha: postRenameEioRes.targetOid! });
      expect(existsSync(join(gitDir, PUBLISH_RECOVERY_FILENAME))).toBe(false);
    }

    // 3. F4 (R14): Prepared index timestamp is preserved on `index.lock` (`futimesSync`) across both normal commit and finish recovery
    for (const viaFinishRecovery of [false, true] as const) {
      const { repoDir, gitDir, headBefore, plan } = prepareLockedSetup({
        branch: "feat/demo",
        createNewBranch: true,
      });
      const pastSec = Math.floor(Date.now() / 1000) - 5;
      const racyFilePath = join(repoDir, "a.ts");
      const racyRes = await runAtomicLockedPublishTransaction({
        repoDir,
        createBranch: false,
        targetBranch: plan.targetBranch,
        expectedCurrentBranch: plan.expectedCurrentBranch,
        expectedHeadSha: headBefore,
        expectedIndexTreeOid: plan.expectedIndexTreeOid,
        expectedTreeOid: plan.expectedTreeOid,
        filesToStage: plan.filesToStage,
        expectedCommitPaths: plan.expectedCommitPaths,
        onBeforePopulateIndexLock: ({ disposableIdxPath }) => {
          utimesSync(disposableIdxPath, pastSec, pastSec);
          // Same-second, exact same 20-byte length post-stage edit at `pastSec`
          writeFileSync(racyFilePath, "export const a = 3;\n", "utf8");
          utimesSync(racyFilePath, pastSec, pastSec);
          expect(
            runDisposableIndexGit(["-C", repoDir, "diff", "--name-only"], disposableIdxPath, { cwd: repoDir })
              .toString("utf8")
              .trim(),
          ).toBe("a.ts");
        },
        ...(viaFinishRecovery
          ? {
              onBeforeIndexRename: () => {
                throw new Error("crash before rename under racy timestamp");
              },
            }
          : {}),
      });

      let targetOid: string;
      if (viaFinishRecovery) {
        expect(racyRes).toMatchObject({ ok: false, stage: "index_install", recoveryPending: true });
        if (racyRes.ok) throw new Error("expected index_install failure");
        targetOid = racyRes.targetOid!;
        const finRes = await recoverPendingPublishTransaction(repoDir, "finish");
        expect(finRes).toEqual({ ok: true, action: "installed_prepared_index", headSha: targetOid });
      } else {
        expect(racyRes).toMatchObject({ ok: true, decision: "commit" });
        if (!racyRes.ok) throw new Error(racyRes.stderr);
        targetOid = racyRes.targetOid;
      }

      expect(Math.floor(lstatSync(join(gitDir, "index")).mtimeMs / 1000)).toBe(pastSec);
      expect(runFixtureGit(["-C", repoDir, "show", `${targetOid}:a.ts`]).toString("utf8")).toBe("export const a = 2;\n");
      expect(runFixtureGit(["-C", repoDir, "diff", "--name-only"]).toString("utf8").trim()).toBe("a.ts");
      expect(runFixtureGit(["-C", repoDir, "status", "--porcelain"]).toString("utf8").trim()).toBe("M a.ts");
    }
  }, 15000);
});

describe("runShipPublish orchestration & security invariants", () => {
  function makeDeps(
    store: ShipStore,
    overrides: Partial<ShipPublishDeps> = {},
  ): {
    deps: ShipPublishDeps;
    publishCalls: PublishChangesInput[];
    requests: PluginInteractionRequest[];
  } {
    const publishCalls: PublishChangesInput[] = [];
    const requests: PluginInteractionRequest[] = [];
    const deps: ShipPublishDeps = {
      inspectPublishContext: async () => baseContext(),
      publishChanges: async (input) => {
        publishCalls.push(input);
        const willCommit = input.expectedCommitPaths.length > 0;
        return defaultPublishOutput({
          branch: input.targetBranch,
          headSha: willCommit ? "b".repeat(input.expectedHeadSha.length) : input.expectedHeadSha,
          committed: willCommit,
          committedTreeOid: input.expectedTreeOid,
          pushed: true,
          prCreated: input.createPr,
          prNumber: input.createPr ? 99 : null,
          prUrl: input.createPr ? `https://github.com/${input.repoSlug}/pull/99` : null,
        });
      },
      requestInput: async (req) => {
        requests.push(req);
        return { outcome: "cancelled", reason: "user" };
      },
      store,
      computePins: async () => ({ ok: true, pins: { "git:config": "pin-default" }, error: null }),
      verifyPins: async () => ({ ok: true, driftedKey: null, reason: null }),
      scanOutboundForLocalSecrets: async () => ({ ok: true, matchedSource: null }),
      ...overrides,
    };
    return { deps, publishCalls, requests };
  }

  it("re-inspects context when preflight resolves a different base branch and fails closed on persistent mismatch (S3)", async () => {
    const store = createTestStore();

    // Open PR targets "release", but caller requests a new branch (so preflight resolves base="main")
    const seenInputs: Array<{ baseBranch?: string; requestedBranch?: string }> = [];
    const reinspectSetup = makeDeps(store, {
      inspectPublishContext: async ({ baseBranch, requestedBranch }) => {
        seenInputs.push({ baseBranch, requestedBranch });
        if (baseBranch !== "main") {
          return baseContext({
            inspection: baseInspection({ branch: "feat/demo", changedFiles: [] }),
            existingPr: baseExistingPr({ baseRefName: "release" }),
            inspectedBaseBranch: "release",
            aheadCount: 0,
            commitSubjects: ["Old release subject"],
            fileFingerprints: {},
          });
        }
        return baseContext({
          inspection: baseInspection({ branch: "feat/demo", changedFiles: ["src/rebased.ts"] }),
          existingPr: baseExistingPr({ baseRefName: "release" }),
          inspectedBaseBranch: "main",
          aheadCount: 2,
          commitSubjects: ["Add change against main"],
          fileFingerprints: fingerprintsFor(["src/rebased.ts"]),
        });
      },
    });

    const reinspectRes = await runShipPublish(
      { hostId: "host_1", root: "/tmp/repo", requestedBranch: "feat/new", confirm: true, nowMs: () => 500 },
      reinspectSetup.deps,
    );
    expect(reinspectRes.status).toBe("published");
    expect(seenInputs).toEqual([
      { baseBranch: undefined, requestedBranch: "feat/new" },
      { baseBranch: "main", requestedBranch: "feat/new" },
    ]);
    expect(reinspectSetup.publishCalls[0]).toMatchObject({
      targetBranch: "feat/new",
      baseBranch: "main",
      createBranch: true,
      createPr: true,
      prTitle: "Add change against main",
      expectedFileFingerprints: { "src/rebased.ts": "sha256:src/rebased.ts" },
    });

    // If re-inspection still disagrees on inspectedBaseBranch, fail closed with publish.base_mismatch
    const mismatchSetup = makeDeps(store, {
      inspectPublishContext: async () =>
        baseContext({
          inspectedBaseBranch: "wrong-base",
        }),
    });
    const mismatchRes = await runShipPublish(
      { hostId: "host_1", root: "/tmp/repo", confirm: true, nowMs: () => 600 },
      mismatchSetup.deps,
    );
    expect(mismatchRes.status).toBe("rejected");
    expect(mismatchSetup.publishCalls).toHaveLength(0);
    expect(store.listAudit({ limit: 1 })[0]!.action).toBe("publish.base_mismatch");
  });

  it("handles blocked preflight, missing runtime safety deps, invalid commitMessageHint, dry-run, CLI confirmation_required, confirm=true, and publish failure (S5)", async () => {
    const store = createTestStore();

    // 1) Blocked preflight
    const blockedSetup = makeDeps(store, {
      inspectPublishContext: async () =>
        baseContext({
          inspection: baseInspection({ isDetached: true, branch: null }),
        }),
    });
    const blockedRes = await runShipPublish(
      { hostId: "host_1", root: "/tmp/repo", nowMs: () => 1000 },
      blockedSetup.deps,
    );
    expect(blockedRes.status).toBe("blocked");
    expect(blockedSetup.publishCalls).toHaveLength(0);
    expect(store.listAudit({ limit: 1 })[0]).toMatchObject({
      action: "publish.preflight_blocked",
      outcome: "blocked",
      ts: 1000,
    });

    // 2) S5: Missing mandatory safety deps fails closed at runtime before requestInput or publishChanges
    for (const missingKey of ["computePins", "verifyPins", "scanOutboundForLocalSecrets"] as const) {
      const setup = makeDeps(store);
      const incompleteDeps = { ...setup.deps } as Record<string, unknown>;
      delete incompleteDeps[missingKey];
      const res = await runShipPublish(
        { hostId: "host_1", root: "/tmp/repo", threadId: "thr_1", confirm: true, nowMs: () => 1500 },
        incompleteDeps as unknown as ShipPublishDeps,
      );
      expect(res.status).toBe("rejected");
      expect(setup.requests).toHaveLength(0);
      expect(setup.publishCalls).toHaveLength(0);
      expect(store.listAudit({ limit: 1 })[0]!.action).toBe("publish.safety_deps_missing");
    }

    // 3) Invalid commitMessageHint with secret (never echoes raw secret)
    const secretHint = `ship: token ${["sk-", "live-secretvalue1234567890123"].join("")}`;
    const badCommitSetup = makeDeps(store);
    const badCommitRes = await runShipPublish(
      { hostId: "host_1", root: "/tmp/repo", commitMessageHint: secretHint, nowMs: () => 2000 },
      badCommitSetup.deps,
    );
    expect(badCommitRes.status).toBe("rejected");
    expect(badCommitSetup.publishCalls).toHaveLength(0);
    const commitAudit = store.listAudit({ limit: 1 })[0]!;
    expect(commitAudit.action).toBe("publish.invalid_commit_msg");
    expect(commitAudit.detailJson).not.toContain("sk-live-");

    // 4) Dry run records zero audits and zero mutations
    const beforeAuditCount = store.listAudit({ limit: 50 }).length;
    const drySetup = makeDeps(store);
    const dryRes = await runShipPublish(
      { hostId: "host_1", root: "/tmp/repo", threadId: "thr_1", dryRun: true },
      drySetup.deps,
    );
    expect(dryRes).toMatchObject({
      status: "dry_run",
      commitMessage: "ship: update 1 file (src-index.ts 1)",
      prTitle: "Add ship publisher workflow",
      usedFallback: false,
    });
    expect(drySetup.requests).toHaveLength(0);
    expect(drySetup.publishCalls).toHaveLength(0);
    expect(store.listAudit({ limit: 50 })).toHaveLength(beforeAuditCount);

    // 5) CLI without --confirm returns confirmation_required without mutations
    const cliNeedConfirm = makeDeps(store);
    const needConfirmRes = await runShipPublish(
      { hostId: "host_1", root: "/tmp/repo" },
      cliNeedConfirm.deps,
    );
    expect(needConfirmRes.status).toBe("confirmation_required");
    expect(cliNeedConfirm.publishCalls).toHaveLength(0);

    // 6) CLI with confirm=true publishes and records audit
    const cliConfirm = makeDeps(store);
    const publishedRes = await runShipPublish(
      { hostId: "host_1", root: "/tmp/repo", confirm: true, nowMs: () => 3000 },
      cliConfirm.deps,
    );
    expect(publishedRes.status).toBe("published");
    expect(cliConfirm.publishCalls).toHaveLength(1);
    expect(store.listAudit({ limit: 1 })[0]).toMatchObject({
      action: "publish.succeeded",
      outcome: "ok",
      ts: 3000,
    });

    // 7) Underlying publishChanges failure records allowlisted publish.failed without echoing raw error text
    const cliFail = makeDeps(store, {
      publishChanges: async (input) =>
        defaultPublishOutput({
          ok: false,
          branch: input.targetBranch,
          headSha: "b".repeat(40),
          committed: true,
          committedTreeOid: input.expectedTreeOid,
          pushed: false,
          prNumber: null,
          prUrl: null,
          prCreated: false,
          errorCode: "git_push_failed",
          error: "remote rejected push\nPASSWORD=super-secret-value",
        }),
    });
    const failedRes = await runShipPublish(
      { hostId: "host_1", root: "/tmp/repo", confirm: true, nowMs: () => 4000 },
      cliFail.deps,
    );
    expect(failedRes.status).toBe("failed");
    if (failedRes.status === "failed") {
      expect(failedRes.publish.errorCode).toBe("git_push_failed");
      expect(failedRes.publish.error).toBe("Git push failed.");
    }
    expect(JSON.stringify(failedRes)).not.toContain("super-secret-value");
    expect(JSON.stringify(failedRes)).not.toContain("PASSWORD=");
    const failAudit = store.listAudit({ limit: 1 })[0]!;
    expect(failAudit).toMatchObject({
      action: "publish.failed",
      outcome: "error",
      ts: 4000,
    });
    expect(failAudit.detailJson).not.toContain("super-secret-value");
    expect(failAudit.detailJson).not.toContain("PASSWORD=");
  });

  it("scans outbound text for local secrets BEFORE dry-run/confirmation card and AGAIN after confirmation edits (S6)", async () => {
    const store = createTestStore();

    // Pre-card scan fails -> zero requestInput calls, zero dry-run exposure
    const preLeakInteractive = makeDeps(store, {
      scanOutboundForLocalSecrets: async () => ({
        ok: false,
        matchedSource: "API_KEY in .env",
      }),
    });
    const preLeakCardRes = await runShipPublish(
      { hostId: "host_1", root: "/tmp/repo", threadId: "thr_1", nowMs: () => 1000 },
      preLeakInteractive.deps,
    );
    expect(preLeakCardRes.status).toBe("rejected");
    expect(preLeakInteractive.requests).toHaveLength(0);
    expect(preLeakInteractive.publishCalls).toHaveLength(0);
    expect(store.listAudit({ limit: 1 })[0]!.action).toBe("publish.secret_rejected");

    const preLeakDryRes = await runShipPublish(
      { hostId: "host_1", root: "/tmp/repo", dryRun: true, nowMs: () => 2000 },
      preLeakInteractive.deps,
    );
    expect(preLeakDryRes.status).toBe("rejected");

    // S6: Rejected existing PR title never leaks raw title or labels into preflight.plan.existingPr or result payload
    const leakedPrTitle = "Existing PR leaking local_secret_title_999";
    const existingTitleLeak = makeDeps(store, {
      inspectPublishContext: async () =>
        baseContext({
          existingPr: baseExistingPr({
            title: leakedPrTitle,
            labels: ["local_secret_title_999"],
          }),
        }),
      scanOutboundForLocalSecrets: async ({ text }) =>
        text.includes("local_secret_title_999")
          ? { ok: false, matchedSource: "TITLE_SECRET in .env" }
          : { ok: true, matchedSource: null },
    });
    const existingLeakRes = await runShipPublish(
      { hostId: "host_1", root: "/tmp/repo", threadId: "thr_1", nowMs: () => 2500 },
      existingTitleLeak.deps,
    );
    expect(existingLeakRes.status).toBe("rejected");
    expect(existingTitleLeak.requests).toHaveLength(0);
    expect(existingTitleLeak.publishCalls).toHaveLength(0);
    expect(existingLeakRes.preflight.plan?.existingPr).toEqual({
      number: 12,
      url: "https://github.com/acme/demo/pull/12",
      isDraft: false,
      headRefOid: "a".repeat(40),
    });
    expect(JSON.stringify(existingLeakRes)).not.toContain("local_secret_title_999");

    // Pre-card scan passes, user edits a local secret into confirmation card -> post-edit scan blocks publishChanges
    let scanCalls = 0;
    let requestCalls = 0;
    let clock = 10_000;
    const postEditLeak = makeDeps(store, {
      scanOutboundForLocalSecrets: async ({ text }) => {
        scanCalls += 1;
        if (text.includes("edited-local-secret")) {
          return { ok: false, matchedSource: "LOCAL_SECRET in .env" };
        }
        return { ok: true, matchedSource: null };
      },
      requestInput: async () => {
        requestCalls += 1;
        clock += 4000;
        return {
          outcome: "submitted",
          value: {
            approved: true,
            prBody: "## Summary\n\n- Contains edited-local-secret value",
          },
        };
      },
    });
    const postEditRes = await runShipPublish(
      { hostId: "host_1", root: "/tmp/repo", threadId: "thr_1", nowMs: () => clock, monotonicMs: () => clock },
      postEditLeak.deps,
    );
    expect(postEditRes.status).toBe("rejected");
    expect(scanCalls).toBe(2);
    expect(requestCalls).toBe(1);
    expect(postEditLeak.publishCalls).toHaveLength(0);
    expect(store.listAudit({ limit: 1 })[0]!.action).toBe("publish.secret_rejected");
  });

  it("enforces interactive dwell timing (including rollback and invalid minDwellMs), strict approval, and cancellation", async () => {
    const store = createTestStore();

    let clock = 10_000;
    const earlySetup = makeDeps(store, {
      requestInput: async () => {
        clock += 1000;
        return { outcome: "submitted", value: { approved: true } };
      },
    });
    const earlyRes = await runShipPublish(
      { hostId: "host_1", root: "/tmp/repo", threadId: "thr_1", nowMs: () => clock, monotonicMs: () => clock },
      earlySetup.deps,
    );
    expect(earlyRes).toMatchObject({
      status: "rejected",
      reason: "Confirmation submitted before 3.5s dwell period elapsed.",
    });
    expect(earlySetup.publishCalls).toHaveLength(0);
    expect(store.listAudit({ limit: 1 })[0]!.action).toBe("publish.dwell_rejected");

    let rollbackClock = 20_000;
    const rollbackSetup = makeDeps(store, {
      requestInput: async () => {
        rollbackClock -= 500;
        return { outcome: "submitted", value: { approved: true } };
      },
    });
    const rollbackRes = await runShipPublish(
      {
        hostId: "host_1",
        root: "/tmp/repo",
        threadId: "thr_1",
        nowMs: () => 25_000,
        monotonicMs: () => rollbackClock,
      },
      rollbackSetup.deps,
    );
    expect(rollbackRes.status).toBe("rejected");
    expect(rollbackSetup.publishCalls).toHaveLength(0);

    for (const badMin of [Number.NaN, -100]) {
      let c = 30_000;
      const badMinSetup = makeDeps(store, {
        requestInput: async () => {
          c += 100;
          return { outcome: "submitted", value: { approved: true } };
        },
      });
      const badMinRes = await runShipPublish(
        { hostId: "host_1", root: "/tmp/repo", threadId: "thr_1", minDwellMs: badMin, nowMs: () => c, monotonicMs: () => c },
        badMinSetup.deps,
      );
      expect(badMinRes).toMatchObject({
        status: "rejected",
        reason: `Confirmation submitted before ${(CONFIRM_DWELL_MS / 1000).toFixed(1)}s dwell period elapsed.`,
      });
    }

    const cancelSetup = makeDeps(store, {
      requestInput: async () => ({ outcome: "cancelled", reason: "timeout" }),
    });
    const cancelRes = await runShipPublish(
      { hostId: "host_1", root: "/tmp/repo", threadId: "thr_1" },
      cancelSetup.deps,
    );
    expect(cancelRes).toMatchObject({ status: "cancelled", reason: "timeout" });

    for (const approvedVal of [false, "true"]) {
      let seenDescTitle = "";
      const declineSetup = makeDeps(store, {
        requestInput: async (req) => {
          const desc = await req.describeSubmission?.({ approved: approvedVal } as never);
          seenDescTitle = desc?.title ?? "";
          return { outcome: "submitted", value: { approved: approvedVal } as never };
        },
      });
      const declineRes = await runShipPublish(
        { hostId: "host_1", root: "/tmp/repo", threadId: "thr_1" },
        declineSetup.deps,
      );
      expect(seenDescTitle).toBe("Cancelled publish");
      expect(declineRes).toMatchObject({ status: "cancelled", reason: "user_declined" });
      expect(declineSetup.publishCalls).toHaveLength(0);
    }
  });

  it("blocks malformed, invisible, newline-in-title, secret-bearing, or invalid commit edits", async () => {
    const store = createTestStore();

    const submitAfterDwell = async (value: Record<string, unknown>) => {
      let c = 100_000;
      const setup = makeDeps(store, {
        requestInput: async () => {
          c += 4000;
          return { outcome: "submitted", value: value as never };
        },
      });
      const result = await runShipPublish(
        { hostId: "host_1", root: "/tmp/repo", threadId: "thr_1", nowMs: () => c, monotonicMs: () => c },
        setup.deps,
      );
      return { result, publishCalls: setup.publishCalls };
    };

    const badType = await submitAfterDwell({ approved: true, prTitle: 123 });
    expect(badType.result.status).toBe("rejected");
    expect(badType.publishCalls).toHaveLength(0);
    expect(store.listAudit({ limit: 1 })[0]!.action).toBe("publish.invalid_pr_text");

    for (const badEdit of [
      { approved: true, prTitle: "Line 1\nLine 2" },
      { approved: true, prTitle: "Hidden\u202ETitle" },
      { approved: true, prBody: "Body\u200BHidden" },
      { approved: true, prTitle: "A".repeat(501) },
      { approved: true, prBody: "B".repeat(8001) },
    ]) {
      const res = await submitAfterDwell(badEdit);
      expect(res.result.status).toBe("rejected");
      expect(res.publishCalls).toHaveLength(0);
      expect(store.listAudit({ limit: 1 })[0]!.action).toBe("publish.invalid_pr_text");
    }

    const awsKey = ["AKIA", "IOSFODNN7EXAMPLE"].join("");
    const secretEdit = await submitAfterDwell({
      approved: true,
      prBody: `## Summary\n\n- Debug ${awsKey}`,
    });
    expect(secretEdit.result.status).toBe("rejected");
    expect(secretEdit.publishCalls).toHaveLength(0);
    const secAudit = store.listAudit({ limit: 1 })[0]!;
    expect(secAudit.action).toBe("publish.secret_rejected");
    expect(secAudit.detailJson).not.toContain(awsKey);

    const badCommitEdit = await submitAfterDwell({
      approved: true,
      commitMessage: "feat: fix bug\n\nCloses #99",
    });
    expect(badCommitEdit.result.status).toBe("rejected");
    expect(badCommitEdit.publishCalls).toHaveLength(0);
    expect(store.listAudit({ limit: 1 })[0]!.action).toBe("publish.invalid_commit_msg");
  });

  it("enforces checkout pin capture/verification across dwell and forwards bound snapshot to publishChanges (S4, S5, S6)", async () => {
    const store = createTestStore();

    // 1) computePins error fails closed before requestInput
    const failedPinCapture = makeDeps(store, {
      computePins: async () => ({ ok: false, pins: {}, error: "hook_unreadable" }),
    });
    const failedPinRes = await runShipPublish(
      { hostId: "host_1", root: "/tmp/repo", threadId: "thr_1", nowMs: () => 60_000 },
      failedPinCapture.deps,
    );
    expect(failedPinRes.status).toBe("rejected");
    expect(failedPinCapture.requests).toHaveLength(0);
    expect(failedPinCapture.publishCalls).toHaveLength(0);
    expect(store.listAudit({ limit: 1 })[0]!.action).toBe("publish.pins_failed");

    // 2) Pin drift across interactive dwell aborts before publishChanges
    let clock = 200_000;
    const driftSetup = makeDeps(store, {
      computePins: async () => ({ ok: true, pins: { "git:config": "sha-before" }, error: null }),
      verifyPins: async () => ({
        ok: false,
        driftedKey: "file:/tmp/repo/.git/hooks/pre-commit",
        reason: "/tmp/repo/.git/hooks/pre-commit changed since watch started",
      }),
      requestInput: async () => {
        clock += 4000;
        return { outcome: "submitted", value: { approved: true } };
      },
    });
    const driftRes = await runShipPublish(
      { hostId: "host_1", root: "/tmp/repo", threadId: "thr_1", nowMs: () => clock, monotonicMs: () => clock },
      driftSetup.deps,
    );
    expect(driftRes).toMatchObject({
      status: "rejected",
      reason: "/tmp/repo/.git/hooks/pre-commit changed since watch started",
    });
    expect(driftSetup.publishCalls).toHaveLength(0);
    expect(store.listAudit({ limit: 1 })[0]!.action).toBe("publish.pin_drift");

    // 3) Happy path after >= 3.5s dwell verifies double local-secret scan, pin check, and bound publishChanges fields
    let okClock = 300_000;
    const verifiedPinsCalls: Array<Record<string, string>> = [];
    const scannedTexts: string[] = [];
    const mutableCapturedPins: Record<string, string> = { "git:config": "pin-123" };
    const happySetup = makeDeps(store, {
      computePins: async () => ({ ok: true, pins: mutableCapturedPins, error: null }),
      verifyPins: async ({ expectedPins }) => {
        verifiedPinsCalls.push(expectedPins);
        return { ok: true, driftedKey: null, reason: null };
      },
      scanOutboundForLocalSecrets: async ({ text }) => {
        scannedTexts.push(text);
        return { ok: true, matchedSource: null };
      },
      requestInput: async (req) => {
        const desc = await req.describeSubmission?.({ approved: true } as never);
        expect(desc?.title).toBe("Approved push to feat/demo");
        okClock += 3600;
        mutableCapturedPins["git:config"] = "tampered-after-capture";
        return {
          outcome: "submitted",
          value: {
            approved: true,
            prTitle: "Edited PR title",
            prBody: "## Summary\n\n- Edited PR body",
            commitMessage: "ship: fix edge case",
            draft: true,
          },
        };
      },
    });
    const happyRes = await runShipPublish(
      { hostId: "host_1", root: "/tmp/repo", threadId: "thr_1", nowMs: () => okClock, monotonicMs: () => okClock },
      happySetup.deps,
    );
    expect(happyRes).toMatchObject({
      status: "published",
      publish: { ok: true, prNumber: 99, prUrl: "https://github.com/acme/demo/pull/99" },
    });
    expect(verifiedPinsCalls).toEqual([{ "git:config": "pin-123" }]);
    expect(scannedTexts).toHaveLength(2);
    expect(scannedTexts[1]).toContain("ship: fix edge case");
    expect(scannedTexts[1]).toContain("Edited PR title");
    expect(happySetup.publishCalls[0]).toEqual({
      root: "/tmp/repo",
      remote: "origin",
      expectedRemoteUrl: "git@github.com:acme/demo.git",
      repoSlug: "acme/demo",
      expectedCurrentBranch: "feat/demo",
      targetBranch: "feat/demo",
      createBranch: false,
      baseBranch: "main",
      filesToStage: ["src/index.ts"],
      expectedCommitPaths: ["src/index.ts"],
      expectedTreeOid: "d".repeat(40),
      expectedIndexTreeOid: "c".repeat(40),
      expectedFileFingerprints: { "src/index.ts": "sha256:src/index.ts" },
      expectedPins: { "git:config": "pin-123" },
      commitMessage: "ship: fix edge case",
      prTitle: "Edited PR title",
      prBody: "## Summary\n\n- Edited PR body",
      draft: true,
      createPr: true,
      expectedHeadSha: "a".repeat(40),
    });

    // 4) Existing PR updates: createPr=false, backfills prNumber/prUrl, preserves isDraft, sanitizes title, and rejects secret titleHint
    const existingSetup = makeDeps(store, {
      inspectPublishContext: async () =>
        baseContext({
          existingPr: baseExistingPr({
            number: 55,
            url: "https://github.com/acme/demo/pull/55",
            title: "Existing\nTitle\u200BHere",
            isDraft: true,
          }),
        }),
      publishChanges: async (input) => {
        existingSetup.publishCalls.push(input);
        return {
          ok: true,
          branch: input.targetBranch,
          headSha: "c".repeat(40),
          observedHeadSha: null,
          committed: true,
          committedTreeOid: input.expectedTreeOid,
          pushed: true,
          remoteHeadSha: null,
          prNumber: null,
          prUrl: null,
          prCreated: false,
          error: null,
        };
      },
    });
    const existingRes = await runShipPublish(
      { hostId: "host_1", root: "/tmp/repo", confirm: true, nowMs: () => 400_000 },
      existingSetup.deps,
    );
    expect(existingRes).toMatchObject({
      status: "published",
      publish: { prNumber: 55, prUrl: "https://github.com/acme/demo/pull/55", prCreated: false },
    });
    expect(existingSetup.publishCalls[0]).toMatchObject({
      createPr: false,
      draft: true,
      prTitle: "Existing TitleHere",
      expectedPins: { "git:config": "pin-default" },
    });

    const badExistingHintRes = await runShipPublish(
      {
        hostId: "host_1",
        root: "/tmp/repo",
        dryRun: true,
        titleHint: `Bad ${["AKIA", "IOSFODNN7EXAMPLE"].join("")}`,
        nowMs: () => 500_000,
      },
      existingSetup.deps,
    );
    expect(badExistingHintRes.status).toBe("rejected");

    // 5) F2: Empty pins map fails closed with publish.pins_failed before requestInput/publishChanges
    const emptyPinsSetup = makeDeps(store, {
      computePins: async () => ({ ok: true, pins: {}, error: null }),
    });
    const emptyPinsRes = await runShipPublish(
      { hostId: "host_1", root: "/tmp/repo", threadId: "thr_1", nowMs: () => 550_000 },
      emptyPinsSetup.deps,
    );
    expect(emptyPinsRes.status).toBe("rejected");
    expect(emptyPinsSetup.requests).toHaveLength(0);
    expect(emptyPinsSetup.publishCalls).toHaveLength(0);
    expect(store.listAudit({ limit: 1 })[0]!.action).toBe("publish.pins_failed");

    // 6) F3 (orchestration): Explicit default HTTPS port :443 in raw remote passes inspection match and forwards raw URL to publishChanges
    const rawPortUrl = "https://github.com:443/acme/demo.git";
    const portForwardSetup = makeDeps(store, {
      inspectPublishContext: async () =>
        baseContext({
          inspection: baseInspection({
            remotes: [{ name: "origin", url: sanitizeUrlLikeHost(rawPortUrl), kind: "push" }],
          }),
          rawPushRemoteUrl: rawPortUrl,
        }),
    });
    const portForwardRes = await runShipPublish(
      { hostId: "host_1", root: "/tmp/repo", confirm: true, nowMs: () => 575_000 },
      portForwardSetup.deps,
    );
    expect(portForwardRes.status).toBe("published");
    expect(portForwardSetup.publishCalls[0]?.expectedRemoteUrl).toBe(rawPortUrl);
  });

  it("records allowlisted errors without leaking credentials on failed/rejected publishChanges and enforces monotonic dwell (F2, F4, F5)", async () => {
    const store = createTestStore();

    // F2/F4: Rejected mutation uses fixed allowlisted message even when error carries multiline PASSWORD= or '@' password URL
    const disconnectedSetup = makeDeps(store, {
      publishChanges: async () => {
        throw new Error(
          "push failed\nPASSWORD=example-secret-value\nhttps://alice:p@ss@github.com/acme/demo.git",
        );
      },
    });
    const unknownRes = await runShipPublish(
      { hostId: "host_1", root: "/tmp/repo", confirm: true, nowMs: () => 10_000 },
      disconnectedSetup.deps,
    );
    expect(unknownRes).toMatchObject({
      status: "unknown",
      errorCode: "unknown_outcome",
      reason: "Publish mutation was interrupted; outcome is unknown.",
    });
    const serializedUnknown = JSON.stringify(unknownRes);
    expect(serializedUnknown).not.toContain("PASSWORD");
    expect(serializedUnknown).not.toContain("example-secret-value");
    expect(serializedUnknown).not.toContain("p@ss");
    expect(serializedUnknown).not.toContain("ss@");
    const unknownAudit = store.listAudit({ limit: 1 })[0]!;
    expect(unknownAudit).toMatchObject({
      action: "publish.unknown_outcome",
      outcome: "unknown",
      ts: 10_000,
    });
    expect(unknownAudit.detailJson).not.toContain("PASSWORD");
    expect(unknownAudit.detailJson).not.toContain("example-secret-value");
    expect(unknownAudit.detailJson).not.toContain("p@ss");
    expect(unknownAudit.detailJson).not.toContain("ss@");

    // F2/F4: Known transport error codes map to allowlisted codes while discarding raw error.message
    const resetSetup = makeDeps(store, {
      publishChanges: async () => {
        const err = new Error("PASSWORD=secret") as Error & { code: string };
        err.code = "ECONNRESET";
        throw err;
      },
    });
    const resetRes = await runShipPublish(
      { hostId: "host_1", root: "/tmp/repo", confirm: true, nowMs: () => 20_000 },
      resetSetup.deps,
    );
    expect(resetRes).toMatchObject({
      status: "unknown",
      errorCode: "transport_disconnected",
      reason: "Publish transport disconnected; outcome is unknown.",
    });
    expect(JSON.stringify(resetRes)).not.toContain("PASSWORD=secret");
    expect(store.listAudit({ limit: 1 })[0]!.detailJson).not.toContain("PASSWORD=secret");

    const timeoutSetup = makeDeps(store, {
      publishChanges: async () => {
        const err = new Error("secret_token_timeout") as Error & { code: string };
        err.code = "ETIMEDOUT";
        throw err;
      },
    });
    const timeoutRes = await runShipPublish(
      { hostId: "host_1", root: "/tmp/repo", confirm: true, nowMs: () => 25_000 },
      timeoutSetup.deps,
    );
    expect(timeoutRes).toMatchObject({
      status: "unknown",
      errorCode: "timeout",
      reason: "Publish operation timed out; outcome is unknown.",
    });
    expect(JSON.stringify(timeoutRes)).not.toContain("secret_token_timeout");

    // F2/F4: Returned publishChanges failure with unapproved errorCode, multiline PASSWORD=, '@' password, and extra props is stripped
    const badReturnedSetup = makeDeps(store, {
      publishChanges: async () =>
        ({
          ok: false,
          branch: "feat/demo",
          headSha: null,
          observedHeadSha: null,
          committed: false,
          committedTreeOid: null,
          pushed: false,
          remoteHeadSha: null,
          prNumber: null,
          prUrl: null,
          prCreated: false,
          errorCode: "not_allowed" as never,
          error: "PASSWORD=raw-leak\nhttps://u:p@ss@github.com/a/b",
          rawStderr: "EXTRA=leak",
        }) as unknown as PublishChangesOutput,
    });
    const badReturnedRes = await runShipPublish(
      { hostId: "host_1", root: "/tmp/repo", confirm: true, nowMs: () => 30_000 },
      badReturnedSetup.deps,
    );
    expect(badReturnedRes.status).toBe("failed");
    if (badReturnedRes.status === "failed") {
      expect(badReturnedRes.publish.errorCode).toBe("mutation_failed");
      expect(badReturnedRes.publish.error).toBe("Publish mutation failed.");
      expect(badReturnedRes.publish.branch).toBe("feat/demo");
      expect("rawStderr" in badReturnedRes.publish).toBe(false);
    }
    const serializedBadRet = JSON.stringify(badReturnedRes);
    expect(serializedBadRet).not.toContain("PASSWORD=raw-leak");
    expect(serializedBadRet).not.toContain("EXTRA=leak");
    expect(serializedBadRet).not.toContain("p@ss");
    const badRetAudit = store.listAudit({ limit: 1 })[0]!;
    expect(badRetAudit.detailJson).not.toContain("PASSWORD=raw-leak");
    expect(badRetAudit.detailJson).not.toContain("EXTRA=leak");
    expect(PUBLISH_ERROR_CODES).toContain("mutation_failed");

    // F3 (R7): Resolved timeout, transport_disconnected, and unknown_outcome map to status="unknown" and publish.unknown_outcome
    let r7Clock = 31_000;
    for (const [errCode, expectedMsg] of [
      ["timeout", "Publish operation timed out; outcome is unknown."],
      ["transport_disconnected", "Publish transport disconnected; outcome is unknown."],
      ["unknown_outcome", "Publish mutation was interrupted; outcome is unknown."],
    ] as const) {
      r7Clock += 500;
      const resolvedUnknownSetup = makeDeps(store, {
        publishChanges: async () =>
          defaultPublishOutput({
            ok: false,
            headSha: null,
            committed: false,
            committedTreeOid: null,
            pushed: false,
            prNumber: null,
            prUrl: null,
            prCreated: false,
            errorCode: errCode,
            error: "PASSWORD=leak-from-resolved",
          }),
      });
      const resolvedUnknownRes = await runShipPublish(
        { hostId: "host_1", root: "/tmp/repo", confirm: true, nowMs: () => r7Clock },
        resolvedUnknownSetup.deps,
      );
      expect(resolvedUnknownRes).toMatchObject({
        status: "unknown",
        errorCode: errCode,
        reason: expectedMsg,
      });
      expect(JSON.stringify(resolvedUnknownRes)).not.toContain("PASSWORD=leak-from-resolved");
      const audit = store.listAudit({ limit: 1 })[0]!;
      expect(audit).toMatchObject({
        action: "publish.unknown_outcome",
        outcome: "unknown",
        ts: r7Clock,
      });
      expect(audit.detailJson).not.toContain("PASSWORD=leak-from-resolved");
    }

    // F1/F2/F3/F4 (R8): Malformed, plan-inconsistent, dot-segment PR URL, mismatched committedTreeOid, and getter replies fail closed as unknown
    const throwingGetterReply = {
      ok: true,
      branch: "feat/demo",
      observedHeadSha: null,
      committed: true,
      committedTreeOid: "d".repeat(40),
      pushed: true,
      remoteHeadSha: null,
      prNumber: 99,
      prUrl: "https://github.com/acme/demo/pull/99",
      prCreated: true,
      error: null,
    };
    Object.defineProperty(throwingGetterReply, "headSha", {
      enumerable: true,
      get() {
        throw new Error("PASSWORD=getter-boom");
      },
    });

    const nonThrowingGetterReply = {
      ok: true,
      branch: "feat/demo",
      observedHeadSha: null,
      committed: true,
      committedTreeOid: "d".repeat(40),
      pushed: true,
      remoteHeadSha: null,
      prNumber: 99,
      prUrl: "https://github.com/acme/demo/pull/99",
      prCreated: true,
      error: null,
    };
    Object.defineProperty(nonThrowingGetterReply, "headSha", {
      enumerable: true,
      get() {
        return "b".repeat(40);
      },
    });

    for (const malformedRaw of [
      null,
      throwingGetterReply,
      nonThrowingGetterReply,
      {
        ok: "false",
        branch: "feat/demo",
        headSha: "b".repeat(40),
        observedHeadSha: null,
        committed: true,
        committedTreeOid: "d".repeat(40),
        pushed: true,
        remoteHeadSha: null,
        prNumber: 99,
        prUrl: "https://github.com/acme/demo/pull/99",
        prCreated: true,
        error: null,
      },
      {
        ok: false,
        branch: "feat/demo",
        headSha: "fatal: PASSWORD=headsha-leak",
        observedHeadSha: null,
        committed: false,
        committedTreeOid: null,
        pushed: false,
        remoteHeadSha: null,
        prNumber: null,
        prUrl: null,
        prCreated: false,
        error: null,
      },
      {
        ok: true,
        branch: "feat/demo",
        headSha: "b".repeat(40),
        observedHeadSha: null,
        committed: true,
        committedTreeOid: "d".repeat(40),
        pushed: true,
        remoteHeadSha: null,
        prNumber: 99,
        prUrl: "https://evil.example/PASSWORD=leak",
        prCreated: true,
        error: null,
      },
      {
        ok: true,
        branch: "feat/demo",
        headSha: "b".repeat(40),
        observedHeadSha: null,
        committed: true,
        committedTreeOid: "d".repeat(40),
        pushed: true,
        remoteHeadSha: null,
        prNumber: 7,
        prUrl: "https://github.com/acme/demo/synthetic-secret/../pull/7",
        prCreated: true,
        error: null,
      },
      {
        ok: true,
        branch: "feat/demo",
        headSha: "b".repeat(40),
        observedHeadSha: null,
        committed: true,
        committedTreeOid: "d".repeat(40),
        pushed: true,
        remoteHeadSha: null,
        prNumber: 99,
        prUrl: "https://github.com/other/repo/pull/99",
        prCreated: true,
        error: null,
      },
      {
        ok: true,
        branch: "feat/demo",
        headSha: "b".repeat(40),
        observedHeadSha: null,
        committed: true,
        committedTreeOid: "d".repeat(40),
        pushed: true,
        remoteHeadSha: null,
        prNumber: 99,
        prUrl: "https://github.com/acme/demo/pull/100",
        prCreated: true,
        error: null,
      },
      {
        ok: true,
        branch: "feat/demo",
        headSha: null,
        observedHeadSha: null,
        committed: true,
        committedTreeOid: "d".repeat(40),
        pushed: true,
        remoteHeadSha: null,
        prNumber: 99,
        prUrl: "https://github.com/acme/demo/pull/99",
        prCreated: true,
        error: null,
      },
      {
        ok: true,
        branch: "feat/demo",
        headSha: "b".repeat(40),
        observedHeadSha: null,
        committed: true,
        committedTreeOid: "0".repeat(40),
        pushed: true,
        remoteHeadSha: null,
        prNumber: 99,
        prUrl: "https://github.com/acme/demo/pull/99",
        prCreated: true,
        error: null,
      },
      // Inconsistent ok: true with no progress when commit + push + PR creation are required (R8 Finding 3)
      {
        ok: true,
        branch: "feat/demo",
        headSha: "a".repeat(40),
        observedHeadSha: null,
        committed: false,
        committedTreeOid: null,
        pushed: false,
        remoteHeadSha: null,
        prNumber: null,
        prUrl: null,
        prCreated: false,
        error: null,
      },
      {
        ok: true,
        branch: "feat/demo",
        headSha: "b".repeat(40),
        observedHeadSha: null,
        committed: true,
        committedTreeOid: "d".repeat(40),
        pushed: false,
        remoteHeadSha: null,
        prNumber: 99,
        prUrl: "https://github.com/acme/demo/pull/99",
        prCreated: true,
        error: null,
      },
      {
        ok: true,
        branch: "feat/demo",
        headSha: "b".repeat(40),
        observedHeadSha: null,
        committed: true,
        committedTreeOid: "d".repeat(40),
        pushed: true,
        remoteHeadSha: null,
        prNumber: 99,
        prUrl: "https://github.com/acme/demo/pull/99",
        prCreated: true,
        errorCode: "timeout",
        error: null,
      },
      {
        ok: false,
        branch: "evil/PASSWORD=branch-leak",
        headSha: null,
        observedHeadSha: null,
        committed: false,
        committedTreeOid: null,
        pushed: false,
        remoteHeadSha: null,
        prNumber: null,
        prUrl: null,
        prCreated: false,
        error: null,
      },
    ]) {
      r7Clock += 500;
      const malformedSetup = makeDeps(store, {
        publishChanges: async () => malformedRaw as unknown as PublishChangesOutput,
      });
      const malformedRes = await runShipPublish(
        { hostId: "host_1", root: "/tmp/repo", confirm: true, nowMs: () => r7Clock },
        malformedSetup.deps,
      );
      expect(malformedRes).toMatchObject({
        status: "unknown",
        errorCode: "unknown_outcome",
        reason: "Publish mutation was interrupted; outcome is unknown.",
      });
      expect(JSON.stringify(malformedRes)).not.toContain("PASSWORD=");
      expect(JSON.stringify(malformedRes)).not.toContain("evil.example");
      expect(JSON.stringify(malformedRes)).not.toContain("synthetic-secret");
      const audit = store.listAudit({ limit: 1 })[0]!;
      expect(audit.action).toBe("publish.unknown_outcome");
      expect(audit.detailJson).not.toContain("PASSWORD=");
      expect(audit.detailJson).not.toContain("evil.example");
      expect(audit.detailJson).not.toContain("synthetic-secret");
    }

    // F4 (R8): Thrown error with throwing `.code` getter is audited safely as unknown_outcome
    {
      r7Clock += 500;
      const throwingCodeErr = new Error("PASSWORD=code-getter-secret");
      Object.defineProperty(throwingCodeErr, "code", {
        get() {
          throw new Error("getter failed");
        },
      });
      const badCodeErrSetup = makeDeps(store, {
        publishChanges: async () => {
          throw throwingCodeErr;
        },
      });
      const badCodeErrRes = await runShipPublish(
        { hostId: "host_1", root: "/tmp/repo", confirm: true, nowMs: () => r7Clock },
        badCodeErrSetup.deps,
      );
      expect(badCodeErrRes).toMatchObject({
        status: "unknown",
        errorCode: "unknown_outcome",
        reason: "Publish mutation was interrupted; outcome is unknown.",
      });
      expect(store.listAudit({ limit: 1 })[0]!.action).toBe("publish.unknown_outcome");
    }

    // F2 (R8): Valid case-variant adapter prUrl is projected canonically; aheadOnly rejects fake commit; existingPr rejects fake prCreated=true
    {
      r7Clock += 500;
      const caseUrlSetup = makeDeps(store, {
        publishChanges: async () =>
          defaultPublishOutput({
            prNumber: 7,
            prUrl: "https://github.com/ACME/DEMO/pull/7",
          }),
      });
      const caseUrlRes = await runShipPublish(
        { hostId: "host_1", root: "/tmp/repo", confirm: true, nowMs: () => r7Clock },
        caseUrlSetup.deps,
      );
      expect(caseUrlRes).toMatchObject({
        status: "published",
        publish: { prNumber: 7, prUrl: "https://github.com/acme/demo/pull/7" },
      });

      r7Clock += 500;
      const fakeAheadCommitSetup = makeDeps(store, {
        inspectPublishContext: async () =>
          baseContext({
            inspection: baseInspection({ changedFiles: [] }),
            aheadCount: 1,
            stagedFiles: [],
            candidateCommitPaths: [],
            candidateTreeOid: null,
            fileFingerprints: {},
          }),
        publishChanges: async () =>
          defaultPublishOutput({
            headSha: "b".repeat(40),
            committed: true,
            committedTreeOid: null,
          }),
      });
      const fakeAheadCommitRes = await runShipPublish(
        { hostId: "host_1", root: "/tmp/repo", confirm: true, nowMs: () => r7Clock },
        fakeAheadCommitSetup.deps,
      );
      expect(fakeAheadCommitRes).toMatchObject({
        status: "unknown",
        errorCode: "unknown_outcome",
      });
      expect(store.listAudit({ limit: 1 })[0]!.action).toBe("publish.unknown_outcome");

      r7Clock += 500;
      const wrongExistingPrNumSetup = makeDeps(store, {
        inspectPublishContext: async () =>
          baseContext({
            existingPr: baseExistingPr({ number: 55, url: "https://github.com/acme/demo/pull/55" }),
          }),
        publishChanges: async (input) =>
          defaultPublishOutput({
            committed: true,
            committedTreeOid: input.expectedTreeOid,
            prCreated: true,
            prNumber: 55,
            prUrl: "https://github.com/acme/demo/pull/55",
          }),
      });
      const wrongExistingPrNumRes = await runShipPublish(
        { hostId: "host_1", root: "/tmp/repo", confirm: true, nowMs: () => r7Clock },
        wrongExistingPrNumSetup.deps,
      );
      expect(wrongExistingPrNumRes).toMatchObject({
        status: "unknown",
        errorCode: "unknown_outcome",
      });
    }

    // F4/F5 (orchestration R7): includeFiles forwarded, dry-run PR summary uses expectedCommitPaths only, and expectedTreeOid bound (OID vs null)
    const seenIncludeFiles: Array<readonly string[] | undefined> = [];
    const expectedCandidateTree = "e".repeat(40);
    const expectedLiveIndexTree = "f".repeat(40);
    const splitOrchSetup = makeDeps(store, {
      inspectPublishContext: async ({ includeFiles }) => {
        seenIncludeFiles.push(includeFiles);
        return baseContext({
          inspection: baseInspection({ changedFiles: ["a.ts", "b.ts"] }),
          commitSubjects: [],
          diffText: "+ export const b = 2;\n",
          stagedFiles: ["a.ts"],
          candidateCommitPaths: ["b.ts"],
          candidateTreeOid: expectedCandidateTree,
          indexTreeOid: expectedLiveIndexTree,
          fileFingerprints: fingerprintsFor(["a.ts", "b.ts"]),
        });
      },
    });
    const splitDryRes = await runShipPublish(
      {
        hostId: "host_1",
        root: "/tmp/repo",
        includeFiles: ["a.ts", "b.ts"],
        dryRun: true,
        nowMs: () => 38_000,
      },
      splitOrchSetup.deps,
    );
    expect(splitDryRes.status).toBe("dry_run");
    if (splitDryRes.status === "dry_run") {
      expect(splitDryRes.preflight.plan?.expectedIndexTreeOid).toBe(expectedLiveIndexTree);
      expect(splitDryRes.commitMessage).toContain("1 file");
      expect(splitDryRes.prBody).toContain("b.ts");
      expect(splitDryRes.prBody).not.toContain("a.ts");
      expect(splitDryRes.prBody).toContain("1 file");
    }

    const splitOrchRes = await runShipPublish(
      {
        hostId: "host_1",
        root: "/tmp/repo",
        includeFiles: ["a.ts", "b.ts"],
        confirm: true,
        nowMs: () => 39_000,
      },
      splitOrchSetup.deps,
    );
    expect(splitOrchRes.status).toBe("published");
    expect(seenIncludeFiles).toContainEqual(["a.ts", "b.ts"]);
    expect(splitOrchSetup.publishCalls[0]).toMatchObject({
      filesToStage: ["a.ts", "b.ts"],
      expectedCommitPaths: ["b.ts"],
      expectedTreeOid: expectedCandidateTree,
      expectedIndexTreeOid: expectedLiveIndexTree,
    });

    const aheadOnlySetup = makeDeps(store, {
      inspectPublishContext: async () =>
        baseContext({
          inspection: baseInspection({ changedFiles: [] }),
          aheadCount: 1,
          stagedFiles: [],
          candidateCommitPaths: [],
          candidateTreeOid: null,
          fileFingerprints: {},
        }),
    });
    const aheadOnlyRes = await runShipPublish(
      { hostId: "host_1", root: "/tmp/repo", confirm: true, nowMs: () => 39_500 },
      aheadOnlySetup.deps,
    );
    expect(aheadOnlyRes.status).toBe("published");
    expect(aheadOnlySetup.publishCalls[0]).toMatchObject({
      expectedCommitPaths: [],
      expectedTreeOid: null,
    });

    // F5: Forward wall-clock jump does not satisfy dwell when monotonic clock barely advances
    let wallClock = 40_000;
    let monoClock = 1_000;
    const wallJumpSetup = makeDeps(store, {
      requestInput: async () => {
        wallClock += 60_000;
        monoClock += 100;
        return { outcome: "submitted", value: { approved: true } };
      },
    });
    const wallJumpRes = await runShipPublish(
      {
        hostId: "host_1",
        root: "/tmp/repo",
        threadId: "thr_1",
        nowMs: () => wallClock,
        monotonicMs: () => monoClock,
      },
      wallJumpSetup.deps,
    );
    expect(wallJumpRes).toMatchObject({
      status: "rejected",
      reason: "Confirmation submitted before 3.5s dwell period elapsed.",
    });
    expect(wallJumpSetup.publishCalls).toHaveLength(0);
    expect(store.listAudit({ limit: 1 })[0]).toMatchObject({
      action: "publish.dwell_rejected",
      ts: 100_000,
    });

    // F5: Forward wall-clock jump using default monotonic clock (omitted monotonicMs) also fails dwell
    let wallJumpDefaultClock = 200_000;
    const defaultMonoSetup = makeDeps(store, {
      requestInput: async () => {
        wallJumpDefaultClock += 60_000;
        return { outcome: "submitted", value: { approved: true } };
      },
    });
    const defaultMonoRes = await runShipPublish(
      {
        hostId: "host_1",
        root: "/tmp/repo",
        threadId: "thr_1",
        nowMs: () => wallJumpDefaultClock,
      },
      defaultMonoSetup.deps,
    );
    expect(defaultMonoRes.status).toBe("rejected");
    expect(defaultMonoSetup.publishCalls).toHaveLength(0);
    expect(store.listAudit({ limit: 1 })[0]!.action).toBe("publish.dwell_rejected");

    // F5: Non-finite monotonic clock values reject safely without bypassing dwell
    for (const badMono of [Number.NaN, Number.POSITIVE_INFINITY]) {
      const badMonoSetup = makeDeps(store, {
        requestInput: async () => ({ outcome: "submitted", value: { approved: true } }),
      });
      const badMonoRes = await runShipPublish(
        {
          hostId: "host_1",
          root: "/tmp/repo",
          threadId: "thr_1",
          nowMs: () => 300_000,
          monotonicMs: () => badMono,
        },
        badMonoSetup.deps,
      );
      expect(badMonoRes.status).toBe("rejected");
      expect(badMonoSetup.publishCalls).toHaveLength(0);
    }
  });

  it("hides raw push URL from public results, requires verified push/remote-tip for existing PRs, and checks ok:false receipts (F4, F5, F6 R9)", async () => {
    const store = createTestStore();
    let clock = 1000;

    // F4 (R9): SSH URL containing a synthetic local value in username is passed only to publishChanges, never public results or audit logs
    const secretSshUrl = "ssh://synthetic_local_secret_user@github.com:22/acme/demo.git";
    const sshPreviewSetup = makeDeps(store, {
      inspectPublishContext: async () =>
        baseContext({
          inspection: baseInspection({
            remotes: [{ name: "origin", url: secretSshUrl, kind: "push" }],
          }),
          rawPushRemoteUrl: secretSshUrl,
        }),
    });

    const dryRes = await runShipPublish(
      { hostId: "host_1", root: "/tmp/repo", dryRun: true, nowMs: () => (clock += 500) },
      sshPreviewSetup.deps,
    );
    expect(dryRes.status).toBe("dry_run");
    expect("remoteUrl" in dryRes.preflight.plan!).toBe(false);
    expect(JSON.stringify(dryRes)).not.toContain("synthetic_local_secret_user");
    expect(JSON.stringify(dryRes)).not.toContain("ssh://");

    const confirmReqRes = await runShipPublish(
      { hostId: "host_1", root: "/tmp/repo", nowMs: () => (clock += 500) },
      sshPreviewSetup.deps,
    );
    expect(confirmReqRes.status).toBe("confirmation_required");
    expect(JSON.stringify(confirmReqRes)).not.toContain("synthetic_local_secret_user");

    const pubSshRes = await runShipPublish(
      { hostId: "host_1", root: "/tmp/repo", confirm: true, nowMs: () => (clock += 500) },
      sshPreviewSetup.deps,
    );
    expect(pubSshRes.status).toBe("published");
    expect(sshPreviewSetup.publishCalls[0]?.expectedRemoteUrl).toBe(secretSshUrl);
    expect(JSON.stringify(pubSshRes)).not.toContain("synthetic_local_secret_user");
    expect(store.listAudit({ limit: 1 })[0]!.detailJson).not.toContain("synthetic_local_secret_user");

    // F5 (R9) + F2 (R10): Existing PR with aheadCount === 0 requires pushed=true unless BOTH preflight headRefOid and live mutation remoteHeadSha match inspection.headSha
    for (const [prOid, remoteOid, pushed, expectedStatus] of [
      ["a".repeat(40), "c".repeat(40), false, "unknown"],
      ["a".repeat(40), null, false, "unknown"],
      ["a".repeat(40), "a".repeat(40), false, "published"],
      ["c".repeat(40), "a".repeat(40), false, "unknown"],
      ["", "a".repeat(40), false, "unknown"],
      ["a".repeat(40), "c".repeat(40), true, "unknown"],
      ["c".repeat(40), "a".repeat(40), true, "published"],
      ["a".repeat(40), "a".repeat(40), true, "published"],
    ] as const) {
      const existingTipSetup = makeDeps(store, {
        inspectPublishContext: async () =>
          baseContext({
            inspection: baseInspection({ headSha: "a".repeat(40), changedFiles: [] }),
            aheadCount: 0,
            stagedFiles: [],
            candidateCommitPaths: [],
            candidateTreeOid: null,
            fileFingerprints: {},
            existingPr: baseExistingPr({ number: 55, url: "https://github.com/acme/demo/pull/55", headRefOid: prOid }),
          }),
        publishChanges: async (input) =>
          defaultPublishOutput({
            branch: input.targetBranch,
            headSha: input.expectedHeadSha,
            committed: false,
            committedTreeOid: null,
            pushed,
            remoteHeadSha: remoteOid,
            prNumber: 55,
            prUrl: "https://github.com/acme/demo/pull/55",
            prCreated: false,
          }),
      });
      const existingTipRes = await runShipPublish(
        { hostId: "host_1", root: "/tmp/repo", confirm: true, nowMs: () => (clock += 500) },
        existingTipSetup.deps,
      );
      expect(existingTipRes.status).toBe(expectedStatus);
      expect(store.listAudit({ limit: 1 })[0]!.action).toBe(
        expectedStatus === "published" ? "publish.succeeded" : "publish.unknown_outcome",
      );
    }

    // F6 (R9) + F2/F3 (R10): Contradictory ok:true / ok:false receipts, phase violations, malformed observedHeadSha/remoteHeadSha, and getters fail closed as unknown_outcome
    const throwingObservedGetter = defaultPublishOutput({
      ok: false,
      committed: false,
      committedTreeOid: null,
      headSha: null,
      pushed: false,
      prCreated: false,
      prNumber: null,
      prUrl: null,
      errorCode: "head_mismatch",
    });
    Object.defineProperty(throwingObservedGetter, "observedHeadSha", {
      enumerable: true,
      get() {
        throw new Error("PASSWORD=observed-getter-boom");
      },
    });
    const throwingRemoteGetter = defaultPublishOutput({
      ok: true,
    });
    Object.defineProperty(throwingRemoteGetter, "remoteHeadSha", {
      enumerable: true,
      get() {
        throw new Error("PASSWORD=remote-getter-boom");
      },
    });

    for (const contradictoryReply of [
      throwingObservedGetter as unknown as PublishChangesOutput,
      throwingRemoteGetter as unknown as PublishChangesOutput,
      defaultPublishOutput({
        error: "PASSWORD=unexpected-error-on-ok-true",
      }),
      defaultPublishOutput({
        observedHeadSha: "f".repeat(40),
      }),
      defaultPublishOutput({
        remoteHeadSha: "PASSWORD=remote-leak" as never,
      }),
      defaultPublishOutput({
        ok: false,
        committed: false,
        committedTreeOid: null,
        headSha: null,
        observedHeadSha: "PASSWORD=obs-leak" as never,
        pushed: false,
        prCreated: false,
        prNumber: null,
        prUrl: null,
        errorCode: "head_mismatch",
      }),
      defaultPublishOutput({
        ok: false,
        committed: true,
        committedTreeOid: "0".repeat(40),
        headSha: "b".repeat(40),
        pushed: true,
        prCreated: false,
        prNumber: null,
        prUrl: null,
        errorCode: "pr_create_failed",
        error: "PASSWORD=wrong-tree-pushed",
      }),
      defaultPublishOutput({
        ok: false,
        committed: false,
        committedTreeOid: "d".repeat(40),
        headSha: "a".repeat(40),
        pushed: false,
        prCreated: false,
        prNumber: null,
        prUrl: null,
        errorCode: "git_stage_failed",
      }),
      defaultPublishOutput({
        ok: false,
        committed: false,
        committedTreeOid: null,
        headSha: "a".repeat(40),
        pushed: true,
        prCreated: false,
        prNumber: null,
        prUrl: null,
        errorCode: "git_push_failed",
      }),
      // F3 (R10): git_push_failed with pushed=true (even when commit matches) is contradictory -> unknown_outcome
      defaultPublishOutput({
        ok: false,
        committed: true,
        committedTreeOid: "d".repeat(40),
        headSha: "b".repeat(40),
        pushed: true,
        prCreated: false,
        prNumber: null,
        prUrl: null,
        errorCode: "git_push_failed",
      }),
      // F3 (R10): pre-commit pin_drift claiming pushed=true or committed=true is contradictory -> unknown_outcome
      defaultPublishOutput({
        ok: false,
        committed: true,
        committedTreeOid: "d".repeat(40),
        headSha: "b".repeat(40),
        pushed: true,
        prCreated: false,
        prNumber: null,
        prUrl: null,
        errorCode: "pin_drift",
      }),
      defaultPublishOutput({
        ok: false,
        committed: true,
        committedTreeOid: "d".repeat(40),
        headSha: "b".repeat(40),
        pushed: false,
        prCreated: false,
        prNumber: null,
        prUrl: null,
        errorCode: "pin_drift",
      }),
      // F3 (R10): head_mismatch with committed=true, drifted OID placed in headSha, or observedHeadSha === expectedHeadSha
      defaultPublishOutput({
        ok: false,
        committed: true,
        committedTreeOid: "d".repeat(40),
        headSha: "b".repeat(40),
        observedHeadSha: "b".repeat(40),
        pushed: false,
        prCreated: false,
        prNumber: null,
        prUrl: null,
        errorCode: "head_mismatch",
      }),
      defaultPublishOutput({
        ok: false,
        committed: false,
        committedTreeOid: null,
        headSha: "f".repeat(40),
        observedHeadSha: null,
        pushed: false,
        prCreated: false,
        prNumber: null,
        prUrl: null,
        errorCode: "head_mismatch",
      }),
      defaultPublishOutput({
        ok: false,
        committed: false,
        committedTreeOid: null,
        headSha: null,
        observedHeadSha: "a".repeat(40),
        pushed: false,
        prCreated: false,
        prNumber: null,
        prUrl: null,
        errorCode: "head_mismatch",
      }),
      defaultPublishOutput({
        ok: false,
        committed: false,
        committedTreeOid: null,
        headSha: "a".repeat(40),
        observedHeadSha: "f".repeat(40),
        pushed: false,
        prCreated: false,
        prNumber: null,
        prUrl: null,
        errorCode: "branch_mismatch",
      }),
      // F3 (R10): pr_create_failed without push (or claiming prCreated=true) fails closed
      defaultPublishOutput({
        ok: false,
        committed: true,
        committedTreeOid: "d".repeat(40),
        headSha: "b".repeat(40),
        pushed: false,
        prCreated: false,
        prNumber: null,
        prUrl: null,
        errorCode: "pr_create_failed",
      }),
      defaultPublishOutput({
        ok: false,
        committed: true,
        committedTreeOid: "d".repeat(40),
        headSha: "b".repeat(40),
        pushed: true,
        prCreated: true,
        prNumber: 99,
        prUrl: "https://github.com/acme/demo/pull/99",
        errorCode: "pr_create_failed",
      }),
      defaultPublishOutput({
        ok: false,
        committed: true,
        committedTreeOid: "d".repeat(40),
        headSha: "b".repeat(40),
        observedHeadSha: "a".repeat(40),
        pushed: false,
        prCreated: false,
        prNumber: null,
        prUrl: null,
        errorCode: "git_push_failed",
      }),
      defaultPublishOutput({
        ok: false,
        committed: true,
        committedTreeOid: "d".repeat(40),
        headSha: "a".repeat(40),
        pushed: false,
        prCreated: false,
        prNumber: null,
        prUrl: null,
        errorCode: "git_commit_failed",
      }),
      defaultPublishOutput({
        ok: false,
        committed: false,
        committedTreeOid: null,
        headSha: "b".repeat(40),
        pushed: false,
        prCreated: false,
        prNumber: null,
        prUrl: null,
        errorCode: "git_commit_failed",
      }),
      defaultPublishOutput({
        ok: false,
        committed: true,
        committedTreeOid: "d".repeat(40),
        headSha: "b".repeat(40),
        pushed: false,
        prCreated: true,
        prNumber: 99,
        prUrl: "https://github.com/acme/demo/pull/99",
        errorCode: "mutation_failed",
      }),
      defaultPublishOutput({
        ok: false,
        committed: true,
        committedTreeOid: "d".repeat(40),
        headSha: "b".repeat(40),
        pushed: true,
        prCreated: false,
        prNumber: 99,
        prUrl: "https://github.com/acme/demo/pull/99",
        errorCode: "pr_create_failed",
      }),
    ] as const) {
      const badReceiptSetup = makeDeps(store, {
        publishChanges: async () => contradictoryReply,
      });
      const badReceiptRes = await runShipPublish(
        { hostId: "host_1", root: "/tmp/repo", confirm: true, nowMs: () => (clock += 500) },
        badReceiptSetup.deps,
      );
      expect(badReceiptRes).toMatchObject({
        status: "unknown",
        errorCode: "unknown_outcome",
      });
      expect(JSON.stringify(badReceiptRes)).not.toContain("PASSWORD=");
      expect(store.listAudit({ limit: 1 })[0]!.action).toBe("publish.unknown_outcome");
    }

    // F6 (R9) + F3 (R10): Claiming commit/push/prCreated on expectedCurrentBranch when createBranch=true, ahead-only push without expectedHeadSha, git_commit_failed on ahead-only plan, and wrong existingPr fail closed
    {
      const branchContradictSetup = makeDeps(store, {
        inspectPublishContext: async () =>
          baseContext({
            inspection: baseInspection({ branch: "main", changedFiles: ["src/index.ts"] }),
          }),
        publishChanges: async () =>
          defaultPublishOutput({
            ok: false,
            branch: "main",
            committed: true,
            committedTreeOid: "d".repeat(40),
            headSha: "b".repeat(40),
            pushed: false,
            prCreated: false,
            prNumber: null,
            prUrl: null,
            errorCode: "git_push_failed",
          }),
      });
      const branchContradictRes = await runShipPublish(
        { hostId: "host_1", root: "/tmp/repo", confirm: true, nowMs: () => (clock += 500) },
        branchContradictSetup.deps,
      );
      expect(branchContradictRes.status).toBe("unknown");

      const aheadCommitErrSetup = makeDeps(store, {
        inspectPublishContext: async () =>
          baseContext({
            inspection: baseInspection({ changedFiles: [] }),
            aheadCount: 1,
            stagedFiles: [],
            candidateCommitPaths: [],
            candidateTreeOid: null,
            fileFingerprints: {},
          }),
        publishChanges: async () =>
          defaultPublishOutput({
            ok: false,
            committed: false,
            committedTreeOid: null,
            headSha: null,
            pushed: false,
            prCreated: false,
            prNumber: null,
            prUrl: null,
            errorCode: "git_commit_failed",
          }),
      });
      const aheadCommitErrRes = await runShipPublish(
        { hostId: "host_1", root: "/tmp/repo", confirm: true, nowMs: () => (clock += 500) },
        aheadCommitErrSetup.deps,
      );
      expect(aheadCommitErrRes.status).toBe("unknown");

      const aheadPushMismatchSetup = makeDeps(store, {
        inspectPublishContext: async () =>
          baseContext({
            inspection: baseInspection({ changedFiles: [] }),
            aheadCount: 1,
            stagedFiles: [],
            candidateCommitPaths: [],
            candidateTreeOid: null,
            fileFingerprints: {},
          }),
        publishChanges: async () =>
          defaultPublishOutput({
            ok: false,
            committed: false,
            committedTreeOid: null,
            headSha: null,
            pushed: true,
            prCreated: false,
            prNumber: null,
            prUrl: null,
            errorCode: "pr_create_failed",
          }),
      });
      const aheadPushMismatchRes = await runShipPublish(
        { hostId: "host_1", root: "/tmp/repo", confirm: true, nowMs: () => (clock += 500) },
        aheadPushMismatchSetup.deps,
      );
      expect(aheadPushMismatchRes.status).toBe("unknown");

      const existingPrBadNumSetup = makeDeps(store, {
        inspectPublishContext: async () =>
          baseContext({
            existingPr: baseExistingPr({ number: 55, url: "https://github.com/acme/demo/pull/55" }),
          }),
        publishChanges: async () =>
          defaultPublishOutput({
            ok: false,
            committed: true,
            committedTreeOid: "d".repeat(40),
            headSha: "b".repeat(40),
            pushed: true,
            prCreated: false,
            prNumber: 99,
            prUrl: null,
            errorCode: "mutation_failed",
          }),
      });
      const existingPrBadNumRes = await runShipPublish(
        { hostId: "host_1", root: "/tmp/repo", confirm: true, nowMs: () => (clock += 500) },
        existingPrBadNumSetup.deps,
      );
      expect(existingPrBadNumRes.status).toBe("unknown");
    }

    // F3 (R10): Valid pre-mutation drift receipts preserve observedHeadSha + headSha=null as status="failed" / publish.failed
    for (const [driftCode, driftObsOid, expectedErrMsg] of [
      ["head_mismatch", "f".repeat(40), "Repository HEAD changed before mutation."],
      ["branch_mismatch", "f".repeat(40), "Checked-out branch changed before mutation."],
      ["pin_drift", "a".repeat(40), "Checkout safety pins drifted before mutation."],
    ] as const) {
      const driftSetup = makeDeps(store, {
        publishChanges: async () =>
          defaultPublishOutput({
            ok: false,
            branch: "feat/demo",
            headSha: null,
            observedHeadSha: driftObsOid,
            committed: false,
            committedTreeOid: null,
            pushed: false,
            remoteHeadSha: null,
            prCreated: false,
            prNumber: null,
            prUrl: null,
            errorCode: driftCode,
            error: "PASSWORD=drift-secret",
          }),
      });
      const driftRes = await runShipPublish(
        { hostId: "host_1", root: "/tmp/repo", confirm: true, nowMs: () => (clock += 500) },
        driftSetup.deps,
      );
      expect(driftRes.status).toBe("failed");
      if (driftRes.status === "failed") {
        expect(driftRes.publish).toMatchObject({
          ok: false,
          headSha: null,
          observedHeadSha: driftObsOid,
          committed: false,
          pushed: false,
          errorCode: driftCode,
          error: expectedErrMsg,
        });
      }
      expect(JSON.stringify(driftRes)).not.toContain("PASSWORD=drift-secret");
      const driftAudit = store.listAudit({ limit: 1 })[0]!;
      expect(driftAudit.action).toBe("publish.failed");
      expect(JSON.parse(driftAudit.detailJson)).toMatchObject({
        headSha: null,
        observedHeadSha: driftObsOid,
        errorCode: driftCode,
      });
    }

    // F6 (R9) + F3 (R10): Verified partial progress on ok=false returns status="failed" and preserves verified fields + remoteHeadSha while stripping raw errors
    for (const [partialReply, expectedError] of [
      [
        defaultPublishOutput({
          ok: false,
          committed: true,
          committedTreeOid: "d".repeat(40),
          headSha: "b".repeat(40),
          observedHeadSha: "b".repeat(40),
          pushed: false,
          remoteHeadSha: "c".repeat(40),
          prCreated: false,
          prNumber: null,
          prUrl: null,
          errorCode: "git_push_failed",
          error: "PASSWORD=push-partial-secret",
        }),
        "Git push failed.",
      ],
      [
        defaultPublishOutput({
          ok: false,
          committed: true,
          committedTreeOid: "d".repeat(40),
          headSha: "b".repeat(40),
          observedHeadSha: "b".repeat(40),
          pushed: true,
          remoteHeadSha: "b".repeat(40),
          prCreated: false,
          prNumber: null,
          prUrl: null,
          errorCode: "pr_create_failed",
          error: "PASSWORD=pr-partial-secret",
        }),
        "Failed to create or update pull request.",
      ],
    ] as const) {
      const partialSetup = makeDeps(store, {
        publishChanges: async () => partialReply,
      });
      const partialRes = await runShipPublish(
        { hostId: "host_1", root: "/tmp/repo", confirm: true, nowMs: () => (clock += 500) },
        partialSetup.deps,
      );
      expect(partialRes.status).toBe("failed");
      if (partialRes.status === "failed") {
        expect(partialRes.publish).toMatchObject({
          ok: false,
          branch: "feat/demo",
          headSha: "b".repeat(40),
          observedHeadSha: "b".repeat(40),
          committed: true,
          committedTreeOid: "d".repeat(40),
          pushed: partialReply.pushed,
          remoteHeadSha: partialReply.remoteHeadSha,
          error: expectedError,
        });
      }
      expect(JSON.stringify(partialRes)).not.toContain("PASSWORD=");
      const audit = store.listAudit({ limit: 1 })[0]!;
      expect(audit.action).toBe("publish.failed");
      expect(audit.detailJson).not.toContain("PASSWORD=");
    }

    const existingPartialSetup = makeDeps(store, {
      inspectPublishContext: async () =>
        baseContext({
          existingPr: baseExistingPr({ number: 55, url: "https://github.com/acme/demo/pull/55" }),
        }),
      publishChanges: async () =>
        defaultPublishOutput({
          ok: false,
          committed: true,
          committedTreeOid: "d".repeat(40),
          headSha: "b".repeat(40),
          pushed: true,
          prCreated: false,
          prNumber: 55,
          prUrl: "https://github.com/ACME/DEMO/pull/55",
          errorCode: "mutation_failed",
          error: "PASSWORD=existing-partial-secret",
        }),
    });
    const existingPartialRes = await runShipPublish(
      { hostId: "host_1", root: "/tmp/repo", confirm: true, nowMs: () => (clock += 500) },
      existingPartialSetup.deps,
    );
    expect(existingPartialRes.status).toBe("failed");
    if (existingPartialRes.status === "failed") {
      expect(existingPartialRes.publish).toMatchObject({
        ok: false,
        committed: true,
        committedTreeOid: "d".repeat(40),
        pushed: true,
        prNumber: 55,
        prUrl: "https://github.com/acme/demo/pull/55",
        errorCode: "mutation_failed",
      });
    }

    // F3 (R11): Gate staging errors on filesToStage, commit errors on expectedCommitPaths, and push failures on required commit completion
    {
      const stageNoCommitCtx = baseContext({
        inspection: baseInspection({ changedFiles: ["a.ts"] }),
        aheadCount: 1,
        stagedFiles: [],
        candidateCommitPaths: [],
        candidateTreeOid: null,
        fileFingerprints: fingerprintsFor(["a.ts"]),
      });
      for (const allowedCode of ["git_stage_failed", "fingerprint_mismatch", "commit_delta_mismatch"] as const) {
        const res = await runShipPublish(
          { hostId: "host_1", root: "/tmp/repo", confirm: true, nowMs: () => (clock += 500) },
          makeDeps(store, {
            inspectPublishContext: async () => stageNoCommitCtx,
            publishChanges: async () =>
              defaultPublishOutput({
                ok: false,
                headSha: null,
                committed: false,
                committedTreeOid: null,
                pushed: false,
                prCreated: false,
                prNumber: null,
                prUrl: null,
                errorCode: allowedCode,
              }),
          }).deps,
        );
        expect(res.status).toBe("failed");
        expect(store.listAudit({ limit: 1 })[0]!.action).toBe("publish.failed");
      }

      const stageNoCommitDisallowedCommitErr = await runShipPublish(
        { hostId: "host_1", root: "/tmp/repo", confirm: true, nowMs: () => (clock += 500) },
        makeDeps(store, {
          inspectPublishContext: async () => stageNoCommitCtx,
          publishChanges: async () =>
            defaultPublishOutput({
              ok: false,
              headSha: null,
              committed: false,
              committedTreeOid: null,
              pushed: false,
              prCreated: false,
              prNumber: null,
              prUrl: null,
              errorCode: "git_commit_failed",
            }),
        }).deps,
      );
      expect(stageNoCommitDisallowedCommitErr.status).toBe("unknown");
      expect(store.listAudit({ limit: 1 })[0]!.action).toBe("publish.unknown_outcome");

      const noStageAheadCtx = baseContext({
        inspection: baseInspection({ changedFiles: [] }),
        aheadCount: 1,
        stagedFiles: [],
        candidateCommitPaths: [],
        candidateTreeOid: null,
        fileFingerprints: {},
      });
      for (const disallowedCode of ["git_stage_failed", "fingerprint_mismatch"] as const) {
        const res = await runShipPublish(
          { hostId: "host_1", root: "/tmp/repo", confirm: true, nowMs: () => (clock += 500) },
          makeDeps(store, {
            inspectPublishContext: async () => noStageAheadCtx,
            publishChanges: async () =>
              defaultPublishOutput({
                ok: false,
                headSha: null,
                committed: false,
                committedTreeOid: null,
                pushed: false,
                prCreated: false,
                prNumber: null,
                prUrl: null,
                errorCode: disallowedCode,
              }),
          }).deps,
        );
        expect(res.status).toBe("unknown");
        expect(store.listAudit({ limit: 1 })[0]!.action).toBe("publish.unknown_outcome");
      }

      const aheadPushFailRes = await runShipPublish(
        { hostId: "host_1", root: "/tmp/repo", confirm: true, nowMs: () => (clock += 500) },
        makeDeps(store, {
          inspectPublishContext: async () => noStageAheadCtx,
          publishChanges: async () =>
            defaultPublishOutput({
              ok: false,
              headSha: "a".repeat(40),
              committed: false,
              committedTreeOid: null,
              pushed: false,
              remoteHeadSha: "c".repeat(40),
              prCreated: false,
              prNumber: null,
              prUrl: null,
              errorCode: "git_push_failed",
            }),
        }).deps,
      );
      expect(aheadPushFailRes.status).toBe("failed");
      expect(store.listAudit({ limit: 1 })[0]!.action).toBe("publish.failed");

      const commitRequiredPushFailMissingCommit = await runShipPublish(
        { hostId: "host_1", root: "/tmp/repo", confirm: true, nowMs: () => (clock += 500) },
        makeDeps(store, {
          publishChanges: async () =>
            defaultPublishOutput({
              ok: false,
              headSha: null,
              committed: false,
              committedTreeOid: null,
              pushed: false,
              prCreated: false,
              prNumber: null,
              prUrl: null,
              errorCode: "git_push_failed",
            }),
        }).deps,
      );
      expect(commitRequiredPushFailMissingCommit.status).toBe("unknown");
      expect(store.listAudit({ limit: 1 })[0]!.action).toBe("publish.unknown_outcome");
    }
  });
});
