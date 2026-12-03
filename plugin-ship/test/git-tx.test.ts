import { execFile, spawn, spawnSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync, renameSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { copyFile, chmod, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { buildEffectiveGitEnvs } from "../host.js";
import {
  PUBLISH_GIT_TX_LOCKS_FILENAME,
  PUBLISH_LOCK_FILENAME,
  PUBLISH_LOCK_OWNER_FILENAME,
  PUBLISH_RECOVERY_FILENAME,
  PUBLISH_REF_LOCKS_FILENAME,
  acquireCheckoutPublishLock,
  defaultFsyncDirectory,
  defaultFsyncFile,
  readFrozenIndexFileTree,
  recoverPendingPublishAt,
  releaseCheckoutPublishLock,
  runAtomicLockedPublishTransaction,
  sha256FileNoFollow,
} from "../src/publish/git-tx.js";

const execFileAsync = promisify(execFile);
const dirs: string[] = [];

afterEach(async () => {
  for (const d of dirs.splice(0)) {
    await rm(d, { recursive: true, force: true });
  }
});

function isolatedGitEnv(homeDir: string): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined || k.startsWith("GIT_")) continue;
    out[k] = v;
  }
  out.HOME = homeDir;
  out.XDG_CONFIG_HOME = join(homeDir, ".config");
  out.GIT_CONFIG_NOSYSTEM = "1";
  return out;
}

async function git(cwd: string, env: NodeJS.ProcessEnv, ...args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, { cwd, env });
  return stdout.trim();
}

async function setupRepo(refFormat: "files" | "reftable" = "files"): Promise<{
  root: string;
  env: NodeJS.ProcessEnv;
}> {
  const root = await mkdtemp(join(tmpdir(), `ship-gittx-${refFormat}-`));
  dirs.push(root);
  const env = isolatedGitEnv(root);
  await execFileAsync(
    "git",
    ["init", `--ref-format=${refFormat}`, "--initial-branch=main", root],
    { env },
  );
  await git(root, env, "config", "user.name", "GitTx Test");
  await git(root, env, "config", "user.email", "gittx@example.com");
  await git(root, env, "remote", "add", "origin", "https://github.com/octocat/hello-world.git");
  await writeFile(join(root, "index.ts"), "export const v = 1;\n", "utf8");
  await git(root, env, "add", "index.ts");
  await git(root, env, "commit", "-m", "initial");
  return { root, env };
}

async function stageCandidateTree(
  repoDir: string,
  env: NodeJS.ProcessEnv,
  filesToStage: readonly string[],
): Promise<{
  headSha: string;
  gitDir: string;
  commonDir: string;
  indexTreeOid: string;
  candidateTreeOid: string | null;
}> {
  const headSha = await git(repoDir, env, "rev-parse", "HEAD");
  const gitDir = await git(repoDir, env, "rev-parse", "--path-format=absolute", "--git-dir");
  const commonDir = await git(repoDir, env, "rev-parse", "--path-format=absolute", "--git-common-dir");
  const idxDir = await mkdtemp(join(tmpdir(), "ship-gittx-idx-"));
  try {
    const idxCopy = join(idxDir, "index");
    await copyFile(join(gitDir, "index"), idxCopy);
    const idxEnv: NodeJS.ProcessEnv = { ...env, GIT_INDEX_FILE: idxCopy };
    const indexTreeOid = await git(repoDir, idxEnv, "-c", "core.splitIndex=false", "write-tree");
    if (filesToStage.length === 0) {
      return { headSha, gitDir, commonDir, indexTreeOid, candidateTreeOid: null };
    }
    await execFileAsync(
      "git",
      ["-c", "core.splitIndex=false", "add", "--", ...filesToStage],
      { cwd: repoDir, env: idxEnv },
    );
    const candTree = await git(repoDir, idxEnv, "-c", "core.splitIndex=false", "write-tree");
    return {
      headSha,
      gitDir,
      commonDir,
      indexTreeOid,
      candidateTreeOid: candTree === indexTreeOid ? null : candTree,
    };
  } finally {
    await rm(idxDir, { recursive: true, force: true });
  }
}

const gitTxTsPath = resolve(dirname(fileURLToPath(import.meta.url)), "../src/publish/git-tx.ts");

const registerTsHooksSnippet = `
  import { registerHooks } from "node:module";
  import { existsSync, readFileSync } from "node:fs";
  import { fileURLToPath, pathToFileURL } from "node:url";
  registerHooks({
    resolve(specifier, context, nextResolve) {
      try { return nextResolve(specifier, context); } catch (err) {
        if (specifier.endsWith(".js") && context.parentURL?.startsWith("file:")) {
          const tsUrl = new URL(specifier.slice(0, -3) + ".ts", context.parentURL);
          if (existsSync(fileURLToPath(tsUrl))) return nextResolve(tsUrl.href, context);
        }
        throw err;
      }
    },
  });
`;

