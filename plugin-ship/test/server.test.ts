import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { experimental_createHostEntryHarness } from "@get-bb/plugin-sdk/testing/host";
import hostEntry from "../host.js";
import shipPlugin from "../server.js";

const execFileAsync = promisify(execFile);
const fakeHosts: ReturnType<typeof createFakePluginHost>[] = [];
const hostHarnesses: ReturnType<typeof experimental_createHostEntryHarness>[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  for (const h of fakeHosts.splice(0)) await h.harness.dispose();
  for (const h of hostHarnesses.splice(0)) await h.experimental_dispose();
  for (const d of tempDirs.splice(0)) await rm(d, { recursive: true, force: true });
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

describe("ship server plugin", () => {
  it("registers settings, SQLite schema, RPC, and CLI without exposing botToken", async () => {
    const fakeToken = ["github_pat_", "fake_secret_token_1234567890"].join("");
    const host = createFakePluginHost({
      pluginId: "ship",
      settings: {
        botLogin: "cloudroom-ship-bot",
        botToken: fakeToken,
      },
    });
    fakeHosts.push(host);
    await shipPlugin(host.bb);

    expect([...host.harness.inspection.registrations.rpcMethods].sort()).toEqual([
      "listAudit",
      "listRepos",
      "listWatches",
      "status",
      "upsertRepo",
    ]);

    const status = (await host.harness.callRpc("status", {})) as Record<string, unknown>;
    expect(status).toEqual({
      pluginVersion: "0.1.0",
      botConfigured: true,
      botLogin: "cloudroom-ship-bot",
      defaultReviewMode: "triad",
      defaultReviewEffort: "high",
      pollIntervalSeconds: 120,
      watchMaxDays: 7,
      defaultMaxPushesPerCause: 3,
      repoCount: 0,
      activeWatchCount: 0,
    });
    expect(JSON.stringify(status)).not.toContain(fakeToken);

    const cliStatus = await host.harness.runCli(["status", "--json"]);
    expect(cliStatus.exitCode).toBe(0);
    expect(cliStatus.stdout).not.toContain(fakeToken);
    expect(JSON.parse(cliStatus.stdout)).toMatchObject({ botConfigured: true, defaultReviewMode: "triad" });
  });

  it("persists repository configs across CLI and RPC, validates slugs/options, and records audit logs", async () => {
    const host = createFakePluginHost({ pluginId: "ship" });
    fakeHosts.push(host);
    await shipPlugin(host.bb);

    const setRes = await host.harness.runCli([
      "repos",
      "set",
      "danielcor/cloudroom-plugins",
      "--review-mode",
      "sol-loop",
      "--effort",
      "max",
      "--auto-steward",
      "auto",
      "--approvals",
      "enforce",
      "--max-pushes",
      "5",
      "--json",
    ]);
    expect(setRes.exitCode).toBe(0);
    expect(JSON.parse(setRes.stdout)).toMatchObject({
      repo: "danielcor/cloudroom-plugins",
      reviewMode: "sol-loop",
      reviewEffort: "max",
      autoSteward: "auto",
      approvalsMode: "enforce",
      maxPushesPerCause: 5,
    });

    const listRes = await host.harness.runCli(["repos", "list"]);
    expect(listRes.exitCode).toBe(0);
    expect(listRes.stdout).toContain("danielcor/cloudroom-plugins");
    expect(listRes.stdout).toContain("review=sol-loop:max");

    const badSlug = await host.harness.runCli(["repos", "set", "not-a-slug"]);
    expect(badSlug.exitCode).not.toBe(0);

    const conflictFlags = await host.harness.runCli([
      "repos",
      "set",
      "danielcor/cloudroom-plugins",
      "--enabled",
      "--disabled",
    ]);
    expect(conflictFlags.exitCode).not.toBe(0);

    const audit = (await host.harness.callRpc("listAudit", {})) as Array<{ action: string }>;
    expect(audit[0]?.action).toBe("repo.set");
  });

  it("bridges room-cli ship safety-check to hostEntry and rejects unknown explicit hosts", async () => {
    const repoDir = await mkdtemp(join(tmpdir(), "ship-srv-"));
    tempDirs.push(repoDir);
    const env = isolatedGitEnv(repoDir);
    await git(repoDir, env, "init", "-b", "main");
    await git(repoDir, env, "config", "user.name", "Test Author");
    await git(repoDir, env, "config", "user.email", "test@example.com");
    await writeFile(join(repoDir, "src.ts"), "export const ok = true;\n", "utf8");
    await git(repoDir, env, "add", "src.ts");
    await git(repoDir, env, "commit", "-m", "init");
    await writeFile(join(repoDir, ".env"), "SECRET=abc123456\n", "utf8");
    await writeFile(join(repoDir, "CLAUDE.md"), "# rules\n", "utf8");

    const hostWorker = experimental_createHostEntryHarness(hostEntry);
    hostHarnesses.push(hostWorker);

    const host = createFakePluginHost({
      pluginId: "ship",
      sdk: {
        hosts: {
          list: async () => [{ id: "host_aipc", name: "aipc-ubuntu" }] as never,
        },
        projects: {
          get: async () =>
            ({
              id: "proj_1",
              name: "demo",
              kind: "standard",
              sources: [{ id: "src_1", projectId: "proj_1", hostId: "host_aipc", path: repoDir, isDefault: true }],
            }) as never,
        },
      },
      experimental_callHostRpc: ({ method, input, signal }) =>
        hostWorker.experimental_call(method as never, input as never, { signal }),
    });
    fakeHosts.push(host);
    await shipPlugin(host.bb);

    const check = await host.harness.runCli(["safety-check", "--json"], { projectId: "proj_1" });
    expect(check.exitCode).toBe(0);
    const parsed = JSON.parse(check.stdout);
    expect(parsed.hostId).toBe("host_aipc");
    expect(parsed.neverEditFiles).toEqual(expect.arrayContaining([".env", "CLAUDE.md"]));
    expect(parsed.secretFiles).toContain(".env");
    expect(parsed.pinsOk).toBe(true);
    expect(parsed.pinCount).toBeGreaterThan(0);

    const unknownHostRes = await host.harness.runCli(["safety-check", "--host", "missing-host"], {
      projectId: "proj_1",
    });
    expect(unknownHostRes.exitCode).not.toBe(0);
    expect(`${unknownHostRes.stdout}\n${unknownHostRes.stderr}`).toContain("Unknown Cloudroom host");
  });

  it("enforces host/path pairing (S4), atomic repo/audit transactions (S7), case-insensitive repo slugs (S8), trailing spaces (S10), and stripped remote creds in CLI JSON (S2)", async () => {
    const baseTmp = await mkdtemp(join(tmpdir(), "ship-srv-edge-"));
    tempDirs.push(baseTmp);
    const repoA = join(baseTmp, "repo-a");
    const repoB = join(baseTmp, "repo-b space ");
    await mkdir(repoA, { recursive: true });
    await mkdir(repoB, { recursive: true });

    const envA = isolatedGitEnv(repoA);
    await git(repoA, envA, "init", "-b", "main");
    await git(repoA, envA, "config", "user.name", "Test");
    await git(repoA, envA, "config", "user.email", "t@example.com");
    await git(repoA, envA, "remote", "add", "origin", "https://bot:tok_secret_xyz@github.com/danielcor/repo-a.git");
    await writeFile(join(repoA, "a.ts"), "export const a = 1;\n", "utf8");
    await git(repoA, envA, "add", "a.ts");
    await git(repoA, envA, "commit", "-m", "init a");

    const envB = isolatedGitEnv(repoB);
    await git(repoB, envB, "init", "-b", "main");
    await git(repoB, envB, "config", "user.name", "Test");
    await git(repoB, envB, "config", "user.email", "t@example.com");
    await writeFile(join(repoB, "b.ts"), "export const b = 1;\n", "utf8");
    await git(repoB, envB, "add", "b.ts");
    await git(repoB, envB, "commit", "-m", "init b");

    const hostWorker = experimental_createHostEntryHarness(hostEntry);
    hostHarnesses.push(hostWorker);
    const calledOn: Array<{ hostId?: string; method: string; root: string }> = [];

    const host = createFakePluginHost({
      pluginId: "ship",
      sdk: {
        hosts: {
          list: async () =>
            [
              { id: "host_a", name: "alpha" },
              { id: "host_b", name: "beta" },
            ] as never,
        },
        projects: {
          get: async ({ projectId }: { projectId: string }) => {
            if (projectId === "proj_only_a") {
              return {
                id: "proj_only_a",
                name: "only-a",
                kind: "standard",
                sources: [{ id: "src_a", projectId, hostId: "host_a", path: repoA, isDefault: true }],
              } as never;
            }
            return {
              id: "proj_both",
              name: "both",
              kind: "standard",
              sources: [
                { id: "src_a", projectId, hostId: "host_a", path: repoA, isDefault: true },
                { id: "src_b", projectId, hostId: "host_b", path: repoB, isDefault: false },
              ],
            } as never;
          },
        },
      },
      experimental_callHostRpc: ({ method, input, hostId, signal }) => {
        const rootArg = (input as { root: string }).root;
        calledOn.push({ hostId, method, root: rootArg });
        return hostWorker.experimental_call(method as never, input as never, { signal });
      },
    });
    fakeHosts.push(host);
    await shipPlugin(host.bb);

    // S2: CLI JSON strips credentials from remote URLs
    const checkA = await host.harness.runCli(["safety-check", "--json"], { projectId: "proj_only_a" });
    expect(checkA.exitCode).toBe(0);
    expect(checkA.stdout).not.toContain("tok_secret_xyz");
    expect(checkA.stdout).toContain("https://github.com/danielcor/repo-a.git");

    // S4: --host host_b on proj_only_a (even with cwd) refuses without pairing host_a's path
    const beforeCalls = calledOn.length;
    const mismatchRes = await host.harness.runCli(["safety-check", "--host", "host_b"], {
      projectId: "proj_only_a",
      cwd: repoA,
    });
    expect(mismatchRes.exitCode).not.toBe(0);
    expect(calledOn.length).toBe(beforeCalls);

    // S4 + S10: --host host_b on proj_both selects host_b's path preserving trailing space
    const pairedRes = await host.harness.runCli(["safety-check", "--host", "host_b", "--json"], {
      projectId: "proj_both",
    });
    expect(pairedRes.exitCode).toBe(0);
    expect(JSON.parse(pairedRes.stdout).inspection.root).toBe(repoB);

    // S10: explicit --path ending in whitespace is preserved verbatim
    const explicitPathRes = await host.harness.runCli(["safety-check", "--host", "host_b", "--path", repoB, "--json"]);
    expect(explicitPathRes.exitCode).toBe(0);
    expect(JSON.parse(explicitPathRes.stdout).inspection.root).toBe(repoB);

    // S8: repo slug normalization across CLI + RPC avoids duplicate casing rows
    const disabledRes = await host.harness.runCli(["repos", "set", "Example/Repo", "--disabled", "--json"]);
    expect(disabledRes.exitCode).toBe(0);
    expect(JSON.parse(disabledRes.stdout)).toMatchObject({ repo: "example/repo", enabled: false });

    const rpcUpdated = (await host.harness.callRpc("upsertRepo", {
      repo: "example/repo",
      reviewMode: "sol-loop",
    })) as { repo: string; enabled: boolean; reviewMode: string };
    expect(rpcUpdated).toMatchObject({ repo: "example/repo", enabled: false, reviewMode: "sol-loop" });
    const allRepos = (await host.harness.callRpc("listRepos", {})) as Array<{ repo: string }>;
    expect(allRepos.map((r) => r.repo)).toEqual(["example/repo"]);

    // S7: audit failure rolls back repo upsert atomically in both RPC and CLI
    const rawDb = host.bb.storage.database();
    rawDb.exec("CREATE TRIGGER fail_audit BEFORE INSERT ON audit_log BEGIN SELECT RAISE(ABORT, 'audit blocked'); END;");
    await expect(host.harness.callRpc("upsertRepo", { repo: "atomic/FailRpc", enabled: false })).rejects.toThrow();
    const cliFailRes = await host.harness.runCli(["repos", "set", "atomic/FailCli", "--disabled"]);
    expect(cliFailRes.exitCode).not.toBe(0);
    const reposAfterRollback = (await host.harness.callRpc("listRepos", {})) as Array<{ repo: string }>;
    expect(reposAfterRollback.map((r) => r.repo)).toEqual(["example/repo"]);

    rawDb.exec("DROP TRIGGER fail_audit;");
  });

  it("preserves feature-worktree cwd when tied to a host and rejects ambiguous multi-host cwd (S12)", async () => {
    const baseTmp = await mkdtemp(join(tmpdir(), "ship-s12-"));
    tempDirs.push(baseTmp);
    const repoA = join(baseTmp, "main-a");
    const wtA = join(baseTmp, "feat-wt-a");
    const repoB = join(baseTmp, "main-b");
    await mkdir(repoA, { recursive: true });
    await mkdir(repoB, { recursive: true });

    const env = isolatedGitEnv(baseTmp);
    await git(repoA, env, "init", "-b", "main");
    await git(repoA, env, "config", "user.name", "T");
    await git(repoA, env, "config", "user.email", "t@t");
    await writeFile(join(repoA, "a.ts"), "export const a = 1;\n", "utf8");
    await git(repoA, env, "add", "a.ts");
    await git(repoA, env, "commit", "-m", "init a");
    await git(repoA, env, "worktree", "add", "-q", "-b", "feat/wt", wtA);

    await git(repoB, env, "init", "-b", "main");
    await git(repoB, env, "config", "user.name", "T");
    await git(repoB, env, "config", "user.email", "t@t");
    await writeFile(join(repoB, "b.ts"), "export const b = 1;\n", "utf8");
    await git(repoB, env, "add", "b.ts");
    await git(repoB, env, "commit", "-m", "init b");

    const hostWorker = experimental_createHostEntryHarness(hostEntry);
    hostHarnesses.push(hostWorker);

    // 1. Single host: cwd feature worktree takes precedence over proj_a default source
    {
      const host = createFakePluginHost({
        pluginId: "ship",
        sdk: {
          hosts: { list: async () => [{ id: "host_a", name: "alpha" }] as never },
          projects: {
            get: async () =>
              ({
                id: "proj_a",
                name: "a",
                kind: "standard",
                sources: [{ id: "src_a", projectId: "proj_a", hostId: "host_a", path: repoA, isDefault: true }],
              }) as never,
          },
        },
        experimental_callHostRpc: ({ method, input, signal }) =>
          hostWorker.experimental_call(method as never, input as never, { signal }),
      });
      fakeHosts.push(host);
      await shipPlugin(host.bb);

      const res = await host.harness.runCli(["safety-check", "--json"], { projectId: "proj_a", cwd: wtA });
      expect(res.exitCode).toBe(0);
      const parsed = JSON.parse(res.stdout);
      expect(parsed.hostId).toBe("host_a");
      expect(parsed.inspection.root).toBe(wtA);
      expect(parsed.inspection.branch).toBe("feat/wt");
    }

    // 2. Multi-host: thread env ties cwd to host_a; without thread env, ambiguous cwd refuses instead of falling back to repoA
    {
      let rpcCalled = false;
      const host = createFakePluginHost({
        pluginId: "ship",
        sdk: {
          hosts: {
            list: async () =>
              [
                { id: "host_a", name: "alpha" },
                { id: "host_b", name: "beta" },
              ] as never,
          },
          threads: {
            get: async () =>
              ({ id: "thr_1", projectId: "proj_both", environmentId: "env_a" }) as never,
          },
          environments: {
            get: async () => ({ id: "env_a", hostId: "host_a", path: repoA }) as never,
          },
          projects: {
            get: async () =>
              ({
                id: "proj_both",
                name: "both",
                kind: "standard",
                sources: [
                  { id: "src_a", projectId: "proj_both", hostId: "host_a", path: repoA, isDefault: true },
                  { id: "src_b", projectId: "proj_both", hostId: "host_b", path: repoB, isDefault: false },
                ],
              }) as never,
          },
        },
        experimental_callHostRpc: ({ method, input, signal }) => {
          rpcCalled = true;
          return hostWorker.experimental_call(method as never, input as never, { signal });
        },
      });
      fakeHosts.push(host);
      await shipPlugin(host.bb);

      const tiedRes = await host.harness.runCli(["safety-check", "--json"], {
        projectId: "proj_both",
        threadId: "thr_1",
        cwd: wtA,
      });
      expect(tiedRes.exitCode).toBe(0);
      expect(JSON.parse(tiedRes.stdout).inspection.root).toBe(wtA);

      rpcCalled = false;
      const ambigRes = await host.harness.runCli(["safety-check", "--json"], {
        projectId: "proj_both",
        cwd: wtA,
      });
      expect(ambigRes.exitCode).not.toBe(0);
      expect(rpcCalled).toBe(false);

      // S12b: multi-host cwd matching host_a source prefix must NOT auto-route to host_a without thread env or --host
      const repoASub = join(repoA, "sub");
      await mkdir(repoASub, { recursive: true });
      rpcCalled = false;
      const prefixAmbigRes = await host.harness.runCli(["safety-check", "--json"], {
        projectId: "proj_both",
        cwd: repoASub,
      });
      expect(prefixAmbigRes.exitCode).not.toBe(0);
      expect(rpcCalled).toBe(false);
    }
  });
});
