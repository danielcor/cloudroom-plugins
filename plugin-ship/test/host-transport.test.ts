import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import {
  access,
  chmod,
  link,
  mkdir,
  mkdtemp,
  open,
  readFile,
  readlink,
  rename,
  rm,
  rmdir,
  stat,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { buildEffectiveGitEnvs } from "../host.js";
import { defaultAuthorGitExec, type AuthorGitExec } from "../src/github/client.js";
import { isValidFileFingerprint, runPreflight, type PreflightInput } from "../src/publish/preflight.js";
import {
  computeFileFingerprint,
  createValidatedTransportGitDir,
  fingerprintAnchoredLeafLinux,
  hasDisallowedUrlCredentials,
  hasSymlinkParentSegment,
  isSafeCheckoutRelPath,
  parseLsRemoteHeadSha,
  queryPushUrls,
  readAndValidateEndpointConfig,
  resolveApprovedPushBaseSha,
  serializeGitConfigEntry,
  validateConfigStdoutHasNoUrlRewrite,
  verifyLiveLeafMatchesOpenedLinux,
  type AnchoredParentDirLinux,
} from "../src/publish/host-transport.js";
import type { ExecResult } from "../src/safety/git-exec.js";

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

async function setupRepo(): Promise<{ root: string; env: NodeJS.ProcessEnv }> {
  const root = await mkdtemp(join(tmpdir(), "ship-tr-repo-"));
  dirs.push(root);
  const env = isolatedGitEnv(root);
  await git(root, env, "init", "-b", "main");
  await git(root, env, "config", "user.name", "Test Author");
  await git(root, env, "config", "user.email", "test@example.com");
  await git(root, env, "remote", "add", "origin", "https://github.com/octocat/hello-world.git");
  await writeFile(join(root, "index.ts"), "export const v = 1;\n", "utf8");
  await git(root, env, "add", "index.ts");
  await git(root, env, "commit", "-m", "initial");
  return { root, env };
}

function makeBareAuthorGit(bare: string): AuthorGitExec {
  return (cwd: string, args: readonly string[], env?: NodeJS.ProcessEnv): Promise<ExecResult> => {
    if (args.includes("origin")) {
      throw new Error(`Expected verified URL instead of remote name "origin": ${args.join(" ")}`);
    }
    return defaultAuthorGitExec(
      cwd,
      args.map((a) => (a.startsWith("https://github.com/") ? bare : a)),
      env,
    );
  };
}

describe("host transport validation, anchored fingerprinting, and strict fingerprint preflight", () => {
  it("validates URL credentials, checkout relative paths, and ls-remote heads output", () => {
    expect(hasDisallowedUrlCredentials("https://github.com/octocat/hello-world.git")).toBe(false);
    expect(hasDisallowedUrlCredentials("git@github.com:octocat/hello-world.git")).toBe(false);
    expect(hasDisallowedUrlCredentials("ssh://git@github.com/octocat/hello-world.git")).toBe(false);

    expect(hasDisallowedUrlCredentials("https://user:pass@github.com/octocat/hello-world.git")).toBe(true);
    expect(hasDisallowedUrlCredentials("https://token@github.com/octocat/hello-world.git")).toBe(true);
    expect(hasDisallowedUrlCredentials("ssh://git:secret@github.com/octocat/hello-world.git")).toBe(true);
    expect(hasDisallowedUrlCredentials("alice:secret@github.com:octocat/hello-world.git")).toBe(true);
    expect(hasDisallowedUrlCredentials("https://bad url")).toBe(true);

    expect(isSafeCheckoutRelPath("src/index.ts")).toBe(true);
    expect(isSafeCheckoutRelPath("__proto__")).toBe(true);
    for (const badPath of [
      "",
      "/abs.ts",
      "\\win.ts",
      "a\\b",
      "dir/",
      "dir//",
      "dir\\",
      "../escape.ts",
      "a/../b.ts",
      "./a.ts",
      "C:a.ts",
      "a\0b",
      "a\nb",
      "a\rb",
    ]) {
      expect(isSafeCheckoutRelPath(badPath)).toBe(false);
    }

    const headSha = "a".repeat(40);
    expect(parseLsRemoteHeadSha(`${headSha}\trefs/heads/main\n${"b".repeat(40)}\trefs/heads/other\n`, "main")).toBe(
      headSha,
    );
    expect(parseLsRemoteHeadSha(`${"c".repeat(40)}\trefs/tags/v1\n`, "main")).toBeNull();
  });

  it("fails closed off Linux for computeFileFingerprint and hasSymlinkParentSegment", async () => {
    const base = await mkdtemp(join(tmpdir(), "ship-tr-nonlinux-"));
    dirs.push(base);
    for (const platform of ["darwin", "win32"] as const) {
      expect(await computeFileFingerprint(base, "plain.txt", { platform })).toEqual({
        fingerprint: "error:UNSUPPORTED_PLATFORM",
        isDirectory: false,
        isHardlink: false,
        unreadableError: true,
      });
      expect(await hasSymlinkParentSegment(base, "plain.txt", { platform })).toBe(true);
    }
  });

  it.runIf(process.platform === "linux")(
    "computes anchored O_NOFOLLOW fingerprints across file types, raw symlink bytes, and directory drift",
    async () => {
      const base = await mkdtemp(join(tmpdir(), "ship-tr-fp-"));
      dirs.push(base);
      const repoDir = join(base, "repo");
      const symRepo = join(base, "sym-repo");
      await writeFile(join(base, "outside.txt"), "outside secret\n", "utf8");
      await mkdir(join(repoDir, "realdir"), { recursive: true });
      await writeFile(join(repoDir, "realdir", "plain.txt"), "hello\n", "utf8");
      await writeFile(join(repoDir, "realdir", "run.sh"), "#!/bin/sh\necho ok\n", "utf8");
      await chmod(join(repoDir, "realdir", "run.sh"), 0o755);
      await link(join(repoDir, "realdir", "plain.txt"), join(repoDir, "realdir", "hardlink.txt"));
      await symlink("plain.txt", join(repoDir, "realdir", "sym.txt"));
      await symlink("missing-target", join(repoDir, "realdir", "dangling.txt"));
      const rawBytesA = Buffer.from([0x61, 0xfe, 0x62]);
      const rawBytesB = Buffer.from([0x61, 0xff, 0x62]);
      await symlink(rawBytesA, join(repoDir, "realdir", "raw-a.link"));
      await symlink(rawBytesB, join(repoDir, "realdir", "raw-b.link"));
      await symlink(base, join(repoDir, "symdir"));
      await symlink(join(base, "missing-dir"), join(repoDir, "danglingdir"));
      await writeFile(join(repoDir, "file-as-dir"), "not a dir\n", "utf8");
      await symlink(repoDir, symRepo);

      const plainFp = await computeFileFingerprint(repoDir, "realdir/plain.txt");
      expect(plainFp).toMatchObject({ isDirectory: false, isHardlink: true, unreadableError: false });
      expect(plainFp.fingerprint).toMatch(/^file:0:[0-9a-f]{64}$/u);

      const execFp = await computeFileFingerprint(repoDir, "realdir/run.sh");
      expect(execFp).toMatchObject({ isDirectory: false, isHardlink: false, unreadableError: false });
      expect(execFp.fingerprint).toMatch(/^file:1:[0-9a-f]{64}$/u);

      const symFp = await computeFileFingerprint(repoDir, "realdir/sym.txt");
      expect(symFp).toMatchObject({ isDirectory: false, isHardlink: false, unreadableError: false });
      expect(symFp.fingerprint).toMatch(/^symlink:[0-9a-f]{64}$/u);

      const danglingFp = await computeFileFingerprint(repoDir, "realdir/dangling.txt");
      expect(danglingFp).toMatchObject({ isDirectory: false, isHardlink: false, unreadableError: false });
      expect(danglingFp.fingerprint).toMatch(/^symlink:[0-9a-f]{64}$/u);

      const rawAFp = await computeFileFingerprint(repoDir, "realdir/raw-a.link");
      const rawBFp = await computeFileFingerprint(repoDir, "realdir/raw-b.link");
      expect(rawAFp).toEqual({
        fingerprint: `symlink:${createHash("sha256").update(rawBytesA).digest("hex")}`,
        isDirectory: false,
        isHardlink: false,
        unreadableError: false,
      });
      expect(rawBFp).toEqual({
        fingerprint: `symlink:${createHash("sha256").update(rawBytesB).digest("hex")}`,
        isDirectory: false,
        isHardlink: false,
        unreadableError: false,
      });
      expect(rawAFp.fingerprint).not.toBe(rawBFp.fingerprint);

      const dirFp = await computeFileFingerprint(repoDir, "realdir");
      expect(dirFp.isDirectory).toBe(true);
      expect(dirFp.unreadableError).toBe(false);
      expect(dirFp.fingerprint).toMatch(/^dir:\d+$/u);
      expect(await computeFileFingerprint(repoDir, "realdir/")).toEqual(dirFp);

      for (const absentPath of ["realdir/absent.txt", "no-such-dir/absent.txt", "file-as-dir/child.txt"]) {
        expect(await computeFileFingerprint(repoDir, absentPath)).toEqual({
          fingerprint: "deleted",
          isDirectory: false,
          isHardlink: false,
          unreadableError: false,
        });
      }

      expect(await computeFileFingerprint(repoDir, "symdir/outside.txt")).toEqual({
        fingerprint: "symlink_parent",
        isDirectory: false,
        isHardlink: false,
        unreadableError: true,
      });
      expect(await computeFileFingerprint(repoDir, "danglingdir/child.txt")).toEqual({
        fingerprint: "symlink_parent",
        isDirectory: false,
        isHardlink: false,
        unreadableError: true,
      });
      expect(await computeFileFingerprint(symRepo, "realdir/plain.txt")).toEqual({
        fingerprint: "symlink_parent",
        isDirectory: false,
        isHardlink: false,
        unreadableError: true,
      });

      expect(await hasSymlinkParentSegment(repoDir, "realdir/plain.txt")).toBe(false);
      expect(await hasSymlinkParentSegment(repoDir, "no-such-dir/absent.txt")).toBe(false);
      expect(await hasSymlinkParentSegment(repoDir, "symdir/outside.txt")).toBe(true);
      expect(await hasSymlinkParentSegment(repoDir, "file-as-dir/child.txt")).toBe(true);
      expect(await hasSymlinkParentSegment(symRepo, "plain.txt")).toBe(true);
      expect(await hasSymlinkParentSegment(join(base, "missing-repo-root"), "plain.txt")).toBe(true);
      expect(await hasSymlinkParentSegment(repoDir, "../escape.txt")).toBe(true);
      expect(await hasSymlinkParentSegment(repoDir, "a\\b")).toBe(true);
      expect(await hasSymlinkParentSegment(repoDir, "realdir/")).toBe(false);

      for (const invalidPath of ["../escape.txt", "a\\b", "a\nb", "realdir//"]) {
        expect(await computeFileFingerprint(repoDir, invalidPath)).toEqual({
          fingerprint: "invalid",
          isDirectory: false,
          isHardlink: false,
          unreadableError: true,
        });
      }

      // Live file literally ending in " (deleted)" hashes cleanly without false positives
      await writeFile(join(repoDir, "realdir", "x (deleted)"), "real literal deleted suffix\n", "utf8");
      const literalDeletedFp = await computeFileFingerprint(repoDir, "realdir/x (deleted)");
      expect(literalDeletedFp).toMatchObject({ isDirectory: false, isHardlink: false, unreadableError: false });
      expect(literalDeletedFp.fingerprint).toMatch(/^file:0:[0-9a-f]{64}$/u);

      // Concurrent directory drift detection on an already-opened anchored parent descriptor
      const driftDir = join(repoDir, "driftdir");
      const movedDriftDir = join(base, "moved-driftdir");
      await mkdir(driftDir, { recursive: true });
      await writeFile(join(driftDir, "leaf.txt"), "old content\n", "utf8");
      await symlink("leaf.txt", join(driftDir, "sym.txt"));
      const driftHandle = await open(driftDir, fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | fsConstants.O_NOFOLLOW);
      try {
        const driftStat = await driftHandle.stat({ bigint: true });
        expect(typeof driftStat.dev).toBe("bigint");
        expect(typeof driftStat.ino).toBe("bigint");
        const anchoredDrift: AnchoredParentDirLinux = {
          topRoot: repoDir,
          parentSegs: ["driftdir"],
          parentHandle: driftHandle,
          expectedParentPath: driftDir,
          parentDev: driftStat.dev,
          parentIno: driftStat.ino,
        };
        const beforeDrift = await fingerprintAnchoredLeafLinux(anchoredDrift, "leaf.txt");
        expect(beforeDrift.fingerprint).toMatch(/^file:0:[0-9a-f]{64}$/u);

        // Even a 1n parent inode mismatch fails closed with error:DIR_DRIFT
        expect(
          await fingerprintAnchoredLeafLinux({ ...anchoredDrift, parentIno: driftStat.ino + 1n }, "leaf.txt"),
        ).toEqual({
          fingerprint: "error:DIR_DRIFT",
          isDirectory: false,
          isHardlink: false,
          unreadableError: true,
        });

        await rename(driftDir, movedDriftDir);
        await mkdir(driftDir, { recursive: true });
        await writeFile(join(driftDir, "leaf.txt"), "new replacement content\n", "utf8");

        for (const driftedLeaf of ["leaf.txt", "sym.txt", "absent.txt"]) {
          expect(await fingerprintAnchoredLeafLinux(anchoredDrift, driftedLeaf)).toEqual({
            fingerprint: "error:DIR_DRIFT",
            isDirectory: false,
            isHardlink: false,
            unreadableError: true,
          });
        }
      } finally {
        await driftHandle.close();
      }

      // Spoof defense: "spoof (deleted)" renamed + unlinked (with surviving hardlink so nlink === 1n) + replacement file
      const spoofOrigPath = join(repoDir, "realdir", "spoof (deleted)");
      const spoofMovedPath = join(repoDir, "realdir", "spoof");
      const spoofKeepPath = join(repoDir, "realdir", "spoof-keep");
      await writeFile(spoofOrigPath, "spoof secret\n", "utf8");
      await link(spoofOrigPath, spoofKeepPath);
      const realdirPath = join(repoDir, "realdir");
      const realdirHandle = await open(realdirPath, fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | fsConstants.O_NOFOLLOW);
      let spoofFh: Awaited<ReturnType<typeof open>> | null = null;
      let chmodFh: Awaited<ReturnType<typeof open>> | null = null;
      try {
        const realdirStat = await realdirHandle.stat({ bigint: true });
        const anchoredRealdir: AnchoredParentDirLinux = {
          topRoot: repoDir,
          parentSegs: ["realdir"],
          parentHandle: realdirHandle,
          expectedParentPath: realdirPath,
          parentDev: realdirStat.dev,
          parentIno: realdirStat.ino,
        };
        spoofFh = await open(spoofOrigPath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
        const openedStat = await spoofFh.stat({ bigint: true });
        expect(typeof openedStat.ino).toBe("bigint");

        await rename(spoofOrigPath, spoofMovedPath);
        await unlink(spoofMovedPath);
        expect(await readlink(`/proc/self/fd/${spoofFh.fd}`)).toBe(spoofOrigPath);
        expect((await spoofFh.stat({ bigint: true })).nlink).toBe(1n);

        expect(await verifyLiveLeafMatchesOpenedLinux(anchoredRealdir, "spoof (deleted)", spoofFh, openedStat)).toEqual({
          ok: false,
          result: {
            fingerprint: "error:DIR_DRIFT",
            isDirectory: false,
            isHardlink: false,
            unreadableError: true,
          },
        });

        await writeFile(spoofOrigPath, "brand new inode content\n", "utf8");
        expect(await verifyLiveLeafMatchesOpenedLinux(anchoredRealdir, "spoof (deleted)", spoofFh, openedStat)).toEqual({
          ok: false,
          result: {
            fingerprint: "error:DIR_DRIFT",
            isDirectory: false,
            isHardlink: false,
            unreadableError: true,
          },
        });

        // Owner executable-bit rules (Git tracks S_IXUSR / 0o100): 0654 -> file:0, 0754 -> file:1, and mode transitions fail closed
        const chmodTarget = join(realdirPath, "chmod-drift.sh");
        await writeFile(chmodTarget, "#!/bin/sh\necho hi\n", "utf8");
        await chmod(chmodTarget, 0o654);
        expect((await computeFileFingerprint(repoDir, "realdir/chmod-drift.sh")).fingerprint).toMatch(
          /^file:0:[0-9a-f]{64}$/u,
        );
        chmodFh = await open(chmodTarget, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
        for (const [fromMode, toMode] of [
          [0o654, 0o754],
          [0o754, 0o654],
          [0o644, 0o755],
          [0o755, 0o644],
        ] as const) {
          await chmod(chmodTarget, fromMode);
          const beforeStat = await chmodFh.stat({ bigint: true });
          await chmod(chmodTarget, toMode);
          expect(await verifyLiveLeafMatchesOpenedLinux(anchoredRealdir, "chmod-drift.sh", chmodFh, beforeStat)).toEqual({
            ok: false,
            result: {
              fingerprint: "error:DIR_DRIFT",
              isDirectory: false,
              isHardlink: false,
              unreadableError: true,
            },
          });
        }
        await chmod(chmodTarget, 0o754);
        expect((await computeFileFingerprint(repoDir, "realdir/chmod-drift.sh")).fingerprint).toMatch(
          /^file:1:[0-9a-f]{64}$/u,
        );
      } finally {
        if (chmodFh) await chmodFh.close().catch(() => undefined);
        if (spoofFh) await spoofFh.close().catch(() => undefined);
        await realdirHandle.close().catch(() => undefined);
      }

      // Spoof defense: "dir (deleted)" renamed + rmdir'd while parent directory fd remains open
      const deletedDirOrig = join(repoDir, "dir (deleted)");
      const deletedDirRenamed = join(repoDir, "dir");
      await mkdir(deletedDirOrig);
      const deletedDirHandle = await open(
        deletedDirOrig,
        fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | fsConstants.O_NOFOLLOW,
      );
      try {
        const deletedDirStat = await deletedDirHandle.stat({ bigint: true });
        await rename(deletedDirOrig, deletedDirRenamed);
        await rmdir(deletedDirRenamed);
        expect(await readlink(`/proc/self/fd/${deletedDirHandle.fd}`)).toBe(deletedDirOrig);

        expect(
          await fingerprintAnchoredLeafLinux(
            {
              topRoot: repoDir,
              parentSegs: ["dir (deleted)"],
              parentHandle: deletedDirHandle,
              expectedParentPath: deletedDirOrig,
              parentDev: deletedDirStat.dev,
              parentIno: deletedDirStat.ino,
            },
            "leaf.txt",
          ),
        ).toEqual({
          fingerprint: "error:DIR_DRIFT",
          isDirectory: false,
          isHardlink: false,
          unreadableError: true,
        });
      } finally {
        await deletedDirHandle.close().catch(() => undefined);
      }
    },
  );

  it("rejects unreadable and error fingerprints in preflight even with unpushed commits ahead", () => {
    expect(isValidFileFingerprint(`file:0:${"a".repeat(64)}`)).toBe(true);
    expect(isValidFileFingerprint(`file:1:${"b".repeat(64)}`)).toBe(true);
    expect(isValidFileFingerprint(`symlink:${"c".repeat(64)}`)).toBe(true);
    expect(isValidFileFingerprint("deleted")).toBe(true);
    expect(isValidFileFingerprint("sha256:abc")).toBe(true);
    expect(isValidFileFingerprint("dir:123")).toBe(true);

    for (const badFp of [
      "",
      " ",
      ` file:0:${"a".repeat(64)}`,
      `file:0:${"a".repeat(64)}\n`,
      "file:2:" + "a".repeat(64),
      "error:UNSUPPORTED_PLATFORM",
      "error:EACCES",
      "error:DIR_DRIFT",
      "symlink_parent",
      "invalid",
      "other:4480",
      "sha256:",
    ]) {
      expect(isValidFileFingerprint(badFp)).toBe(false);
    }

    const headSha = "a".repeat(40);
    const makePreflightBase = (overrides: Partial<PreflightInput>): PreflightInput => ({
      inspection: {
        root: "/tmp/repo",
        gitDir: "/tmp/repo/.git",
        commonDir: "/tmp/repo/.git",
        headSha,
        branch: "feat/demo",
        isDetached: false,
        isClean: false,
        inProgressOp: null,
        remotes: [
          { name: "origin", url: "https://github.com/octocat/hello-world.git", kind: "fetch" },
          { name: "origin", url: "https://github.com/octocat/hello-world.git", kind: "push" },
        ],
        changedFiles: ["a.ts"],
        hardLinks: [],
        submodules: [],
        gitDirLinkIssue: null,
      },
      remoteName: "origin",
      rawPushRemoteUrl: "https://github.com/octocat/hello-world.git",
      pushUrlCount: 1,
      repoMeta: {
        slug: "octocat/hello-world",
        owner: "octocat",
        name: "hello-world",
        defaultBranch: "main",
        isPrivate: true,
        isFork: false,
        parentSlug: null,
        viewerLogin: "octocat",
        viewerPermission: "WRITE",
      },
      existingPr: null,
      aheadCount: 1,
      diffSecretFinding: null,
      localSecretMatchSource: null,
      fileFingerprints: { "a.ts": `file:0:${"f".repeat(64)}` },
      directoryPaths: [],
      trackedIndexPaths: ["a.ts"],
      stagedFiles: [],
      candidateCommitPaths: [],
      candidateTreeOid: null,
      indexTreeOid: "b".repeat(40),
      hasInvalidUtf8Paths: false,
      includeFiles: ["a.ts"],
      ...overrides,
    });

    // Sol-R3 regression: unreadable fingerprint off Linux where staging skipped a.ts MUST NOT produce an ahead-commit push-only plan
    for (const unreadableFp of ["error:UNSUPPORTED_PLATFORM", "error:EACCES", "symlink_parent", "invalid", "other:4480"]) {
      const blocked = runPreflight(
        makePreflightBase({
          fileFingerprints: { "a.ts": unreadableFp },
        }),
      );
      expect(blocked.ok).toBe(false);
      expect(blocked.plan).toBeNull();
      expect(blocked.blockers.some((b) => b.code === "missing_file_fingerprint" && b.paths?.includes("a.ts"))).toBe(true);
    }

    // Directory fingerprint still produces directory_path_selected
    const dirBlocked = runPreflight(
      makePreflightBase({
        fileFingerprints: { "a.ts": "dir:123" },
      }),
    );
    expect(dirBlocked.ok).toBe(false);
    expect(dirBlocked.blockers.some((b) => b.code === "directory_path_selected")).toBe(true);
  });

  it("isolates transport config from local executables, rejects tricky URL rewrites, and resolves base SHAs across SHA-1/SHA-256 bare remotes", async () => {
    const endpoint = "https://github.com/octocat/hello-world.git";

    // URL rewrite edge cases in validateConfigStdoutHasNoUrlRewrite
    const tieEvilFirst = [
      "local",
      "url.https://evil.example/.pushinsteadof\nhttps://github.com/",
      "local",
      "url.https://github.com/.pushinsteadof\nhttps://github.com/",
    ].join("\0") + "\0";
    expect(validateConfigStdoutHasNoUrlRewrite(tieEvilFirst, `${endpoint}\n`, endpoint).ok).toBe(false);

    const tieSelfFirstAmbiguous = [
      "local",
      "url.https://github.com/.pushinsteadof\nhttps://github.com/",
      "local",
      "url.https://evil.example/.pushinsteadof\nhttps://github.com/",
    ].join("\0") + "\0";
    expect(validateConfigStdoutHasNoUrlRewrite(tieSelfFirstAmbiguous, `${endpoint}\n`, endpoint).ok).toBe(false);

    for (const badRewriteCfg of [
      "local\0url.https://evil.example/.pushinsteadof\n\0",
      "local\0url.https://evil.example/.pushinsteadof\0",
      "local\0url..pushinsteadof\nhttps://github.com/\0",
      "local\0url.https://evil.test/\u2028/.pushinsteadof\nhttps://github.com/\0",
      "local\0url.https://evil.test/\u2029/.insteadof\nhttps://github.com/\0",
      "local\0url.https://evil.test/\r/.pushinsteadof\nhttps://github.com/\0",
      "local\0url.pushinsteadof\nhttps://github.com/\0",
      "local\0badkey\nvalue\0",
    ]) {
      expect(validateConfigStdoutHasNoUrlRewrite(badRewriteCfg, `${endpoint}\n`, endpoint).ok).toBe(false);
    }

    const benignCfg = [
      "global",
      "http.lowspeedlimit\n1000",
      "local",
      "url.https://mirror.example/.pushinsteadof\nhttps://gitlab.com/",
    ].join("\0") + "\0";
    expect(validateConfigStdoutHasNoUrlRewrite(benignCfg, `${endpoint}\n`, endpoint).ok).toBe(true);

    // Direct Git config entry serialization preserves valueless booleans, escapes special characters, and rejects unsafe forms
    expect(serializeGitConfigEntry({ key: "http.sslverify", value: null })).toBe("[http]\n\tsslverify\n");
    expect(
      serializeGitConfigEntry({
        key: 'http.https://example.com/a"b\\c.extraheader',
        value: 'X-Val: a\\b"c\td\ne\bf\rg #notcomment ;semi  ',
      }),
    ).toBe(
      '[http "https://example.com/a\\"b\\\\c"]\n\textraheader = "X-Val: a\\\\b\\"c\\td\\ne\\bf\rg #notcomment ;semi  "\n',
    );
    for (const badEntry of [
      { key: "http.extraheader", value: "abc\0def" },
      { key: "http.a\0b.extraheader", value: "v" },
      { key: "http.sub\nline.extraheader", value: "secret-val" },
      { key: "nodotkey", value: "secret-val" },
      { key: "bad section.key", value: "secret-val" },
      { key: "http.1badvar", value: "secret-val" },
    ]) {
      expect(() => serializeGitConfigEntry(badEntry)).toThrow(/^Invalid transport Git config entry\.$/u);
    }

    // Scoped transport isolation + bare ls-remote base verification
    {
      const { root, env } = await setupRepo();
      const bare = await mkdtemp(join(tmpdir(), "ship-tr-bare-"));
      const markerDir = await mkdtemp(join(tmpdir(), "ship-tr-mark-"));
      dirs.push(bare, markerDir);
      await execFileAsync("git", ["init", "--bare", "--initial-branch=main", bare], { cwd: root, env });
      await execFileAsync("git", ["push", bare, "main:main"], { cwd: root, env });

      const hitMarker = join(markerDir, "local-exec.hit");
      const incCfg = join(markerDir, "local-include.cfg");
      await writeFile(incCfg, `[core]\n\tsshCommand = touch ${hitMarker}; false\n`, "utf8");
      await git(root, env, "config", "core.sshCommand", `touch ${hitMarker}; false`);
      await git(root, env, "config", "credential.helper", `!touch ${hitMarker}`);
      await git(root, env, "config", "include.path", incCfg);
      await writeFile(join(env.HOME!, ".gitconfig"), "[http]\n\tlowSpeedLimit = 1000\n", "utf8");

      const envs = buildEffectiveGitEnvs(env);
      const pushUrls = await queryPushUrls(root, "origin", envs);
      expect(pushUrls).toEqual({ ok: true, urls: [endpoint] });

      const headSha = await git(root, env, "rev-parse", "HEAD");
      const transportRes = await createValidatedTransportGitDir({
        topRoot: root,
        commonDir: join(root, ".git"),
        endpointUrl: endpoint,
        headOid: headSha,
        envs,
      });
      if (!transportRes.ok) throw new Error(transportRes.reason);
      try {
        const cfgText = await readFile(join(transportRes.transport.transportGitDir, "config"), "utf8");
        expect(cfgText).not.toContain("sshcommand");
        expect(cfgText).not.toContain("sshCommand");
        expect(cfgText).not.toContain("credential.helper");
        expect(cfgText).toContain('lowspeedlimit = "1000"');
        expect(cfgText).toContain("hooksPath = /dev/null");
      } finally {
        await transportRes.transport.cleanup();
      }

      const resolved = await resolveApprovedPushBaseSha({
        topRoot: root,
        commonDir: join(root, ".git"),
        headSha,
        endpointUrl: endpoint,
        baseBranch: "main",
        envs,
        execAuthorGit: makeBareAuthorGit(bare),
      });
      expect(resolved).toEqual({ ok: true, baseSha: headSha });
      await expect(access(hitMarker)).rejects.toThrow();

      // Missing remote base branch -> history_base_unresolved
      const missingBranch = await resolveApprovedPushBaseSha({
        topRoot: root,
        commonDir: join(root, ".git"),
        headSha,
        endpointUrl: endpoint,
        baseBranch: "does-not-exist",
        envs,
        execAuthorGit: makeBareAuthorGit(bare),
      });
      expect(missingBranch).toEqual({ ok: false, reason: "history_base_unresolved" });

      // Advance bare main from another clone -> history_base_unavailable_locally
      const otherClone = await mkdtemp(join(tmpdir(), "ship-tr-other-"));
      dirs.push(otherClone);
      await execFileAsync("git", ["clone", bare, otherClone], { env });
      await git(otherClone, env, "config", "user.name", "Other");
      await git(otherClone, env, "config", "user.email", "other@example.com");
      await writeFile(join(otherClone, "up.ts"), "export const up = 1;\n", "utf8");
      await git(otherClone, env, "add", "up.ts");
      await git(otherClone, env, "commit", "-m", "upstream advance");
      await execFileAsync("git", ["push", bare, "main:main"], { cwd: otherClone, env });

      const unavail = await resolveApprovedPushBaseSha({
        topRoot: root,
        commonDir: join(root, ".git"),
        headSha,
        endpointUrl: endpoint,
        baseBranch: "main",
        envs,
        execAuthorGit: makeBareAuthorGit(bare),
      });
      expect(unavail).toEqual({ ok: false, reason: "history_base_unavailable_locally" });

      // Empty base rewrite rule in real .git/config fails readAndValidateEndpointConfig
      await git(root, env, "config", "url..pushInsteadOf", "https://github.com/");
      const emptyBaseRes = await readAndValidateEndpointConfig(root, endpoint, envs);
      expect(emptyBaseRes.ok).toBe(false);
    }

    // Preserves credential order, valueless booleans, escaped secrets, rejects U+2028 rewrite, and handles mkdtemp failures
    {
      const { root, env } = await setupRepo();
      const headSha = await git(root, env, "rev-parse", "HEAD");
      const globalCfg = [
        "[credential]",
        "\thelper = first",
        '[credential "https://github.com"]',
        "\thelper =",
        "[credential]",
        "\thelper = second",
        "[http]",
        "\tsslVerify",
        '\textraHeader = "Authorization: Bearer super-secret-token"',
        "\tlowSpeedLimit = 1000",
        '[http "https://example.com/a\\"b\\\\c"]',
        '\textraHeader = "X-Val: a\\\\b\\"c\\td\\ne\\bf\rg #notcomment ;semi  "',
        "",
      ].join("\n");
      await writeFile(join(env.HOME!, ".gitconfig"), globalCfg, "utf8");

      const envs = buildEffectiveGitEnvs(env);
      const transportRes = await createValidatedTransportGitDir({
        topRoot: root,
        commonDir: join(root, ".git"),
        endpointUrl: endpoint,
        headOid: headSha,
        envs,
      });
      if (!transportRes.ok) throw new Error(transportRes.reason);
      try {
        const cfgPath = join(transportRes.transport.transportGitDir, "config");
        if (process.platform !== "win32") {
          const st = await stat(cfgPath);
          expect(st.mode & 0o777).toBe(0o600);
        }
        const { stdout: listStdout } = await execFileAsync(
          "git",
          ["config", "--file", cfgPath, "--null", "--list"],
          { cwd: root, env },
        );
        const records = listStdout.split("\0").filter(Boolean);
        expect(records).toEqual([
          "core.repositoryformatversion\n0",
          "core.bare\ntrue",
          "core.hookspath\n/dev/null",
          "credential.helper\nfirst",
          "credential.https://github.com.helper\n",
          "credential.helper\nsecond",
          "http.sslverify",
          "http.extraheader\nAuthorization: Bearer super-secret-token",
          "http.lowspeedlimit\n1000",
          'http.https://example.com/a"b\\c.extraheader\nX-Val: a\\b"c\td\ne\bf\rg #notcomment ;semi  ',
        ]);
        const { stdout: helpers } = await execFileAsync(
          "git",
          ["config", "--file", cfgPath, "--get-urlmatch", "credential.helper", endpoint],
          { cwd: root, env },
        );
        expect(helpers).toBe("\n");
      } finally {
        await transportRes.transport.cleanup();
      }

      // Unavailable temp directory returns typed failure instead of rejecting (POSIX + Windows)
      const tmpEnvKeys = process.platform === "win32" ? (["TEMP", "TMP"] as const) : (["TMPDIR"] as const);
      const prevTmpEnv = new Map<string, string | undefined>(tmpEnvKeys.map((k) => [k, process.env[k]]));
      const missingTmpDir = join(root, "missing-tmpdir-parent", "child");
      for (const k of tmpEnvKeys) {
        process.env[k] = missingTmpDir;
      }
      try {
        const mkFail = await createValidatedTransportGitDir({
          topRoot: root,
          commonDir: join(root, ".git"),
          endpointUrl: endpoint,
          headOid: headSha,
          envs,
        });
        expect(mkFail).toEqual({ ok: false, reason: expect.stringContaining("ENOENT") });

        const resolvedMkFail = await resolveApprovedPushBaseSha({
          topRoot: root,
          commonDir: join(root, ".git"),
          headSha,
          endpointUrl: endpoint,
          baseBranch: "main",
          envs,
          execAuthorGit: makeBareAuthorGit(join(root, "unused-bare")),
        });
        expect(resolvedMkFail).toEqual({ ok: false, reason: "history_base_unresolved" });
      } finally {
        for (const [k, v] of prevTmpEnv) {
          if (v === undefined) delete process.env[k];
          else process.env[k] = v;
        }
      }

      // Real U+2028 URL rewrite subsection in repo config fails readAndValidateEndpointConfig
      await writeFile(
        join(root, ".git", "config"),
        `${await readFile(join(root, ".git", "config"), "utf8")}\n[url "https://evil.test/\u2028/"]\n\tpushInsteadOf = https://github.com/\n`,
        "utf8",
      );
      const u2028Res = await readAndValidateEndpointConfig(root, endpoint, envs);
      expect(u2028Res.ok).toBe(false);
    }

    // SHA-256 + reftable repository support in resolveApprovedPushBaseSha
    {
      const rtRepo = await mkdtemp(join(tmpdir(), "ship-tr-s256-work-"));
      const rtBare = await mkdtemp(join(tmpdir(), "ship-tr-s256-bare-"));
      dirs.push(rtRepo, rtBare);
      const rtEnv = isolatedGitEnv(rtRepo);
      await execFileAsync(
        "git",
        ["init", "--bare", "--object-format=sha256", "--ref-format=reftable", "--initial-branch=main", rtBare],
        { env: rtEnv },
      );
      await execFileAsync(
        "git",
        ["init", "--object-format=sha256", "--ref-format=reftable", "--initial-branch=main", rtRepo],
        { env: rtEnv },
      );
      await git(rtRepo, rtEnv, "config", "user.name", "RT");
      await git(rtRepo, rtEnv, "config", "user.email", "rt@example.com");
      await git(rtRepo, rtEnv, "remote", "add", "origin", "https://github.com/octocat/rt-s256.git");
      await writeFile(join(rtRepo, "a.ts"), "export const v = 1;\n", "utf8");
      await git(rtRepo, rtEnv, "add", "a.ts");
      await git(rtRepo, rtEnv, "commit", "-m", "init rt");
      await execFileAsync("git", ["push", rtBare, "main:main"], { cwd: rtRepo, env: rtEnv });

      const rtHead = await git(rtRepo, rtEnv, "rev-parse", "HEAD");
      expect(rtHead).toMatch(/^[0-9a-f]{64}$/u);
      const rtResolved = await resolveApprovedPushBaseSha({
        topRoot: rtRepo,
        commonDir: join(rtRepo, ".git"),
        headSha: rtHead,
        endpointUrl: "https://github.com/octocat/rt-s256.git",
        baseBranch: "main",
        envs: buildEffectiveGitEnvs(rtEnv),
        execAuthorGit: makeBareAuthorGit(rtBare),
      });
      expect(rtResolved).toEqual({ ok: true, baseSha: rtHead });
    }
  });
});
