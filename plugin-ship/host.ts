import { lstat } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { experimental_defineHostEntry } from "@get-bb/plugin-sdk/host";
import { hostContract, type CheckoutInspection } from "./src/contract.js";
import {
  SAFE_GIT_FLAGS,
  defaultGitExec,
  isSupportedGitVersion,
  mergeEnv,
  runProcess,
  type ExecResult,
} from "./src/safety/git-exec.js";
import { collectLocalSecrets, findLocalSecretMatch } from "./src/safety/local-secrets.js";
import { checkGitDirPlain, checkMergeSafe } from "./src/safety/merge-guard.js";
import { computeCheckoutPins, diffPins } from "./src/safety/pins.js";

function buildCleanGitEnv(callerEnv?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const base: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined || k.startsWith("GIT_")) continue;
    base[k] = v;
  }
  const merged = mergeEnv(base, callerEnv);
  for (const k of Object.keys(merged)) {
    if (k.startsWith("GIT_TRACE")) delete merged[k];
  }
  merged.GIT_TERMINAL_PROMPT = "0";
  merged.GIT_TEST_COMMIT_GRAPH = "0";
  merged.GIT_NO_LAZY_FETCH = "1";
  merged.GIT_PAGER = "cat";
  merged.GIT_TRACE2 = "0";
  merged.GIT_TRACE2_EVENT = "0";
  merged.GIT_TRACE2_PERF = "0";
  return merged;
}

function cleanVersionProbeEnv(baseEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(baseEnv)) {
    if (v === undefined || k.startsWith("GIT_")) continue;
    out[k] = v;
  }
  out.GIT_CONFIG_NOSYSTEM = "1";
  out.GIT_CONFIG_GLOBAL = "/dev/null";
  out.GIT_CONFIG_SYSTEM = "/dev/null";
  out.GIT_CONFIG_COUNT = "0";
  out.GIT_ATTR_NOSYSTEM = "1";
  out.GIT_TRACE2 = "0";
  out.GIT_TRACE2_EVENT = "0";
  out.GIT_TRACE2_PERF = "0";
  out.GIT_PAGER = "cat";
  out.GIT_TERMINAL_PROMPT = "0";
  out.GIT_TEST_COMMIT_GRAPH = "0";
  out.GIT_NO_LAZY_FETCH = "1";
  return out;
}

/**
 * Run read-only `git status` or `git remote` with full callback/lock hardening
 * without widening `defaultGitExec`'s strict plumbing allowlist.
 */
async function runSafeReadOnlyGit(
  cwd: string,
  args: readonly ["status" | "remote", ...string[]],
  callerEnv?: NodeJS.ProcessEnv,
): Promise<ExecResult> {
  const env = buildCleanGitEnv(callerEnv);
  const versionRes = await runProcess("git", ["--version"], {
    cwd,
    env: cleanVersionProbeEnv(env),
    timeoutMs: 20_000,
  });
  if (versionRes.errorCode !== undefined || versionRes.code !== 0) {
    return { ...versionRes, stdout: "" };
  }
  if (!isSupportedGitVersion(versionRes.stdout)) {
    return {
      code: 1,
      stdout: "",
      stderr: `Git >= 2.45.1 is required (found: ${versionRes.stdout.trim() || "unknown"}).`,
      errorCode: "ENOTSUP",
    };
  }
  return runProcess("git", [...SAFE_GIT_FLAGS, ...args], {
    cwd,
    env,
    timeoutMs: 20_000,
  });
}

function parsePorcelainV2Z(stdout: string): { changedFiles: string[]; submodules: string[] } {
  const tokens = stdout.split("\0");
  const changed = new Set<string>();
  const submodules = new Set<string>();

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!;
    if (!tok) continue;
    if (tok.startsWith("? ")) {
      const p = tok.slice(2);
      if (p) {
        changed.add(p);
        if (p.endsWith("/")) submodules.add(p);
      }
    } else if (tok.startsWith("1 ")) {
      const parts = tok.split(" ");
      const sub = parts[2] ?? "";
      const p = parts.slice(8).join(" ");
      if (p) {
        changed.add(p);
        if (sub.startsWith("S") || p.endsWith("/")) submodules.add(p);
      }
    } else if (tok.startsWith("u ")) {
      const parts = tok.split(" ");
      const sub = parts[2] ?? "";
      const p = parts.slice(10).join(" ");
      if (p) {
        changed.add(p);
        if (sub.startsWith("S") || p.endsWith("/")) submodules.add(p);
      }
    } else if (tok.startsWith("2 ")) {
      const parts = tok.split(" ");
      const sub = parts[2] ?? "";
      const p = parts.slice(9).join(" ");
      if (p) {
        changed.add(p);
        if (sub.startsWith("S") || p.endsWith("/")) submodules.add(p);
      }
      // Rename/copy emits the source path as the next NUL token.
      i += 1;
    }
  }

  return { changedFiles: [...changed], submodules: [...submodules] };
}

function parseRemotes(stdout: string): CheckoutInspection["remotes"] {
  const out: CheckoutInspection["remotes"] = [];
  for (const line of stdout.split("\n")) {
    const m = /^(\S+)\t(.+) \((fetch|push)\)(?: \[[^\]]*\])?$/u.exec(line.trimEnd());
    if (m) {
      out.push({ name: m[1]!, url: m[2]!, kind: m[3]! as "fetch" | "push" });
    }
  }
  return out;
}

