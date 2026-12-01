import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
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

    const res = await checkMergeSafe(root, "main", { mode: "base", expectedTipSha: baseTip, execGit });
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

    const baseRes = await checkMergeSafe(root, "main", { mode: "base", expectedTipSha: ciTip, execGit });
    expect(baseRes.safe).toBe(true);
    expect(baseRes.noticePaths).toContain(".github/workflows/ci.yml");

    const headCiRes = await checkMergeSafe(root, "main", { mode: "head", expectedTipSha: ciTip, execGit });
    expect(headCiRes.safe).toBe(false);
    expect(headCiRes.blockedPaths).toContain(".github/workflows/ci.yml");

    // Symlink in head merge -> blocked
    await git(root, env, "checkout", "main");
    await symlink("/etc/passwd", join(root, "innocent.txt"));
    await git(root, env, "add", "innocent.txt");
    await git(root, env, "commit", "-m", "add symlink");
    await git(root, env, "checkout", "feat/work");

    const headSymRes = await checkMergeSafe(root, "main", { mode: "head", execGit });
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

    const baseEnvSymRes = await checkMergeSafe(root, "main", { mode: "base", execGit });
    expect(baseEnvSymRes.safe).toBe(false);
    expect(baseEnvSymRes.blockedPaths).toContain(".env.production");

    const headSubRes = await checkMergeSafe(root, "main", { mode: "head", execGit });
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

    expect((await checkMergeSafe(root, "main\n--evil", { mode: "base", execGit })).safe).toBe(false);
    expect((await checkMergeSafe(root, "main", { mode: "base", expectedTipSha: "not-a-sha", execGit })).safe).toBe(false);

    const mismatch = await checkMergeSafe(root, "main", { mode: "base", expectedTipSha: "0".repeat(40), execGit });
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
      const err = await checkMergeSafe(root, "main", { mode: "base", execGit });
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
    const allowedCmdHook = await checkMergeSafe(root, "main", { mode: "base", execGit: withCloudroomHook });
    expect(allowedCmdHook.safe).toBe(true);

    // Non-empty .git/info/grafts fails closed
    const graftsFile = join(root, ".git", "info", "grafts");
    await mkdir(dirname(graftsFile), { recursive: true });
    await writeFile(graftsFile, `${featSha}\n`, "utf8");
    expect((await checkMergeSafe(root, "main", { mode: "base", execGit })).safe).toBe(false);
    await rm(graftsFile);

    // Symlinked .git/info/grafts fails closed even if pointing to missing/empty target
    await symlink("/etc/hosts", graftsFile);
    expect((await checkMergeSafe(root, "main", { mode: "base", execGit })).safe).toBe(false);
    await rm(graftsFile);

    // Open MERGE_HEAD fails closed
    await writeFile(join(root, ".git", "MERGE_HEAD"), `${featSha}\n`, "utf8");
    const mergeOpenRes = await checkMergeSafe(root, "main", { mode: "base", execGit });
    expect(mergeOpenRes.safe).toBe(false);
    expect(mergeOpenRes.reason).toContain("MERGE_HEAD");
    await rm(join(root, ".git", "MERGE_HEAD"));

    // refs/replace fails closed
    await git(root, env, "update-ref", `refs/replace/${featSha}`, featSha);
    expect((await checkMergeSafe(root, "main", { mode: "base", execGit })).safe).toBe(false);
    await git(root, env, "update-ref", "-d", `refs/replace/${featSha}`);

    // Unreadable grafts dir or errorCode from git runner fails closed
    const failingExec: GitExec = async () => ({ code: 1, stdout: "", stderr: "aborted", errorCode: "ABORT_ERR" });
    expect((await checkMergeSafe(root, "main", { mode: "base", execGit: failingExec })).safe).toBe(false);

    // chmod on .git/info to verify non-ENOENT checkGraftsClean failure
    await chmod(join(root, ".git", "info"), 0o000);
    try {
      if (process.getuid?.() !== 0) {
        expect((await checkMergeSafe(root, "main", { mode: "base", execGit })).safe).toBe(false);
      }
    } finally {
      await chmod(join(root, ".git", "info"), 0o755);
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
