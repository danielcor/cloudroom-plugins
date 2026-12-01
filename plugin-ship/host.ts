import { lstat, readdir } from "node:fs/promises";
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

const MAX_SUBMODULE_DEPTH = 8;
const SHA_RE = /^[0-9a-f]{40}$/u;
const STRIP_HOST_GIT_ENV_KEYS = new Set([
  "GIT_DIR", "GIT_WORK_TREE", "GIT_IMPLICIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_NAMESPACE", "GIT_PREFIX",
  "GIT_SUPER_PREFIX", "GIT_SHALLOW_FILE", "GIT_GRAFT_FILE", "GIT_NO_REPLACE_OBJECTS",
  "GIT_REPLACE_REF_BASE", "GIT_CONFIG", "GIT_CONFIG_PARAMETERS", "GIT_CONFIG_COUNT",
  "GIT_GLOB_PATHSPECS", "GIT_NOGLOB_PATHSPECS", "GIT_ICASE_PATHSPECS", "GIT_LITERAL_PATHSPECS",
  "GIT_EXTERNAL_DIFF", "GIT_DIFF_OPTS", "GIT_PAGER", "GIT_ATTR_NOSYSTEM", "GIT_ATTR_SOURCE",
  "GIT_EXEC_PATH", "GIT_TEMPLATE_DIR", "GIT_SSH", "GIT_SSH_COMMAND", "GIT_ASKPASS",
]);
const GIT_CONFIG_INDEXED_RE = /^GIT_CONFIG_(?:KEY|VALUE)_/u;

const stripTrailingNewline = (s: string): string => s.replace(/\r?\n$/u, "");

interface EffectiveGitEnvs {
  childEnv: NodeJS.ProcessEnv;
  execGitEnv: NodeJS.ProcessEnv;
}

function shouldStripGitEnvKey(key: string): boolean {
  return STRIP_HOST_GIT_ENV_KEYS.has(key) || GIT_CONFIG_INDEXED_RE.test(key) || key.startsWith("GIT_TRACE");
}

function buildEffectiveGitEnvs(callerEnv?: NodeJS.ProcessEnv): EffectiveGitEnvs {
  const base: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined || shouldStripGitEnvKey(k)) continue;
    base[k] = v;
  }
  const childEnv = mergeEnv(base, callerEnv);
  for (const k of Object.keys(childEnv)) {
    if (shouldStripGitEnvKey(k)) delete childEnv[k];
  }
  childEnv.GIT_TERMINAL_PROMPT = "0";
  childEnv.GIT_TEST_COMMIT_GRAPH = "0";
  childEnv.GIT_NO_LAZY_FETCH = "1";
  childEnv.GIT_PAGER = "cat";
  childEnv.GIT_TRACE2 = "0";
  childEnv.GIT_TRACE2_EVENT = "0";
  childEnv.GIT_TRACE2_PERF = "0";

  const execGitEnv: NodeJS.ProcessEnv = { ...childEnv };
  for (const k of Object.keys(process.env)) {
    if (!(k in childEnv)) execGitEnv[k] = undefined;
  }
  if (callerEnv) {
    for (const k of Object.keys(callerEnv)) {
      if (!(k in childEnv)) execGitEnv[k] = undefined;
    }
  }
  return { childEnv, execGitEnv };
}

/**
 * Run read-only `git status`, `git remote`, or `git ls-files` with full callback/lock
 * hardening without widening `defaultGitExec`'s strict plumbing allowlist.
 */
async function runSafeReadOnlyGit(
  cwd: string,
  args: readonly ["status" | "remote" | "ls-files", ...string[]],
  envs: EffectiveGitEnvs,
  extraEnv?: NodeJS.ProcessEnv,
): Promise<ExecResult> {
  const versionRes = await defaultGitExec(cwd, ["--version"], { env: envs.execGitEnv });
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
    env: extraEnv ? mergeEnv(envs.childEnv, extraEnv) : envs.childEnv,
    timeoutMs: 20_000,
  });
}

