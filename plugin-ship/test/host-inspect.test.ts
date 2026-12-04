import { execFile } from "node:child_process";
import { access, chmod, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { experimental_createHostEntryHarness } from "@get-bb/plugin-sdk/testing/host";
import hostEntry, { inspectPublishContextAt } from "../host.js";
import {
  hostContract,
  inspectPublishContextInputSchema,
  inspectPublishContextOutputSchema,
} from "../src/contract.js";
import { defaultAuthorGitExec, type AuthorGitExec } from "../src/github/client.js";
import {
  mergeLocalSecretCollections,
  parseRawDiffZBuffer,
  redactInspectPublishContextOutput,
} from "../src/publish/host-inspect.js";
import { computeFileFingerprint } from "../src/publish/host-transport.js";
import { runPreflight } from "../src/publish/preflight.js";
import type { InspectPublishContextOutput } from "../src/publish/publisher.js";
import type { ExecResult } from "../src/safety/git-exec.js";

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
  const root = await mkdtemp(join(tmpdir(), "ship-hi-"));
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

const offlineAuthorGit: AuthorGitExec = async () => ({ code: 1, stdout: "", stderr: "offline" });
const offlineGh = async (): Promise<ExecResult> => ({ code: 1, stdout: "", stderr: "offline" });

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

async function setupBareMain(root: string, env: NodeJS.ProcessEnv): Promise<string> {
  const bare = await mkdtemp(join(tmpdir(), "ship-hi-bare-"));
  dirs.push(bare);
  await execFileAsync("git", ["init", "--bare", "--initial-branch=main", bare], { cwd: root, env });
  await execFileAsync("git", ["push", bare, "main:main"], { cwd: root, env });
  return bare;
}

function makePreflightInput(ctx: InspectPublishContextOutput, overrides: Partial<Parameters<typeof runPreflight>[0]> = {}) {
  return {
    inspection: ctx.inspection,
    remoteName: ctx.remoteName,
    rawPushRemoteUrl: ctx.rawPushRemoteUrl,
    pushUrlCount: ctx.pushUrlCount,
    repoMeta: ctx.repoMeta,
    existingPr: ctx.existingPr,
    aheadCount: ctx.aheadCount,
    diffSecretFinding: ctx.diffSecretFinding,
    localSecretMatchSource: ctx.localSecretMatchSource,
    fileFingerprints: ctx.fileFingerprints,
    directoryPaths: ctx.directoryPaths,
    trackedIndexPaths: ctx.trackedIndexPaths,
    stagedFiles: ctx.stagedFiles,
    candidateCommitPaths: ctx.candidateCommitPaths,
    candidateTreeOid: ctx.candidateTreeOid,
    indexTreeOid: ctx.indexTreeOid,
    hasInvalidUtf8Paths: ctx.hasInvalidUtf8Paths,
    ...overrides,
  };
}

const cleanRepoMeta = {
  slug: "octocat/hello-world",
  owner: "octocat",
  name: "hello-world",
  defaultBranch: "main",
  isPrivate: true,
  isFork: false,
  parentSlug: null,
  viewerLogin: "octocat",
  viewerPermission: "WRITE",
};

describe("host publish context inspection (host-inspect)", () => {
  it("merges local secret collections, parses raw -z records strictly, and redacts every field uniformly", () => {
    // 1. mergeLocalSecretCollections preserves early & late secrets + incomplete state without duplicates
    const merged = mergeLocalSecretCollections(
      {
        secrets: [
          { name: "EARLY_KEY in .env", value: "early-val" },
          { name: "SHARED in .env", value: "same" },
        ],
        incomplete: true,
        incompleteReasons: ["truncated:.env", "unreadable:.env.extra"],
      },
      {
        secrets: [
          { name: "SHARED in .env", value: "same" },
          { name: "LATE_KEY in .env", value: "late-val" },
        ],
        incomplete: false,
        incompleteReasons: ["truncated:.env", "parse_error:.env.bad"],
      },
    );
    expect(merged).toEqual({
      secrets: [
        { name: "EARLY_KEY in .env", value: "early-val" },
        { name: "SHARED in .env", value: "same" },
        { name: "LATE_KEY in .env", value: "late-val" },
      ],
      incomplete: true,
      incompleteReasons: ["truncated:.env", "unreadable:.env.extra", "parse_error:.env.bad"],
    });

    // 2. parseRawDiffZBuffer rejects malformed framing/non-zero termination and skips mode-only unchanged OIDs while retaining paths
    expect(parseRawDiffZBuffer(Buffer.alloc(0)).ok).toBe(true);
    expect(parseRawDiffZBuffer(Buffer.from(`:000000 100644 ${"0".repeat(40)} ${"a".repeat(40)} A\0file.txt`)).ok).toBe(
      false,
    );
    expect(parseRawDiffZBuffer(Buffer.from(`:000000 100644 ${"0".repeat(40)} ${"a".repeat(40)} A\0`)).ok).toBe(false);
    expect(parseRawDiffZBuffer(Buffer.from(`:000000 100644 ${"0".repeat(40)} ${"a".repeat(40)} A\0\0`)).ok).toBe(false);
    expect(parseRawDiffZBuffer(Buffer.from("not-a-header\0file.txt\0")).ok).toBe(false);
    expect(
      parseRawDiffZBuffer(Buffer.from(`:100644 100755 ${"a".repeat(40)} ${"a".repeat(40)} M\0script.bin\0`)),
    ).toEqual({
      ok: true,
      pairs: [],
      paths: ["script.bin"],
      invalidUtf8Paths: [],
      invalidUtf8Count: 0,
    });

    // 3. Uniform boundary redactor covers repoMeta, existingPr, inspection, remotes, __proto__, and placeholder collisions
    const secA = ["ghp_", "A".repeat(36)].join("");
    const secB = ["env_sec_", "99887766"].join("");
    const rawFingerprints: Record<string, string> = {
      "[REDACTED_SECRET_PATH_1]": "file:0:" + "1".repeat(64),
      [`dir/${secA}.ts`]: "file:0:" + "2".repeat(64),
    };
    Object.defineProperty(rawFingerprints, "__proto__", {
      value: "file:0:" + "3".repeat(64),
      enumerable: true,
      writable: true,
      configurable: true,
    });
    const rawOutput: InspectPublishContextOutput = {
      inspection: {
        root: "/tmp/repo",
        gitDir: "/tmp/repo/.git",
        commonDir: "/tmp/repo/.git",
        headSha: "a".repeat(40),
        branch: `feat/${secB}`,
        isDetached: false,
        isClean: false,
        inProgressOp: null,
        remotes: [
          { name: `rem-${secA}`, url: `https://github.com/${secA}/repo.git`, kind: "fetch" },
          { name: `rem-${secA}`, url: `https://github.com/${secA}/repo.git`, kind: "push" },
        ],
        changedFiles: ["[REDACTED_SECRET_PATH_1]", `dir/${secA}.ts`, "__proto__"],
        hardLinks: [`dir/${secA}.ts`],
        submodules: [`sub-${secB}`],
        gitDirLinkIssue: `/tmp/repo/.git/${secA}`,
      },
      remoteName: `rem-${secA}`,
      rawPushRemoteUrl: `https://github.com/${secA}/repo.git`,
      pushUrlCount: 1,
      repoMeta: {
        slug: `${secA}/repo-${secB}`,
        owner: secA,
        name: `repo-${secB}`,
        defaultBranch: `main-${secB}`,
        isPrivate: true,
        isFork: false,
        parentSlug: `parent/${secA}`,
        viewerLogin: `user-${secB}`,
        viewerPermission: "WRITE",
      },
      existingPr: {
        number: 7,
        url: `https://github.com/octocat/hello-world/pull/7?k=${secA}`,
        title: `Title ${secB}`,
        state: "OPEN",
        isDraft: false,
        headRefName: `feat/${secB}`,
        headRefOid: "a".repeat(40),
        baseRefName: `main-${secB}`,
        authorLogin: `author-${secA}`,
        labels: [`label-${secB}`, "safe"],
        isCrossRepository: false,
      },
      inspectedBaseBranch: `main-${secB}`,
      inspectedBaseSha: "b".repeat(40),
      aheadCount: 1,
      commitSubjects: [`ok subject`, `bad ${secB}`],
      diffText: `+ TOKEN=${secB}\n`,
      diffSecretFinding: null,
      localSecretMatchSource: `non_regular:.env.${secB}`,
      fileFingerprints: rawFingerprints,
      directoryPaths: [`dir-${secA}`],
      trackedIndexPaths: ["[REDACTED_SECRET_PATH_1]"],
      stagedFiles: [`dir/${secA}.ts`],
      candidateCommitPaths: [`dir/${secA}.ts`, "__proto__"],
      candidateTreeOid: "c".repeat(40),
      indexTreeOid: "d".repeat(40),
      hasInvalidUtf8Paths: false,
    };

    const redacted = redactInspectPublishContextOutput(rawOutput, {
      secrets: [{ name: "ENV_SEC in .env", value: secB }],
      incomplete: false,
      incompleteReasons: [],
    });
    const serialized = JSON.stringify(redacted);
    expect(serialized).not.toContain(secA);
    expect(serialized).not.toContain(secB);
    expect(redacted.diffText).toBe("");
    expect(redacted.commitSubjects).toEqual([]);
    expect(redacted.repoMeta?.defaultBranch).toMatch(/^\[REDACTED_SECRET_PATH_\d+\]$/u);
    expect(redacted.inspectedBaseBranch).toBe(redacted.repoMeta?.defaultBranch);
    expect(redacted.existingPr?.baseRefName).toBe(redacted.repoMeta?.defaultBranch);
    expect(redacted.existingPr?.headRefName).toBe(redacted.inspection.branch);
    expect(redacted.remoteName).toBe(redacted.inspection.remotes[0]?.name);
    expect(redacted.existingPr?.labels[1]).toBe("safe");
    expect(redacted.inspection.root).toBe("/tmp/repo");
    expect(redacted.inspection.gitDir).toBe("/tmp/repo/.git");
    expect(redacted.inspection.commonDir).toBe("/tmp/repo/.git");
    expect(redacted.fileFingerprints["[REDACTED_SECRET_PATH_1]"]).toBe("file:0:" + "1".repeat(64));
    expect(Object.hasOwn(redacted.fileFingerprints, "__proto__")).toBe(true);
    expect(inspectPublishContextOutputSchema.parse(JSON.parse(serialized)).fileFingerprints["__proto__"]).toBe(
      "file:0:" + "3".repeat(64),
    );

    // Round 2 (S1 & S3): inspection root/gitDir/commonDir with secret are redacted consistently and NUL diffText is suppressed
    const secretPathOutput: InspectPublishContextOutput = {
      ...rawOutput,
      inspection: {
        ...rawOutput.inspection,
        root: `/tmp/work-${secB}`,
        gitDir: `/tmp/work-${secB}/.git`,
        commonDir: `/tmp/work-${secB}/.git`,
      },
      diffText: "benign\0binary",
    };
    const redactedSecretPaths = redactInspectPublishContextOutput(secretPathOutput, {
      secrets: [{ name: "ENV_SEC in .env", value: secB }],
      incomplete: false,
      incompleteReasons: [],
    });
    expect(redactedSecretPaths.inspection.root).toMatch(/^\[REDACTED_SECRET_PATH_\d+\]$/u);
    expect(redactedSecretPaths.inspection.gitDir).toMatch(/^\[REDACTED_SECRET_PATH_\d+\]$/u);
    expect(redactedSecretPaths.inspection.commonDir).toBe(redactedSecretPaths.inspection.gitDir);
    expect(redactedSecretPaths.inspection.root).not.toBe(redactedSecretPaths.inspection.gitDir);
    expect(redactedSecretPaths.diffText).toBe("");
    expect(JSON.stringify(redactedSecretPaths)).not.toContain(secB);

    // Round 2 (S5): includeFiles allows checkout paths up to 4,096 chars and rejects > 4,096 chars
    const longSchemaPath = `${Array.from({ length: 12 }, (_, i) => `seg${i}_${"p".repeat(90)}`).join("/")}.ts`;
    expect(longSchemaPath.length).toBeGreaterThan(1024);
    expect(longSchemaPath.length).toBeLessThanOrEqual(4096);
    expect(
      inspectPublishContextInputSchema.safeParse({ root: "/tmp/repo", includeFiles: [longSchemaPath] }).success,
    ).toBe(true);
    expect(
      inspectPublishContextInputSchema.safeParse({ root: "/tmp/repo", includeFiles: ["x".repeat(4097)] }).success,
    ).toBe(false);

    // Round 3 (S6): incomplete secret collection collapses into a generic refusal without leaking metadata or reason paths
    const incompleteRefusal = redactInspectPublishContextOutput(rawOutput, {
      secrets: [],
      incomplete: true,
      incompleteReasons: ["non_regular:.env.unread_secret_12345"],
    });
    expect(inspectPublishContextOutputSchema.parse(incompleteRefusal)).toEqual(incompleteRefusal);
    expect(incompleteRefusal.localSecretMatchSource).toBe("local_secrets_incomplete:non_regular");
    expect(incompleteRefusal.inspection.root).toBe("");
    expect(incompleteRefusal.inspection.gitDir).toBe("");
    expect(incompleteRefusal.inspection.commonDir).toBe("");
    expect(incompleteRefusal.inspection.headSha).toBeNull();
    expect(incompleteRefusal.inspection.branch).toBeNull();
    expect(incompleteRefusal.inspection.isClean).toBe(false);
    expect(incompleteRefusal.inspection.remotes).toEqual([]);
    expect(incompleteRefusal.inspection.changedFiles).toEqual([]);
    expect(incompleteRefusal.remoteName).toBe("");
    expect(incompleteRefusal.rawPushRemoteUrl).toBe("");
    expect(incompleteRefusal.pushUrlCount).toBe(0);
    expect(incompleteRefusal.repoMeta).toBeNull();
    expect(incompleteRefusal.existingPr).toBeNull();
    expect(incompleteRefusal.inspectedBaseBranch).toBe("");
    expect(incompleteRefusal.commitSubjects).toEqual([]);
    expect(incompleteRefusal.diffText).toBe("");
    expect(incompleteRefusal.fileFingerprints).toEqual({});
    expect(incompleteRefusal.candidateCommitPaths).toEqual([]);
    const refusalJson = JSON.stringify(incompleteRefusal);
    expect(refusalJson).not.toContain("unread_secret_12345");
    expect(refusalJson).not.toContain(secA);
    expect(refusalJson).not.toContain(secB);
    expect(refusalJson).not.toContain("/tmp/repo");
    expect(refusalJson).not.toContain("octocat");

    const dirRefusal = redactInspectPublishContextOutput(rawOutput, {
      secrets: [],
      incomplete: true,
      incompleteReasons: ["unreadable_dir:/tmp/secret-dir-xyz"],
    });
    expect(dirRefusal.localSecretMatchSource).toBe("local_secrets_incomplete:unreadable_dir");
    expect(JSON.stringify(dirRefusal)).not.toContain("secret-dir-xyz");
  });

  it("fails closed off Linux with ahead commits when fingerprinting returns error:UNSUPPORTED_PLATFORM", async () => {
    const { root, env } = await setupRepo();
    const bare = await mkdtemp(join(tmpdir(), "ship-hi-darwin-bare-"));
    dirs.push(bare);
    await execFileAsync("git", ["init", "--bare", "--initial-branch=main", bare], { cwd: root, env });
    await execFileAsync("git", ["push", bare, "main:main"], { cwd: root, env });

    await git(root, env, "checkout", "-b", "feat/darwin");
    await writeFile(join(root, "committed.ts"), "export const ok = 1;\n", "utf8");
    await git(root, env, "add", "committed.ts");
    await git(root, env, "commit", "-m", "clean ahead commit");
    await writeFile(join(root, "dirty.ts"), "export const unsaved = 2;\n", "utf8");

    const ctx = await inspectPublishContextAt(
      { root, includeFiles: ["dirty.ts"] },
      { env, execGh: offlineGh, execAuthorGit: makeBareAuthorGit(bare), platform: "darwin" },
    );
    expect(ctx.aheadCount).toBe(1);
    expect(ctx.fileFingerprints["dirty.ts"]).toBe("error:UNSUPPORTED_PLATFORM");
    expect(ctx.candidateCommitPaths).not.toContain("dirty.ts");

    const pf = runPreflight(
      makePreflightInput(ctx, {
        repoMeta: cleanRepoMeta,
        includeFiles: ["dirty.ts"],
      }),
    );
    expect(pf.ok).toBe(false);
    expect(pf.plan).toBeNull();
    expect(pf.blockers.some((b) => b.code === "missing_file_fingerprint" && b.paths?.includes("dirty.ts"))).toBe(true);
  });

  it.runIf(process.platform === "linux")(
    "inspects publish context safely (candidate tree, fingerprints, secrets, --file subset, splitIndex, sha256, reftable, zero callbacks)",
    async () => {
      // 1. Dirty repo with modified exec file, deleted file, symlink, ahead commit, and --file subset
      {
        const { root, env } = await setupRepo();
        const bareRemote = await mkdtemp(join(tmpdir(), "ship-hi-bare-"));
        dirs.push(bareRemote);
        await execFileAsync("git", ["init", "--bare", bareRemote], { cwd: root, env });
        await git(root, env, "remote", "set-url", "origin", "https://github.com/octocat/hello-world.git");

        await git(root, env, "update-ref", "refs/remotes/origin/main", await git(root, env, "rev-parse", "HEAD"));
        await writeFile(join(root, "tracked-del.txt"), "delete me\n", "utf8");
        await writeFile(join(root, "script.sh"), "#!/bin/sh\necho hi\n", "utf8");
        await git(root, env, "add", "tracked-del.txt", "script.sh");
        await git(root, env, "commit", "-m", "add base files");
        await git(root, env, "update-ref", "refs/remotes/origin/main", await git(root, env, "rev-parse", "HEAD"));
        await execFileAsync("git", ["push", bareRemote, "HEAD:refs/heads/main"], { cwd: root, env });

        await git(root, env, "checkout", "-b", "feat/inspect");
        await writeFile(join(root, "committed.ts"), "export const c = 1;\n", "utf8");
        await git(root, env, "add", "committed.ts");
        await git(root, env, "commit", "-m", "feat commit subject");

        await writeFile(join(root, "new.ts"), "export const n = 2;\n", "utf8");
        await writeFile(join(root, "script.sh"), "#!/bin/sh\necho updated\n", "utf8");
        await chmod(join(root, "script.sh"), 0o755);
        await rm(join(root, "tracked-del.txt"));
        await symlink("index.ts", join(root, "link-file"));
        await writeFile(join(root, "extra.ts"), "export const extra = true;\n", "utf8");

        const mockGh = async (_cwd: string, args: readonly string[]): Promise<ExecResult> => {
          if (args.includes("graphql")) {
            return {
              code: 0,
              stderr: "",
              stdout: JSON.stringify({
                data: {
                  viewer: { login: "octocat" },
                  repository: {
                    nameWithOwner: "octocat/hello-world",
                    isPrivate: true,
                    isFork: false,
                    viewerPermission: "ADMIN",
                    defaultBranchRef: { name: "main" },
                    parent: null,
                  },
                },
              }),
            };
          }
          return {
            code: 0,
            stderr: "",
            stdout: JSON.stringify([
              {
                number: 42,
                html_url: "https://github.com/octocat/hello-world/pull/42",
                title: "Existing PR",
                state: "open",
                draft: false,
                head: { ref: "feat/inspect", sha: "a".repeat(40), repo: { full_name: "octocat/hello-world" } },
                base: { ref: "main" },
                user: { login: "octocat" },
                labels: [],
              },
            ]),
          };
        };

        const fullCtx = await inspectPublishContextAt(
          { root },
          { env, execGh: mockGh, execAuthorGit: makeBareAuthorGit(bareRemote) },
        );
        expect(fullCtx.remoteName).toBe("origin");
        expect(fullCtx.rawPushRemoteUrl).toBe("https://github.com/octocat/hello-world.git");
        expect(fullCtx.pushUrlCount).toBe(1);
        expect(fullCtx.inspectedBaseBranch).toBe("main");
        expect(fullCtx.aheadCount).toBe(1);
        expect(fullCtx.commitSubjects).toEqual(["feat commit subject"]);
        expect(fullCtx.existingPr?.number).toBe(42);
        expect(fullCtx.stagedFiles).toEqual([]);
        expect(fullCtx.hasInvalidUtf8Paths).toBe(false);
        expect(fullCtx.fileFingerprints["tracked-del.txt"]).toBe("deleted");
        expect(fullCtx.fileFingerprints["script.sh"]).toMatch(/^file:1:[0-9a-f]{64}$/u);
        expect(fullCtx.fileFingerprints["new.ts"]).toMatch(/^file:0:[0-9a-f]{64}$/u);
        expect(fullCtx.fileFingerprints["link-file"]).toMatch(/^symlink:[0-9a-f]{64}$/u);
        expect(fullCtx.candidateCommitPaths.sort()).toEqual([
          "extra.ts",
          "link-file",
          "new.ts",
          "script.sh",
          "tracked-del.txt",
        ]);
        expect(fullCtx.candidateTreeOid).toMatch(/^[0-9a-f]{40}$/u);
        expect(fullCtx.indexTreeOid).toBe(await git(root, env, "rev-parse", "HEAD^{tree}"));
        expect(await git(root, env, "diff", "--cached", "--name-only")).toBe("");

        const subsetCtx = await inspectPublishContextAt(
          { root, includeFiles: ["new.ts", "script.sh"] },
          { env, execGh: mockGh, execAuthorGit: makeBareAuthorGit(bareRemote) },
        );
        expect(subsetCtx.candidateCommitPaths.sort()).toEqual(["new.ts", "script.sh"]);
        expect(subsetCtx.candidateTreeOid).not.toBe(fullCtx.candidateTreeOid);
        const pf = runPreflight(makePreflightInput(subsetCtx, { includeFiles: ["new.ts", "script.sh"] }));
        expect(pf.ok).toBe(true);
        expect(pf.plan?.filesToStage.sort()).toEqual(["new.ts", "script.sh"]);
      }

      // 2. Secret detection (literal pattern, .env match, incomplete local secrets) & multiple push URLs
      {
        const { root, env } = await setupRepo();
        const fakeGhPat = ["ghp_", "A".repeat(36)].join("");
        const localSecret = ["local_tok_", "secret98765"].join("");
        await writeFile(join(root, ".env"), `API_KEY=${localSecret}\n`, "utf8");
        await writeFile(join(root, "leak.ts"), `export const k = "${fakeGhPat}";\n`, "utf8");

        const regexLeakCtx = await inspectPublishContextAt(
          { root, includeFiles: ["leak.ts"] },
          { env, execGh: offlineGh, execAuthorGit: offlineAuthorGit },
        );
        expect(regexLeakCtx.diffSecretFinding).not.toBeNull();
        expect(regexLeakCtx.diffText).toBe("");

        await writeFile(join(root, "leak.ts"), `export const k = "${localSecret}";\n`, "utf8");
        const envLeakCtx = await inspectPublishContextAt(
          { root, includeFiles: ["leak.ts"] },
          { env, execGh: offlineGh, execAuthorGit: offlineAuthorGit },
        );
        expect(envLeakCtx.localSecretMatchSource).toBe("API_KEY in .env");
        expect(envLeakCtx.diffText).toBe("");

        await mkdir(join(root, ".env.local"), { recursive: true });
        await writeFile(join(root, "clean.ts"), "export const ok = true;\n", "utf8");
        const incompleteCtx = await inspectPublishContextAt(
          { root, includeFiles: ["clean.ts"] },
          { env, execGh: offlineGh, execAuthorGit: offlineAuthorGit },
        );
        expect(incompleteCtx.localSecretMatchSource).toBe("local_secrets_incomplete:non_regular");
        expect(incompleteCtx.inspection.root).toBe("");
        expect(incompleteCtx.inspection.branch).toBeNull();
        expect(incompleteCtx.inspection.isClean).toBe(false);
        expect(incompleteCtx.inspection.changedFiles).toEqual([]);
        expect(incompleteCtx.repoMeta).toBeNull();
        expect(incompleteCtx.rawPushRemoteUrl).toBe("");
        expect(incompleteCtx.diffText).toBe("");
        const incPf = runPreflight(
          makePreflightInput(incompleteCtx, { includeFiles: ["clean.ts"], baseBranch: "release" }),
        );
        expect(incPf.ok).toBe(false);
        expect(incPf.resolvedBaseBranch).toBeNull();
        expect(incPf.plan).toBeNull();
        expect(incPf.blockers).toHaveLength(1);
        expect(incPf.blockers[0]!.code).toBe("secret_content_detected");
        expect(incPf.blockers[0]!.message).toContain("local_secrets_incomplete:non_regular");
        expect(JSON.stringify(incPf)).not.toContain("clean.ts");
        expect(JSON.stringify(incPf)).not.toContain("release");
        await rm(join(root, ".env.local"), { recursive: true, force: true });

        await git(root, env, "remote", "set-url", "--add", "--push", "origin", "https://github.com/octocat/mirror1.git");
        await git(root, env, "remote", "set-url", "--add", "--push", "origin", "https://github.com/octocat/mirror2.git");
        const multiPushCtx = await inspectPublishContextAt(
          { root },
          { env, execGh: offlineGh, execAuthorGit: offlineAuthorGit },
        );
        expect(multiPushCtx.pushUrlCount).toBe(2);
        expect(multiPushCtx.rawPushRemoteUrl).toBe("");
        expect(multiPushCtx.repoMeta).toBeNull();
      }

      // 3. Split index preservation, zero callbacks, non-UTF-8 path detection, and SHA-256 + reftable support
      {
        const { root, env } = await setupRepo();
        const markerDir = await mkdtemp(join(tmpdir(), "ship-hi-cb-"));
        dirs.push(markerDir);
        const filterMarker = join(markerDir, "filter.hit");
        const textconvMarker = join(markerDir, "textconv.hit");

        await writeFile(join(root, ".gitattributes"), "code.ts filter=evil diff=evil\n", "utf8");
        await writeFile(join(root, "code.ts"), "const x = 111;\n", "utf8");
        await git(root, env, "add", ".gitattributes", "code.ts");
        await git(root, env, "commit", "-m", "tracked");

        await git(root, env, "config", "core.splitIndex", "true");
        await git(root, env, "config", "splitIndex.maxPercentChange", "0");
        await git(root, env, "config", "splitIndex.sharedIndexExpire", "now");
        await writeFile(join(root, "staged-pre.ts"), "export const p = 1;\n", "utf8");
        await git(root, env, "add", "staged-pre.ts");
        const sharedBefore = (await readdir(join(root, ".git"))).filter((f) => f.startsWith("sharedindex.")).sort();
        expect(sharedBefore.length).toBeGreaterThan(0);

        await git(root, env, "config", "filter.evil.clean", `touch ${JSON.stringify(filterMarker)}; cat`);
        await git(root, env, "config", "diff.evil.textconv", `touch ${JSON.stringify(textconvMarker)}; cat`);
        await writeFile(join(root, "code.ts"), "const x = 222;\n", "utf8");
        const ctxSplit = await inspectPublishContextAt(
          { root },
          { env, execGh: offlineGh, execAuthorGit: offlineAuthorGit },
        );
        expect(ctxSplit.candidateCommitPaths.sort()).toEqual(["code.ts", "staged-pre.ts"]);
        expect(ctxSplit.stagedFiles).toEqual(["staged-pre.ts"]);
        const sharedAfter = (await readdir(join(root, ".git"))).filter((f) => f.startsWith("sharedindex.")).sort();
        expect(sharedAfter).toEqual(sharedBefore);
        await expect(access(filterMarker)).rejects.toThrow();
        await expect(access(textconvMarker)).rejects.toThrow();

        const nonUtf8Path = Buffer.concat([Buffer.from(`${root}/bad-`), Buffer.from([0xff]), Buffer.from(".txt")]);
        await writeFile(nonUtf8Path, "raw\n");
        const badUtf8Ctx = await inspectPublishContextAt(
          { root },
          { env, execGh: offlineGh, execAuthorGit: offlineAuthorGit },
        );
        expect(badUtf8Ctx.hasInvalidUtf8Paths).toBe(true);

        const rtRepo = await mkdtemp(join(tmpdir(), "ship-hi-rt-s256-"));
        dirs.push(rtRepo);
        const rtEnv = isolatedGitEnv(rtRepo);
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
        await writeFile(join(rtRepo, "a.ts"), "export const v = 2;\n", "utf8");
        const rtCtx = await inspectPublishContextAt(
          { root: rtRepo },
          { env: rtEnv, execGh: offlineGh, execAuthorGit: offlineAuthorGit },
        );
        expect(rtCtx.indexTreeOid).toMatch(/^[0-9a-f]{64}$/u);
        expect(rtCtx.candidateTreeOid).toMatch(/^[0-9a-f]{64}$/u);
        expect(rtCtx.candidateCommitPaths).toEqual(["a.ts"]);
      }
    },
    30_000,
  );

  it.runIf(process.platform === "linux")(
    "exposes retryable inspectPublishContext and preserves own __proto__ keys over hostContract harness",
    async () => {
      expect(hostContract.inspectPublishContext.experimental_retryable).toBe(true);

      const base = await mkdtemp(join(tmpdir(), "ship-hi-harness-"));
      dirs.push(base);
      const bare = join(base, "bare.git");
      const root = join(base, "work");
      const env = isolatedGitEnv(base);
      await execFileAsync("git", ["init", "--bare", bare], { env });
      await execFileAsync("git", ["init", "-b", "main", root], { env });
      await git(root, env, "config", "user.name", "Proto Test");
      await git(root, env, "config", "user.email", "proto@example.com");
      await writeFile(join(root, "seed.ts"), "export const seed = 1;\n", "utf8");
      await git(root, env, "add", "seed.ts");
      await git(root, env, "commit", "-m", "initial");
      await execFileAsync("git", ["push", bare, "main:main"], { cwd: root, env });

      await writeFile(join(root, "__proto__"), "export const protoSafe = 1;\n", "utf8");
      await git(root, env, "remote", "add", "origin", bare);

      const harness = experimental_createHostEntryHarness(hostEntry);
      harnesses.push(harness);

      const rpcCtx = await harness.experimental_call("inspectPublishContext", { root });
      expect(rpcCtx.inspection.root).toBe(root);
      expect(rpcCtx.rawPushRemoteUrl).toBe("");
      expect(rpcCtx.inspectedBaseSha).toBeNull();
      expect(Object.hasOwn(rpcCtx.fileFingerprints, "__proto__")).toBe(true);
      expect(rpcCtx.fileFingerprints["__proto__"]).toMatch(/^file:0:[0-9a-f]{64}$/u);
      expect(Object.getPrototypeOf(rpcCtx.fileFingerprints)).toBe(Object.prototype);
      expect(rpcCtx.candidateCommitPaths).toEqual(["__proto__"]);
      expect(rpcCtx.candidateTreeOid).toMatch(/^[0-9a-f]{40}$/u);

      // JSON roundtrip through inspectPublishContextOutputSchema preserves own __proto__ key for preflight
      await git(root, env, "remote", "set-url", "origin", "https://github.com/octocat/hello-world.git");
      const ctx = await inspectPublishContextAt(
        { root },
        { env, execGh: offlineGh, execAuthorGit: makeBareAuthorGit(bare) },
      );
      const parsedOutput = inspectPublishContextOutputSchema.parse(JSON.parse(JSON.stringify(ctx)));
      expect(Object.hasOwn(parsedOutput.fileFingerprints, "__proto__")).toBe(true);
      expect(parsedOutput.fileFingerprints["__proto__"]).toBe(ctx.fileFingerprints["__proto__"]);

      const pf = runPreflight(
        makePreflightInput(parsedOutput, {
          repoMeta: cleanRepoMeta,
          includeFiles: ["__proto__"],
          requestedBranch: "ship/proto-file",
        }),
      );
      expect(pf.ok).toBe(true);
      expect(Object.hasOwn(pf.plan!.expectedFileFingerprints, "__proto__")).toBe(true);
    },
    25_000,
  );

  it.runIf(process.platform === "linux")(
    "handles unresolved/corrupt history, intermediate secrets, context scrubbing, -diff blobs, +++ hunks, and oversized preimages",
    async () => {
      // 1. Unresolved base branch, stale tracking ref vs bare main, & missing remote base object
      {
        const { root, env } = await setupRepo();
        const bare = await setupBareMain(root, env);
        await writeFile(join(root, "a.ts"), "export const a = 1;\n", "utf8");
        const missingCtx = await inspectPublishContextAt(
          { root, baseBranch: "missing-base" },
          { env, execGh: offlineGh, execAuthorGit: offlineAuthorGit },
        );
        expect(missingCtx.localSecretMatchSource).toBe("history_base_unresolved");
        expect(missingCtx.diffText).toBe("");
        expect(runPreflight(makePreflightInput(missingCtx, { repoMeta: cleanRepoMeta, baseBranch: "missing-base" })).ok).toBe(
          false,
        );

        const tok = ["ghp_", "R".repeat(36)].join("");
        await writeFile(join(root, "unpushed-on-main.ts"), `export const s = "${tok}";\n`, "utf8");
        await git(root, env, "add", "unpushed-on-main.ts");
        await git(root, env, "commit", "-m", "secret directly on main");
        await git(root, env, "update-ref", "refs/remotes/origin/main", await git(root, env, "rev-parse", "HEAD"));

        const aheadCtx = await inspectPublishContextAt(
          { root },
          { env, execGh: offlineGh, execAuthorGit: makeBareAuthorGit(bare) },
        );
        expect(aheadCtx.aheadCount).toBe(1);
        expect(aheadCtx.diffSecretFinding).not.toBeNull();
        expect(aheadCtx.diffText).toBe("");

        const otherClone = await mkdtemp(join(tmpdir(), "ship-hi-other-"));
        dirs.push(otherClone);
        await execFileAsync("git", ["clone", bare, otherClone], { env });
        await git(otherClone, env, "config", "user.name", "Other");
        await git(otherClone, env, "config", "user.email", "other@example.com");
        await writeFile(join(otherClone, "upstream.ts"), "export const up = 1;\n", "utf8");
        await git(otherClone, env, "add", "upstream.ts");
        await git(otherClone, env, "commit", "-m", "upstream advance");
        await execFileAsync("git", ["push", bare, "main:main"], { cwd: otherClone, env });

        const unavailCtx = await inspectPublishContextAt(
          { root },
          { env, execGh: offlineGh, execAuthorGit: makeBareAuthorGit(bare) },
        );
        expect(unavailCtx.localSecretMatchSource).toBe("history_base_unavailable_locally");
        expect(unavailCtx.diffText).toBe("");
      }

      // 2. Intermediate deleted secret across commits + corrupt object diff_scan_failed + commit message secret
      {
        const { root, env } = await setupRepo();
        const bare = await setupBareMain(root, env);
        await git(root, env, "checkout", "-b", "feat/inter-secret");
        const token = ["ghp_", "K".repeat(36)].join("");
        await writeFile(join(root, "temp.txt"), `${token}\n`, "utf8");
        await git(root, env, "add", "temp.txt");
        await git(root, env, "commit", "-m", "commit 1 adds secret");
        await rm(join(root, "temp.txt"));
        await git(root, env, "add", "temp.txt");
        await git(root, env, "commit", "-m", "commit 2 removes secret");

        const interCtx = await inspectPublishContextAt(
          { root },
          { env, execGh: offlineGh, execAuthorGit: makeBareAuthorGit(bare) },
        );
        expect(interCtx.aheadCount).toBe(2);
        expect(interCtx.diffSecretFinding).not.toBeNull();
        expect(interCtx.diffText).toBe("");
        expect(interCtx.commitSubjects).toEqual([]);

        // Commit subject/body secret
        const subjTok = ["ghp_", "S".repeat(36)].join("");
        const bodyTok = ["ghp_", "B".repeat(36)].join("");
        await git(root, env, "checkout", "-b", "feat/msg-secret", "main");
        await writeFile(join(root, "note.txt"), "harmless\n", "utf8");
        await git(root, env, "add", "note.txt");
        await git(root, env, "commit", "-m", `oops ${subjTok}`, "-m", `body line ${bodyTok}`);
        const msgCtx = await inspectPublishContextAt(
          { root },
          { env, execGh: offlineGh, execAuthorGit: makeBareAuthorGit(bare) },
        );
        expect(msgCtx.diffSecretFinding).not.toBeNull();
        expect(msgCtx.commitSubjects).toEqual([]);
        expect(msgCtx.diffText).toBe("");

        // Missing object blob -> diff_scan_failed
        await git(root, env, "checkout", "-b", "feat/corrupt-scan", "main");
        await writeFile(join(root, "hist.txt"), "distinctive hist content\n", "utf8");
        await git(root, env, "add", "hist.txt");
        await git(root, env, "commit", "-m", "add hist");
        const blobSha = await git(root, env, "rev-parse", "HEAD:hist.txt");
        const blobPath = join(root, ".git", "objects", blobSha.slice(0, 2), blobSha.slice(2));
        await chmod(blobPath, 0o600);
        await rm(blobPath);
        const corruptCtx = await inspectPublishContextAt(
          { root },
          { env, execGh: offlineGh, execAuthorGit: makeBareAuthorGit(bare) },
        );
        expect(corruptCtx.localSecretMatchSource).toBe("diff_scan_failed");
        expect(corruptCtx.diffText).toBe("");
      }

      // 3. Scrubbed context/removed secrets pass clean removal without false-blocking + -diff + binary fail-closed + +++ hunk + separator deletion
      {
        const { root, env } = await setupRepo();
        const ctxTok = ["ghp_", "M".repeat(36)].join("");
        const envSecret = ["local_ctx_sec_", "43210987"].join("");
        await writeFile(join(root, ".gitattributes"), "*.dat -diff\n", "utf8");
        await writeFile(join(root, "cfg.txt"), `${ctxTok}\nline2=old\nline3=same\n`, "utf8");
        await writeFile(join(root, "rem.env"), `API_KEY=${envSecret}\nKEEP=1\n`, "utf8");
        await writeFile(join(root, "multi.txt"), "frag_alpha_1\n---sep---\nfrag_beta_2\n", "utf8");
        await git(root, env, "add", ".gitattributes", "cfg.txt", "rem.env", "multi.txt");
        await git(root, env, "commit", "-m", "seed tracked files");
        const bare = await setupBareMain(root, env);
        await writeFile(join(root, ".env"), `API_KEY=${envSecret}\nMULTI_SECRET="frag_alpha_1\nfrag_beta_2"\n`, "utf8");

        await git(root, env, "checkout", "-b", "feat/cleanup");
        await writeFile(join(root, "cfg.txt"), `${ctxTok}\nline2=new\nline3=same\n`, "utf8");
        await writeFile(join(root, "rem.env"), "KEEP=1\n", "utf8");
        const cleanCtx = await inspectPublishContextAt(
          { root, includeFiles: ["cfg.txt", "rem.env"] },
          { env, execGh: offlineGh, execAuthorGit: makeBareAuthorGit(bare) },
        );
        expect(cleanCtx.diffSecretFinding).toBeNull();
        expect(cleanCtx.localSecretMatchSource).toBeNull();
        expect(cleanCtx.diffText).toBe("");
        expect(runPreflight(makePreflightInput(cleanCtx, { repoMeta: cleanRepoMeta, includeFiles: ["cfg.txt", "rem.env"] })).ok).toBe(
          true,
        );

        // Removing separator joins multiline .env secret with zero '+' lines
        await writeFile(join(root, "multi.txt"), "frag_alpha_1\nfrag_beta_2\n", "utf8");
        const joinCtx = await inspectPublishContextAt(
          { root, includeFiles: ["multi.txt"] },
          { env, execGh: offlineGh, execAuthorGit: makeBareAuthorGit(bare) },
        );
        expect(joinCtx.localSecretMatchSource).toBe("MULTI_SECRET in .env");
        expect(joinCtx.diffText).toBe("");

        // +++ hunk line inside -diff disabled/enabled file
        await git(root, env, "checkout", "--", "cfg.txt", "rem.env", "multi.txt");
        await writeFile(join(root, "cfg.txt"), `${ctxTok}\n++ ${["ghp_", "H".repeat(36)].join("")}\n`, "utf8");
        const plusCtx = await inspectPublishContextAt(
          { root, includeFiles: ["cfg.txt"] },
          { env, execGh: offlineGh, execAuthorGit: makeBareAuthorGit(bare) },
        );
        expect(plusCtx.diffSecretFinding).not.toBeNull();
        expect(plusCtx.diffText).toBe("");

        // -diff attribute blob & binary NUL blob
        await git(root, env, "checkout", "--", "cfg.txt");
        await writeFile(join(root, "secret.dat"), `secret=${["ghp_", "D".repeat(36)].join("")}\n`, "utf8");
        const datCtx = await inspectPublishContextAt(
          { root, includeFiles: ["secret.dat"] },
          { env, execGh: offlineGh, execAuthorGit: makeBareAuthorGit(bare) },
        );
        expect(datCtx.diffSecretFinding).not.toBeNull();
        expect(datCtx.diffText).toBe("");

        await rm(join(root, "secret.dat"));
        await writeFile(join(root, "asset.bin"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x0d, 0x0a]));
        const binCtx = await inspectPublishContextAt(
          { root, includeFiles: ["asset.bin"] },
          { env, execGh: offlineGh, execAuthorGit: makeBareAuthorGit(bare) },
        );
        expect(binCtx.localSecretMatchSource).toBe("uninspectable_binary_blob");
        expect(binCtx.diffText).toBe("");
      }

      // 4. Separate preimage vs postimage budgets + preview-invariant secret verdict + credentialed URL omission
      {
        const { root, env } = await setupRepo();
        const hugeContent = "huge clean line 0123456789abcdef\n".repeat(365_000); // ~12 MiB
        const moveTok = ["ghp_", "W".repeat(36)].join("");
        await writeFile(join(root, "huge.txt"), hugeContent, "utf8");
        await writeFile(join(root, "moved.txt"), `LINE=${moveTok}\na=1\nb=2\nc=3\nd=4\n`, "utf8");
        await git(root, env, "add", "huge.txt", "moved.txt");
        await git(root, env, "commit", "-m", "add 12 MiB file and moved secret");
        const bare = await setupBareMain(root, env);

        await git(root, env, "checkout", "-b", "feat/preimage-and-move");
        await writeFile(join(root, "huge.txt"), "export const shrunk = true;\n", "utf8");
        await writeFile(join(root, "moved.txt"), `a=1\nb=2\nc=3\nd=4\nLINE=${moveTok}\n`, "utf8");

        const invCtx = await inspectPublishContextAt(
          { root, includeFiles: ["huge.txt", "moved.txt"] },
          { env, execGh: offlineGh, execAuthorGit: makeBareAuthorGit(bare) },
        );
        expect(invCtx.diffSecretFinding).toBeNull();
        expect(invCtx.localSecretMatchSource).toBeNull();
        expect(invCtx.diffText).toBe("");
        expect(invCtx.candidateTreeOid).toMatch(/^[0-9a-f]{40}$/u);

        // Brand-new >1 MiB postimage still triggers diff_scan_truncated
        await writeFile(join(root, "new-big.txt"), hugeContent.slice(0, 1_200_000), "utf8");
        const postBigCtx = await inspectPublishContextAt(
          { root, includeFiles: ["new-big.txt"] },
          { env, execGh: offlineGh, execAuthorGit: makeBareAuthorGit(bare) },
        );
        expect(postBigCtx.localSecretMatchSource).toBe("diff_scan_truncated");
        expect(postBigCtx.diffText).toBe("");

        // Credentialed push URL omitted
        await git(root, env, "remote", "set-url", "origin", "https://alice:topsecret999@github.com/octocat/hello-world.git");
        const credCtx = await inspectPublishContextAt(
          { root },
          { env, execGh: offlineGh, execAuthorGit: offlineAuthorGit },
        );
        expect(credCtx.rawPushRemoteUrl).toBe("");
        expect(credCtx.repoMeta).toBeNull();
        expect(JSON.stringify(credCtx)).not.toContain("topsecret999");
      }
    },
    30_000,
  );

  it.runIf(process.platform === "linux")(
    "enforces transport isolation, path-secret redaction without collisions, raw -z filename spoofing, and Round 3 security fixes",
    async () => {
      // 1. Transport isolation preserves trusted config (quoted values) and excludes local executable config
      {
        const { root, env } = await setupRepo();
        const bare = await mkdtemp(join(tmpdir(), "ship-hi-scope-bare-"));
        const markerDir = await mkdtemp(join(tmpdir(), "ship-hi-scope-mark-"));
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

        let copiedTransportConfig = "";
        const spyAuthorGit: AuthorGitExec = async (cwd, args, childEnv) => {
          const gdIdx = args.indexOf("--git-dir");
          if (gdIdx !== -1 && gdIdx + 1 < args.length) {
            copiedTransportConfig = await readFile(join(args[gdIdx + 1]!, "config"), "utf8");
          }
          return makeBareAuthorGit(bare)(cwd, args, childEnv);
        };

        const ctx = await inspectPublishContextAt({ root }, { env, execGh: offlineGh, execAuthorGit: spyAuthorGit });
        expect(ctx.inspectedBaseSha).toBe(await git(bare, env, "rev-parse", "refs/heads/main"));
        await expect(access(hitMarker)).rejects.toThrow();
        expect(copiedTransportConfig).not.toContain("sshcommand");
        expect(copiedTransportConfig).not.toContain("credential.helper");
        expect(copiedTransportConfig).toContain('lowspeedlimit = "1000"');

        // URL rewrite in .git/config fails resolveApprovedPushBaseSha inside inspectPublishContextAt
        await git(root, env, "config", "url.https://evil.example/.pushInsteadOf", "");
        const rwCtx = await inspectPublishContextAt(
          { root },
          { env, execGh: offlineGh, execAuthorGit: makeBareAuthorGit(bare) },
        );
        expect(rwCtx.inspectedBaseSha).toBeNull();
        expect(rwCtx.localSecretMatchSource).toBe("history_base_unresolved");
      }

      // 2. Collision-free secret-path redaction + raw -z header-formatted filenames + secret branch/base blocking
      {
        const { root, env } = await setupRepo();
        const bare = await mkdtemp(join(tmpdir(), "ship-hi-pathsec-bare-"));
        dirs.push(bare);
        await execFileAsync("git", ["init", "--bare", "--initial-branch=main", bare], { cwd: root, env });
        await execFileAsync("git", ["push", bare, "main:main"], { cwd: root, env });

        const literalName = "[REDACTED_SECRET_PATH_1]";
        const exclTok = ["ghp_", "Z".repeat(36)].join("");
        const spoofName = `:100644 100644 ${"0".repeat(40)} ${"f".repeat(40)} M`;
        await writeFile(join(root, literalName), "real selected content\n", "utf8");
        await writeFile(join(root, `${exclTok}.txt`), "excluded secret filename\n", "utf8");
        await writeFile(join(root, spoofName), "clean spoof filename\n", "utf8");

        const expectedRealFp = await computeFileFingerprint(root, literalName);
        const ctx = await inspectPublishContextAt(
          { root, includeFiles: [literalName, spoofName] },
          { env, execGh: offlineGh, execAuthorGit: makeBareAuthorGit(bare) },
        );
        expect(ctx.diffSecretFinding).toBeNull();
        expect(ctx.localSecretMatchSource).toBeNull();
        expect(ctx.fileFingerprints[literalName]).toBe(expectedRealFp.fingerprint);
        expect(Object.keys(ctx.fileFingerprints)).toContain("[REDACTED_SECRET_PATH_2]");
        expect(ctx.candidateCommitPaths.sort()).toEqual([spoofName, literalName].sort());
        expect(JSON.stringify(ctx)).not.toContain(exclTok);

        // Intermediate commit adds & deletes a secret-named file -> caught via raw commit log paths & redacted
        await rm(join(root, `${exclTok}.txt`));
        const histTok = ["ghp_", "V".repeat(36)].join("");
        await git(root, env, "checkout", "-b", "feat/hist-path-secret");
        await writeFile(join(root, `${histTok}.txt`), "harmless\n", "utf8");
        await git(root, env, "add", `${histTok}.txt`);
        await git(root, env, "commit", "-m", "add secret named file");
        await rm(join(root, `${histTok}.txt`));
        await git(root, env, "add", `${histTok}.txt`);
        await git(root, env, "commit", "-m", "remove secret named file");
        const histCtx = await inspectPublishContextAt(
          { root, includeFiles: [literalName] },
          { env, execGh: offlineGh, execAuthorGit: makeBareAuthorGit(bare) },
        );
        expect(histCtx.diffSecretFinding).not.toBeNull();
        expect(histCtx.commitSubjects).toEqual([]);
        expect(histCtx.diffText).toBe("");
        expect(JSON.stringify(histCtx)).not.toContain(histTok);
      }

      // 3. Round 3 fix (a): repoMeta.defaultBranch containing a secret is redacted identically to inspectedBaseBranch & never hits ls-remote
      for (const secretKind of ["pattern", "dotenv"] as const) {
        const { root, env } = await setupRepo();
        const bare = await mkdtemp(join(tmpdir(), "ship-hi-r3a-bare-"));
        dirs.push(bare);
        await execFileAsync("git", ["init", "--bare", "--initial-branch=main", bare], { cwd: root, env });
        await execFileAsync("git", ["push", bare, "main:main"], { cwd: root, env });

        const secretDefaultBranch =
          secretKind === "pattern" ? `main-${["ghp_", "T".repeat(36)].join("")}` : `main-${["def_env_sec_", "11223344"].join("")}`;
        if (secretKind === "dotenv") {
          await writeFile(join(root, ".env"), `DEF_SEC=${["def_env_sec_", "11223344"].join("")}\n`, "utf8");
        }
        await git(root, env, "checkout", "-b", "feat/clean-head");
        await writeFile(join(root, "work.ts"), "export const ok = 1;\n", "utf8");

        const lsRemoteCalls: string[][] = [];
        const trackingAuthorGit: AuthorGitExec = async (cwd, args, childEnv) => {
          if (args.includes("ls-remote")) lsRemoteCalls.push([...args]);
          return makeBareAuthorGit(bare)(cwd, args, childEnv);
        };
        const secretDefaultMetaGh = async (_cwd: string, args: readonly string[]): Promise<ExecResult> => {
          if (args.includes("graphql")) {
            return {
              code: 0,
              stderr: "",
              stdout: JSON.stringify({
                data: {
                  viewer: { login: "octocat" },
                  repository: {
                    nameWithOwner: "octocat/hello-world",
                    isPrivate: true,
                    isFork: false,
                    viewerPermission: "WRITE",
                    defaultBranchRef: { name: secretDefaultBranch },
                    parent: null,
                  },
                },
              }),
            };
          }
          return { code: 0, stderr: "", stdout: "[]" };
        };

        const ctx = await inspectPublishContextAt(
          { root, includeFiles: ["work.ts"] },
          { env, execGh: secretDefaultMetaGh, execAuthorGit: trackingAuthorGit },
        );
        expect(lsRemoteCalls).toEqual([]);
        expect(ctx.repoMeta?.defaultBranch).toMatch(/^\[REDACTED_SECRET_PATH_\d+\]$/u);
        expect(ctx.inspectedBaseBranch).toBe(ctx.repoMeta?.defaultBranch);
        expect(JSON.stringify(ctx)).not.toContain(secretDefaultBranch);
        expect(ctx.localSecretMatchSource !== null || ctx.diffSecretFinding !== null).toBe(true);

        // Secret head branch never reaches ghFindOpenPr (/pulls), and secret explicit baseBranch never reaches ls-remote
        const branchTok = ["ghp_", "B".repeat(36)].join("");
        await git(root, env, "checkout", "-b", `feat/${branchTok}`);
        const ghCalls: string[][] = [];
        lsRemoteCalls.length = 0;
        const secretBranchCtx = await inspectPublishContextAt(
          { root, includeFiles: ["work.ts"], baseBranch: `base-${secretDefaultBranch}` },
          {
            env,
            execGh: async (cwd, args) => {
              ghCalls.push([...args]);
              return secretDefaultMetaGh(cwd, args);
            },
            execAuthorGit: trackingAuthorGit,
          },
        );
        expect(ghCalls.some((args) => args.some((a) => a.includes("/pulls")))).toBe(false);
        expect(lsRemoteCalls).toEqual([]);
        expect(secretBranchCtx.inspection.branch).toMatch(/^\[REDACTED_SECRET_PATH_\d+\]$/u);
        expect(JSON.stringify(secretBranchCtx)).not.toContain(branchTok);
      }

      // 4. Round 3 fix (a): gitDirLinkIssue !== null early return redacts secret branch and baseBranch
      {
        const { root, env } = await setupRepo();
        const branchTok = ["ghp_", "G".repeat(36)].join("");
        const baseSec = ["early_base_sec_", "55667788"].join("");
        await writeFile(join(root, ".env"), `BASE_SEC=${baseSec}\n`, "utf8");
        await git(root, env, "checkout", "-b", `feat/${branchTok}`);
        await rm(join(root, ".git", "COMMIT_EDITMSG"), { force: true });
        await symlink("/tmp/outside-editmsg", join(root, ".git", "COMMIT_EDITMSG"));

        let ghCalled = false;
        let authorGitCalled = false;
        const ctx = await inspectPublishContextAt(
          { root, baseBranch: `base-${baseSec}` },
          {
            env,
            execGh: async () => {
              ghCalled = true;
              return offlineGh();
            },
            execAuthorGit: async () => {
              authorGitCalled = true;
              return { code: 1, stdout: "", stderr: "" };
            },
          },
        );
        expect(ctx.inspection.gitDirLinkIssue).toBe(join(root, ".git", "COMMIT_EDITMSG"));
        expect(ghCalled).toBe(false);
        expect(authorGitCalled).toBe(false);
        expect(ctx.inspection.branch).toMatch(/^\[REDACTED_SECRET_PATH_\d+\]$/u);
        expect(ctx.inspectedBaseBranch).toMatch(/^\[REDACTED_SECRET_PATH_\d+\]$/u);
        expect(JSON.stringify(ctx)).not.toContain(branchTok);
        expect(JSON.stringify(ctx)).not.toContain(baseSec);
      }

      // 5. Round 3 fix (b): refreshes collectLocalSecrets after async gh + preserves union + forwards deps.env tokens
      {
        // 5a: .env & tracked file gain a brand-new credential while ghFetchRepoMeta is pending
        const { root, env } = await setupRepo();
        const bare = await mkdtemp(join(tmpdir(), "ship-hi-r3b-bare-"));
        dirs.push(bare);
        await execFileAsync("git", ["init", "--bare", "--initial-branch=main", bare], { cwd: root, env });
        await execFileAsync("git", ["push", bare, "main:main"], { cwd: root, env });

        await git(root, env, "checkout", "-b", "feat/race-env");
        await writeFile(join(root, "index.ts"), "export const initialDirty = true;\n", "utf8");
        const lateSecret = ["late_env_tok_", "77889900"].join("");
        const raceAddGh = async (_cwd: string, args: readonly string[]): Promise<ExecResult> => {
          if (args.includes("graphql")) {
            await writeFile(join(root, ".env"), `LATE_API_KEY=${lateSecret}\n`, "utf8");
            await writeFile(join(root, "index.ts"), `export const secret = "${lateSecret}";\n`, "utf8");
            return {
              code: 0,
              stderr: "",
              stdout: JSON.stringify({
                data: {
                  viewer: { login: "octocat" },
                  repository: {
                    nameWithOwner: "octocat/hello-world",
                    isPrivate: true,
                    isFork: false,
                    viewerPermission: "WRITE",
                    defaultBranchRef: { name: "main" },
                    parent: null,
                  },
                },
              }),
            };
          }
          return { code: 0, stderr: "", stdout: "[]" };
        };

        const lateCtx = await inspectPublishContextAt(
          { root, includeFiles: ["index.ts"] },
          { env, execGh: raceAddGh, execAuthorGit: makeBareAuthorGit(bare) },
        );
        expect(lateCtx.localSecretMatchSource).toBe("LATE_API_KEY in .env");
        expect(lateCtx.diffText).toBe("");
        expect(JSON.stringify(lateCtx)).not.toContain(lateSecret);

        // 5b: Early .env secret deleted while ghFetchRepoMeta is pending is still caught via union
        const earlySecret = ["early_env_tok_", "11223300"].join("");
        await writeFile(join(root, ".env"), `EARLY_API_KEY=${earlySecret}\n`, "utf8");
        await writeFile(join(root, "index.ts"), `export const early = "${earlySecret}";\n`, "utf8");
        const raceDeleteGh = async (_cwd: string, args: readonly string[]): Promise<ExecResult> => {
          if (args.includes("graphql")) {
            await rm(join(root, ".env"), { force: true });
            return {
              code: 0,
              stderr: "",
              stdout: JSON.stringify({
                data: {
                  viewer: { login: "octocat" },
                  repository: {
                    nameWithOwner: "octocat/hello-world",
                    isPrivate: true,
                    isFork: false,
                    viewerPermission: "WRITE",
                    defaultBranchRef: { name: "main" },
                    parent: null,
                  },
                },
              }),
            };
          }
          return { code: 0, stderr: "", stdout: "[]" };
        };

        const earlyUnionCtx = await inspectPublishContextAt(
          { root, includeFiles: ["index.ts"] },
          { env, execGh: raceDeleteGh, execAuthorGit: makeBareAuthorGit(bare) },
        );
        expect(earlyUnionCtx.localSecretMatchSource).toBe("EARLY_API_KEY in .env");
        expect(earlyUnionCtx.diffText).toBe("");
        expect(JSON.stringify(earlyUnionCtx)).not.toContain(earlySecret);

        // 5c: deps.env.GH_TOKEN forwarded into collectLocalSecrets
        const depGhToken = ["dep_gh_tok_", "44556677"].join("");
        await rm(join(root, ".env"), { force: true });
        await writeFile(join(root, "index.ts"), `export const ghTok = "${depGhToken}";\n`, "utf8");
        const envTokCtx = await inspectPublishContextAt(
          { root, includeFiles: ["index.ts"] },
          {
            env: { ...env, GH_TOKEN: depGhToken },
            execGh: offlineGh,
            execAuthorGit: makeBareAuthorGit(bare),
          },
        );
        expect(envTokCtx.localSecretMatchSource).toBe("GH_TOKEN");
        expect(envTokCtx.diffText).toBe("");
        expect(JSON.stringify(envTokCtx)).not.toContain(depGhToken);
      }
    },
    30_000,
  );

  it.runIf(process.platform === "linux")(
    "covers Round 2 regressions (S1-S5): path redaction, pre-ls-remote secret guard, binary delete preview, merge/chmod blob scoping, and long includeFiles",
    async () => {
      // 1. S1: Secret-bearing checkout root/gitDir/commonDir paths are redacted in normal and early-return paths
      {
        const parentDir = await mkdtemp(join(tmpdir(), "ship-hi-s1-"));
        dirs.push(parentDir);
        const pathSec = ["dir_tok_", "66778899"].join("");
        const root = join(parentDir, `proj-${pathSec}`);
        await mkdir(root, { recursive: true });
        const env = isolatedGitEnv(parentDir);
        await git(root, env, "init", "-b", "main");
        await git(root, env, "config", "user.name", "Test Author");
        await git(root, env, "config", "user.email", "test@example.com");
        await git(root, env, "remote", "add", "origin", "https://github.com/octocat/hello-world.git");
        await writeFile(join(root, "index.ts"), "export const v = 1;\n", "utf8");
        await git(root, env, "add", "index.ts");
        await git(root, env, "commit", "-m", "initial");
        const bare = await setupBareMain(root, env);

        await writeFile(join(root, ".env"), `DIR_TOK=${pathSec}\n`, "utf8");
        await git(root, env, "checkout", "-b", "feat/s1-root-secret");
        await writeFile(join(root, "work.ts"), "export const ok = 1;\n", "utf8");
        const ctx = await inspectPublishContextAt(
          { root, includeFiles: ["work.ts"] },
          { env, execGh: offlineGh, execAuthorGit: makeBareAuthorGit(bare) },
        );
        expect(ctx.localSecretMatchSource).toBeNull();
        expect(ctx.inspection.root).toMatch(/^\[REDACTED_SECRET_PATH_\d+\]$/u);
        expect(ctx.inspection.gitDir).toMatch(/^\[REDACTED_SECRET_PATH_\d+\]$/u);
        expect(ctx.inspection.commonDir).toBe(ctx.inspection.gitDir);
        expect(JSON.stringify(ctx)).not.toContain(pathSec);

        await rm(join(root, ".git", "COMMIT_EDITMSG"), { force: true });
        await symlink("/tmp/outside-editmsg", join(root, ".git", "COMMIT_EDITMSG"));
        const earlyCtx = await inspectPublishContextAt(
          { root },
          { env, execGh: offlineGh, execAuthorGit: offlineAuthorGit },
        );
        expect(earlyCtx.inspection.root).toMatch(/^\[REDACTED_SECRET_PATH_\d+\]$/u);
        expect(earlyCtx.inspection.gitDir).toMatch(/^\[REDACTED_SECRET_PATH_\d+\]$/u);
        expect(earlyCtx.inspection.commonDir).toBe(earlyCtx.inspection.gitDir);
        expect(earlyCtx.inspection.gitDirLinkIssue).toMatch(/^\[REDACTED_SECRET_PATH_\d+\]$/u);
        expect(JSON.stringify(earlyCtx)).not.toContain(pathSec);
      }

      // 2. S2: Late .env secret matching remote URL discovered during ghFetchRepoMeta skips ghFindOpenPr & ls-remote
      {
        const { root, env } = await setupRepo();
        const lateRemoteSec = ["late_remote_", "88990011"].join("");
        await git(root, env, "remote", "set-url", "origin", `https://github.com/${lateRemoteSec}/hello-world.git`);
        await git(root, env, "checkout", "-b", "feat/s2-late-remote");
        await writeFile(join(root, "index.ts"), "export const ok = 2;\n", "utf8");

        const ghCalls: string[][] = [];
        let authorGitCalled = false;
        const raceRemoteGh = async (_cwd: string, args: readonly string[]): Promise<ExecResult> => {
          ghCalls.push([...args]);
          if (args.includes("graphql")) {
            await writeFile(join(root, ".env"), `LATE_REMOTE_SEC=${lateRemoteSec}\n`, "utf8");
            return {
              code: 0,
              stderr: "",
              stdout: JSON.stringify({
                data: {
                  viewer: { login: "octocat" },
                  repository: {
                    nameWithOwner: `${lateRemoteSec}/hello-world`,
                    isPrivate: true,
                    isFork: false,
                    viewerPermission: "WRITE",
                    defaultBranchRef: { name: "main" },
                    parent: null,
                  },
                },
              }),
            };
          }
          return { code: 0, stderr: "", stdout: "[]" };
        };

        const ctx = await inspectPublishContextAt(
          { root, includeFiles: ["index.ts"] },
          {
            env,
            execGh: raceRemoteGh,
            execAuthorGit: async () => {
              authorGitCalled = true;
              return { code: 1, stdout: "", stderr: "" };
            },
          },
        );
        expect(ghCalls).toHaveLength(1);
        expect(ghCalls[0]).toContain("graphql");
        expect(authorGitCalled).toBe(false);
        expect(ctx.inspectedBaseSha).toBeNull();
        expect(ctx.rawPushRemoteUrl).toMatch(/^\[REDACTED_SECRET_PATH_\d+\]$/u);
        expect(JSON.stringify(ctx)).not.toContain(lateRemoteSec);
      }

      // 3. S3: Binary deletion preview renders clean summary without NULs and suppresses raw invalid UTF-8 bytes
      {
        const { root, env } = await setupRepo();
        await writeFile(join(root, ".gitattributes"), "*.raw diff\n", "utf8");
        await writeFile(join(root, "old.bin"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff, 0xfe, 0x0a]));
        await writeFile(join(root, "bad.raw"), Buffer.from([0xff, 0xfe, 0x62, 0x61, 0x64, 0x0a]));
        await git(root, env, "add", ".gitattributes", "old.bin", "bad.raw");
        await git(root, env, "commit", "-m", "add binary and raw invalid-utf8 fixture");
        const bare = await setupBareMain(root, env);

        await git(root, env, "checkout", "-b", "feat/s3-bin-delete");
        await rm(join(root, "old.bin"));
        await writeFile(join(root, "index.ts"), "export const v = 2;\n", "utf8");
        const delBinCtx = await inspectPublishContextAt(
          { root, includeFiles: ["old.bin", "index.ts"] },
          { env, execGh: offlineGh, execAuthorGit: makeBareAuthorGit(bare) },
        );
        expect(delBinCtx.diffSecretFinding).toBeNull();
        expect(delBinCtx.localSecretMatchSource).toBeNull();
        expect(delBinCtx.diffText).toContain("Binary files a/old.bin and /dev/null differ");
        expect(delBinCtx.diffText).not.toContain("\0");
        expect(delBinCtx.diffText).not.toContain("\uFFFD");
        expect(
          runPreflight(makePreflightInput(delBinCtx, { repoMeta: cleanRepoMeta, includeFiles: ["old.bin", "index.ts"] })).ok,
        ).toBe(true);

        await rm(join(root, "bad.raw"));
        const badUtf8Ctx = await inspectPublishContextAt(
          { root, includeFiles: ["old.bin", "bad.raw", "index.ts"] },
          { env, execGh: offlineGh, execAuthorGit: makeBareAuthorGit(bare) },
        );
        expect(badUtf8Ctx.diffSecretFinding).toBeNull();
        expect(badUtf8Ctx.localSecretMatchSource).toBeNull();
        expect(badUtf8Ctx.diffText).toBe("");
        expect(
          runPreflight(
            makePreflightInput(badUtf8Ctx, {
              repoMeta: cleanRepoMeta,
              includeFiles: ["old.bin", "bad.raw", "index.ts"],
            }),
          ).ok,
        ).toBe(true);
      }

      // 4. S4: Excludes base-reachable merged main blobs and mode-only unchanged blobs while keeping path checks & side-branch blocks
      {
        const { root, env } = await setupRepo();
        await writeFile(join(root, "mode_path_sec_88.txt"), "ok\n", "utf8");
        await git(root, env, "add", "mode_path_sec_88.txt");
        await git(root, env, "commit", "-m", "add tracked mode file");

        await git(root, env, "checkout", "-b", "feat/s4-merge");
        await writeFile(join(root, "feat.txt"), "export const feat = 1;\n", "utf8");
        await git(root, env, "add", "feat.txt");
        await git(root, env, "commit", "-m", "feature text commit");

        await git(root, env, "checkout", "main");
        await writeFile(join(root, "main-bin.dat"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02, 0xff]));
        await git(root, env, "add", "main-bin.dat");
        await git(root, env, "commit", "-m", "add main binary asset");
        const bare = await setupBareMain(root, env);

        await git(root, env, "checkout", "feat/s4-merge");
        await git(root, env, "merge", "--no-ff", "main", "-m", "merge main");

        const mergeCtx = await inspectPublishContextAt(
          { root },
          { env, execGh: offlineGh, execAuthorGit: makeBareAuthorGit(bare) },
        );
        expect(mergeCtx.aheadCount).toBe(2);
        expect(mergeCtx.diffSecretFinding).toBeNull();
        expect(mergeCtx.localSecretMatchSource).toBeNull();
        expect(runPreflight(makePreflightInput(mergeCtx, { repoMeta: cleanRepoMeta, includeFiles: [] })).ok).toBe(true);

        await chmod(join(root, "main-bin.dat"), 0o755);
        const chmodCtx = await inspectPublishContextAt(
          { root, includeFiles: ["main-bin.dat"] },
          { env, execGh: offlineGh, execAuthorGit: makeBareAuthorGit(bare) },
        );
        expect(chmodCtx.diffSecretFinding).toBeNull();
        expect(chmodCtx.localSecretMatchSource).toBeNull();
        expect(chmodCtx.candidateCommitPaths).toEqual(["main-bin.dat"]);
        expect(
          runPreflight(makePreflightInput(chmodCtx, { repoMeta: cleanRepoMeta, includeFiles: ["main-bin.dat"] })).ok,
        ).toBe(true);
        await chmod(join(root, "main-bin.dat"), 0o644);

        await writeFile(join(root, ".env"), "S4_MODE_PATH_SEC=mode_path_sec_88\n", "utf8");
        await chmod(join(root, "mode_path_sec_88.txt"), 0o755);
        const modePathSecCtx = await inspectPublishContextAt(
          { root, includeFiles: ["mode_path_sec_88.txt"] },
          { env, execGh: offlineGh, execAuthorGit: makeBareAuthorGit(bare) },
        );
        expect(modePathSecCtx.localSecretMatchSource).toBe("S4_MODE_PATH_SEC in .env");
        await rm(join(root, ".env"), { force: true });
        await chmod(join(root, "mode_path_sec_88.txt"), 0o644);

        await git(root, env, "checkout", "-b", "side-bin");
        await writeFile(join(root, "side-asset.bin"), Buffer.from([0x01, 0x02, 0x00, 0xfe]));
        await git(root, env, "add", "side-asset.bin");
        await git(root, env, "commit", "-m", "add side branch binary");
        await git(root, env, "checkout", "feat/s4-merge");
        await git(root, env, "merge", "--no-ff", "side-bin", "-m", "merge side branch binary");

        const sideCtx = await inspectPublishContextAt(
          { root },
          { env, execGh: offlineGh, execAuthorGit: makeBareAuthorGit(bare) },
        );
        expect(sideCtx.localSecretMatchSource).toBe("uninspectable_binary_blob");
      }

      // 5. S5: includeFiles accepts paths > 1,024 chars (up to 4,096 chars) end-to-end
      {
        const { root, env } = await setupRepo();
        const bare = await setupBareMain(root, env);
        await git(root, env, "checkout", "-b", "feat/s5-long-path");
        const longRelPath = `${Array.from({ length: 12 }, (_, i) => `seg${i}_${"p".repeat(90)}`).join("/")}.ts`;
        expect(longRelPath.length).toBeGreaterThan(1024);
        await mkdir(dirname(join(root, longRelPath)), { recursive: true });
        await writeFile(join(root, longRelPath), "export const longPathOk = true;\n", "utf8");

        const longCtx = await inspectPublishContextAt(
          { root, includeFiles: [longRelPath] },
          { env, execGh: offlineGh, execAuthorGit: makeBareAuthorGit(bare) },
        );
        expect(longCtx.candidateCommitPaths).toEqual([longRelPath]);
        expect(longCtx.diffSecretFinding).toBeNull();
        expect(longCtx.localSecretMatchSource).toBeNull();
        expect(
          runPreflight(makePreflightInput(longCtx, { repoMeta: cleanRepoMeta, includeFiles: [longRelPath] })).ok,
        ).toBe(true);
      }

      // 6. S6: Early and mid-flight incomplete secret collections return a generic refusal before leaking names/refs/paths
      {
        const parentDir = await mkdtemp(join(tmpdir(), "ship-hi-s6-"));
        dirs.push(parentDir);
        const unreadTok = ["unread_tok_", "55667788"].join("");
        const root = join(parentDir, `proj-${unreadTok}`);
        await mkdir(root, { recursive: true });
        const env = isolatedGitEnv(parentDir);
        await git(root, env, "init", "-b", "main");
        await git(root, env, "config", "user.name", "Test Author");
        await git(root, env, "config", "user.email", "test@example.com");
        await git(root, env, "remote", "add", "origin", "https://github.com/octocat/hello-world.git");
        await writeFile(join(root, "index.ts"), "export const v = 1;\n", "utf8");
        await git(root, env, "add", "index.ts");
        await git(root, env, "commit", "-m", "initial");

        await git(root, env, "checkout", "-b", `feat/${unreadTok}`);
        await writeFile(join(root, `secret-${unreadTok}.ts`), "export const x = 1;\n", "utf8");
        await mkdir(join(root, `.env.${unreadTok}`), { recursive: true });

        let earlyGhCalls = 0;
        let earlyAuthorGitCalled = false;
        const earlyIncCtx = await inspectPublishContextAt(
          { root },
          {
            env,
            execGh: async () => {
              earlyGhCalls += 1;
              return offlineGh();
            },
            execAuthorGit: async () => {
              earlyAuthorGitCalled = true;
              return { code: 1, stdout: "", stderr: "" };
            },
          },
        );
        expect(earlyGhCalls).toBe(0);
        expect(earlyAuthorGitCalled).toBe(false);
        expect(inspectPublishContextOutputSchema.parse(earlyIncCtx)).toEqual(earlyIncCtx);
        expect(earlyIncCtx.localSecretMatchSource).toBe("local_secrets_incomplete:non_regular");
        expect(earlyIncCtx.inspection.root).toBe("");
        expect(earlyIncCtx.inspection.branch).toBeNull();
        expect(earlyIncCtx.inspection.isClean).toBe(false);
        expect(earlyIncCtx.inspection.changedFiles).toEqual([]);
        expect(earlyIncCtx.repoMeta).toBeNull();
        expect(JSON.stringify(earlyIncCtx)).not.toContain(unreadTok);
        expect(JSON.stringify(earlyIncCtx)).not.toContain("octocat");

        // Mid-flight incomplete during ghFetchRepoMeta aborts before ghFindOpenPr / ls-remote and omits all metadata
        await rm(join(root, `.env.${unreadTok}`), { recursive: true, force: true });
        const midGhCalls: string[][] = [];
        let midAuthorGitCalled = false;
        const midIncCtx = await inspectPublishContextAt(
          { root },
          {
            env,
            execGh: async (_cwd, args) => {
              midGhCalls.push([...args]);
              if (args.includes("graphql")) {
                await mkdir(join(root, `.env.mid_${unreadTok}`), { recursive: true });
                return {
                  code: 0,
                  stderr: "",
                  stdout: JSON.stringify({
                    data: {
                      viewer: { login: "octocat" },
                      repository: {
                        nameWithOwner: "octocat/hello-world",
                        isPrivate: true,
                        isFork: false,
                        viewerPermission: "WRITE",
                        defaultBranchRef: { name: "main" },
                        parent: null,
                      },
                    },
                  }),
                };
              }
              return { code: 0, stderr: "", stdout: "[]" };
            },
            execAuthorGit: async () => {
              midAuthorGitCalled = true;
              return { code: 1, stdout: "", stderr: "" };
            },
          },
        );
        expect(midGhCalls).toHaveLength(1);
        expect(midGhCalls[0]).toContain("graphql");
        expect(midAuthorGitCalled).toBe(false);
        expect(inspectPublishContextOutputSchema.parse(midIncCtx)).toEqual(midIncCtx);
        expect(midIncCtx.localSecretMatchSource).toBe("local_secrets_incomplete:non_regular");
        expect(midIncCtx.inspection.root).toBe("");
        expect(midIncCtx.inspection.branch).toBeNull();
        expect(midIncCtx.inspection.isClean).toBe(false);
        expect(midIncCtx.repoMeta).toBeNull();
        expect(JSON.stringify(midIncCtx)).not.toContain(unreadTok);
        expect(JSON.stringify(midIncCtx)).not.toContain("octocat");
      }
    },
    30_000,
  );
});
