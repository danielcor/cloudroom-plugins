import { execFile, spawnSync } from "node:child_process";
import { basename, dirname, join } from "node:path";
import { access, chmod, link, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { experimental_createHostEntryHarness } from "@get-bb/plugin-sdk/testing/host";
import hostEntry, { inspectCheckoutAt } from "../host.js";
import { safeStringRecordSchema } from "../src/contract.js";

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

  it("blocks filter execution (S1), strips remote credentials (S2), resolves worktree root for all RPCs (S3), and inspects unborn/trailing-space/.git-symlink checkouts (S6/S9/S10)", async () => {
    // S1 + S2: neutralize filter clean/smudge/process + required=true and strip remote credentials
    {
      const { root, env } = await setupRepo();
      const markerDir = await mkdtemp(join(tmpdir(), "ship-host-markers-"));
      dirs.push(markerDir);
      const cleanMarker = join(markerDir, "clean.hit");
      const procMarker = join(markerDir, "proc.hit");
      const branchMarker = join(markerDir, "onbranch.hit");

      await writeFile(join(root, ".gitattributes"), "a.txt filter=evil=1\nb.bin filter=My.Proc\nc.txt filter=onbranch\n", "utf8");
      await writeFile(join(root, "a.txt"), "1111\n", "utf8");
      await writeFile(join(root, "b.bin"), "2222\n", "utf8");
      await writeFile(join(root, "c.txt"), "3333\n", "utf8");
      await git(root, env, "add", ".gitattributes", "a.txt", "b.bin", "c.txt");
      await git(root, env, "commit", "-m", "add filtered files");

      await mkdir(join(root, ".git", "info"), { recursive: true });
      await writeFile(join(root, ".git", "info", "attributes"), "a.txt filter=evil=1\n", "utf8");
      const branchCfg = join(markerDir, "branch.gitconfig");
      await writeFile(
        branchCfg,
        `[filter "onbranch"]\n\tclean = touch ${JSON.stringify(branchMarker)}; cat\n`,
        "utf8",
      );
      await git(root, env, "config", "filter.evil=1.clean", `touch ${JSON.stringify(cleanMarker)}; cat`);
      await git(root, env, "config", "filter.evil=1.required", "true");
      await git(root, env, "config", "filter.My.Proc.process", `touch ${JSON.stringify(procMarker)}; cat`);
      await git(root, env, "config", "includeIf.onbranch:main.path", branchCfg);

      // Verify fixture genuinely binds `c.txt` -> `filter.onbranch.clean` before testing suppression (S19)
      expect(await git(root, env, "check-attr", "filter", "c.txt")).toContain("onbranch");
      expect(await git(root, env, "config", "--get", "filter.onbranch.clean")).toContain(branchMarker);

      // Same-size edits force Git content comparison during status
      await writeFile(join(root, "a.txt"), "AAAA\n", "utf8");
      await writeFile(join(root, "b.bin"), "BBBB\n", "utf8");
      await writeFile(join(root, "c.txt"), "CCCC\n", "utf8");

      await git(root, env, "remote", "set-url", "origin", "https://alice:secret_pat_123@github.com/octocat/hello-world.git");
      await git(root, env, "remote", "add", "tokenonly", "https://ghp_onlytoken@github.com/octocat/hello-world.git");
      await git(root, env, "remote", "add", "sshpw", "ssh://git:sshpass@github.com/octocat/hello-world.git");
      await git(root, env, "remote", "add", "helper", "https::https://user:helper_secret@github.com/octocat/hello-world.git");
      await git(root, env, "remote", "add", "sshAlias", "github-work:owner/repo.git");
      await git(root, env, "remote", "add", "relBare", "sibling-bare.git");
      await git(root, env, "remote", "add", "badHelperPayload", "https::opaque:secret_payload");
      await git(root, env, "remote", "add", "exthelper", "ext::git-remote-custom https://user:ext_secret@example.com/repo");
      await git(root, env, "remote", "add", "opaque", "custom::opaque_secret");

      const harness = experimental_createHostEntryHarness(hostEntry);
      harnesses.push(harness);
      const info = await harness.experimental_call("inspectCheckout", { root });
      expect(info.isClean).toBe(false);
      expect(info.changedFiles).toEqual(expect.arrayContaining(["a.txt", "b.bin", "c.txt"]));
      await expect(access(cleanMarker)).rejects.toThrow();
      await expect(access(procMarker)).rejects.toThrow();
      await expect(access(branchMarker)).rejects.toThrow();

      expect(info.remotes).toEqual(
        expect.arrayContaining([
          { name: "origin", url: "https://github.com/octocat/hello-world.git", kind: "fetch" },
          { name: "tokenonly", url: "https://github.com/octocat/hello-world.git", kind: "fetch" },
          { name: "sshpw", url: "ssh://git@github.com/octocat/hello-world.git", kind: "fetch" },
          { name: "helper", url: "https::https://github.com/octocat/hello-world.git", kind: "fetch" },
          { name: "sshAlias", url: "github-work:owner/repo.git", kind: "fetch" },
          { name: "relBare", url: "sibling-bare.git", kind: "fetch" },
        ]),
      );
      expect(info.remotes.some((r) => r.name === "exthelper" || r.name === "opaque" || r.name === "badHelperPayload")).toBe(false);
      const serialized = JSON.stringify(info.remotes);
      expect(serialized).not.toContain("secret_pat_123");
      expect(serialized).not.toContain("ghp_onlytoken");
      expect(serialized).not.toContain("sshpass");
      expect(serialized).not.toContain("helper_secret");
      expect(serialized).not.toContain("secret_payload");
      expect(serialized).not.toContain("ext_secret");
      expect(serialized).not.toContain("opaque_secret");
    }

    // S16: .git/info/attributes overrides tracked .gitattributes inside scratch status without invoking filters
    {
      const { root, env } = await setupRepo();
      const markerDir = await mkdtemp(join(tmpdir(), "ship-s16-"));
      dirs.push(markerDir);
      const attrEvilMarker = join(markerDir, "attr_evil.hit");

      await writeFile(join(root, ".gitattributes"), "data.txt -text\n", "utf8");
      await writeFile(join(root, "data.txt"), Buffer.from("line1\r\nline2\r\n"));
      await git(root, env, "add", ".gitattributes", "data.txt");
      await git(root, env, "commit", "-m", "commit crlf data");

      await mkdir(join(root, ".git", "info"), { recursive: true });
      await writeFile(join(root, ".git", "info", "attributes"), "data.txt text filter=attr_evil\n", "utf8");
      await git(root, env, "config", "filter.attr_evil.clean", `touch ${JSON.stringify(attrEvilMarker)}; cat`);

      const info = await inspectCheckoutAt(root, env);
      expect(info.isClean).toBe(false);
      expect(info.changedFiles).toContain("data.txt");
      await expect(access(attrEvilMarker)).rejects.toThrow();
    }

    // S3: subdirectory passed to computePins, verifyPins, checkMergeSafe, and scanOutboundForLocalSecrets uses worktree root
    {
      const { root, env } = await setupRepo();
      const subDir = join(root, "src");
      await mkdir(subDir, { recursive: true });
      await writeFile(join(subDir, "mod.ts"), "export const m = 1;\n", "utf8");
      await git(root, env, "add", "src/mod.ts");
      await git(root, env, "commit", "-m", "add src/mod.ts");
      const rootSecret = ["root_env_secret_", "xyz999"].join("");
      await writeFile(join(root, ".env"), `TOP_KEY=${rootSecret}\n`, "utf8");

      const harness = experimental_createHostEntryHarness(hostEntry);
      harnesses.push(harness);

      const snap = await harness.experimental_call("computePins", { root: subDir });
      expect(snap.ok).toBe(true);
      await mkdir(join(root, ".claude"), { recursive: true });
      await writeFile(join(root, ".claude", "settings.json"), "{}\n", "utf8");
      const drift = await harness.experimental_call("verifyPins", { root: subDir, expectedPins: snap.pins });
      expect(drift.ok).toBe(false);
      expect(drift.driftedKey).toContain(".claude/settings.json");

      const secretRes = await harness.experimental_call("scanOutboundForLocalSecrets", {
        root: subDir,
        text: `leak ${rootSecret}`,
      });
      expect(secretRes).toEqual({ ok: false, matchedSource: "TOP_KEY in .env" });

      await git(root, env, "checkout", "-b", "feat/sub");
      await writeFile(join(subDir, "mod.ts"), "export const m = 2;\n", "utf8");
      await git(root, env, "add", "src/mod.ts");
      await git(root, env, "commit", "-m", "feat edit");
      const mergeRes = await harness.experimental_call("checkMergeSafe", {
        root: subDir,
        targetRef: "main",
        mode: "base",
      });
      expect(mergeRes.safe).toBe(true);
    }

    // S5: submodule with ignore=all + internal filter/fsmonitor is still inspected callback-free
    {
      const { root, env } = await setupRepo();
      const subOrigin = await mkdtemp(join(tmpdir(), "ship-sub-origin-"));
      const markerDir = await mkdtemp(join(tmpdir(), "ship-sub-markers-"));
      dirs.push(subOrigin, markerDir);
      const subCleanMarker = join(markerDir, "subclean.hit");
      const subFsmMarker = join(markerDir, "subfsm.hit");

      await git(subOrigin, env, "init", "-b", "main");
      await git(subOrigin, env, "config", "user.name", "Sub");
      await git(subOrigin, env, "config", "user.email", "sub@example.com");
      await writeFile(join(subOrigin, "s.txt"), "abcd\n", "utf8");
      await git(subOrigin, env, "add", "s.txt");
      await git(subOrigin, env, "commit", "-m", "sub init");

      await execFileAsync("git", ["-c", "protocol.file.allow=always", "submodule", "add", "-q", subOrigin, "submod"], {
        cwd: root,
        env,
      });
      await git(root, env, "config", "-f", ".gitmodules", "submodule.submod.ignore", "all");
      await git(root, env, "config", "submodule.submod.ignore", "all");
      await git(root, env, "add", ".gitmodules");
      await git(root, env, "commit", "-m", "add ignored submodule");

      const subDir = join(root, "submod");
      const subInfoDir = join(root, ".git", "modules", "submod", "info");
      await mkdir(subInfoDir, { recursive: true });
      await writeFile(join(subInfoDir, "attributes"), "*.txt filter=subevil\n", "utf8");
      await git(subDir, env, "config", "filter.subevil.clean", `touch ${JSON.stringify(subCleanMarker)}; cat`);
      await git(subDir, env, "config", "core.fsmonitor", `touch ${JSON.stringify(subFsmMarker)}`);

      const harness = experimental_createHostEntryHarness(hostEntry);
      harnesses.push(harness);
      const cleanSubInfo = await harness.experimental_call("inspectCheckout", { root });
      expect(cleanSubInfo.isClean).toBe(true);
      expect(cleanSubInfo.submodules).toEqual([]);

      await writeFile(join(subDir, "s.txt"), "WXYZ\n", "utf8");
      const dirtySubInfo = await harness.experimental_call("inspectCheckout", { root });
      expect(dirtySubInfo.isClean).toBe(false);
      expect(dirtySubInfo.changedFiles).toContain("submod");
      expect(dirtySubInfo.submodules).toContain("submod");
      await expect(access(subCleanMarker)).rejects.toThrow();
      await expect(access(subFsmMarker)).rejects.toThrow();
    }

    // S6: symlinked <root>/.git fails closed while linked git worktree (.git regular file) succeeds
    {
      const { root, env } = await setupRepo();
      const wtDir = await mkdtemp(join(tmpdir(), "ship-wt-"));
      dirs.push(wtDir);
      await git(root, env, "worktree", "add", "-q", "-b", "wt/branch", wtDir);

      const harness = experimental_createHostEntryHarness(hostEntry);
      harnesses.push(harness);
      const wtInfo = await harness.experimental_call("inspectCheckout", { root: wtDir });
      expect(wtInfo.gitDirLinkIssue).toBeNull();
      expect(wtInfo.branch).toBe("wt/branch");

      // S17: CRLF gitfile on Unix is accepted by Git and by Ship
      const { readFile: rf } = await import("node:fs/promises");
      const rawWtGitfile = await rf(join(wtDir, ".git"), "utf8");
      await writeFile(join(wtDir, ".git"), `${rawWtGitfile.replace(/[\r\n]+$/u, "")}\r\n`, "utf8");
      const wtCrlfInfo = await harness.experimental_call("inspectCheckout", { root: wtDir });
      expect(wtCrlfInfo.gitDirLinkIssue).toBeNull();
      expect(wtCrlfInfo.branch).toBe("wt/branch");

      // S6c: symlinked .git/commondir on directory-form .git fails closed
      const dirCommonRepo = await setupRepo();
      const commonTargetFile = join(dirCommonRepo.root, "commondir-target");
      await writeFile(commonTargetFile, ".\n", "utf8");
      const commonSym = join(dirCommonRepo.root, ".git", "commondir");
      await symlink(commonTargetFile, commonSym);
      const dirCommonInfo = await inspectCheckoutAt(dirCommonRepo.root, dirCommonRepo.env);
      expect(dirCommonInfo.gitDirLinkIssue).toBe(commonSym);
      expect(dirCommonInfo.isClean).toBe(false);

      const symRepo = await mkdtemp(join(tmpdir(), "ship-sym-dotgit-"));
      const movedGit = await mkdtemp(join(tmpdir(), "ship-moved-git-"));
      dirs.push(symRepo, movedGit);
      await rm(movedGit, { recursive: true, force: true });
      await git(symRepo, isolatedGitEnv(symRepo), "init", "-b", "main");
      const origGitDir = join(symRepo, ".git");
      const targetGitDir = movedGit;
      const { rename } = await import("node:fs/promises");
      await rename(origGitDir, targetGitDir);
      await symlink(targetGitDir, origGitDir);

      const symInfo = await harness.experimental_call("inspectCheckout", { root: symRepo });
      expect(symInfo.gitDirLinkIssue).toBe(origGitDir);
      expect(symInfo.isClean).toBe(false);

      // S6b: linked worktree gitfile pointing to a symlinked metadata directory fails before status
      const linkWt = await mkdtemp(join(tmpdir(), "ship-gitfile-sym-"));
      dirs.push(linkWt);
      const wtSymTarget = join(linkWt, "sym-meta");
      const wtMetaDir = join(root, ".git", "worktrees", basename(wtDir));
      await symlink(wtMetaDir, wtSymTarget);
      const fakeWtDir = join(linkWt, "checkout");
      await mkdir(fakeWtDir, { recursive: true });
      await writeFile(join(fakeWtDir, ".git"), `gitdir: ${wtSymTarget}\n`, "utf8");
      const fakeWtInfo = await harness.experimental_call("inspectCheckout", { root: fakeWtDir });
      expect(fakeWtInfo.gitDirLinkIssue).toBe(wtSymTarget);
      expect(fakeWtInfo.isClean).toBe(false);
    }

    // S9 + S10: unborn branch, branch literally named "(detached)", trailing whitespace & Unix trailing CR
    {
      const baseTmp = await mkdtemp(join(tmpdir(), "ship-trailing-"));
      dirs.push(baseTmp);
      const spacedRoot = join(baseTmp, "repo space ");
      await mkdir(spacedRoot, { recursive: true });
      const env = isolatedGitEnv(baseTmp);
      await git(spacedRoot, env, "init", "-b", "main");
      const info = await inspectCheckoutAt(spacedRoot, env);
      expect(info.root).toBe(spacedRoot);
      expect(info.branch).toBe("main");
      expect(info.isDetached).toBe(false);
      expect(info.headSha).toBeNull();
      expect(info.isClean).toBe(true);

      if (process.platform !== "win32") {
        const crRoot = join(baseTmp, "repo-cr\r");
        await mkdir(crRoot, { recursive: true });
        await git(crRoot, env, "init", "-b", "(detached)");
        const crUnborn = await inspectCheckoutAt(crRoot, env);
        expect(crUnborn.root).toBe(crRoot);
        expect(crUnborn.branch).toBe("(detached)");
        expect(crUnborn.isDetached).toBe(false);

        await git(crRoot, env, "config", "user.name", "T");
        await git(crRoot, env, "config", "user.email", "t@t");
        await writeFile(join(crRoot, "f.txt"), "1\n", "utf8");
        await git(crRoot, env, "add", "f.txt");
        const sha = await git(crRoot, env, "commit", "-m", "init").then(() => git(crRoot, env, "rev-parse", "HEAD"));
        const crCommitted = await inspectCheckoutAt(crRoot, env);
        expect(crCommitted.branch).toBe("(detached)");
        expect(crCommitted.isDetached).toBe(false);
        expect(crCommitted.headSha).toBe(sha);

        await git(crRoot, env, "checkout", "--detach", sha);
        const crDetached = await inspectCheckoutAt(crRoot, env);
        expect(crDetached.branch).toBeNull();
        expect(crDetached.isDetached).toBe(true);
      }
    }

    // S13: streaming gitlink discovery handles >10 MiB clean index & HEAD tree without buffer overflow
    {
      const big = await mkdtemp(join(tmpdir(), "ship-big-index-"));
      dirs.push(big);
      const env = isolatedGitEnv(big);
      await git(big, env, "init", "-b", "main");
      await git(big, env, "config", "user.name", "Big");
      await git(big, env, "config", "user.email", "big@example.com");
      const emptyBlobRes = spawnSync("git", ["hash-object", "-w", "--stdin"], {
        cwd: big,
        env,
        input: "",
        encoding: "utf8",
      });
      expect(emptyBlobRes.status).toBe(0);
      const blobSha = emptyBlobRes.stdout.trim();
      const pad = "a".repeat(200);
      const entries = Array.from({ length: 45_000 }, (_, i) => `100644 ${blobSha}\t${pad}/f${String(i).padStart(5, "0")}\n`).join("");
      const updRes = spawnSync("git", ["update-index", "--index-info"], {
        cwd: big,
        env,
        input: entries,
        encoding: "utf8",
      });
      expect(updRes.status).toBe(0);
      const treeSha = await git(big, env, "write-tree");
      const commitSha = await git(big, env, "commit-tree", treeSha, "-m", "big");
      await git(big, env, "update-ref", "HEAD", commitSha);
      await git(big, env, "config", "core.sparseCheckout", "true");
      await mkdir(join(big, ".git", "info"), { recursive: true });
      await writeFile(join(big, ".git", "info", "sparse-checkout"), "!/\n", "utf8");
      await git(big, env, "read-tree", "-mu", "HEAD");

      const bigInfo = await inspectCheckoutAt(big, env);
      expect(bigInfo.isClean).toBe(true);
      expect(bigInfo.changedFiles).toEqual([]);
      expect(bigInfo.submodules).toEqual([]);
    }

    // S14: SHA-256 repository and submodule object IDs
    {
      const s256Root = await mkdtemp(join(tmpdir(), "ship-sha256-"));
      const s256SubOrigin = await mkdtemp(join(tmpdir(), "ship-sha256-sub-"));
      dirs.push(s256Root, s256SubOrigin);
      const env = isolatedGitEnv(s256Root);

      for (const dir of [s256Root, s256SubOrigin]) {
        await git(dir, env, "init", "--object-format=sha256", "-b", "main");
        await git(dir, env, "config", "user.name", "Sha256");
        await git(dir, env, "config", "user.email", "s256@example.com");
      }
      await writeFile(join(s256SubOrigin, "s.txt"), "sub\n", "utf8");
      await git(s256SubOrigin, env, "add", "s.txt");
      await git(s256SubOrigin, env, "commit", "-m", "sub");

      await writeFile(join(s256Root, "main.txt"), "root\n", "utf8");
      await git(s256Root, env, "add", "main.txt");
      await git(s256Root, env, "commit", "-m", "root");
      await execFileAsync("git", ["-c", "protocol.file.allow=always", "submodule", "add", "-q", s256SubOrigin, "submod"], {
        cwd: s256Root,
        env,
      });
      await git(s256Root, env, "commit", "-m", "add sha256 submod");
      const expectedSha256 = await git(s256Root, env, "rev-parse", "HEAD");
      expect(expectedSha256).toMatch(/^[0-9a-f]{64}$/u);

      const clean256 = await inspectCheckoutAt(s256Root, env);
      expect(clean256.headSha).toBe(expectedSha256);
      expect(clean256.branch).toBe("main");
      expect(clean256.isClean).toBe(true);

      await writeFile(join(s256Root, "main.txt"), "dirty\n", "utf8");
      await writeFile(join(s256Root, "submod", "s.txt"), "dirty-sub\n", "utf8");
      const dirty256 = await inspectCheckoutAt(s256Root, env);
      expect(dirty256.isClean).toBe(false);
      expect(dirty256.changedFiles).toEqual(expect.arrayContaining(["main.txt", "submod"]));
      expect(dirty256.submodules).toContain("submod");
    }
  });

  it("preserves exact 'gitdir: ' prefix leading whitespace when validating gitfile targets (S6)", async () => {
    const base = await mkdtemp(join(tmpdir(), "ship-gitdir-space-"));
    dirs.push(base);
    const env = isolatedGitEnv(base);
    const seed = join(base, "seed");
    await mkdir(seed, { recursive: true });
    await git(seed, env, "init", "-b", "main");

    const wt = join(base, "wt");
    await mkdir(wt, { recursive: true });
    await mkdir(join(wt, "metadata"), { recursive: true });
    await symlink(join(seed, ".git"), join(wt, " metadata"));
    await writeFile(join(wt, ".git"), "gitdir:  metadata\n", "utf8");

    const info = await inspectCheckoutAt(wt, env);
    expect(info.gitDirLinkIssue).toBe(join(wt, " metadata"));
    expect(info.isClean).toBe(false);
  });

  it("preserves explicit local remote paths containing '@' while rejecting invalid helper combinations (S18)", async () => {
    const { root, env } = await setupRepo();
    await git(root, env, "remote", "add", "local-at", "./mirror@stable.git");
    await git(root, env, "remote", "add", "file-helper-at", "file::./mirror@stable.git");
    await git(root, env, "remote", "add", "bad-http-local", "http::/tmp/mirror@stable.git");

    const info = await inspectCheckoutAt(root, env);
    expect(info.remotes).toEqual(
      expect.arrayContaining([
        { name: "local-at", url: "./mirror@stable.git", kind: "fetch" },
        { name: "local-at", url: "./mirror@stable.git", kind: "push" },
        { name: "file-helper-at", url: "file::./mirror@stable.git", kind: "fetch" },
        { name: "file-helper-at", url: "file::./mirror@stable.git", kind: "push" },
      ]),
    );
    expect(info.remotes.some((r) => r.name === "bad-http-local")).toBe(false);
  });

  it("preserves valueless core.filemode booleans and literal CR characters in scratch git config (S20)", async () => {
    if (process.platform === "win32") return;

    const { root, env } = await setupRepo();
    const attrParent = await mkdtemp(join(tmpdir(), "ship-s20-"));
    dirs.push(attrParent);
    const crAttrFile = join(attrParent, "attr-\r.txt");
    await writeFile(crAttrFile, "*.txt text\n", "utf8");
    await git(root, env, "config", "core.attributesFile", crAttrFile);

    const cfgPath = join(root, ".git", "config");
    const cfgRaw = await readFile(cfgPath, "utf8");
    const stripped = cfgRaw
      .split("\n")
      .filter((line) => !/^\s*filemode\s*=/u.test(line))
      .join("\n");
    await writeFile(cfgPath, `${stripped.trimEnd()}\n[core]\n\tfilemode\n`, "utf8");

    const cleanInfo = await inspectCheckoutAt(root, env);
    expect(cleanInfo.isClean).toBe(true);
    expect(cleanInfo.changedFiles).toEqual([]);

    await chmod(join(root, "index.ts"), 0o755);
    const dirtyInfo = await inspectCheckoutAt(root, env);
    expect(dirtyInfo.isClean).toBe(false);
    expect(dirtyInfo.changedFiles).toContain("index.ts");
  });

  it("preserves own __proto__ keys in safeStringRecordSchema on computePins and verifyPins over hostContract harness", async () => {
    const parsed = safeStringRecordSchema.parse(JSON.parse('{"__proto__":"pin-val","a":"b"}'));
    expect(Object.hasOwn(parsed, "__proto__")).toBe(true);
    expect(parsed["__proto__"]).toBe("pin-val");
    expect(parsed.a).toBe("b");
    expect(Object.getPrototypeOf(parsed)).toBe(Object.prototype);

    expect(safeStringRecordSchema.safeParse(null).success).toBe(false);
    expect(safeStringRecordSchema.safeParse(["a"]).success).toBe(false);
    expect(safeStringRecordSchema.safeParse({ a: 1 }).success).toBe(false);
    const symObj: Record<string | symbol, string> = { [Symbol("s")]: "v" };
    expect(safeStringRecordSchema.safeParse(symObj).success).toBe(false);

    const { root } = await setupRepo();
    const harness = experimental_createHostEntryHarness(hostEntry);
    harnesses.push(harness);

    const pinsRes = await harness.experimental_call("computePins", { root });
    expect(pinsRes.ok).toBe(true);
    const okVerify = await harness.experimental_call("verifyPins", {
      root,
      expectedPins: JSON.parse(JSON.stringify(pinsRes.pins)),
    });
    expect(okVerify).toEqual({ ok: true, driftedKey: null, reason: null });

    const withProto = JSON.parse(JSON.stringify(pinsRes.pins)) as Record<string, string>;
    Object.defineProperty(withProto, "__proto__", {
      value: "custom-pin",
      enumerable: true,
      writable: true,
      configurable: true,
    });
    const driftVerify = await harness.experimental_call("verifyPins", {
      root,
      expectedPins: withProto,
    });
    expect(driftVerify.ok).toBe(false);
    expect(driftVerify.driftedKey).toBe("__proto__");
  });
});