/**
 * Neutralize all configured `filter.*` clean/smudge/process callbacks (plus `filter.*.required`)
 * and `diff.*` drivers via `GIT_CONFIG_COUNT` so `git status` never executes repo filters.
 */
async function buildNeutralizedFilterEnv(
  repoRoot: string,
  execGitEnv: NodeJS.ProcessEnv,
): Promise<NodeJS.ProcessEnv> {
  const res = await defaultGitExec(repoRoot, ["config", "--show-scope", "--null", "--list"], { env: execGitEnv });
  if (res.errorCode !== undefined || res.code !== 0) {
    throw new Error("git config audit failed inside checkout");
  }
  const filterNames = new Set<string>();
  const diffNames = new Set<string>();
  const tokens = res.stdout.split("\0");
  for (let i = 0; i + 1 < tokens.length; i += 2) {
    const kv = tokens[i + 1]!;
    const nl = kv.indexOf("\n");
    const key = nl === -1 ? kv : kv.slice(0, nl);
    const filterMatch = /^filter\.(.+)\.(?:clean|smudge|process|required)$/u.exec(key);
    if (filterMatch) {
      filterNames.add(filterMatch[1]!);
      continue;
    }
    const diffMatch = /^diff\.(.+)\.(?:textconv|command)$/u.exec(key);
    if (diffMatch) {
      diffNames.add(diffMatch[1]!);
    }
  }
  const pairs: Array<[string, string]> = [];
  for (const sub of filterNames) {
    if (/[\n\0]/u.test(sub)) throw new Error("invalid git filter subsection name");
    pairs.push(
      [`filter.${sub}.clean`, ""],
      [`filter.${sub}.smudge`, ""],
      [`filter.${sub}.process`, ""],
      [`filter.${sub}.required`, "false"],
    );
  }
  for (const sub of diffNames) {
    if (/[\n\0]/u.test(sub)) throw new Error("invalid git diff subsection name");
    pairs.push([`diff.${sub}.textconv`, ""], [`diff.${sub}.command`, ""]);
  }
  if (pairs.length === 0) return {};
  const out: NodeJS.ProcessEnv = { GIT_CONFIG_COUNT: String(pairs.length) };
  for (let i = 0; i < pairs.length; i++) {
    out[`GIT_CONFIG_KEY_${i}`] = pairs[i]![0];
    out[`GIT_CONFIG_VALUE_${i}`] = pairs[i]![1];
  }
  return out;
}

function sanitizeRemoteUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.username !== "" || parsed.password !== "") {
      if (parsed.protocol === "ssh:" || parsed.protocol === "git+ssh:") {
        parsed.password = "";
      } else {
        parsed.username = "";
        parsed.password = "";
      }
      return parsed.toString();
    }
    return rawUrl;
  } catch {
    const protoMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^/@\s]+)@(.+)$/u.exec(rawUrl);
    if (protoMatch) {
      const scheme = protoMatch[1]!;
      const userInfo = protoMatch[2]!;
      const rest = protoMatch[3]!;
      if (/^(?:git\+)?ssh:\/\/$/iu.test(scheme)) {
        const colon = userInfo.indexOf(":");
        const safeUser = colon === -1 ? userInfo : userInfo.slice(0, colon);
        return safeUser ? `${scheme}${safeUser}@${rest}` : `${scheme}${rest}`;
      }
      return `${scheme}${rest}`;
    }
    const scpMatch = /^([^/:@\s]+):([^/@\s]+)@([^/\s]+:.+)$/u.exec(rawUrl);
    if (scpMatch) {
      return `${scpMatch[1]}@${scpMatch[3]}`;
    }
    return rawUrl;
  }
}

