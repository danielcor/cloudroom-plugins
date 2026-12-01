import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import type { PluginInteractionRequest, PluginInteractionResult } from "@get-bb/plugin-sdk";
import type { CheckoutInspection } from "../src/contract.js";
import { MIGRATIONS, ShipStore } from "../src/db.js";
import type { PullRequestSummary, RepoMeta } from "../src/github/client.js";
import {
  isValidGitBranchName,
  isValidGitRemoteName,
  runPreflight,
  suggestShipBranchName,
  type PreflightInput,
} from "../src/publish/preflight.js";
import { CLOUDROOM_PR_FOOTER, synthesizeCommitMessage, synthesizePrTexts } from "../src/publish/pr-texts.js";
import {
  CONFIRM_DWELL_MS,
  runShipPublish,
  type InspectPublishContextOutput,
  type PublishChangesInput,
  type PublishChangesOutput,
  type ShipPublishDeps,
} from "../src/publish/publisher.js";

const openDbs: Database.Database[] = [];

afterEach(() => {
  for (const db of openDbs.splice(0)) {
    db.close();
  }
});

function createTestStore(): ShipStore {
  const db = new Database(":memory:");
  openDbs.push(db);
  for (const sql of MIGRATIONS) {
    db.exec(sql);
  }
  return new ShipStore(db);
}

function baseInspection(overrides: Partial<CheckoutInspection> = {}): CheckoutInspection {
  return {
    root: "/tmp/repo",
    gitDir: "/tmp/repo/.git",
    commonDir: "/tmp/repo/.git",
    headSha: "a".repeat(40),
    branch: "feat/demo",
    isDetached: false,
    isClean: false,
    inProgressOp: null,
    remotes: [{ name: "origin", url: "git@github.com:acme/demo.git", kind: "push" }],
    changedFiles: ["src/index.ts"],
    hardLinks: [],
    submodules: [],
    gitDirLinkIssue: null,
    ...overrides,
  };
}

function baseRepoMeta(overrides: Partial<RepoMeta> = {}): RepoMeta {
  return {
    slug: "acme/demo",
    owner: "acme",
    name: "demo",
    defaultBranch: "main",
    isPrivate: true,
    isFork: false,
    parentSlug: null,
    viewerLogin: "danielcor",
    viewerPermission: "write",
    ...overrides,
  };
}

function baseExistingPr(overrides: Partial<PullRequestSummary> = {}): PullRequestSummary {
  return {
    number: 12,
    url: "https://github.com/acme/demo/pull/12",
    title: "Existing PR title",
    state: "OPEN",
    isDraft: false,
    headRefName: "feat/demo",
    headRefOid: "a".repeat(40),
    baseRefName: "main",
    authorLogin: "danielcor",
    labels: [],
    isCrossRepository: false,
    ...overrides,
  };
}

function basePreflightInput(overrides: Partial<PreflightInput> = {}): PreflightInput {
  return {
    inspection: baseInspection(),
    remoteName: "origin",
    remoteUrl: "git@github.com:acme/demo.git",
    repoMeta: baseRepoMeta(),
    existingPr: null,
    aheadCount: 1,
    diffSecretFinding: null,
    localSecretMatchSource: null,
    ...overrides,
  };
}

function baseContext(overrides: Partial<InspectPublishContextOutput> = {}): InspectPublishContextOutput {
  return {
    inspection: baseInspection(),
    remoteName: "origin",
    remoteUrl: "git@github.com:acme/demo.git",
    repoMeta: baseRepoMeta(),
    existingPr: null,
    aheadCount: 1,
    commitSubjects: ["Add ship publisher workflow"],
    diffText: "+ export const publisherReady = true;\n",
    diffSecretFinding: null,
    localSecretMatchSource: null,
    ...overrides,
  };
}

function defaultPublishOutput(overrides: Partial<PublishChangesOutput> = {}): PublishChangesOutput {
  return {
    ok: true,
    branch: "feat/demo",
    headSha: "b".repeat(40),
    committed: true,
    pushed: true,
    prNumber: 99,
    prUrl: "https://github.com/acme/demo/pull/99",
    prCreated: true,
    error: null,
    ...overrides,
  };
}