async function spawnAndKillTxAtPhase(opts: {
  root: string;
  env: NodeJS.ProcessEnv;
  headSha: string;
  indexTreeOid: string;
  candidateTreeOid: string;
  filesToStage: readonly string[];
  targetBranch: string;
  phase:
    | "after_lock"
    | "before_journal_staged"
    | "after_ref_prepare"
    | "kill_update_ref_in_prepare"
    | "before_index_rename";
  assertWhileLocked?: () => Promise<void>;
}): Promise<void> {
  const childScript = `
    ${registerTsHooksSnippet}
    const { runAtomicLockedPublishTransaction } = await import(pathToFileURL(process.env.SHIP_GIT_TX_TS).href);
    const phase = process.env.SHIP_CRASH_PHASE;
    const files = JSON.parse(process.env.SHIP_FILES);
    const waitPidDead = async (pid) => {
      for (let i = 0; i < 200; i++) {
        try {
          const st = readFileSync("/proc/" + pid + "/stat", "utf8");
          const rp = st.lastIndexOf(")");
          if (rp === -1 || st.slice(rp + 2).trim().split(/\\s+/u)[0] === "Z") return;
        } catch {
          return;
        }
        await new Promise((r) => setTimeout(r, 15));
      }
    };
    const ready = () => {
      process.stdout.write("READY_TO_KILL\\n");
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60_000);
    };
    const res = await runAtomicLockedPublishTransaction({
      repoDir: process.env.SHIP_CRASH_REPO,
      createBranch: true,
      targetBranch: process.env.SHIP_TARGET_BRANCH,
      expectedCurrentBranch: "main",
      expectedHeadSha: process.env.SHIP_HEAD_SHA,
      expectedIndexTreeOid: process.env.SHIP_IDX_TREE,
      expectedTreeOid: process.env.SHIP_CAND_TREE,
      filesToStage: files,
      expectedCommitPaths: files,
      commitMessage: "ship: crash test",
      ...(phase === "after_lock" ? { onAfterIndexLockAcquired: ready } : {}),
      ...(phase === "before_journal_staged"
        ? {
            execCommitTree: async () => {
              ready();
              return { code: 1, stdout: "", stderr: "unreachable" };
            },
          }
        : {}),
      ...(phase === "after_ref_prepare"
        ? {
            onPrepared: () => {
              ready();
              return "commit";
            },
          }
        : {}),
      ...(phase === "kill_update_ref_in_prepare"
        ? {
            onPrepared: async ({ updateRefPid }) => {
              if (!updateRefPid) throw new Error("missing updateRefPid");
              try {
                process.kill(-updateRefPid, "SIGKILL");
              } catch {
                process.kill(updateRefPid, "SIGKILL");
              }
              await waitPidDead(updateRefPid);
              ready();
              return "commit";
            },
          }
        : {}),
      ...(phase === "before_index_rename" ? { onBeforeIndexRename: ready } : {}),
    });
    process.stderr.write("Unexpected return: " + JSON.stringify(res) + "\\n");
    process.exit(2);
  `;

  const child = spawn(process.execPath, ["--input-type=module", "-e", childScript], {
    cwd: opts.root,
    env: {
      ...opts.env,
      SHIP_GIT_TX_TS: gitTxTsPath,
      SHIP_CRASH_REPO: opts.root,
      SHIP_HEAD_SHA: opts.headSha,
      SHIP_IDX_TREE: opts.indexTreeOid,
      SHIP_CAND_TREE: opts.candidateTreeOid,
      SHIP_TARGET_BRANCH: opts.targetBranch,
      SHIP_FILES: JSON.stringify(opts.filesToStage),
      SHIP_CRASH_PHASE: opts.phase,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  let childOut = "";
  let childErr = "";
  child.stdout?.setEncoding("utf8");
  child.stderr?.setEncoding("utf8");
  child.stdout?.on("data", (c: string) => {
    childOut += c;
  });
  child.stderr?.on("data", (c: string) => {
    childErr += c;
  });

  const exitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolveExit) => {
    child.once("close", (code, signal) => resolveExit({ code, signal }));
  });

  try {
    await new Promise<void>((resolveReady, rejectReady) => {
      const timer = setTimeout(
        () => rejectReady(new Error(`Timed out waiting for READY_TO_KILL. out=${childOut} err=${childErr}`)),
        15_000,
      );
      const check = () => {
        if (childOut.includes("READY_TO_KILL\n")) {
          clearTimeout(timer);
          resolveReady();
        }
      };
      child.stdout?.on("data", check);
      child.once("close", (code, signal) => {
        clearTimeout(timer);
        rejectReady(new Error(`Child exited early code=${code} signal=${signal} err=${childErr}`));
      });
    });

    if (opts.assertWhileLocked) {
      await opts.assertWhileLocked();
    }

    child.kill("SIGKILL");
    const exited = await exitPromise;
    expect(exited.signal).toBe("SIGKILL");
  } finally {
    try {
      child.kill("SIGKILL");
    } catch {
      // Ignore already exited child.
    }
  }
}

describe("git-tx transactional commit & crash durability", () => {
  it("enforces Round 15 crash-durability guarantees (per-checkout lock, dir-sync durability, and preparedIndexMtimeSec racy-Git recovery)", async () => {
    // 1. Per-checkout lock serializes transaction & recovery
    {
      const { root, env } = await setupRepo();
      await writeFile(join(root, "f.ts"), "export const a = 1;\n", "utf8");
      const prep = await stageCandidateTree(root, env, ["f.ts"]);
      const lockHandle = acquireCheckoutPublishLock(prep.gitDir);
      expect(lockHandle.ok).toBe(true);
      expect(lstatSync(join(prep.gitDir, PUBLISH_LOCK_FILENAME)).isFile()).toBe(true);
      try {
        const busyRecover = await recoverPendingPublishAt(root, "finish", { env });
        expect(busyRecover).toMatchObject({ ok: false, reason: "lock_busy" });

        const busyTx = await runAtomicLockedPublishTransaction({
          repoDir: root,
          createBranch: true,
          targetBranch: "ship/busy",
          expectedCurrentBranch: "main",
          expectedHeadSha: prep.headSha,
          expectedIndexTreeOid: prep.indexTreeOid,
          expectedTreeOid: prep.candidateTreeOid,
          filesToStage: ["f.ts"],
          expectedCommitPaths: ["f.ts"],
          commitMessage: "ship: busy",
          env,
        });
        expect(busyTx).toMatchObject({ ok: false, stage: "lock" });
      } finally {
        if (lockHandle.ok) releaseCheckoutPublishLock(lockHandle.lock);
      }
    }

    // 2. Rollback syncs ref backend & gitDir BEFORE unlinking journal and fails closed on dir-sync error
    for (const refFormat of ["files", "reftable"] as const) {
      const { root, env } = await setupRepo(refFormat);
      await writeFile(join(root, "mod.ts"), "export const m = 2;\n", "utf8");
      const prep = await stageCandidateTree(root, env, ["mod.ts"]);
      const syncedDirs: string[] = [];

      const txCrash = await runAtomicLockedPublishTransaction({
        repoDir: root,
        createBranch: true,
        targetBranch: "ship/dur/branch",
        expectedCurrentBranch: "main",
        expectedHeadSha: prep.headSha,
        expectedIndexTreeOid: prep.indexTreeOid,
        expectedTreeOid: prep.candidateTreeOid,
        filesToStage: ["mod.ts"],
        expectedCommitPaths: ["mod.ts"],
        commitMessage: "ship: dur commit",
        env,
        onBeforeIndexRename: () => {
          throw new Error("simulated post-commit crash");
        },
      });
      expect(txCrash).toMatchObject({ ok: false, stage: "index_install", recoveryPending: true });
      expect(lstatSync(join(prep.gitDir, PUBLISH_RECOVERY_FILENAME)).isFile()).toBe(true);
      expect(lstatSync(join(prep.gitDir, "index.lock")).isFile()).toBe(true);

      const rbSyncErr = await recoverPendingPublishAt(root, "rollback", {
        env,
        fsyncDirectory: (d) => {
          syncedDirs.push(d);
          if (d === prep.gitDir && syncedDirs.filter((x) => x === prep.gitDir).length >= 2) {
            throw new Error("EIO simulated dir sync error");
          }
          defaultFsyncDirectory(d);
        },
      });
      expect(rbSyncErr.ok).toBe(false);
      expect(lstatSync(join(prep.gitDir, PUBLISH_RECOVERY_FILENAME)).isFile()).toBe(true);

      syncedDirs.length = 0;
      const rbOk = await recoverPendingPublishAt(root, "rollback", {
        env,
        fsyncDirectory: (d) => {
          syncedDirs.push(d);
          defaultFsyncDirectory(d);
        },
      });
      expect(rbOk).toEqual({
        ok: true,
        action: "rolled_back",
        headSha: prep.headSha,
        retainedTargetBranch: "ship/dur/branch",
      });
      expect(syncedDirs).toContain(prep.gitDir);
      expect(syncedDirs).toContain(prep.commonDir);
      if (refFormat === "reftable") {
        expect(syncedDirs).toContain(join(prep.commonDir, "reftable"));
      } else {
        expect(syncedDirs).toContain(join(prep.commonDir, "refs", "heads", "ship", "dur"));
      }
      expect(existsSync(join(prep.gitDir, PUBLISH_RECOVERY_FILENAME))).toBe(false);
      expect(existsSync(join(prep.gitDir, "index.lock"))).toBe(false);
      expect(await git(root, env, "symbolic-ref", "--short", "HEAD")).toBe("main");
    }

    // 3. preparedIndexMtimeSec preserves racy-Git same-second detection across recovery
    {
      const { root, env } = await setupRepo();
      const racyPath = join(root, "racy.ts");
      await writeFile(racyPath, "export const v = 0;\n", "utf8");
      await git(root, env, "add", "racy.ts");
      await git(root, env, "commit", "-m", "seed racy");

      const preStageSec = Math.floor(Date.now() / 1000) - 5;
      await writeFile(racyPath, "export const v = 1;\n", "utf8");
      utimesSync(racyPath, preStageSec, preStageSec);

      const prep = await stageCandidateTree(root, env, ["racy.ts"]);
      const interrupted = await runAtomicLockedPublishTransaction({
        repoDir: root,
        createBranch: false,
        targetBranch: "main",
        expectedCurrentBranch: "main",
        expectedHeadSha: prep.headSha,
        expectedIndexTreeOid: prep.indexTreeOid,
        expectedTreeOid: prep.candidateTreeOid,
        filesToStage: ["racy.ts"],
        expectedCommitPaths: ["racy.ts"],
        commitMessage: "ship: commit v=1",
        env,
        onBeforeIndexRename: () => {
          throw new Error("crash before install");
        },
      });
      expect(interrupted.ok).toBe(false);

      const recoveryJson = JSON.parse(readFileSync(join(prep.gitDir, PUBLISH_RECOVERY_FILENAME), "utf8")) as {
        preparedIndexMtimeSec: number;
      };
      const savedMtimeSec = recoveryJson.preparedIndexMtimeSec;
      expect(Number.isSafeInteger(savedMtimeSec)).toBe(true);

      const futureMtime = savedMtimeSec + 120;
      utimesSync(join(prep.gitDir, "index.lock"), futureMtime, futureMtime);

      const finishRes = await recoverPendingPublishAt(root, "finish", { env });
      expect(finishRes).toMatchObject({ ok: true, action: "installed_prepared_index" });
      expect(Math.floor(lstatSync(join(prep.gitDir, "index")).mtimeMs / 1000)).toBe(savedMtimeSec);

      await writeFile(racyPath, "export const v = 2;\n", "utf8");
      utimesSync(racyPath, savedMtimeSec, savedMtimeSec);
      const { stdout: rawPostStatus } = await execFileAsync("git", ["status", "--porcelain"], { cwd: root, env });
      expect(rawPostStatus.replace(/\r?\n$/u, "")).toBe(" M racy.ts");
    }
  }, 25_000);

  it("S1: releases checkout lock on SIGKILL and recovers safely across post-commit, pre-journal, and ref-prepared phases without touching foreign locks", async () => {
    // 1. Post-commit SIGKILL recovery (finish + rollback)
    for (const mode of ["finish", "rollback"] as const) {
      const { root, env } = await setupRepo();
      await writeFile(join(root, "f.ts"), "export const crash = 1;\n", "utf8");
      const prep = await stageCandidateTree(root, env, ["f.ts"]);

      await spawnAndKillTxAtPhase({
        root,
        env,
        headSha: prep.headSha,
        indexTreeOid: prep.indexTreeOid,
        candidateTreeOid: prep.candidateTreeOid!,
        filesToStage: ["f.ts"],
        targetBranch: "ship/crash-test",
        phase: "before_index_rename",
        assertWhileLocked: async () => {
          const busyRec = await recoverPendingPublishAt(root, mode, { env });
          expect(busyRec).toMatchObject({ ok: false, reason: "lock_busy" });
        },
      });

      expect(existsSync(join(prep.gitDir, "index.lock"))).toBe(true);
      expect(existsSync(join(prep.gitDir, PUBLISH_RECOVERY_FILENAME))).toBe(true);

      const rec = await recoverPendingPublishAt(root, mode, { env });
      if (mode === "finish") {
        expect(rec).toMatchObject({ ok: true, action: "installed_prepared_index" });
        expect(await git(root, env, "symbolic-ref", "--short", "HEAD")).toBe("ship/crash-test");
        expect(await git(root, env, "status", "--porcelain")).toBe("");
      } else {
        expect(rec).toEqual({
          ok: true,
          action: "rolled_back",
          headSha: prep.headSha,
          retainedTargetBranch: "ship/crash-test",
        });
        expect(await git(root, env, "symbolic-ref", "--short", "HEAD")).toBe("main");
      }
      expect(existsSync(join(prep.gitDir, "index.lock"))).toBe(false);
      expect(existsSync(join(prep.gitDir, PUBLISH_RECOVERY_FILENAME))).toBe(false);
      expect(existsSync(join(prep.gitDir, PUBLISH_LOCK_OWNER_FILENAME))).toBe(false);
      expect(existsSync(join(prep.gitDir, PUBLISH_REF_LOCKS_FILENAME))).toBe(false);
    }

    // 2. Pre-journal SIGKILL (after_lock + before_journal_staged) & foreign index.lock protection
    {
      const { root, env } = await setupRepo();
      await writeFile(join(root, "f.ts"), "export const s1b = 1;\n", "utf8");
      const prep = await stageCandidateTree(root, env, ["f.ts"]);

      await spawnAndKillTxAtPhase({
        root,
        env,
        headSha: prep.headSha,
        indexTreeOid: prep.indexTreeOid,
        candidateTreeOid: prep.candidateTreeOid!,
        filesToStage: ["f.ts"],
        targetBranch: "ship/prejournal",
        phase: "after_lock",
      });
      expect(existsSync(join(prep.gitDir, "index.lock"))).toBe(true);
      expect(existsSync(join(prep.gitDir, PUBLISH_LOCK_OWNER_FILENAME))).toBe(true);
      expect(existsSync(join(prep.gitDir, PUBLISH_RECOVERY_FILENAME))).toBe(false);

      expect(await recoverPendingPublishAt(root, "finish", { env })).toMatchObject({
        ok: false,
        reason: "ref_not_committed",
      });
      expect(await recoverPendingPublishAt(root, "rollback", { env })).toEqual({
        ok: true,
        action: "cleaned_uncommitted",
        headSha: prep.headSha,
      });
      expect(existsSync(join(prep.gitDir, "index.lock"))).toBe(false);
      expect(existsSync(join(prep.gitDir, PUBLISH_LOCK_OWNER_FILENAME))).toBe(false);

      // Direct retry recovers automatically after pre-journal crash
      await spawnAndKillTxAtPhase({
        root,
        env,
        headSha: prep.headSha,
        indexTreeOid: prep.indexTreeOid,
        candidateTreeOid: prep.candidateTreeOid!,
        filesToStage: ["f.ts"],
        targetBranch: "ship/prejournal",
        phase: "before_journal_staged",
      });
      const ownerJson = JSON.parse(readFileSync(join(prep.gitDir, PUBLISH_LOCK_OWNER_FILENAME), "utf8")) as {
        preparedIndexSha256?: string;
      };
      expect(ownerJson.preparedIndexSha256).toMatch(/^[0-9a-f]{64}$/u);

      const directRetry = await runAtomicLockedPublishTransaction({
        repoDir: root,
        createBranch: true,
        targetBranch: "ship/prejournal-retry",
        expectedCurrentBranch: "main",
        expectedHeadSha: prep.headSha,
        expectedIndexTreeOid: prep.indexTreeOid,
        expectedTreeOid: prep.candidateTreeOid,
        filesToStage: ["f.ts"],
        expectedCommitPaths: ["f.ts"],
        commitMessage: "ship: retry after prejournal",
        env,
      });
      expect(directRetry.ok).toBe(true);
      expect(existsSync(join(prep.gitDir, "index.lock"))).toBe(false);
      expect(existsSync(join(prep.gitDir, PUBLISH_LOCK_OWNER_FILENAME))).toBe(false);
    }

    // 3. Sol Round 3 S1 regression: SIGKILL in onPrepared (after refs/heads/main.lock acquired, before recovery journal)
    {
      const { root, env } = await setupRepo("files");
      await writeFile(join(root, "f.ts"), "export const refcrash = 1;\n", "utf8");
      const prep = await stageCandidateTree(root, env, ["f.ts"]);
      const mainRefLock = join(prep.commonDir, "refs", "heads", "main.lock");

      await spawnAndKillTxAtPhase({
        root,
        env,
        headSha: prep.headSha,
        indexTreeOid: prep.indexTreeOid,
        candidateTreeOid: prep.candidateTreeOid!,
        filesToStage: ["f.ts"],
        targetBranch: "ship/ref-crash",
        phase: "after_ref_prepare",
      });

      expect(existsSync(mainRefLock)).toBe(true);
      expect(existsSync(join(prep.gitDir, PUBLISH_REF_LOCKS_FILENAME))).toBe(true);
      expect(existsSync(join(prep.gitDir, "index.lock"))).toBe(true);
      expect(existsSync(join(prep.gitDir, PUBLISH_LOCK_OWNER_FILENAME))).toBe(true);
      expect(existsSync(join(prep.gitDir, PUBLISH_RECOVERY_FILENAME))).toBe(false);

      // finish refuses pre-journal crash even when ref lock existed
      expect(await recoverPendingPublishAt(root, "finish", { env })).toMatchObject({
        ok: false,
        reason: "ref_not_committed",
      });

      // rollback cleans refs/heads/main.lock + ref-locks record + index.lock + owner record
      expect(await recoverPendingPublishAt(root, "rollback", { env })).toEqual({
        ok: true,
        action: "cleaned_uncommitted",
        headSha: prep.headSha,
      });
      expect(existsSync(mainRefLock)).toBe(false);
      expect(existsSync(join(prep.gitDir, PUBLISH_REF_LOCKS_FILENAME))).toBe(false);
      expect(existsSync(join(prep.gitDir, "index.lock"))).toBe(false);
      expect(existsSync(join(prep.gitDir, PUBLISH_LOCK_OWNER_FILENAME))).toBe(false);

      // Kill a second time in onPrepared, then verify direct retry succeeds without manual rollback or EEXIST
      await spawnAndKillTxAtPhase({
        root,
        env,
        headSha: prep.headSha,
        indexTreeOid: prep.indexTreeOid,
        candidateTreeOid: prep.candidateTreeOid!,
        filesToStage: ["f.ts"],
        targetBranch: "ship/ref-crash-2",
        phase: "after_ref_prepare",
      });
      expect(existsSync(mainRefLock)).toBe(true);

      const retryOk = await runAtomicLockedPublishTransaction({
        repoDir: root,
        createBranch: true,
        targetBranch: "ship/ref-crash-retry",
        expectedCurrentBranch: "main",
        expectedHeadSha: prep.headSha,
        expectedIndexTreeOid: prep.indexTreeOid,
        expectedTreeOid: prep.candidateTreeOid,
        filesToStage: ["f.ts"],
        expectedCommitPaths: ["f.ts"],
        commitMessage: "ship: retry after ref-prepare crash",
        env,
      });
      expect(retryOk).toMatchObject({ ok: true, decision: "commit" });
      expect(existsSync(mainRefLock)).toBe(false);
      expect(existsSync(join(prep.gitDir, PUBLISH_REF_LOCKS_FILENAME))).toBe(false);
      expect(existsSync(join(prep.gitDir, "index.lock"))).toBe(false);
      expect(existsSync(join(prep.gitDir, PUBLISH_LOCK_OWNER_FILENAME))).toBe(false);
    }

    // 4. Foreign refs/heads/main.lock and foreign index.lock are never deleted; corrupt records fail closed
    {
      const { root, env } = await setupRepo("files");
      await writeFile(join(root, "f.ts"), "export const foreign = 1;\n", "utf8");
      const prep = await stageCandidateTree(root, env, ["f.ts"]);
      const mainRefLock = join(prep.commonDir, "refs", "heads", "main.lock");

      await spawnAndKillTxAtPhase({
        root,
        env,
        headSha: prep.headSha,
        indexTreeOid: prep.indexTreeOid,
        candidateTreeOid: prep.candidateTreeOid!,
        filesToStage: ["f.ts"],
        targetBranch: "ship/foreign-ref",
        phase: "after_ref_prepare",
      });
      await rm(mainRefLock);
      await writeFile(mainRefLock, "foreign-git-branch-lock\n", "utf8");

      const rbForeignRef = await recoverPendingPublishAt(root, "rollback", { env });
      expect(rbForeignRef).toMatchObject({ ok: false, reason: "lock_failed" });
      expect(readFileSync(mainRefLock, "utf8")).toBe("foreign-git-branch-lock\n");

      const retryForeignRef = await runAtomicLockedPublishTransaction({
        repoDir: root,
        createBranch: true,
        targetBranch: "ship/foreign-ref-retry",
        expectedCurrentBranch: "main",
        expectedHeadSha: prep.headSha,
        expectedIndexTreeOid: prep.indexTreeOid,
        expectedTreeOid: prep.candidateTreeOid,
        filesToStage: ["f.ts"],
        expectedCommitPaths: ["f.ts"],
        commitMessage: "ship: must not delete foreign ref lock",
        env,
      });
      expect(retryForeignRef).toMatchObject({ ok: false, stage: "lock" });
      expect(readFileSync(mainRefLock, "utf8")).toBe("foreign-git-branch-lock\n");

      // Replace index.lock with foreign lock and remove ref locks to test foreign index.lock refusal + corrupt owner record
      await rm(mainRefLock);
      await rm(join(prep.gitDir, PUBLISH_REF_LOCKS_FILENAME));
      await rm(join(prep.gitDir, "index.lock"));
      await writeFile(join(prep.gitDir, "index.lock"), "foreign-git-index-lock\n", "utf8");

      expect(await recoverPendingPublishAt(root, "rollback", { env })).toMatchObject({
        ok: false,
        reason: "invalid_index_lock",
      });
      expect(readFileSync(join(prep.gitDir, "index.lock"), "utf8")).toBe("foreign-git-index-lock\n");

      await writeFile(join(prep.gitDir, PUBLISH_LOCK_OWNER_FILENAME), "{corrupt\n", "utf8");
      expect(await recoverPendingPublishAt(root, "finish", { env })).toMatchObject({
        ok: false,
        reason: "invalid_record",
      });
    }
  }, 25_000);

  it("S2: fsyncs reused/new loose object files before shard/objects dirs, syncs HEAD/refs before journal unlink, and syncs existing commit on empty createBranch", async () => {
    const { root, env } = await setupRepo();
    await mkdir(join(root, "reused"), { recursive: true });
    await writeFile(join(root, "reused", "blob.ts"), "export const reusedBlob = 99;\n", "utf8");
    const reusedOid = await git(root, env, "hash-object", "-w", "reused/blob.ts");
    const prep = await stageCandidateTree(root, env, ["reused/blob.ts"]);
    const objectsDir = join(prep.commonDir, "objects");
    const shardDir = join(objectsDir, reusedOid.slice(0, 2));
    const reusedObjPath = join(shardDir, reusedOid.slice(2));
    expect(existsSync(reusedObjPath)).toBe(true);

    // 1. EIO on reused loose object aborts in object_sync without moving branch or leaving locks
    const eioRes = await runAtomicLockedPublishTransaction({
      repoDir: root,
      createBranch: true,
      targetBranch: "ship/s2-eio",
      expectedCurrentBranch: "main",
      expectedHeadSha: prep.headSha,
      expectedIndexTreeOid: prep.indexTreeOid,
      expectedTreeOid: prep.candidateTreeOid,
      filesToStage: ["reused/blob.ts"],
      expectedCommitPaths: ["reused/blob.ts"],
      commitMessage: "ship: s2 eio",
      env,
      fsyncFile: (f) => {
        if (f === reusedObjPath) {
          throw Object.assign(new Error("EIO reused loose blob"), { code: "EIO" });
        }
        defaultFsyncFile(f);
      },
    });
    expect(eioRes).toMatchObject({ ok: false, stage: "object_sync" });
    expect(await git(root, env, "symbolic-ref", "--short", "HEAD")).toBe("main");
    expect(existsSync(join(prep.gitDir, "index.lock"))).toBe(false);

    // 2. Normal commit syncs loose object file -> shard dir -> objects dir -> prepared/commit -> HEAD/ref file -> gitDir
    const events: string[] = [];
    let preparedIdx = -1;
    let commitOid = "";
    const okRes = await runAtomicLockedPublishTransaction({
      repoDir: root,
      createBranch: true,
      targetBranch: "ship/s2-ok",
      expectedCurrentBranch: "main",
      expectedHeadSha: prep.headSha,
      expectedIndexTreeOid: prep.indexTreeOid,
      expectedTreeOid: prep.candidateTreeOid,
      filesToStage: ["reused/blob.ts"],
      expectedCommitPaths: ["reused/blob.ts"],
      commitMessage: "ship: s2 ok",
      env,
      fsyncFile: (f) => {
        events.push(`file:${f}`);
        defaultFsyncFile(f);
      },
      fsyncDirectory: (d) => {
        events.push(`dir:${d}`);
        defaultFsyncDirectory(d);
      },
      onPrepared: ({ targetOid }) => {
        commitOid = targetOid;
        preparedIdx = events.length;
        events.push(`prepared:${targetOid}`);
        return "commit";
      },
    });
    expect(okRes.ok).toBe(true);
    const beforeCommit = events.slice(0, preparedIdx);
    const afterCommit = events.slice(preparedIdx + 1);
    const commitObjPath = join(objectsDir, commitOid.slice(0, 2), commitOid.slice(2));
    expect(beforeCommit).toContain(`file:${reusedObjPath}`);
    expect(beforeCommit).toContain(`file:${commitObjPath}`);
    expect(beforeCommit.indexOf(`file:${reusedObjPath}`)).toBeLessThan(beforeCommit.indexOf(`dir:${shardDir}`));
    expect(beforeCommit.indexOf(`dir:${shardDir}`)).toBeLessThan(beforeCommit.indexOf(`dir:${objectsDir}`));

    const headFileEvent = `file:${join(prep.gitDir, "HEAD")}`;
    const refFileEvent = `file:${join(prep.commonDir, "refs", "heads", "ship", "s2-ok")}`;
    const gitDirEvent = `dir:${prep.gitDir}`;
    expect(afterCommit).toContain(headFileEvent);
    expect(afterCommit).toContain(refFileEvent);
    expect(afterCommit.indexOf(headFileEvent)).toBeLessThan(afterCommit.lastIndexOf(gitDirEvent));
    expect(afterCommit.lastIndexOf(refFileEvent)).toBeLessThan(afterCommit.lastIndexOf(gitDirEvent));

    // 3. Rollback syncs HEAD & ref file BEFORE journal unlink and fails closed on HEAD EIO
    await writeFile(join(root, "reused", "blob2.ts"), "export const b2 = 2;\n", "utf8");
    const prep2 = await stageCandidateTree(root, env, ["reused/blob2.ts"]);
    const crashed = await runAtomicLockedPublishTransaction({
      repoDir: root,
      createBranch: false,
      targetBranch: "ship/s2-ok",
      expectedCurrentBranch: "ship/s2-ok",
      expectedHeadSha: prep2.headSha,
      expectedIndexTreeOid: prep2.indexTreeOid,
      expectedTreeOid: prep2.candidateTreeOid,
      filesToStage: ["reused/blob2.ts"],
      expectedCommitPaths: ["reused/blob2.ts"],
      commitMessage: "ship: b2",
      env,
      onBeforeIndexRename: () => {
        throw new Error("crash before install");
      },
    });
    expect(crashed).toMatchObject({ ok: false, stage: "index_install", recoveryPending: true });

    expect(
      await recoverPendingPublishAt(root, "rollback", {
        env,
        fsyncFile: (f) => {
          if (f === join(prep2.gitDir, "HEAD")) {
            throw Object.assign(new Error("EIO HEAD file sync"), { code: "EIO" });
          }
          defaultFsyncFile(f);
        },
      }),
    ).toMatchObject({ ok: false, reason: "dir_sync_failed" });
    expect(existsSync(join(prep2.gitDir, PUBLISH_RECOVERY_FILENAME))).toBe(true);

    const rbFiles: string[] = [];
    expect(
      await recoverPendingPublishAt(root, "rollback", {
        env,
        fsyncFile: (f) => {
          rbFiles.push(f);
          defaultFsyncFile(f);
        },
      }),
    ).toEqual({ ok: true, action: "cleaned_uncommitted", headSha: prep2.headSha });
    expect(rbFiles).toContain(join(prep2.gitDir, "HEAD"));
    expect(existsSync(join(prep2.gitDir, PUBLISH_RECOVERY_FILENAME))).toBe(false);

    // 4. Empty-delta createBranch (expectedTreeOid === null) fsyncs HEAD commit loose object + EIO fail-closed
    await git(root, env, "checkout", "--", "reused/blob2.ts").catch(() => {});
    await rm(join(root, "reused", "blob2.ts"));
    const headOid = await git(root, env, "rev-parse", "HEAD");
    const headObjPath = join(objectsDir, headOid.slice(0, 2), headOid.slice(2));
    const headTreeOid = await git(root, env, "rev-parse", "HEAD^{tree}");
    expect(
      await runAtomicLockedPublishTransaction({
        repoDir: root,
        createBranch: true,
        targetBranch: "ship/s2-empty-eio",
        expectedCurrentBranch: "ship/s2-ok",
        expectedHeadSha: headOid,
        expectedIndexTreeOid: headTreeOid,
        expectedTreeOid: null,
        filesToStage: [],
        expectedCommitPaths: [],
        env,
        fsyncFile: (f) => {
          if (f === headObjPath) {
            throw Object.assign(new Error("EIO HEAD commit object"), { code: "EIO" });
          }
          defaultFsyncFile(f);
        },
      }),
    ).toMatchObject({ ok: false, stage: "object_sync" });
    await expect(git(root, env, "rev-parse", "--verify", "refs/heads/ship/s2-empty-eio")).rejects.toThrow();

    const emptyEvents: string[] = [];
    const emptyOk = await runAtomicLockedPublishTransaction({
      repoDir: root,
      createBranch: true,
      targetBranch: "ship/s2-empty-ok",
      expectedCurrentBranch: "ship/s2-ok",
      expectedHeadSha: headOid,
      expectedIndexTreeOid: headTreeOid,
      expectedTreeOid: null,
      filesToStage: [],
      expectedCommitPaths: [],
      env,
      fsyncFile: (f) => {
        emptyEvents.push(`file:${f}`);
        defaultFsyncFile(f);
      },
      fsyncDirectory: (d) => {
        emptyEvents.push(`dir:${d}`);
        defaultFsyncDirectory(d);
      },
    });
    expect(emptyOk.ok).toBe(true);
    expect(emptyEvents).toContain(`file:${headObjPath}`);
    expect(emptyEvents.indexOf(`file:${headObjPath}`)).toBeLessThan(emptyEvents.indexOf(`dir:${objectsDir}`));
  }, 25_000);

  it("S12: syncs index.lock and ref-lock removals before unlinking ownership records on abort, retaining records on dirFsync EIO", async () => {
    // 1. Clean abort syncs refs/heads BEFORE unlinking ref-locks record AND syncs gitDir AFTER index.lock unlink & BEFORE owner unlink
    {
      const { root, env } = await setupRepo("files");
      await writeFile(join(root, "f.ts"), "export const abortClean = 1;\n", "utf8");
      const prep = await stageCandidateTree(root, env, ["f.ts"]);
      const mainRefLock = join(prep.commonDir, "refs", "heads", "main.lock");
      const headsDir = dirname(mainRefLock);
      const indexLockPath = join(prep.gitDir, "index.lock");
      const ownerPath = join(prep.gitDir, PUBLISH_LOCK_OWNER_FILENAME);
      const refLocksPath = join(prep.gitDir, PUBLISH_REF_LOCKS_FILENAME);

      let inAbort = false;
      let sawHeadsSyncAfterLockRemovalWithRecordIntact = false;
      let sawGitDirSyncAfterIndexLockRemovalWithOwnerIntact = false;

      const abortRes = await runAtomicLockedPublishTransaction({
        repoDir: root,
        createBranch: true,
        targetBranch: "ship/s12-abort-clean",
        expectedCurrentBranch: "main",
        expectedHeadSha: prep.headSha,
        expectedIndexTreeOid: prep.indexTreeOid,
        expectedTreeOid: prep.candidateTreeOid,
        filesToStage: ["f.ts"],
        expectedCommitPaths: ["f.ts"],
        commitMessage: "ship: s12 abort clean",
        env,
        onPrepared: () => {
          inAbort = true;
          return "abort";
        },
        fsyncDirectory: (d) => {
          if (inAbort && d === headsDir && !existsSync(mainRefLock) && existsSync(refLocksPath)) {
            sawHeadsSyncAfterLockRemovalWithRecordIntact = true;
          }
          if (inAbort && d === prep.gitDir && !existsSync(indexLockPath) && existsSync(ownerPath)) {
            sawGitDirSyncAfterIndexLockRemovalWithOwnerIntact = true;
          }
          defaultFsyncDirectory(d);
        },
      });
      expect(abortRes).toMatchObject({ ok: true, decision: "abort" });
      expect(sawHeadsSyncAfterLockRemovalWithRecordIntact).toBe(true);
      expect(sawGitDirSyncAfterIndexLockRemovalWithOwnerIntact).toBe(true);
      expect(existsSync(mainRefLock)).toBe(false);
      expect(existsSync(refLocksPath)).toBe(false);
      expect(existsSync(indexLockPath)).toBe(false);
      expect(existsSync(ownerPath)).toBe(false);
    }

    // 2. dirFsync(gitDir) EIO right after unlinking index.lock during abort retains ship-publish-lock-owner.json until reconciled
    {
      const { root, env } = await setupRepo("files");
      await writeFile(join(root, "f.ts"), "export const abortEioIdx = 2;\n", "utf8");
      const prep = await stageCandidateTree(root, env, ["f.ts"]);
      const indexLockPath = join(prep.gitDir, "index.lock");
      const ownerPath = join(prep.gitDir, PUBLISH_LOCK_OWNER_FILENAME);
      const refLocksPath = join(prep.gitDir, PUBLISH_REF_LOCKS_FILENAME);

      let inAbort = false;
      const abortIdxErr = await runAtomicLockedPublishTransaction({
        repoDir: root,
        createBranch: true,
        targetBranch: "ship/s12-abort-eio-idx",
        expectedCurrentBranch: "main",
        expectedHeadSha: prep.headSha,
        expectedIndexTreeOid: prep.indexTreeOid,
        expectedTreeOid: prep.candidateTreeOid,
        filesToStage: ["f.ts"],
        expectedCommitPaths: ["f.ts"],
        commitMessage: "ship: s12 eio idx",
        env,
        onPrepared: () => {
          inAbort = true;
          return "abort";
        },
        fsyncDirectory: (d) => {
          if (inAbort && d === prep.gitDir && !existsSync(indexLockPath) && existsSync(ownerPath)) {
            throw Object.assign(new Error("EIO after index.lock unlink"), { code: "EIO" });
          }
          defaultFsyncDirectory(d);
        },
      });
      expect(abortIdxErr).toMatchObject({ ok: true, decision: "abort" });
      expect(existsSync(indexLockPath)).toBe(false);
      expect(existsSync(refLocksPath)).toBe(false);
      expect(existsSync(ownerPath)).toBe(true);

      // Retained owner record is reconciled safely by rollback after retrying dirFsync (Sol R1 S3)
      expect(await recoverPendingPublishAt(root, "finish", { env })).toMatchObject({
        ok: false,
        reason: "ref_not_committed",
      });
      let sawGitDirSyncWithOwnerIntact = false;
      expect(
        await recoverPendingPublishAt(root, "rollback", {
          env,
          fsyncDirectory: (d) => {
            if (d === prep.gitDir && !existsSync(indexLockPath) && existsSync(ownerPath)) {
              sawGitDirSyncWithOwnerIntact = true;
            }
            defaultFsyncDirectory(d);
          },
        }),
      ).toEqual({
        ok: true,
        action: "cleaned_uncommitted",
        headSha: prep.headSha,
      });
      expect(sawGitDirSyncWithOwnerIntact).toBe(true);
      expect(existsSync(ownerPath)).toBe(false);
    }

    // 3. dirFsync(refs/heads) EIO right after unlinking refs/heads/main.lock during abort retains ship-publish-ref-locks.json;
    //    retry STILL syncs refs/heads before removing record (Sol R1 S3)
    {
      const { root, env } = await setupRepo("files");
      await writeFile(join(root, "f.ts"), "export const abortEioRef = 3;\n", "utf8");
      const prep = await stageCandidateTree(root, env, ["f.ts"]);
      const mainRefLock = join(prep.commonDir, "refs", "heads", "main.lock");
      const headsDir = dirname(mainRefLock);
      const refLocksPath = join(prep.gitDir, PUBLISH_REF_LOCKS_FILENAME);

      let inAbort = false;
      const abortRefErr = await runAtomicLockedPublishTransaction({
        repoDir: root,
        createBranch: true,
        targetBranch: "ship/s12-abort-eio-ref",
        expectedCurrentBranch: "main",
        expectedHeadSha: prep.headSha,
        expectedIndexTreeOid: prep.indexTreeOid,
        expectedTreeOid: prep.candidateTreeOid,
        filesToStage: ["f.ts"],
        expectedCommitPaths: ["f.ts"],
        commitMessage: "ship: s12 eio ref",
        env,
        onPrepared: () => {
          inAbort = true;
          return "abort";
        },
        fsyncDirectory: (d) => {
          if (inAbort && d === headsDir && !existsSync(mainRefLock) && existsSync(refLocksPath)) {
            throw Object.assign(new Error("EIO after ref lock unlink"), { code: "EIO" });
          }
          defaultFsyncDirectory(d);
        },
      });
      expect(abortRefErr).toMatchObject({ ok: true, decision: "abort" });
      expect(existsSync(mainRefLock)).toBe(false);
      expect(existsSync(refLocksPath)).toBe(true);

      // Even though main.lock is already absent, a retry failing on dirFsync(headsDir) MUST retain ship-publish-ref-locks.json
      const secondEio = await recoverPendingPublishAt(root, "rollback", {
        env,
        fsyncDirectory: (d) => {
          if (d === headsDir) {
            throw Object.assign(new Error("EIO on retry heads dir sync"), { code: "EIO" });
          }
          defaultFsyncDirectory(d);
        },
      });
      expect(secondEio).toMatchObject({ ok: false, reason: "dir_sync_failed" });
      expect(existsSync(refLocksPath)).toBe(true);

      let sawRetryHeadsSyncBeforeRecordDelete = false;
      expect(
        await recoverPendingPublishAt(root, "rollback", {
          env,
          fsyncDirectory: (d) => {
            if (d === headsDir && !existsSync(mainRefLock) && existsSync(refLocksPath)) {
              sawRetryHeadsSyncBeforeRecordDelete = true;
            }
            defaultFsyncDirectory(d);
          },
        }),
      ).toEqual({
        ok: true,
        action: "cleaned_uncommitted",
        headSha: prep.headSha,
      });
      expect(sawRetryHeadsSyncBeforeRecordDelete).toBe(true);
      expect(existsSync(refLocksPath)).toBe(false);
    }
  }, 25_000);

  it("S1d (Round 1 S1): tracks Git update-ref transaction locks across SIGKILL during prepare on both files and reftable", async () => {
    for (const refFormat of ["files", "reftable"] as const) {
      // 1. In-process SIGKILL of updateRefPid inside onPrepared cleans Git locks cleanly without stranding
      {
        const { root, env } = await setupRepo(refFormat);
        await writeFile(join(root, "f.ts"), `export const s1dInproc = "${refFormat}";\n`, "utf8");
        const prep = await stageCandidateTree(root, env, ["f.ts"]);

        const killedRes = await runAtomicLockedPublishTransaction({
          repoDir: root,
          createBranch: true,
          targetBranch: "ship/s1d/inproc",
          expectedCurrentBranch: "main",
          expectedHeadSha: prep.headSha,
          expectedIndexTreeOid: prep.indexTreeOid,
          expectedTreeOid: prep.candidateTreeOid,
          filesToStage: ["f.ts"],
          expectedCommitPaths: ["f.ts"],
          commitMessage: "ship: s1d inproc",
          env,
          onPrepared: ({ updateRefPid }) => {
            expect(updateRefPid).toBeGreaterThan(0);
            try {
              process.kill(-updateRefPid!, "SIGKILL");
            } catch {
              process.kill(updateRefPid!, "SIGKILL");
            }
            return "commit";
          },
        });
        expect(killedRes.ok).toBe(false);
        expect(existsSync(join(prep.gitDir, PUBLISH_GIT_TX_LOCKS_FILENAME))).toBe(false);
        if (refFormat === "files") {
          expect(existsSync(join(prep.gitDir, "HEAD.lock"))).toBe(false);
          expect(existsSync(join(prep.commonDir, "refs", "heads", "ship", "s1d", "inproc.lock"))).toBe(false);
        } else {
          expect(existsSync(join(prep.commonDir, "reftable", "tables.list.lock"))).toBe(false);
        }

        const nextOk = await runAtomicLockedPublishTransaction({
          repoDir: root,
          createBranch: true,
          targetBranch: "ship/s1d/inproc-retry",
          expectedCurrentBranch: "main",
          expectedHeadSha: prep.headSha,
          expectedIndexTreeOid: prep.indexTreeOid,
          expectedTreeOid: prep.candidateTreeOid,
          filesToStage: ["f.ts"],
          expectedCommitPaths: ["f.ts"],
          commitMessage: "ship: s1d inproc retry",
          env,
        });
        expect(nextOk).toMatchObject({ ok: true, decision: "commit" });
      }

      // 2. Dual SIGKILL (git update-ref killed after prepare: ok, then Node killed) -> finish refuses, rollback cleans, direct retry succeeds
      {
        const { root, env } = await setupRepo(refFormat);
        await writeFile(join(root, "f.ts"), `export const s1dDual = "${refFormat}";\n`, "utf8");
        const prep = await stageCandidateTree(root, env, ["f.ts"]);
        const expectedGitLocks =
          refFormat === "files"
            ? [join(prep.gitDir, "HEAD.lock"), join(prep.commonDir, "refs", "heads", "ship", "s1d", "dual.lock")]
            : [join(prep.commonDir, "reftable", "tables.list.lock")];

        await spawnAndKillTxAtPhase({
          root,
          env,
          headSha: prep.headSha,
          indexTreeOid: prep.indexTreeOid,
          candidateTreeOid: prep.candidateTreeOid!,
          filesToStage: ["f.ts"],
          targetBranch: "ship/s1d/dual",
          phase: "kill_update_ref_in_prepare",
          assertWhileLocked: async () => {
            expect(existsSync(join(prep.gitDir, PUBLISH_GIT_TX_LOCKS_FILENAME))).toBe(true);
            for (const lp of expectedGitLocks) {
              expect(existsSync(lp)).toBe(true);
            }
          },
        });

        expect(existsSync(join(prep.gitDir, PUBLISH_GIT_TX_LOCKS_FILENAME))).toBe(true);
        for (const lp of expectedGitLocks) {
          expect(existsSync(lp)).toBe(true);
        }

        expect(await recoverPendingPublishAt(root, "finish", { env })).toMatchObject({
          ok: false,
          reason: "ref_not_committed",
        });
        expect(await recoverPendingPublishAt(root, "rollback", { env })).toEqual({
          ok: true,
          action: "cleaned_uncommitted",
          headSha: prep.headSha,
        });
        expect(existsSync(join(prep.gitDir, PUBLISH_GIT_TX_LOCKS_FILENAME))).toBe(false);
        for (const lp of expectedGitLocks) {
          expect(existsSync(lp)).toBe(false);
        }

        // Kill a second time, then retry directly without calling rollback first
        await spawnAndKillTxAtPhase({
          root,
          env,
          headSha: prep.headSha,
          indexTreeOid: prep.indexTreeOid,
          candidateTreeOid: prep.candidateTreeOid!,
          filesToStage: ["f.ts"],
          targetBranch: "ship/s1d/dual-direct",
          phase: "kill_update_ref_in_prepare",
        });
        const directOk = await runAtomicLockedPublishTransaction({
          repoDir: root,
          createBranch: true,
          targetBranch: "ship/s1d/dual-direct-ok",
          expectedCurrentBranch: "main",
          expectedHeadSha: prep.headSha,
          expectedIndexTreeOid: prep.indexTreeOid,
          expectedTreeOid: prep.candidateTreeOid,
          filesToStage: ["f.ts"],
          expectedCommitPaths: ["f.ts"],
          commitMessage: "ship: s1d dual direct ok",
          env,
        });
        expect(directOk).toMatchObject({ ok: true, decision: "commit" });

        if (refFormat === "reftable") {
          const { root: midRoot, env: midEnv } = await setupRepo("reftable");
          await writeFile(join(midRoot, "f.ts"), 'export const s1dMid = "reftable";\n', "utf8");
          const midPrep = await stageCandidateTree(midRoot, midEnv, ["f.ts"]);
          await spawnAndKillTxAtPhase({
            root: midRoot,
            env: midEnv,
            headSha: midPrep.headSha,
            indexTreeOid: midPrep.indexTreeOid,
            candidateTreeOid: midPrep.candidateTreeOid!,
            filesToStage: ["f.ts"],
            targetBranch: "ship/s1d/reftable-midcommit",
            phase: "kill_update_ref_in_prepare",
          });
          const tablesLock = join(midPrep.commonDir, "reftable", "tables.list.lock");
          const prevIno = lstatSync(tablesLock).ino;
          await writeFile(tablesLock, "0x000000000001-0x000000000003-07d62dd0.ref\n", "utf8");
          expect(lstatSync(tablesLock).ino).toBe(prevIno);
          expect(await recoverPendingPublishAt(midRoot, "rollback", { env: midEnv })).toEqual({
            ok: true,
            action: "cleaned_uncommitted",
            headSha: midPrep.headSha,
          });
          expect(existsSync(tablesLock)).toBe(false);
          expect(existsSync(join(midPrep.gitDir, PUBLISH_GIT_TX_LOCKS_FILENAME))).toBe(false);
        }
      }

      // 3. Foreign Git tx lock replacement & live owning PID fail closed without deleting foreign locks
      {
        const { root, env } = await setupRepo(refFormat);
        await writeFile(join(root, "f.ts"), `export const s1dForeign = "${refFormat}";\n`, "utf8");
        const prep = await stageCandidateTree(root, env, ["f.ts"]);
        const lockToReplace =
          refFormat === "files"
            ? join(prep.gitDir, "HEAD.lock")
            : join(prep.commonDir, "reftable", "tables.list.lock");

        await spawnAndKillTxAtPhase({
          root,
          env,
          headSha: prep.headSha,
          indexTreeOid: prep.indexTreeOid,
          candidateTreeOid: prep.candidateTreeOid!,
          filesToStage: ["f.ts"],
          targetBranch: "ship/s1d/foreign",
          phase: "kill_update_ref_in_prepare",
        });
        await rm(lockToReplace);
        await writeFile(lockToReplace, "foreign-update-ref-lock\n", "utf8");

        expect(await recoverPendingPublishAt(root, "rollback", { env })).toMatchObject({
          ok: false,
          reason: "lock_failed",
        });
        expect(readFileSync(lockToReplace, "utf8")).toBe("foreign-update-ref-lock\n");

        expect(
          await runAtomicLockedPublishTransaction({
            repoDir: root,
            createBranch: true,
            targetBranch: "ship/s1d/foreign-retry",
            expectedCurrentBranch: "main",
            expectedHeadSha: prep.headSha,
            expectedIndexTreeOid: prep.indexTreeOid,
            expectedTreeOid: prep.candidateTreeOid,
            filesToStage: ["f.ts"],
            expectedCommitPaths: ["f.ts"],
            commitMessage: "ship: refuse foreign git tx lock",
            env,
          }),
        ).toMatchObject({ ok: false, stage: "lock" });
        expect(readFileSync(lockToReplace, "utf8")).toBe("foreign-update-ref-lock\n");
      }

      // 4. Still-alive PID in ship-publish-git-tx-locks.json fails closed with lock_busy / stage=lock
      {
        const { root, env } = await setupRepo(refFormat);
        await writeFile(join(root, "f.ts"), `export const s1dLive = "${refFormat}";\n`, "utf8");
        const prep = await stageCandidateTree(root, env, ["f.ts"]);
        const gitTxRecordPath = join(prep.gitDir, PUBLISH_GIT_TX_LOCKS_FILENAME);

        const sleeper = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30_000)"], { stdio: "ignore" });
        const sleeperClosed = new Promise<void>((r) => sleeper.once("close", () => r()));
        try {
          const sleeperPid = sleeper.pid!;
          let procStartTime: string | undefined;
          if (process.platform === "linux") {
            const st = readFileSync(`/proc/${sleeperPid}/stat`, "utf8");
            const rp = st.lastIndexOf(")");
            procStartTime = st.slice(rp + 2).trim().split(/\s+/u)[19];
          }
          await writeFile(
            gitTxRecordPath,
            `${JSON.stringify({
              version: 1,
              pid: sleeperPid,
              ...(procStartTime ? { procStartTime } : {}),
              prepared: true,
              locks: [],
            })}\n`,
            "utf8",
          );
          expect(await recoverPendingPublishAt(root, "rollback", { env })).toMatchObject({
            ok: false,
            reason: "lock_busy",
          });
          expect(
            await runAtomicLockedPublishTransaction({
              repoDir: root,
              createBranch: true,
              targetBranch: "ship/s1d/live",
              expectedCurrentBranch: "main",
              expectedHeadSha: prep.headSha,
              expectedIndexTreeOid: prep.indexTreeOid,
              expectedTreeOid: prep.candidateTreeOid,
              filesToStage: ["f.ts"],
              expectedCommitPaths: ["f.ts"],
              commitMessage: "ship: live pid busy",
              env,
            }),
          ).toMatchObject({ ok: false, stage: "lock" });
        } finally {
          sleeper.kill("SIGKILL");
          await sleeperClosed;
        }
      }
    }
  }, 25_000);

  it("S2c (Round 1 S2): rolls back partial createBranch dangling HEAD when target ref is absent using CAS", async () => {
    for (const refFormat of ["files", "reftable"] as const) {
      const { root, env } = await setupRepo(refFormat);
      await writeFile(join(root, "f.ts"), `export const s2c = "${refFormat}";\n`, "utf8");
      const prep = await stageCandidateTree(root, env, ["f.ts"]);
      const crashed = await runAtomicLockedPublishTransaction({
        repoDir: root,
        createBranch: true,
        targetBranch: "ship/partial/branch",
        expectedCurrentBranch: "main",
        expectedHeadSha: prep.headSha,
        expectedIndexTreeOid: prep.indexTreeOid,
        expectedTreeOid: prep.candidateTreeOid,
        filesToStage: ["f.ts"],
        expectedCommitPaths: ["f.ts"],
        commitMessage: "ship: partial createBranch",
        env,
        onBeforeIndexRename: () => {
          throw new Error("crash before install");
        },
      });
      expect(crashed).toMatchObject({ ok: false, stage: "index_install", recoveryPending: true });

      // Simulate targetBranch lost before ref backend dir sync while HEAD already points to refs/heads/ship/partial/branch
      await git(root, env, "update-ref", "-d", "refs/heads/ship/partial/branch");
      expect(await git(root, env, "symbolic-ref", "--no-recurse", "HEAD")).toBe("refs/heads/ship/partial/branch");

      // Finish must refuse cleanly with ref_not_committed
      expect(await recoverPendingPublishAt(root, "finish", { env })).toMatchObject({
        ok: false,
        reason: "ref_not_committed",
      });
      expect(existsSync(join(prep.gitDir, "index.lock"))).toBe(true);
      expect(existsSync(join(prep.gitDir, PUBLISH_RECOVERY_FILENAME))).toBe(true);

      // Rollback restores HEAD -> refs/heads/main cleanly via CAS without reporting retainedTargetBranch
      const rb = await recoverPendingPublishAt(root, "rollback", { env });
      expect(rb).toEqual({
        ok: true,
        action: "rolled_back",
        headSha: prep.headSha,
      });
      expect(await git(root, env, "symbolic-ref", "--no-recurse", "HEAD")).toBe("refs/heads/main");
      expect(await git(root, env, "rev-parse", "HEAD")).toBe(prep.headSha);
      expect(existsSync(join(prep.gitDir, "index.lock"))).toBe(false);
      expect(existsSync(join(prep.gitDir, PUBLISH_RECOVERY_FILENAME))).toBe(false);

      // If HEAD drifted to another unexpected branch while target ref is missing, rollback refuses with ref_drift
      await writeFile(join(root, "g.ts"), "export const g = 1;\n", "utf8");
      const prep2 = await stageCandidateTree(root, env, ["g.ts"]);
      await runAtomicLockedPublishTransaction({
        repoDir: root,
        createBranch: true,
        targetBranch: "ship/partial/drift",
        expectedCurrentBranch: "main",
        expectedHeadSha: prep2.headSha,
        expectedIndexTreeOid: prep2.indexTreeOid,
        expectedTreeOid: prep2.candidateTreeOid,
        filesToStage: ["g.ts"],
        expectedCommitPaths: ["g.ts"],
        commitMessage: "ship: partial drift",
        env,
        onBeforeIndexRename: () => {
          throw new Error("crash before install");
        },
      });
      await git(root, env, "update-ref", "-d", "refs/heads/ship/partial/drift");
      await git(root, env, "symbolic-ref", "HEAD", "refs/heads/other-missing");
      expect(await recoverPendingPublishAt(root, "rollback", { env })).toMatchObject({
        ok: false,
        reason: "ref_drift",
      });
    }
  }, 25_000);

  it("S4 (Round 1 S4): leaves live sharedindex.* mtime untouched when reading frozen index trees or aborting transactions", async () => {
    const { root, env } = await setupRepo("files");
    await git(root, env, "config", "core.splitIndex", "true");
    await git(root, env, "config", "splitIndex.maxPercentChange", "0");
    await git(root, env, "config", "splitIndex.sharedIndexExpire", "now");
    await writeFile(join(root, "shared-a.ts"), "export const s = 1;\n", "utf8");
    await git(root, env, "add", "shared-a.ts");

    await writeFile(join(root, "shared-b.ts"), "export const b = 2;\n", "utf8");
    const prep2 = await stageCandidateTree(root, env, ["shared-b.ts"]);
    const sharedNames = (await readdir(prep2.gitDir)).filter((f) => f.startsWith("sharedindex."));
    expect(sharedNames.length).toBeGreaterThan(0);

    const pastSec = Math.floor(Date.now() / 1000) - 60;
    const beforeMtimes = new Map<string, number>();
    for (const name of sharedNames) {
      const p = join(prep2.gitDir, name);
      utimesSync(p, pastSec, pastSec);
      beforeMtimes.set(name, lstatSync(p).mtimeMs);
    }

    const envs = buildEffectiveGitEnvs(env);
    const frozen = await readFrozenIndexFileTree(
      root,
      prep2.gitDir,
      prep2.commonDir,
      prep2.headSha,
      join(prep2.gitDir, "index"),
      envs,
    );
    expect(frozen.ok).toBe(true);
    for (const [name, mtime] of beforeMtimes) {
      expect(lstatSync(join(prep2.gitDir, name)).mtimeMs).toBe(mtime);
    }

    const abortRes = await runAtomicLockedPublishTransaction({
      repoDir: root,
      createBranch: true,
      targetBranch: "ship/s4-sharedindex-abort",
      expectedCurrentBranch: "main",
      expectedHeadSha: prep2.headSha,
      expectedIndexTreeOid: prep2.indexTreeOid,
      expectedTreeOid: prep2.candidateTreeOid,
      filesToStage: ["shared-b.ts"],
      expectedCommitPaths: ["shared-a.ts", "shared-b.ts"],
      commitMessage: "ship: abort splitIndex",
      env,
      onPrepared: () => "abort",
    });
    expect(abortRes).toMatchObject({ ok: true, decision: "abort" });
    for (const [name, mtime] of beforeMtimes) {
      expect(lstatSync(join(prep2.gitDir, name)).mtimeMs).toBe(mtime);
    }
  }, 25_000);

  it("R2-S1 (Round 2 S1): failed prepare never claims or unlinks a concurrent foreign git update-ref lock", async () => {
    for (const refFormat of ["files", "reftable"] as const) {
      const { root, env } = await setupRepo(refFormat);
      await writeFile(join(root, "f.ts"), `export const r2s1 = "${refFormat}";\n`, "utf8");
      const prep = await stageCandidateTree(root, env, ["f.ts"]);
      const headTree = await git(root, env, "rev-parse", "HEAD^{tree}");
      const foreignOid = await git(root, env, "commit-tree", headTree, "-p", prep.headSha, "-m", "foreign commit");

      const foreignLockPath =
        refFormat === "files"
          ? join(prep.commonDir, "refs", "heads", "main.lock")
          : join(prep.commonDir, "reftable", "tables.list.lock");
      const foreignChild = spawn("git", ["-C", root, "update-ref", "--stdin", "-z", "--no-deref"], {
        cwd: root,
        env,
        stdio: ["pipe", "pipe", "pipe"],
      });
      let fOut = "";
      let fErr = "";
      let fClosed = false;
      let fCode: number | null = null;
      const waiters = new Set<() => void>();
      const wake = () => {
        for (const fn of [...waiters]) fn();
      };
      foreignChild.stdout?.setEncoding("utf8");
      foreignChild.stderr?.setEncoding("utf8");
      foreignChild.stdout?.on("data", (chunk: string) => {
        fOut += chunk;
        wake();
      });
      foreignChild.stderr?.on("data", (chunk: string) => {
        fErr += chunk;
        wake();
      });
      foreignChild.on("close", (code) => {
        fCode = code ?? 1;
        fClosed = true;
        wake();
      });
      const waitForeign = (pred: () => boolean) =>
        new Promise<void>((resolveWait, rejectWait) => {
          if (pred()) {
            resolveWait();
            return;
          }
          const timer = setTimeout(() => {
            waiters.delete(check);
            rejectWait(new Error(`Timed out waiting on foreign git update-ref: out=${fOut} err=${fErr}`));
          }, 10_000);
          const check = () => {
            if (pred() || fClosed) {
              clearTimeout(timer);
              waiters.delete(check);
              if (pred()) resolveWait();
              else rejectWait(new Error(`Foreign git update-ref exited early (${fCode}): out=${fOut} err=${fErr}`));
            }
          };
          waiters.add(check);
        });

      try {
        foreignChild.stdin!.write("start\0");
        await waitForeign(() => fOut.includes("start: ok\n"));
        foreignChild.stdin!.write(`update refs/heads/main\0${foreignOid}\0${prep.headSha}\0prepare\0`);
        await waitForeign(() => fOut.includes("prepare: ok\n"));

        expect(existsSync(foreignLockPath)).toBe(true);
        const foreignIno = lstatSync(foreignLockPath).ino;

        const blockedRes = await runAtomicLockedPublishTransaction({
          repoDir: root,
          createBranch: false,
          targetBranch: "main",
          expectedCurrentBranch: "main",
          expectedHeadSha: prep.headSha,
          expectedIndexTreeOid: prep.indexTreeOid,
          expectedTreeOid: prep.candidateTreeOid,
          filesToStage: ["f.ts"],
          expectedCommitPaths: ["f.ts"],
          commitMessage: "ship: blocked by concurrent git",
          env,
        });
        expect(blockedRes).toMatchObject({ ok: false, stage: "prepare" });
        expect(existsSync(join(prep.gitDir, PUBLISH_GIT_TX_LOCKS_FILENAME))).toBe(false);
        expect(existsSync(foreignLockPath)).toBe(true);
        expect(lstatSync(foreignLockPath).ino).toBe(foreignIno);

        foreignChild.stdin!.write("commit\0");
        foreignChild.stdin!.end();
        await waitForeign(() => fClosed);
        expect(fCode).toBe(0);
        expect(fOut).toContain("commit: ok\n");
        expect(await git(root, env, "rev-parse", "refs/heads/main")).toBe(foreignOid);
      } finally {
        if (!fClosed) {
          foreignChild.kill("SIGKILL");
          await new Promise<void>((r) => foreignChild.once("close", () => r()));
        }
      }
    }
  }, 25_000);

  it("R2-S2 (Round 2 S2): switched HEAD at same OID never locks or strands untracked branch locks", async () => {
    const { root, env } = await setupRepo("files");
    await writeFile(join(root, "f.ts"), "export const r2s2 = 1;\n", "utf8");
    const prep = await stageCandidateTree(root, env, ["f.ts"]);
    await git(root, env, "branch", "other", prep.headSha);
    await git(root, env, "symbolic-ref", "HEAD", "refs/heads/other");

    const otherLock = join(prep.commonDir, "refs", "heads", "other.lock");
    const mainLock = join(prep.commonDir, "refs", "heads", "main.lock");
    const headLock = join(prep.gitDir, "HEAD.lock");
    const gitTxRecord = join(prep.gitDir, PUBLISH_GIT_TX_LOCKS_FILENAME);

    // Sub-case A: normal run fails cleanly with symbolic_ref and leaves no lock on other/main/HEAD
    const switchedRes = await runAtomicLockedPublishTransaction({
      repoDir: root,
      createBranch: false,
      targetBranch: "main",
      expectedCurrentBranch: "main",
      expectedHeadSha: prep.headSha,
      expectedIndexTreeOid: prep.indexTreeOid,
      expectedTreeOid: prep.candidateTreeOid,
      filesToStage: ["f.ts"],
      expectedCommitPaths: ["f.ts"],
      commitMessage: "ship: switched head abort",
      env,
    });
    expect(switchedRes).toMatchObject({ ok: false, stage: "symbolic_ref" });
    expect(existsSync(otherLock)).toBe(false);
    expect(existsSync(mainLock)).toBe(false);
    expect(existsSync(headLock)).toBe(false);
    expect(existsSync(gitTxRecord)).toBe(false);

    // Sub-case B: SIGKILL right after prepare:ok leaves NO other.lock and cleans main.lock + record cleanly
    let killedChild = false;
    const killedRes = await runAtomicLockedPublishTransaction({
      repoDir: root,
      createBranch: false,
      targetBranch: "main",
      expectedCurrentBranch: "main",
      expectedHeadSha: prep.headSha,
      expectedIndexTreeOid: prep.indexTreeOid,
      expectedTreeOid: prep.candidateTreeOid,
      filesToStage: ["f.ts"],
      expectedCommitPaths: ["f.ts"],
      commitMessage: "ship: switched head kill",
      env,
      fsyncDirectory: (d) => {
        defaultFsyncDirectory(d);
        if (!killedChild && existsSync(gitTxRecord)) {
          killedChild = true;
          expect(existsSync(otherLock)).toBe(false);
          expect(existsSync(mainLock)).toBe(true);
          const rec = JSON.parse(readFileSync(gitTxRecord, "utf8")) as { pid: number };
          try {
            process.kill(-rec.pid, "SIGKILL");
          } catch {
            process.kill(rec.pid, "SIGKILL");
          }
        }
      },
    });
    expect(killedChild).toBe(true);
    expect(killedRes.ok).toBe(false);
    expect(existsSync(otherLock)).toBe(false);
    expect(existsSync(mainLock)).toBe(false);
    expect(existsSync(headLock)).toBe(false);
    expect(existsSync(gitTxRecord)).toBe(false);

    // Sub-case C: pre-existing foreign HEAD.lock is preserved untouched when HEAD points to `other`
    await writeFile(headLock, "foreign-head-lock\n", "utf8");
    try {
      const foreignHeadRes = await runAtomicLockedPublishTransaction({
        repoDir: root,
        createBranch: false,
        targetBranch: "main",
        expectedCurrentBranch: "main",
        expectedHeadSha: prep.headSha,
        expectedIndexTreeOid: prep.indexTreeOid,
        expectedTreeOid: prep.candidateTreeOid,
        filesToStage: ["f.ts"],
        expectedCommitPaths: ["f.ts"],
        commitMessage: "ship: preserve foreign HEAD.lock",
        env,
      });
      expect(foreignHeadRes).toMatchObject({ ok: false, stage: "symbolic_ref" });
      expect(readFileSync(headLock, "utf8")).toBe("foreign-head-lock\n");
      expect(existsSync(otherLock)).toBe(false);
      expect(existsSync(mainLock)).toBe(false);
      expect(existsSync(gitTxRecord)).toBe(false);
    } finally {
      await rm(headLock, { force: true });
    }

    // Next publish targeting `other` succeeds without any leftover lock obstruction
    const otherOk = await runAtomicLockedPublishTransaction({
      repoDir: root,
      createBranch: false,
      targetBranch: "other",
      expectedCurrentBranch: "other",
      expectedHeadSha: prep.headSha,
      expectedIndexTreeOid: prep.indexTreeOid,
      expectedTreeOid: prep.candidateTreeOid,
      filesToStage: ["f.ts"],
      expectedCommitPaths: ["f.ts"],
      commitMessage: "ship: publish on other",
      env,
    });
    expect(otherOk).toMatchObject({ ok: true, decision: "commit" });

    // Sub-case D: when HEAD -> main, createBranch: false SIGKILL in onPrepared cleans BOTH implicit HEAD.lock and main.lock
    {
      const { root: mainRoot, env: mainEnv } = await setupRepo("files");
      await writeFile(join(mainRoot, "m.ts"), "export const r2s2Main = 1;\n", "utf8");
      const prepMain = await stageCandidateTree(mainRoot, mainEnv, ["m.ts"]);
      const killedMain = await runAtomicLockedPublishTransaction({
        repoDir: mainRoot,
        createBranch: false,
        targetBranch: "main",
        expectedCurrentBranch: "main",
        expectedHeadSha: prepMain.headSha,
        expectedIndexTreeOid: prepMain.indexTreeOid,
        expectedTreeOid: prepMain.candidateTreeOid,
        filesToStage: ["m.ts"],
        expectedCommitPaths: ["m.ts"],
        commitMessage: "ship: kill implicit HEAD.lock tx",
        env: mainEnv,
        onPrepared: ({ updateRefPid }) => {
          expect(updateRefPid).toBeGreaterThan(0);
          try {
            process.kill(-updateRefPid!, "SIGKILL");
          } catch {
            process.kill(updateRefPid!, "SIGKILL");
          }
          return "commit";
        },
      });
      expect(killedMain.ok).toBe(false);
      expect(existsSync(join(prepMain.gitDir, "HEAD.lock"))).toBe(false);
      expect(existsSync(join(prepMain.commonDir, "refs", "heads", "main.lock"))).toBe(false);
      expect(existsSync(join(prepMain.gitDir, PUBLISH_GIT_TX_LOCKS_FILENAME))).toBe(false);

      const mainOk = await runAtomicLockedPublishTransaction({
        repoDir: mainRoot,
        createBranch: false,
        targetBranch: "main",
        expectedCurrentBranch: "main",
        expectedHeadSha: prepMain.headSha,
        expectedIndexTreeOid: prepMain.indexTreeOid,
        expectedTreeOid: prepMain.candidateTreeOid,
        filesToStage: ["m.ts"],
        expectedCommitPaths: ["m.ts"],
        commitMessage: "ship: main retry after kill",
        env: mainEnv,
      });
      expect(mainOk).toMatchObject({ ok: true, decision: "commit" });
    }
  }, 25_000);

  it("R2-S3 (Round 2 S3): journals empty-delta createBranch and recovers both partial rollback and finish", async () => {
    for (const refFormat of ["files", "reftable"] as const) {
      // Sub-case A: empty-delta createBranch crash loses targetBranch leaving dangling HEAD -> finish refuses, rollback restores HEAD cleanly
      {
        const { root, env } = await setupRepo(refFormat);
        const headOid = await git(root, env, "rev-parse", "HEAD");
        const headTreeOid = await git(root, env, "rev-parse", "HEAD^{tree}");
        const gitDir = await git(root, env, "rev-parse", "--path-format=absolute", "--git-dir");
        const recoveryPath = join(gitDir, PUBLISH_RECOVERY_FILENAME);
        const ownerPath = join(gitDir, PUBLISH_LOCK_OWNER_FILENAME);
        const indexLockPath = join(gitDir, "index.lock");

        let afterPrepared = false;
        const crashedPartial = await runAtomicLockedPublishTransaction({
          repoDir: root,
          createBranch: true,
          targetBranch: "ship/r2s3/partial",
          expectedCurrentBranch: "main",
          expectedHeadSha: headOid,
          expectedIndexTreeOid: headTreeOid,
          expectedTreeOid: null,
          filesToStage: [],
          expectedCommitPaths: [],
          env,
          onPrepared: () => {
            afterPrepared = true;
            return "commit";
          },
          fsyncFile: (f) => {
            if (afterPrepared && f === join(gitDir, "HEAD")) {
              throw Object.assign(new Error("EIO on empty-delta HEAD sync"), { code: "EIO" });
            }
            defaultFsyncFile(f);
          },
        });
        expect(crashedPartial).toMatchObject({
          ok: false,
          stage: "index_install",
          targetOid: headOid,
          recoveryPending: true,
        });
        const recJson = JSON.parse(readFileSync(recoveryPath, "utf8")) as Record<string, unknown>;
        expect(recJson.hasPreparedIndex).toBe(false);
        expect(recJson.preparedIndexSha256).toBeUndefined();

        await git(root, env, "update-ref", "-d", "refs/heads/ship/r2s3/partial");
        expect(await git(root, env, "symbolic-ref", "--no-recurse", "HEAD")).toBe("refs/heads/ship/r2s3/partial");

        expect(await recoverPendingPublishAt(root, "finish", { env })).toMatchObject({
          ok: false,
          reason: "ref_not_committed",
        });

        const rb = await recoverPendingPublishAt(root, "rollback", { env });
        expect(rb).toEqual({
          ok: true,
          action: "rolled_back",
          headSha: headOid,
        });
        expect(await git(root, env, "symbolic-ref", "--no-recurse", "HEAD")).toBe("refs/heads/main");
        expect(existsSync(indexLockPath)).toBe(false);
        expect(existsSync(ownerPath)).toBe(false);
        expect(existsSync(recoveryPath)).toBe(false);
      }

      // Sub-case B: empty-delta createBranch crash after commit where targetBranch persisted -> finish succeeds cleanly
      {
        const { root, env } = await setupRepo(refFormat);
        const headOid = await git(root, env, "rev-parse", "HEAD");
        const headTreeOid = await git(root, env, "rev-parse", "HEAD^{tree}");
        const gitDir = await git(root, env, "rev-parse", "--path-format=absolute", "--git-dir");
        const recoveryPath = join(gitDir, PUBLISH_RECOVERY_FILENAME);
        const ownerPath = join(gitDir, PUBLISH_LOCK_OWNER_FILENAME);
        const indexLockPath = join(gitDir, "index.lock");

        let afterPrepared = false;
        const crashedFinish = await runAtomicLockedPublishTransaction({
          repoDir: root,
          createBranch: true,
          targetBranch: "ship/r2s3/finish",
          expectedCurrentBranch: "main",
          expectedHeadSha: headOid,
          expectedIndexTreeOid: headTreeOid,
          expectedTreeOid: null,
          filesToStage: [],
          expectedCommitPaths: [],
          env,
          onPrepared: () => {
            afterPrepared = true;
            return "commit";
          },
          fsyncFile: (f) => {
            if (afterPrepared && f === join(gitDir, "HEAD")) {
              throw Object.assign(new Error("EIO on empty-delta finish sync"), { code: "EIO" });
            }
            defaultFsyncFile(f);
          },
        });
        expect(crashedFinish).toMatchObject({
          ok: false,
          stage: "index_install",
          targetOid: headOid,
          recoveryPending: true,
        });

        const fin = await recoverPendingPublishAt(root, "finish", { env });
        expect(fin).toEqual({
          ok: true,
          action: "already_installed",
          headSha: headOid,
        });
        expect(await git(root, env, "symbolic-ref", "--no-recurse", "HEAD")).toBe("refs/heads/ship/r2s3/finish");
        expect(await git(root, env, "rev-parse", "HEAD")).toBe(headOid);
        expect(existsSync(indexLockPath)).toBe(false);
        expect(existsSync(ownerPath)).toBe(false);
        expect(existsSync(recoveryPath)).toBe(false);
      }
    }
  }, 25_000);

  it("R3-S2: linked worktree createBranch rollback works across files and reftable and protects common branch refs", async () => {
    for (const refFormat of ["files", "reftable"] as const) {
      // Sub-case A: committed createBranch with prepared index + foreign common-lock protection + rollback
      {
        const { root, env } = await setupRepo(refFormat);
        const wtParent = await mkdtemp(join(tmpdir(), `ship-gittx-r3s2-a-${refFormat}-`));
        dirs.push(wtParent);
        const wtDir = join(wtParent, "wt");
        await git(root, env, "worktree", "add", "-b", "wt/base", wtDir);

        const wtGitDir = await git(wtDir, env, "rev-parse", "--path-format=absolute", "--git-dir");
        const wtCommonDir = await git(wtDir, env, "rev-parse", "--path-format=absolute", "--git-common-dir");
        expect(wtGitDir).not.toBe(wtCommonDir);

        await writeFile(join(wtDir, "wt-change.ts"), "export const wtChange = 1;\n", "utf8");
        const prep = await stageCandidateTree(wtDir, env, ["wt-change.ts"]);
        expect(prep.candidateTreeOid).not.toBeNull();

        const crashed = await runAtomicLockedPublishTransaction({
          repoDir: wtDir,
          createBranch: true,
          targetBranch: "ship/r3s2/committed",
          expectedCurrentBranch: "wt/base",
          expectedHeadSha: prep.headSha,
          expectedIndexTreeOid: prep.indexTreeOid,
          expectedTreeOid: prep.candidateTreeOid,
          filesToStage: ["wt-change.ts"],
          expectedCommitPaths: ["wt-change.ts"],
          commitMessage: "ship: linked worktree r3s2 committed",
          env,
          onBeforeIndexRename: () => {
            throw new Error("Crash before index rename on linked worktree");
          },
        });
        expect(crashed).toMatchObject({
          ok: false,
          stage: "index_install",
          recoveryPending: true,
        });
        const targetOid = (crashed as { targetOid: string }).targetOid;
        expect(await git(wtDir, env, "symbolic-ref", "--no-recurse", "HEAD")).toBe("refs/heads/ship/r3s2/committed");
        expect(await git(wtDir, env, "rev-parse", "refs/heads/ship/r3s2/committed")).toBe(targetOid);

        // Foreign common lock protecting wt/base (or common reftable tables.list) must block rollback fail-closed.
        const foreignCommonLock =
          refFormat === "reftable"
            ? join(wtCommonDir, "reftable", "tables.list.lock")
            : join(wtCommonDir, "refs", "heads", "wt", "base.lock");
        await writeFile(foreignCommonLock, "foreign-common-lock\n", "utf8");

        const blocked = await recoverPendingPublishAt(wtDir, "rollback", { env });
        expect(blocked).toMatchObject({ ok: false, reason: "ref_drift" });
        expect(readFileSync(foreignCommonLock, "utf8")).toBe("foreign-common-lock\n");
        expect(await git(wtDir, env, "symbolic-ref", "--no-recurse", "HEAD")).toBe("refs/heads/ship/r3s2/committed");

        await rm(foreignCommonLock);
        const rb = await recoverPendingPublishAt(wtDir, "rollback", { env });
        expect(rb).toEqual({
          ok: true,
          action: "rolled_back",
          headSha: prep.headSha,
          retainedTargetBranch: "ship/r3s2/committed",
        });
        expect(await git(wtDir, env, "symbolic-ref", "--no-recurse", "HEAD")).toBe("refs/heads/wt/base");
        expect(await git(wtDir, env, "rev-parse", "HEAD")).toBe(prep.headSha);
        expect(await git(wtDir, env, "rev-parse", "refs/heads/ship/r3s2/committed")).toBe(targetOid);
        expect(existsSync(join(wtGitDir, PUBLISH_RECOVERY_FILENAME))).toBe(false);
        expect(existsSync(join(wtGitDir, PUBLISH_LOCK_OWNER_FILENAME))).toBe(false);
        expect(existsSync(join(wtGitDir, PUBLISH_REF_LOCKS_FILENAME))).toBe(false);
        expect(existsSync(join(wtGitDir, PUBLISH_GIT_TX_LOCKS_FILENAME))).toBe(false);
        expect(existsSync(join(wtGitDir, "index.lock"))).toBe(false);
        expect(
          (await readdir(wtGitDir)).some((entry) => entry !== PUBLISH_LOCK_FILENAME && entry.endsWith(".lock")),
        ).toBe(false);
        if (refFormat === "reftable") {
          expect((await readdir(join(wtGitDir, "reftable"))).some((entry) => entry.endsWith(".lock"))).toBe(false);
          expect((await readdir(join(wtCommonDir, "reftable"))).some((entry) => entry.endsWith(".lock"))).toBe(false);
        }
      }

      // Sub-case B: partial dangling-HEAD empty-delta createBranch on linked worktree -> finish refuses, rollback restores HEAD
      {
        const { root, env } = await setupRepo(refFormat);
        const wtParent = await mkdtemp(join(tmpdir(), `ship-gittx-r3s2-b-${refFormat}-`));
        dirs.push(wtParent);
        const wtDir = join(wtParent, "wt");
        await git(root, env, "worktree", "add", "-b", "wt/base", wtDir);

        const wtHead = await git(wtDir, env, "rev-parse", "HEAD");
        const wtTree = await git(wtDir, env, "rev-parse", "HEAD^{tree}");
        const wtGitDir = await git(wtDir, env, "rev-parse", "--path-format=absolute", "--git-dir");
        const wtCommonDir = await git(wtDir, env, "rev-parse", "--path-format=absolute", "--git-common-dir");

        let afterPrepared = false;
        const crashedPartial = await runAtomicLockedPublishTransaction({
          repoDir: wtDir,
          createBranch: true,
          targetBranch: "ship/r3s2/partial",
          expectedCurrentBranch: "wt/base",
          expectedHeadSha: wtHead,
          expectedIndexTreeOid: wtTree,
          expectedTreeOid: null,
          filesToStage: [],
          expectedCommitPaths: [],
          env,
          onPrepared: () => {
            afterPrepared = true;
            return "commit";
          },
          fsyncFile: (f) => {
            if (afterPrepared && f === join(wtGitDir, "HEAD")) {
              throw Object.assign(new Error("EIO on linked worktree partial HEAD sync"), { code: "EIO" });
            }
            defaultFsyncFile(f);
          },
        });
        expect(crashedPartial).toMatchObject({
          ok: false,
          stage: "index_install",
          targetOid: wtHead,
          recoveryPending: true,
        });

        await git(wtDir, env, "update-ref", "-d", "refs/heads/ship/r3s2/partial");
        expect(await git(wtDir, env, "symbolic-ref", "--no-recurse", "HEAD")).toBe("refs/heads/ship/r3s2/partial");

        expect(await recoverPendingPublishAt(wtDir, "finish", { env })).toMatchObject({
          ok: false,
          reason: "ref_not_committed",
        });

        const rb = await recoverPendingPublishAt(wtDir, "rollback", { env });
        expect(rb).toEqual({
          ok: true,
          action: "rolled_back",
          headSha: wtHead,
        });
        expect("retainedTargetBranch" in rb).toBe(false);
        expect(await git(wtDir, env, "symbolic-ref", "--no-recurse", "HEAD")).toBe("refs/heads/wt/base");
        expect(await git(wtDir, env, "rev-parse", "HEAD")).toBe(wtHead);
        expect(existsSync(join(wtGitDir, PUBLISH_RECOVERY_FILENAME))).toBe(false);
        expect(existsSync(join(wtGitDir, PUBLISH_LOCK_OWNER_FILENAME))).toBe(false);
        expect(existsSync(join(wtGitDir, PUBLISH_REF_LOCKS_FILENAME))).toBe(false);
        expect(existsSync(join(wtGitDir, PUBLISH_GIT_TX_LOCKS_FILENAME))).toBe(false);
        expect(existsSync(join(wtGitDir, "index.lock"))).toBe(false);
        expect(
          (await readdir(wtGitDir)).some((entry) => entry !== PUBLISH_LOCK_FILENAME && entry.endsWith(".lock")),
        ).toBe(false);
        if (refFormat === "reftable") {
          expect((await readdir(join(wtGitDir, "reftable"))).some((entry) => entry.endsWith(".lock"))).toBe(false);
          expect((await readdir(join(wtCommonDir, "reftable"))).some((entry) => entry.endsWith(".lock"))).toBe(false);
        }
      }
    }
  }, 25_000);

  it("R3-S3: finish and rollback re-verify index.lock ownership right at cleanup unlink and preserve concurrent foreign index.lock", async () => {
    const setupEmptyDeltaCrash = async (branchName: string) => {
      const { root, env } = await setupRepo();
      const headOid = await git(root, env, "rev-parse", "HEAD");
      const headTreeOid = await git(root, env, "rev-parse", "HEAD^{tree}");
      const gitDir = await git(root, env, "rev-parse", "--path-format=absolute", "--git-dir");
      const recoveryPath = join(gitDir, PUBLISH_RECOVERY_FILENAME);
      const ownerPath = join(gitDir, PUBLISH_LOCK_OWNER_FILENAME);
      const indexLockPath = join(gitDir, "index.lock");

      let afterPrepared = false;
      const crashed = await runAtomicLockedPublishTransaction({
        repoDir: root,
        createBranch: true,
        targetBranch: branchName,
        expectedCurrentBranch: "main",
        expectedHeadSha: headOid,
        expectedIndexTreeOid: headTreeOid,
        expectedTreeOid: null,
        filesToStage: [],
        expectedCommitPaths: [],
        env,
        onPrepared: () => {
          afterPrepared = true;
          return "commit";
        },
        fsyncFile: (f) => {
          if (afterPrepared && f === join(gitDir, "HEAD")) {
            throw Object.assign(new Error("EIO after empty-delta commit"), { code: "EIO" });
          }
          defaultFsyncFile(f);
        },
      });
      expect(crashed).toMatchObject({
        ok: false,
        stage: "index_install",
        targetOid: headOid,
        recoveryPending: true,
      });
      return { root, env, headOid, gitDir, recoveryPath, ownerPath, indexLockPath };
    };

    // Sub-case A: interrupted sentinel removal + concurrent foreign index.lock arriving before finish cleanup unlink
    {
      const ctx = await setupEmptyDeltaCrash("ship/r3s3/finish-race");
      unlinkSync(ctx.indexLockPath);
      let injected = false;
      let foreignIno = -1;
      const res = await recoverPendingPublishAt(ctx.root, "finish", {
        env: ctx.env,
        fsyncFile: (f) => {
          if (!injected && f === join(ctx.gitDir, "HEAD")) {
            injected = true;
            writeFileSync(ctx.indexLockPath, "foreign-concurrent-update-index-lock\n", "utf8");
            foreignIno = lstatSync(ctx.indexLockPath).ino;
          }
          defaultFsyncFile(f);
        },
      });
      expect(injected).toBe(true);
      expect(res).toEqual({ ok: true, action: "already_installed", headSha: ctx.headOid });
      expect(existsSync(ctx.recoveryPath)).toBe(false);
      expect(existsSync(ctx.ownerPath)).toBe(false);
      expect(existsSync(ctx.indexLockPath)).toBe(true);
      expect(readFileSync(ctx.indexLockPath, "utf8")).toBe("foreign-concurrent-update-index-lock\n");
      expect(lstatSync(ctx.indexLockPath).ino).toBe(foreignIno);
    }

    // Sub-case B: interrupted sentinel removal + concurrent foreign index.lock arriving before rollback cleanup unlink
    {
      const ctx = await setupEmptyDeltaCrash("ship/r3s3/rollback-race");
      unlinkSync(ctx.indexLockPath);
      let injected = false;
      let foreignIno = -1;
      const res = await recoverPendingPublishAt(ctx.root, "rollback", {
        env: ctx.env,
        fsyncFile: (f) => {
          if (!injected && f === join(ctx.gitDir, "HEAD")) {
            injected = true;
            writeFileSync(ctx.indexLockPath, "foreign-concurrent-rollback-index-lock\n", "utf8");
            foreignIno = lstatSync(ctx.indexLockPath).ino;
          }
          defaultFsyncFile(f);
        },
      });
      expect(injected).toBe(true);
      expect(res).toEqual({
        ok: true,
        action: "rolled_back",
        headSha: ctx.headOid,
        retainedTargetBranch: "ship/r3s3/rollback-race",
      });
      expect(await git(ctx.root, ctx.env, "symbolic-ref", "--no-recurse", "HEAD")).toBe("refs/heads/main");
      expect(existsSync(ctx.recoveryPath)).toBe(false);
      expect(existsSync(ctx.ownerPath)).toBe(false);
      expect(existsSync(ctx.indexLockPath)).toBe(true);
      expect(readFileSync(ctx.indexLockPath, "utf8")).toBe("foreign-concurrent-rollback-index-lock\n");
      expect(lstatSync(ctx.indexLockPath).ino).toBe(foreignIno);
    }

    // Sub-case C: sentinel present at start, replaced by foreign index.lock right before cleanup unlink -> fail closed
    for (const mode of ["finish", "rollback"] as const) {
      const ctx = await setupEmptyDeltaCrash(`ship/r3s3/swapped-${mode}`);
      let injected = false;
      let foreignIno = -1;
      const res = await recoverPendingPublishAt(ctx.root, mode, {
        env: ctx.env,
        fsyncFile: (f) => {
          if (!injected && f === join(ctx.gitDir, "HEAD")) {
            injected = true;
            unlinkSync(ctx.indexLockPath);
            writeFileSync(ctx.indexLockPath, "foreign-swapped-lock\n", "utf8");
            foreignIno = lstatSync(ctx.indexLockPath).ino;
          }
          defaultFsyncFile(f);
        },
      });
      expect(injected).toBe(true);
      expect(res).toMatchObject({ ok: false, reason: "invalid_index_lock" });
      expect(existsSync(ctx.indexLockPath)).toBe(true);
      expect(readFileSync(ctx.indexLockPath, "utf8")).toBe("foreign-swapped-lock\n");
      expect(lstatSync(ctx.indexLockPath).ino).toBe(foreignIno);
      expect(existsSync(ctx.recoveryPath)).toBe(true);
    }

    // Sub-case D: prepared index.lock replaced by foreign index.lock right before rollback cleanup unlink -> fail closed
    {
      const { root, env } = await setupRepo();
      await writeFile(join(root, "prep.ts"), "export const prep = 1;\n", "utf8");
      const prep = await stageCandidateTree(root, env, ["prep.ts"]);
      expect(prep.candidateTreeOid).not.toBeNull();
      const indexLockPath = join(prep.gitDir, "index.lock");
      const recoveryPath = join(prep.gitDir, PUBLISH_RECOVERY_FILENAME);

      const crashed = await runAtomicLockedPublishTransaction({
        repoDir: root,
        createBranch: true,
        targetBranch: "ship/r3s3/prepared-swap",
        expectedCurrentBranch: "main",
        expectedHeadSha: prep.headSha,
        expectedIndexTreeOid: prep.indexTreeOid,
        expectedTreeOid: prep.candidateTreeOid,
        filesToStage: ["prep.ts"],
        expectedCommitPaths: ["prep.ts"],
        commitMessage: "ship: prepared swap test",
        env,
        onBeforeIndexRename: () => {
          throw new Error("Crash with prepared index.lock");
        },
      });
      expect(crashed).toMatchObject({
        ok: false,
        stage: "index_install",
        recoveryPending: true,
      });

      let injected = false;
      let foreignIno = -1;
      const res = await recoverPendingPublishAt(root, "rollback", {
        env,
        fsyncFile: (f) => {
          if (!injected && f === join(prep.gitDir, "HEAD")) {
            injected = true;
            unlinkSync(indexLockPath);
            writeFileSync(indexLockPath, "foreign-prepared-replacement\n", "utf8");
            foreignIno = lstatSync(indexLockPath).ino;
          }
          defaultFsyncFile(f);
        },
      });
      expect(injected).toBe(true);
      expect(res).toMatchObject({ ok: false, reason: "invalid_index_lock" });
      expect(existsSync(indexLockPath)).toBe(true);
      expect(readFileSync(indexLockPath, "utf8")).toBe("foreign-prepared-replacement\n");
      expect(lstatSync(indexLockPath).ino).toBe(foreignIno);
      expect(existsSync(recoveryPath)).toBe(true);
    }
  }, 25_000);

  it("R4-S1: refuses to enroll unverified reftable locks when /proc fd verification returns null or false", async () => {
    // Sub-case A: required common reftable lock returns null (e.g. /proc/<pid>/fd denied) -> aborts fail-closed without writing git-tx-locks
    {
      const { root, env } = await setupRepo("reftable");
      await writeFile(join(root, "r4s1.ts"), "export const r4s1 = 1;\n", "utf8");
      const prep = await stageCandidateTree(root, env, ["r4s1.ts"]);
      expect(prep.candidateTreeOid).not.toBeNull();

      const res = await runAtomicLockedPublishTransaction({
        repoDir: root,
        createBranch: false,
        targetBranch: "main",
        expectedCurrentBranch: "main",
        expectedHeadSha: prep.headSha,
        expectedIndexTreeOid: prep.indexTreeOid,
        expectedTreeOid: prep.candidateTreeOid,
        filesToStage: ["r4s1.ts"],
        expectedCommitPaths: ["r4s1.ts"],
        commitMessage: "ship: r4s1 proc denied",
        env,
        checkProcessHoldsOpenInode: () => null,
      });

      expect(res).toMatchObject({ ok: false, stage: "finalize" });
      expect(await git(root, env, "rev-parse", "HEAD")).toBe(prep.headSha);
      expect(existsSync(join(prep.gitDir, PUBLISH_GIT_TX_LOCKS_FILENAME))).toBe(false);
      expect(existsSync(join(prep.commonDir, "reftable", "tables.list.lock"))).toBe(false);
      expect(existsSync(join(prep.gitDir, "index.lock"))).toBe(false);
      expect(existsSync(join(prep.gitDir, PUBLISH_LOCK_OWNER_FILENAME))).toBe(false);
    }

    // Sub-case B: linked reftable worktree with live concurrent git update-ref holding worktrees/<wt>/reftable/tables.list.lock
    const runCommitTreeWithMessage = (
      cwd: string,
      execEnv: NodeJS.ProcessEnv,
      args: readonly string[],
      stdin: string,
    ): Promise<{ code: number; stdout: string; stderr: string }> =>
      new Promise((resolvePromise, rejectPromise) => {
        const child = spawn("git", ["-C", cwd, ...args], {
          cwd,
          env: execEnv,
          stdio: ["pipe", "pipe", "pipe"],
        });
        let out = "";
        let err = "";
        child.stdout?.setEncoding("utf8");
        child.stderr?.setEncoding("utf8");
        child.stdout?.on("data", (chunk: string) => {
          out += chunk;
        });
        child.stderr?.on("data", (chunk: string) => {
          err += chunk;
        });
        child.on("error", rejectPromise);
        child.on("close", (code) => {
          resolvePromise({ code: code ?? 1, stdout: out, stderr: err });
        });
        child.stdin?.end(stdin);
      });

    const startPreparedWorktreeTx = async (wtDir: string, env: NodeJS.ProcessEnv) => {
      const child = spawn("git", ["-C", wtDir, "update-ref", "--no-deref", "--stdin", "-z"], {
        cwd: wtDir,
        env,
        stdio: ["pipe", "pipe", "pipe"],
      });
      let out = "";
      let err = "";
      let closed = false;
      let exitCode: number | null = null;
      const listeners = new Set<() => void>();
      const notify = () => {
        for (const fn of [...listeners]) fn();
      };
      const waitUntil = (pred: () => boolean, ms = 10_000): Promise<boolean> =>
        new Promise((res) => {
          if (pred() || closed) {
            res(pred());
            return;
          }
          const timer = setTimeout(() => {
            cleanup();
            res(pred());
          }, ms);
          const check = () => {
            if (pred() || closed) {
              cleanup();
              res(pred());
            }
          };
          const cleanup = () => {
            clearTimeout(timer);
            listeners.delete(check);
          };
          listeners.add(check);
        });
      child.stdout?.setEncoding("utf8");
      child.stderr?.setEncoding("utf8");
      child.stdout?.on("data", (c: string) => {
        out += c;
        notify();
      });
      child.stderr?.on("data", (c: string) => {
        err += c;
        notify();
      });
      child.on("close", (code) => {
        exitCode = code ?? 1;
        closed = true;
        notify();
      });
      child.stdin!.write("start\0symref-update HEAD\0refs/heads/wt/live\0ref\0refs/heads/wt/other\0prepare\0");
      const preparedOk = await waitUntil(() => out.includes("prepare: ok\n"));
      expect(preparedOk, `live git update-ref prepare failed: ${err}`).toBe(true);
      return {
        commitAndWait: async () => {
          child.stdin!.end("commit\0");
          const done = await waitUntil(() => closed);
          return { done, exitCode, out, err };
        },
        kill: () => {
          if (!closed) {
            try {
              child.kill("SIGKILL");
            } catch {
              // Ignore already exited child.
            }
          }
        },
      };
    };

    for (const mode of ["proc_denied_all", "proc_optional_unverified"] as const) {
      const { root, env } = await setupRepo("reftable");
      const wtParent = await mkdtemp(join(tmpdir(), `ship-gittx-r4s1-wt-${mode}-`));
      dirs.push(wtParent);
      const wtDir = join(wtParent, "wt");
      await git(root, env, "worktree", "add", "-b", "wt/base", wtDir);
      await git(root, env, "branch", "wt/other");
      await git(root, env, "branch", "wt/live");

      await writeFile(join(wtDir, "r4s1-wt.ts"), `export const r4s1Wt = "${mode}";\n`, "utf8");
      const prep = await stageCandidateTree(wtDir, env, ["r4s1-wt.ts"]);
      expect(prep.candidateTreeOid).not.toBeNull();

      const state: {
        liveTx: Awaited<ReturnType<typeof startPreparedWorktreeTx>> | null;
        wtLockStat: { dev: number; ino: number } | null;
      } = {
        liveTx: null,
        wtLockStat: null,
      };
      const wtLockPath = join(prep.gitDir, "reftable", "tables.list.lock");
      const observedGitTxScopes: string[] = [];

      try {
        const res = await runAtomicLockedPublishTransaction({
          repoDir: wtDir,
          createBranch: false,
          targetBranch: "wt/base",
          expectedCurrentBranch: "wt/base",
          expectedHeadSha: prep.headSha,
          expectedIndexTreeOid: prep.indexTreeOid,
          expectedTreeOid: prep.candidateTreeOid,
          filesToStage: ["r4s1-wt.ts"],
          expectedCommitPaths: ["r4s1-wt.ts"],
          commitMessage: `ship: r4s1 ${mode}`,
          env,
          execCommitTree: async (args, stdin) => {
            const commitRes = await runCommitTreeWithMessage(wtDir, env, args, stdin);
            await git(wtDir, env, "symbolic-ref", "HEAD", "refs/heads/wt/other");
            state.liveTx = await startPreparedWorktreeTx(wtDir, env);
            const st = lstatSync(wtLockPath);
            state.wtLockStat = { dev: st.dev, ino: st.ino };
            return commitRes;
          },
          fsyncDirectory: (dirPath) => {
            defaultFsyncDirectory(dirPath);
            const locksPath = join(prep.gitDir, PUBLISH_GIT_TX_LOCKS_FILENAME);
            if (dirPath === prep.gitDir && existsSync(locksPath)) {
              const parsed = JSON.parse(readFileSync(locksPath, "utf8")) as {
                locks: Array<{ target: { kind: string; scope?: string } }>;
              };
              for (const entry of parsed.locks) {
                observedGitTxScopes.push(`${entry.target.kind}:${entry.target.scope ?? ""}`);
              }
            }
          },
          checkProcessHoldsOpenInode: (_pid, dev, ino) => {
            if (mode === "proc_denied_all") return null;
            if (state.wtLockStat !== null && dev === state.wtLockStat.dev && ino === state.wtLockStat.ino) {
              return null;
            }
            return true;
          },
        });

        expect(state.liveTx).not.toBeNull();
        expect(state.wtLockStat).not.toBeNull();
        if (mode === "proc_denied_all") {
          expect(res).toMatchObject({ ok: false, stage: "finalize" });
          expect(observedGitTxScopes).toEqual([]);
        } else {
          expect(res).toMatchObject({ ok: false, stage: "symbolic_ref" });
          expect(observedGitTxScopes).not.toContain("reftable:worktree");
        }

        expect(existsSync(join(prep.gitDir, PUBLISH_GIT_TX_LOCKS_FILENAME))).toBe(false);
        expect(existsSync(wtLockPath)).toBe(true);
        const stillLiveStat = lstatSync(wtLockPath);
        expect(stillLiveStat.dev).toBe(state.wtLockStat!.dev);
        expect(stillLiveStat.ino).toBe(state.wtLockStat!.ino);

        const committed = await state.liveTx!.commitAndWait();
        expect(committed.done).toBe(true);
        expect(committed.exitCode).toBe(0);
        expect(committed.out).toContain("commit: ok\n");
        expect(await git(wtDir, env, "symbolic-ref", "--no-recurse", "HEAD")).toBe("refs/heads/wt/live");
      } finally {
        state.liveTx?.kill();
      }
    }
  }, 25_000);

  it("R4-S2: prepared index.lock requires matching owner dev/ino and digest before both rollback unlink and finish install", async () => {
    const replaceFileSameBytesNewInode = (filePath: string): number => {
      const origStat = lstatSync(filePath);
      const origBytes = readFileSync(filePath);
      const tmpPath = `${filePath}.r4s2-swap-${process.pid}`;
      writeFileSync(tmpPath, origBytes);
      renameSync(tmpPath, filePath);
      const newStat = lstatSync(filePath);
      expect(newStat.ino).not.toBe(origStat.ino);
      return newStat.ino;
    };

    const crashPreparedPublish = async (branchName: string) => {
      const { root, env } = await setupRepo();
      await writeFile(join(root, "r4s2.ts"), "export const r4s2 = 1;\n", "utf8");
      const prep = await stageCandidateTree(root, env, ["r4s2.ts"]);
      expect(prep.candidateTreeOid).not.toBeNull();

      const crashed = await runAtomicLockedPublishTransaction({
        repoDir: root,
        createBranch: true,
        targetBranch: branchName,
        expectedCurrentBranch: "main",
        expectedHeadSha: prep.headSha,
        expectedIndexTreeOid: prep.indexTreeOid,
        expectedTreeOid: prep.candidateTreeOid,
        filesToStage: ["r4s2.ts"],
        expectedCommitPaths: ["r4s2.ts"],
        commitMessage: `ship: ${branchName}`,
        env,
        onBeforeIndexRename: () => {
          throw new Error("Crash with prepared index.lock");
        },
      });
      expect(crashed).toMatchObject({
        ok: false,
        stage: "index_install",
        recoveryPending: true,
      });
      return {
        root,
        env,
        prep,
        indexLockPath: join(prep.gitDir, "index.lock"),
        recoveryPath: join(prep.gitDir, PUBLISH_RECOVERY_FILENAME),
      };
    };

    // Sub-case A: identical-bytes, different-inode replacement BEFORE finish and BEFORE rollback
    {
      const ctx = await crashPreparedPublish("ship/r4s2/before");
      const replacementIno = replaceFileSameBytesNewInode(ctx.indexLockPath);

      expect(await recoverPendingPublishAt(ctx.root, "finish", { env: ctx.env })).toMatchObject({
        ok: false,
        reason: "invalid_index_lock",
      });
      expect(await readFrozenIndexFileTree(ctx.root, ctx.prep.gitDir, ctx.prep.commonDir, ctx.prep.headSha, join(ctx.prep.gitDir, "index"), buildEffectiveGitEnvs(ctx.env))).toEqual({
        ok: true,
        treeOid: ctx.prep.indexTreeOid,
      });
      expect(existsSync(ctx.indexLockPath)).toBe(true);
      expect(lstatSync(ctx.indexLockPath).ino).toBe(replacementIno);
      expect(existsSync(ctx.recoveryPath)).toBe(true);

      expect(await recoverPendingPublishAt(ctx.root, "rollback", { env: ctx.env })).toMatchObject({
        ok: false,
        reason: "invalid_index_lock",
      });
      expect(existsSync(ctx.indexLockPath)).toBe(true);
      expect(lstatSync(ctx.indexLockPath).ino).toBe(replacementIno);
      expect(existsSync(ctx.recoveryPath)).toBe(true);
    }

    // Sub-case B: identical-bytes, different-inode replacement right before rollback cleanup unlink
    {
      const ctx = await crashPreparedPublish("ship/r4s2/rollback-race");
      let swapped = false;
      let replacementIno = -1;
      const rb = await recoverPendingPublishAt(ctx.root, "rollback", {
        env: ctx.env,
        fsyncFile: (f) => {
          if (!swapped && f === join(ctx.prep.gitDir, "HEAD")) {
            swapped = true;
            replacementIno = replaceFileSameBytesNewInode(ctx.indexLockPath);
          }
          defaultFsyncFile(f);
        },
      });
      expect(swapped).toBe(true);
      expect(rb).toMatchObject({ ok: false, reason: "invalid_index_lock" });
      expect(existsSync(ctx.indexLockPath)).toBe(true);
      expect(lstatSync(ctx.indexLockPath).ino).toBe(replacementIno);
      expect(existsSync(ctx.recoveryPath)).toBe(true);
    }

    // Sub-case C: identical-bytes, different-inode replacement right before finish rename
    {
      const ctx = await crashPreparedPublish("ship/r4s2/finish-race");
      let swapped = false;
      let replacementIno = -1;
      const fin = await recoverPendingPublishAt(ctx.root, "finish", {
        env: ctx.env,
        onBeforeFinishRenameCommit: () => {
          swapped = true;
          replacementIno = replaceFileSameBytesNewInode(ctx.indexLockPath);
        },
      });
      expect(swapped).toBe(true);
      expect(fin).toMatchObject({ ok: false, reason: "invalid_index_lock" });
      expect(await readFrozenIndexFileTree(ctx.root, ctx.prep.gitDir, ctx.prep.commonDir, ctx.prep.headSha, join(ctx.prep.gitDir, "index"), buildEffectiveGitEnvs(ctx.env))).toEqual({
        ok: true,
        treeOid: ctx.prep.indexTreeOid,
      });
      expect(existsSync(ctx.indexLockPath)).toBe(true);
      expect(lstatSync(ctx.indexLockPath).ino).toBe(replacementIno);
      expect(existsSync(ctx.recoveryPath)).toBe(true);
    }
  }, 25_000);

  it("R5-S1: git-tx and ref-lock cleanups skip absent paths and recheck ownership before unlink", async () => {
    // Sub-case A: cleanupAbandonedGitTxLocks skips HEAD.lock that was absent at initial validation
    // even if a concurrent Git writer acquires HEAD.lock during refs/heads dirSync
    {
      const { root, env } = await setupRepo("files");
      const gitDir = await git(root, env, "rev-parse", "--path-format=absolute", "--git-dir");
      const commonDir = await git(root, env, "rev-parse", "--path-format=absolute", "--git-common-dir");
      const dead = spawnSync(process.execPath, ["-e", "process.exit(0)"]);
      const deadPid = dead.pid!;
      expect(deadPid).toBeGreaterThan(0);

      const mainLockPath = join(commonDir, "refs", "heads", "main.lock");
      const headLockPath = join(gitDir, "HEAD.lock");
      writeFileSync(mainLockPath, "abandoned-main-ref-lock\n", "utf8");
      const mainLockStat = lstatSync(mainLockPath);
      const mainLockSha = sha256FileNoFollow(mainLockPath)!;

      writeFileSync(
        join(gitDir, PUBLISH_GIT_TX_LOCKS_FILENAME),
        `${JSON.stringify({
          version: 1,
          pid: deadPid,
          prepared: true,
          locks: [
            {
              target: { kind: "head" },
              dev: 1,
              ino: 1,
              sha256: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
            },
            {
              target: { kind: "branch", branch: "main" },
              dev: mainLockStat.dev,
              ino: mainLockStat.ino,
              sha256: mainLockSha,
            },
          ],
        })}\n`,
        "utf8",
      );

      let injected = false;
      let foreignIno = -1;
      const rb = await recoverPendingPublishAt(root, "rollback", {
        env,
        fsyncDirectory: (dirPath) => {
          if (!injected && dirPath === join(commonDir, "refs", "heads") && !existsSync(mainLockPath)) {
            injected = true;
            writeFileSync(headLockPath, "concurrent-git-head-lock\n", "utf8");
            foreignIno = lstatSync(headLockPath).ino;
          }
          defaultFsyncDirectory(dirPath);
        },
      });

      expect(injected).toBe(true);
      expect(rb).toMatchObject({ ok: true, action: "cleaned_uncommitted" });
      expect(existsSync(mainLockPath)).toBe(false);
      expect(existsSync(join(gitDir, PUBLISH_GIT_TX_LOCKS_FILENAME))).toBe(false);
      expect(existsSync(headLockPath)).toBe(true);
      expect(readFileSync(headLockPath, "utf8")).toBe("concurrent-git-head-lock\n");
      expect(lstatSync(headLockPath).ino).toBe(foreignIno);
    }

    // Sub-case B: cleanupAbandonedRefLocks skips branch-a.lock that was absent at initial validation
    // even if a concurrent writer acquires branch-a.lock during refs/heads dirSync
    {
      const { root, env } = await setupRepo("files");
      const gitDir = await git(root, env, "rev-parse", "--path-format=absolute", "--git-dir");
      const commonDir = await git(root, env, "rev-parse", "--path-format=absolute", "--git-common-dir");
      const branchALockPath = join(commonDir, "refs", "heads", "branch-a.lock");
      const branchBLockPath = join(commonDir, "refs", "heads", "branch-b.lock");
      const nonceB = "b".repeat(64);
      writeFileSync(branchBLockPath, `SHIP_ABANDONED_REF_LOCK_V1:${nonceB}\n`, "utf8");
      const stB = lstatSync(branchBLockPath);

      writeFileSync(
        join(gitDir, PUBLISH_REF_LOCKS_FILENAME),
        `${JSON.stringify({
          version: 1,
          locks: [
            { branch: "branch-a", nonce: "a".repeat(64), dev: 1, ino: 1 },
            { branch: "branch-b", nonce: nonceB, dev: stB.dev, ino: stB.ino },
          ],
        })}\n`,
        "utf8",
      );

      let injected = false;
      let foreignIno = -1;
      const rb = await recoverPendingPublishAt(root, "rollback", {
        env,
        fsyncDirectory: (dirPath) => {
          if (!injected && dirPath === join(commonDir, "refs", "heads") && !existsSync(branchBLockPath)) {
            injected = true;
            writeFileSync(branchALockPath, "concurrent-ref-lock\n", "utf8");
            foreignIno = lstatSync(branchALockPath).ino;
          }
          defaultFsyncDirectory(dirPath);
        },
      });

      expect(injected).toBe(true);
      expect(rb).toMatchObject({ ok: true, action: "cleaned_uncommitted" });
      expect(existsSync(branchBLockPath)).toBe(false);
      expect(existsSync(join(gitDir, PUBLISH_REF_LOCKS_FILENAME))).toBe(false);
      expect(existsSync(branchALockPath)).toBe(true);
      expect(readFileSync(branchALockPath, "utf8")).toBe("concurrent-ref-lock\n");
      expect(lstatSync(branchALockPath).ino).toBe(foreignIno);
    }

    // Sub-case C: lock present at initial validation, swapped right before unlinkSync -> fail closed without unlinking
    {
      const { root, env } = await setupRepo("files");
      const gitDir = await git(root, env, "rev-parse", "--path-format=absolute", "--git-dir");
      const commonDir = await git(root, env, "rev-parse", "--path-format=absolute", "--git-common-dir");
      const mainLockPath = join(commonDir, "refs", "heads", "main.lock");
      const otherLockPath = join(commonDir, "refs", "heads", "other.lock");
      const nonceMain = "c".repeat(64);
      const nonceOther = "d".repeat(64);
      writeFileSync(mainLockPath, `SHIP_ABANDONED_REF_LOCK_V1:${nonceMain}\n`, "utf8");
      writeFileSync(otherLockPath, `SHIP_ABANDONED_REF_LOCK_V1:${nonceOther}\n`, "utf8");
      const stMain = lstatSync(mainLockPath);
      const stOther = lstatSync(otherLockPath);

      writeFileSync(
        join(gitDir, PUBLISH_REF_LOCKS_FILENAME),
        `${JSON.stringify({
          version: 1,
          locks: [
            { branch: "main", nonce: nonceMain, dev: stMain.dev, ino: stMain.ino },
            { branch: "other", nonce: nonceOther, dev: stOther.dev, ino: stOther.ino },
          ],
        })}\n`,
        "utf8",
      );

      let swapped = false;
      let foreignIno = -1;
      const rb = await recoverPendingPublishAt(root, "rollback", {
        env,
        fsyncDirectory: (dirPath) => {
          if (!swapped && dirPath === join(commonDir, "refs", "heads") && !existsSync(otherLockPath)) {
            swapped = true;
            unlinkSync(mainLockPath);
            writeFileSync(mainLockPath, "foreign-swapped-main-lock\n", "utf8");
            foreignIno = lstatSync(mainLockPath).ino;
          }
          defaultFsyncDirectory(dirPath);
        },
      });

      expect(swapped).toBe(true);
      expect(rb).toMatchObject({ ok: false, reason: "lock_failed" });
      expect(existsSync(mainLockPath)).toBe(true);
      expect(readFileSync(mainLockPath, "utf8")).toBe("foreign-swapped-main-lock\n");
      expect(lstatSync(mainLockPath).ino).toBe(foreignIno);
      expect(existsSync(join(gitDir, PUBLISH_REF_LOCKS_FILENAME))).toBe(true);
    }
  }, 25_000);

  it("R5-S3: linked reftable worktree branch tx requires positive ownership of implicit worktree HEAD lock", async () => {
    const { root, env } = await setupRepo("reftable");
    const wtParent = await mkdtemp(join(tmpdir(), "ship-gittx-r5s3-wt-"));
    dirs.push(wtParent);
    const wtDir = join(wtParent, "wt");
    await git(root, env, "worktree", "add", "-b", "wt/base", wtDir);

    await writeFile(join(wtDir, "r5s3.ts"), "export const r5s3 = 1;\n", "utf8");
    const prep = await stageCandidateTree(wtDir, env, ["r5s3.ts"]);
    expect(prep.candidateTreeOid).not.toBeNull();

    const wtLockPath = join(prep.gitDir, "reftable", "tables.list.lock");
    const blocked = await runAtomicLockedPublishTransaction({
      repoDir: wtDir,
      createBranch: false,
      targetBranch: "wt/base",
      expectedCurrentBranch: "wt/base",
      expectedHeadSha: prep.headSha,
      expectedIndexTreeOid: prep.indexTreeOid,
      expectedTreeOid: prep.candidateTreeOid,
      filesToStage: ["r5s3.ts"],
      expectedCommitPaths: ["r5s3.ts"],
      commitMessage: "ship: r5s3 implicit worktree HEAD lock",
      env,
      checkProcessHoldsOpenInode: (_pid, dev, ino) => {
        if (existsSync(wtLockPath)) {
          const st = lstatSync(wtLockPath);
          if (st.dev === dev && st.ino === ino) return null;
        }
        return true;
      },
    });

    expect(blocked).toMatchObject({ ok: false, stage: "finalize" });
    expect(await git(wtDir, env, "rev-parse", "HEAD")).toBe(prep.headSha);
    expect(existsSync(join(prep.gitDir, PUBLISH_GIT_TX_LOCKS_FILENAME))).toBe(false);
    expect(existsSync(wtLockPath)).toBe(false);
    expect(existsSync(join(prep.commonDir, "reftable", "tables.list.lock"))).toBe(false);

    // Subsequent normal publish succeeds cleanly without stranded locks
    const retry = await runAtomicLockedPublishTransaction({
      repoDir: wtDir,
      createBranch: false,
      targetBranch: "wt/base",
      expectedCurrentBranch: "wt/base",
      expectedHeadSha: prep.headSha,
      expectedIndexTreeOid: prep.indexTreeOid,
      expectedTreeOid: prep.candidateTreeOid,
      filesToStage: ["r5s3.ts"],
      expectedCommitPaths: ["r5s3.ts"],
      commitMessage: "ship: r5s3 retry",
      env,
    });
    expect(retry).toMatchObject({ ok: true, decision: "commit" });
  }, 25_000);
});