async function detectInProgressOp(gitDir: string): Promise<string | null> {
  const ops: readonly { marker: string; label: string }[] = [
    { marker: "MERGE_HEAD", label: "merge" },
    { marker: "REBASE_HEAD", label: "rebase" },
    { marker: "rebase-merge", label: "rebase" },
    { marker: "rebase-apply", label: "rebase" },
    { marker: "CHERRY_PICK_HEAD", label: "cherry-pick" },
    { marker: "REVERT_HEAD", label: "revert" },
    { marker: "sequencer", label: "sequencer" },
  ];
  for (const op of ops) {
    const exists = await lstat(join(gitDir, op.marker)).then(
      () => true,
      () => false,
    );
    if (exists) return op.label;
  }
  return null;
}

/** Inspect a local git checkout cleanly without executing repo callbacks or mutations. */
export async function inspectCheckoutAt(root: string, env?: NodeJS.ProcessEnv): Promise<CheckoutInspection> {
  if (!root || root.includes("\0") || !isAbsolute(root)) {
    throw new Error(`Invalid repository root path: ${root}`);
  }
  const gitOpts = env ? { env } : {};
  const topRes = await defaultGitExec(root, ["rev-parse", "--show-toplevel"], gitOpts);
  if (topRes.errorCode !== undefined || topRes.code !== 0 || topRes.stdout.trim() === "") {
    throw new Error(`Not a git repository: ${topRes.stderr.trim() || root}`);
  }
  const topRoot = topRes.stdout.trim();

  const [gitDirRes, commonDirRes, headRes, symRefRes, statusRes, remoteRes] = await Promise.all([
    defaultGitExec(topRoot, ["rev-parse", "--path-format=absolute", "--git-dir"], gitOpts),
    defaultGitExec(topRoot, ["rev-parse", "--path-format=absolute", "--git-common-dir"], gitOpts),
    defaultGitExec(topRoot, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], gitOpts),
    defaultGitExec(topRoot, ["rev-parse", "--symbolic-full-name", "HEAD"], gitOpts),
    runSafeReadOnlyGit(topRoot, ["status", "--porcelain=v2", "-z", "--untracked-files=all", "--no-renames"], env),
    runSafeReadOnlyGit(topRoot, ["remote", "-v"], env),
  ]);

  if (
    gitDirRes.errorCode !== undefined ||
    commonDirRes.errorCode !== undefined ||
    headRes.errorCode !== undefined ||
    symRefRes.errorCode !== undefined ||
    statusRes.errorCode !== undefined ||
    remoteRes.errorCode !== undefined ||
    gitDirRes.code !== 0 ||
    commonDirRes.code !== 0 ||
    statusRes.code !== 0 ||
    remoteRes.code !== 0
  ) {
    throw new Error("git inspection failed inside checkout");
  }

  const gitDir = gitDirRes.stdout.trim();
  const commonDir = commonDirRes.stdout.trim();
  const headSha = headRes.code === 0 && headRes.stdout.trim() !== "" ? headRes.stdout.trim() : null;
  const rawSym = symRefRes.code === 0 ? symRefRes.stdout.trim() : "";
  const branch = rawSym.startsWith("refs/heads/") ? rawSym.slice("refs/heads/".length) : null;
  const { changedFiles, submodules } = parsePorcelainV2Z(statusRes.stdout);

  const [inProgressOp, gitDirLinkIssue, hardLinkFlags] = await Promise.all([
    detectInProgressOp(gitDir),
    checkGitDirPlain(gitDir, commonDir),
    Promise.all(
      changedFiles.map((rel) =>
        lstat(join(topRoot, rel)).then(
          (st) => st.isFile() && st.nlink > 1,
          () => false,
        ),
      ),
    ),
  ]);

  const hardLinks = changedFiles.filter((_, idx) => hardLinkFlags[idx]);

  return {
    root: topRoot,
    gitDir,
    commonDir,
    headSha,
    branch,
    isDetached: branch === null,
    isClean: changedFiles.length === 0,
    inProgressOp,
    remotes: parseRemotes(remoteRes.stdout),
    changedFiles,
    hardLinks,
    submodules,
    gitDirLinkIssue,
  };
}

export default experimental_defineHostEntry({
  contract: hostContract,
  handlers: {
    inspectCheckout: async ({ root }) => inspectCheckoutAt(root),
    computePins: async ({ root }) => {
      const snap = await computeCheckoutPins(root);
      return snap.ok ? { ok: true, pins: snap.pins, error: null } : { ok: false, pins: {}, error: snap.error };
    },
    verifyPins: async ({ root, expectedPins }) => {
      const snap = await computeCheckoutPins(root);
      if (!snap.ok) {
        return { ok: false, driftedKey: "pins:unreadable", reason: snap.error };
      }
      const drift = diffPins(expectedPins, snap.pins);
      return drift
        ? { ok: false, driftedKey: drift.driftedKey, reason: drift.reason }
        : { ok: true, driftedKey: null, reason: null };
    },
    checkMergeSafe: async ({ root, targetRef, mode, expectedTipSha }) =>
      checkMergeSafe(root, targetRef, { mode, expectedTipSha }),
    scanOutboundForLocalSecrets: async ({ root, text }) => {
      const collection = await collectLocalSecrets(root);
      const matchedSource = findLocalSecretMatch(text, collection.secrets);
      if (matchedSource !== null) {
        return { ok: false, matchedSource };
      }
      if (collection.incomplete) {
        return {
          ok: false,
          matchedSource: `local_secrets_incomplete:${collection.incompleteReasons[0] ?? "unknown"}`,
        };
      }
      return { ok: true, matchedSource: null };
    },
  },
});