describe("pr-texts synthesis", () => {
  it("validates commit hints without echoing rejected secret hints and synthesizes safe auto messages", () => {
    expect(synthesizeCommitMessage({ branch: "feat/a", changedFiles: ["a.ts"], hint: "  ship: clean fix  " })).toEqual({
      ok: true,
      message: "ship: clean fix",
      fromHint: true,
    });

    const leakedHint = `add key API_KEY=${["sk-", "live-secretvalue1234567890123"].join("")}`;
    const secretRejected = synthesizeCommitMessage({ branch: "feat/a", changedFiles: ["a.ts"], hint: leakedHint });
    expect(secretRejected.ok).toBe(false);
    expect(secretRejected.fromHint).toBe(true);
    expect(secretRejected.message).toBe("");
    expect(secretRejected.reason).toContain("secret");

    for (const badHint of ["fixes #123", "update docs [skip ci]", "notify @team", "fix\u200B bug"]) {
      const res = synthesizeCommitMessage({ branch: "feat/a", changedFiles: ["a.ts"], hint: badHint });
      expect(res.ok).toBe(false);
      expect(res.fromHint).toBe(true);
      expect(res.message).toBe("");
    }

    const areaMsg = synthesizeCommitMessage({
      branch: "feat/a",
      changedFiles: ["src\\utils\\helper.ts", "feat_deadbeef1/index.ts"],
    });
    expect(areaMsg.ok).toBe(true);
    expect(areaMsg.fromHint).toBe(false);
    expect(areaMsg.message).toContain("src-utils 1");
    expect(areaMsg.message).toContain("feat_area-index.ts 1");
    expect(areaMsg.message).not.toContain("deadbeef1");

    const branchOnlyMsg = synthesizeCommitMessage({
      branch: "feat/clean-topic",
      changedFiles: [],
    });
    expect(branchOnlyMsg).toEqual({
      ok: true,
      message: "ship: update changes on feat-clean-topic",
      fromHint: false,
    });

    const branchWithSecret = synthesizeCommitMessage({
      branch: `feat/${["AKIA", "IOSFODNN7EXAMPLE"].join("")}`,
      changedFiles: [],
    });
    expect(branchWithSecret).toEqual({
      ok: true,
      message: "ship: update working tree changes",
      fromHint: false,
    });

    const branchWithCloser = synthesizeCommitMessage({
      branch: "feat/fixes #42",
      changedFiles: [],
    });
    expect(branchWithCloser).toEqual({
      ok: true,
      message: "ship: update working tree changes",
      fromHint: false,
    });
  });

  it("synthesizes PR title/body, handles CRLF hints, enforces >5 bullet and 8-gram fallbacks, and scrubs hex/bidi", () => {
    const clean = synthesizePrTexts({
      branch: "feat/clean",
      commitSubjects: ["   ", "---", "First real subject", "Second", "Third", "Fourth", "Fifth"],
      changedFiles: ["src/publisher.ts"],
      diffText: "+ export const publisherReady = true;",
      includeFooter: false,
    });
    expect(clean.usedFallback).toBe(false);
    expect(clean.title).toBe("First real subject");
    expect(clean.body).toBe("## Summary\n\n- First real subject\n- Second\n- Third\n- Fourth");

    const crlfHint = synthesizePrTexts({
      branch: "feat/clean",
      commitSubjects: [],
      changedFiles: ["src/a.ts"],
      titleHint: "Update handler",
      bodyHint: "## Summary\r\n\r\n- First item\r\n- Second item\r\n",
    });
    expect(crlfHint.usedFallback).toBe(false);
    expect(crlfHint.body).toBe(`## Summary\n\n- First item\n- Second item\n\n${CLOUDROOM_PR_FOOTER}`);

    const tooManyBullets = synthesizePrTexts({
      branch: "feat/clean",
      commitSubjects: [],
      changedFiles: ["src/a.ts"],
      titleHint: "Update handler",
      bodyHint: "- One\n- Two\n- Three\n- Four\n- Five\n- Six",
    });
    expect(tooManyBullets.usedFallback).toBe(true);
    expect(tooManyBullets.fallbackReason).toContain("Summary");
    expect(tooManyBullets.body.endsWith(CLOUDROOM_PR_FOOTER)).toBe(true);

    const diffText = "+ const sentence = 'alpha bravo charlie delta echo foxtrot golf hotel india';\n";
    const parroted = synthesizePrTexts({
      branch: "feat/clean",
      commitSubjects: ["alpha bravo charlie delta echo foxtrot golf hotel"],
      changedFiles: ["src/a.ts"],
      diffText,
    });
    expect(parroted.usedFallback).toBe(true);
    expect(parroted.title).not.toContain("alpha bravo");
    expect(parroted.body.endsWith(CLOUDROOM_PR_FOOTER)).toBe(true);

    const invisHint = synthesizePrTexts({
      branch: "feat_deadbeef1",
      commitSubjects: ["Update feat_deadbeef1 handler"],
      changedFiles: ["feat_deadbeef1/index.ts"],
      titleHint: "Bad\u202ETitle",
    });
    expect(invisHint.usedFallback).toBe(true);
    expect(invisHint.title).toBe("Ship updates from feat_topic");
    expect(invisHint.title).not.toContain("deadbeef1");

    const hexSanitizedAuto = synthesizePrTexts({
      branch: "feat_deadbeef1",
      commitSubjects: ["Handle feat_deadbeef1 edge case"],
      changedFiles: ["src/a.ts"],
      includeFooter: false,
    });
    expect(hexSanitizedAuto.usedFallback).toBe(false);
    expect(hexSanitizedAuto.title).toBe("Handle feat_ref edge case");

    // Even if diffText repeats both the branch fallback (8+ words) and the 7-word ultimate fallback,
    // the 7-word ultimate fallback cannot match an 8-word n-gram.
    const adversarialDiff = [
      "Ship updates from poisoned-branch-name-alpha-bravo-charlie-delta-echo-foxtrot",
      "Update 1 file on branch poisoned-branch-name-alpha-bravo-charlie-delta-echo-foxtrot",
      "Update project changes",
      "## Summary",
      "- Publish repository updates",
    ].join("\n");
    const ultimate = synthesizePrTexts({
      branch: "poisoned-branch-name-alpha-bravo-charlie-delta-echo-foxtrot",
      commitSubjects: [],
      changedFiles: ["a.ts"],
      diffText: adversarialDiff,
      titleHint: "Ship updates from poisoned-branch-name-alpha-bravo-charlie-delta-echo-foxtrot",
      includeFooter: false,
    });
    expect(ultimate.usedFallback).toBe(true);
    expect(ultimate.title).toBe("Update project changes");
    expect(ultimate.body).toBe("## Summary\n\n- Publish repository updates");
  });
});

