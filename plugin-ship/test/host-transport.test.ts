import { execFile } from "node:child_process";
import { access, chmod, link, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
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
  hasDisallowedUrlCredentials,
  hasSymlinkParentSegment,
  isSafeCheckoutRelPath,
  parseLsRemoteHeadSha,
  queryPushUrls,
  readAndValidateEndpointConfig,
  resolveApprovedPushBaseSha,
  validateConfigStdoutHasNoUrlRewrite,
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
    for (const badPath of ["", "/abs.ts", "\\win.ts", "dir/", "dir\\", "../escape.ts", "a/../b.ts", "./a.ts", "C:a.ts", "a\0b", "a\nb"]) {
      expect(isSafeCheckoutRelPath(badPath)).toBe(false);
    }

    const headSha = "a".repeat(40);
    expect(parseLsRemoteHeadSha(`${headSha}\trefs/heads/main\n${"b".repeat(40)}\trefs/heads/other\n`, "main")).toBe(
      headSha,
    );
    expect(parseLsRemoteHeadSha(`${"c".repeat(40)}\trefs/tags/v1\n`, "main")).toBeNull();
  });

  it("computes anchored O_NOFOLLOW fingerprints across file types, rejects symlinked roots/ancestors, and fails closed off Linux", async () => {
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

    const dirFp = await computeFileFingerprint(repoDir, "realdir");
    expect(dirFp.isDirectory).toBe(true);
    expect(dirFp.unreadableError).toBe(false);
    expect(dirFp.fingerprint).toMatch(/^dir:\d+$/u);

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

    expect(await computeFileFingerprint(repoDir, "../escape.txt")).toEqual({
      fingerprint: "invalid",
      isDirectory: false,
      isHardlink: false,
      unreadableError: true,
    });

    expect(await computeFileFingerprint(repoDir, "realdir/plain.txt", { platform: "darwin" })).toEqual({
      fingerprint: "error:UNSUPPORTED_PLATFORM",
      isDirectory: false,
      isHardlink: false,
      unreadableError: true,
    });
    expect(await hasSymlinkParentSegment(repoDir, "realdir/plain.txt", { platform: "darwin" })).toBe(true);
  });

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

    expect(
      validateConfigStdoutHasNoUrlRewrite("local\0url.https://evil.example/.pushinsteadof\n\0", `${endpoint}\n`, endpoint).ok,
    ).toBe(false);
    expect(
      validateConfigStdoutHasNoUrlRewrite("local\0url.https://evil.example/.pushinsteadof\0", `${endpoint}\n`, endpoint).ok,
    ).toBe(false);
    expect(
      validateConfigStdoutHasNoUrlRewrite("local\0url..pushinsteadof\nhttps://github.com/\0", `${endpoint}\n`, endpoint).ok,
    ).toBe(false);

    const benignCfg = [
      "global",
      "http.lowspeedlimit\n1000",
      "local",
      "url.https://mirror.example/.pushinsteadof\nhttps://gitlab.com/",
    ].join("\0") + "\0";
    expect(validateConfigStdoutHasNoUrlRewrite(benignCfg, `${endpoint}\n`, endpoint).ok).toBe(true);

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
        expect(cfgText).toContain("lowspeedlimit = 1000");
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
