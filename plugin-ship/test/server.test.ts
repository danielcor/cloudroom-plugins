import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { PluginCliError } from "@get-bb/plugin-sdk";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { experimental_createHostEntryHarness } from "@get-bb/plugin-sdk/testing/host";
import hostEntry, { inspectPublishContextAt, publishChangesAt } from "../host.js";
import shipPlugin, { createShipPlugin, validatePublishCliOptions, type ShipPluginDeps } from "../server.js";
import {
  inspectPublishContextInputSchema,
  inspectPublishContextOutputSchema,
  publishChangesInputSchema,
  publishChangesOutputSchema,
} from "../src/contract.js";
import { defaultAuthorGitExec, type GhExec } from "../src/github/client.js";
import type { ExecResult } from "../src/safety/git-exec.js";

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

async function setupPublishCliHarness(opts: { pluginDeps?: ShipPluginDeps } = {}) {
  const baseTmp = await mkdtemp(join(tmpdir(), "ship-pub-cli-"));
  tempDirs.push(baseTmp);
  const bare = join(baseTmp, "remote.git");
  const repoDir = join(baseTmp, "work");
  const env = isolatedGitEnv(baseTmp);

  await execFileAsync("git", ["init", "--bare", bare], { env });
  await execFileAsync("git", ["init", "-b", "main", repoDir], { env });
  await git(repoDir, env, "config", "user.name", "Cli Test");
  await git(repoDir, env, "config", "user.email", "cli@example.com");
  await git(repoDir, env, "remote", "add", "origin", "https://github.com/octocat/hello-world.git");
  await writeFile(join(repoDir, "init.ts"), "export const i = 1;\n", "utf8");
  await git(repoDir, env, "add", "init.ts");
  await git(repoDir, env, "commit", "-m", "initial commit");
  await execFileAsync("git", ["push", bare, "main:main"], { cwd: repoDir, env });
  await git(repoDir, env, "update-ref", "refs/remotes/origin/main", await git(repoDir, env, "rev-parse", "HEAD"));

  let openPr: {
    number: number;
    url: string;
    title: string;
    draft: boolean;
    headRefName: string;
    headRefOid: string;
    baseRefName: string;
  } | null = null;
  let isPrivate = true;
  let ghMode: "ok" | "push_fail" | "pr_timeout_observable" | "timeout_throw" | "abort_throw" = "ok";
  let onVerifyPinsResolved: (() => void) | null = null;
  let onPublishChangesAbort: (() => void) | null = null;

  const mockGh: GhExec = async (_cwd, args) => {
    if (args[0] === "api" && args.includes("graphql")) {
      return {
        code: 0,
        stderr: "",
        stdout: JSON.stringify({
          data: {
            viewer: { login: "octocat" },
            repository: {
              nameWithOwner: "octocat/hello-world",
              isPrivate,
              isFork: false,
              viewerPermission: "WRITE",
              defaultBranchRef: { name: "main" },
              parent: null,
            },
          },
        }),
      };
    }
    if (args[0] === "api") {
      if (!openPr) return { code: 0, stdout: "[]", stderr: "" };
      return {
        code: 0,
        stderr: "",
        stdout: JSON.stringify([
          {
            number: openPr.number,
            html_url: openPr.url,
            title: openPr.title,
            state: "open",
            draft: openPr.draft,
            head: { ref: openPr.headRefName, sha: openPr.headRefOid, repo: { full_name: "octocat/hello-world" } },
            base: { ref: openPr.baseRefName },
            user: { login: "octocat" },
            labels: [],
          },
        ]),
      };
    }
    if (args[0] === "pr" && args[1] === "create") {
      if (ghMode === "pr_timeout_observable") {
        return { code: 1, stdout: "", stderr: "request timed out", errorCode: "ETIMEDOUT" };
      }
      return { code: 0, stdout: "https://github.com/octocat/hello-world/pull/55\n", stderr: "" };
    }
    if (args[0] === "pr" && args[1] === "view") {
      const sha = await git(repoDir, env, "rev-parse", "HEAD");
      const headBranch = await git(repoDir, env, "rev-parse", "--abbrev-ref", "HEAD");
      const prNum = ghMode === "pr_timeout_observable" ? 56 : 55;
      return {
        code: 0,
        stdout: JSON.stringify({
          number: prNum,
          url: `https://github.com/octocat/hello-world/pull/${prNum}`,
          state: "OPEN",
          headRefName: headBranch,
          baseRefName: "main",
          headRefOid: sha,
          isCrossRepository: false,
        }),
        stderr: "",
      };
    }
    return { code: 0, stdout: "{}", stderr: "" };
  };

  const bareAuthorGit = async (
    cwd: string,
    args: readonly string[],
    callEnv?: NodeJS.ProcessEnv,
  ): Promise<ExecResult> => {
    const subcmd = args[0] === "--git-dir" ? args[2] : args[0];
    if (ghMode === "push_fail" && subcmd === "push") {
      return { code: 1, stdout: "", stderr: "[remote rejected] protected branch" };
    }
    return defaultAuthorGitExec(
      cwd,
      args.map((a) => (a.startsWith("https://github.com/") ? bare : a)),
      callEnv,
    );
  };

  const hostWorker = experimental_createHostEntryHarness(hostEntry);
  hostHarnesses.push(hostWorker);

  const host = createFakePluginHost({
    pluginId: "ship",
    sdk: {
      hosts: {
        list: async () => [{ id: "host_1", name: "local-box" }] as never,
      },
      projects: {
        get: async () =>
          ({
            id: "proj_1",
            name: "hello-world",
            kind: "standard",
            sources: [{ id: "src_1", projectId: "proj_1", hostId: "host_1", path: repoDir, isDefault: true }],
          }) as never,
      },
    },
    experimental_callHostRpc: async ({ method, input, signal }) => {
      if (method === "inspectPublishContext") {
        const parsedIn = inspectPublishContextInputSchema.parse(input);
        const out = await inspectPublishContextAt(parsedIn, {
          execGh: mockGh,
          execAuthorGit: bareAuthorGit,
        });
        return inspectPublishContextOutputSchema.parse(out);
      }
      if (method === "publishChanges") {
        const parsedIn = publishChangesInputSchema.parse(input);
        if (ghMode === "timeout_throw") {
          const err = Object.assign(new Error("RPC timed out"), { code: "ETIMEDOUT" });
          return Promise.reject(err);
        }
        if (ghMode === "abort_throw") {
          onPublishChangesAbort?.();
          const err = Object.assign(new Error("Publish aborted in-flight"), { name: "AbortError" });
          return Promise.reject(err);
        }
        const out = await publishChangesAt(parsedIn, {
          execGh: mockGh,
          execAuthorGit: bareAuthorGit,
        });
        return publishChangesOutputSchema.parse(out);
      }
      const res = await hostWorker.experimental_call(method as never, input as never, { signal });
      if (method === "verifyPins" && onVerifyPinsResolved) {
        onVerifyPinsResolved();
      }
      return res;
    },
  });
  const pendingWaiters: Array<() => void> = [];
  const origRequestInput = host.bb.ui.requestInput.bind(host.bb.ui);
  host.bb.ui.requestInput = (req, reqOpts) => {
    const res = origRequestInput(req, reqOpts);
    while (pendingWaiters.length > 0) {
      pendingWaiters.shift()!();
    }
    return res;
  };

  fakeHosts.push(host);
  if (opts.pluginDeps) {
    await createShipPlugin(opts.pluginDeps)(host.bb);
  } else {
    await shipPlugin(host.bb);
  }

  return {
    repoDir,
    env,
    host,
    waitForNextInteraction: async (cliPromise: Promise<unknown>): Promise<string> => {
      const existing = host.harness.inspection.pendingInteractions[0];
      if (existing) return existing.id;
      let settledEarly = false;
      let earlyError: unknown = null;
      let notifyWaiter: (() => void) | null = null;
      const waitPromise = new Promise<void>((resolve) => {
        notifyWaiter = resolve;
        pendingWaiters.push(resolve);
      });
      try {
        await Promise.race([
          waitPromise,
          cliPromise.then(
            () => {
              settledEarly = true;
            },
            (err) => {
              settledEarly = true;
              earlyError = err;
            },
          ),
        ]);
      } finally {
        if (notifyWaiter) {
          const idx = pendingWaiters.indexOf(notifyWaiter);
          if (idx !== -1) pendingWaiters.splice(idx, 1);
        }
      }
      if (settledEarly) {
        if (earlyError !== null) throw earlyError;
        throw new Error("CLI command finished before requesting interactive confirmation");
      }
      const next = host.harness.inspection.pendingInteractions[0];
      if (!next) {
        throw new Error("requestInput was invoked without leaving a pending interaction");
      }
      return next.id;
    },
    setOpenPr: (next: typeof openPr) => {
      openPr = next;
    },
    setIsPrivate: (next: boolean) => {
      isPrivate = next;
    },
    setGhMode: (next: typeof ghMode) => {
      ghMode = next;
    },
    setOnVerifyPinsResolved: (cb: (() => void) | null) => {
      onVerifyPinsResolved = cb;
    },
    setOnPublishChangesAbort: (cb: (() => void) | null) => {
      onPublishChangesAbort = cb;
    },
  };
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
      "getWatch",
      "listApprovalRuns",
      "listAudit",
      "listRepos",
      "listReviewRuns",
      "listWatches",
      "pauseWatch",
      "resumeWatch",
      "status",
      "stopWatch",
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

    // S9: safety-check retains empty --host / --path fallback behavior
    const emptyOverridesRes = await host.harness.runCli(
      ["safety-check", "--host", "", "--path", "", "--json"],
      { projectId: "proj_1" },
    );
    expect(emptyOverridesRes.exitCode).toBe(0);
    expect(JSON.parse(emptyOverridesRes.stdout).hostId).toBe("host_aipc");
  }, 25_000);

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

  it("bridges room-cli ship publish through host RPCs, --dry-run, --confirm, --file, draft preservation, and failure/unknown outcomes", async () => {
    const { repoDir, env, host, setOpenPr, setIsPrivate, setGhMode } = await setupPublishCliHarness();
    await writeFile(join(repoDir, "a.ts"), "export const a = 1;\n", "utf8");
    await writeFile(join(repoDir, "b.ts"), "export const b = 2;\n", "utf8");

    // 0. Publish help text accurately reflects remote, branch, base, and draft defaults (S7)
    const helpRes = await host.harness.runCli(["publish", "--help"]);
    expect(helpRes.exitCode).toBe(0);
    expect(helpRes.stdout).toContain("defaults to origin, or the first GitHub/configured remote");
    expect(helpRes.stdout).toContain("existing open PR's base branch when updating it");
    expect(helpRes.stdout).toContain("preserves its current draft state");

    // 1. Invalid / blank / oversized options are rejected cleanly before host RPCs (S2, S5, S10, S11)
    const invalidCliCases: string[][] = [
      ["publish", "--remote", ""],
      ["publish", "--remote", "   "],
      ["publish", "--branch", ""],
      ["publish", "--base", ""],
      ["publish", "--path", ""],
      ["publish", "--host", ""],
      ["publish", "--host", "   "],
      ["publish", "--file", ""],
      ["publish", "--title", ""],
      ["publish", "--title", "   "],
      ["publish", "--title", "x".repeat(501)],
      ["publish", "--body", ""],
      ["publish", "--body", "   "],
      ["publish", "--body", "b".repeat(8001)],
      ["publish", "--body", "b".repeat(20_001)],
      ["publish", "--commit-message", ""],
      ["publish", "--commit-message", "c".repeat(8001)],
    ];
    for (const argv of invalidCliCases) {
      const badOpt = await host.harness.runCli(argv, { projectId: "proj_1" });
      expect(badOpt.exitCode).toBe(1);
    }
    expect(() => validatePublishCliOptions({ file: Array.from({ length: 50_000 }, () => "a.ts") })).not.toThrow();
    let countErr: unknown = null;
    try {
      validatePublishCliOptions({ file: Array.from({ length: 50_001 }, () => "a.ts") });
    } catch (err) {
      countErr = err;
    }
    expect(countErr).toBeInstanceOf(PluginCliError);
    expect((countErr as PluginCliError).code).toBe("invalid_option");
    expect((countErr as PluginCliError).message).toContain("50,000");
    expect(host.harness.inspection.experimental_hostRpcCalls).toHaveLength(0);

    // 1b. Threaded --dry-run on a public repo applies interactive preflight rules by default (interactiveConfirmEnabled defaults true)
    const threadedDry = await host.harness.runCli(["publish", "--dry-run", "--file", "a.ts"], {
      projectId: "proj_1",
      threadId: "thr_interactive",
    });
    expect(threadedDry.exitCode).toBe(0);
    expect(host.harness.inspection.pendingInteractions).toHaveLength(0);
    expect(host.harness.inspection.experimental_hostRpcCalls.some((c) => c.method === "publishChanges")).toBe(false);

    setIsPrivate(false);
    const threadedPublicDryOk = await host.harness.runCli(["publish", "--dry-run", "--file", "a.ts"], {
      projectId: "proj_1",
      threadId: "thr_interactive",
    });
    expect(threadedPublicDryOk.exitCode).toBe(0);
    expect(await git(repoDir, env, "status", "--porcelain")).toBe("?? a.ts\n?? b.ts");

    // Headless public dry-run without --allow-public-commit still blocks
    const headlessPublicDryBlocked = await host.harness.runCli(["publish", "--dry-run", "--file", "a.ts"], {
      projectId: "proj_1",
    });
    expect(headlessPublicDryBlocked.exitCode).toBe(1);
    expect(headlessPublicDryBlocked.stderr).toContain("[public_repo_auto_commit_refused]");
    setIsPrivate(true);

    const callsBeforePreAbort = host.harness.inspection.experimental_hostRpcCalls.length;

    // 1c. Already-aborted signal rejects cleanly before any host RPC (S1)
    const preAborted = new AbortController();
    preAborted.abort();
    const preAbortedRes = await host.harness.runCli(["publish", "--confirm", "--file", "a.ts"], {
      projectId: "proj_1",
      signal: preAborted.signal,
    });
    expect(preAbortedRes.exitCode).toBe(1);
    expect(preAbortedRes.stderr).toContain("Publish command cancelled");
    expect(host.harness.inspection.experimental_hostRpcCalls).toHaveLength(callsBeforePreAbort);

    // 2. Blocked preflight exits 1 (uninspected file path) and escapes control chars in plain text while preserving JSON (S16)
    const blockedRes = await host.harness.runCli(["publish", "--dry-run", "--file", "nonexistent.ts"], {
      projectId: "proj_1",
    });
    expect(blockedRes.exitCode).toBe(1);
    expect(blockedRes.stderr).toContain("[uninspected_file_path]");

    const controlPath = "bad\nfake-line\x1b[31m.ts";
    const blockedCtrlJson = await host.harness.runCli(["publish", "--dry-run", "--file", controlPath, "--json"], {
      projectId: "proj_1",
    });
    expect(blockedCtrlJson.exitCode).toBe(1);
    const blockedCtrlParsed = JSON.parse(blockedCtrlJson.stdout);
    expect(blockedCtrlParsed.preflight.blockers[0].paths).toEqual([controlPath]);
    expect(blockedCtrlParsed.preflight.blockers[0].message).toContain(controlPath);

    const blockedCtrlText = await host.harness.runCli(["publish", "--dry-run", "--file", controlPath], {
      projectId: "proj_1",
    });
    expect(blockedCtrlText.exitCode).toBe(1);
    const blockedLines = blockedCtrlText.stderr.trimEnd().split("\n");
    expect(blockedLines).toHaveLength(1 + blockedCtrlParsed.preflight.blockers.length);
    expect(blockedLines[0]).toBe("Preflight blocked publishing:");
    expect(blockedLines.slice(1).every((line) => line.startsWith("- ["))).toBe(true);
    expect(blockedLines[1]).toContain("[uninspected_file_path]");
    expect(blockedLines[1]).toContain("bad\\nfake-line\\x1b[31m.ts");
    expect(blockedCtrlText.stderr).not.toContain("\x1b");

    // 3. --dry-run succeeds in human text & JSON (--no-footer), trims title hint newline (S10), and marks new branch (S12)
    const dryTextRes = await host.harness.runCli(
      ["publish", "--dry-run", "--file", "a.ts", "--branch", "ship/new", "--title", "Example title\n"],
      { projectId: "proj_1" },
    );
    expect(dryTextRes.exitCode).toBe(0);
    expect(dryTextRes.stdout).toContain("Dry-run OK for octocat/hello-world");
    expect(dryTextRes.stdout).toContain("Branch: ship/new (new) -> main");
    expect(dryTextRes.stdout).toContain("Commit message:");
    expect(dryTextRes.stdout).toContain("PR title: Example title");

    const dryJsonRes = await host.harness.runCli(
      ["publish", "--dry-run", "--file", "a.ts", "--file", "b.ts", "--no-footer", "--json"],
      { projectId: "proj_1" },
    );
    expect(dryJsonRes.exitCode).toBe(0);
    const dryJson = JSON.parse(dryJsonRes.stdout);
    expect(dryJson.status).toBe("dry_run");
    expect(dryJson.preflight.plan.expectedCommitPaths).toEqual(["a.ts", "b.ts"]);
    expect(dryJson.prBody).not.toContain("Cloudroom");

    // 4. Headless without --confirm returns exit 1 confirmation_required mentioning --confirm and Cloudroom threads
    const needConfirm = await host.harness.runCli(["publish", "--file", "a.ts"], { projectId: "proj_1" });
    expect(needConfirm.exitCode).toBe(1);
    expect(needConfirm.stderr).toContain("Publish confirmation_required:");
    expect(needConfirm.stderr).toContain("--confirm");
    expect(needConfirm.stderr).toContain("run inside a Cloudroom thread");

    const needConfirmJson = await host.harness.runCli(["publish", "--file", "a.ts", "--json"], {
      projectId: "proj_1",
    });
    expect(needConfirmJson.exitCode).toBe(1);
    expect(JSON.parse(needConfirmJson.stdout).reason).toContain("--confirm");
    expect(JSON.parse(needConfirmJson.stdout).reason).toContain("run inside a Cloudroom thread");

    // 5. Headless --confirm --file a.ts publishes cleanly with budgeted host RPC timeouts (S4) and records audit
    const callsBeforePublish = host.harness.inspection.experimental_hostRpcCalls.length;
    const headlessOk = await host.harness.runCli(
      ["publish", "--confirm", "--file", "a.ts", "--branch", "ship/cli-pub"],
      { projectId: "proj_1" },
    );
    expect(headlessOk.exitCode).toBe(0);
    expect(headlessOk.stdout).toContain("Published ship/cli-pub");
    expect(headlessOk.stdout).toContain("PR #55: https://github.com/octocat/hello-world/pull/55");
    const publishCalls = host.harness.inspection.experimental_hostRpcCalls.slice(callsBeforePublish);
    expect(publishCalls.map((c) => c.method)).toEqual([
      "inspectPublishContext",
      "scanOutboundForLocalSecrets",
      "computePins",
      "verifyPins",
      "publishChanges",
    ]);
    const timeoutByMethod = Object.fromEntries(publishCalls.map((c) => [c.method, c.timeoutMs]));
    expect(timeoutByMethod).toEqual({
      inspectPublishContext: 300_000,
      scanOutboundForLocalSecrets: 120_000,
      computePins: 120_000,
      verifyPins: 120_000,
      publishChanges: 600_000,
    });
    expect(await git(repoDir, env, "status", "--porcelain")).toBe("?? b.ts");

    // 6. Headless update on an existing draft PR preserves draft=true when --draft is omitted
    setOpenPr({
      number: 55,
      url: "https://github.com/octocat/hello-world/pull/55",
      title: "Draft PR",
      draft: true,
      headRefName: "ship/cli-pub",
      headRefOid: await git(repoDir, env, "rev-parse", "HEAD"),
      baseRefName: "main",
    });

    const okRes = await host.harness.runCli(["publish", "--confirm", "--file", "b.ts", "--json"], {
      projectId: "proj_1",
    });
    expect(okRes.exitCode).toBe(0);
    expect(JSON.parse(okRes.stdout)).toMatchObject({
      status: "published",
      publish: { ok: true, prNumber: 55, committed: true, pushed: true },
    });
    const lastPublishCall = [...host.harness.inspection.experimental_hostRpcCalls]
      .reverse()
      .find((c) => c.method === "publishChanges");
    expect((lastPublishCall?.input as { draft?: boolean })?.draft).toBe(true);

    // 7. Failure outcome after local commit reports Partial progress and writes publish.failed audit record
    await writeFile(join(repoDir, "c.ts"), "export const c = 3;\n", "utf8");
    setGhMode("push_fail");
    const pushFailRes = await host.harness.runCli(["publish", "--confirm", "--file", "c.ts"], {
      projectId: "proj_1",
    });
    expect(pushFailRes.exitCode).toBe(1);
    expect(pushFailRes.stderr).toContain("Publish failed [git_push_failed]:");
    expect(pushFailRes.stderr).toContain("Partial progress: branch=ship/cli-pub, committed=true, pushed=false");
    expect(((await host.harness.callRpc("listAudit", { limit: 1 })) as Array<{ action: string }>)[0]!.action).toBe(
      "publish.failed",
    );

    // 8. Unknown outcome with observed PR prints Observed line and writes publish.unknown_outcome audit record
    await git(repoDir, env, "checkout", "main");
    setOpenPr(null);
    await writeFile(join(repoDir, "e.ts"), "export const e = 5;\n", "utf8");
    setGhMode("pr_timeout_observable");
    const prTimeoutRes = await host.harness.runCli(
      ["publish", "--confirm", "--file", "e.ts", "--branch", "ship/pr-timeout"],
      { projectId: "proj_1" },
    );
    expect(prTimeoutRes.exitCode).toBe(1);
    expect(prTimeoutRes.stderr).toContain("Publish outcome unknown [timeout]:");
    expect(prTimeoutRes.stderr).toContain(
      "Observed: committed=true, pushed=true, head=",
    );
    expect(prTimeoutRes.stderr).toContain("PR #56: https://github.com/octocat/hello-world/pull/56");
    expect(((await host.harness.callRpc("listAudit", { limit: 1 })) as Array<{ action: string }>)[0]!.action).toBe(
      "publish.unknown_outcome",
    );

    // 9. Thrown RPC timeout produces Publish outcome unknown [timeout] and publish.unknown_outcome audit record
    await writeFile(join(repoDir, "d.ts"), "export const d = 4;\n", "utf8");
    setGhMode("timeout_throw");
    const timeoutRes = await host.harness.runCli(["publish", "--confirm", "--file", "d.ts"], {
      projectId: "proj_1",
    });
    expect(timeoutRes.exitCode).toBe(1);
    expect(timeoutRes.stderr).toContain("Publish outcome unknown [timeout]:");
    expect(((await host.harness.callRpc("listAudit", { limit: 1 })) as Array<{ action: string }>)[0]!.action).toBe(
      "publish.unknown_outcome",
    );
  }, 25_000);

  it("enforces signal abort mid-flight/in-flight (S1) and reports branch-create partial progress without a commit (S6)", async () => {
    const { repoDir, env, host, setGhMode, setOnVerifyPinsResolved, setOnPublishChangesAbort } =
      await setupPublishCliHarness();

    // 1. S6: Ahead commit on main with clean tree -> create branch + push rejection reports Partial progress
    await writeFile(join(repoDir, "ahead.ts"), "export const ahead = 1;\n", "utf8");
    await git(repoDir, env, "add", "ahead.ts");
    await git(repoDir, env, "commit", "-m", "ahead commit");
    const aheadOid = await git(repoDir, env, "rev-parse", "HEAD");
    setGhMode("push_fail");

    const branchOnlyFail = await host.harness.runCli(
      ["publish", "--confirm", "--branch", "ship/ahead-only"],
      { projectId: "proj_1" },
    );
    expect(branchOnlyFail.exitCode).toBe(1);
    expect(branchOnlyFail.stderr).toContain("Publish failed [git_push_failed]:");
    expect(branchOnlyFail.stderr).toContain(
      `Partial progress: branch=ship/ahead-only (created), committed=false, pushed=false, head=${aheadOid}`,
    );
    expect(await git(repoDir, env, "rev-parse", "--abbrev-ref", "HEAD")).toBe("ship/ahead-only");

    // 2. S6 negative check: retrying push on already-checked-out clean branch makes no local change, so no Partial progress line
    const retryExistingBranchFail = await host.harness.runCli(["publish", "--confirm"], { projectId: "proj_1" });
    expect(retryExistingBranchFail.exitCode).toBe(1);
    expect(retryExistingBranchFail.stderr).toContain("Publish failed [git_push_failed]:");
    expect(retryExistingBranchFail.stderr).not.toContain("Partial progress:");

    // 3. S1 mid-flight abort during verifyPins aborts cleanly BEFORE publishChanges and without unknown_outcome audit
    await writeFile(join(repoDir, "dirty.ts"), "export const dirty = 1;\n", "utf8");
    const midAc = new AbortController();
    setOnVerifyPinsResolved(() => midAc.abort());
    setGhMode("ok");
    const callsBeforeMidAbort = host.harness.inspection.experimental_hostRpcCalls.length;
    const midAbortRes = await host.harness.runCli(["publish", "--confirm", "--file", "dirty.ts"], {
      projectId: "proj_1",
      signal: midAc.signal,
    });
    setOnVerifyPinsResolved(null);
    expect(midAbortRes.exitCode).toBe(1);
    expect(midAbortRes.stderr).toContain("Publish command cancelled");
    const midCalls = host.harness.inspection.experimental_hostRpcCalls.slice(callsBeforeMidAbort);
    expect(midCalls.map((c) => c.method)).toEqual([
      "inspectPublishContext",
      "scanOutboundForLocalSecrets",
      "computePins",
      "verifyPins",
    ]);
    expect(midCalls.some((c) => c.method === "publishChanges")).toBe(false);
    expect(await git(repoDir, env, "status", "--porcelain")).toBe("?? dirty.ts");
    const auditsAfterMid = (await host.harness.callRpc("listAudit", { limit: 1 })) as Array<{ action: string }>;
    expect(auditsAfterMid[0]?.action).not.toBe("publish.unknown_outcome");

    // 3b. S1 post-verifyPins / pre-dispatch microtask abort never emits publishChanges RPC or publish.unknown_outcome audit
    const preDispatchAc = new AbortController();
    let armPreDispatchAbort = false;
    const preDispatchSignal = new Proxy(preDispatchAc.signal, {
      get(target, prop) {
        if (prop === "aborted" && armPreDispatchAbort) {
          armPreDispatchAbort = false;
          queueMicrotask(() => preDispatchAc.abort());
          return false;
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    setOnVerifyPinsResolved(() => {
      armPreDispatchAbort = true;
    });
    setGhMode("ok");
    const callsBeforePreDispatch = host.harness.inspection.experimental_hostRpcCalls.length;
    const preDispatchRes = await host.harness.runCli(["publish", "--confirm", "--file", "dirty.ts"], {
      projectId: "proj_1",
      signal: preDispatchSignal,
    });
    setOnVerifyPinsResolved(null);
    expect(preDispatchRes.exitCode).toBe(1);
    expect(preDispatchRes.stderr).toContain("Publish command cancelled");
    expect(preDispatchRes.stderr).not.toContain("unknown");
    const preDispatchCalls = host.harness.inspection.experimental_hostRpcCalls.slice(callsBeforePreDispatch);
    expect(preDispatchCalls.map((c) => c.method)).toEqual([
      "inspectPublishContext",
      "scanOutboundForLocalSecrets",
      "computePins",
      "verifyPins",
    ]);
    expect(preDispatchCalls.some((c) => c.method === "publishChanges")).toBe(false);
    expect(await git(repoDir, env, "status", "--porcelain")).toBe("?? dirty.ts");
    const allAuditsPreDispatch = (await host.harness.callRpc("listAudit", {})) as Array<{ action: string }>;
    expect(allAuditsPreDispatch.some((a) => a.action === "publish.unknown_outcome")).toBe(false);

    // 4. S1 in-flight abort during publishChanges forwards ctx.signal and classifies AbortError as unknown_outcome
    const inFlightAc = new AbortController();
    setOnPublishChangesAbort(() => inFlightAc.abort());
    setGhMode("abort_throw");
    const callsBeforeInFlight = host.harness.inspection.experimental_hostRpcCalls.length;
    const inFlightRes = await host.harness.runCli(["publish", "--confirm", "--file", "dirty.ts"], {
      projectId: "proj_1",
      signal: inFlightAc.signal,
    });
    setOnPublishChangesAbort(null);
    expect(inFlightRes.exitCode).toBe(1);
    expect(inFlightRes.stderr).toContain("Publish outcome unknown [unknown_outcome]:");
    const inFlightPublishCall = host.harness.inspection.experimental_hostRpcCalls
      .slice(callsBeforeInFlight)
      .find((c) => c.method === "publishChanges");
    expect(inFlightPublishCall?.signal).toBe(inFlightAc.signal);
    const auditsAfterInFlight = (await host.harness.callRpc("listAudit", { limit: 1 })) as Array<{ action: string }>;
    expect(auditsAfterInFlight[0]?.action).toBe("publish.unknown_outcome");
  }, 25_000);

  it("supports interactive thread confirmation by default with dwell, cancel, signal abort, and draft preservation (S3)", async () => {
    let wallTick = 1_700_000_000_000;
    let monotonicTick = 10_000;
    const { repoDir, env, host, waitForNextInteraction, setOpenPr } = await setupPublishCliHarness({
      pluginDeps: {
        minDwellMs: 50,
        nowMs: () => (wallTick += 1000),
        monotonicMs: () => monotonicTick,
      },
    });

    await writeFile(join(repoDir, "a.ts"), "export const a = 1;\n", "utf8");
    await git(repoDir, env, "checkout", "-b", "ship/interactive");
    await git(repoDir, env, "add", "a.ts");
    await git(repoDir, env, "commit", "-m", "initial branch commit");
    const headSha = await git(repoDir, env, "rev-parse", "HEAD");

    setOpenPr({
      number: 77,
      url: "https://github.com/octocat/hello-world/pull/77",
      title: "Interactive Draft PR",
      draft: true,
      headRefName: "ship/interactive",
      headRefOid: headSha,
      baseRefName: "main",
    });

    await writeFile(join(repoDir, "b.ts"), "export const b = 2;\n", "utf8");

    const fastPromise = host.harness.runCli(["publish", "--file", "b.ts", "--json"], {
      projectId: "proj_1",
      threadId: "thr_interactive",
    });
    const fastId = await waitForNextInteraction(fastPromise);
    host.harness.behavior.submitInteraction(fastId, { approved: true });
    const fastRes = await fastPromise;
    expect(fastRes.exitCode).toBe(1);
    expect(JSON.parse(fastRes.stdout).status).toBe("rejected");
    expect(host.harness.inspection.experimental_hostRpcCalls.some((c) => c.method === "publishChanges")).toBe(false);

    const cancelPromise = host.harness.runCli(["publish", "--file", "b.ts"], {
      projectId: "proj_1",
      threadId: "thr_interactive",
    });
    const cancelId = await waitForNextInteraction(cancelPromise);
    host.harness.behavior.cancelInteraction(cancelId);
    const cancelRes = await cancelPromise;
    expect(cancelRes.exitCode).toBe(1);
    expect(cancelRes.stderr).toContain("Publish cancelled:");
    expect(host.harness.inspection.experimental_hostRpcCalls.some((c) => c.method === "publishChanges")).toBe(false);

    const abortAc = new AbortController();
    const abortPendingPromise = host.harness.runCli(["publish", "--file", "b.ts"], {
      projectId: "proj_1",
      threadId: "thr_interactive",
      signal: abortAc.signal,
    });
    await waitForNextInteraction(abortPendingPromise);
    abortAc.abort();
    const abortPendingRes = await abortPendingPromise;
    expect(abortPendingRes.exitCode).toBe(1);
    expect(abortPendingRes.stderr).toContain("Publish cancelled: request-aborted");
    expect(host.harness.inspection.experimental_hostRpcCalls.some((c) => c.method === "publishChanges")).toBe(false);

    const okPromise = host.harness.runCli(["publish", "--file", "b.ts", "--json"], {
      projectId: "proj_1",
      threadId: "thr_interactive",
    });
    const okId = await waitForNextInteraction(okPromise);
    monotonicTick += 100;
    host.harness.behavior.submitInteraction(okId, { approved: true });
    const okRes = await okPromise;
    expect(okRes.exitCode).toBe(0);
    expect(JSON.parse(okRes.stdout)).toMatchObject({
      status: "published",
      publish: { ok: true, prNumber: 77, committed: true, pushed: true },
    });
    const lastPublishCall = [...host.harness.inspection.experimental_hostRpcCalls]
      .reverse()
      .find((c) => c.method === "publishChanges");
    expect((lastPublishCall?.input as { draft?: boolean })?.draft).toBe(true);
  }, 25_000);

  it("enforces headless-only fail-closed gate when interactiveConfirmEnabled is false (S8, S13)", async () => {
    const { repoDir, env, host, setIsPrivate } = await setupPublishCliHarness({
      pluginDeps: { interactiveConfirmEnabled: false },
    });
    await writeFile(join(repoDir, "a.ts"), "export const a = 1;\n", "utf8");

    setIsPrivate(false);
    const threadedPublicDryBlocked = await host.harness.runCli(["publish", "--dry-run", "--file", "a.ts"], {
      projectId: "proj_1",
      threadId: "thr_interactive",
    });
    expect(threadedPublicDryBlocked.exitCode).toBe(1);
    expect(threadedPublicDryBlocked.stderr).toContain("[public_repo_auto_commit_refused]");
    expect(threadedPublicDryBlocked.stderr).toContain("--allow-public-commit to allow headless committing.");
    expect(threadedPublicDryBlocked.stderr).not.toContain("confirm interactively");
    const blockedAudit = (await host.harness.callRpc("listAudit", { limit: 1 })) as Array<{
      actor: string;
      action: string;
    }>;
    expect(blockedAudit[0]).toMatchObject({ actor: "thread", action: "publish.preflight_blocked" });

    const threadedPublicDryAllowed = await host.harness.runCli(
      ["publish", "--dry-run", "--file", "a.ts", "--allow-public-commit"],
      { projectId: "proj_1", threadId: "thr_interactive" },
    );
    expect(threadedPublicDryAllowed.exitCode).toBe(0);
    setIsPrivate(true);

    const callsBeforeLive = host.harness.inspection.experimental_hostRpcCalls.length;
    const threadedLiveNoConfirm = await host.harness.runCli(["publish", "--file", "a.ts"], {
      projectId: "proj_1",
      threadId: "thr_interactive",
    });
    expect(threadedLiveNoConfirm.exitCode).toBe(1);
    expect(threadedLiveNoConfirm.stderr).toContain("ship-publish-confirm");

    const threadedLiveJson = await host.harness.runCli(["publish", "--confirm", "--file", "a.ts", "--json"], {
      projectId: "proj_1",
      threadId: "thr_interactive",
    });
    expect(threadedLiveJson.exitCode).toBe(1);
    expect(JSON.parse(threadedLiveJson.stdout).error.code).toBe("interactive_confirm_unavailable");
    expect(host.harness.inspection.pendingInteractions).toHaveLength(0);
    expect(host.harness.inspection.experimental_hostRpcCalls).toHaveLength(callsBeforeLive);
    expect(await git(repoDir, env, "status", "--porcelain")).toBe("?? a.ts");

    const needConfirm = await host.harness.runCli(["publish", "--file", "a.ts"], { projectId: "proj_1" });
    expect(needConfirm.exitCode).toBe(1);
    expect(needConfirm.stderr).toContain("--confirm");
    expect(needConfirm.stderr).not.toContain("run inside a Cloudroom thread");
  }, 25_000);
});