describe("preflight validation & guardrails", () => {
  it("strictly validates branch names, remote names, and suggested branch names", () => {
    expect(isValidGitBranchName("feat/demo-1.0")).toBe(true);
    expect(isValidGitBranchName("ship/src-widget")).toBe(true);
    expect(isValidGitBranchName("HEAD")).toBe(false);
    expect(isValidGitBranchName(" feat/demo")).toBe(false);
    expect(isValidGitBranchName("feat/demo ")).toBe(false);
    expect(isValidGitBranchName("feat/demo\n")).toBe(false);
    expect(isValidGitBranchName("-feat")).toBe(false);
    expect(isValidGitBranchName("feat..bar")).toBe(false);
    expect(isValidGitBranchName("feat@{0}")).toBe(false);
    expect(isValidGitBranchName("feat//bar")).toBe(false);
    expect(isValidGitBranchName("feat/")).toBe(false);
    expect(isValidGitBranchName("feat.")).toBe(false);
    expect(isValidGitBranchName("feat.lock")).toBe(false);
    expect(isValidGitBranchName("a/.hidden")).toBe(false);
    expect(isValidGitBranchName("a/b./c")).toBe(false);
    expect(isValidGitBranchName("a/b.lock/c")).toBe(false);

    expect(isValidGitRemoteName("origin")).toBe(true);
    expect(isValidGitRemoteName("_upstream")).toBe(true);
    expect(isValidGitRemoteName(" origin")).toBe(false);
    expect(isValidGitRemoteName("origin ")).toBe(false);
    expect(isValidGitRemoteName("-origin")).toBe(false);
    expect(isValidGitRemoteName("origin/bad..ref")).toBe(false);
    expect(isValidGitRemoteName("origin/bad.lock")).toBe(false);

    expect(suggestShipBranchName(["src/widget.ts"])).toBe("ship/src-widget");
    expect(suggestShipBranchName(["src/\u200Bwidget.ts"])).toBe("ship/src-widget");
    expect(suggestShipBranchName(["---"])).toBe("ship/changes");
    // 48-char slug ending with a dash boundary strips trailing hyphen cleanly
    const hintAtBoundary = `${"a".repeat(47)}!${"b".repeat(10)}`;
    expect(suggestShipBranchName([], hintAtBoundary)).toBe(`ship/${"a".repeat(47)}`);
  });

  it("blocks invalid remotes, missing/bad repo metadata, insufficient permissions, forks, invalid checkouts, and invalid counts", () => {
    const rBadRemote = runPreflight(
      basePreflightInput({
        remoteName: "-bad remote",
        remoteUrl: "git@gitlab.com:acme/demo.git",
        repoMeta: null,
      }),
    );
    expect(rBadRemote.ok).toBe(false);
    expect(rBadRemote.blockers.map((b) => b.code)).toEqual(
      expect.arrayContaining(["invalid_remote_name", "non_github_remote"]),
    );

    const rNoMeta = runPreflight(basePreflightInput({ repoMeta: null }));
    expect(rNoMeta.ok).toBe(false);
    expect(rNoMeta.blockers.map((b) => b.code)).toContain("repo_metadata_unavailable");

    for (const perm of ["read", "triage", "none", ""]) {
      const rPerm = runPreflight(
        basePreflightInput({ repoMeta: baseRepoMeta({ viewerPermission: perm }) }),
      );
      expect(rPerm.ok).toBe(false);
      expect(rPerm.blockers.map((b) => b.code)).toContain("insufficient_repo_permission");
    }
    for (const perm of ["write", "maintain", "admin"]) {
      const rOk = runPreflight(
        basePreflightInput({ repoMeta: baseRepoMeta({ viewerPermission: perm }) }),
      );
      expect(rOk.ok).toBe(true);
    }

    const rMulti = runPreflight(
      basePreflightInput({
        inspection: baseInspection({
          branch: null,
          isDetached: true,
          headSha: "not-a-sha",
          inProgressOp: "rebase",
          gitDirLinkIssue: "/tmp/.git/index",
        }),
        repoMeta: baseRepoMeta({ isFork: true, parentSlug: "upstream/demo", defaultBranch: "../bad" }),
        aheadCount: -1,
      }),
    );
    expect(rMulti.ok).toBe(false);
    expect(rMulti.blockers.map((b) => b.code)).toEqual(
      expect.arrayContaining([
        "fork_repo",
        "detached_head",
        "in_progress_op",
        "git_dir_symlink",
        "invalid_ahead_count",
        "invalid_base_branch",
      ]),
    );

    // Supports 64-character SHA-256 object format repos
    const rSha256 = runPreflight(
      basePreflightInput({
        inspection: baseInspection({ headSha: "f".repeat(64) }),
      }),
    );
    expect(rSha256.ok).toBe(true);
    expect(rSha256.plan?.expectedHeadSha).toBe("f".repeat(64));
  });

  it("validates branch/base rules, cross-repo PRs, branch switches, and preserves raw labels (no premature steward label block)", () => {
    const onDefault = runPreflight(
      basePreflightInput({
        inspection: baseInspection({ branch: "main", changedFiles: ["src/widget.ts"] }),
        aheadCount: 0,
      }),
    );
    expect(onDefault.ok).toBe(true);
    expect(onDefault.plan?.createBranch).toBe(true);
    expect(onDefault.plan?.targetBranch).toBe("ship/src-widget");
    expect(onDefault.warnings.map((w) => w.code)).toContain("create_branch_from_default");

    // Auto-suggested branch collides with baseBranch -> disambiguates cleanly
    const collisionAvoid = runPreflight(
      basePreflightInput({
        inspection: baseInspection({ branch: "ship/changes", changedFiles: [] }),
        baseBranch: "ship/changes",
        aheadCount: 1,
      }),
    );
    expect(collisionAvoid.ok).toBe(true);
    expect(collisionAvoid.plan?.createBranch).toBe(true);
    expect(collisionAvoid.plan?.targetBranch).toBe("ship/changes-update");

    const badCurrentBranch = runPreflight(
      basePreflightInput({
        inspection: baseInspection({ branch: "feat..bad" }),
      }),
    );
    expect(badCurrentBranch.ok).toBe(false);
    expect(badCurrentBranch.blockers.map((b) => b.code)).toContain("invalid_branch_name");

    const badRequestedWhitespace = runPreflight(
      basePreflightInput({
        inspection: baseInspection({ branch: "main" }),
        requestedBranch: " feat/space ",
      }),
    );
    expect(badRequestedWhitespace.ok).toBe(false);
    expect(badRequestedWhitespace.blockers.map((b) => b.code)).toContain("invalid_branch_name");

    const toDefault = runPreflight(
      basePreflightInput({
        requestedBranch: "main",
      }),
    );
    expect(toDefault.ok).toBe(false);
    expect(toDefault.blockers.map((b) => b.code)).toContain("cannot_publish_default_branch");

    const crossRepo = runPreflight(
      basePreflightInput({
        existingPr: baseExistingPr({ isCrossRepository: true }),
      }),
    );
    expect(crossRepo.ok).toBe(false);
    expect(crossRepo.blockers.map((b) => b.code)).toContain("cross_repo_pr");

    const baseMismatch = runPreflight(
      basePreflightInput({
        existingPr: baseExistingPr({ baseRefName: "release" }),
        baseBranch: "main",
      }),
    );
    expect(baseMismatch.ok).toBe(false);
    expect(baseMismatch.blockers.map((b) => b.code)).toContain("base_branch_mismatch");

    // Contract delta (PR #21 S11): Steward labels remain raw and are NOT blocked prematurely in PR 2B
    const rawLabelsPr = baseExistingPr({ labels: ["claude-pr-steward-active", "needs-review"] });
    const withRawLabels = runPreflight(
      basePreflightInput({
        inspection: baseInspection({ changedFiles: [] }),
        aheadCount: 0,
        existingPr: rawLabelsPr,
      }),
    );
    expect(withRawLabels.ok).toBe(true);
    expect(withRawLabels.plan?.existingPr?.labels).toEqual(["claude-pr-steward-active", "needs-review"]);

    // Switching to a new branch via requestedBranch clears existingPr and enforces nothing_to_ship if clean + aheadCount 0
    const switchAwayClean = runPreflight(
      basePreflightInput({
        inspection: baseInspection({ branch: "feat/demo", changedFiles: [], isClean: true }),
        aheadCount: 0,
        existingPr: rawLabelsPr,
        requestedBranch: "feat/new-branch",
      }),
    );
    expect(switchAwayClean.ok).toBe(false);
    expect(switchAwayClean.blockers.map((b) => b.code)).toContain("nothing_to_ship");

    const switchAwayWithFiles = runPreflight(
      basePreflightInput({
        inspection: baseInspection({ branch: "feat/demo", changedFiles: ["src/a.ts"] }),
        aheadCount: 0,
        existingPr: rawLabelsPr,
        requestedBranch: "feat/new-branch",
      }),
    );
    expect(switchAwayWithFiles.ok).toBe(true);
    expect(switchAwayWithFiles.plan?.createBranch).toBe(true);
    expect(switchAwayWithFiles.plan?.existingPr).toBeNull();
  });

  it("blocks unsafe file paths, normalized hardlinks/submodules, secret filenames, never-edit paths, secrets, and non-interactive public commits", () => {
    const blocked = runPreflight(
      basePreflightInput({
        inspection: baseInspection({
          changedFiles: [".env", ".еnv", ".env.bak", ".github/workflows/ci.yml", "src/app.ts"],
          hardLinks: ["src/app.ts"],
          submodules: ["vendor/sub/"],
        }),
        repoMeta: baseRepoMeta({ isPrivate: false }),
        aheadCount: 0,
        diffSecretFinding: { kind: "AWS access key id", line: 4 },
        localSecretMatchSource: "local_secrets_incomplete:truncated:.env",
        nonInteractive: true,
      }),
    );
    expect(blocked.ok).toBe(false);
    expect(blocked.blockers.map((b) => b.code)).toEqual(
      expect.arrayContaining([
        "hardlink_changed_file",
        "submodule_changed",
        "secret_filename",
        "never_edit_path",
        "secret_content_detected",
        "public_repo_auto_commit_refused",
      ]),
    );
    const secMsg = blocked.blockers.find((b) => b.code === "secret_content_detected")?.message ?? "";
    expect(secMsg).toContain("AWS access key id");
    expect(secMsg).toContain("local_secrets_incomplete:truncated:.env");

    // Traversal, absolute paths, drive letters, NUL bytes, and normalized hardlink/submodule evasion via includeFiles
    const bypass = runPreflight(
      basePreflightInput({
        inspection: baseInspection({
          hardLinks: ["src/app.ts"],
          submodules: ["vendor/sub/"],
        }),
        includeFiles: [
          "/etc/passwd",
          "../escape.ts",
          "a/../b.ts",
          "C:\\secret.txt",
          "bad\0file",
          "\u200B",
          "./src/app.ts",
          "SRC//app.ts",
          "vendor/sub/nested.ts",
        ],
      }),
    );
    expect(bypass.ok).toBe(false);
    expect(bypass.blockers.map((b) => b.code)).toEqual(
      expect.arrayContaining(["invalid_file_path", "hardlink_changed_file", "submodule_changed"]),
    );

    // Selective includeFiles safely omits untracked `.env` when other files are clean
    const selectiveClean = runPreflight(
      basePreflightInput({
        inspection: baseInspection({ changedFiles: [".env", "src/clean.ts"] }),
        includeFiles: ["src/clean.ts", "src/clean.ts"],
      }),
    );
    expect(selectiveClean.ok).toBe(true);
    expect(selectiveClean.plan?.filesToStage).toEqual(["src/clean.ts"]);

    // Public repo rules: interactive ok, clean aheadCount>0 ok, explicit allowPublicCommit ok
    expect(
      runPreflight(
        basePreflightInput({
          repoMeta: baseRepoMeta({ isPrivate: false }),
          nonInteractive: false,
        }),
      ).ok,
    ).toBe(true);
    expect(
      runPreflight(
        basePreflightInput({
          inspection: baseInspection({ changedFiles: [] }),
          repoMeta: baseRepoMeta({ isPrivate: false }),
          nonInteractive: true,
        }),
      ).ok,
    ).toBe(true);
    expect(
      runPreflight(
        basePreflightInput({
          repoMeta: baseRepoMeta({ isPrivate: false }),
          nonInteractive: true,
          allowPublicCommit: true,
        }),
      ).ok,
    ).toBe(true);
  });
});

