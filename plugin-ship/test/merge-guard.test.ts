import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir, userInfo } from "node:os";
import { dirname, join, relative } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { defaultGitExec, type GitExec } from "../src/safety/git-exec.js";
import { checkGitDirPlain, checkMergeSafe, parseRawDiffTreeZ } from "../src/safety/merge-guard.js";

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

function makeIsolatedGitExec(env: NodeJS.ProcessEnv): GitExec {
  return (cwd, args, opts) => defaultGitExec(cwd, args, { ...opts, env: { ...env, ...opts?.env } });
}

async function initRepo(): Promise<{ root: string; env: NodeJS.ProcessEnv; execGit: GitExec }> {
  const root = await mkdtemp(join(tmpdir(), "ship-mg-"));
  dirs.push(root);
  const env = isolatedGitEnv(root);
  await git(root, env, "init", "-b", "main");
  await git(root, env, "config", "user.name", "Test Author");
  await git(root, env, "config", "user.email", "test@example.com");
  await commitFile(root, env, "src/index.ts", "export const x = 1;\n", "init");
  return { root, env, execGit: makeIsolatedGitExec(env) };
}

async function commitFile(
  root: string,
  env: NodeJS.ProcessEnv,
  relPath: string,
  content: string,
  msg: string,
): Promise<string> {
  const abs = join(root, relPath);
  await mkdir(dirname(abs), { recursive: true });
  await writeFile(abs, content, "utf8");
  await git(root, env, "add", relPath);
  await git(root, env, "commit", "-m", msg);
  return git(root, env, "rev-parse", "HEAD");
}

async function listLooseObjects(gitObjectsDir: string): Promise<string[]> {
  const entries = await readdir(gitObjectsDir, { withFileTypes: true });
  const files: string[] = [];
  for (const e of entries) {
    if (!e.isDirectory() || !/^[0-9a-f]{2}$/u.test(e.name)) continue;
    const sub = await readdir(join(gitObjectsDir, e.name));
    for (const s of sub) files.push(`${e.name}/${s}`);
  }
  return files.sort();
}