function parsePorcelainV2Z(stdout: string): {
  changedFiles: string[];
  submodules: string[];
  branchHead: string | null;
} {
  const tokens = stdout.split("\0");
  const changed = new Set<string>();
  const submodules = new Set<string>();
  let branchHead: string | null = null;

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!;
    if (!tok) continue;
    if (tok.startsWith("# ")) {
      if (tok.startsWith("# branch.head ")) {
        branchHead = tok.slice("# branch.head ".length);
      }
      continue;
    }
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
    }
  }

  return { changedFiles: [...changed], submodules: [...submodules], branchHead };
}

function parseLsFilesStageZ(stdout: string): Map<string, { sha: string; unmerged: boolean }> {
  const out = new Map<string, { sha: string; unmerged: boolean }>();
  for (const tok of stdout.split("\0")) {
    if (!tok) continue;
    const match = /^(160000) ([0-9a-f]{40}) (\d)\t(.+)$/su.exec(tok);
    if (!match) continue;
    const path = match[4]!;
    const stage = match[3]!;
    const existing = out.get(path);
    out.set(path, {
      sha: match[2]!,
      unmerged: stage !== "0" || (existing?.unmerged ?? false),
    });
  }
  return out;
}

function parseLsTreeGitlinksZ(stdout: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const tok of stdout.split("\0")) {
    if (!tok) continue;
    const match = /^160000 commit ([0-9a-f]{40})\t(.+)$/su.exec(tok);
    if (match) {
      out.set(match[2]!, match[1]!);
    }
  }
  return out;
}

