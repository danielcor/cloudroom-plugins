import { execFileSync } from "node:child_process";
import { lstatSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import type { PluginInteractionRequest } from "@get-bb/plugin-sdk";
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
const tempDirs: string[] = [];

afterEach(() => {
  for (const db of openDbs.splice(0)) {
    db.close();
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function createTempGitRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "ship-pub-test-"));
  tempDirs.push(dir);
  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: "Ship Test",
    GIT_AUTHOR_EMAIL: "ship-test@example.com",
    GIT_COMMITTER_NAME: "Ship Test",
    GIT_COMMITTER_EMAIL: "ship-test@example.com",
  };
  execFileSync("git", ["init", "--initial-branch=main", dir], { env: gitEnv });
  execFileSync("git", ["-C", dir, "config", "user.name", "Ship Test"], { env: gitEnv });
  execFileSync("git", ["-C", dir, "config", "user.email", "ship-test@example.com"], { env: gitEnv });
  execFileSync("git", ["-C", dir, "commit", "--allow-empty", "-m", "init"], { env: gitEnv });
  return dir;
}

function writeRepoFile(repoDir: string, relPath: string, content: string): void {
  const full = join(repoDir, relPath);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content, "utf8");
}

function inspectRealGitIndexAndStatus(dir: string): {
  changedFiles: string[];
  trackedIndexPaths: string[];
  stagedFiles: string[];
  directoryPaths: string[];
  fileFingerprints: Record<string, string>;
} {
  const statusOut = execFileSync("git", ["-C", dir, "status", "--porcelain=v2", "-z", "-uall"], {
    encoding: "utf8",
  });
  const tokens = statusOut.split("\0");
  const changed = new Set<string>();
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!;
    if (!tok || tok.startsWith("# ")) continue;
    if (tok.startsWith("? ")) {
      const p = tok.slice(2);
      if (p) changed.add(p);
    } else if (tok.startsWith("1 ")) {
      const p = tok.split(" ").slice(8).join(" ");
      if (p) changed.add(p);
    } else if (tok.startsWith("2 ")) {
      const p = tok.split(" ").slice(9).join(" ");
      if (p) changed.add(p);
      i += 1; // skip NUL-terminated origPath
    } else if (tok.startsWith("u ")) {
      const p = tok.split(" ").slice(10).join(" ");
      if (p) changed.add(p);
    }
  }

  const trackedIndexPaths = execFileSync("git", ["-C", dir, "ls-files", "-z"], {
    encoding: "utf8",
  })
    .split("\0")
    .filter(Boolean);

  const stagedFiles = execFileSync("git", ["-C", dir, "diff", "--cached", "--name-only", "-z"], {
    encoding: "utf8",
  })
    .split("\0")
    .filter(Boolean);

  const changedFiles = [...changed];
  const directoryPaths: string[] = [];
  const fileFingerprints: Record<string, string> = {};
  for (const p of changedFiles) {
    let fp = "deleted";
    try {
      const st = lstatSync(join(dir, p));
      if (st.isDirectory()) {
        directoryPaths.push(p);
        fp = `dir:${st.ino}`;
      } else {
        fp = `sha256:file:${p}`;
      }
    } catch {
      fp = "deleted";
    }
    Object.defineProperty(fileFingerprints, p, {
      value: fp,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }

  return {
    changedFiles,
    trackedIndexPaths,
    stagedFiles,
    directoryPaths,
    fileFingerprints,
  };
}

function sanitizeUrlLikeHost(rawUrl: string): string {
  const parsed = new URL(rawUrl);
  if (parsed.protocol === "ssh:" || parsed.protocol === "git+ssh:") {
    parsed.password = "";
  } else {
    parsed.username = "";
    parsed.password = "";
  }
  parsed.search = "";
  parsed.hash = "";
  return parsed.toString();
}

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

function fingerprintsFor(files: readonly string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const f of files) {
    Object.defineProperty(out, f, {
      value: `sha256:${f}`,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return out;
}

function basePreflightInput(overrides: Partial<PreflightInput> = {}): PreflightInput {
  const inspection = overrides.inspection ?? baseInspection();
  return {
    inspection,
    remoteName: "origin",
    rawPushRemoteUrl: "git@github.com:acme/demo.git",
    pushUrlCount: 1,
    repoMeta: baseRepoMeta(),
    existingPr: null,
    aheadCount: 1,
    diffSecretFinding: null,
    localSecretMatchSource: null,
    fileFingerprints: overrides.fileFingerprints ?? fingerprintsFor(inspection.changedFiles),
    directoryPaths: overrides.directoryPaths ?? [],
    trackedIndexPaths: overrides.trackedIndexPaths ?? [],
    stagedFiles: overrides.stagedFiles ?? [],
    ...overrides,
  };
}

function baseContext(overrides: Partial<InspectPublishContextOutput> = {}): InspectPublishContextOutput {
  const inspection = overrides.inspection ?? baseInspection();
  return {
    inspection,
    remoteName: "origin",
    rawPushRemoteUrl: "git@github.com:acme/demo.git",
    pushUrlCount: 1,
    repoMeta: baseRepoMeta(),
    existingPr: null,
    inspectedBaseBranch: "main",
    aheadCount: 1,
    commitSubjects: ["Add ship publisher workflow"],
    diffText: "+ export const publisherReady = true;\n",
    diffSecretFinding: null,
    localSecretMatchSource: null,
    fileFingerprints: overrides.fileFingerprints ?? fingerprintsFor(inspection.changedFiles),
    directoryPaths: overrides.directoryPaths ?? [],
    trackedIndexPaths: overrides.trackedIndexPaths ?? [],
    stagedFiles: overrides.stagedFiles ?? [],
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
  it("validates Git-compatible branch/remote names while keeping generated branch slugs narrow (S7)", () => {
    expect(isValidGitBranchName("feat/demo-1.0")).toBe(true);
    expect(isValidGitBranchName("ship/src-widget")).toBe(true);
    expect(isValidGitBranchName("_release")).toBe(true);
    expect(isValidGitBranchName("feat/añadir")).toBe(true);
    expect(isValidGitBranchName("feat/a+b")).toBe(true);
    expect(isValidGitBranchName("feat/a./b")).toBe(true);
    expect(isValidGitBranchName("feat/@bar")).toBe(true);

    expect(isValidGitBranchName("HEAD")).toBe(false);
    expect(isValidGitBranchName("@")).toBe(false);
    expect(isValidGitBranchName(" feat/demo")).toBe(false);
    expect(isValidGitBranchName("feat/demo ")).toBe(false);
    expect(isValidGitBranchName("feat/demo\n")).toBe(false);
    expect(isValidGitBranchName("feat/\u200Bdemo")).toBe(false);
    expect(isValidGitBranchName("-feat")).toBe(false);
    expect(isValidGitBranchName("feat/a~b")).toBe(false);
    expect(isValidGitBranchName("feat/a^b")).toBe(false);
    expect(isValidGitBranchName("feat/a:b")).toBe(false);
    expect(isValidGitBranchName("feat/a?b")).toBe(false);
    expect(isValidGitBranchName("feat/a*b")).toBe(false);
    expect(isValidGitBranchName("feat/a[b")).toBe(false);
    expect(isValidGitBranchName("feat/a\\b")).toBe(false);
    expect(isValidGitBranchName("feat..bar")).toBe(false);
    expect(isValidGitBranchName("feat@{0}")).toBe(false);
    expect(isValidGitBranchName("feat//bar")).toBe(false);
    expect(isValidGitBranchName("/feat")).toBe(false);
    expect(isValidGitBranchName("feat/")).toBe(false);
    expect(isValidGitBranchName("feat.")).toBe(false);
    expect(isValidGitBranchName("feat.lock")).toBe(false);
    expect(isValidGitBranchName("a/.hidden")).toBe(false);
    expect(isValidGitBranchName("a/b.lock/c")).toBe(false);
    // Nested refs >255 bytes across valid segments are allowed by Git (S7)
    expect(isValidGitBranchName(`${"a".repeat(140)}/${"b".repeat(140)}`)).toBe(true);

    expect(isValidGitRemoteName("origin")).toBe(true);
    expect(isValidGitRemoteName("_upstream")).toBe(true);
    expect(isValidGitRemoteName(`${"r".repeat(140)}/${"s".repeat(140)}`)).toBe(true);
    expect(isValidGitRemoteName(" origin")).toBe(false);
    expect(isValidGitRemoteName("origin ")).toBe(false);
    expect(isValidGitRemoteName("-origin")).toBe(false);
    expect(isValidGitRemoteName("@")).toBe(false);
    expect(isValidGitRemoteName("origin/bad..ref")).toBe(false);
    expect(isValidGitRemoteName("origin/bad.lock")).toBe(false);

    expect(suggestShipBranchName(["src/widget.ts"])).toBe("ship/src-widget");
    expect(suggestShipBranchName(["src/\u200Bwidget.ts"])).toBe("ship/src-widget");
    expect(suggestShipBranchName(["feat/añadir.ts"])).toBe("ship/feat-a-adir");
    expect(suggestShipBranchName(["---"])).toBe("ship/changes");
    const hintAtBoundary = `${"a".repeat(47)}!${"b".repeat(10)}`;
    expect(suggestShipBranchName([], hintAtBoundary)).toBe(`ship/${"a".repeat(47)}`);

    // Repo with `_release` defaultBranch publishes cleanly
    const underscoreBase = runPreflight(
      basePreflightInput({
        repoMeta: baseRepoMeta({ defaultBranch: "_release" }),
      }),
    );
    expect(underscoreBase.ok).toBe(true);
    expect(underscoreBase.plan?.baseBranch).toBe("_release");

    // Repo with invalid defaultBranch succeeds when valid explicit baseBranch is given, and blocks when omitted
    const explicitValidOverride = runPreflight(
      basePreflightInput({
        repoMeta: baseRepoMeta({ defaultBranch: "../bad" }),
        baseBranch: "main",
      }),
    );
    expect(explicitValidOverride.ok).toBe(true);
    expect(explicitValidOverride.plan?.baseBranch).toBe("main");

    const invalidOmitted = runPreflight(
      basePreflightInput({
        repoMeta: baseRepoMeta({ defaultBranch: "../bad" }),
      }),
    );
    expect(invalidOmitted.ok).toBe(false);
    expect(invalidOmitted.blockers.map((b) => b.code)).toContain("invalid_base_branch");
  });

  it("binds single verified push URL to repoMeta and blocks mismatches, missing/ambiguous push URLs, permissions, and bad checkouts (S1)", () => {
    // Public push URL paired with private repoMeta for a different repo must fail closed
    const mismatchedRepo = runPreflight(
      basePreflightInput({
        inspection: baseInspection({
          remotes: [{ name: "origin", url: "https://github.com/acme/public-repo.git", kind: "push" }],
        }),
        rawPushRemoteUrl: "https://github.com/acme/public-repo.git",
        repoMeta: baseRepoMeta({ slug: "acme/private-repo", name: "private-repo", isPrivate: true }),
      }),
    );
    expect(mismatchedRepo.ok).toBe(false);
    expect(mismatchedRepo.blockers.map((b) => b.code)).toContain("repo_meta_mismatch");

    // repoMeta owner/name inconsistent with repoMeta.slug
    const mismatchedOwnerName = runPreflight(
      basePreflightInput({
        repoMeta: baseRepoMeta({ slug: "acme/demo", owner: "evil", name: "demo" }),
      }),
    );
    expect(mismatchedOwnerName.ok).toBe(false);
    expect(mismatchedOwnerName.blockers.map((b) => b.code)).toContain("repo_meta_mismatch");

    // Inspected push remote URL disagrees with rawPushRemoteUrl
    const urlMismatch = runPreflight(
      basePreflightInput({
        inspection: baseInspection({
          remotes: [{ name: "origin", url: "https://github.com/acme/other.git", kind: "push" }],
        }),
        rawPushRemoteUrl: "git@github.com:acme/demo.git",
      }),
    );
    expect(urlMismatch.ok).toBe(false);
    expect(urlMismatch.blockers.map((b) => b.code)).toContain("remote_url_mismatch");

    // Multiple push URLs on the same remote name -> ambiguous_push_remote
    const multiPush = runPreflight(
      basePreflightInput({
        inspection: baseInspection({
          remotes: [
            { name: "origin", url: "git@github.com:acme/demo.git", kind: "push" },
            { name: "origin", url: "git@github.com:acme/mirror.git", kind: "push" },
          ],
        }),
        pushUrlCount: 2,
      }),
    );
    expect(multiPush.ok).toBe(false);
    expect(multiPush.blockers.map((b) => b.code)).toContain("ambiguous_push_remote");

    // S1: Complete pushUrlCount > 1 blocks even when inspection.remotes omits an unsupported second URL
    const hiddenSecondPush = runPreflight(
      basePreflightInput({
        pushUrlCount: 2,
      }),
    );
    expect(hiddenSecondPush.ok).toBe(false);
    expect(hiddenSecondPush.blockers.map((b) => b.code)).toContain("ambiguous_push_remote");

    // S1: pushUrlCount <= 0 or non-integer fails closed even with a push remote entry
    for (const badCount of [0, Number.NaN]) {
      const zeroPush = runPreflight(basePreflightInput({ pushUrlCount: badCount }));
      expect(zeroPush.ok).toBe(false);
      expect(zeroPush.blockers.map((b) => b.code)).toContain("non_github_remote");
    }

    // S8 & F3: Credentialed rawPushRemoteUrl is rejected even when host inspection stripped userinfo, without leaking raw URLs/secrets
    const credMismatch = runPreflight(
      basePreflightInput({
        inspection: baseInspection({
          remotes: [{ name: "origin", url: "https://github.com/acme/demo.git", kind: "push" }],
        }),
        rawPushRemoteUrl: "https://alice:ghp_supersecret123@github.com/acme/demo.git",
      }),
    );
    expect(credMismatch.ok).toBe(false);
    expect(credMismatch.blockers.map((b) => b.code)).toContain("non_github_remote");
    expect(JSON.stringify(credMismatch)).not.toContain("ghp_supersecret123");
    expect(JSON.stringify(credMismatch)).not.toContain("https://");

    for (const rawCredUrl of [
      "https://alice:ghp_supersecret456@github.com:443/acme/demo.git",
      "https://@github.com/acme/demo.git",
    ]) {
      const rawCredBlocked = runPreflight(
        basePreflightInput({
          inspection: baseInspection({
            remotes: [{ name: "origin", url: sanitizeUrlLikeHost(rawCredUrl), kind: "push" }],
          }),
          rawPushRemoteUrl: rawCredUrl,
        }),
      );
      expect(rawCredBlocked.ok).toBe(false);
      expect(rawCredBlocked.blockers.map((b) => b.code)).toContain("non_github_remote");
      expect(JSON.stringify(rawCredBlocked)).not.toContain("ghp_supersecret456");
      expect(JSON.stringify(rawCredBlocked)).not.toContain("https://");
    }

    const bothCreds = runPreflight(
      basePreflightInput({
        inspection: baseInspection({
          remotes: [{ name: "origin", url: "https://alice:ghp_supersecret456@github.com/acme/demo.git", kind: "push" }],
        }),
        rawPushRemoteUrl: "https://alice:ghp_supersecret456@github.com/acme/demo.git",
      }),
    );
    expect(bothCreds.ok).toBe(false);
    expect(bothCreds.blockers.map((b) => b.code)).toContain("non_github_remote");
    expect(JSON.stringify(bothCreds)).not.toContain("ghp_supersecret456");
    expect(JSON.stringify(bothCreds)).not.toContain("https://");

    const nonGhCreds = runPreflight(
      basePreflightInput({
        inspection: baseInspection({
          remotes: [{ name: "origin", url: "https://alice:glpat_secret789@gitlab.com/acme/demo.git", kind: "push" }],
        }),
        rawPushRemoteUrl: "https://alice:glpat_secret789@gitlab.com/acme/demo.git",
      }),
    );
    expect(nonGhCreds.ok).toBe(false);
    expect(nonGhCreds.blockers.map((b) => b.code)).toContain("non_github_remote");
    expect(JSON.stringify(nonGhCreds)).not.toContain("glpat_secret789");
    expect(JSON.stringify(nonGhCreds)).not.toContain("https://");

    // F3: Explicit default HTTPS :443 / SSH :22 ports match host-sanitized URLs while genuine transport/user/repo mismatches fail
    const realPortRepo = createTempGitRepo();
    execFileSync("git", ["-C", realPortRepo, "remote", "add", "origin", "https://github.com:443/acme/demo.git"]);
    const rawFromGit = execFileSync("git", ["-C", realPortRepo, "remote", "get-url", "--push", "--all", "origin"], {
      encoding: "utf8",
    })
      .trim()
      .split("\n")
      .filter(Boolean);
    expect(rawFromGit).toEqual(["https://github.com:443/acme/demo.git"]);
    const sanitizedForHost = sanitizeUrlLikeHost(rawFromGit[0]!);
    expect(sanitizedForHost).toBe("https://github.com/acme/demo.git");

    const httpsPortCanon = runPreflight(
      basePreflightInput({
        inspection: baseInspection({
          remotes: [{ name: "origin", url: sanitizedForHost, kind: "push" }],
        }),
        rawPushRemoteUrl: rawFromGit[0]!,
        pushUrlCount: rawFromGit.length,
      }),
    );
    expect(httpsPortCanon.ok).toBe(true);
    expect(httpsPortCanon.plan?.remoteUrl).toBe("https://github.com:443/acme/demo.git");

    const sshPortCanon = runPreflight(
      basePreflightInput({
        inspection: baseInspection({
          remotes: [{ name: "origin", url: "ssh://git@github.com/acme/demo.git", kind: "push" }],
        }),
        rawPushRemoteUrl: "ssh://git@github.com:22/acme/demo.git",
      }),
    );
    expect(sshPortCanon.ok).toBe(true);
    expect(sshPortCanon.plan?.remoteUrl).toBe("ssh://git@github.com:22/acme/demo.git");

    for (const [inspectedUrl, rawUrl] of [
      ["https://github.com/acme/demo.git", "http://github.com/acme/demo.git"],
      ["https://github.com/acme/demo.git", "git@github.com:acme/demo.git"],
      ["ssh://alice@github.com/acme/demo.git", "ssh://bob@github.com/acme/demo.git"],
      ["https://github.com/acme/other.git", "https://github.com/acme/demo.git"],
    ] as const) {
      const destMismatch = runPreflight(
        basePreflightInput({
          inspection: baseInspection({
            remotes: [{ name: "origin", url: inspectedUrl, kind: "push" }],
          }),
          rawPushRemoteUrl: rawUrl,
        }),
      );
      expect(destMismatch.ok).toBe(false);
      expect(destMismatch.blockers.map((b) => b.code)).toContain("remote_url_mismatch");
    }

    // S10: SSH login name is allowed, while SSH URLs with embedded passwords are rejected without leaking raw URL/password
    for (const allowedSsh of [
      "ssh://git@github.com/acme/demo.git",
      "ssh://git@github.com:22/acme/demo.git",
    ]) {
      const sshOk = runPreflight(
        basePreflightInput({
          inspection: baseInspection({
            remotes: [{ name: "origin", url: allowedSsh, kind: "push" }],
          }),
          rawPushRemoteUrl: allowedSsh,
        }),
      );
      expect(sshOk.ok).toBe(true);
      expect(sshOk.plan?.remoteUrl).toBe(allowedSsh);
    }

    for (const [sshWithPass, leakedSecret] of [
      ["ssh://git:ssh_secret_123@github.com/acme/demo.git", "ssh_secret_123"],
      ["ssh://:ssh_secret_456@github.com/acme/demo.git", "ssh_secret_456"],
      ["ssh://git:@github.com/acme/demo.git", "ssh://"],
      ["ssh://git:ssh_secret_789@github.com:22/acme/demo.git", "ssh_secret_789"],
    ] as const) {
      const sshBad = runPreflight(
        basePreflightInput({
          inspection: baseInspection({
            remotes: [{ name: "origin", url: sanitizeUrlLikeHost(sshWithPass), kind: "push" }],
          }),
          rawPushRemoteUrl: sshWithPass,
        }),
      );
      expect(sshBad.ok).toBe(false);
      expect(sshBad.blockers.map((b) => b.code)).toContain("non_github_remote");
      expect(JSON.stringify(sshBad)).not.toContain(leakedSecret);
      expect(JSON.stringify(sshBad)).not.toContain("ssh://");
    }

    // Only a fetch remote entry exists (no push entry)
    const noPush = runPreflight(
      basePreflightInput({
        inspection: baseInspection({
          remotes: [{ name: "origin", url: "git@github.com:acme/demo.git", kind: "fetch" }],
        }),
      }),
    );
    expect(noPush.ok).toBe(false);
    expect(noPush.blockers.map((b) => b.code)).toContain("non_github_remote");

    const rBadRemote = runPreflight(
      basePreflightInput({
        remoteName: "-bad remote",
        rawPushRemoteUrl: "git@gitlab.com:acme/demo.git",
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
      expect(rOk.plan?.remoteUrl).toBe("git@github.com:acme/demo.git");
      expect(rOk.plan?.expectedCurrentBranch).toBe("feat/demo");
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

    const rSha256 = runPreflight(
      basePreflightInput({
        inspection: baseInspection({ headSha: "f".repeat(64) }),
      }),
    );
    expect(rSha256.ok).toBe(true);
    expect(rSha256.plan?.expectedHeadSha).toBe("f".repeat(64));
  });

  it("validates branch/base rules, cross-repo PRs, branch switches, and preserves raw labels", () => {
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

    const rawLabelsPr = baseExistingPr({ labels: ["claude-pr-steward-active", "needs-review"] });
    const withRawLabels = runPreflight(
      basePreflightInput({
        inspection: baseInspection({ changedFiles: [] }),
        aheadCount: 0,
        existingPr: rawLabelsPr,
      }),
    );
    expect(withRawLabels.ok).toBe(true);
    expect(withRawLabels.plan?.existingPr).toEqual({
      number: 12,
      url: "https://github.com/acme/demo/pull/12",
      isDraft: false,
    });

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
    expect(switchAwayWithFiles.resolvedBaseBranch).toBe("main");
  });

  it("enforces exact includeFiles matching, file fingerprints, path safety, hardlinks/submodules, secret guards, and public repo guard (S2, S4)", () => {
    // S2: directory names or non-exact paths in includeFiles are blocked even if they contain protected workflows
    const dirInclude = runPreflight(
      basePreflightInput({
        inspection: baseInspection({
          changedFiles: ["nested/.github/workflows/ci.yml", "src/app.ts"],
        }),
        includeFiles: ["nested", "src", "./src/app.ts"],
      }),
    );
    expect(dirInclude.ok).toBe(false);
    expect(dirInclude.blockers.map((b) => b.code)).toContain("uninspected_file_path");
    expect(dirInclude.blockers.find((b) => b.code === "uninspected_file_path")?.paths).toEqual([
      "nested",
      "src",
      "./src/app.ts",
    ]);

    // S2 & S9: Identify directories strictly from inspected filesystem type without descendant heuristics
    const replacedByDirWithType = runPreflight(
      basePreflightInput({
        inspection: baseInspection({
          changedFiles: ["foo", "foo/.github/workflows/pwn.yml"],
        }),
        includeFiles: ["foo"],
        directoryPaths: ["foo"],
        fileFingerprints: fingerprintsFor(["foo", "foo/.github/workflows/pwn.yml"]),
      }),
    );
    expect(replacedByDirWithType.ok).toBe(false);
    expect(replacedByDirWithType.blockers.map((b) => b.code)).toContain("directory_path_selected");

    const replacedByEmptyDir = runPreflight(
      basePreflightInput({
        inspection: baseInspection({
          changedFiles: ["foo"],
        }),
        includeFiles: ["foo"],
        directoryPaths: ["foo"],
        fileFingerprints: fingerprintsFor(["foo"]),
      }),
    );
    expect(replacedByEmptyDir.ok).toBe(false);
    expect(replacedByEmptyDir.blockers.map((b) => b.code)).toContain("directory_path_selected");

    const dirFingerprint = runPreflight(
      basePreflightInput({
        inspection: baseInspection({
          changedFiles: ["foo"],
        }),
        includeFiles: ["foo"],
        fileFingerprints: { foo: "dir:123" },
      }),
    );
    expect(dirFingerprint.ok).toBe(false);
    expect(dirFingerprint.blockers.map((b) => b.code)).toContain("directory_path_selected");

    // Case-sensitive coexistence: file `Foo` alongside directory `foo/child.txt` is allowed
    const caseSensitiveCoexist = runPreflight(
      basePreflightInput({
        inspection: baseInspection({
          changedFiles: ["Foo", "foo/child.txt"],
        }),
        includeFiles: ["Foo"],
        directoryPaths: ["foo"],
        fileFingerprints: fingerprintsFor(["Foo", "foo/child.txt"]),
      }),
    );
    expect(caseSensitiveCoexist.ok).toBe(true);
    expect(caseSensitiveCoexist.plan?.filesToStage).toEqual(["Foo"]);

    // Directory-to-file replacement: new regular file `foo` alongside deleted descendants is allowed
    const dirToFileReplace = runPreflight(
      basePreflightInput({
        inspection: baseInspection({
          changedFiles: ["foo", "foo/old.txt"],
        }),
        includeFiles: ["foo", "foo/old.txt"],
        directoryPaths: [],
        fileFingerprints: { foo: "sha256:newfile", "foo/old.txt": "deleted" },
      }),
    );
    expect(dirToFileReplace.ok).toBe(true);
    expect(dirToFileReplace.plan?.filesToStage).toEqual(["foo", "foo/old.txt"]);

    // S11: Replacing a tracked directory with a regular file without selecting all changed descendants
    const dirToFileUnselectedDescendant = runPreflight(
      basePreflightInput({
        inspection: baseInspection({
          changedFiles: ["foo", "foo/old.txt"],
        }),
        includeFiles: ["foo"],
        directoryPaths: [],
        fileFingerprints: { foo: "sha256:newfile", "foo/old.txt": "deleted" },
      }),
    );
    expect(dirToFileUnselectedDescendant.ok).toBe(false);
    expect(dirToFileUnselectedDescendant.blockers.map((b) => b.code)).toContain(
      "unselected_replaced_descendants",
    );

    // S11: Selecting all replaced descendants including protected paths enforces never_edit_path without unselected_replaced_descendants
    const dirToFileWithProtectedDescendantSelected = runPreflight(
      basePreflightInput({
        inspection: baseInspection({
          changedFiles: ["foo", "foo/.github/workflows/ci.yml"],
        }),
        includeFiles: ["foo", "foo/.github/workflows/ci.yml"],
        directoryPaths: [],
        fileFingerprints: {
          foo: "sha256:newfile",
          "foo/.github/workflows/ci.yml": "deleted",
        },
      }),
    );
    expect(dirToFileWithProtectedDescendantSelected.ok).toBe(false);
    expect(dirToFileWithProtectedDescendantSelected.blockers.map((b) => b.code)).toContain(
      "never_edit_path",
    );
    expect(dirToFileWithProtectedDescendantSelected.blockers.map((b) => b.code)).not.toContain(
      "unselected_replaced_descendants",
    );

    // S11: Replaced directory containing a submodule blocks when submodule is not selected
    const dirToFileWithSubmodule = runPreflight(
      basePreflightInput({
        inspection: baseInspection({
          changedFiles: ["foo"],
          submodules: ["foo/sub"],
        }),
        includeFiles: ["foo"],
        directoryPaths: [],
        fileFingerprints: { foo: "sha256:newfile" },
      }),
    );
    expect(dirToFileWithSubmodule.ok).toBe(false);
    expect(dirToFileWithSubmodule.blockers.map((b) => b.code)).toContain(
      "unselected_replaced_descendants",
    );

    // S11: Selecting all multi-level descendants when replacing a directory with a file succeeds
    const dirToFileAllDescendantsSelected = runPreflight(
      basePreflightInput({
        inspection: baseInspection({
          changedFiles: ["foo", "foo/old.txt", "foo/sub/deep.txt"],
        }),
        includeFiles: ["foo", "foo/old.txt", "foo/sub/deep.txt"],
        directoryPaths: [],
        fileFingerprints: {
          foo: "sha256:newfile",
          "foo/old.txt": "deleted",
          "foo/sub/deep.txt": "deleted",
        },
      }),
    );
    expect(dirToFileAllDescendantsSelected.ok).toBe(true);
    expect(dirToFileAllDescendantsSelected.plan?.filesToStage).toEqual([
      "foo",
      "foo/old.txt",
      "foo/sub/deep.txt",
    ]);

    // S11: Partial descendant selection still blocks for remaining unselected descendants
    const dirToFilePartialDescendantsSelected = runPreflight(
      basePreflightInput({
        inspection: baseInspection({
          changedFiles: ["foo", "foo/old.txt", "foo/sub/deep.txt"],
        }),
        includeFiles: ["foo", "foo/old.txt"],
        directoryPaths: [],
        fileFingerprints: {
          foo: "sha256:newfile",
          "foo/old.txt": "deleted",
          "foo/sub/deep.txt": "deleted",
        },
      }),
    );
    expect(dirToFilePartialDescendantsSelected.ok).toBe(false);
    expect(dirToFilePartialDescendantsSelected.blockers.map((b) => b.code)).toContain(
      "unselected_replaced_descendants",
    );

    // F1 (real Git): assume-unchanged and skip-worktree hide tracked descendants from git status while D/F still blocks
    for (const indexFlag of ["--assume-unchanged", "--skip-worktree"] as const) {
      const repoDir = createTempGitRepo();
      writeRepoFile(repoDir, "foo/old.txt", "tracked descendant\n");
      execFileSync("git", ["-C", repoDir, "add", "foo/old.txt"]);
      execFileSync("git", ["-C", repoDir, "commit", "-m", "track foo/old.txt"]);
      execFileSync("git", ["-C", repoDir, "update-index", indexFlag, "foo/old.txt"]);
      rmSync(join(repoDir, "foo"), { recursive: true, force: true });
      writeRepoFile(repoDir, "foo", "regular file replacing dir\n");

      const realState = inspectRealGitIndexAndStatus(repoDir);
      expect(realState.changedFiles).toEqual(["foo"]);
      expect(realState.trackedIndexPaths).toContain("foo/old.txt");

      const dfBlocked = runPreflight(
        basePreflightInput({
          inspection: baseInspection({ changedFiles: realState.changedFiles }),
          includeFiles: ["foo"],
          directoryPaths: realState.directoryPaths,
          trackedIndexPaths: realState.trackedIndexPaths,
          stagedFiles: realState.stagedFiles,
          fileFingerprints: realState.fileFingerprints,
        }),
      );
      expect(dfBlocked.ok).toBe(false);
      expect(dfBlocked.blockers.map((b) => b.code)).toContain("unselected_replaced_descendants");
      expect(
        dfBlocked.blockers.find((b) => b.code === "unselected_replaced_descendants")?.paths,
      ).toContain("foo/old.txt");
    }

    // F1 (real Git): Reverse F/D direction blocks replacing tracked .gitattributes with .gitattributes/new.txt
    for (const hideAttr of [false, true]) {
      const repoDir = createTempGitRepo();
      writeRepoFile(repoDir, ".gitattributes", "*.txt text\n");
      execFileSync("git", ["-C", repoDir, "add", ".gitattributes"]);
      execFileSync("git", ["-C", repoDir, "commit", "-m", "track .gitattributes"]);
      if (hideAttr) {
        execFileSync("git", ["-C", repoDir, "update-index", "--assume-unchanged", ".gitattributes"]);
      }
      rmSync(join(repoDir, ".gitattributes"), { force: true });
      writeRepoFile(repoDir, ".gitattributes/new.txt", "nested file\n");

      const realState = inspectRealGitIndexAndStatus(repoDir);
      expect(realState.changedFiles).toContain(".gitattributes/new.txt");
      expect(realState.trackedIndexPaths).toContain(".gitattributes");

      const fdBlocked = runPreflight(
        basePreflightInput({
          inspection: baseInspection({ changedFiles: realState.changedFiles }),
          includeFiles: [".gitattributes/new.txt"],
          directoryPaths: realState.directoryPaths,
          trackedIndexPaths: realState.trackedIndexPaths,
          stagedFiles: realState.stagedFiles,
          fileFingerprints: realState.fileFingerprints,
        }),
      );
      expect(fdBlocked.ok).toBe(false);
      expect(fdBlocked.blockers.map((b) => b.code)).toContain("unselected_replaced_ancestors");
      expect(
        fdBlocked.blockers.find((b) => b.code === "unselected_replaced_ancestors")?.paths,
      ).toContain(".gitattributes");
    }

    // F1 (real Git): Pre-staged unrelated paths outside includeFiles block commit contamination
    {
      const repoDir = createTempGitRepo();
      writeRepoFile(repoDir, "a.ts", "export const a = 1;\n");
      writeRepoFile(repoDir, "b.ts", "export const b = 2;\n");
      execFileSync("git", ["-C", repoDir, "add", "a.ts"]);

      const realState = inspectRealGitIndexAndStatus(repoDir);
      expect(realState.changedFiles).toEqual(expect.arrayContaining(["a.ts", "b.ts"]));
      expect(realState.stagedFiles).toEqual(["a.ts"]);

      const preStagedBlocked = runPreflight(
        basePreflightInput({
          inspection: baseInspection({ changedFiles: realState.changedFiles }),
          includeFiles: ["b.ts"],
          directoryPaths: realState.directoryPaths,
          trackedIndexPaths: realState.trackedIndexPaths,
          stagedFiles: realState.stagedFiles,
          fileFingerprints: realState.fileFingerprints,
        }),
      );
      expect(preStagedBlocked.ok).toBe(false);
      expect(preStagedBlocked.blockers.map((b) => b.code)).toContain("unselected_staged_files");
      expect(preStagedBlocked.blockers.find((b) => b.code === "unselected_staged_files")?.paths).toEqual([
        "a.ts",
      ]);

      const bothSelected = runPreflight(
        basePreflightInput({
          inspection: baseInspection({ changedFiles: realState.changedFiles }),
          includeFiles: ["a.ts", "b.ts"],
          directoryPaths: realState.directoryPaths,
          trackedIndexPaths: realState.trackedIndexPaths,
          stagedFiles: realState.stagedFiles,
          fileFingerprints: realState.fileFingerprints,
        }),
      );
      expect(bothSelected.ok).toBe(true);
      expect(bothSelected.plan?.expectedCommitPaths).toEqual(["a.ts", "b.ts"]);
    }

    // F1: Untracked dir foo + case-sensitive Foo vs foo/child.txt still allowed; missing index arrays fail closed
    const untrackedDirFile = runPreflight(
      basePreflightInput({
        inspection: baseInspection({ changedFiles: ["foo/child.txt"] }),
        includeFiles: ["foo/child.txt"],
        directoryPaths: ["foo"],
        trackedIndexPaths: [],
        stagedFiles: [],
      }),
    );
    expect(untrackedDirFile.ok).toBe(true);

    const caseSensitiveBothTracked = runPreflight(
      basePreflightInput({
        inspection: baseInspection({ changedFiles: ["Foo", "foo/child.txt"] }),
        includeFiles: ["Foo"],
        directoryPaths: ["foo"],
        trackedIndexPaths: ["Foo", "foo/child.txt"],
        stagedFiles: [],
      }),
    );
    expect(caseSensitiveBothTracked.ok).toBe(true);

    const missingIndexState = runPreflight(
      basePreflightInput({
        trackedIndexPaths: null as unknown as string[],
        stagedFiles: undefined as unknown as string[],
      }),
    );
    expect(missingIndexState.ok).toBe(false);
    expect(missingIndexState.blockers.map((b) => b.code)).toContain("index_state_unavailable");

    // S4: Missing, empty, or prototype-inherited fileFingerprints block preflight; only staged entries enter expectedFileFingerprints
    const missingFp = runPreflight(
      basePreflightInput({
        inspection: baseInspection({ changedFiles: ["src/index.ts", "toString"] }),
        fileFingerprints: { "src/index.ts": "" },
      }),
    );
    expect(missingFp.ok).toBe(false);
    expect(missingFp.blockers.map((b) => b.code)).toContain("missing_file_fingerprint");
    expect(missingFp.blockers.find((b) => b.code === "missing_file_fingerprint")?.paths).toEqual([
      "src/index.ts",
      "toString",
    ]);

    const selectiveClean = runPreflight(
      basePreflightInput({
        inspection: baseInspection({ changedFiles: [".env", "src/clean.ts", "src/other.ts"] }),
        includeFiles: ["src/clean.ts", "src/clean.ts"],
        fileFingerprints: fingerprintsFor([".env", "src/clean.ts", "src/other.ts"]),
      }),
    );
    expect(selectiveClean.ok).toBe(true);
    expect(selectiveClean.plan?.filesToStage).toEqual(["src/clean.ts"]);
    expect(selectiveClean.plan?.expectedFileFingerprints).toEqual({
      "src/clean.ts": "sha256:src/clean.ts",
    });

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
          "src/dir/",
          "\u200B",
          "./src/app.ts",
          "SRC//app.ts",
          "vendor/sub/nested.ts",
        ],
      }),
    );
    expect(bypass.ok).toBe(false);
    expect(bypass.blockers.map((b) => b.code)).toEqual(
      expect.arrayContaining([
        "uninspected_file_path",
        "invalid_file_path",
        "hardlink_changed_file",
        "submodule_changed",
      ]),
    );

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
      computePins: async () => ({ ok: true, pins: { "git:config": "pin-default" }, error: null }),
      verifyPins: async () => ({ ok: true, driftedKey: null, reason: null }),
      scanOutboundForLocalSecrets: async () => ({ ok: true, matchedSource: null }),
      ...overrides,
    };
    return { deps, publishCalls, requests };
  }

  it("re-inspects context when preflight resolves a different base branch and fails closed on persistent mismatch (S3)", async () => {
    const store = createTestStore();

    // Open PR targets "release", but caller requests a new branch (so preflight resolves base="main")
    const seenInputs: Array<{ baseBranch?: string; requestedBranch?: string }> = [];
    const reinspectSetup = makeDeps(store, {
      inspectPublishContext: async ({ baseBranch, requestedBranch }) => {
        seenInputs.push({ baseBranch, requestedBranch });
        if (baseBranch !== "main") {
          return baseContext({
            inspection: baseInspection({ branch: "feat/demo", changedFiles: [] }),
            existingPr: baseExistingPr({ baseRefName: "release" }),
            inspectedBaseBranch: "release",
            aheadCount: 0,
            commitSubjects: ["Old release subject"],
            fileFingerprints: {},
          });
        }
        return baseContext({
          inspection: baseInspection({ branch: "feat/demo", changedFiles: ["src/rebased.ts"] }),
          existingPr: baseExistingPr({ baseRefName: "release" }),
          inspectedBaseBranch: "main",
          aheadCount: 2,
          commitSubjects: ["Add change against main"],
          fileFingerprints: fingerprintsFor(["src/rebased.ts"]),
        });
      },
    });

    const reinspectRes = await runShipPublish(
      { hostId: "host_1", root: "/tmp/repo", requestedBranch: "feat/new", confirm: true, nowMs: () => 500 },
      reinspectSetup.deps,
    );
    expect(reinspectRes.status).toBe("published");
    expect(seenInputs).toEqual([
      { baseBranch: undefined, requestedBranch: "feat/new" },
      { baseBranch: "main", requestedBranch: "feat/new" },
    ]);
    expect(reinspectSetup.publishCalls[0]).toMatchObject({
      targetBranch: "feat/new",
      baseBranch: "main",
      createBranch: true,
      createPr: true,
      prTitle: "Add change against main",
      expectedFileFingerprints: { "src/rebased.ts": "sha256:src/rebased.ts" },
    });

    // If re-inspection still disagrees on inspectedBaseBranch, fail closed with publish.base_mismatch
    const mismatchSetup = makeDeps(store, {
      inspectPublishContext: async () =>
        baseContext({
          inspectedBaseBranch: "wrong-base",
        }),
    });
    const mismatchRes = await runShipPublish(
      { hostId: "host_1", root: "/tmp/repo", confirm: true, nowMs: () => 600 },
      mismatchSetup.deps,
    );
    expect(mismatchRes.status).toBe("rejected");
    expect(mismatchSetup.publishCalls).toHaveLength(0);
    expect(store.listAudit({ limit: 1 })[0]!.action).toBe("publish.base_mismatch");
  });

  it("handles blocked preflight, missing runtime safety deps, invalid commitMessageHint, dry-run, CLI confirmation_required, confirm=true, and publish failure (S5)", async () => {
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

    // 2) S5: Missing mandatory safety deps fails closed at runtime before requestInput or publishChanges
    for (const missingKey of ["computePins", "verifyPins", "scanOutboundForLocalSecrets"] as const) {
      const setup = makeDeps(store);
      const incompleteDeps = { ...setup.deps } as Record<string, unknown>;
      delete incompleteDeps[missingKey];
      const res = await runShipPublish(
        { hostId: "host_1", root: "/tmp/repo", threadId: "thr_1", confirm: true, nowMs: () => 1500 },
        incompleteDeps as unknown as ShipPublishDeps,
      );
      expect(res.status).toBe("rejected");
      expect(setup.requests).toHaveLength(0);
      expect(setup.publishCalls).toHaveLength(0);
      expect(store.listAudit({ limit: 1 })[0]!.action).toBe("publish.safety_deps_missing");
    }

    // 3) Invalid commitMessageHint with secret (never echoes raw secret)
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

    // 4) Dry run records zero audits and zero mutations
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

    // 5) CLI without --confirm returns confirmation_required without mutations
    const cliNeedConfirm = makeDeps(store);
    const needConfirmRes = await runShipPublish(
      { hostId: "host_1", root: "/tmp/repo" },
      cliNeedConfirm.deps,
    );
    expect(needConfirmRes.status).toBe("confirmation_required");
    expect(cliNeedConfirm.publishCalls).toHaveLength(0);

    // 6) CLI with confirm=true publishes and records audit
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

    // 7) Underlying publishChanges failure records publish.failed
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

  it("scans outbound text for local secrets BEFORE dry-run/confirmation card and AGAIN after confirmation edits (S6)", async () => {
    const store = createTestStore();

    // Pre-card scan fails -> zero requestInput calls, zero dry-run exposure
    const preLeakInteractive = makeDeps(store, {
      scanOutboundForLocalSecrets: async () => ({
        ok: false,
        matchedSource: "API_KEY in .env",
      }),
    });
    const preLeakCardRes = await runShipPublish(
      { hostId: "host_1", root: "/tmp/repo", threadId: "thr_1", nowMs: () => 1000 },
      preLeakInteractive.deps,
    );
    expect(preLeakCardRes.status).toBe("rejected");
    expect(preLeakInteractive.requests).toHaveLength(0);
    expect(preLeakInteractive.publishCalls).toHaveLength(0);
    expect(store.listAudit({ limit: 1 })[0]!.action).toBe("publish.secret_rejected");

    const preLeakDryRes = await runShipPublish(
      { hostId: "host_1", root: "/tmp/repo", dryRun: true, nowMs: () => 2000 },
      preLeakInteractive.deps,
    );
    expect(preLeakDryRes.status).toBe("rejected");

    // S6: Rejected existing PR title never leaks raw title or labels into preflight.plan.existingPr or result payload
    const leakedPrTitle = "Existing PR leaking local_secret_title_999";
    const existingTitleLeak = makeDeps(store, {
      inspectPublishContext: async () =>
        baseContext({
          existingPr: baseExistingPr({
            title: leakedPrTitle,
            labels: ["local_secret_title_999"],
          }),
        }),
      scanOutboundForLocalSecrets: async ({ text }) =>
        text.includes("local_secret_title_999")
          ? { ok: false, matchedSource: "TITLE_SECRET in .env" }
          : { ok: true, matchedSource: null },
    });
    const existingLeakRes = await runShipPublish(
      { hostId: "host_1", root: "/tmp/repo", threadId: "thr_1", nowMs: () => 2500 },
      existingTitleLeak.deps,
    );
    expect(existingLeakRes.status).toBe("rejected");
    expect(existingTitleLeak.requests).toHaveLength(0);
    expect(existingTitleLeak.publishCalls).toHaveLength(0);
    expect(existingLeakRes.preflight.plan?.existingPr).toEqual({
      number: 12,
      url: "https://github.com/acme/demo/pull/12",
      isDraft: false,
    });
    expect(JSON.stringify(existingLeakRes)).not.toContain("local_secret_title_999");

    // Pre-card scan passes, user edits a local secret into confirmation card -> post-edit scan blocks publishChanges
    let scanCalls = 0;
    let requestCalls = 0;
    let clock = 10_000;
    const postEditLeak = makeDeps(store, {
      scanOutboundForLocalSecrets: async ({ text }) => {
        scanCalls += 1;
        if (text.includes("edited-local-secret")) {
          return { ok: false, matchedSource: "LOCAL_SECRET in .env" };
        }
        return { ok: true, matchedSource: null };
      },
      requestInput: async () => {
        requestCalls += 1;
        clock += 4000;
        return {
          outcome: "submitted",
          value: {
            approved: true,
            prBody: "## Summary\n\n- Contains edited-local-secret value",
          },
        };
      },
    });
    const postEditRes = await runShipPublish(
      { hostId: "host_1", root: "/tmp/repo", threadId: "thr_1", nowMs: () => clock, monotonicMs: () => clock },
      postEditLeak.deps,
    );
    expect(postEditRes.status).toBe("rejected");
    expect(scanCalls).toBe(2);
    expect(requestCalls).toBe(1);
    expect(postEditLeak.publishCalls).toHaveLength(0);
    expect(store.listAudit({ limit: 1 })[0]!.action).toBe("publish.secret_rejected");
  });

  it("enforces interactive dwell timing (including rollback and invalid minDwellMs), strict approval, and cancellation", async () => {
    const store = createTestStore();

    let clock = 10_000;
    const earlySetup = makeDeps(store, {
      requestInput: async () => {
        clock += 1000;
        return { outcome: "submitted", value: { approved: true } };
      },
    });
    const earlyRes = await runShipPublish(
      { hostId: "host_1", root: "/tmp/repo", threadId: "thr_1", nowMs: () => clock, monotonicMs: () => clock },
      earlySetup.deps,
    );
    expect(earlyRes).toMatchObject({
      status: "rejected",
      reason: "Confirmation submitted before 3.5s dwell period elapsed.",
    });
    expect(earlySetup.publishCalls).toHaveLength(0);
    expect(store.listAudit({ limit: 1 })[0]!.action).toBe("publish.dwell_rejected");

    let rollbackClock = 20_000;
    const rollbackSetup = makeDeps(store, {
      requestInput: async () => {
        rollbackClock -= 500;
        return { outcome: "submitted", value: { approved: true } };
      },
    });
    const rollbackRes = await runShipPublish(
      {
        hostId: "host_1",
        root: "/tmp/repo",
        threadId: "thr_1",
        nowMs: () => 25_000,
        monotonicMs: () => rollbackClock,
      },
      rollbackSetup.deps,
    );
    expect(rollbackRes.status).toBe("rejected");
    expect(rollbackSetup.publishCalls).toHaveLength(0);

    for (const badMin of [Number.NaN, -100]) {
      let c = 30_000;
      const badMinSetup = makeDeps(store, {
        requestInput: async () => {
          c += 100;
          return { outcome: "submitted", value: { approved: true } };
        },
      });
      const badMinRes = await runShipPublish(
        { hostId: "host_1", root: "/tmp/repo", threadId: "thr_1", minDwellMs: badMin, nowMs: () => c, monotonicMs: () => c },
        badMinSetup.deps,
      );
      expect(badMinRes).toMatchObject({
        status: "rejected",
        reason: `Confirmation submitted before ${(CONFIRM_DWELL_MS / 1000).toFixed(1)}s dwell period elapsed.`,
      });
    }

    const cancelSetup = makeDeps(store, {
      requestInput: async () => ({ outcome: "cancelled", reason: "timeout" }),
    });
    const cancelRes = await runShipPublish(
      { hostId: "host_1", root: "/tmp/repo", threadId: "thr_1" },
      cancelSetup.deps,
    );
    expect(cancelRes).toMatchObject({ status: "cancelled", reason: "timeout" });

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

  it("blocks malformed, invisible, newline-in-title, secret-bearing, or invalid commit edits", async () => {
    const store = createTestStore();

    const submitAfterDwell = async (value: Record<string, unknown>) => {
      let c = 100_000;
      const setup = makeDeps(store, {
        requestInput: async () => {
          c += 4000;
          return { outcome: "submitted", value: value as never };
        },
      });
      const result = await runShipPublish(
        { hostId: "host_1", root: "/tmp/repo", threadId: "thr_1", nowMs: () => c, monotonicMs: () => c },
        setup.deps,
      );
      return { result, publishCalls: setup.publishCalls };
    };

    const badType = await submitAfterDwell({ approved: true, prTitle: 123 });
    expect(badType.result.status).toBe("rejected");
    expect(badType.publishCalls).toHaveLength(0);
    expect(store.listAudit({ limit: 1 })[0]!.action).toBe("publish.invalid_pr_text");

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

    const badCommitEdit = await submitAfterDwell({
      approved: true,
      commitMessage: "feat: fix bug\n\nCloses #99",
    });
    expect(badCommitEdit.result.status).toBe("rejected");
    expect(badCommitEdit.publishCalls).toHaveLength(0);
    expect(store.listAudit({ limit: 1 })[0]!.action).toBe("publish.invalid_commit_msg");
  });

  it("enforces checkout pin capture/verification across dwell and forwards bound snapshot to publishChanges (S4, S5, S6)", async () => {
    const store = createTestStore();

    // 1) computePins error fails closed before requestInput
    const failedPinCapture = makeDeps(store, {
      computePins: async () => ({ ok: false, pins: {}, error: "hook_unreadable" }),
    });
    const failedPinRes = await runShipPublish(
      { hostId: "host_1", root: "/tmp/repo", threadId: "thr_1", nowMs: () => 60_000 },
      failedPinCapture.deps,
    );
    expect(failedPinRes.status).toBe("rejected");
    expect(failedPinCapture.requests).toHaveLength(0);
    expect(failedPinCapture.publishCalls).toHaveLength(0);
    expect(store.listAudit({ limit: 1 })[0]!.action).toBe("publish.pins_failed");

    // 2) Pin drift across interactive dwell aborts before publishChanges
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
      { hostId: "host_1", root: "/tmp/repo", threadId: "thr_1", nowMs: () => clock, monotonicMs: () => clock },
      driftSetup.deps,
    );
    expect(driftRes).toMatchObject({
      status: "rejected",
      reason: "/tmp/repo/.git/hooks/pre-commit changed since watch started",
    });
    expect(driftSetup.publishCalls).toHaveLength(0);
    expect(store.listAudit({ limit: 1 })[0]!.action).toBe("publish.pin_drift");

    // 3) Happy path after >= 3.5s dwell verifies double local-secret scan, pin check, and bound publishChanges fields
    let okClock = 300_000;
    const verifiedPinsCalls: Array<Record<string, string>> = [];
    const scannedTexts: string[] = [];
    const mutableCapturedPins: Record<string, string> = { "git:config": "pin-123" };
    const happySetup = makeDeps(store, {
      computePins: async () => ({ ok: true, pins: mutableCapturedPins, error: null }),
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
        mutableCapturedPins["git:config"] = "tampered-after-capture";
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
      { hostId: "host_1", root: "/tmp/repo", threadId: "thr_1", nowMs: () => okClock, monotonicMs: () => okClock },
      happySetup.deps,
    );
    expect(happyRes).toMatchObject({
      status: "published",
      publish: { ok: true, prNumber: 99, prUrl: "https://github.com/acme/demo/pull/99" },
    });
    expect(verifiedPinsCalls).toEqual([{ "git:config": "pin-123" }]);
    expect(scannedTexts).toHaveLength(2);
    expect(scannedTexts[1]).toContain("ship: fix edge case");
    expect(scannedTexts[1]).toContain("Edited PR title");
    expect(happySetup.publishCalls[0]).toEqual({
      root: "/tmp/repo",
      remote: "origin",
      expectedRemoteUrl: "git@github.com:acme/demo.git",
      repoSlug: "acme/demo",
      expectedCurrentBranch: "feat/demo",
      targetBranch: "feat/demo",
      createBranch: false,
      baseBranch: "main",
      filesToStage: ["src/index.ts"],
      expectedCommitPaths: ["src/index.ts"],
      expectedFileFingerprints: { "src/index.ts": "sha256:src/index.ts" },
      expectedPins: { "git:config": "pin-123" },
      commitMessage: "ship: fix edge case",
      prTitle: "Edited PR title",
      prBody: "## Summary\n\n- Edited PR body",
      draft: true,
      createPr: true,
      expectedHeadSha: "a".repeat(40),
    });

    // 4) Existing PR updates: createPr=false, backfills prNumber/prUrl, preserves isDraft, sanitizes title, and rejects secret titleHint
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
      { hostId: "host_1", root: "/tmp/repo", confirm: true, nowMs: () => 400_000 },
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
      expectedPins: { "git:config": "pin-default" },
    });

    const badExistingHintRes = await runShipPublish(
      {
        hostId: "host_1",
        root: "/tmp/repo",
        dryRun: true,
        titleHint: `Bad ${["AKIA", "IOSFODNN7EXAMPLE"].join("")}`,
        nowMs: () => 500_000,
      },
      existingSetup.deps,
    );
    expect(badExistingHintRes.status).toBe("rejected");

    // 5) F2: Empty pins map fails closed with publish.pins_failed before requestInput/publishChanges
    const emptyPinsSetup = makeDeps(store, {
      computePins: async () => ({ ok: true, pins: {}, error: null }),
    });
    const emptyPinsRes = await runShipPublish(
      { hostId: "host_1", root: "/tmp/repo", threadId: "thr_1", nowMs: () => 550_000 },
      emptyPinsSetup.deps,
    );
    expect(emptyPinsRes.status).toBe("rejected");
    expect(emptyPinsSetup.requests).toHaveLength(0);
    expect(emptyPinsSetup.publishCalls).toHaveLength(0);
    expect(store.listAudit({ limit: 1 })[0]!.action).toBe("publish.pins_failed");

    // 6) F3 (orchestration): Explicit default HTTPS port :443 in raw remote passes inspection match and forwards raw URL to publishChanges
    const rawPortUrl = "https://github.com:443/acme/demo.git";
    const portForwardSetup = makeDeps(store, {
      inspectPublishContext: async () =>
        baseContext({
          inspection: baseInspection({
            remotes: [{ name: "origin", url: sanitizeUrlLikeHost(rawPortUrl), kind: "push" }],
          }),
          rawPushRemoteUrl: rawPortUrl,
        }),
    });
    const portForwardRes = await runShipPublish(
      { hostId: "host_1", root: "/tmp/repo", confirm: true, nowMs: () => 575_000 },
      portForwardSetup.deps,
    );
    expect(portForwardRes.status).toBe("published");
    expect(portForwardSetup.publishCalls[0]?.expectedRemoteUrl).toBe(rawPortUrl);
  });

  it("records publish.unknown_outcome with sanitized errors on rejected publishChanges and enforces monotonic dwell (F4, F5)", async () => {
    const store = createTestStore();

    // F4: Rejected mutation records publish.unknown_outcome instead of losing terminal audit
    const disconnectedSetup = makeDeps(store, {
      publishChanges: async () => {
        throw new Error("host RPC transport disconnected after push");
      },
    });
    const unknownRes = await runShipPublish(
      { hostId: "host_1", root: "/tmp/repo", confirm: true, nowMs: () => 10_000 },
      disconnectedSetup.deps,
    );
    expect(unknownRes).toMatchObject({
      status: "unknown",
      reason: "Publish outcome unknown after mutation interruption: host RPC transport disconnected after push",
    });
    expect(store.listAudit({ limit: 1 })[0]).toMatchObject({
      action: "publish.unknown_outcome",
      outcome: "unknown",
      ts: 10_000,
    });

    // F4: Credentialed URLs and secret tokens in thrown error are redacted from both result and audit detail
    const credErrSetup = makeDeps(store, {
      publishChanges: async () => {
        throw new Error("fatal: push to https://alice:pass_secret_99@github.com/acme/demo.git interrupted");
      },
    });
    const credErrRes = await runShipPublish(
      { hostId: "host_1", root: "/tmp/repo", confirm: true, nowMs: () => 20_000 },
      credErrSetup.deps,
    );
    expect(credErrRes.status).toBe("unknown");
    expect(JSON.stringify(credErrRes)).not.toContain("pass_secret_99");
    expect(JSON.stringify(credErrRes)).toContain("https://[redacted]@github.com/acme/demo.git");
    const credAudit = store.listAudit({ limit: 1 })[0]!;
    expect(credAudit.action).toBe("publish.unknown_outcome");
    expect(credAudit.detailJson).not.toContain("pass_secret_99");

    const awsKey = ["AKIA", "IOSFODNN7EXAMPLE"].join("");
    const secretErrSetup = makeDeps(store, {
      publishChanges: async () => {
        throw new Error(`transport failed with ${awsKey}`);
      },
    });
    const secretErrRes = await runShipPublish(
      { hostId: "host_1", root: "/tmp/repo", confirm: true, nowMs: () => 30_000 },
      secretErrSetup.deps,
    );
    expect(secretErrRes).toMatchObject({
      status: "unknown",
      reason: "Publish outcome unknown after mutation interruption: error details redacted due to potential secret content",
    });
    const secretAudit = store.listAudit({ limit: 1 })[0]!;
    expect(secretAudit.detailJson).not.toContain(awsKey);

    // F5: Forward wall-clock jump does not satisfy dwell when monotonic clock barely advances
    let wallClock = 40_000;
    let monoClock = 1_000;
    const wallJumpSetup = makeDeps(store, {
      requestInput: async () => {
        wallClock += 60_000;
        monoClock += 100;
        return { outcome: "submitted", value: { approved: true } };
      },
    });
    const wallJumpRes = await runShipPublish(
      {
        hostId: "host_1",
        root: "/tmp/repo",
        threadId: "thr_1",
        nowMs: () => wallClock,
        monotonicMs: () => monoClock,
      },
      wallJumpSetup.deps,
    );
    expect(wallJumpRes).toMatchObject({
      status: "rejected",
      reason: "Confirmation submitted before 3.5s dwell period elapsed.",
    });
    expect(wallJumpSetup.publishCalls).toHaveLength(0);
    expect(store.listAudit({ limit: 1 })[0]).toMatchObject({
      action: "publish.dwell_rejected",
      ts: 100_000,
    });

    // F5: Forward wall-clock jump using default monotonic clock (omitted monotonicMs) also fails dwell
    let wallJumpDefaultClock = 200_000;
    const defaultMonoSetup = makeDeps(store, {
      requestInput: async () => {
        wallJumpDefaultClock += 60_000;
        return { outcome: "submitted", value: { approved: true } };
      },
    });
    const defaultMonoRes = await runShipPublish(
      {
        hostId: "host_1",
        root: "/tmp/repo",
        threadId: "thr_1",
        nowMs: () => wallJumpDefaultClock,
      },
      defaultMonoSetup.deps,
    );
    expect(defaultMonoRes.status).toBe("rejected");
    expect(defaultMonoSetup.publishCalls).toHaveLength(0);
    expect(store.listAudit({ limit: 1 })[0]!.action).toBe("publish.dwell_rejected");

    // F5: Non-finite monotonic clock values reject safely without bypassing dwell
    for (const badMono of [Number.NaN, Number.POSITIVE_INFINITY]) {
      const badMonoSetup = makeDeps(store, {
        requestInput: async () => ({ outcome: "submitted", value: { approved: true } }),
      });
      const badMonoRes = await runShipPublish(
        {
          hostId: "host_1",
          root: "/tmp/repo",
          threadId: "thr_1",
          nowMs: () => 300_000,
          monotonicMs: () => badMono,
        },
        badMonoSetup.deps,
      );
      expect(badMonoRes.status).toBe("rejected");
      expect(badMonoSetup.publishCalls).toHaveLength(0);
    }
  });
});