describe("parseRawDiffTreeZ and checkMergeSafe", () => {
  it("parses raw NUL-delimited diff-tree output", () => {
    const raw =
      ":100644 100644 aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb M\0src/a.ts\0" +
      ":000000 120000 0000000000000000000000000000000000000000 cccccccccccccccccccccccccccccccccccccccc A\0link\0";
    expect(parseRawDiffTreeZ(raw)).toEqual([
      { oldMode: "100644", newMode: "100644", path: "src/a.ts" },
      { oldMode: "000000", newMode: "120000", path: "link" },
    ]);
  });

  it("allows clean base merge on normal files without mutating .git/objects and reports alreadyMerged", async () => {
    const { root, env, execGit } = await initRepo();
    await git(root, env, "checkout", "-b", "feat/work");
    await commitFile(root, env, "feat.ts", "export const y = 2;\n", "feature commit");

    await git(root, env, "checkout", "main");
    const baseTip = await commitFile(root, env, "other.ts", "export const z = 3;\n", "base advance");
    await git(root, env, "checkout", "feat/work");

    const objsBefore = await listLooseObjects(join(root, ".git", "objects"));
    const res = await checkMergeSafe(root, "main", { mode: "base", expectedTipSha: baseTip, env });
    expect(res).toMatchObject({
      safe: true,
      alreadyMerged: false,
      blockedPaths: [],
      noticePaths: [],
    });
    expect(res.touchedPaths).toContain("other.ts");
    const objsAfter = await listLooseObjects(join(root, ".git", "objects"));
    expect(objsAfter).toEqual(objsBefore);

    const anc = await checkMergeSafe(root, "feat/work", { mode: "base", execGit, env });
    expect(anc).toMatchObject({ safe: true, alreadyMerged: true });
  });

  it("refuses merges touching .claude/settings.json, .mcp.json, or ship skills", async () => {
    const { root, env, execGit } = await initRepo();
    await git(root, env, "checkout", "-b", "feat/work");
    await commitFile(root, env, "feat.ts", "export const y = 2;\n", "feature commit");

    await git(root, env, "checkout", "main");
    await commitFile(root, env, ".claude/settings.json", '{"hooks":{}}\n', "add claude settings");
    await commitFile(root, env, ".mcp.json", '{"mcpServers":{}}\n', "add mcp");
    const baseTip = await commitFile(root, env, ".claude/skills/ship-approvals/SKILL.md", "hi\n", "add skill");
    await git(root, env, "checkout", "feat/work");

    const res = await checkMergeSafe(root, "main", { mode: "base", expectedTipSha: baseTip, execGit, env });
    expect(res.safe).toBe(false);
    expect(res.blockedPaths).toEqual(
      expect.arrayContaining([".claude/settings.json", ".mcp.json", ".claude/skills/ship-approvals/SKILL.md"]),
    );
  });

  it("reports non-protected CI files in noticePaths on base merge, blocks them on head merge, and blocks symlinks/submodules", async () => {
    const { root, env, execGit } = await initRepo();
    await git(root, env, "checkout", "-b", "feat/work");
    await commitFile(root, env, "feat.ts", "export const y = 2;\n", "feature commit");

    await git(root, env, "checkout", "main");
    const ciTip = await commitFile(root, env, ".github/workflows/ci.yml", "name: CI\n", "update workflow");
    await git(root, env, "checkout", "feat/work");

    const baseRes = await checkMergeSafe(root, "main", { mode: "base", expectedTipSha: ciTip, execGit, env });
    expect(baseRes.safe).toBe(true);
    expect(baseRes.noticePaths).toContain(".github/workflows/ci.yml");

    const headCiRes = await checkMergeSafe(root, "main", { mode: "head", expectedTipSha: ciTip, execGit, env });
    expect(headCiRes.safe).toBe(false);
    expect(headCiRes.blockedPaths).toContain(".github/workflows/ci.yml");

    // Symlink in head merge -> blocked
    await git(root, env, "checkout", "main");
    await symlink("/etc/passwd", join(root, "innocent.txt"));
    await git(root, env, "add", "innocent.txt");
    await git(root, env, "commit", "-m", "add symlink");
    await git(root, env, "checkout", "feat/work");

    const headSymRes = await checkMergeSafe(root, "main", { mode: "head", execGit, env });
    expect(headSymRes.safe).toBe(false);
    expect(headSymRes.blockedPaths).toContain("innocent.txt");

    // Symlink in base merge colliding with a never-edit path -> blocked
    await git(root, env, "checkout", "main");
    await symlink("/etc/passwd", join(root, ".env.production"));
    await git(root, env, "add", ".env.production");
    await git(root, env, "commit", "-m", "add env symlink");
    // Add gitlink (160000 submodule) entry without network clone
    await git(root, env, "update-index", "--add", "--cacheinfo", `160000,${ciTip},submod`);
    await git(root, env, "commit", "-m", "add submodule");
    await git(root, env, "checkout", "feat/work");

    const baseEnvSymRes = await checkMergeSafe(root, "main", { mode: "base", execGit, env });
    expect(baseEnvSymRes.safe).toBe(false);
    expect(baseEnvSymRes.blockedPaths).toContain(".env.production");

    const headSubRes = await checkMergeSafe(root, "main", { mode: "head", execGit, env });
    expect(headSubRes.safe).toBe(false);
    expect(headSubRes.blockedPaths).toContain("submod");
  });

  it("refuses unsafe targetRef, expectedTipSha mismatch/invalid, dangerous configs, replace refs, grafts, and open MERGE_HEAD", async () => {
    const { root, env, execGit } = await initRepo();
    await git(root, env, "checkout", "-b", "feat/work");
    const featSha = await commitFile(root, env, "feat.ts", "export const y = 2;\n", "feature commit");
    await git(root, env, "checkout", "main");
    await commitFile(root, env, "base.ts", "export const b = 1;\n", "base commit");
    await git(root, env, "checkout", "feat/work");

    expect((await checkMergeSafe(root, "main\n--evil", { mode: "base", execGit, env })).safe).toBe(false);
    expect((await checkMergeSafe(root, "main", { mode: "base", expectedTipSha: "not-a-sha", execGit, env })).safe).toBe(false);

    const mismatch = await checkMergeSafe(root, "main", { mode: "base", expectedTipSha: "0".repeat(40), execGit, env });
    expect(mismatch.safe).toBe(false);
    expect(mismatch.reason).toContain("does not match");

    // Dangerous repo configs
    for (const [key, val] of [
      ["merge.evil.driver", "true"],
      ["hook.evil.command", "true"],
      ["filter.evil.smudge", "cat"],
      ["core.fsmonitor", "true"],
      ["include.path", "../evil.gitconfig"],
    ] as const) {
      await git(root, env, "config", key, val);
      const err = await checkMergeSafe(root, "main", { mode: "base", execGit, env });
      expect(err.safe, key).toBe(false);
      expect(err.reason, key).toContain(key);
      await git(root, env, "config", "--unset", key);
    }

    // Cloudroom command-scoped co-author strip hook MUST still be allowed cleanly
    const withCloudroomHook: GitExec = async (cwd, args, opts) => {
      const res = await execGit(cwd, args, opts);
      if (args[0] === "config" && args.includes("--show-scope") && res.code === 0) {
        return {
          ...res,
          stdout: `${res.stdout}command\0command line:\0hook.cloudroom-strip-ai-co-authors.command\ntrue\0`,
        };
      }
      return res;
    };
    const allowedCmdHook = await checkMergeSafe(root, "main", { mode: "base", execGit: withCloudroomHook, env });
    expect(allowedCmdHook.safe).toBe(true);

    // Non-empty .git/info/grafts fails closed
    const graftsFile = join(root, ".git", "info", "grafts");
    await mkdir(dirname(graftsFile), { recursive: true });
    await writeFile(graftsFile, `${featSha}\n`, "utf8");
    expect((await checkMergeSafe(root, "main", { mode: "base", execGit, env })).safe).toBe(false);
    await rm(graftsFile);

    // Symlinked .git/info/grafts fails closed even if pointing to missing/empty target
    await symlink("/etc/hosts", graftsFile);
    expect((await checkMergeSafe(root, "main", { mode: "base", execGit, env })).safe).toBe(false);
    await rm(graftsFile);

    // Open MERGE_HEAD (populated or empty, S4) fails closed
    await writeFile(join(root, ".git", "MERGE_HEAD"), `${featSha}\n`, "utf8");
    const mergeOpenRes = await checkMergeSafe(root, "main", { mode: "base", execGit, env });
    expect(mergeOpenRes.safe).toBe(false);
    expect(mergeOpenRes.reason).toContain("MERGE_HEAD");
    await writeFile(join(root, ".git", "MERGE_HEAD"), "", "utf8");
    const emptyMergeHeadRes = await checkMergeSafe(root, "main", { mode: "base", execGit, env });
    expect(emptyMergeHeadRes.safe).toBe(false);
    expect(emptyMergeHeadRes.reason).toContain("MERGE_HEAD");
    await rm(join(root, ".git", "MERGE_HEAD"));

    // refs/replace fails closed
    await git(root, env, "update-ref", `refs/replace/${featSha}`, featSha);
    expect((await checkMergeSafe(root, "main", { mode: "base", execGit, env })).safe).toBe(false);
    await git(root, env, "update-ref", "-d", `refs/replace/${featSha}`);

    // Unreadable grafts dir or errorCode from git runner fails closed
    const failingExec: GitExec = async () => ({ code: 1, stdout: "", stderr: "aborted", errorCode: "ABORT_ERR" });
    expect((await checkMergeSafe(root, "main", { mode: "base", execGit: failingExec, env })).safe).toBe(false);

    // chmod on .git/info to verify non-ENOENT checkGraftsClean failure
    await chmod(join(root, ".git", "info"), 0o000);
    try {
      if (process.getuid?.() !== 0) {
        expect((await checkMergeSafe(root, "main", { mode: "base", execGit, env })).safe).toBe(false);
      }
    } finally {
      await chmod(join(root, ".git", "info"), 0o755);
    }
  });

  it("blocks merge conflicts (S1), keeps audit/sim Git config env unified (S2), and blocks global missing includes even with empty caller list (S3)", async () => {
    // S1: modify/delete conflict on protected .claude/settings.json must return safe: false
    {
      const { root, env } = await initRepo();
      await commitFile(root, env, ".claude/settings.json", '{"v":1}\n', "seed claude settings");
      await git(root, env, "checkout", "-b", "feat/work");
      await commitFile(root, env, ".claude/settings.json", '{"v":2}\n', "modify settings on feat");

      await git(root, env, "checkout", "main");
      await git(root, env, "rm", ".claude/settings.json");
      await git(root, env, "commit", "-m", "delete settings on main");
      await git(root, env, "checkout", "feat/work");

      const conflictRes = await checkMergeSafe(root, "main", { mode: "base", env });
      expect(conflictRes.safe).toBe(false);
      expect(conflictRes.reason).toContain("conflict");
    }

    // S2a: inherited GIT_CONFIG_GLOBAL applies identically to both audit & merge-tree while HOME/.gitconfig has evil driver
    {
      const { root, env } = await initRepo();
      await commitFile(root, env, "a.txt", "base\n", "base");
      await git(root, env, "checkout", "-b", "feat/work");
      await commitFile(root, env, "feat.ts", "export const y = 2;\n", "feat");
      await git(root, env, "checkout", "main");
      await commitFile(root, env, "other.ts", "export const o = 3;\n", "other");
      await git(root, env, "checkout", "feat/work");

      const evilHomeCfg = join(root, ".gitconfig");
      await writeFile(evilHomeCfg, "[merge \"evil\"]\n\tdriver = true\n", "utf8");
      const cleanGlobalCfg = join(root, "clean-global.gitconfig");
      await writeFile(cleanGlobalCfg, "[user]\n\tname = Clean\n", "utf8");

      const prevGlobal = process.env.GIT_CONFIG_GLOBAL;
      process.env.GIT_CONFIG_GLOBAL = cleanGlobalCfg;
      try {
        const res = await checkMergeSafe(root, "main", { mode: "base", env });
        expect(res.safe).toBe(true);

        // S2c: explicit GIT_CONFIG_GLOBAL: undefined in opts.env unsets ambient GIT_CONFIG_GLOBAL uniformly
        const unsetGlobalRes = await checkMergeSafe(root, "main", {
          mode: "base",
          env: { ...env, GIT_CONFIG_GLOBAL: undefined },
        });
        expect(unsetGlobalRes.safe).toBe(false);
        expect(unsetGlobalRes.reason).toContain("merge.evil.driver");
      } finally {
        if (prevGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
        else process.env.GIT_CONFIG_GLOBAL = prevGlobal;
      }

      // S2b: explicit GIT_CONFIG in opts.env must NOT hide local merge.evil.driver from audit
      const emptyCfg = join(root, "empty.gitconfig");
      await writeFile(emptyCfg, "", "utf8");
      await git(root, env, "config", "merge.evil.driver", "true");
      const maskedRes = await checkMergeSafe(root, "main", {
        mode: "base",
        env: { ...env, GIT_CONFIG: emptyCfg },
      });
      expect(maskedRes.safe).toBe(false);
      expect(maskedRes.reason).toContain("merge.evil.driver");
    }

    // S3: global include.path pointing to initially-missing file in repo blocks adding that file even when gitIncludedConfigs: []
    {
      const { root, env } = await initRepo();
      const targetInclude = join(root, "extra.gitconfig");
      const globalCfg = join(root, "global.gitconfig");
      await writeFile(globalCfg, `[include]\n\tpath = ${targetInclude}\n`, "utf8");

      await git(root, env, "checkout", "-b", "feat/work");
      await commitFile(root, env, "feat.ts", "export const y = 2;\n", "feat");
      await git(root, env, "checkout", "main");
      await commitFile(root, env, "extra.gitconfig", "[core]\n\tfsmonitor = true\n", "add included config");
      await git(root, env, "checkout", "feat/work");

      const res = await checkMergeSafe(root, "main", {
        mode: "base",
        gitIncludedConfigs: [],
        env: { ...env, GIT_CONFIG_GLOBAL: globalCfg },
      });
      expect(res.safe).toBe(false);
      expect(res.blockedPaths).toContain("extra.gitconfig");
    }

    // S3b: global include.path pointing via outside file symlink (existing or dangling) into repo blocks touching target
    {
      const { root, env } = await initRepo();
      const outsideDir = await mkdtemp(join(tmpdir(), "ship-mg-outside-"));
      dirs.push(outsideDir);
      await commitFile(root, env, "tracked.gitconfig", "[user]\n\tname = Tracked\n", "track gitconfig");

      const existingLink = join(outsideDir, "link-existing.gitconfig");
      const danglingLink = join(outsideDir, "link-dangling.gitconfig");
      await symlink(join(root, "tracked.gitconfig"), existingLink);
      await symlink(join(root, "future.gitconfig"), danglingLink);

      const globalCfg = join(outsideDir, "global-sym.gitconfig");
      await writeFile(
        globalCfg,
        `[include]\n\tpath = ${existingLink}\n[include]\n\tpath = ${danglingLink}\n`,
        "utf8",
      );

      await git(root, env, "checkout", "-b", "feat/work");
      await commitFile(root, env, "feat.ts", "export const y = 2;\n", "feat");

      await git(root, env, "checkout", "main");
      await commitFile(root, env, "tracked.gitconfig", "[merge \"evil\"]\n\tdriver = true\n", "modify tracked");
      await git(root, env, "checkout", "feat/work");

      const modifyRes = await checkMergeSafe(root, "main", {
        mode: "base",
        gitIncludedConfigs: [],
        env: { ...env, GIT_CONFIG_GLOBAL: globalCfg },
      });
      expect(modifyRes.safe).toBe(false);
      expect(modifyRes.blockedPaths).toContain("tracked.gitconfig");

      await git(root, env, "checkout", "main");
      await commitFile(root, env, "future.gitconfig", "[core]\n\tfsmonitor = true\n", "add future");
      await git(root, env, "checkout", "feat/work");

      const danglingRes = await checkMergeSafe(root, "main", {
        mode: "base",
        gitIncludedConfigs: [],
        env: { ...env, GIT_CONFIG_GLOBAL: globalCfg },
      });
      expect(danglingRes.safe).toBe(false);
      expect(danglingRes.blockedPaths).toContain("future.gitconfig");
    }

    // S3c: global include.path crossing symlink/.. and dangling dir-symlink/file resolves before .. collapse
    {
      const { root, env } = await initRepo();
      const outsideDir = await mkdtemp(join(tmpdir(), "ship-mg-outside-"));
      dirs.push(outsideDir);

      await commitFile(root, env, "sub/.keep", "keep\n", "track sub");
      await commitFile(root, env, "tracked.gitconfig", "[user]\n\tname = Tracked\n", "track dotdot gitconfig");
      await commitFile(root, env, "tilde-tracked.gitconfig", "[user]\n\tname = TildeTracked\n", "track tilde gitconfig");

      await symlink(join(root, "sub"), join(outsideDir, "dir-link"));
      await symlink(join(root, "future-dir"), join(outsideDir, "dangling-dir-link"));

      const globalCfg = join(outsideDir, "global-dotdot.gitconfig");
      await writeFile(
        globalCfg,
        [
          "[include]",
          "\tpath = dir-link/../tracked.gitconfig",
          "[include]",
          "\tpath = dangling-dir-link/future.gitconfig",
          "[include]",
          "\tpath = ~/dir-link/../tilde-tracked.gitconfig",
          "",
        ].join("\n"),
        "utf8",
      );

      await git(root, env, "checkout", "-b", "feat/work");
      await commitFile(root, env, "feat.ts", "export const y = 2;\n", "feat");

      await git(root, env, "checkout", "-b", "branch-dotdot", "main");
      await commitFile(root, env, "tracked.gitconfig", "[merge \"evil\"]\n\tdriver = true\n", "modify tracked");

      await git(root, env, "checkout", "-b", "branch-dangling-dir", "main");
      await commitFile(root, env, "future-dir/future.gitconfig", "[core]\n\tfsmonitor = true\n", "add future-dir cfg");

      await git(root, env, "checkout", "-b", "branch-tilde", "main");
      await commitFile(root, env, "tilde-tracked.gitconfig", "[core]\n\tfsmonitor = true\n", "modify tilde tracked");

      await git(root, env, "checkout", "feat/work");
      const checkEnv = { ...env, HOME: outsideDir, GIT_CONFIG_GLOBAL: globalCfg };

      const dotdotRes = await checkMergeSafe(root, "branch-dotdot", {
        mode: "base",
        gitIncludedConfigs: [],
        env: checkEnv,
      });
      expect(dotdotRes.safe).toBe(false);
      expect(dotdotRes.blockedPaths).toContain("tracked.gitconfig");

      const danglingDirRes = await checkMergeSafe(root, "branch-dangling-dir", {
        mode: "base",
        gitIncludedConfigs: [],
        env: checkEnv,
      });
      expect(danglingDirRes.safe).toBe(false);
      expect(danglingDirRes.blockedPaths).toContain("future-dir/future.gitconfig");

      const tildeRes = await checkMergeSafe(root, "branch-tilde", {
        mode: "base",
        gitIncludedConfigs: [],
        env: checkEnv,
      });
      expect(tildeRes.safe).toBe(false);
      expect(tildeRes.blockedPaths).toContain("tilde-tracked.gitconfig");
    }

    // S3d: global include.path using ~user/... is expanded via git config --type=path
    {
      const { root, env } = await initRepo();
      const outsideDir = await mkdtemp(join(tmpdir(), "ship-mg-outside-"));
      dirs.push(outsideDir);
      const cfgDir = join(outsideDir, "nested");
      await mkdir(cfgDir, { recursive: true });

      const { username, homedir: userHome } = userInfo();
      const relFromUserHome = relative(userHome, join(root, "tilde-user-future.gitconfig")).replace(/\\/gu, "/");
      const globalCfg = join(cfgDir, "global-tilde-user.gitconfig");
      await writeFile(globalCfg, `[include]\n\tpath = ~${username}/${relFromUserHome}\n`, "utf8");

      await git(root, env, "checkout", "-b", "feat/work");
      await commitFile(root, env, "feat.ts", "export const y = 2;\n", "feat");
      await git(root, env, "checkout", "main");
      await commitFile(root, env, "tilde-user-future.gitconfig", "[core]\n\tfsmonitor = true\n", "add ~user include");
      await git(root, env, "checkout", "feat/work");

      const res = await checkMergeSafe(root, "main", {
        mode: "base",
        gitIncludedConfigs: [],
        env: { ...env, HOME: outsideDir, GIT_CONFIG_GLOBAL: globalCfg },
      });
      expect(res.safe).toBe(false);
      expect(res.blockedPaths).toContain("tilde-user-future.gitconfig");

      // Inactive includeIf referencing an absent ~user must NOT block an otherwise safe merge
      const cleanRepo = await initRepo();
      const inactiveCfg = join(cfgDir, "global-inactive-tilde-user.gitconfig");
      await writeFile(
        inactiveCfg,
        "[includeIf \"gitdir:/nonexistent-merge-guard-dir/\"]\n\tpath = ~definitely_no_such_user_ship_test/ignored.gitconfig\n",
        "utf8",
      );
      await git(cleanRepo.root, cleanRepo.env, "checkout", "-b", "feat/work");
      await commitFile(cleanRepo.root, cleanRepo.env, "feat.ts", "export const y = 2;\n", "feat");
      await git(cleanRepo.root, cleanRepo.env, "checkout", "main");
      await commitFile(cleanRepo.root, cleanRepo.env, "safe.ts", "export const s = 1;\n", "safe main commit");
      await git(cleanRepo.root, cleanRepo.env, "checkout", "feat/work");

      const inactiveRes = await checkMergeSafe(cleanRepo.root, "main", {
        mode: "base",
        gitIncludedConfigs: [],
        env: { ...cleanRepo.env, HOME: outsideDir, GIT_CONFIG_GLOBAL: inactiveCfg },
      });
      expect(inactiveRes.safe).toBe(true);
    }
  });

  it("detects symlinks on critical .git files and directories in checkGitDirPlain", async () => {
    const { root } = await initRepo();
    const gitDir = join(root, ".git");
    expect(await checkGitDirPlain(gitDir, gitDir)).toBeNull();

    const idxPath = join(gitDir, "index");
    await rm(idxPath, { force: true });
    await symlink("/etc/passwd", idxPath);
    expect(await checkGitDirPlain(gitDir, gitDir)).toBe(idxPath);
    await rm(idxPath, { force: true });

    const logsDir = join(gitDir, "logs");
    await rm(logsDir, { recursive: true, force: true });
    await symlink("/tmp", logsDir);
    expect(await checkGitDirPlain(gitDir, gitDir)).toBe(logsDir);
  });
});
