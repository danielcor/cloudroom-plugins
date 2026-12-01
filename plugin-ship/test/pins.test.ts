import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { defaultGitExec } from "../src/safety/git-exec.js";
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
      expect(diffPins(snap0.pins, snap1.pins)).not.toBeNull();
      expect(snap1.pins[`hooks:dir:${hookLink}`]).not.toBe(snap0.pins[`hooks:dir:${hookLink}`]);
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

  it("detects hook executability changes (S5), trailing-space core.hooksPath (S6), partial/relative/empty PATH (S7), and oversize watched files (S8)", async () => {
    // S5: regular & symlink hook executability drift
    {
      const { root, env } = await initRepo();
      const hookFile = join(root, ".git", "hooks", "pre-commit");
      const targetHook = join(root, "target-hook.sh");
      const symHook = join(root, ".git", "hooks", "post-merge");
      await writeFile(hookFile, "#!/bin/sh\nexit 0\n", { mode: 0o644 });
      await writeFile(targetHook, "#!/bin/sh\nexit 0\n", { mode: 0o644 });
      await symlink(targetHook, symHook);

      const snap0 = await computeCheckoutPins(root, { ghConfigDir: join(root, ".gh-none"), env, home: root });
      expect(snap0.ok).toBe(true);
      if (!snap0.ok) return;

      await chmod(hookFile, 0o755);
      const snap1 = await computeCheckoutPins(root, { ghConfigDir: join(root, ".gh-none"), env, home: root });
      expect(snap1.ok).toBe(true);
      if (snap1.ok) {
        expect(diffPins(snap0.pins, snap1.pins)?.driftedKey).toBe(`file:${hookFile}`);
      }

      await chmod(targetHook, 0o755);
      const snap2 = await computeCheckoutPins(root, { ghConfigDir: join(root, ".gh-none"), env, home: root });
      expect(snap2.ok).toBe(true);
      if (snap1.ok && snap2.ok) {
        expect(diffPins(snap1.pins, snap2.pins)?.driftedKey).toBe(`file:${symHook}`);
      }

      // S5b: unreadable regular/symlink hook changing 0000 -> 0111 (mode changes + fails closed when exec)
      if (process.getuid?.() !== 0) {
        await chmod(hookFile, 0o000);
        await chmod(targetHook, 0o000);
        try {
          const snap000 = await computeCheckoutPins(root, { ghConfigDir: join(root, ".gh-none"), env, home: root });
          expect(snap000.ok).toBe(true);
          if (snap000.ok) {
            expect(snap000.pins[`file:${hookFile}`]).toMatch(/^exec=0:mode=0:error:/u);
            expect(snap000.pins[`file:${symHook}`]).toMatch(/:exec=0:mode=0:error:/u);
          }

          await chmod(hookFile, 0o111);
          const snapExecUnreadable = await computeCheckoutPins(root, { ghConfigDir: join(root, ".gh-none"), env, home: root });
          expect(snapExecUnreadable.ok).toBe(false);
          if (!snapExecUnreadable.ok) expect(snapExecUnreadable.error).toContain("hook_unreadable:");

          await chmod(hookFile, 0o644);
          await chmod(targetHook, 0o111);
          const snapSymUnreadable = await computeCheckoutPins(root, { ghConfigDir: join(root, ".gh-none"), env, home: root });
          expect(snapSymUnreadable.ok).toBe(false);
          if (!snapSymUnreadable.ok) expect(snapSymUnreadable.error).toContain("hook_unreadable:");
        } finally {
          await chmod(hookFile, 0o644);
          await chmod(targetHook, 0o644);
        }
      }
    }

    // S6: trailing space in core.hooksPath is preserved via git-path hooks
    {
      const { root, env } = await initRepo();
      const spacedHooks = join(root, "hooks-space ");
      await mkdir(spacedHooks, { recursive: true });
      await git(root, env, "config", "core.hooksPath", "hooks-space ");

      const snap0 = await computeCheckoutPins(root, { ghConfigDir: join(root, ".gh-none"), env, home: root });
      expect(snap0.ok).toBe(true);
      if (!snap0.ok) return;

      await writeFile(join(spacedHooks, "pre-commit"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      const snap1 = await computeCheckoutPins(root, { ghConfigDir: join(root, ".gh-none"), env, home: root });
      expect(snap1.ok).toBe(true);
      if (snap1.ok) {
        expect(diffPins(snap0.pins, snap1.pins)).not.toBeNull();
      }
    }

    // S7: partial opts.env without PATH, plus relative & empty PATH entries resolved against root
    {
      const { root, env } = await initRepo();
      const partialSnap = await computeCheckoutPins(root, {
        ghConfigDir: join(root, ".gh-none"),
        env: { HOME: env.HOME },
        home: root,
      });
      expect(partialSnap.ok).toBe(true);
      if (partialSnap.ok) {
        expect(partialSnap.pins["bin:git"]).not.toBe("none");
      }

      const relBin = join(root, "local-bin");
      await mkdir(relBin, { recursive: true });
      await writeFile(join(relBin, "gh"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      const relEnv: NodeJS.ProcessEnv = { ...env, PATH: `local-bin${delimiter}${env.PATH ?? ""}` };
      const relSnap = await computeCheckoutPins(root, { ghConfigDir: join(root, ".gh-none"), env: relEnv, home: root });
      expect(relSnap.ok).toBe(true);
      if (relSnap.ok) {
        expect(relSnap.pins["bin:gh"]).toContain("local-bin/gh");
      }

      await writeFile(join(root, "gh"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      const emptyEntryEnv: NodeJS.ProcessEnv = { ...env, PATH: `${delimiter}${env.PATH ?? ""}` };
      const emptySnap = await computeCheckoutPins(root, {
        ghConfigDir: join(root, ".gh-none"),
        env: emptyEntryEnv,
        home: root,
      });
      expect(emptySnap.ok).toBe(true);
      if (emptySnap.ok) {
        expect(emptySnap.pins["bin:gh"]).toContain(join(root, "gh"));
      }

      // S7b: PATH="" resolves to checkout root (single empty entry) and PATH=undefined falls back to default execvp PATH
      const realGit = (await execFileAsync("which", ["git"])).stdout.trim();
      await writeFile(join(root, "git"), `#!/bin/sh\nexec ${JSON.stringify(realGit)} "$@"\n`, { mode: 0o755 });
      const emptyPathSnap = await computeCheckoutPins(root, {
        ghConfigDir: join(root, ".gh-none"),
        env: { ...env, PATH: "" },
        home: root,
      });
      expect(emptyPathSnap.ok).toBe(true);
      if (emptyPathSnap.ok) {
        expect(emptyPathSnap.pins["bin:git"]).toContain(join(root, "git"));
      }

      const unsetPathSnap = await computeCheckoutPins(root, {
        ghConfigDir: join(root, ".gh-none"),
        env: { ...env, PATH: undefined },
        home: root,
        execGit: (cwd, args, o) => defaultGitExec(cwd, args, { ...o, env: { ...env, ...o?.env, PATH: env.PATH } }),
      });
      expect(unsetPathSnap.ok).toBe(true);
      if (unsetPathSnap.ok) {
        expect(unsetPathSnap.pins["bin:git"]).not.toBe("none");
      }

      // S7c: PATH=tool-alias/.. (relative and absolute) preserves raw components before kernel symlink lookup
      {
        const { root: s7cRoot, env: s7cEnv } = await initRepo();
        const outsideBinParent = await mkdtemp(join(tmpdir(), "ship-pins-bin-"));
        dirs.push(outsideBinParent);
        const outsideSub = join(outsideBinParent, "sub");
        await mkdir(outsideSub, { recursive: true });
        const wrapperGit = join(outsideBinParent, "git");
        await writeFile(wrapperGit, `#!/bin/sh\nexec ${JSON.stringify(realGit)} "$@"\n`, { mode: 0o755 });
        await symlink(outsideSub, join(s7cRoot, "tool-alias"));
        const expectedGit = await realpath(wrapperGit);

        const relSymlinkSnap = await computeCheckoutPins(s7cRoot, {
          ghConfigDir: join(s7cRoot, ".gh-none"),
          env: { ...s7cEnv, PATH: "tool-alias/.." },
          home: s7cRoot,
        });
        expect(relSymlinkSnap.ok).toBe(true);
        if (relSymlinkSnap.ok) {
          expect(relSymlinkSnap.pins["bin:git"]).not.toBe("none");
          expect(relSymlinkSnap.pins["bin:git"]).toContain(expectedGit);
        }

        const absSymlinkSnap = await computeCheckoutPins(s7cRoot, {
          ghConfigDir: join(s7cRoot, ".gh-none"),
          env: { ...s7cEnv, PATH: `${join(s7cRoot, "tool-alias")}/..` },
          home: s7cRoot,
        });
        expect(absSymlinkSnap.ok).toBe(true);
        if (absSymlinkSnap.ok) {
          expect(absSymlinkSnap.pins["bin:git"]).not.toBe("none");
          expect(absSymlinkSnap.pins["bin:git"]).toContain(expectedGit);
        }
      }

      // S7d: fingerprints all PATH candidates and shebang interpreters when first candidate fails execve
      {
        const { root: s7dRoot, env: s7dEnv } = await initRepo();
        const badDir = await mkdtemp(join(tmpdir(), "ship-pins-bad-"));
        const fallbackDir = await mkdtemp(join(tmpdir(), "ship-pins-fb-"));
        dirs.push(badDir, fallbackDir);

        const missingInterp = join(badDir, "missing-interp");
        await writeFile(join(badDir, "git"), `#!${missingInterp}\necho bad\n`, { mode: 0o755 });
        const fallbackGit = join(fallbackDir, "git");
        await writeFile(fallbackGit, `#!/bin/sh\nexec ${JSON.stringify(realGit)} "$@"\n`, { mode: 0o755 });
        const expectedFallbackGit = await realpath(fallbackGit);

        const s7dEnvWithPath = { ...s7dEnv, PATH: `${badDir}${delimiter}${fallbackDir}` };
        const snap0 = await computeCheckoutPins(s7dRoot, {
          ghConfigDir: join(s7dRoot, ".gh-none"),
          env: s7dEnvWithPath,
          home: s7dRoot,
        });
        expect(snap0.ok).toBe(true);
        if (snap0.ok) {
          expect(snap0.pins["bin:git"]).toContain(expectedFallbackGit);
        }

        await writeFile(fallbackGit, `#!/bin/sh\n# changed\nexec ${JSON.stringify(realGit)} "$@"\n`, { mode: 0o755 });
        const snap1 = await computeCheckoutPins(s7dRoot, {
          ghConfigDir: join(s7dRoot, ".gh-none"),
          env: s7dEnvWithPath,
          home: s7dRoot,
        });
        expect(snap1.ok).toBe(true);
        if (snap0.ok && snap1.ok) {
          expect(diffPins(snap0.pins, snap1.pins)?.driftedKey).toBe("bin:git");
        }

        await writeFile(missingInterp, `#!/bin/sh\nshift\nexec ${JSON.stringify(realGit)} "$@"\n`, { mode: 0o755 });
        const snap2 = await computeCheckoutPins(s7dRoot, {
          ghConfigDir: join(s7dRoot, ".gh-none"),
          env: s7dEnvWithPath,
          home: s7dRoot,
        });
        expect(snap2.ok).toBe(true);
        if (snap1.ok && snap2.ok) {
          expect(diffPins(snap1.pins, snap2.pins)?.driftedKey).toBe("bin:git");
        }
      }
    }

    // S8: oversize watched file (> 1 MB) fails closed instead of silently hashing as static oversize string
    {
      const { root, env } = await initRepo();
      await mkdir(join(root, ".claude"), { recursive: true });
      await writeFile(join(root, ".claude", "settings.json"), Buffer.alloc(1_000_005, 0x61));
      const oversizeSnap = await computeCheckoutPins(root, { ghConfigDir: join(root, ".gh-none"), env, home: root });
      expect(oversizeSnap.ok).toBe(false);
      if (!oversizeSnap.ok) {
        expect(oversizeSnap.error).toContain("pin_file_oversize:");
      }
    }

    // S12: partial opts.env does not bypass defaultGitExec stripping of ambient GIT_DIR
    {
      const repoA = await initRepo();
      const repoB = await initRepo();
      const prevGitDir = process.env.GIT_DIR;
      process.env.GIT_DIR = join(repoB.root, ".git");
      try {
        const snapA = await computeCheckoutPins(repoA.root, {
          ghConfigDir: join(repoA.root, ".gh-none"),
          env: { HOME: repoA.root },
          home: repoA.root,
        });
        expect(snapA.ok).toBe(true);
        if (snapA.ok) {
          expect(snapA.pins[`file:${join(repoA.root, ".git", "config")}`]).toBeDefined();
          expect(snapA.pins[`file:${join(repoA.root, ".git", "config")}`]).not.toBe("none");
          expect(Object.keys(snapA.pins).some((k) => k.includes(repoB.root))).toBe(false);
        }
      } finally {
        if (prevGitDir === undefined) delete process.env.GIT_DIR;
        else process.env.GIT_DIR = prevGitDir;
      }
    }
  });
});
