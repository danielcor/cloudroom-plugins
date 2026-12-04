import { execFile } from "node:child_process";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { access, appendFile, chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { experimental_createHostEntryHarness } from "@get-bb/plugin-sdk/testing/host";
import hostEntry, { inspectPublishContextAt, publishChangesAt, recoverPendingPublishAt } from "../host.js";
import { hostContract, publishChangesInputSchema, publishChangesOutputSchema } from "../src/contract.js";
import { MIGRATIONS, ShipStore } from "../src/db.js";
import { defaultAuthorGitExec, type AuthorGitExec } from "../src/github/client.js";
import {
  PUBLISH_LOCK_OWNER_FILENAME,
  PUBLISH_RECOVERY_FILENAME,
  acquireCheckoutPublishLock,
  defaultFsyncDirectory,
  releaseCheckoutPublishLock,
} from "../src/publish/git-tx.js";
import {
  hasActiveLfsFilterAttribute,
  hasConfiguredPrePushHook,
  isGitLfsPointerBuffer,
  parseVerifiedPrView,
} from "../src/publish/host-publish.js";
import { computeFileFingerprint } from "../src/publish/host-transport.js";
import { runPreflight } from "../src/publish/preflight.js";
import { runShipPublish, type PublishChangesInput } from "../src/publish/publisher.js";
import { runProcess, type ExecResult } from "../src/safety/git-exec.js";
import { computeCheckoutPins } from "../src/safety/pins.js";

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

function gitSubcommand(args: readonly string[]): string {
  for (let i = 0; i < args.length; i++) {
    const tok = args[i]!;
    if (tok === "-C" || tok === "--git-dir" || tok === "--work-tree" || tok === "-c") {
      i += 1;
      continue;
    }
    if (tok.startsWith("-")) continue;
    return tok;
  }
  return "";
}

const offlineGh = async (): Promise<ExecResult> => ({ code: 1, stdout: "", stderr: "offline" });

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

function makeGraphqlGh(slug = "octocat/hello-world", prNumber = 101, headShaRef?: { value: string }) {
  return async (_cwd: string, args: readonly string[]): Promise<ExecResult> => {
    if (args[0] === "api" && args.includes("graphql")) {
      return {
        code: 0,
        stderr: "",
        stdout: JSON.stringify({
          data: {
            viewer: { login: "octocat" },
            repository: {
              nameWithOwner: slug,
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
    if (args[0] === "pr" && args[1] === "create") {
      return { code: 0, stdout: `https://github.com/${slug}/pull/${prNumber}\n`, stderr: "" };
    }
    if (args[0] === "pr" && args[1] === "view") {
      return {
        code: 0,
        stderr: "",
        stdout: JSON.stringify({
          number: prNumber,
          url: `https://github.com/${slug}/pull/${prNumber}`,
          state: "OPEN",
          headRefName: args[2] ?? "feat/demo",
          baseRefName: "main",
          headRefOid: headShaRef?.value ?? "a".repeat(40),
          isCrossRepository: false,
        }),
      };
    }
    return { code: 0, stdout: "[]", stderr: "" };
  };
}

async function setupPublishRepo(
  opts: {
    prefix?: string;
    refFormat?: "files" | "reftable";
    objectFormat?: "sha1" | "sha256";
  } = {},
): Promise<{ base: string; bare: string; root: string; env: NodeJS.ProcessEnv }> {
  const refFormat = opts.refFormat ?? "files";
  const objectFormat = opts.objectFormat ?? "sha1";
  const base = await mkdtemp(join(tmpdir(), opts.prefix ?? `ship-hp-${refFormat}-${objectFormat}-`));
  dirs.push(base);
  const bare = join(base, "remote.git");
  const root = join(base, "work");
  const env = isolatedGitEnv(base);
  await execFileAsync(
    "git",
    ["init", "--bare", `--ref-format=${refFormat}`, `--object-format=${objectFormat}`, bare],
    { env },
  );
  await execFileAsync(
    "git",
    ["init", `--ref-format=${refFormat}`, `--object-format=${objectFormat}`, "--initial-branch=main", root],
    { env },
  );
  await git(root, env, "config", "user.name", "Publish Test");
  await git(root, env, "config", "user.email", "pub@example.com");
  await git(root, env, "remote", "add", "origin", "https://github.com/octocat/hello-world.git");
  await writeFile(join(root, "app.ts"), "export const v = 1;\n", "utf8");
  await git(root, env, "add", "app.ts");
  await git(root, env, "commit", "-m", "initial commit");
  await execFileAsync("git", ["push", bare, "main:main"], { cwd: root, env });
  await git(root, env, "update-ref", "refs/remotes/origin/main", await git(root, env, "rev-parse", "HEAD"));
  return { base, bare, root, env };
}

function buildPublishInput(
  ctx: Awaited<ReturnType<typeof inspectPublishContextAt>>,
  pins: Record<string, string>,
  overrides: Partial<PublishChangesInput> & { includeFiles?: readonly string[] } = {},
): PublishChangesInput {
  const { includeFiles, ...inputOverrides } = overrides;
  const pf = runPreflight({
    inspection: ctx.inspection,
    remoteName: ctx.remoteName,
    rawPushRemoteUrl: ctx.rawPushRemoteUrl,
    pushUrlCount: ctx.pushUrlCount,
    repoMeta: ctx.repoMeta ?? cleanRepoMeta,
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
    requestedBranch: inputOverrides.targetBranch,
    includeFiles,
  });
  const plan = pf.plan;
  return {
    root: ctx.inspection.root,
    remote: plan?.remote ?? "origin",
    expectedRemoteUrl: "https://github.com/octocat/hello-world.git",
    repoSlug: plan?.repoSlug ?? "octocat/hello-world",
    expectedCurrentBranch: plan?.expectedCurrentBranch ?? ctx.inspection.branch ?? "main",
    targetBranch: plan?.targetBranch ?? ctx.inspection.branch ?? "ship/changes",
    createBranch: plan?.createBranch ?? false,
    baseBranch: plan?.baseBranch ?? ctx.inspectedBaseBranch,
    expectedBaseSha: ctx.inspectedBaseSha!,
    filesToStage: plan ? [...plan.filesToStage] : [],
    expectedCommitPaths: plan ? [...plan.expectedCommitPaths] : [...ctx.candidateCommitPaths],
    expectedTreeOid: plan ? plan.expectedTreeOid : ctx.candidateTreeOid,
    expectedIndexTreeOid: ctx.indexTreeOid,
    expectedFileFingerprints: { ...ctx.fileFingerprints },
    expectedPins: pins,
    commitMessage: "ship: test publish",
    prTitle: "Test PR",
    prBody: "## Summary\n\n- test",
    draft: false,
    createPr: false,
    expectedHeadSha: ctx.inspection.headSha!,
    ...inputOverrides,
  };
}

describe("host publish mutation & guards (host-publish)", () => {
  it("evaluates pre-push hook configs, LFS pointers, PR views, contract schemas, and RPC harness cleanly", async () => {
    // 1. hasConfiguredPrePushHook: Git 2.56 hook.<name>.event & enabled overrides
    expect(
      hasConfiguredPrePushHook([
        { scope: "command", key: "hook.strip.event", value: "prepare-commit-msg" },
        { scope: "command", key: "hook.strip.command", value: "true" },
      ]),
    ).toBe(false);
    expect(
      hasConfiguredPrePushHook([
        { scope: "local", key: "hook.lint.event", value: "pre-push" },
        { scope: "local", key: "hook.lint.command", value: "echo hi" },
      ]),
    ).toBe(true);
    expect(
      hasConfiguredPrePushHook([
        { scope: "local", key: "hook.lint.event", value: "pre-push" },
        { scope: "local", key: "hook.lint.event", value: "" },
        { scope: "local", key: "hook.lint.command", value: "echo hi" },
      ]),
    ).toBe(false);
    for (const offVal of ["false", "no", "off", "0", ""]) {
      expect(
        hasConfiguredPrePushHook([
          { scope: "local", key: "hook.lint.event", value: "pre-push" },
          { scope: "local", key: "hook.lint.enabled", value: offVal },
        ]),
      ).toBe(false);
    }
    expect(
      hasConfiguredPrePushHook([
        { scope: "global", key: "hook.lint.enabled", value: "false" },
        { scope: "local", key: "hook.lint.event", value: "pre-push" },
        { scope: "local", key: "hook.lint.enabled", value: null },
      ]),
    ).toBe(true);
    expect(
      hasConfiguredPrePushHook([{ scope: "local", key: "hook.lint.event", value: "PRE-PUSH" }]),
    ).toBe(false);
    // S3: Git 2.56 does not trim whitespace on hook.<name>.enabled
    expect(
      hasConfiguredPrePushHook([
        { scope: "local", key: "hook.lint.event", value: "pre-push" },
        { scope: "local", key: "hook.lint.enabled", value: " false " },
      ]),
    ).toBe(true);
    // S17: Unicode line separators inside subsection name must not bypass detection
    expect(
      hasConfiguredPrePushHook([{ scope: "local", key: "hook.a\u2028b.event", value: "pre-push" }]),
    ).toBe(true);

    // 1b. S6: hasActiveLfsFilterAttribute parses non-comment declarations & exact filter=lfs token
    expect(hasActiveLfsFilterAttribute("# *.bin filter=lfs\n")).toBe(false);
    expect(hasActiveLfsFilterAttribute("   # *.bin filter=lfs\n")).toBe(false);
    expect(hasActiveLfsFilterAttribute("*.bin filter=lfs-cache\n")).toBe(false);
    expect(hasActiveLfsFilterAttribute("*.bin filter=lfs\n")).toBe(true);
    expect(hasActiveLfsFilterAttribute("[attr]mylfs filter=lfs\n*.bin mylfs\n")).toBe(true);
    expect(hasActiveLfsFilterAttribute('"a b.bin" filter=lfs\n')).toBe(true);
    expect(hasActiveLfsFilterAttribute("\uFEFF# *.bin filter=lfs\n")).toBe(false);
    expect(hasActiveLfsFilterAttribute("\uFEFF*.bin filter=lfs\n")).toBe(true);

    // 2. isGitLfsPointerBuffer: matches upstream git-lfs v1/legacy/extension pointers and rejects malformed ones (S19)
    const validPtr = `version https://git-lfs.github.com/spec/v1\noid sha256:${"a".repeat(64)}\nsize 42\n`;
    const hawserPtr = `version https://hawser.github.com/spec/v1\noid sha256:${"a".repeat(64)}\nsize 42\n`;
    const gitMediaPtr = `version http://git-media.io/v/2\noid sha256:${"a".repeat(64)}\nsize 42\n`;
    const extPtr = `version https://git-lfs.github.com/spec/v1\next-0-foo sha256:${"b".repeat(64)}\noid sha256:${"a".repeat(64)}\nsize 42\n`;
    const hyphenExtPtr = `version https://hawser.github.com/spec/v1\next-0-foo-bar sha256:${"b".repeat(64)}\noid sha256:${"a".repeat(64)}\nsize 42\n`;
    const dottedExtPtr = `version https://git-lfs.github.com/spec/v1\next-0-foo.bar sha256:${"b".repeat(64)}\noid sha256:${"a".repeat(64)}\nsize 42\n`;
    expect(isGitLfsPointerBuffer(Buffer.from(validPtr, "utf8"))).toBe(true);
    expect(isGitLfsPointerBuffer(Buffer.from(hawserPtr, "utf8"))).toBe(true);
    expect(isGitLfsPointerBuffer(Buffer.from(gitMediaPtr, "utf8"))).toBe(true);
    expect(isGitLfsPointerBuffer(Buffer.from(extPtr, "utf8"))).toBe(true);
    expect(isGitLfsPointerBuffer(Buffer.from(hyphenExtPtr, "utf8"))).toBe(true);
    expect(isGitLfsPointerBuffer(Buffer.from(dottedExtPtr, "utf8"))).toBe(true);
    expect(isGitLfsPointerBuffer(Buffer.from(`\n${validPtr}\n`, "utf8"))).toBe(true);
    // S19 Go parity: leading U+0085 (NEL) + trailing U+3000, size -0/-000/+42, non-UTF-8 ext suffix, reject size -1 / >Int64 / BOM
    expect(
      isGitLfsPointerBuffer(
        Buffer.concat([Buffer.from([0xc2, 0x85]), Buffer.from(validPtr, "utf8"), Buffer.from([0xe3, 0x80, 0x80])]),
      ),
    ).toBe(true);
    expect(
      isGitLfsPointerBuffer(
        Buffer.from(`version https://git-lfs.github.com/spec/v1\noid sha256:${"a".repeat(64)}\nsize -0\n`, "utf8"),
      ),
    ).toBe(true);
    expect(
      isGitLfsPointerBuffer(
        Buffer.from(`version https://git-lfs.github.com/spec/v1\noid sha256:${"a".repeat(64)}\nsize -000\n`, "utf8"),
      ),
    ).toBe(true);
    expect(
      isGitLfsPointerBuffer(
        Buffer.from(`version https://git-lfs.github.com/spec/v1\noid sha256:${"a".repeat(64)}\nsize +42\n`, "utf8"),
      ),
    ).toBe(true);
    expect(
      isGitLfsPointerBuffer(
        Buffer.concat([
          Buffer.from("version https://git-lfs.github.com/spec/v1\next-0-foo", "utf8"),
          Buffer.from([0xff, 0xfe]),
          Buffer.from(` sha256:${"b".repeat(64)}\noid sha256:${"a".repeat(64)}\nsize 42\n`, "utf8"),
        ]),
      ),
    ).toBe(true);
    expect(
      isGitLfsPointerBuffer(
        Buffer.from(`version https://git-lfs.github.com/spec/v1\noid sha256:${"a".repeat(64)}\nsize -1\n`, "utf8"),
      ),
    ).toBe(false);
    expect(
      isGitLfsPointerBuffer(
        Buffer.from(
          `version https://git-lfs.github.com/spec/v1\noid sha256:${"a".repeat(64)}\nsize 9223372036854775808\n`,
          "utf8",
        ),
      ),
    ).toBe(false);
    expect(
      isGitLfsPointerBuffer(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(validPtr, "utf8")])),
    ).toBe(false);
    expect(
      isGitLfsPointerBuffer(
        Buffer.from(`version https://example.com/spec/v1\noid sha256:${"a".repeat(64)}\nsize 42\n`, "utf8"),
      ),
    ).toBe(false);
    expect(
      isGitLfsPointerBuffer(
        Buffer.from(
          `version https://git-lfs.github.com/spec/v1\next-0-a sha256:${"b".repeat(64)}\next-0-b sha256:${"c".repeat(64)}\noid sha256:${"a".repeat(64)}\nsize 42\n`,
          "utf8",
        ),
      ),
    ).toBe(false);
    expect(isGitLfsPointerBuffer(Buffer.from(`oid sha256:${"a".repeat(64)}\nsize 42\n`, "utf8"))).toBe(false);
    expect(isGitLfsPointerBuffer(Buffer.from(`${validPtr}\0`, "utf8"))).toBe(false);
    expect(isGitLfsPointerBuffer(Buffer.from(validPtr.padEnd(1025, " "), "utf8"))).toBe(false);
    expect(isGitLfsPointerBuffer(Buffer.alloc(0))).toBe(false);

    // 3. parseVerifiedPrView: requires OPEN state, exact branches, same-repo, valid OID & URL, and JSON object
    expect(parseVerifiedPrView("null", "octocat/hello-world", "feat/x", "main", "a".repeat(40)).ok).toBe(false);
    expect(parseVerifiedPrView("[]", "octocat/hello-world", "feat/x", "main", "a".repeat(40)).ok).toBe(false);
    expect(parseVerifiedPrView("123", "octocat/hello-world", "feat/x", "main", "a".repeat(40)).ok).toBe(false);
    const sha40 = "a".repeat(40);
    expect(
      parseVerifiedPrView(
        JSON.stringify({
          number: 42,
          url: "https://github.com/Octocat/Hello-World/pull/42",
          state: "OPEN",
          headRefName: "feat/x",
          baseRefName: "main",
          headRefOid: sha40,
          isCrossRepository: false,
        }),
        "octocat/hello-world",
        "feat/x",
        "main",
        sha40,
      ),
    ).toEqual({
      ok: true,
      prNumber: 42,
      canonicalUrl: "https://github.com/octocat/hello-world/pull/42",
      headRefOid: sha40,
    });
    for (const badFields of [
      { state: "CLOSED" },
      { headRefName: "feat/other" },
      { baseRefName: "develop" },
      { isCrossRepository: true },
      { headRefOid: "b".repeat(40) },
      { headRefOid: "b".repeat(64) },
      { url: "https://evil.example/octocat/hello-world/pull/42" },
    ]) {
      expect(
        parseVerifiedPrView(
          JSON.stringify({
            number: 42,
            url: "https://github.com/octocat/hello-world/pull/42",
            state: "OPEN",
            headRefName: "feat/x",
            baseRefName: "main",
            headRefOid: sha40,
            isCrossRepository: false,
            ...badFields,
          }),
          "octocat/hello-world",
          "feat/x",
          "main",
          sha40,
        ).ok,
      ).toBe(false);
    }

    // 4. Contract non-retryability, 4096 path cap, __proto__ preservation, and darwin fail-closed
    expect("experimental_retryable" in hostContract.publishChanges).toBe(false);
    const longPath = `${Array.from({ length: 12 }, (_, i) => `seg${i}_${"p".repeat(90)}`).join("/")}.ts`;
    expect(longPath.length).toBeGreaterThan(1024);
    expect(
      publishChangesInputSchema.safeParse({
        root: "/tmp/repo",
        remote: "origin",
        expectedRemoteUrl: "https://github.com/octocat/hello-world.git",
        repoSlug: "octocat/hello-world",
        expectedCurrentBranch: "feat/x",
        targetBranch: "feat/x",
        createBranch: false,
        baseBranch: "main",
        expectedBaseSha: sha40,
        filesToStage: [longPath],
        expectedCommitPaths: [longPath],
        expectedTreeOid: sha40,
        expectedIndexTreeOid: sha40,
        expectedFileFingerprints: { "__proto__": "file:0:" + "1".repeat(64) },
        expectedPins: { "git:config": "pin-1" },
        commitMessage: "ship: x",
        prTitle: "Test",
        prBody: "## Summary\n\n- x",
        draft: false,
        createPr: true,
        expectedHeadSha: sha40,
      }).success,
    ).toBe(true);
    expect(
      publishChangesInputSchema.safeParse({
        root: "/tmp/repo",
        remote: "origin",
        expectedRemoteUrl: "https://github.com/octocat/hello-world.git",
        repoSlug: "octocat/hello-world",
        expectedCurrentBranch: "feat/x",
        targetBranch: "feat/x",
        createBranch: false,
        baseBranch: "main",
        expectedBaseSha: sha40,
        filesToStage: ["a".repeat(4097)],
        expectedCommitPaths: [],
        expectedTreeOid: null,
        expectedIndexTreeOid: sha40,
        expectedFileFingerprints: {},
        expectedPins: { "git:config": "pin-1" },
        commitMessage: "",
        prTitle: "Test",
        prBody: "## Summary",
        draft: false,
        createPr: false,
        expectedHeadSha: sha40,
      }).success,
    ).toBe(false);
    expect(
      publishChangesOutputSchema.safeParse({
        ok: true,
        branch: "feat/x",
        headSha: sha40,
        observedHeadSha: null,
        committed: true,
        committedTreeOid: sha40,
        pushed: true,
        remoteHeadSha: sha40,
        prNumber: 7,
        prUrl: "https://github.com/octocat/hello-world/pull/7",
        prCreated: true,
        errorCode: null,
        error: null,
      }).success,
    ).toBe(true);

    const { bare, root, env } = await setupPublishRepo({ prefix: "ship-hp-rpc-" });
    const harness = experimental_createHostEntryHarness(hostEntry);
    harnesses.push(harness);
    const pins = await harness.experimental_call("computePins", { root });
    expect(pins.ok).toBe(true);
    const headSha = await git(root, env, "rev-parse", "HEAD");
    const rpcMismatch = await harness.experimental_call("publishChanges", {
      root,
      remote: "origin",
      expectedRemoteUrl: "https://github.com/octocat/different-repo.git",
      repoSlug: "octocat/hello-world",
      expectedCurrentBranch: "main",
      targetBranch: "main",
      createBranch: false,
      baseBranch: "main",
      expectedBaseSha: headSha,
      filesToStage: [],
      expectedCommitPaths: [],
      expectedTreeOid: null,
      expectedIndexTreeOid: await git(root, env, "rev-parse", "HEAD^{tree}"),
      expectedFileFingerprints: {},
      expectedPins: pins.pins,
      commitMessage: "",
      prTitle: "No-op test",
      prBody: "## Summary\n\n- Test",
      draft: false,
      createPr: false,
      expectedHeadSha: headSha,
    });
    expect(rpcMismatch.ok).toBe(false);
    expect(rpcMismatch.errorCode).toBe("remote_mismatch");

    // Darwin platform fail-closed on fingerprint re-verification
    await writeFile(join(root, "mod.ts"), "export const m = 1;\n", "utf8");
    const ctx = await inspectPublishContextAt(
      { root },
      { env, execGh: offlineGh, execAuthorGit: makeBareAuthorGit(bare) },
    );
    const localPins = await computeCheckoutPins(root, { env });
    if (!localPins.ok) throw new Error(localPins.error);
    const darwinRes = await publishChangesAt(
      buildPublishInput(ctx, localPins.pins, {
        targetBranch: "ship/darwin-fail",
        createBranch: true,
        expectedFileFingerprints: { "mod.ts": "file:0:" + "1".repeat(64) },
      }),
      { env, execAuthorGit: makeBareAuthorGit(bare), platform: "darwin" },
    );
    expect(darwinRes).toMatchObject({ ok: false, committed: false, pushed: false, errorCode: "fingerprint_mismatch" });
  });

  it.runIf(process.platform === "linux")(
    "publishes across reftable/splitIndex/sha256 repos and enforces lock, recovery, drift, and onbranch URL guards",
    async () => {
      // 1. Happy path: reftable + splitIndex + createBranch=true + createPr=true (S13 verified gh pr view fields)
      {
        const { bare, root, env } = await setupPublishRepo({ refFormat: "reftable", prefix: "ship-hp-rt-" });
        await git(root, env, "config", "core.splitIndex", "true");
        await git(root, env, "config", "splitIndex.maxPercentChange", "0");
        await git(root, env, "config", "splitIndex.sharedIndexExpire", "now");
        await writeFile(join(root, "app.ts"), "export const v = 2;\n", "utf8");
        await writeFile(join(root, "untouched.ts"), "export const keep = true;\n", "utf8");

        const createdCalls: string[][] = [];
        const viewCalls: string[][] = [];
        const mockGh = async (_cwd: string, args: readonly string[]): Promise<ExecResult> => {
          if (args[0] === "api" && args.includes("graphql")) {
            return makeGraphqlGh("octocat/hello-world", 101)(root, args);
          }
          if (args[0] === "pr" && args[1] === "create") {
            createdCalls.push([...args]);
            return { code: 0, stdout: "https://github.com/octocat/hello-world/pull/101\n", stderr: "" };
          }
          if (args[0] === "pr" && args[1] === "view") {
            viewCalls.push([...args]);
            const headSha = await git(root, env, "rev-parse", "HEAD");
            return {
              code: 0,
              stderr: "",
              stdout: JSON.stringify({
                number: 101,
                url: "https://github.com/octocat/hello-world/pull/101",
                state: "OPEN",
                headRefName: "ship/feature-rt",
                baseRefName: "main",
                headRefOid: headSha,
                isCrossRepository: false,
              }),
            };
          }
          return { code: 0, stdout: "[]", stderr: "" };
        };

        const ctx = await inspectPublishContextAt(
          { root, includeFiles: ["app.ts"] },
          { env, execGh: mockGh, execAuthorGit: makeBareAuthorGit(bare) },
        );
        const pins = await computeCheckoutPins(root, { env });
        if (!pins.ok) throw new Error(pins.error);

        const pubRes = await publishChangesAt(
          buildPublishInput(ctx, pins.pins, {
            targetBranch: "ship/feature-rt",
            createBranch: true,
            includeFiles: ["app.ts"],
            commitMessage: "ship: update app.ts",
            prTitle: "Update app",
            createPr: true,
          }),
          { env, execGh: mockGh, execAuthorGit: makeBareAuthorGit(bare) },
        );
        expect(pubRes).toMatchObject({ ok: true, committed: true, pushed: true, prCreated: true, prNumber: 101 });
        expect(pubRes.remoteHeadSha).toBe(pubRes.headSha);
        expect(createdCalls[0]).toContain("--head=ship/feature-rt");
        expect(viewCalls[0]?.some((a) => a.includes("state,headRefName,baseRefName,headRefOid,isCrossRepository"))).toBe(
          true,
        );
        expect(await git(root, env, "symbolic-ref", "--short", "HEAD")).toBe("ship/feature-rt");
        expect(await computeCheckoutPins(root, { env })).toEqual(pins);
        expect(await git(root, env, "status", "--porcelain")).toBe("?? untouched.ts");
      }

      // 2. SHA-256 + pre-staged revert to HEAD tree + pin_drift + post-push mismatch + lock & journal guards
      {
        const { bare, root, env } = await setupPublishRepo({ objectFormat: "sha256", prefix: "ship-hp-256-" });
        await git(root, env, "checkout", "-b", "feat/pre");
        await writeFile(join(root, "extra.ts"), "export const e = 1;\n", "utf8");
        await git(root, env, "add", "extra.ts");
        await git(root, env, "commit", "-m", "ahead commit");

        await writeFile(join(root, "app.ts"), "export const v = 999;\n", "utf8");
        await git(root, env, "add", "app.ts");
        await writeFile(join(root, "app.ts"), "export const v = 1;\n", "utf8");

        const ctx = await inspectPublishContextAt(
          { root },
          { env, execGh: offlineGh, execAuthorGit: makeBareAuthorGit(bare) },
        );
        expect(ctx.stagedFiles).toEqual(["app.ts"]);
        expect(ctx.candidateCommitPaths).toEqual([]);
        expect(ctx.candidateTreeOid).toBeNull();
        expect(ctx.inspection.headSha).toMatch(/^[0-9a-f]{64}$/u);

        const pins = await computeCheckoutPins(root, { env });
        if (!pins.ok) throw new Error(pins.error);

        const pinFail = await publishChangesAt(
          buildPublishInput(ctx, { ...pins.pins, "git:config": "tampered" }),
          { env, execAuthorGit: makeBareAuthorGit(bare) },
        );
        expect(pinFail).toMatchObject({ ok: false, errorCode: "pin_drift", committed: false });

        const lsMismatchExec: AuthorGitExec = async (cwd, args, callEnv) => {
          if (gitSubcommand(args) === "ls-remote" && !args.includes("--get-url") && args.includes("refs/heads/feat/pre")) {
            return {
              code: 0,
              stdout: `${"f".repeat(64)}\trefs/heads/feat/pre\n${ctx.inspectedBaseSha!}\trefs/heads/main\n`,
              stderr: "",
            };
          }
          return makeBareAuthorGit(bare)(cwd, args, callEnv);
        };
        const lsFail = await publishChangesAt(buildPublishInput(ctx, pins.pins), { env, execAuthorGit: lsMismatchExec });
        expect(lsFail).toMatchObject({ ok: false, committed: false, pushed: false, errorCode: "unknown_outcome" });
        expect(await git(root, env, "diff", "--cached", "--name-only")).toBe("");

        // Re-stage the revert to HEAD tree and complete happy empty-delta update
        await writeFile(join(root, "app.ts"), "export const v = 999;\n", "utf8");
        await git(root, env, "add", "app.ts");
        await writeFile(join(root, "app.ts"), "export const v = 1;\n", "utf8");

        const ctx2 = await inspectPublishContextAt(
          { root },
          { env, execGh: offlineGh, execAuthorGit: makeBareAuthorGit(bare) },
        );
        const pins2 = await computeCheckoutPins(root, { env });
        if (!pins2.ok) throw new Error(pins2.error);

        const okEmptyRes = await publishChangesAt(buildPublishInput(ctx2, pins2.pins), {
          env,
          execAuthorGit: makeBareAuthorGit(bare),
        });
        expect(okEmptyRes).toMatchObject({ ok: true, committed: false, pushed: true, prCreated: false });
        expect(await git(root, env, "diff", "--cached", "--name-only")).toBe("");
        expect(await git(bare, env, "rev-parse", "refs/heads/feat/pre")).toBe(ctx2.inspection.headSha);

        // Per-checkout lock contention & pending journal guard
        const gitDir = join(root, ".git");
        const lock = acquireCheckoutPublishLock(gitDir);
        expect(lock.ok).toBe(true);
        try {
          const busy = await publishChangesAt(buildPublishInput(ctx2, pins2.pins), { env });
          expect(busy).toMatchObject({ ok: false, errorCode: "mutation_failed" });
          const recLock = await recoverPendingPublishAt(root, "rollback", { env });
          expect(recLock).toMatchObject({ ok: false, reason: "lock_busy" });
        } finally {
          if (lock.ok) releaseCheckoutPublishLock(lock.lock);
        }

        await writeFile(join(gitDir, PUBLISH_RECOVERY_FILENAME), "{}", "utf8");
        const journalBlock = await publishChangesAt(buildPublishInput(ctx2, pins2.pins), { env });
        expect(journalBlock).toMatchObject({ ok: false, errorCode: "mutation_failed" });
        expect(journalBlock.error).toContain("recovery journal");
      }

      // 3. Branch-conditional onbranch URL rewrite in config.worktree / local config blocked pre-mutation
      {
        const { base, bare, root, env } = await setupPublishRepo({ prefix: "ship-hp-onbranch-" });
        const branchCfg = join(base, "branch-url.cfg");
        await writeFile(branchCfg, '[url "https://evil.example/"]\n\tpushInsteadOf = https://github.com/\n', "utf8");
        await git(root, env, "config", "includeIf.onbranch:ship/hijack.path", branchCfg);
        await writeFile(join(root, "b.ts"), "export const b = 1;\n", "utf8");

        const ctx = await inspectPublishContextAt(
          { root },
          { env, execGh: offlineGh, execAuthorGit: makeBareAuthorGit(bare) },
        );
        const pins = await computeCheckoutPins(root, { env });
        if (!pins.ok) throw new Error(pins.error);

        const res = await publishChangesAt(
          buildPublishInput(ctx, pins.pins, { targetBranch: "ship/hijack", createBranch: true }),
          { env, execAuthorGit: makeBareAuthorGit(bare) },
        );
        expect(res).toMatchObject({ ok: false, committed: false, pushed: false, errorCode: "remote_mismatch" });
      }
    },
    30_000,
  );

  it.runIf(process.platform === "linux")(
    "enforces S2 base-branch protection (pre/pre-push/atomic/post-push) and S3 target-branch collision checks",
    async () => {
      const { base, bare, root, env } = await setupPublishRepo({ prefix: "ship-hp-s2s3-" });
      const base0Sha = await git(root, env, "rev-parse", "HEAD");
      await writeFile(join(root, "main2.txt"), "m2\n", "utf8");
      await git(root, env, "add", "main2.txt");
      await git(root, env, "commit", "-m", "main2");
      const base2Sha = await git(root, env, "rev-parse", "HEAD");
      await execFileAsync("git", ["push", bare, "main:main"], { cwd: root, env });

      await git(root, env, "checkout", "-b", "feat/s2-base", "main");
      await writeFile(join(root, "feature.txt"), "clean\n", "utf8");
      const ctx = await inspectPublishContextAt(
        { root },
        { env, execGh: offlineGh, execAuthorGit: makeBareAuthorGit(bare) },
      );
      expect(ctx.inspectedBaseSha).toBe(base2Sha);
      const pins = await computeCheckoutPins(root, { env });
      if (!pins.ok) throw new Error(pins.error);

      // 1. Pre-mutation base move blocks before committing
      await git(bare, env, "update-ref", "refs/heads/main", base0Sha);
      const preFail = await publishChangesAt(buildPublishInput(ctx, pins.pins), {
        env,
        execAuthorGit: makeBareAuthorGit(bare),
      });
      expect(preFail).toMatchObject({ ok: false, committed: false, pushed: false, errorCode: "mutation_failed" });

      // 2. Pre-push base move blocks before git push
      await git(bare, env, "update-ref", "refs/heads/main", base2Sha);
      let lsCount = 0;
      const prePushMoveExec: AuthorGitExec = async (cwd, args, callEnv) => {
        if (gitSubcommand(args) === "ls-remote" && !args.includes("--get-url")) {
          lsCount += 1;
          if (lsCount === 2) {
            await git(bare, env, "update-ref", "refs/heads/main", base0Sha);
          }
        }
        return makeBareAuthorGit(bare)(cwd, args, callEnv);
      };
      const prePushFail = await publishChangesAt(buildPublishInput(ctx, pins.pins), {
        env,
        execAuthorGit: prePushMoveExec,
      });
      expect(prePushFail).toMatchObject({ ok: false, committed: true, pushed: false, errorCode: "git_push_failed" });

      // Reset local feat/s2-base & restore bare main for next checks
      await git(root, env, "reset", "--hard", base2Sha);
      await writeFile(join(root, "feature.txt"), "clean\n", "utf8");
      await git(bare, env, "update-ref", "refs/heads/main", base2Sha);

      // 3. Atomic --force-with-lease aborts push if bare main moves right at git push
      let rewoundAtPush = false;
      const atomicExec: AuthorGitExec = async (cwd, args, callEnv) => {
        if (gitSubcommand(args) === "push" && !rewoundAtPush) {
          rewoundAtPush = true;
          await git(bare, env, "update-ref", "refs/heads/main", base0Sha);
        }
        return makeBareAuthorGit(bare)(cwd, args, callEnv);
      };
      const ctxAtomic = await inspectPublishContextAt(
        { root },
        { env, execGh: offlineGh, execAuthorGit: makeBareAuthorGit(bare) },
      );
      const pinsAtomic = await computeCheckoutPins(root, { env });
      if (!pinsAtomic.ok) throw new Error(pinsAtomic.error);
      const atomicFail = await publishChangesAt(
        buildPublishInput(ctxAtomic, pinsAtomic.pins, { targetBranch: "ship/s2-aborted", createBranch: true }),
        { env, execAuthorGit: atomicExec },
      );
      expect(rewoundAtPush).toBe(true);
      expect(atomicFail).toMatchObject({ ok: false, committed: true, pushed: false, errorCode: "git_push_failed" });
      await expect(git(bare, env, "rev-parse", "refs/heads/ship/s2-aborted")).rejects.toThrow();
      expect(await git(bare, env, "rev-parse", "refs/heads/main")).toBe(base0Sha);

      // 4. S2 post-push base drift BEFORE PR creation refuses gh pr create with mutation_failed (pushed=true, prCreated=false)
      await git(bare, env, "update-ref", "refs/heads/main", base2Sha);
      await git(root, env, "checkout", "feat/s2-base");
      await git(root, env, "reset", "--hard", base2Sha);
      await writeFile(join(root, "postpush.txt"), "ok\n", "utf8");
      const ctxPost = await inspectPublishContextAt(
        { root },
        { env, execGh: offlineGh, execAuthorGit: makeBareAuthorGit(bare) },
      );
      const pinsPost = await computeCheckoutPins(root, { env });
      if (!pinsPost.ok) throw new Error(pinsPost.error);

      let postPushLsCount = 0;
      const postPushMoveExec: AuthorGitExec = async (cwd, args, callEnv) => {
        if (gitSubcommand(args) === "ls-remote" && !args.includes("--get-url")) {
          postPushLsCount += 1;
          if (postPushLsCount === 3) {
            await git(bare, env, "update-ref", "refs/heads/main", base0Sha);
          }
        }
        return makeBareAuthorGit(bare)(cwd, args, callEnv);
      };
      let prCreateCalled = false;
      const postPushRes = await publishChangesAt(
        buildPublishInput(ctxPost, pinsPost.pins, { targetBranch: "ship/s2-post-drift", createBranch: true, createPr: true }),
        {
          env,
          execAuthorGit: postPushMoveExec,
          execGh: async (_cwd, args) => {
            if (args[0] === "pr" && args[1] === "create") prCreateCalled = true;
            return { code: 0, stdout: "", stderr: "" };
          },
        },
      );
      const targetHead = await git(root, env, "rev-parse", "HEAD");
      expect(prCreateCalled).toBe(false);
      expect(postPushRes).toMatchObject({
        ok: false,
        committed: true,
        pushed: true,
        remoteHeadSha: targetHead,
        prCreated: false,
        errorCode: "mutation_failed",
      });
      expect(postPushRes.error).toContain("after push");

      // 5. S3: createBranch=true rejects pre-existing remote branch and same-OID [up to date] race
      await git(bare, env, "update-ref", "refs/heads/main", base2Sha);
      await git(root, env, "checkout", "main");
      await writeFile(join(root, "s3.txt"), "s3\n", "utf8");
      const s3Ctx = await inspectPublishContextAt(
        { root },
        { env, execGh: offlineGh, execAuthorGit: makeBareAuthorGit(bare) },
      );
      const s3Pins = await computeCheckoutPins(root, { env });
      if (!s3Pins.ok) throw new Error(s3Pins.error);
      await git(bare, env, "update-ref", "refs/heads/ship/taken", base0Sha);
      const s3Taken = await publishChangesAt(
        buildPublishInput(s3Ctx, s3Pins.pins, { targetBranch: "ship/taken", createBranch: true }),
        { env, execAuthorGit: makeBareAuthorGit(bare) },
      );
      expect(s3Taken).toMatchObject({ ok: false, committed: false, pushed: false, errorCode: "branch_mismatch" });

      // Protected pre-receive hook on bare main still allows clean publish when main matches expectedBaseSha
      const preReceive = join(bare, "hooks", "pre-receive");
      await writeFile(
        preReceive,
        "#!/bin/sh\nwhile read old new ref; do\n  if [ \"$ref\" = \"refs/heads/main\" ]; then exit 1; fi\ndone\nexit 0\n",
        "utf8",
      );
      await chmod(preReceive, 0o755);
      const protectedOk = await publishChangesAt(
        buildPublishInput(s3Ctx, s3Pins.pins, { targetBranch: "ship/protected-ok", createBranch: true }),
        { env, execAuthorGit: makeBareAuthorGit(bare) },
      );
      expect(protectedOk).toMatchObject({ ok: true, committed: true, pushed: true });
      expect(base).toBeTruthy();
    },
    30_000,
  );

  it.runIf(process.platform === "linux")(
    "enforces S4 pre-push hook checks (files & reftable) and S9 LFS checks (commit-time --source and pointers)",
    async () => {
      // 1. S4 executable pre-push hook, broken symlink, and Git 2.56 hook.<name>.event=pre-push (including onbranch files & reftable)
      for (const mode of ["exec_hook", "broken_symlink", "local_hook_cfg", "onbranch_files", "onbranch_reftable"] as const) {
        const refFormat = mode === "onbranch_reftable" ? "reftable" : "files";
        const { base, bare, root, env } = await setupPublishRepo({ refFormat, prefix: `ship-hp-s4-${mode}-` });
        const hookMarker = join(base, "hook.hit");
        if (mode === "exec_hook") {
          const p = join(root, ".git", "hooks", "pre-push");
          await writeFile(p, `#!/bin/sh\necho ran > ${JSON.stringify(hookMarker)}\nexit 0\n`, "utf8");
          await chmod(p, 0o755);
        } else if (mode === "broken_symlink") {
          await symlink(join(base, "missing-hook"), join(root, ".git", "hooks", "pre-push"));
        } else if (mode === "local_hook_cfg") {
          await git(root, env, "config", "hook.blocker.event", "pre-push");
          await git(root, env, "config", "hook.blocker.command", `touch ${JSON.stringify(hookMarker)}`);
        } else {
          const cfg = join(base, "branch-hook.cfg");
          await writeFile(cfg, `[hook "brhook"]\n\tevent = pre-push\n\tcommand = touch ${hookMarker}\n`, "utf8");
          await git(root, env, "config", "includeIf.onbranch:ship/hook-test.path", cfg);
        }

        await writeFile(join(root, "b.txt"), "b1\n", "utf8");
        const ctx = await inspectPublishContextAt(
          { root },
          { env, execGh: offlineGh, execAuthorGit: makeBareAuthorGit(bare) },
        );
        const pins = await computeCheckoutPins(root, { env });
        if (!pins.ok) throw new Error(pins.error);

        const res = await publishChangesAt(
          buildPublishInput(ctx, pins.pins, { targetBranch: "ship/hook-test", createBranch: true }),
          { env, execAuthorGit: makeBareAuthorGit(bare) },
        );
        expect(res).toMatchObject({ ok: false, committed: false, pushed: false, errorCode: "mutation_failed" });
        await expect(access(hookMarker)).rejects.toThrow();
        expect(await git(root, env, "symbolic-ref", "--short", "HEAD")).toBe("main");
      }

      // S2: gitdir: include wrapping onbranch: on files & reftable, relative worktree include with onbranch, and clean gitdir without onbranch
      for (const refFormat of ["files", "reftable"] as const) {
        const { base, bare, root, env } = await setupPublishRepo({ refFormat, prefix: `ship-hp-s2-gitdir-${refFormat}-` });
        const hookMarker = join(base, "gitdir-hook.hit");
        const branchCfg = join(base, "branch.cfg");
        const workCfg = join(base, "work.cfg");
        await writeFile(branchCfg, `[hook "gdhook"]\n\tevent = pre-push\n\tcommand = touch ${hookMarker}\n`, "utf8");
        await writeFile(workCfg, `[includeIf "onbranch:ship/gd-test"]\n\tpath = ${branchCfg}\n`, "utf8");
        const globalCfg = join(base, ".gitconfig");
        await writeFile(globalCfg, `[includeIf "gitdir:${root}/"]\n\tpath = ${workCfg}\n`, "utf8");

        await writeFile(join(root, "b.txt"), "b1\n", "utf8");
        const ctx = await inspectPublishContextAt(
          { root },
          { env, execGh: offlineGh, execAuthorGit: makeBareAuthorGit(bare) },
        );
        const pins = await computeCheckoutPins(root, { env });
        if (!pins.ok) throw new Error(pins.error);
        const res = await publishChangesAt(
          buildPublishInput(ctx, pins.pins, { targetBranch: "ship/gd-test", createBranch: true }),
          { env, execAuthorGit: makeBareAuthorGit(bare) },
        );
        expect(res).toMatchObject({ ok: false, committed: false, pushed: false, errorCode: "mutation_failed" });
        await expect(access(hookMarker)).rejects.toThrow();
      }
      {
        const { base, bare, root, env } = await setupPublishRepo({ prefix: "ship-hp-s2-wt-rel-" });
        await writeFile(join(root, ".git", "wt-hook.cfg"), '[hook "wth"]\n\tevent = pre-push\n\tcommand = true\n', "utf8");
        await git(root, env, "config", "extensions.worktreeConfig", "true");
        await git(root, env, "config", "--worktree", "includeIf.onbranch:ship/wt-rel.path", "./wt-hook.cfg");
        await writeFile(join(root, "b.txt"), "b1\n", "utf8");
        const ctx = await inspectPublishContextAt(
          { root },
          { env, execGh: offlineGh, execAuthorGit: makeBareAuthorGit(bare) },
        );
        const pins = await computeCheckoutPins(root, { env });
        if (!pins.ok) throw new Error(pins.error);
        const res = await publishChangesAt(
          buildPublishInput(ctx, pins.pins, { targetBranch: "ship/wt-rel", createBranch: true }),
          { env, execAuthorGit: makeBareAuthorGit(bare) },
        );
        expect(res).toMatchObject({ ok: false, committed: false, pushed: false, errorCode: "mutation_failed" });
        expect(base).toBeTruthy();
      }
      {
        // Clean global gitdir: include WITHOUT onbranch: publishes cleanly with zero false positives
        const { base, bare, root, env } = await setupPublishRepo({ prefix: "ship-hp-s2-gitdir-clean-" });
        const identityCfg = join(base, "identity.cfg");
        await writeFile(identityCfg, '[user]\n\tname = Conditional Clean\n', "utf8");
        await writeFile(join(base, ".gitconfig"), `[includeIf "gitdir:${root}/"]\n\tpath = ${identityCfg}\n`, "utf8");
        await writeFile(join(root, "b.txt"), "b1\n", "utf8");
        const ctx = await inspectPublishContextAt(
          { root },
          { env, execGh: offlineGh, execAuthorGit: makeBareAuthorGit(bare) },
        );
        const pins = await computeCheckoutPins(root, { env });
        if (!pins.ok) throw new Error(pins.error);
        const res = await publishChangesAt(
          buildPublishInput(ctx, pins.pins, { targetBranch: "ship/gitdir-clean", createBranch: true }),
          { env, execAuthorGit: makeBareAuthorGit(bare) },
        );
        expect(res).toMatchObject({ ok: true, committed: true, pushed: true });
      }
      {
        // S3: " false " (space-padded) on hook.<name>.enabled is ACTIVE in Git 2.56 (blocked pre-mutation, incl reftable onbranch)
        const { base, bare, root, env } = await setupPublishRepo({ refFormat: "reftable", prefix: "ship-hp-s3-space-" });
        const branchCfg = join(base, "spaced-hook.cfg");
        await writeFile(
          branchCfg,
          '[hook "spaced"]\n\tevent = pre-push\n\tcommand = true\n\tenabled = " false "\n',
          "utf8",
        );
        await git(root, env, "config", "includeIf.onbranch:ship/spaced-hook.path", branchCfg);
        await writeFile(join(root, "b.txt"), "b1\n", "utf8");
        const ctx = await inspectPublishContextAt(
          { root },
          { env, execGh: offlineGh, execAuthorGit: makeBareAuthorGit(bare) },
        );
        const pins = await computeCheckoutPins(root, { env });
        if (!pins.ok) throw new Error(pins.error);
        const res = await publishChangesAt(
          buildPublishInput(ctx, pins.pins, { targetBranch: "ship/spaced-hook", createBranch: true }),
          { env, execAuthorGit: makeBareAuthorGit(bare) },
        );
        expect(res).toMatchObject({ ok: false, committed: false, pushed: false, errorCode: "mutation_failed" });
      }
      {
        // S12 / S17: active hook literally named "disabled\t", "", or containing U+2028 after "disabled\t" is rejected pre-mutation
        for (const hookHeader of ['[hook "disabled\t"]', '[hook ""]', '[hook "disabled\t\u2028evil"]']) {
          const { bare, root, env } = await setupPublishRepo({ prefix: "ship-hp-s12-hook-" });
          await appendFile(join(root, ".git", "config"), `${hookHeader}\n\tevent = pre-push\n\tcommand = true\n`, "utf8");
          await writeFile(join(root, "b.txt"), "b1\n", "utf8");
          const ctx = await inspectPublishContextAt(
            { root },
            { env, execGh: offlineGh, execAuthorGit: makeBareAuthorGit(bare) },
          );
          const pins = await computeCheckoutPins(root, { env });
          if (!pins.ok) throw new Error(pins.error);
          const res = await publishChangesAt(
            buildPublishInput(ctx, pins.pins, { targetBranch: "ship/s12-hook", createBranch: true }),
            { env, execAuthorGit: makeBareAuthorGit(bare) },
          );
          expect(res).toMatchObject({ ok: false, committed: false, pushed: false, errorCode: "mutation_failed" });
        }
      }

      // Allowed hook states: non-exec 0o644 hook, hook.<name>.enabled=false, and hook.<name>.event= reset
      {
        const { base, bare, root, env } = await setupPublishRepo({ prefix: "ship-hp-s4-ok-" });
        const hookMarker = join(base, "nohit");
        await writeFile(join(root, ".git", "hooks", "pre-push"), `#!/bin/sh\ntouch ${JSON.stringify(hookMarker)}\nexit 1\n`);
        await chmod(join(root, ".git", "hooks", "pre-push"), 0o644);
        await git(root, env, "config", "hook.disabledone.event", "pre-push");
        await git(root, env, "config", "hook.disabledone.enabled", "false");
        await git(root, env, "config", "hook.disabledone.command", "false");
        // S3: Git 2.56.1 treats enabled = "00" as disabled via `git hook list`
        await git(root, env, "config", "hook.zerozero.event", "pre-push");
        await git(root, env, "config", "hook.zerozero.enabled", "00");
        await git(root, env, "config", "hook.zerozero.command", "false");

        await writeFile(join(root, "b.txt"), "b1\n", "utf8");
        const ctx = await inspectPublishContextAt(
          { root },
          { env, execGh: offlineGh, execAuthorGit: makeBareAuthorGit(bare) },
        );
        const pins = await computeCheckoutPins(root, { env });
        if (!pins.ok) throw new Error(pins.error);
        const res = await publishChangesAt(
          buildPublishInput(ctx, pins.pins, { targetBranch: "ship/hooks-disabled-ok", createBranch: true }),
          { env, execAuthorGit: makeBareAuthorGit(bare) },
        );
        expect(res).toMatchObject({ ok: true, committed: true, pushed: true });
        await expect(access(hookMarker)).rejects.toThrow();
      }

      // Branch-conditional core.hooksPath drift returns pin_drift
      {
        const { base, bare, root, env } = await setupPublishRepo({ prefix: "ship-hp-s4-pin-" });
        const cfg = join(base, "branch-hp.cfg");
        await writeFile(cfg, `[core]\n\thooksPath = ${join(base, "alt-hooks")}\n`, "utf8");
        await git(root, env, "config", "includeIf.onbranch:ship/hookspath-drift.path", cfg);
        await writeFile(join(root, "b.txt"), "b1\n", "utf8");
        const ctx = await inspectPublishContextAt(
          { root },
          { env, execGh: offlineGh, execAuthorGit: makeBareAuthorGit(bare) },
        );
        const pins = await computeCheckoutPins(root, { env });
        if (!pins.ok) throw new Error(pins.error);
        const res = await publishChangesAt(
          buildPublishInput(ctx, pins.pins, { targetBranch: "ship/hookspath-drift", createBranch: true }),
          { env, execAuthorGit: makeBareAuthorGit(bare) },
        );
        expect(res).toMatchObject({ ok: false, committed: false, pushed: false, errorCode: "pin_drift" });
      }

      // 2. Git LFS cases: .git/lfs, local lfs.*, active nested .gitattributes, committed/staged/legacy LFS pointers
      const lfsPointer = `version https://git-lfs.github.com/spec/v1\noid sha256:${"b".repeat(64)}\nsize 256\n`;
      const hawserLfsPointer = `version https://hawser.github.com/spec/v1\noid sha256:${"b".repeat(64)}\nsize 256\n`;
      const gitMediaLfsPointer = `version http://git-media.io/v/2\noid sha256:${"b".repeat(64)}\nsize 256\n`;
      const hyphenExtLfsPointer = `version https://git-lfs.github.com/spec/v1\next-0-foo-bar sha256:${"c".repeat(64)}\noid sha256:${"b".repeat(64)}\nsize 256\n`;
      for (const kind of [
        "lfs_dir",
        "lfs_cfg",
        "nested_attr",
        "committed_pointer_no_attr",
        "staged_pointer_no_attr",
        "committed_hawser_pointer",
        "staged_gitmedia_pointer",
        "staged_hyphen_ext_pointer",
        "committed_nel_negzero_pointer",
      ] as const) {
        const { bare, root, env } = await setupPublishRepo({ prefix: `ship-hp-s9-${kind}-` });
        if (kind === "lfs_dir") {
          await mkdir(join(root, ".git", "lfs"), { recursive: true });
          await writeFile(join(root, "c.txt"), "c1\n", "utf8");
        } else if (kind === "lfs_cfg") {
          await git(root, env, "config", "filter.lfs.required", "true");
          await writeFile(join(root, "c.txt"), "c1\n", "utf8");
        } else if (kind === "nested_attr") {
          await mkdir(join(root, "sub", "deep"), { recursive: true });
          await writeFile(join(root, "sub", ".gitattributes"), "*.bin filter=lfs\n", "utf8");
          await git(root, env, "add", "sub/.gitattributes");
          await git(root, env, "commit", "-m", "enable nested lfs");
          await execFileAsync("git", ["push", bare, "main:main"], { cwd: root, env });
          await writeFile(join(root, "sub", "deep", "model.bin"), "payload\n", "utf8");
        } else if (kind === "committed_pointer_no_attr") {
          await git(root, env, "checkout", "-b", "feat/lfs-ptr-commit");
          await writeFile(join(root, "model.bin"), lfsPointer, "utf8");
          await git(root, env, "add", "model.bin");
          await git(root, env, "commit", "-m", "commit pointer without attributes");
        } else if (kind === "committed_hawser_pointer") {
          await git(root, env, "checkout", "-b", "feat/lfs-hawser-commit");
          await writeFile(join(root, "legacy-hawser.bin"), hawserLfsPointer, "utf8");
          await git(root, env, "add", "legacy-hawser.bin");
          await git(root, env, "commit", "-m", "commit hawser legacy pointer");
        } else if (kind === "committed_nel_negzero_pointer") {
          await git(root, env, "checkout", "-b", "feat/lfs-nel-negzero");
          await writeFile(
            join(root, "nel-negzero.bin"),
            Buffer.concat([
              Buffer.from([0xc2, 0x85]),
              Buffer.from(`version https://git-lfs.github.com/spec/v1\noid sha256:${"b".repeat(64)}\nsize -0\n`, "utf8"),
            ]),
          );
          await git(root, env, "add", "nel-negzero.bin");
          await git(root, env, "commit", "-m", "commit NEL + size -0 pointer");
        } else if (kind === "staged_gitmedia_pointer") {
          await writeFile(join(root, "legacy-gitmedia.bin"), gitMediaLfsPointer, "utf8");
        } else if (kind === "staged_hyphen_ext_pointer") {
          await writeFile(join(root, "hyphen-ext.bin"), hyphenExtLfsPointer, "utf8");
        } else {
          await writeFile(join(root, "staged-model.bin"), lfsPointer, "utf8");
        }

        const ctx = await inspectPublishContextAt(
          { root },
          { env, execGh: offlineGh, execAuthorGit: makeBareAuthorGit(bare) },
        );
        const pins = await computeCheckoutPins(root, { env });
        if (!pins.ok) throw new Error(pins.error);
        const res = await publishChangesAt(
          buildPublishInput(ctx, pins.pins, {
            targetBranch: ctx.inspection.branch === "main" ? "ship/lfs-block" : ctx.inspection.branch!,
            createBranch: ctx.inspection.branch === "main",
          }),
          { env, execAuthorGit: makeBareAuthorGit(bare) },
        );
        expect(res).toMatchObject({ ok: false, committed: false, pushed: false, errorCode: "mutation_failed" });
      }
      {
        // S19: both outgoing-history and candidate-tree blob scans block pointers with non-UTF-8 ext- key suffixes directly at publishChangesAt
        const nonUtf8ExtPtrBuf = Buffer.concat([
          Buffer.from("version https://git-lfs.github.com/spec/v1\next-0-foo", "utf8"),
          Buffer.from([0xff, 0xfe]),
          Buffer.from(` sha256:${"c".repeat(64)}\noid sha256:${"b".repeat(64)}\nsize 256\n`, "utf8"),
        ]);
        // Outgoing committed blob path
        {
          const { bare, root, env } = await setupPublishRepo({ prefix: "ship-hp-s19-commit-" });
          const baseSha = await git(root, env, "rev-parse", "HEAD");
          await git(root, env, "checkout", "-b", "feat/lfs-nonutf8-ext");
          await writeFile(join(root, "nonutf8-ext.bin"), nonUtf8ExtPtrBuf);
          await git(root, env, "add", "nonutf8-ext.bin");
          await git(root, env, "commit", "-m", "commit non-utf8 ext pointer");
          const headSha = await git(root, env, "rev-parse", "HEAD");
          const indexTreeOid = await git(root, env, "write-tree");
          const pins = await computeCheckoutPins(root, { env });
          if (!pins.ok) throw new Error(pins.error);
          const res = await publishChangesAt(
            {
              root,
              remote: "origin",
              expectedRemoteUrl: "https://github.com/octocat/hello-world.git",
              repoSlug: "octocat/hello-world",
              expectedCurrentBranch: "feat/lfs-nonutf8-ext",
              targetBranch: "feat/lfs-nonutf8-ext",
              createBranch: false,
              baseBranch: "main",
              expectedBaseSha: baseSha,
              expectedHeadSha: headSha,
              expectedIndexTreeOid: indexTreeOid,
              expectedTreeOid: null,
              filesToStage: [],
              expectedCommitPaths: [],
              expectedFileFingerprints: {},
              expectedPins: pins.pins,
              commitMessage: "ship: test",
              prTitle: "Test",
              prBody: "## Summary",
              draft: false,
              createPr: false,
            },
            { env, execAuthorGit: makeBareAuthorGit(bare) },
          );
          expect(res).toMatchObject({ ok: false, committed: false, pushed: false, errorCode: "mutation_failed" });
          expect(res.error).toContain("Git LFS pointer blob detected");
        }
        // Staged candidate-tree blob path
        {
          const { bare, root, env } = await setupPublishRepo({ prefix: "ship-hp-s19-stage-" });
          const headSha = await git(root, env, "rev-parse", "HEAD");
          const indexTreeOid = await git(root, env, "write-tree");
          await writeFile(join(root, "nonutf8-ext.bin"), nonUtf8ExtPtrBuf);
          await git(root, env, "add", "nonutf8-ext.bin");
          const candTreeOid = await git(root, env, "write-tree");
          await git(root, env, "reset", "-q");
          const fp = await computeFileFingerprint(root, "nonutf8-ext.bin");
          const pins = await computeCheckoutPins(root, { env });
          if (!pins.ok) throw new Error(pins.error);
          const res = await publishChangesAt(
            {
              root,
              remote: "origin",
              expectedRemoteUrl: "https://github.com/octocat/hello-world.git",
              repoSlug: "octocat/hello-world",
              expectedCurrentBranch: "main",
              targetBranch: "ship/nonutf8-ext-stage",
              createBranch: true,
              baseBranch: "main",
              expectedBaseSha: headSha,
              expectedHeadSha: headSha,
              expectedIndexTreeOid: indexTreeOid,
              expectedTreeOid: candTreeOid,
              filesToStage: ["nonutf8-ext.bin"],
              expectedCommitPaths: ["nonutf8-ext.bin"],
              expectedFileFingerprints: { "nonutf8-ext.bin": fp.fingerprint },
              expectedPins: pins.pins,
              commitMessage: "ship: test",
              prTitle: "Test",
              prBody: "## Summary",
              draft: false,
              createPr: false,
            },
            { env, execAuthorGit: makeBareAuthorGit(bare) },
          );
          expect(res).toMatchObject({ ok: false, committed: false, pushed: false, errorCode: "mutation_failed" });
          expect(res.error).toContain("Git LFS pointer blob detected");
        }
      }

      // 2b. S4/S5/S6: UTF-16LE encoded LFS pointer in candidate tree, 201 clean commits + historical removed attr, non-active .gitattributes comments/names
      {
        // S4: working-tree-encoding=UTF-16LE converts staged worktree file into UTF-8 LFS pointer blob -> rejected pre-commit
        const { bare, root, env } = await setupPublishRepo({ prefix: "ship-hp-s4-utf16-" });
        await writeFile(join(root, ".gitattributes"), "*.ptr working-tree-encoding=UTF-16LE\n", "utf8");
        await git(root, env, "add", ".gitattributes");
        await git(root, env, "commit", "-m", "enable utf16 encoding");
        await execFileAsync("git", ["push", bare, "main:main"], { cwd: root, env });
        const headBefore = await git(root, env, "rev-parse", "HEAD");
        const utf16Ptr = Buffer.from(lfsPointer, "utf16le");
        await writeFile(join(root, "model.ptr"), utf16Ptr);

        const ctx = await inspectPublishContextAt(
          { root },
          { env, execGh: offlineGh, execAuthorGit: makeBareAuthorGit(bare) },
        );
        const pins = await computeCheckoutPins(root, { env });
        if (!pins.ok) throw new Error(pins.error);
        const res = await publishChangesAt(
          buildPublishInput(ctx, pins.pins, { targetBranch: "ship/utf16-lfs", createBranch: true }),
          { env, execAuthorGit: makeBareAuthorGit(bare) },
        );
        expect(res).toMatchObject({ ok: false, committed: false, pushed: false, errorCode: "mutation_failed" });
        expect(res.error).toContain("Git LFS pointer blob detected");
        expect(await git(root, env, "rev-parse", "HEAD")).toBe(headBefore);
        await expect(access(join(root, ".git", "index.lock"))).rejects.toThrow();
      }
      {
        // S11: candidate-tree LFS scan failure preserves distinct non-pointer diagnostic instead of claiming an LFS pointer was detected
        const { base, bare, root, env } = await setupPublishRepo({ prefix: "ship-hp-s11-scan-err-" });
        await writeFile(join(root, "s11.ts"), "export const s11 = 1;\n", "utf8");
        const ctx = await inspectPublishContextAt(
          { root },
          { env, execGh: offlineGh, execAuthorGit: makeBareAuthorGit(bare) },
        );
        const realGit = (await execFileAsync("which", ["git"], { env })).stdout.trim();
        const fakeBin = join(base, "fake-bin");
        await mkdir(fakeBin, { recursive: true });
        await writeFile(
          join(fakeBin, "git"),
          `#!/bin/sh\ncase " $* " in\n  *" cat-file --batch-check=%(objectname) "*) echo "fatal: simulated object read error" >&2; exit 128 ;;\nesac\nexec ${JSON.stringify(realGit)} "$@"\n`,
          "utf8",
        );
        await chmod(join(fakeBin, "git"), 0o755);
        const badEnv = { ...env, PATH: `${fakeBin}:${env.PATH ?? ""}` };
        const pins = await computeCheckoutPins(root, { env: badEnv });
        if (!pins.ok) throw new Error(pins.error);
        const res = await publishChangesAt(
          buildPublishInput(ctx, pins.pins, { targetBranch: "ship/s11-scan-err", createBranch: true }),
          { env: badEnv, execAuthorGit: makeBareAuthorGit(bare) },
        );
        expect(res).toMatchObject({ ok: false, committed: false, pushed: false, errorCode: "mutation_failed" });
        expect(res.error).toBe("Failed to inspect outgoing blob sizes for LFS pointer scan.");
        expect(res.error).not.toContain("pointer blob detected");
      }
      {
        // S5: 201 clean empty commits succeed, and S6 UTF-8 BOM + comment + filter=lfs-cache in root .gitattributes succeed
        const { bare, root, env } = await setupPublishRepo({ prefix: "ship-hp-s5s6-ok-" });
        await writeFile(
          join(root, ".gitattributes"),
          Buffer.concat([
            Buffer.from([0xef, 0xbb, 0xbf]),
            Buffer.from("# *.bin filter=lfs\n*.cache filter=lfs-cache\n", "utf8"),
          ]),
        );
        await git(root, env, "add", ".gitattributes");
        await git(root, env, "commit", "-m", "non-lfs attributes");
        await execFileAsync("git", ["push", bare, "main:main"], { cwd: root, env });
        await git(root, env, "checkout", "-b", "feat/clean-201");
        const baseSha = await git(root, env, "rev-parse", "HEAD");
        const baseTree = await git(root, env, "rev-parse", "HEAD^{tree}");
        let fi = "";
        let mark = 1;
        for (let i = 0; i < 201; i++) {
          const fromRef = i === 0 ? baseSha : `:${mark - 1}`;
          fi += `commit refs/heads/feat/clean-201\nmark :${mark}\nauthor Test <t@example.com> ${1700000000 + i} +0000\ncommitter Test <t@example.com> ${1700000000 + i} +0000\ndata 3\ne${i % 10}\nfrom ${fromRef}\n`;
          mark += 1;
        }
        const fiRes = await runProcess("git", ["fast-import", "--quiet"], { cwd: root, env, stdin: fi });
        expect(fiRes.code).toBe(0);
        await git(root, env, "reset", "--hard", "refs/heads/feat/clean-201");
        expect(baseTree).toBeTruthy();

        const ctx = await inspectPublishContextAt(
          { root },
          { env, execGh: offlineGh, execAuthorGit: makeBareAuthorGit(bare) },
        );
        expect(ctx.aheadCount).toBe(201);
        const pins = await computeCheckoutPins(root, { env });
        if (!pins.ok) throw new Error(pins.error);
        const res = await publishChangesAt(buildPublishInput(ctx, pins.pins), {
          env,
          execAuthorGit: makeBareAuthorGit(bare),
        });
        expect(res).toMatchObject({ ok: true, committed: false, pushed: true });
      }
      {
        // S10 positive: unused LFS rule in base removed BEFORE adding a clean regular .bin in a later commit succeeds
        const { bare, root, env } = await setupPublishRepo({ prefix: "ship-hp-s10-clean-" });
        await mkdir(join(root, "sub"), { recursive: true });
        await writeFile(join(root, "sub", ".gitattributes"), "*.bin filter=lfs\n", "utf8");
        await git(root, env, "add", "sub/.gitattributes");
        await git(root, env, "commit", "-m", "unused base lfs attr");
        await execFileAsync("git", ["push", bare, "main:main"], { cwd: root, env });

        await git(root, env, "checkout", "-b", "feat/rm-unused-attr");
        await rm(join(root, "sub", ".gitattributes"));
        await git(root, env, "add", "-A");
        await git(root, env, "commit", "-m", "remove unused lfs attr");
        await writeFile(join(root, "sub", "regular.bin"), "plain binary payload\n", "utf8");
        await git(root, env, "add", "sub/regular.bin");
        await git(root, env, "commit", "-m", "add regular bin after removal");

        const ctx = await inspectPublishContextAt(
          { root },
          { env, execGh: offlineGh, execAuthorGit: makeBareAuthorGit(bare) },
        );
        const pins = await computeCheckoutPins(root, { env });
        if (!pins.ok) throw new Error(pins.error);
        const res = await publishChangesAt(buildPublishInput(ctx, pins.pins), {
          env,
          execAuthorGit: makeBareAuthorGit(bare),
        });
        expect(res).toMatchObject({ ok: true, committed: false, pushed: true });
      }
      {
        // S13: leading U+FEFF directory name is preserved so active LFS filter=lfs rule is not missed
        const { bare, root, env } = await setupPublishRepo({ prefix: "ship-hp-s13-bom-dir-" });
        const bomDir = "\uFEFFdir";
        await git(root, env, "checkout", "-b", "feat/bom-lfs");
        await mkdir(join(root, bomDir), { recursive: true });
        await writeFile(join(root, bomDir, ".gitattributes"), "*.bin filter=lfs\n", "utf8");
        await writeFile(join(root, bomDir, "model.bin"), "plain payload\n", "utf8");
        await git(root, env, "add", bomDir);
        await git(root, env, "commit", "-m", "bom dir with lfs rule");

        const ctx = await inspectPublishContextAt(
          { root },
          { env, execGh: offlineGh, execAuthorGit: makeBareAuthorGit(bare) },
        );
        const pins = await computeCheckoutPins(root, { env });
        if (!pins.ok) throw new Error(pins.error);
        const res = await publishChangesAt(buildPublishInput(ctx, pins.pins), {
          env,
          execAuthorGit: makeBareAuthorGit(bare),
        });
        expect(res).toMatchObject({ ok: false, committed: false, pushed: false, errorCode: "mutation_failed" });
      }
      {
        // S15: log.diffMerges=combined does not break outgoing path verification across clean merge commits
        const { bare, root, env } = await setupPublishRepo({ prefix: "ship-hp-s15-merge-" });
        await git(root, env, "checkout", "-b", "side");
        await mkdir(join(root, "sub"), { recursive: true });
        await writeFile(join(root, "sub", ".gitattributes"), "*.txt text\n", "utf8");
        await writeFile(join(root, "sub", "doc.txt"), "side text\n", "utf8");
        await git(root, env, "add", "sub");
        await git(root, env, "commit", "-m", "side attrs");
        await git(root, env, "checkout", "-b", "feat/merge-combined", "main");
        await writeFile(join(root, "main-edit.txt"), "main\n", "utf8");
        await git(root, env, "add", "main-edit.txt");
        await git(root, env, "commit", "-m", "branch edit");
        await git(root, env, "merge", "--no-ff", "side", "-m", "merge side");
        await git(root, env, "config", "log.diffMerges", "combined");

        const ctx = await inspectPublishContextAt(
          { root },
          { env, execGh: offlineGh, execAuthorGit: makeBareAuthorGit(bare) },
        );
        const pins = await computeCheckoutPins(root, { env });
        if (!pins.ok) throw new Error(pins.error);
        const res = await publishChangesAt(buildPublishInput(ctx, pins.pins), {
          env,
          execAuthorGit: makeBareAuthorGit(bare),
        });
        expect(res).toMatchObject({ ok: true, committed: false, pushed: true });
      }
      {
        // S16: 100 harmless .gitattributes files added in one commit followed by 200 ordinary edits publish cleanly
        const { bare, root, env } = await setupPublishRepo({ prefix: "ship-hp-s16-attrs-" });
        await git(root, env, "checkout", "-b", "feat/attr-100-edits-200");
        const baseSha = await git(root, env, "rev-parse", "HEAD");
        const attrPayload = "*.txt text\n";
        let fi = `commit refs/heads/feat/attr-100-edits-200\nmark :1\nauthor Test <t@example.com> 1700000000 +0000\ncommitter Test <t@example.com> 1700000000 +0000\ndata 9\nadd attrs\nfrom ${baseSha}\n`;
        for (let i = 0; i < 100; i++) {
          const dirName = `sub-${String(i).padStart(2, "0")}`;
          fi += `M 100644 inline ${dirName}/.gitattributes\ndata ${attrPayload.length}\n${attrPayload}`;
        }
        for (let i = 0; i < 200; i++) {
          const mark = i + 2;
          const body = `edit-${i}\n`;
          fi += `commit refs/heads/feat/attr-100-edits-200\nmark :${mark}\nauthor Test <t@example.com> ${1700000001 + i} +0000\ncommitter Test <t@example.com> ${1700000001 + i} +0000\ndata 5\ne-${String(i).padStart(3, "0")}\nfrom :${mark - 1}\nM 100644 inline edits/file.txt\ndata ${body.length}\n${body}`;
        }
        const fiRes = await runProcess("git", ["fast-import", "--quiet"], { cwd: root, env, stdin: fi });
        expect(fiRes.code).toBe(0);
        await git(root, env, "reset", "--hard", "refs/heads/feat/attr-100-edits-200");

        const ctx = await inspectPublishContextAt(
          { root },
          { env, execGh: offlineGh, execAuthorGit: makeBareAuthorGit(bare) },
        );
        expect(ctx.aheadCount).toBe(201);
        const pins = await computeCheckoutPins(root, { env });
        if (!pins.ok) throw new Error(pins.error);
        const res = await publishChangesAt(buildPublishInput(ctx, pins.pins), {
          env,
          execAuthorGit: makeBareAuthorGit(bare),
        });
        expect(res).toMatchObject({ ok: true, committed: false, pushed: true });
      }

      // 3. Tracked symlink in filesToStage publishes cleanly while symlinked parent directory is rejected pre-stage
      {
        const { bare, root, env } = await setupPublishRepo({ prefix: "ship-hp-symlink-" });
        await symlink("app.ts", join(root, "app-link.ts"));
        await git(root, env, "add", "app-link.ts");

        const ctxSym = await inspectPublishContextAt(
          { root },
          { env, execGh: offlineGh, execAuthorGit: makeBareAuthorGit(bare) },
        );
        const pinsSym = await computeCheckoutPins(root, { env });
        if (!pinsSym.ok) throw new Error(pinsSym.error);

        const symOkRes = await publishChangesAt(
          buildPublishInput(ctxSym, pinsSym.pins, { targetBranch: "ship/symlink-ok", createBranch: true }),
          { env, execAuthorGit: makeBareAuthorGit(bare) },
        );
        expect(symOkRes).toMatchObject({ ok: true, committed: true, pushed: true });

        await git(root, env, "checkout", "main");
        await mkdir(join(root, "realdir"), { recursive: true });
        await writeFile(join(root, "realdir", "file.ts"), "export const s = 1;\n", "utf8");
        await symlink("realdir", join(root, "linkdir"));
        const ctxParent = await inspectPublishContextAt(
          { root },
          { env, execGh: offlineGh, execAuthorGit: makeBareAuthorGit(bare) },
        );
        const pinsParent = await computeCheckoutPins(root, { env });
        if (!pinsParent.ok) throw new Error(pinsParent.error);

        const symParentRes = await publishChangesAt(
          buildPublishInput(ctxParent, pinsParent.pins, {
            targetBranch: "ship/symlink-parent-fail",
            createBranch: true,
            filesToStage: ["linkdir/file.ts"],
            expectedCommitPaths: ["linkdir/file.ts"],
            expectedTreeOid: "a".repeat(40),
            expectedFileFingerprints: { "linkdir/file.ts": `file:0:${"b".repeat(64)}` },
          }),
          { env, execAuthorGit: makeBareAuthorGit(bare) },
        );
        expect(symParentRes).toMatchObject({
          ok: false,
          committed: false,
          pushed: false,
          errorCode: "fingerprint_mismatch",
        });
      }
    },
    60_000,
  );

  it.runIf(process.platform === "linux")(
    "enforces S13 PR state/ref verification (prCreated: false on recovery) and S5/S8 ambiguity/timeout classification",
    async () => {
      // 1. Interrupted gh pr create + observable matching OPEN PR -> unknown_outcome with prCreated: false
      {
        const { bare, root, env } = await setupPublishRepo({ prefix: "ship-hp-s13-rec-" });
        await writeFile(join(root, "c.ts"), "export const c = 3;\n", "utf8");
        const ctx = await inspectPublishContextAt(
          { root },
          { env, execGh: offlineGh, execAuthorGit: makeBareAuthorGit(bare) },
        );
        const pins = await computeCheckoutPins(root, { env });
        if (!pins.ok) throw new Error(pins.error);

        const ghRec = async (_cwd: string, args: readonly string[]): Promise<ExecResult> => {
          if (args[0] === "pr" && args[1] === "create") {
            return { code: 1, stdout: "", stderr: "error connecting to api.github.com" };
          }
          if (args[0] === "pr" && args[1] === "view") {
            const headSha = await git(root, env, "rev-parse", "HEAD");
            return {
              code: 0,
              stderr: "",
              stdout: JSON.stringify({
                number: 55,
                url: "https://github.com/Octocat/Hello-World/pull/55",
                state: "OPEN",
                headRefName: "ship/pr-rec",
                baseRefName: "main",
                headRefOid: headSha,
                isCrossRepository: false,
              }),
            };
          }
          return { code: 0, stdout: "[]", stderr: "" };
        };

        const res = await publishChangesAt(
          buildPublishInput(ctx, pins.pins, { targetBranch: "ship/pr-rec", createBranch: true, createPr: true }),
          { env, execGh: ghRec, execAuthorGit: makeBareAuthorGit(bare) },
        );
        const headSha = await git(root, env, "rev-parse", "HEAD");
        expect(res).toMatchObject({
          ok: false,
          pushed: true,
          remoteHeadSha: headSha,
          prCreated: false,
          prNumber: 55,
          prUrl: "https://github.com/octocat/hello-world/pull/55",
          errorCode: "unknown_outcome",
        });
      }

      // 2. S13: CLOSED / wrong-base / cross-repo PR returned by gh pr view is NOT attached
      for (const badOverride of [
        { state: "CLOSED" },
        { baseRefName: "release" },
        { isCrossRepository: true },
      ]) {
        const { bare, root, env } = await setupPublishRepo({ prefix: "ship-hp-s13-bad-" });
        await writeFile(join(root, "c.ts"), "export const c = 3;\n", "utf8");
        const ctx = await inspectPublishContextAt(
          { root },
          { env, execGh: offlineGh, execAuthorGit: makeBareAuthorGit(bare) },
        );
        const pins = await computeCheckoutPins(root, { env });
        if (!pins.ok) throw new Error(pins.error);

        const ghBadPr = async (_cwd: string, args: readonly string[]): Promise<ExecResult> => {
          if (args[0] === "pr" && args[1] === "create") {
            return { code: 1, stdout: "", stderr: "error connecting to api.github.com" };
          }
          if (args[0] === "pr" && args[1] === "view") {
            const headSha = await git(root, env, "rev-parse", "HEAD");
            return {
              code: 0,
              stderr: "",
              stdout: JSON.stringify({
                number: 77,
                url: "https://github.com/octocat/hello-world/pull/77",
                state: "OPEN",
                headRefName: "ship/pr-bad",
                baseRefName: "main",
                headRefOid: headSha,
                isCrossRepository: false,
                ...badOverride,
              }),
            };
          }
          return { code: 0, stdout: "[]", stderr: "" };
        };

        const res = await publishChangesAt(
          buildPublishInput(ctx, pins.pins, { targetBranch: "ship/pr-bad", createBranch: true, createPr: true }),
          { env, execGh: ghBadPr, execAuthorGit: makeBareAuthorGit(bare) },
        );
        expect(res).toMatchObject({
          ok: false,
          pushed: true,
          prCreated: false,
          prNumber: null,
          prUrl: null,
          errorCode: "unknown_outcome",
        });
      }

      // 2b. S13: gh pr create succeeds, then gh pr view returns mismatched headRefOid -> unknown_outcome with prCreated: false, prNumber: null
      {
        const { bare, root, env } = await setupPublishRepo({ prefix: "ship-hp-s13-oid-" });
        await writeFile(join(root, "oid.ts"), "export const o = 1;\n", "utf8");
        const ctx = await inspectPublishContextAt(
          { root },
          { env, execGh: offlineGh, execAuthorGit: makeBareAuthorGit(bare) },
        );
        const pins = await computeCheckoutPins(root, { env });
        if (!pins.ok) throw new Error(pins.error);

        const ghMismatchOid = async (_cwd: string, args: readonly string[]): Promise<ExecResult> => {
          if (args[0] === "pr" && args[1] === "create") {
            return { code: 0, stdout: "https://github.com/octocat/hello-world/pull/88\n", stderr: "" };
          }
          if (args[0] === "pr" && args[1] === "view") {
            return {
              code: 0,
              stderr: "",
              stdout: JSON.stringify({
                number: 88,
                url: "https://github.com/octocat/hello-world/pull/88",
                state: "OPEN",
                headRefName: "ship/pr-oid-mismatch",
                baseRefName: "main",
                headRefOid: "0".repeat(40),
                isCrossRepository: false,
              }),
            };
          }
          return { code: 0, stdout: "[]", stderr: "" };
        };

        const res = await publishChangesAt(
          buildPublishInput(ctx, pins.pins, { targetBranch: "ship/pr-oid-mismatch", createBranch: true, createPr: true }),
          { env, execGh: ghMismatchOid, execAuthorGit: makeBareAuthorGit(bare) },
        );
        expect(res).toMatchObject({
          ok: false,
          pushed: true,
          prCreated: false,
          prNumber: null,
          prUrl: null,
          errorCode: "unknown_outcome",
        });
      }

      // 2c. S7 & S8 & S9: timed-out gh pr create + observable PR -> timeout w/ PR metadata, JSON null view -> unknown_outcome, secrets scrubbed from RPC error
      {
        const { base, bare, root, env } = await setupPublishRepo({ prefix: "ship-hp-s7s8s9-" });
        await writeFile(join(root, "s7.ts"), "export const s7 = 1;\n", "utf8");
        const db = new Database(":memory:");
        try {
          for (const sql of MIGRATIONS) db.exec(sql);
          const store = new ShipStore(db);
          let viewAsNull = false;
          const mockGhS789 = async (_cwd: string, args: readonly string[]): Promise<ExecResult> => {
            if (args[0] === "api" && args.includes("graphql")) return makeGraphqlGh()(root, args);
            if (args[0] === "pr" && args[1] === "create") {
              if (viewAsNull) {
                return { code: 0, stdout: "https://github.com/octocat/hello-world/pull/91\n", stderr: "" };
              }
              return { code: 1, stdout: "", stderr: "PASSWORD=super-secret-value-12345", errorCode: "ETIMEDOUT" };
            }
            if (args[0] === "pr" && args[1] === "view") {
              if (viewAsNull) {
                return { code: 0, stdout: "null", stderr: "" };
              }
              const headSha = await git(root, env, "rev-parse", "HEAD");
              return {
                code: 0,
                stderr: "",
                stdout: JSON.stringify({
                  number: 90,
                  url: "https://github.com/Octocat/Hello-World/pull/90",
                  state: "OPEN",
                  headRefName:
                    args[2] === "https://github.com/octocat/hello-world/pull/91" ? "ship/s8-null" : args[2],
                  baseRefName: "main",
                  headRefOid: headSha,
                  isCrossRepository: false,
                }),
              };
            }
            return { code: 0, stdout: "[]", stderr: "" };
          };

          const ctxS7 = await inspectPublishContextAt(
            { root },
            { env, execGh: mockGhS789, execAuthorGit: makeBareAuthorGit(bare) },
          );
          const pinsS7 = await computeCheckoutPins(root, { env });
          if (!pinsS7.ok) throw new Error(pinsS7.error);
          const pubS7 = await publishChangesAt(
            buildPublishInput(ctxS7, pinsS7.pins, { targetBranch: "ship/s7-timeout", createBranch: true, createPr: true }),
            { env, execGh: mockGhS789, execAuthorGit: makeBareAuthorGit(bare) },
          );
          const s7Head = await git(root, env, "rev-parse", "HEAD");
          expect(pubS7).toMatchObject({
            ok: false,
            pushed: true,
            remoteHeadSha: s7Head,
            prCreated: false,
            prNumber: 90,
            prUrl: "https://github.com/octocat/hello-world/pull/90",
            errorCode: "timeout",
          });
          expect(pubS7.error).not.toContain("PASSWORD");
          expect(pubS7.error).not.toContain("super-secret-value-12345");

          // Verify runShipPublish preserves timeout + observed PR metadata end-to-end
          await git(root, env, "checkout", "main");
          await git(root, env, "reset", "--hard", ctxS7.inspection.headSha!);
          await writeFile(join(root, "s7b.ts"), "export const s7b = 2;\n", "utf8");
          const ctxS7b = await inspectPublishContextAt(
            { root },
            { env, execGh: mockGhS789, execAuthorGit: makeBareAuthorGit(bare) },
          );
          const runS7 = await runShipPublish(
            { hostId: "host_1", root, requestedBranch: "ship/s7-timeout-run", confirm: true, nowMs: () => 500 },
            {
              inspectPublishContext: async () => ctxS7b,
              publishChanges: (input) =>
                publishChangesAt(input, { env, execGh: mockGhS789, execAuthorGit: makeBareAuthorGit(bare) }),
              requestInput: async () => ({ outcome: "cancelled", reason: "user" }),
              store,
              computePins: async () => {
                const snap = await computeCheckoutPins(root, { env });
                return snap.ok ? { ok: true, pins: snap.pins, error: null } : { ok: false, pins: {}, error: snap.error };
              },
              verifyPins: async () => ({ ok: true, driftedKey: null, reason: null }),
              scanOutboundForLocalSecrets: async () => ({ ok: true, matchedSource: null }),
            },
          );
          expect(runS7).toMatchObject({
            status: "unknown",
            errorCode: "timeout",
            observed: {
              pushed: true,
              prNumber: 90,
              prUrl: "https://github.com/octocat/hello-world/pull/90",
              prCreated: false,
            },
          });

          // S8: JSON `null` from gh pr view after successful push/create does not throw and keeps pushed: true
          viewAsNull = true;
          await git(root, env, "checkout", "main");
          await git(root, env, "reset", "--hard", ctxS7.inspection.headSha!);
          await writeFile(join(root, "s8.ts"), "export const s8 = 3;\n", "utf8");
          const ctxS8 = await inspectPublishContextAt(
            { root },
            { env, execGh: mockGhS789, execAuthorGit: makeBareAuthorGit(bare) },
          );
          const pinsS8 = await computeCheckoutPins(root, { env });
          if (!pinsS8.ok) throw new Error(pinsS8.error);
          const pubS8 = await publishChangesAt(
            buildPublishInput(ctxS8, pinsS8.pins, { targetBranch: "ship/s8-null", createBranch: true, createPr: true }),
            { env, execGh: mockGhS789, execAuthorGit: makeBareAuthorGit(bare) },
          );
          const s8Head = await git(root, env, "rev-parse", "HEAD");
          expect(pubS8).toMatchObject({
            ok: false,
            pushed: true,
            remoteHeadSha: s8Head,
            prCreated: false,
            prNumber: null,
            prUrl: null,
            errorCode: "unknown_outcome",
          });

          // S9: git push stderr local secret is scrubbed from host RPC error text
          await git(root, env, "checkout", "main");
          await git(root, env, "reset", "--hard", ctxS7.inspection.headSha!);
          await writeFile(join(root, "s9.ts"), "export const s9 = 4;\n", "utf8");
          const ctxS9 = await inspectPublishContextAt(
            { root },
            { env, execGh: offlineGh, execAuthorGit: makeBareAuthorGit(bare) },
          );
          const pinsS9 = await computeCheckoutPins(root, { env });
          if (!pinsS9.ok) throw new Error(pinsS9.error);
          const pubS9 = await publishChangesAt(
            buildPublishInput(ctxS9, pinsS9.pins, { targetBranch: "ship/s9-secret", createBranch: true }),
            {
              env,
              execAuthorGit: async (cwd, args, callEnv) =>
                gitSubcommand(args) === "push"
                  ? { code: 1, stdout: "", stderr: "remote rejected: PASSWORD=super-secret-value-12345 [remote rejected]" }
                  : makeBareAuthorGit(bare)(cwd, args, callEnv),
            },
          );
          expect(pubS9.errorCode).toBe("git_push_failed");
          expect(pubS9.error).not.toContain("PASSWORD");
          expect(pubS9.error).not.toContain("super-secret-value-12345");

          // S9: unavailable TMPDIR during branch scratch probe returns structured mutation_failed without throwing or leaking host path
          await git(root, env, "checkout", "main");
          await git(root, env, "reset", "--hard", ctxS7.inspection.headSha!);
          await git(root, env, "config", "includeIf.onbranch:ship/tmp-err.path", join(base, "unused.cfg"));
          await writeFile(join(root, "tmp9.ts"), "export const tmp9 = 5;\n", "utf8");
          const ctxTmpErr = await inspectPublishContextAt(
            { root },
            { env, execGh: offlineGh, execAuthorGit: makeBareAuthorGit(bare) },
          );
          const prevTmpDir = process.env.TMPDIR;
          process.env.TMPDIR = join(base, "does-not-exist");
          let pubTmpErr: Awaited<ReturnType<typeof publishChangesAt>>;
          try {
            const badTmpEnv = { ...env, TMPDIR: process.env.TMPDIR };
            const pinsTmpErr = await computeCheckoutPins(root, { env: badTmpEnv });
            if (!pinsTmpErr.ok) throw new Error(pinsTmpErr.error);
            pubTmpErr = await publishChangesAt(
              buildPublishInput(ctxTmpErr, pinsTmpErr.pins, { targetBranch: "ship/tmp-err", createBranch: true }),
              { env: badTmpEnv, execAuthorGit: makeBareAuthorGit(bare) },
            );
          } finally {
            if (prevTmpDir === undefined) {
              delete process.env.TMPDIR;
            } else {
              process.env.TMPDIR = prevTmpDir;
            }
          }
          expect(pubTmpErr).toMatchObject({ ok: false, committed: false, pushed: false, errorCode: "mutation_failed" });
          expect(pubTmpErr.error).not.toContain(base);
          expect(pubTmpErr.error).not.toContain("does-not-exist");

          // S9 (Round 3): unavailable TMPDIR during Step 5 staging setup returns structured failure without throwing, leaking host path, or leaving locks
          {
            const { base: sBase, bare: sBare, root: sRoot, env: sEnv } = await setupPublishRepo({
              prefix: "ship-hp-s9-stage-",
            });
            await writeFile(join(sRoot, "stage9.ts"), "export const stage9 = 6;\n", "utf8");
            const ctxStage = await inspectPublishContextAt(
              { root: sRoot },
              { env: sEnv, execGh: offlineGh, execAuthorGit: makeBareAuthorGit(sBare) },
            );
            const pinsStage = await computeCheckoutPins(sRoot, { env: sEnv });
            if (!pinsStage.ok) throw new Error(pinsStage.error);
            const prevStageTmp = process.env.TMPDIR;
            const badStageTmp = join(sBase, "does-not-exist-stage");
            const bareExec = makeBareAuthorGit(sBare);
            let pubStageErr: Awaited<ReturnType<typeof publishChangesAt>>;
            try {
              pubStageErr = await publishChangesAt(
                buildPublishInput(ctxStage, pinsStage.pins, { targetBranch: "ship/tmp-stage-err", createBranch: true }),
                {
                  env: sEnv,
                  execAuthorGit: async (cwd, args, callEnv) => {
                    if (gitSubcommand(args) === "ls-remote") {
                      process.env.TMPDIR = badStageTmp;
                    }
                    return bareExec(cwd, args, callEnv);
                  },
                },
              );
            } finally {
              if (prevStageTmp === undefined) {
                delete process.env.TMPDIR;
              } else {
                process.env.TMPDIR = prevStageTmp;
              }
            }
            expect(pubStageErr).toMatchObject({
              ok: false,
              committed: false,
              pushed: false,
              errorCode: "git_stage_failed",
            });
            expect(pubStageErr.error).not.toContain(sBase);
            expect(pubStageErr.error).not.toContain("does-not-exist-stage");
            await expect(access(join(sRoot, ".git", "index.lock"))).rejects.toThrow();
            await expect(access(join(sRoot, ".git", PUBLISH_LOCK_OWNER_FILENAME))).rejects.toThrow();
          }

          // S18: scratch tempObjDir rmSync failure after ref transaction commits preserves completed publish result & target branch
          {
            const { base: sBase, bare: sBare, root: sRoot, env: sEnv } = await setupPublishRepo({
              prefix: "ship-hp-s18-cleanup-",
            });
            await writeFile(join(sRoot, "ahead18.ts"), "export const s18 = 1;\n", "utf8");
            await git(sRoot, sEnv, "add", "ahead18.ts");
            await git(sRoot, sEnv, "commit", "-m", "ahead commit for branch-only publish");
            const ctx18 = await inspectPublishContextAt(
              { root: sRoot },
              { env: sEnv, execGh: offlineGh, execAuthorGit: makeBareAuthorGit(sBare) },
            );
            const pins18 = await computeCheckoutPins(sRoot, { env: sEnv });
            if (!pins18.ok) throw new Error(pins18.error);
            const stageTmp = join(sBase, "s18-tmp");
            await mkdir(stageTmp);
            const prevTmp18 = process.env.TMPDIR;
            process.env.TMPDIR = stageTmp;
            let lockedTmp = false;
            try {
              const res18 = await publishChangesAt(
                buildPublishInput(ctx18, pins18.pins, { targetBranch: "ship/s18-cleanup-err", createBranch: true }),
                {
                  env: { ...sEnv, TMPDIR: stageTmp },
                  execAuthorGit: makeBareAuthorGit(sBare),
                  fsyncDirectory: (dirPath) => {
                    defaultFsyncDirectory(dirPath);
                    if (
                      !lockedTmp &&
                      readFileSync(join(sRoot, ".git", "HEAD"), "utf8").trim() === "ref: refs/heads/ship/s18-cleanup-err"
                    ) {
                      lockedTmp = true;
                      chmodSync(stageTmp, 0o555);
                    }
                  },
                },
              );
              expect(lockedTmp).toBe(true);
              expect(res18).toMatchObject({
                ok: true,
                branch: "ship/s18-cleanup-err",
                committed: false,
                pushed: true,
              });
            } finally {
              chmodSync(stageTmp, 0o755);
              if (prevTmp18 === undefined) {
                delete process.env.TMPDIR;
              } else {
                process.env.TMPDIR = prevTmp18;
              }
            }
          }

          // S21: concurrent HEAD branch switch during uncaught tx throw keeps unknown_outcome and restricts branch to approved plan
          {
            const { bare: sBare, root: sRoot, env: sEnv } = await setupPublishRepo({
              prefix: "ship-hp-s21-branch-",
            });
            await git(sRoot, sEnv, "branch", "unrelated-concurrent");
            await writeFile(join(sRoot, "s21.ts"), "export const s21 = 1;\n", "utf8");
            const ctx21 = await inspectPublishContextAt(
              { root: sRoot },
              { env: sEnv, execGh: makeGraphqlGh(), execAuthorGit: makeBareAuthorGit(sBare) },
            );
            let dirFsyncCalls = 0;
            let simulatedCrash = false;
            let rawOut21: Awaited<ReturnType<typeof publishChangesAt>> | null = null;
            const runS21 = await runShipPublish(
              { hostId: "host_1", root: sRoot, requestedBranch: "ship/s21-branch", confirm: true, nowMs: () => 500 },
              {
                inspectPublishContext: async () => ctx21,
                publishChanges: async (input) => {
                  rawOut21 = await publishChangesAt(input, {
                    env: sEnv,
                    execAuthorGit: makeBareAuthorGit(sBare),
                    fsyncDirectory: (dirPath) => {
                      dirFsyncCalls += 1;
                      if (dirFsyncCalls === 3) {
                        simulatedCrash = true;
                        writeFileSync(join(sRoot, ".git", "HEAD"), "ref: refs/heads/unrelated-concurrent\n", "utf8");
                        throw new Error("simulated fsync crash");
                      }
                      defaultFsyncDirectory(dirPath);
                    },
                  });
                  return rawOut21;
                },
                requestInput: async () => ({ outcome: "cancelled", reason: "user" }),
                store,
                computePins: async () => {
                  const snap = await computeCheckoutPins(sRoot, { env: sEnv });
                  return snap.ok ? { ok: true, pins: snap.pins, error: null } : { ok: false, pins: {}, error: snap.error };
                },
                verifyPins: async () => ({ ok: true, driftedKey: null, reason: null }),
                scanOutboundForLocalSecrets: async () => ({ ok: true, matchedSource: null }),
              },
            );
            expect(simulatedCrash).toBe(true);
            expect(rawOut21).toMatchObject({
              ok: false,
              branch: "main",
              errorCode: "unknown_outcome",
            });
            expect(runS21).toMatchObject({
              status: "unknown",
              errorCode: "unknown_outcome",
              observed: {
                committed: false,
                pushed: false,
                prCreated: false,
              },
            });
          }
        } finally {
          db.close();
        }
      }
      // 3. Explicit gh pr create rejection + 404 pr view -> definite pr_create_failed; remote failure -> unknown_outcome pushed: true; ETIMEDOUT -> timeout
      {
        const { bare, root, env } = await setupPublishRepo({ prefix: "ship-hp-s5s8-" });
        await writeFile(join(root, "d.ts"), "export const d = 4;\n", "utf8");
        const ctx = await inspectPublishContextAt(
          { root },
          { env, execGh: offlineGh, execAuthorGit: makeBareAuthorGit(bare) },
        );
        const pins = await computeCheckoutPins(root, { env });
        if (!pins.ok) throw new Error(pins.error);

        const prFailRes = await publishChangesAt(
          buildPublishInput(ctx, pins.pins, { targetBranch: "ship/pr-rej", createBranch: true, createPr: true }),
          {
            env,
            execAuthorGit: makeBareAuthorGit(bare),
            execGh: async (_cwd, args) =>
              args[1] === "create"
                ? { code: 1, stdout: "", stderr: "GraphQL: Validation Failed" }
                : { code: 1, stdout: "", stderr: 'no pull requests found for branch "ship/pr-rej"' },
          },
        );
        expect(prFailRes).toMatchObject({ ok: false, pushed: true, prCreated: false, errorCode: "pr_create_failed" });

        // Reset back to main and test git push ETIMEDOUT and gh pr create ETIMEDOUT via runShipPublish
        await git(root, env, "checkout", "main");
        await writeFile(join(root, "t.ts"), "export const t = 1;\n", "utf8");
        const ctxT = await inspectPublishContextAt(
          { root },
          { env, execGh: makeGraphqlGh(), execAuthorGit: makeBareAuthorGit(bare) },
        );
        const pinsT = await computeCheckoutPins(root, { env });
        if (!pinsT.ok) throw new Error(pinsT.error);

        const pushTimeout = await publishChangesAt(
          buildPublishInput(ctxT, pinsT.pins, { targetBranch: "ship/push-to", createBranch: true, createPr: true }),
          {
            env,
            execAuthorGit: async (_cwd, args) =>
              gitSubcommand(args) === "ls-remote"
                ? { code: 0, stdout: `${ctxT.inspectedBaseSha!}\trefs/heads/main\n`, stderr: "" }
                : { code: 1, stdout: "", stderr: "timed out", errorCode: "ETIMEDOUT" },
          },
        );
        expect(pushTimeout).toMatchObject({ ok: false, errorCode: "timeout", pushed: false });

        // Reset back to main so remoteFailureRes starts with a fresh pending file
        await git(root, env, "checkout", "main");
        await git(root, env, "reset", "--hard", ctxT.inspection.headSha!);
        await writeFile(join(root, "t-remote.ts"), "export const tr = 1;\n", "utf8");
        const ctxRf = await inspectPublishContextAt(
          { root },
          { env, execGh: offlineGh, execAuthorGit: makeBareAuthorGit(bare) },
        );
        const pinsRf = await computeCheckoutPins(root, { env });
        if (!pinsRf.ok) throw new Error(pinsRf.error);

        // Remote failure porcelain status after bare push accepted commit -> unknown_outcome with pushed=true
        const remoteFailureRes = await publishChangesAt(
          buildPublishInput(ctxRf, pinsRf.pins, { targetBranch: "ship/remote-failure", createBranch: true }),
          {
            env,
            execAuthorGit: async (cwd, args, callEnv) => {
              if (gitSubcommand(args) === "push") {
                const pushOut = await makeBareAuthorGit(bare)(cwd, args, callEnv);
                expect(pushOut.code).toBe(0);
                return {
                  code: 1,
                  stdout:
                    "To https://github.com/octocat/hello-world.git\n!\tHEAD:refs/heads/ship/remote-failure\t[remote failure] (remote failed to report status)\nDone",
                  stderr: "error: failed to push some refs",
                };
              }
              return makeBareAuthorGit(bare)(cwd, args, callEnv);
            },
          },
        );
        const liveHeadRemoteFail = await git(root, env, "rev-parse", "HEAD");
        expect(remoteFailureRes).toMatchObject({
          ok: false,
          committed: true,
          pushed: true,
          headSha: liveHeadRemoteFail,
          remoteHeadSha: liveHeadRemoteFail,
          errorCode: "unknown_outcome",
        });

        // Reset back to main before testing gh pr create ETIMEDOUT via runShipPublish
        await git(root, env, "checkout", "main");
        await git(root, env, "reset", "--hard", ctxT.inspection.headSha!);
        await writeFile(join(root, "t2.ts"), "export const t2 = 1;\n", "utf8");

        const db = new Database(":memory:");
        try {
          for (const sql of MIGRATIONS) db.exec(sql);
          const store = new ShipStore(db);
          const mockGhTimeout = async (_cwd: string, args: readonly string[]): Promise<ExecResult> => {
            if (args[0] === "api" && args.includes("graphql")) return makeGraphqlGh()(root, args);
            if (args[0] === "pr" && args[1] === "create") {
              return { code: 1, stdout: "", stderr: "timed out", errorCode: "ETIMEDOUT" };
            }
            return { code: 0, stdout: "[]", stderr: "" };
          };
          const ctxT2 = await inspectPublishContextAt(
            { root },
            { env, execGh: mockGhTimeout, execAuthorGit: makeBareAuthorGit(bare) },
          );
          const runRes = await runShipPublish(
            { hostId: "host_1", root, confirm: true, nowMs: () => 500 },
            {
              inspectPublishContext: async () => ctxT2,
              publishChanges: (input) =>
                publishChangesAt(input, { env, execGh: mockGhTimeout, execAuthorGit: makeBareAuthorGit(bare) }),
              requestInput: async () => ({ outcome: "cancelled", reason: "user" }),
              store,
              computePins: async () => {
                const snap = await computeCheckoutPins(root, { env });
                return snap.ok ? { ok: true, pins: snap.pins, error: null } : { ok: false, pins: {}, error: snap.error };
              },
              verifyPins: async () => ({ ok: true, driftedKey: null, reason: null }),
              scanOutboundForLocalSecrets: async () => ({ ok: true, matchedSource: null }),
            },
          );
          expect(runRes.status).toBe("unknown");
          if (runRes.status === "unknown") {
            expect(runRes.errorCode).toBe("timeout");
          }
        } finally {
          db.close();
        }
      }
    },
    60_000,
  );
});
