import { execFile } from "node:child_process";
import { dirname, join } from "node:path";
import { link, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { experimental_createHostEntryHarness } from "@get-bb/plugin-sdk/testing/host";
import hostEntry from "../host.js";

const execFileAsync = promisify(execFile);
const dirs: string[] = [];
const harnesses: ReturnType<typeof experimental_createHostEntryHarness>[] = [];

afterEach(async () => {
  for (const h of harnesses.splice(0)) {
    await h.experimental_dispose();
  }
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
  const root = await mkdtemp(join(tmpdir(), "ship-host-"));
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

describe("host entry RPC handlers", () => {
  it("inspects checkout (branch, detached HEAD, remotes, hard links, submodules, inProgressOp, .git symlinks, and non-repo errors)", async () => {
    const { root, env } = await setupRepo();
    const harness = experimental_createHostEntryHarness(hostEntry);
    harnesses.push(harness);

    await git(root, env, "checkout", "-b", "feat/demo");
    const targetOutside = join(root, "seed.txt");
    await writeFile(targetOutside, "seed\n", "utf8");
    await git(root, env, "add", "seed.txt");
    const featSha = await git(root, env, "commit", "-m", "add seed").then(() =>
      git(root, env, "rev-parse", "HEAD"),
    );
    await link(targetOutside, join(root, "hardlink-copy.txt"));

    // Track a 160000 submodule entry and modify it via an untracked dir so porcelain v2 flags `submod`
    await git(root, env, "update-index", "--add", "--cacheinfo", `160000,${featSha},submod`);
    await mkdir(join(root, "submod"), { recursive: true });

    const info = await harness.experimental_call("inspectCheckout", { root });
    expect(info.branch).toBe("feat/demo");
    expect(info.headSha).toBe(featSha);
    expect(info.isDetached).toBe(false);
    expect(info.isClean).toBe(false);
    expect(info.inProgressOp).toBeNull();
    expect(info.remotes).toEqual([
      { name: "origin", url: "https://github.com/octocat/hello-world.git", kind: "fetch" },
      { name: "origin", url: "https://github.com/octocat/hello-world.git", kind: "push" },
    ]);
    expect(info.hardLinks).toContain("hardlink-copy.txt");
    expect(info.submodules).toContain("submod");
    expect(info.gitDirLinkIssue).toBeNull();

    // Detect detached HEAD + active MERGE_HEAD operation
    await git(root, env, "checkout", "--detach", featSha);
    await writeFile(join(root, ".git", "MERGE_HEAD"), `${featSha}\n`, "utf8");
    const detachedInfo = await harness.experimental_call("inspectCheckout", { root });
    expect(detachedInfo.branch).toBeNull();
    expect(detachedInfo.isDetached).toBe(true);
    expect(detachedInfo.inProgressOp).toBe("merge");
    await rm(join(root, ".git", "MERGE_HEAD"), { force: true });

    // Detect .git/COMMIT_EDITMSG symlink tampering
    await rm(join(root, ".git", "COMMIT_EDITMSG"), { force: true });
    await symlink("/tmp/outside-msg", join(root, ".git", "COMMIT_EDITMSG"));
    const infoWithLink = await harness.experimental_call("inspectCheckout", { root });
    expect(infoWithLink.gitDirLinkIssue).toBe(join(root, ".git", "COMMIT_EDITMSG"));

    // Non-repo directory rejects cleanly
    const plainDir = await mkdtemp(join(tmpdir(), "ship-not-git-"));
    dirs.push(plainDir);
    await expect(harness.experimental_call("inspectCheckout", { root: plainDir })).rejects.toThrow(/Not a git repository/);
  });

  it("scans outbound text against local .env secrets without leaking values and fails closed when incomplete", async () => {
    const { root } = await setupRepo();
    const harness = experimental_createHostEntryHarness(hostEntry);
    harnesses.push(harness);

    const secretVal = ["ship_secret_", "xyz987654"].join("");
    await writeFile(join(root, ".env"), `API_SECRET=${secretVal}\n`, "utf8");

    const scanHit = await harness.experimental_call("scanOutboundForLocalSecrets", {
      root,
      text: `oops ${secretVal}`,
    });
    expect(scanHit).toEqual({ ok: false, matchedSource: "API_SECRET in .env" });
    expect(JSON.stringify(scanHit)).not.toContain(secretVal);

    const scanClean = await harness.experimental_call("scanOutboundForLocalSecrets", {
      root,
      text: "Fixed failing parser test",
    });
    expect(scanClean).toEqual({ ok: true, matchedSource: null });

    // Non-regular (.env directory) makes collection incomplete -> must fail closed
    await mkdir(join(root, ".env.local"), { recursive: true });
    const incompleteScan = await harness.experimental_call("scanOutboundForLocalSecrets", {
      root,
      text: "clean message",
    });
    expect(incompleteScan.ok).toBe(false);
    expect(incompleteScan.matchedSource).toMatch(/^local_secrets_incomplete:non_regular:\.env\.local$/u);
  });

  it("computes and verifies checkout tamper pins and enforces checkMergeSafe via host RPC", async () => {
    const { root, env } = await setupRepo();
    const harness = experimental_createHostEntryHarness(hostEntry);
    harnesses.push(harness);

    const snap = await harness.experimental_call("computePins", { root });
    expect(snap.ok).toBe(true);
    expect(await harness.experimental_call("verifyPins", { root, expectedPins: snap.pins })).toEqual({
      ok: true,
      driftedKey: null,
      reason: null,
    });

    await mkdir(join(root, ".claude"), { recursive: true });
    await writeFile(join(root, ".claude", "settings.json"), "{}\n", "utf8");
    const drifted = await harness.experimental_call("verifyPins", { root, expectedPins: snap.pins });
    expect(drifted.ok).toBe(false);
    expect(drifted.driftedKey).toContain(".claude/settings.json");

    // Merge guard via host RPC: allow clean branch, block .claude/settings.json
    await git(root, env, "checkout", "-b", "feat/clean");
    await mkdir(dirname(join(root, "src/a.ts")), { recursive: true });
    await writeFile(join(root, "src/a.ts"), "export const a = 1;\n", "utf8");
    await git(root, env, "add", "src/a.ts");
    await git(root, env, "commit", "-m", "add src/a.ts");

    await git(root, env, "checkout", "main");
    await writeFile(join(root, "other.ts"), "export const o = 2;\n", "utf8");
    await git(root, env, "add", "other.ts");
    const cleanMainTip = await git(root, env, "commit", "-m", "clean advance").then(() =>
      git(root, env, "rev-parse", "HEAD"),
    );
    await git(root, env, "checkout", "feat/clean");

    const safeRes = await harness.experimental_call("checkMergeSafe", {
      root,
      targetRef: "main",
      mode: "base",
      expectedTipSha: cleanMainTip,
    });
    expect(safeRes.safe).toBe(true);
    expect(safeRes.touchedPaths).toContain("other.ts");

    await git(root, env, "checkout", "main");
    await git(root, env, "add", ".claude/settings.json");
    const badMainTip = await git(root, env, "commit", "-m", "touch claude settings").then(() =>
      git(root, env, "rev-parse", "HEAD"),
    );
    await git(root, env, "checkout", "feat/clean");

    const blockedRes = await harness.experimental_call("checkMergeSafe", {
      root,
      targetRef: "main",
      mode: "base",
      expectedTipSha: badMainTip,
    });
    expect(blockedRes.safe).toBe(false);
    expect(blockedRes.blockedPaths).toContain(".claude/settings.json");
  });
});
