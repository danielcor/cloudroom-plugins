import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { computeCheckoutPins, diffPins } from "../src/safety/pins.js";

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

async function initRepo(): Promise<{ root: string; env: NodeJS.ProcessEnv }> {
  const root = await mkdtemp(join(tmpdir(), "ship-pins-"));
  dirs.push(root);
  const env = isolatedGitEnv(root);
  await git(root, env, "init", "-b", "main");
  await git(root, env, "config", "user.name", "Test Author");
  await git(root, env, "config", "user.email", "test@example.com");
  await writeFile(join(root, "README.md"), "hi\n", "utf8");
  await git(root, env, "add", "README.md");
  await git(root, env, "commit", "-m", "init");
  return { root, env };
}

describe("checkout tamper pins", () => {
  it("detects drift when .claude/settings.json, hooks, or git config changes while ignoring .sample hooks", async () => {
    const { root, env } = await initRepo();
    const ghDir = join(root, ".gh-config");
    await mkdir(ghDir, { recursive: true });
    await writeFile(join(ghDir, "config.yml"), "version: 1\n", "utf8");

    const snap0 = await computeCheckoutPins(root, { ghConfigDir: ghDir, env, home: root });
    expect(snap0.ok).toBe(true);
    if (!snap0.ok) return;

    // Sample hooks do not count as active hooks.
    await mkdir(join(root, ".git", "hooks"), { recursive: true });
    await writeFile(join(root, ".git", "hooks", "pre-commit.sample"), "#!/bin/sh\n", "utf8");
    const same = await computeCheckoutPins(root, { ghConfigDir: ghDir, env, home: root });
    expect(same.ok).toBe(true);
    if (same.ok) expect(diffPins(snap0.pins, same.pins)).toBeNull();

    // 1. Modify .claude/settings.json
    await mkdir(join(root, ".claude"), { recursive: true });
    await writeFile(join(root, ".claude", "settings.json"), '{"permissions":{}}\n', "utf8");
    const snap1 = await computeCheckoutPins(root, { ghConfigDir: ghDir, env, home: root });
    expect(snap1.ok).toBe(true);
    if (snap1.ok) {
      const drift = diffPins(snap0.pins, snap1.pins);
      expect(drift?.driftedKey).toContain(".claude/settings.json");
    }

    // 2. Add an active git hook
    await writeFile(join(root, ".git", "hooks", "pre-push"), "#!/bin/sh\nexit 0\n", "utf8");
    const snap2 = await computeCheckoutPins(root, { ghConfigDir: ghDir, env, home: root });
    expect(snap2.ok).toBe(true);
    if (snap1.ok && snap2.ok) {
      expect(diffPins(snap1.pins, snap2.pins)).not.toBeNull();
    }

    // 3. Mutate local git config
    await git(root, env, "config", "user.name", "Changed Author");
    const snap3 = await computeCheckoutPins(root, { ghConfigDir: ghDir, env, home: root });
    expect(snap3.ok).toBe(true);
    if (snap2.ok && snap3.ok) {
      const drift = diffPins(snap2.pins, snap3.pins);
      expect(drift?.driftedKey).toMatch(/\.git\/config$|^git:config$/);
    }

    // 4. Mutate gh config
    await writeFile(join(ghDir, "config.yml"), "version: 1\neditor: vim\n", "utf8");
    const snap4 = await computeCheckoutPins(root, { ghConfigDir: ghDir, env, home: root });
    expect(snap4.ok).toBe(true);
    if (snap3.ok && snap4.ok) {
      const drift = diffPins(snap3.pins, snap4.pins);
      expect(drift?.driftedKey).toContain("config.yml");
    }
  });

  it("pins custom/symlinked core.hooksPath dirs, resists multiline config spoofing, skips non-exec PATH entries, and fails closed on errors", async () => {
    const { root, env } = await initRepo();
    const customHooks = join(root, "custom-hooks");
    const altHooks = join(root, "alt-hooks");
    await mkdir(customHooks, { recursive: true });
    await mkdir(altHooks, { recursive: true });
    const hookLink = join(root, "hooks-link");
    await symlink(customHooks, hookLink);

    await git(root, env, "config", "core.hooksPath", "hooks-link");
    // Multiline config value containing fake `core.hookspath=` text must NOT be treated as a hook dir key.
    await git(root, env, "config", "user.name", "Alice\n\tcore.hookspath=nonexistent-fake");

    // Non-executable / directory entries on PATH before real binary must be skipped.
    const binDir1 = join(root, "bin1");
    const binDir2 = join(root, "bin2");
    await mkdir(join(binDir1, "git"), { recursive: true }); // directory named `git`!
    await mkdir(binDir2, { recursive: true });
    await writeFile(join(binDir2, "git"), "#!/bin/sh\n", { mode: 0o644 }); // not executable!
    const customEnv: NodeJS.ProcessEnv = {
      ...env,
      PATH: `${binDir1}${delimiter}${binDir2}${delimiter}${env.PATH ?? ""}`,
    };

    const snap0 = await computeCheckoutPins(root, { ghConfigDir: join(root, ".gh-none"), env: customEnv, home: root });
    expect(snap0.ok).toBe(true);
    if (!snap0.ok) return;
    expect(snap0.pins[`hooks:dir:${hookLink}`]).toContain("symlink:");
    expect(snap0.pins["bin:git"]).not.toContain(binDir1);
    expect(snap0.pins["bin:git"]).not.toContain(binDir2);
    expect(snap0.pins["bin:git"]).not.toBe("none");

    // Repoint symlinked hooks dir without changing filenames -> hooks:dir drift must fire.
    await rm(hookLink);
    await symlink(altHooks, hookLink);
    const snap1 = await computeCheckoutPins(root, { ghConfigDir: join(root, ".gh-none"), env: customEnv, home: root });
    expect(snap1.ok).toBe(true);
    if (snap1.ok) {
      expect(diffPins(snap0.pins, snap1.pins)?.driftedKey).toBe(`hooks:dir:${hookLink}`);
    }

    // Fail closed if hooks dir is unreadable.
    await chmod(altHooks, 0o000);
    try {
      const errSnap = await computeCheckoutPins(root, { ghConfigDir: join(root, ".gh-none"), env: customEnv, home: root });
      if (process.getuid?.() !== 0) {
        expect(errSnap.ok).toBe(false);
      }
    } finally {
      await chmod(altHooks, 0o755);
    }

    // Fail closed when execGit reports an errorCode.
    const failExec = await computeCheckoutPins(root, {
      execGit: async () => ({ code: 1, stdout: "", stderr: "timed out", errorCode: "ETIMEDOUT" }),
    });
    expect(failExec.ok).toBe(false);
  });
});
