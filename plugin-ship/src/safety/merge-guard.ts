import { lstat, mkdtemp, readlink, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import {
  SAFE_GIT_FLAGS,
  defaultGitExec,
  isSupportedGitVersion,
  mergeEnv,
  runProcess,
  type GitExec,
  type GitExecOptions,
} from "./git-exec.js";
import { isNeverEditPath, isProtectedMergePath, normalizePathForCheck } from "./never-edit.js";

const SHA_RE = /^[0-9a-f]{40}$/u;
const REF_UNSAFE_RE = /[\p{White_Space}\p{Cc}\0]/u;
const DANGEROUS_GIT_CONFIG_RE =
  /^(?:merge\.(?:.*\.driver|renormalize)|branch\..*\.mergeoptions|pull\.twohead|hook\..*\.command)$/u;
const DANGEROUS_LOCAL_CONFIG_RE =
  /^(?:include\.path|includeif\..*\.path|filter\..*\.(?:clean|smudge|process)|core\.fsmonitor)$/u;
const STRIP_MERGE_GIT_ENV_KEYS = new Set([
  "GIT_DIR", "GIT_WORK_TREE", "GIT_IMPLICIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_NAMESPACE", "GIT_PREFIX",
  "GIT_SUPER_PREFIX", "GIT_SHALLOW_FILE", "GIT_GRAFT_FILE", "GIT_NO_REPLACE_OBJECTS",
  "GIT_REPLACE_REF_BASE", "GIT_CONFIG", "GIT_CONFIG_PARAMETERS", "GIT_CONFIG_COUNT",
  "GIT_GLOB_PATHSPECS", "GIT_NOGLOB_PATHSPECS", "GIT_ICASE_PATHSPECS", "GIT_LITERAL_PATHSPECS",
  "GIT_EXTERNAL_DIFF", "GIT_DIFF_OPTS", "GIT_PAGER", "GIT_ATTR_NOSYSTEM", "GIT_ATTR_SOURCE",
  "GIT_EXEC_PATH", "GIT_TEMPLATE_DIR", "GIT_SSH", "GIT_SSH_COMMAND", "GIT_ASKPASS",
]);
const GIT_CONFIG_INDEXED_RE = /^GIT_CONFIG_(?:KEY|VALUE)_/u;
const MAX_SYMLINK_HOPS = 40;

const stripTrailingNewline = (s: string): string => s.replace(/\r?\n$/u, "");

function joinRaw(base: string, rel: string): string {
  if (base === "") return rel;
  return base.endsWith("/") ? `${base}${rel}` : `${base}/${rel}`;
}

export interface MergeCheckOptions {
  mode: "base" | "head";
  expectedTipSha?: string;
  gitIncludedConfigs?: readonly string[];
  execGit?: GitExec;
  env?: NodeJS.ProcessEnv;
}

export interface MergeCheckResult {
  safe: boolean;
  alreadyMerged: boolean;
  reason: string | null;
  blockedPaths: string[];
  noticePaths: string[];
  touchedPaths: string[];
}

export interface DiffTreeEntry {
  oldMode: string;
  newMode: string;
  path: string;
}

function failResult(reason: string, partial: Partial<MergeCheckResult> = {}): MergeCheckResult {
  return {
    safe: false,
    alreadyMerged: false,
    reason,
    blockedPaths: partial.blockedPaths ?? [],
    noticePaths: partial.noticePaths ?? [],
    touchedPaths: partial.touchedPaths ?? [],
  };
}

/** Parse NUL-delimited `git diff-tree -r -z --no-renames` records into mode + path entries. */
export function parseRawDiffTreeZ(stdout: string): DiffTreeEntry[] {
  const tokens = stdout.split("\0");
  const out: DiffTreeEntry[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const header = tokens[i]!;
    if (!header.startsWith(":")) continue;
    const match = /^:(\d{6}) (\d{6}) [0-9a-f]+ [0-9a-f]+ [A-Z]\d*$/u.exec(header);
    const path = tokens[i + 1];
    if (!match || path === undefined || path === "") continue;
    out.push({ oldMode: match[1]!, newMode: match[2]!, path });
    i += 1;
  }
  return out;
}

interface ScopedConfigEntry {
  scope: string;
  origin: string;
  key: string;
  value: string;
}

async function readScopedGitConfig(
  root: string,
  execGit: GitExec,
  gitOpts: GitExecOptions,
): Promise<ScopedConfigEntry[] | null> {
  const res = await execGit(root, ["config", "--show-scope", "--show-origin", "--null", "--list"], gitOpts);
  if (res.errorCode !== undefined || res.code !== 0) return null;
  const tokens = res.stdout.split("\0");
  const out: ScopedConfigEntry[] = [];
  for (let i = 0; i + 2 < tokens.length; i += 3) {
    const scope = tokens[i]!;
    const origin = tokens[i + 1]!;
    const kv = tokens[i + 2]!;
    const nl = kv.indexOf("\n");
    const key = (nl === -1 ? kv : kv.slice(0, nl)).toLowerCase();
    const value = nl === -1 ? "" : kv.slice(nl + 1);
    out.push({ scope, origin, key, value });
  }
  return out;
}

async function expandGitIncludePath(
  root: string,
  value: string,
  isConditional: boolean,
  execGit: GitExec,
  gitOpts: GitExecOptions,
): Promise<{ ok: true; path: string | null } | { ok: false }> {
  if (!value.startsWith("~") && !value.startsWith("%(prefix)/")) {
    return { ok: true, path: value };
  }
  const res = await execGit(
    root,
    ["config", "--no-includes", "--global", "--null", "--type=path", `--default=${value}`, "--get", "ship.internal-expand"],
    {
      env: {
        ...gitOpts.env,
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
      },
    },
  );
  if (res.errorCode === undefined && res.code === 0) {
    const expanded = res.stdout.endsWith("\0") ? res.stdout.slice(0, -1) : stripTrailingNewline(res.stdout);
    return { ok: true, path: expanded };
  }
  // `readScopedGitConfig` (`git config --list`) already succeeded; an unexpandable
  // `~user` on an `includeIf.*.path` key can only come from an inactive condition.
  if (isConditional && res.errorCode === undefined && res.code === 128) {
    return { ok: true, path: null };
  }
  return { ok: false };
}

async function collectRepoGitIncludedPaths(
  entries: readonly ScopedConfigEntry[],
  root: string,
  execGit: GitExec,
  gitOpts: GitExecOptions,
): Promise<string[] | null> {
  const rootAbs = resolve(root);
  const rootReal = await realpath(root).catch(() => rootAbs);
  const rootCandidates = rootReal === rootAbs ? [rootAbs] : [rootAbs, rootReal];
  const rels = new Set<string>();

  const checkCandidate = (cand: string): void => {
    for (const rc of rootCandidates) {
      const rel = relative(rc, cand).replace(/\\/gu, "/");
      if (rel !== "" && rel !== ".." && !rel.startsWith("../") && !isAbsolute(rel) && !/^\.git(?:\/|$)/iu.test(rel)) {
        rels.add(rel);
      }
    }
  };

  const maybeAddRawPath = async (rawPath: string): Promise<void> => {
    const absRaw = isAbsolute(rawPath) ? rawPath : joinRaw(rootReal, rawPath);
    const queue = absRaw.split("/").filter((s) => s !== "" && s !== ".");
    let cur = "/";
    let hops = 0;

    while (queue.length > 0) {
      const seg = queue.shift()!;
      if (seg === "..") {
        cur = dirname(cur);
        continue;
      }
      const next = cur === "/" ? `/${seg}` : `${cur}/${seg}`;
      const lst = await lstat(next).catch(() => null);
      if (lst?.isSymbolicLink()) {
        checkCandidate(next);
        if (hops >= MAX_SYMLINK_HOPS) {
          cur = next;
          break;
        }
        const linkTarget = await readlink(next).catch(() => null);
        if (!linkTarget) {
          cur = next;
          break;
        }
        hops += 1;
        if (isAbsolute(linkTarget)) {
          cur = "/";
        }
        queue.unshift(...linkTarget.split("/").filter((s) => s !== "" && s !== "."));
        continue;
      }
      if (queue.length > 0 && ((lst === null && queue.includes("..")) || (lst !== null && !lst.isDirectory()))) {
        checkCandidate(next);
      }
      cur = next;
    }

    checkCandidate(cur);
  };

  for (const { origin, key, value } of entries) {
    const originPath = origin.startsWith("file:") ? origin.slice(5) : null;
    const originRaw =
      originPath === null ? null : isAbsolute(originPath) ? originPath : joinRaw(rootReal, originPath);
    if ((key === "include.path" || /^includeif\..*\.path$/u.test(key)) && value !== "") {
      const expanded = await expandGitIncludePath(root, value, key.startsWith("includeif."), execGit, gitOpts);
      if (!expanded.ok) return null;
      if (expanded.path !== null && expanded.path !== "") {
        const baseDir = originRaw !== null ? dirname(originRaw) : rootReal;
        const targetRaw = isAbsolute(expanded.path) ? expanded.path : joinRaw(baseDir, expanded.path);
        await maybeAddRawPath(targetRaw);
      }
    }
    if (originRaw !== null) {
      await maybeAddRawPath(originRaw);
    }
  }
  return [...rels];
}

function findDangerousGitConfigReason(entries: readonly ScopedConfigEntry[]): string | null {
  for (const { scope, key } of entries) {
    // Cloudroom injects `hook.cloudroom-strip-ai-co-authors.command` at `command` scope when
    // stripAiCoAuthorsEnabled is on; allow only that known host hook while blocking all others.
    if (scope === "command" && key === "hook.cloudroom-strip-ai-co-authors.command") {
      continue;
    }
    if (DANGEROUS_GIT_CONFIG_RE.test(key)) {
      return `dangerous git config setting "${key}" is present; leaving merge to user`;
    }
    if ((scope === "local" || scope === "worktree") && (DANGEROUS_LOCAL_CONFIG_RE.test(key) || key.startsWith("includeif."))) {
      return `local/worktree git config "${key}" could alter behavior during merge`;
    }
  }
  return null;
}

async function checkGraftsClean(graftsPath: string): Promise<string | null> {
  try {
    const st = await lstat(graftsPath);
    if (st.isSymbolicLink() || !st.isFile() || st.size > 0) {
      return "repository holds .git/info/grafts (or non-regular/symlink target); leaving merge to user";
    }
    return null;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return null;
    return `could not inspect .git/info/grafts (${code ?? "ERR"}); leaving merge to user`;
  }
}

async function checkMergeHeadAbsent(mergeHeadPath: string): Promise<string | null> {
  try {
    await lstat(mergeHeadPath);
    return "a merge is already open in this checkout (MERGE_HEAD exists)";
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return null;
    return `could not verify MERGE_HEAD (${code ?? "ERR"}); leaving merge to user`;
  }
}

function shouldStripGitEnvKey(key: string): boolean {
  return STRIP_MERGE_GIT_ENV_KEYS.has(key) || GIT_CONFIG_INDEXED_RE.test(key) || key.startsWith("GIT_TRACE");
}

function buildEffectiveGitEnvs(callerEnv?: NodeJS.ProcessEnv): {
  childEnv: NodeJS.ProcessEnv;
  execGitEnv: NodeJS.ProcessEnv;
} {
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

  // Forward explicit `undefined` unsets so `execGit`'s `mergeEnv(strip(process.env), opts.env)` drops them too.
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

function formatAlternateObjectDir(realObjDir: string): string {
  if (/[:\\"]/u.test(realObjDir)) {
    return `"${realObjDir.replace(/([\\"])/gu, "\\$1")}"`;
  }
  return realObjDir;
}

async function simulateMergeTreeDiff(
  root: string,
  headSha: string,
  targetSha: string,
  execGit: GitExec,
  envs: { childEnv: NodeJS.ProcessEnv; execGitEnv: NodeJS.ProcessEnv },
): Promise<{ ok: true; diffStdout: string } | { ok: false; reason: string }> {
  const gitOpts: GitExecOptions = { env: envs.execGitEnv };
  const [objDirRes, versionRes] = await Promise.all([
    execGit(root, ["rev-parse", "--path-format=absolute", "--git-path", "objects"], gitOpts),
    execGit(root, ["--version"], gitOpts),
  ]);
  const realObjDir = stripTrailingNewline(objDirRes.stdout);
  if (objDirRes.errorCode !== undefined || objDirRes.code !== 0 || realObjDir === "") {
    return { ok: false, reason: "could not resolve repository objects directory; leaving merge to user" };
  }
  if (versionRes.errorCode !== undefined || versionRes.code !== 0 || !isSupportedGitVersion(versionRes.stdout)) {
    return {
      ok: false,
      reason: `Git >= 2.45.1 is required for isolated merge-tree verification (found: ${versionRes.stdout.trim() || "unknown"})`,
    };
  }

  const altObjDir = formatAlternateObjectDir(realObjDir);
  const tmpObjDir = await mkdtemp(join(tmpdir(), "ship-mg-obj-"));
  try {
    const mergeTreeRes = await runProcess(
      "git",
      [...SAFE_GIT_FLAGS, "-c", "merge.renormalize=false", "merge-tree", "--write-tree", "--no-messages", headSha, targetSha],
      {
        cwd: root,
        env: mergeEnv(envs.childEnv, {
          GIT_OBJECT_DIRECTORY: tmpObjDir,
          GIT_ALTERNATE_OBJECT_DIRECTORIES: altObjDir,
        }),
        timeoutMs: 20_000,
      },
    );
    const treeSha = mergeTreeRes.stdout.split("\n")[0]?.trim() ?? "";
    if (mergeTreeRes.errorCode !== undefined || mergeTreeRes.code !== 0 || !SHA_RE.test(treeSha)) {
      if (mergeTreeRes.errorCode === undefined && mergeTreeRes.code === 1) {
        return { ok: false, reason: "merge has conflicts; leaving merge to user" };
      }
      return {
        ok: false,
        reason: `git merge-tree could not simulate merge (${mergeTreeRes.stderr.trim() || `exit ${mergeTreeRes.code}`})`,
      };
    }

    const diffRes = await execGit(
      root,
      ["diff-tree", "-r", "-z", "--no-renames", "--ignore-submodules=none", headSha, treeSha],
      {
        env: {
          ...envs.execGitEnv,
          GIT_OBJECT_DIRECTORY: tmpObjDir,
          GIT_ALTERNATE_OBJECT_DIRECTORIES: altObjDir,
        },
      },
    );
    if (diffRes.errorCode !== undefined || diffRes.code !== 0) {
      return {
        ok: false,
        reason: `git diff-tree failed after merge-tree (${diffRes.stderr.trim() || `exit ${diffRes.code}`})`,
      };
    }
    return { ok: true, diffStdout: diffRes.stdout };
  } finally {
    await rm(tmpObjDir, { recursive: true, force: true });
  }
}

/**
 * Simulate a git merge inside an isolated scratch `GIT_OBJECT_DIRECTORY` using
 * `git merge-tree --write-tree --no-messages` so `.git/objects` is never mutated, and
 * enforce conflict-free / `never-edit` / protected-config / symlink / submodule / base-tip safety checks.
 */
export async function checkMergeSafe(root: string, targetRef: string, opts: MergeCheckOptions): Promise<MergeCheckResult> {
  if (targetRef === "" || REF_UNSAFE_RE.test(targetRef)) {
    return failResult("invalid targetRef");
  }
  if (opts.expectedTipSha !== undefined && !SHA_RE.test(opts.expectedTipSha)) {
    return failResult(`expectedTipSha "${opts.expectedTipSha}" is not a valid 40-char commit SHA`);
  }

  const execGit = opts.execGit ?? defaultGitExec;
  const envs = buildEffectiveGitEnvs(opts.env);
  const gitOpts: GitExecOptions = { env: envs.execGitEnv };

  const [replaceRes, gitPathRes, mergeHeadPathRes, configEntries] = await Promise.all([
    execGit(root, ["for-each-ref", "--count=1", "refs/replace"], gitOpts),
    execGit(root, ["rev-parse", "--path-format=absolute", "--git-path", "info/grafts"], gitOpts),
    execGit(root, ["rev-parse", "--path-format=absolute", "--git-path", "MERGE_HEAD"], gitOpts),
    readScopedGitConfig(root, execGit, gitOpts),
  ]);

  if (replaceRes.errorCode !== undefined || replaceRes.code !== 0 || replaceRes.stdout.trim() !== "") {
    return failResult("repository holds git replace refs or replace check failed; leaving merge to user");
  }
  const graftsPath = stripTrailingNewline(gitPathRes.stdout);
  if (gitPathRes.errorCode !== undefined || gitPathRes.code !== 0 || graftsPath === "") {
    return failResult("could not resolve .git/info/grafts path; leaving merge to user");
  }
  const graftsErr = await checkGraftsClean(graftsPath);
  if (graftsErr) {
    return failResult(graftsErr);
  }
  const mergeHeadPath = stripTrailingNewline(mergeHeadPathRes.stdout);
  if (mergeHeadPathRes.errorCode !== undefined || mergeHeadPathRes.code !== 0 || mergeHeadPath === "") {
    return failResult("could not resolve MERGE_HEAD path; leaving merge to user");
  }
  const mergeHeadErr = await checkMergeHeadAbsent(mergeHeadPath);
  if (mergeHeadErr) {
    return failResult(mergeHeadErr);
  }
  if (configEntries === null) {
    return failResult("git config --show-origin could not be read");
  }
  const configErr = findDangerousGitConfigReason(configEntries);
  if (configErr) return failResult(configErr);

  const collectedIncludes = await collectRepoGitIncludedPaths(configEntries, root, execGit, gitOpts);
  if (collectedIncludes === null) {
    return failResult("git config include paths could not be expanded");
  }
  const repoIncludes = [
    ...new Set([
      ...collectedIncludes,
      ...(opts.gitIncludedConfigs ?? []),
    ]),
  ];

  const [headRes, targetRes] = await Promise.all([
    execGit(root, ["rev-parse", "--verify", "--quiet", "--end-of-options", "HEAD^{commit}"], gitOpts),
    execGit(root, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${targetRef}^{commit}`], gitOpts),
  ]);
  const headSha = headRes.stdout.trim();
  const targetSha = targetRes.stdout.trim();

  if (headRes.errorCode !== undefined || headRes.code !== 0 || !SHA_RE.test(headSha)) {
    return failResult("HEAD does not resolve to a commit");
  }
  if (targetRes.errorCode !== undefined || targetRes.code !== 0 || !SHA_RE.test(targetSha)) {
    return failResult(`target ref "${targetRef}" does not resolve to a fetched commit`);
  }
  if (opts.expectedTipSha !== undefined && targetSha !== opts.expectedTipSha) {
    return failResult(`fetched tip ${targetSha} does not match expected GitHub tip ${opts.expectedTipSha}`);
  }

  const ancRes = await execGit(root, ["merge-base", "--is-ancestor", "--end-of-options", targetSha, headSha], gitOpts);
  if (ancRes.errorCode !== undefined || (ancRes.code !== 0 && ancRes.code !== 1)) {
    return failResult(`git merge-base --is-ancestor failed (${ancRes.stderr.trim() || `exit ${ancRes.code}`})`);
  }
  if (ancRes.code === 0) {
    return {
      safe: true,
      alreadyMerged: true,
      reason: null,
      blockedPaths: [],
      noticePaths: [],
      touchedPaths: [],
    };
  }

  const sim = await simulateMergeTreeDiff(root, headSha, targetSha, execGit, envs);
  if (!sim.ok) {
    return failResult(sim.reason);
  }

  const entries = parseRawDiffTreeZ(sim.diffStdout);
  const touchedPaths = entries.map((e) => e.path);
  const includedNorms = new Set(repoIncludes.map((p) => normalizePathForCheck(p)));
  const blockedPaths: string[] = [];
  const noticePaths: string[] = [];

  for (const entry of entries) {
    const norm = normalizePathForCheck(entry.path);
    const isSymlink = entry.oldMode === "120000" || entry.newMode === "120000";
    const isSubmodule = entry.oldMode === "160000" || entry.newMode === "160000";
    const isIncludedConfig = [...includedNorms].some(
      (inc) => norm === inc || inc.startsWith(`${norm}/`) || norm.startsWith(`${inc}/`),
    );
    if (isProtectedMergePath(entry.path) || isIncludedConfig) {
      blockedPaths.push(entry.path);
      continue;
    }
    if (opts.mode === "head") {
      if (isNeverEditPath(entry.path) || isSymlink || isSubmodule) {
        blockedPaths.push(entry.path);
      }
      continue;
    }
    // Base merge: non-protected never-edit paths trigger an audit notice,
    // while symlinks colliding with never-edit paths are blocked.
    if (isSymlink && isNeverEditPath(entry.path)) {
      blockedPaths.push(entry.path);
    } else if (isNeverEditPath(entry.path)) {
      noticePaths.push(entry.path);
    }
  }

  if (blockedPaths.length > 0) {
    return failResult(
      `merge of ${targetRef} would modify protected path(s): ${blockedPaths.join(", ")}`,
      { blockedPaths, noticePaths, touchedPaths },
    );
  }

  return {
    safe: true,
    alreadyMerged: false,
    reason: null,
    blockedPaths: [],
    noticePaths,
    touchedPaths,
  };
}

async function statOrMissingPlain(filePath: string, expectDir = false): Promise<boolean> {
  try {
    const st = await lstat(filePath);
    if (st.isSymbolicLink()) return false;
    return expectDir ? st.isDirectory() : st.isFile();
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT";
  }
}

/** Check whether `.git/` contains symlinks or wrong file types on critical paths. */
export async function checkGitDirPlain(gitDir: string, commonDir: string): Promise<string | null> {
  const checks: Array<[string, boolean]> = [
    [join(gitDir, "index"), false],
    [join(gitDir, "HEAD"), false],
    [join(gitDir, "COMMIT_EDITMSG"), false],
    [join(gitDir, "logs"), true],
    [join(gitDir, "logs", "HEAD"), false],
    [join(commonDir, "packed-refs"), false],
    [join(commonDir, "config"), false],
  ];
  for (const [targetPath, expectDir] of checks) {
    const ok = await statOrMissingPlain(targetPath, expectDir);
    if (!ok) return targetPath;
  }
  return null;
}