describe("runShipPublish orchestration & security invariants", () => {
  function makeDeps(
    store: ShipStore,
    overrides: Partial<ShipPublishDeps> = {},
  ): {
    deps: ShipPublishDeps;
    publishCalls: PublishChangesInput[];
    requests: PluginInteractionRequest[];
  } {
    const publishCalls: PublishChangesInput[] = [];
    const requests: PluginInteractionRequest[] = [];
    const deps: ShipPublishDeps = {
      inspectPublishContext: async () => baseContext(),
      publishChanges: async (input) => {
        publishCalls.push(input);
        return defaultPublishOutput({ branch: input.targetBranch });
      },
      requestInput: async (req) => {
        requests.push(req);
        return { outcome: "cancelled", reason: "user" };
      },
      store,
      ...overrides,
    };
    return { deps, publishCalls, requests };
  }

  it("handles blocked preflight, invalid commitMessageHint, dry-run, CLI confirmation_required, confirm=true, and publish failure", async () => {
    const store = createTestStore();

    // 1) Blocked preflight
    const blockedSetup = makeDeps(store, {
      inspectPublishContext: async () =>
        baseContext({
          inspection: baseInspection({ isDetached: true, branch: null }),
        }),
    });
    const blockedRes = await runShipPublish(
      { hostId: "host_1", root: "/tmp/repo", nowMs: () => 1000 },
      blockedSetup.deps,
    );
    expect(blockedRes.status).toBe("blocked");
    expect(blockedSetup.publishCalls).toHaveLength(0);
    expect(store.listAudit({ limit: 1 })[0]).toMatchObject({
      action: "publish.preflight_blocked",
      outcome: "blocked",
      ts: 1000,
    });

    // 2) Invalid commitMessageHint with secret (does not leak raw secret in reason or audit log)
    const secretHint = `ship: token ${["sk-", "live-secretvalue1234567890123"].join("")}`;
    const badCommitSetup = makeDeps(store);
    const badCommitRes = await runShipPublish(
      { hostId: "host_1", root: "/tmp/repo", commitMessageHint: secretHint, nowMs: () => 2000 },
      badCommitSetup.deps,
    );
    expect(badCommitRes.status).toBe("rejected");
    expect(badCommitSetup.publishCalls).toHaveLength(0);
    const commitAudit = store.listAudit({ limit: 1 })[0]!;
    expect(commitAudit.action).toBe("publish.invalid_commit_msg");
    expect(commitAudit.detailJson).not.toContain("sk-live-");

    // 3) Dry run records zero audits and zero mutations
    const beforeAuditCount = store.listAudit({ limit: 50 }).length;
    const drySetup = makeDeps(store);
    const dryRes = await runShipPublish(
      { hostId: "host_1", root: "/tmp/repo", threadId: "thr_1", dryRun: true },
      drySetup.deps,
    );
    expect(dryRes).toMatchObject({
      status: "dry_run",
      commitMessage: "ship: update 1 file (src-index.ts 1)",
      prTitle: "Add ship publisher workflow",
      usedFallback: false,
    });
    expect(drySetup.requests).toHaveLength(0);
    expect(drySetup.publishCalls).toHaveLength(0);
    expect(store.listAudit({ limit: 50 })).toHaveLength(beforeAuditCount);

    // 4) CLI without --confirm returns confirmation_required without mutations
    const cliNeedConfirm = makeDeps(store);
    const needConfirmRes = await runShipPublish(
      { hostId: "host_1", root: "/tmp/repo" },
      cliNeedConfirm.deps,
    );
    expect(needConfirmRes.status).toBe("confirmation_required");
    expect(cliNeedConfirm.publishCalls).toHaveLength(0);

    // 5) CLI with confirm=true publishes and records audit
    const cliConfirm = makeDeps(store);
    const publishedRes = await runShipPublish(
      { hostId: "host_1", root: "/tmp/repo", confirm: true, nowMs: () => 3000 },
      cliConfirm.deps,
    );
    expect(publishedRes.status).toBe("published");
    expect(cliConfirm.publishCalls).toHaveLength(1);
    expect(store.listAudit({ limit: 1 })[0]).toMatchObject({
      action: "publish.succeeded",
      outcome: "ok",
      ts: 3000,
    });

    // 6) Underlying publishChanges failure records publish.failed
    const cliFail = makeDeps(store, {
      publishChanges: async (input) =>
        defaultPublishOutput({
          ok: false,
          branch: input.targetBranch,
          committed: false,
          pushed: false,
          prNumber: null,
          prUrl: null,
          prCreated: false,
          error: "remote rejected push",
        }),
    });
    const failedRes = await runShipPublish(
      { hostId: "host_1", root: "/tmp/repo", confirm: true, nowMs: () => 4000 },
      cliFail.deps,
    );
    expect(failedRes.status).toBe("failed");
    expect(store.listAudit({ limit: 1 })[0]).toMatchObject({
      action: "publish.failed",
      outcome: "error",
      ts: 4000,
    });
  });

  it("enforces interactive dwell timing (including rollback and invalid minDwellMs), strict approval, and cancellation", async () => {
    const store = createTestStore();

    // 1) Fast submission (< 3.5s) rejected
    let clock = 10_000;
    const earlySetup = makeDeps(store, {
      requestInput: async () => {
        clock += 1000;
        return { outcome: "submitted", value: { approved: true } };
      },
    });
    const earlyRes = await runShipPublish(
      { hostId: "host_1", root: "/tmp/repo", threadId: "thr_1", nowMs: () => clock },
      earlySetup.deps,
    );
    expect(earlyRes).toMatchObject({
      status: "rejected",
      reason: "Confirmation submitted before 3.5s dwell period elapsed.",
    });
    expect(earlySetup.publishCalls).toHaveLength(0);
    expect(store.listAudit({ limit: 1 })[0]!.action).toBe("publish.dwell_rejected");

    // 2) Clock rollback (elapsedMs < 0) rejected
    let rollbackClock = 20_000;
    const rollbackSetup = makeDeps(store, {
      requestInput: async () => {
        rollbackClock -= 500;
        return { outcome: "submitted", value: { approved: true } };
      },
    });
    const rollbackRes = await runShipPublish(
      { hostId: "host_1", root: "/tmp/repo", threadId: "thr_1", nowMs: () => rollbackClock },
      rollbackSetup.deps,
    );
    expect(rollbackRes.status).toBe("rejected");
    expect(rollbackSetup.publishCalls).toHaveLength(0);

    // 3) NaN / negative minDwellMs falls back to CONFIRM_DWELL_MS (3500ms)
    for (const badMin of [Number.NaN, -100]) {
      let c = 30_000;
      const badMinSetup = makeDeps(store, {
        requestInput: async () => {
          c += 100;
          return { outcome: "submitted", value: { approved: true } };
        },
      });
      const badMinRes = await runShipPublish(
        { hostId: "host_1", root: "/tmp/repo", threadId: "thr_1", minDwellMs: badMin, nowMs: () => c },
        badMinSetup.deps,
      );
      expect(badMinRes).toMatchObject({
        status: "rejected",
        reason: `Confirmation submitted before ${(CONFIRM_DWELL_MS / 1000).toFixed(1)}s dwell period elapsed.`,
      });
    }

    // 4) Cancelled interaction outcome
    const cancelSetup = makeDeps(store, {
      requestInput: async () => ({ outcome: "cancelled", reason: "timeout" }),
    });
    const cancelRes = await runShipPublish(
      { hostId: "host_1", root: "/tmp/repo", threadId: "thr_1" },
      cancelSetup.deps,
    );
    expect(cancelRes).toMatchObject({ status: "cancelled", reason: "timeout" });

    // 5) Explicit decline and truthy non-boolean approved ("true") both cancel cleanly and describeSubmission checks === true
    for (const approvedVal of [false, "true"]) {
      let seenDescTitle = "";
      const declineSetup = makeDeps(store, {
        requestInput: async (req) => {
          const desc = await req.describeSubmission?.({ approved: approvedVal } as never);
          seenDescTitle = desc?.title ?? "";
          return { outcome: "submitted", value: { approved: approvedVal } as never };
        },
      });
      const declineRes = await runShipPublish(
        { hostId: "host_1", root: "/tmp/repo", threadId: "thr_1" },
        declineSetup.deps,
      );
      expect(seenDescTitle).toBe("Cancelled publish");
      expect(declineRes).toMatchObject({ status: "cancelled", reason: "user_declined" });
      expect(declineSetup.publishCalls).toHaveLength(0);
    }
  });

  it("blocks malformed, invisible, newline-in-title, secret-bearing, or invalid commit edits and local secret scans", async () => {
    const store = createTestStore();

    const submitAfterDwell = async (
      value: Record<string, unknown>,
      extraDeps: Partial<ShipPublishDeps> = {},
    ) => {
      let c = 100_000;
      const setup = makeDeps(store, {
        requestInput: async () => {
          c += 4000;
          return { outcome: "submitted", value: value as never };
        },
        ...extraDeps,
      });
      const result = await runShipPublish(
        { hostId: "host_1", root: "/tmp/repo", threadId: "thr_1", nowMs: () => c },
        setup.deps,
      );
      return { result, publishCalls: setup.publishCalls };
    };

    // Malformed types
    const badType = await submitAfterDwell({ approved: true, prTitle: 123 });
    expect(badType.result.status).toBe("rejected");
    expect(badType.publishCalls).toHaveLength(0);
    expect(store.listAudit({ limit: 1 })[0]!.action).toBe("publish.invalid_pr_text");

    // Newline in prTitle / bidi in prBody / oversize title / oversize body
    for (const badEdit of [
      { approved: true, prTitle: "Line 1\nLine 2" },
      { approved: true, prTitle: "Hidden\u202ETitle" },
      { approved: true, prBody: "Body\u200BHidden" },
      { approved: true, prTitle: "A".repeat(501) },
      { approved: true, prBody: "B".repeat(8001) },
    ]) {
      const res = await submitAfterDwell(badEdit);
      expect(res.result.status).toBe("rejected");
      expect(res.publishCalls).toHaveLength(0);
      expect(store.listAudit({ limit: 1 })[0]!.action).toBe("publish.invalid_pr_text");
    }

    // Secret edited into PR title/body (never echoed in audit_log)
    const awsKey = ["AKIA", "IOSFODNN7EXAMPLE"].join("");
    const secretEdit = await submitAfterDwell({
      approved: true,
      prBody: `## Summary\n\n- Debug ${awsKey}`,
    });
    expect(secretEdit.result.status).toBe("rejected");
    expect(secretEdit.publishCalls).toHaveLength(0);
    const secAudit = store.listAudit({ limit: 1 })[0]!;
    expect(secAudit.action).toBe("publish.secret_rejected");
    expect(secAudit.detailJson).not.toContain(awsKey);

    // Invalid edited commitMessage
    const badCommitEdit = await submitAfterDwell({
      approved: true,
      commitMessage: "feat: fix bug\n\nCloses #99",
    });
    expect(badCommitEdit.result.status).toBe("rejected");
    expect(badCommitEdit.publishCalls).toHaveLength(0);
    expect(store.listAudit({ limit: 1 })[0]!.action).toBe("publish.invalid_commit_msg");

    // Host local-secret scan fails (leak or incomplete scan)
    const localLeak = await submitAfterDwell(
      { approved: true },
      {
        scanOutboundForLocalSecrets: async () => ({
          ok: false,
          matchedSource: "API_KEY in .env",
        }),
      },
    );
    expect(localLeak.result.status).toBe("rejected");
    expect(localLeak.publishCalls).toHaveLength(0);
    expect(store.listAudit({ limit: 1 })[0]).toMatchObject({
      action: "publish.secret_rejected",
    });
  });

  it("enforces checkout pin capture/verification across dwell and executes happy-path + existing-PR publishes", async () => {
    const store = createTestStore();

    // 1) verifyPins without computePins fails closed
    const missingCompute = makeDeps(store, {
      verifyPins: async () => ({ ok: true, driftedKey: null, reason: null }),
    });
    const missingComputeRes = await runShipPublish(
      { hostId: "host_1", root: "/tmp/repo", confirm: true, nowMs: () => 50_000 },
      missingCompute.deps,
    );
    expect(missingComputeRes.status).toBe("rejected");
    expect(missingCompute.publishCalls).toHaveLength(0);
    expect(store.listAudit({ limit: 1 })[0]!.action).toBe("publish.pins_failed");

    // 2) computePins error fails closed before requestInput
    const failedPinCapture = makeDeps(store, {
      computePins: async () => ({ ok: false, pins: {}, error: "hook_unreadable" }),
      verifyPins: async () => ({ ok: true, driftedKey: null, reason: null }),
    });
    const failedPinRes = await runShipPublish(
      { hostId: "host_1", root: "/tmp/repo", threadId: "thr_1", nowMs: () => 60_000 },
      failedPinCapture.deps,
    );
    expect(failedPinRes.status).toBe("rejected");
    expect(failedPinCapture.requests).toHaveLength(0);
    expect(failedPinCapture.publishCalls).toHaveLength(0);
    expect(store.listAudit({ limit: 1 })[0]!.action).toBe("publish.pins_failed");

    // 3) Pin drift across interactive dwell aborts before publishChanges
    let clock = 200_000;
    const driftSetup = makeDeps(store, {
      computePins: async () => ({ ok: true, pins: { "git:config": "sha-before" }, error: null }),
      verifyPins: async () => ({
        ok: false,
        driftedKey: "file:/tmp/repo/.git/hooks/pre-commit",
        reason: "/tmp/repo/.git/hooks/pre-commit changed since watch started",
      }),
      requestInput: async () => {
        clock += 4000;
        return { outcome: "submitted", value: { approved: true } };
      },
    });
    const driftRes = await runShipPublish(
      { hostId: "host_1", root: "/tmp/repo", threadId: "thr_1", nowMs: () => clock },
      driftSetup.deps,
    );
    expect(driftRes).toMatchObject({
      status: "rejected",
      reason: "/tmp/repo/.git/hooks/pre-commit changed since watch started",
    });
    expect(driftSetup.publishCalls).toHaveLength(0);
    expect(store.listAudit({ limit: 1 })[0]!.action).toBe("publish.pin_drift");

    // 4) Happy path after >= 3.5s dwell with edited title/body/commitMessage/draft, pins, and local scan
    let okClock = 300_000;
    const verifiedPinsCalls: Array<Record<string, string>> = [];
    const scannedTexts: string[] = [];
    const happySetup = makeDeps(store, {
      computePins: async () => ({ ok: true, pins: { "git:config": "pin-123" }, error: null }),
      verifyPins: async ({ expectedPins }) => {
        verifiedPinsCalls.push(expectedPins);
        return { ok: true, driftedKey: null, reason: null };
      },
      scanOutboundForLocalSecrets: async ({ text }) => {
        scannedTexts.push(text);
        return { ok: true, matchedSource: null };
      },
      requestInput: async (req) => {
        const desc = await req.describeSubmission?.({ approved: true } as never);
        expect(desc?.title).toBe("Approved push to feat/demo");
        okClock += 3600;
        return {
          outcome: "submitted",
          value: {
            approved: true,
            prTitle: "Edited PR title",
            prBody: "## Summary\n\n- Edited PR body",
            commitMessage: "ship: fix edge case",
            draft: true,
          },
        };
      },
    });
    const happyRes = await runShipPublish(
      { hostId: "host_1", root: "/tmp/repo", threadId: "thr_1", nowMs: () => okClock },
      happySetup.deps,
    );
    expect(happyRes).toMatchObject({
      status: "published",
      publish: { ok: true, prNumber: 99, prUrl: "https://github.com/acme/demo/pull/99" },
    });
    expect(verifiedPinsCalls).toEqual([{ "git:config": "pin-123" }]);
    expect(scannedTexts[0]).toContain("ship: fix edge case");
    expect(scannedTexts[0]).toContain("Edited PR title");
    expect(happySetup.publishCalls[0]).toEqual({
      root: "/tmp/repo",
      remote: "origin",
      repoSlug: "acme/demo",
      targetBranch: "feat/demo",
      createBranch: false,
      baseBranch: "main",
      filesToStage: ["src/index.ts"],
      commitMessage: "ship: fix edge case",
      prTitle: "Edited PR title",
      prBody: "## Summary\n\n- Edited PR body",
      draft: true,
      createPr: true,
      expectedHeadSha: "a".repeat(40),
    });

    // 5) Existing PR updates: createPr=false, backfills prNumber/prUrl, preserves isDraft, sanitizes title, and rejects secret titleHint
    const existingSetup = makeDeps(store, {
      inspectPublishContext: async () =>
        baseContext({
          existingPr: baseExistingPr({
            number: 55,
            url: "https://github.com/acme/demo/pull/55",
            title: "Existing\nTitle\u200BHere",
            isDraft: true,
          }),
        }),
      publishChanges: async (input) => {
        existingSetup.publishCalls.push(input);
        return {
          ok: true,
          branch: input.targetBranch,
          headSha: "c".repeat(40),
          committed: true,
          pushed: true,
          prNumber: null,
          prUrl: null,
          prCreated: false,
          error: null,
        };
      },
    });
    const existingRes = await runShipPublish(
      { hostId: "host_1", root: "/tmp/repo", confirm: true },
      existingSetup.deps,
    );
    expect(existingRes).toMatchObject({
      status: "published",
      publish: { prNumber: 55, prUrl: "https://github.com/acme/demo/pull/55", prCreated: false },
    });
    expect(existingSetup.publishCalls[0]).toMatchObject({
      createPr: false,
      draft: true,
      prTitle: "Existing TitleHere",
    });

    const badExistingHintRes = await runShipPublish(
      {
        hostId: "host_1",
        root: "/tmp/repo",
        dryRun: true,
        titleHint: `Bad ${["AKIA", "IOSFODNN7EXAMPLE"].join("")}`,
      },
      existingSetup.deps,
    );
    expect(badExistingHintRes.status).toBe("rejected");
  });
});