function parseRemotes(stdout: string): CheckoutInspection["remotes"] {
  const out: CheckoutInspection["remotes"] = [];
  for (const rawLine of stdout.split("\n")) {
    const line = rawLine.replace(/\r$/u, "");
    const m = /^(\S+)\t(.+) \((fetch|push)\)(?: \[[^\]]*\])?$/u.exec(line);
    if (m) {
      out.push({ name: m[1]!, url: sanitizeRemoteUrl(m[2]!), kind: m[3]! as "fetch" | "push" });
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

async function checkWorktreeDotGit(worktreeRoot: string): Promise<string | null> {
  const dotGitPath = join(worktreeRoot, ".git");
  try {
    const st = await lstat(dotGitPath);
    if (!st.isSymbolicLink() && (st.isDirectory() || st.isFile())) {
      return null;
    }
    return dotGitPath;
  } catch {
    return dotGitPath;
  }
}

/** Resolve any path inside a checkout to its canonical repository worktree root. */
export async function resolveWorktreeRoot(root: string, env?: NodeJS.ProcessEnv): Promise<string> {
  if (!root || root.includes("\0") || !isAbsolute(root)) {
    throw new Error(`Invalid repository root path: ${root}`);
  }
  const envs = buildEffectiveGitEnvs(env);
  const topRes = await defaultGitExec(root, ["rev-parse", "--show-toplevel"], { env: envs.execGitEnv });
  const topRoot = stripTrailingNewline(topRes.stdout);
  if (topRes.errorCode !== undefined || topRes.code !== 0 || topRoot === "") {
    throw new Error(`Not a git repository: ${topRes.stderr.trim() || root}`);
  }
  return topRoot;
}

async function inspectSubmoduleDirty(
  subAbs: string,
  expectedSha: string,
  envs: EffectiveGitEnvs,
  depth: number,
): Promise<{ dirty: boolean; gitDirLinkIssue: string | null }> {
  if (depth > MAX_SUBMODULE_DEPTH) {
    throw new Error("submodule nesting exceeds supported depth");
  }
  const subDirStat = await lstat(subAbs).catch(() => null);
  if (!subDirStat || subDirStat.isSymbolicLink() || !subDirStat.isDirectory()) {
    return { dirty: true, gitDirLinkIssue: null };
  }

  const subDotGitPath = join(subAbs, ".git");
  let dotGitStat: Awaited<ReturnType<typeof lstat>> | null = null;
  try {
    dotGitStat = await lstat(subDotGitPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      const entries = await readdir(subAbs).catch(() => null);
      if (entries !== null && entries.length === 0) {
        return { dirty: false, gitDirLinkIssue: null };
      }
      return { dirty: true, gitDirLinkIssue: null };
    }
    return { dirty: true, gitDirLinkIssue: subDotGitPath };
  }
  if (dotGitStat.isSymbolicLink() || (!dotGitStat.isDirectory() && !dotGitStat.isFile())) {
    return { dirty: true, gitDirLinkIssue: subDotGitPath };
  }

  const gitOpts = { env: envs.execGitEnv };
  const [gitDirRes, commonDirRes, headRes] = await Promise.all([
    defaultGitExec(subAbs, ["rev-parse", "--path-format=absolute", "--git-dir"], gitOpts),
    defaultGitExec(subAbs, ["rev-parse", "--path-format=absolute", "--git-common-dir"], gitOpts),
    defaultGitExec(subAbs, ["rev-parse", "--verify", "--quiet", "--end-of-options", "HEAD^{commit}"], gitOpts),
  ]);
  const subGitDir = stripTrailingNewline(gitDirRes.stdout);
  const subCommonDir = stripTrailingNewline(commonDirRes.stdout);
  if (
    gitDirRes.errorCode !== undefined ||
    commonDirRes.errorCode !== undefined ||
    headRes.errorCode !== undefined ||
    gitDirRes.code !== 0 ||
    commonDirRes.code !== 0 ||
    subGitDir === "" ||
    subCommonDir === ""
  ) {
    throw new Error(`git inspection failed inside submodule: ${subAbs}`);
  }

  const subLinkIssue = await checkGitDirPlain(subGitDir, subCommonDir);
  if (subLinkIssue !== null) {
    return { dirty: true, gitDirLinkIssue: subLinkIssue };
  }

  const rawHeadSha = stripTrailingNewline(headRes.stdout);
  const subHeadSha = headRes.code === 0 && SHA_RE.test(rawHeadSha) ? rawHeadSha : null;
  const filterEnv = await buildNeutralizedFilterEnv(subAbs, envs.execGitEnv);
  const [statusRes, lsFilesRes, lsTreeRes] = await Promise.all([
    runSafeReadOnlyGit(
      subAbs,
      ["status", "--porcelain=v2", "-z", "--untracked-files=all", "--no-renames", "--ignore-submodules=all"],
      envs,
      filterEnv,
    ),
    runSafeReadOnlyGit(subAbs, ["ls-files", "--stage", "-z"], envs),
    subHeadSha !== null
      ? defaultGitExec(subAbs, ["ls-tree", "-r", "-z", "--end-of-options", subHeadSha], gitOpts)
      : Promise.resolve<ExecResult>({ code: 0, stdout: "", stderr: "" }),
  ]);

  if (
    statusRes.errorCode !== undefined ||
    lsFilesRes.errorCode !== undefined ||
    lsTreeRes.errorCode !== undefined ||
    statusRes.code !== 0 ||
    lsFilesRes.code !== 0 ||
    lsTreeRes.code !== 0
  ) {
    throw new Error(`git status inspection failed inside submodule: ${subAbs}`);
  }

  const parsed = parsePorcelainV2Z(statusRes.stdout);
  let dirty = subHeadSha !== expectedSha || parsed.changedFiles.length > 0;
  let gitDirLinkIssue: string | null = null;

  const headGitlinks = parseLsTreeGitlinksZ(lsTreeRes.stdout);
  const indexGitlinks = parseLsFilesStageZ(lsFilesRes.stdout);
  for (const subRel of new Set([...headGitlinks.keys(), ...indexGitlinks.keys()])) {
    const headChildSha = headGitlinks.get(subRel);
    const idxEntry = indexGitlinks.get(subRel);
    if (idxEntry === undefined || idxEntry.unmerged || headChildSha !== idxEntry.sha) {
      dirty = true;
      continue;
    }
    const nested = await inspectSubmoduleDirty(join(subAbs, subRel), idxEntry.sha, envs, depth + 1);
    if (nested.dirty) dirty = true;
    if (nested.gitDirLinkIssue !== null && gitDirLinkIssue === null) {
      gitDirLinkIssue = nested.gitDirLinkIssue;
    }
  }

  return { dirty, gitDirLinkIssue };
}

/** Inspect a local git checkout cleanly without executing repo callbacks or mutations. */
export async function inspectCheckoutAt(root: string, env?: NodeJS.ProcessEnv): Promise<CheckoutInspection> {
  const envs = buildEffectiveGitEnvs(env);
  const topRoot = await resolveWorktreeRoot(root, env);
  const worktreeDotGitIssue = await checkWorktreeDotGit(topRoot);

  const gitOpts = { env: envs.execGitEnv };
  const [gitDirRes, commonDirRes, headRes, symRefRes, remoteRes] = await Promise.all([
    defaultGitExec(topRoot, ["rev-parse", "--path-format=absolute", "--git-dir"], gitOpts),
    defaultGitExec(topRoot, ["rev-parse", "--path-format=absolute", "--git-common-dir"], gitOpts),
    defaultGitExec(topRoot, ["rev-parse", "--verify", "--quiet", "--end-of-options", "HEAD^{commit}"], gitOpts),
    defaultGitExec(topRoot, ["rev-parse", "--symbolic-full-name", "--end-of-options", "HEAD"], gitOpts),
    runSafeReadOnlyGit(topRoot, ["remote", "-v"], envs),
  ]);

  const gitDir = stripTrailingNewline(gitDirRes.stdout);
  const commonDir = stripTrailingNewline(commonDirRes.stdout);
  if (
    gitDirRes.errorCode !== undefined ||
    commonDirRes.errorCode !== undefined ||
    headRes.errorCode !== undefined ||
    symRefRes.errorCode !== undefined ||
    remoteRes.errorCode !== undefined ||
    gitDirRes.code !== 0 ||
    commonDirRes.code !== 0 ||
    remoteRes.code !== 0 ||
    gitDir === "" ||
    commonDir === ""
  ) {
    throw new Error("git inspection failed inside checkout");
  }

  const rawHead = stripTrailingNewline(headRes.stdout);
  const headSha = headRes.code === 0 && SHA_RE.test(rawHead) ? rawHead : null;
  const rawSym = symRefRes.code === 0 ? stripTrailingNewline(symRefRes.stdout) : "";
  const fallbackBranch = rawSym.startsWith("refs/heads/") ? rawSym.slice("refs/heads/".length) : null;
  const remotes = parseRemotes(remoteRes.stdout);

  let gitDirLinkIssue = worktreeDotGitIssue ?? (await checkGitDirPlain(gitDir, commonDir));
  const inProgressOp = await detectInProgressOp(gitDir);

  if (gitDirLinkIssue !== null) {
    return {
      root: topRoot,
      gitDir,
      commonDir,
      headSha,
      branch: fallbackBranch,
      isDetached: fallbackBranch === null,
      isClean: false,
      inProgressOp,
      remotes,
      changedFiles: [],
      hardLinks: [],
      submodules: [],
      gitDirLinkIssue,
    };
  }

  const filterEnv = await buildNeutralizedFilterEnv(topRoot, envs.execGitEnv);
  const [statusRes, lsFilesRes, lsTreeRes] = await Promise.all([
    runSafeReadOnlyGit(
      topRoot,
      ["status", "--porcelain=v2", "-z", "--branch", "--untracked-files=all", "--no-renames", "--ignore-submodules=all"],
      envs,
      filterEnv,
    ),
    runSafeReadOnlyGit(topRoot, ["ls-files", "--stage", "-z"], envs),
    headSha !== null
      ? defaultGitExec(topRoot, ["ls-tree", "-r", "-z", "--end-of-options", headSha], gitOpts)
      : Promise.resolve<ExecResult>({ code: 0, stdout: "", stderr: "" }),
  ]);

  if (
    statusRes.errorCode !== undefined ||
    lsFilesRes.errorCode !== undefined ||
    lsTreeRes.errorCode !== undefined ||
    statusRes.code !== 0 ||
    lsFilesRes.code !== 0 ||
    lsTreeRes.code !== 0
  ) {
    throw new Error("git inspection failed inside checkout");
  }

  const parsed = parsePorcelainV2Z(statusRes.stdout);
  const branch =
    parsed.branchHead !== null ? (parsed.branchHead === "(detached)" ? null : parsed.branchHead) : fallbackBranch;
  const changedSet = new Set<string>(parsed.changedFiles);
  const submoduleSet = new Set<string>(parsed.submodules);

  const headGitlinks = parseLsTreeGitlinksZ(lsTreeRes.stdout);
  const indexGitlinks = parseLsFilesStageZ(lsFilesRes.stdout);
  for (const subRel of new Set([...headGitlinks.keys(), ...indexGitlinks.keys()])) {
    const headSubSha = headGitlinks.get(subRel);
    const idxEntry = indexGitlinks.get(subRel);
    if (idxEntry === undefined || idxEntry.unmerged || headSubSha !== idxEntry.sha) {
      changedSet.add(subRel);
      submoduleSet.add(subRel);
    }
    if (idxEntry !== undefined) {
      const subRes = await inspectSubmoduleDirty(join(topRoot, subRel), idxEntry.sha, envs, 1);
      if (subRes.dirty) {
        changedSet.add(subRel);
        submoduleSet.add(subRel);
      }
      if (subRes.gitDirLinkIssue !== null && gitDirLinkIssue === null) {
        gitDirLinkIssue = subRes.gitDirLinkIssue;
      }
    }
  }

  const changedFiles = [...changedSet];
  const hardLinkFlags = await Promise.all(
    changedFiles.map((rel) =>
      lstat(join(topRoot, rel)).then(
        (st) => st.isFile() && st.nlink > 1,
        () => false,
      ),
    ),
  );
  const hardLinks = changedFiles.filter((_, idx) => hardLinkFlags[idx]);

  return {
    root: topRoot,
    gitDir,
    commonDir,
    headSha,
    branch,
    isDetached: branch === null,
    isClean: changedFiles.length === 0 && gitDirLinkIssue === null,
    inProgressOp,
    remotes,
    changedFiles,
    hardLinks,
    submodules: [...submoduleSet],
    gitDirLinkIssue,
  };
}

export default experimental_defineHostEntry({
  contract: hostContract,
  handlers: {
    inspectCheckout: async ({ root }) => inspectCheckoutAt(root),
    computePins: async ({ root }) => {
      const topRoot = await resolveWorktreeRoot(root);
      const snap = await computeCheckoutPins(topRoot);
      return snap.ok ? { ok: true, pins: snap.pins, error: null } : { ok: false, pins: {}, error: snap.error };
    },
    verifyPins: async ({ root, expectedPins }) => {
      const topRoot = await resolveWorktreeRoot(root);
      const snap = await computeCheckoutPins(topRoot);
      if (!snap.ok) {
        return { ok: false, driftedKey: "pins:unreadable", reason: snap.error };
      }
      const drift = diffPins(expectedPins, snap.pins);
      return drift
        ? { ok: false, driftedKey: drift.driftedKey, reason: drift.reason }
        : { ok: true, driftedKey: null, reason: null };
    },
    checkMergeSafe: async ({ root, targetRef, mode, expectedTipSha }) => {
      const topRoot = await resolveWorktreeRoot(root);
      return checkMergeSafe(topRoot, targetRef, { mode, expectedTipSha });
    },
    scanOutboundForLocalSecrets: async ({ root, text }) => {
      const topRoot = await resolveWorktreeRoot(root);
      const collection = await collectLocalSecrets(topRoot);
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
