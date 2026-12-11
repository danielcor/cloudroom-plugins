import { spawn } from "node:child_process";
import {
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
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
import { inspectPublishContextAt } from "./src/publish/host-inspect.js";
import { publishChangesAt, recoverPendingPublishAt } from "./src/publish/host-publish.js";
import {
  fetchPrCheckRunsAt,
  inspectApprovalsContextAt,
} from "./src/approvals/host-inspect.js";
import { inspectReviewContextAt } from "./src/review/host-inspect.js";

export {
  fetchPrCheckRunsAt,
  inspectApprovalsContextAt,
  inspectPublishContextAt,
  inspectReviewContextAt,
  publishChangesAt,
  recoverPendingPublishAt,
};

const MAX_SUBMODULE_DEPTH = 8;
const MAX_GITFILE_BYTES = 8192;
const MAX_GITLINK_RECORD_BYTES = 65_536;
const MAX_GITLINK_RECORDS = 50_000;
export const GIT_TIMEOUT_MS = 20_000;
const GITLINK_PREFIX = Buffer.from("160000 ");
export const OID_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;
const SUPPORTED_REMOTE_HELPERS = new Set(["http", "https", "ftp", "ftps", "ssh", "git", "file"]);
const ALLOWED_URL_PROTOCOLS = new Set([
  "http:",
  "https:",
  "git+http:",
  "git+https:",
  "ftp:",
  "ftps:",
  "ssh:",
  "git+ssh:",
  "git:",
  "file:",
]);
const SAFE_STATUS_CONFIG_KEYS = new Set([
  "core.filemode",
  "core.ignorecase",
  "core.precomposeunicode",
  "core.symlinks",
  "core.autocrlf",
  "core.safecrlf",
  "core.eol",
  "core.excludesfile",
  "core.sparsecheckout",
  "core.sparsecheckoutcone",
  "core.attributesfile",
  "extensions.objectformat",
]);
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

export const stripGitOutputLineDelimiter = (s: string): string =>
  process.platform === "win32" ? s.replace(/\r?\n$/u, "") : s.endsWith("\n") ? s.slice(0, -1) : s;

const stripGitfileLineEndings = (s: string): string => s.replace(/[\r\n]+$/u, "");

export interface EffectiveGitEnvs {
  childEnv: NodeJS.ProcessEnv;
  execGitEnv: NodeJS.ProcessEnv;
}

export interface ScratchGitDirOptions {
  copyIndexPreservingMtime?: boolean;
  indexSourcePath?: string;
  tempObjectDir?: string;
}

export interface ScratchGitDirHandle {
  scratchDir: string;
  scratchEnv: NodeJS.ProcessEnv;
  cleanup: () => Promise<void>;
}

function shouldStripGitEnvKey(key: string): boolean {
  return STRIP_HOST_GIT_ENV_KEYS.has(key) || GIT_CONFIG_INDEXED_RE.test(key) || key.startsWith("GIT_TRACE");
}

export function buildEffectiveGitEnvs(callerEnv?: NodeJS.ProcessEnv): EffectiveGitEnvs {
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

export async function assertSupportedGitVersion(cwd: string, envs: EffectiveGitEnvs): Promise<ExecResult | null> {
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
  return null;
}

/**
 * Run read-only `git remote` or `git symbolic-ref` with full callback/lock
 * hardening without widening `defaultGitExec`'s strict plumbing allowlist.
 */
async function runSafeReadOnlyGit(
  cwd: string,
  args: readonly ["remote" | "symbolic-ref", ...string[]],
  envs: EffectiveGitEnvs,
): Promise<ExecResult> {
  const verErr = await assertSupportedGitVersion(cwd, envs);
  if (verErr) return verErr;
  return runProcess("git", [...SAFE_GIT_FLAGS, ...args], {
    cwd,
    env: envs.childEnv,
    timeoutMs: GIT_TIMEOUT_MS,
  });
}

function formatAlternateObjectDir(realObjDir: string): string {
  if (/[:\\"]/u.test(realObjDir)) {
    return `"${realObjDir.replace(/([\\"])/gu, "\\$1")}"`;
  }
  return realObjDir;
}

/**
 * Create a callback-free scratch `GIT_DIR` whose immutable `config` contains only
 * allowlisted format keys (zero filters, diff drivers, includes, hooks, or fsmonitor),
 * optionally isolating object writes to a temporary `GIT_OBJECT_DIRECTORY` and
 * copying the index while preserving its floored whole-second mtime.
 */
export async function createScratchGitDir(
  repoRoot: string,
  gitDir: string,
  commonDir: string,
  headSha: string | null,
  envs: EffectiveGitEnvs,
  opts: ScratchGitDirOptions = {},
): Promise<ScratchGitDirHandle> {
  const cfgRes = await defaultGitExec(repoRoot, ["config", "--null", "--list"], { env: envs.execGitEnv });
  if (cfgRes.errorCode !== undefined || cfgRes.code !== 0) {
    throw new Error("git config audit failed inside checkout");
  }
  const safeCfg = new Map<string, string | null>();
  for (const tok of cfgRes.stdout.split("\0")) {
    if (!tok) continue;
    const nl = tok.indexOf("\n");
    const key = (nl === -1 ? tok : tok.slice(0, nl)).toLowerCase();
    if (!SAFE_STATUS_CONFIG_KEYS.has(key)) continue;
    safeCfg.set(key, nl === -1 ? null : tok.slice(nl + 1));
  }

  const isSha256 = safeCfg.get("extensions.objectformat")?.toLowerCase() === "sha256" || headSha?.length === 64;
  const scratchDir = await mkdtemp(join(tmpdir(), "ship-host-status-"));
  const scratchEnv: NodeJS.ProcessEnv = {
    ...envs.childEnv,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_SYSTEM: "/dev/null",
    ...(opts.tempObjectDir
      ? {
          GIT_OBJECT_DIRECTORY: opts.tempObjectDir,
          GIT_ALTERNATE_OBJECT_DIRECTORIES: formatAlternateObjectDir(join(commonDir, "objects")),
        }
      : {}),
  };

  try {
    const coreLines = [`[core]`, `\trepositoryformatversion = ${isSha256 ? "1" : "0"}`];
    const valueEntries: Array<[string, string]> = [];
    for (const [key, val] of safeCfg) {
      if (!key.startsWith("core.")) continue;
      if (val === null) {
        coreLines.push(`\t${key.slice(5)}`);
      } else if (!val.includes("\0")) {
        valueEntries.push([key, val]);
      }
    }
    if (isSha256) {
      coreLines.push(`[extensions]`, `\tobjectformat = sha256`);
    }
    const scratchConfig = join(scratchDir, "config");
    await writeFile(scratchConfig, `${coreLines.join("\n")}\n`, "utf8");
    for (const [key, val] of valueEntries) {
      const setRes = await runProcess(
        "git",
        ["config", "--file", scratchConfig, "--replace-all", "--", key, val],
        { cwd: scratchDir, env: scratchEnv, timeoutMs: GIT_TIMEOUT_MS },
      );
      if (setRes.errorCode !== undefined || setRes.code !== 0) {
        throw new Error(`git config scratch write failed for ${key}`);
      }
    }
    await writeFile(
      join(scratchDir, "HEAD"),
      headSha !== null ? `${headSha}\n` : "ref: refs/heads/__ship_unborn__\n",
      "utf8",
    );
    await mkdir(join(scratchDir, "refs"));
    await symlink(opts.tempObjectDir ?? join(commonDir, "objects"), join(scratchDir, "objects"));

    const indexSrc = opts.indexSourcePath ?? join(gitDir, "index");
    let indexStat: Awaited<ReturnType<typeof lstat>> | null = null;
    try {
      indexStat = await lstat(indexSrc);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        throw err;
      }
    }
    if (indexStat !== null) {
      if (opts.copyIndexPreservingMtime) {
        if (indexStat.isSymbolicLink() || !indexStat.isFile()) {
          throw new Error(`Refusing non-regular index path: ${indexSrc}`);
        }
        const destIdx = join(scratchDir, "index");
        await copyFile(indexSrc, destIdx);
        // Floor mtime to whole seconds of the source index so same-second, same-size edits remain racy after copy.
        await utimes(destIdx, indexStat.atimeMs / 1000, Math.floor(indexStat.mtimeMs / 1000));
      } else {
        await symlink(indexSrc, join(scratchDir, "index"));
      }
    }

    const gitDirEntries = await readdir(gitDir).catch(() => [] as string[]);
    for (const entry of gitDirEntries) {
      if (entry.startsWith("sharedindex.")) {
        const sharedPath = join(gitDir, entry);
        const sharedSt = await lstat(sharedPath).catch(() => null);
        if (sharedSt && !sharedSt.isSymbolicLink() && sharedSt.isFile()) {
          const destShared = join(scratchDir, entry);
          await copyFile(sharedPath, destShared);
          await utimes(destShared, sharedSt.atimeMs / 1000, Math.floor(sharedSt.mtimeMs / 1000));
        }
      }
    }

    await mkdir(join(scratchDir, "info"));
    const excludeSrc = join(commonDir, "info", "exclude");
    if (await lstat(excludeSrc).then(() => true, () => false)) {
      await symlink(excludeSrc, join(scratchDir, "info", "exclude"));
    }
    const sparseSrc = join(gitDir, "info", "sparse-checkout");
    if (await lstat(sparseSrc).then(() => true, () => false)) {
      await symlink(sparseSrc, join(scratchDir, "info", "sparse-checkout"));
    }
    const attrSrc = join(commonDir, "info", "attributes");
    if (await lstat(attrSrc).then(() => true, () => false)) {
      await symlink(attrSrc, join(scratchDir, "info", "attributes"));
    }

    return {
      scratchDir,
      scratchEnv,
      cleanup: async () => {
        await rm(scratchDir, { recursive: true, force: true });
      },
    };
  } catch (err) {
    await rm(scratchDir, { recursive: true, force: true });
    throw err;
  }
}

/**
 * Execute `git status` against a freshly created scratch `GIT_DIR` whose immutable `config`
 * contains only allowlisted format keys (zero filters, diff drivers, includes, or fsmonitor),
 * preventing concurrent branch switches or `.git/config` writes from enabling callbacks.
 */
export async function runStatusInScratchGitDir(
  repoRoot: string,
  gitDir: string,
  commonDir: string,
  headSha: string | null,
  envs: EffectiveGitEnvs,
  opts: { binary?: boolean } = {},
): Promise<ExecResult> {
  const scratch = await createScratchGitDir(repoRoot, gitDir, commonDir, headSha, envs);
  try {
    return await runProcess(
      "git",
      [
        ...SAFE_GIT_FLAGS,
        "--git-dir",
        scratch.scratchDir,
        "--work-tree",
        repoRoot,
        "status",
        "--porcelain=v2",
        "-z",
        "--untracked-files=all",
        "--no-renames",
        "--ignore-submodules=all",
      ],
      {
        cwd: repoRoot,
        env: scratch.scratchEnv,
        binary: opts.binary,
        timeoutMs: GIT_TIMEOUT_MS,
      },
    );
  } finally {
    await scratch.cleanup();
  }
}

/**
 * Stream `ls-files --stage -z` or `ls-tree -r -z` retaining ONLY `160000` gitlink records,
 * dropping normal blobs/trees at buffer scan time so large clean repos stay within tight memory limits.
 */
async function streamGitlinkRecords(
  cwd: string,
  args: readonly ["ls-files" | "ls-tree", ...string[]],
  envs: EffectiveGitEnvs,
): Promise<string[]> {
  const verErr = await assertSupportedGitVersion(cwd, envs);
  if (verErr) {
    throw new Error(verErr.stderr || "Unsupported git version");
  }

  return new Promise<string[]>((resolvePromise, rejectPromise) => {
    const child = spawn("git", [...SAFE_GIT_FLAGS, ...args], {
      cwd,
      env: envs.childEnv,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
    });

    const records: string[] = [];
    const stderrChunks: Buffer[] = [];
    let stderrBytes = 0;
    let remainder: Buffer = Buffer.alloc(0);
    let settled = false;

    const killTree = (): void => {
      if (child.pid === undefined) return;
      try {
        if (process.platform !== "win32") process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch {
        // Ignore already exited process.
      }
    };

    const fail = (err: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      killTree();
      rejectPromise(err);
    };

    const timer = setTimeout(() => {
      fail(new Error(`git ${args[0]} timed out after ${GIT_TIMEOUT_MS}ms`));
    }, GIT_TIMEOUT_MS);

    child.stderr.on("data", (chunk: Buffer) => {
      if (stderrBytes >= 8192) return;
      const slice = chunk.subarray(0, 8192 - stderrBytes);
      stderrChunks.push(slice);
      stderrBytes += slice.length;
    });

    child.stdout.on("data", (chunk: Buffer) => {
      if (settled) return;
      const buf = remainder.length > 0 ? Buffer.concat([remainder, chunk]) : chunk;
      let start = 0;
      for (;;) {
        const nul = buf.indexOf(0, start);
        if (nul === -1) break;
        const recLen = nul - start;
        if (recLen > MAX_GITLINK_RECORD_BYTES) {
          fail(new Error(`git ${args[0]} record exceeded byte limit`));
          return;
        }
        if (recLen >= 7 && buf.subarray(start, start + 7).equals(GITLINK_PREFIX)) {
          if (records.length >= MAX_GITLINK_RECORDS) {
            fail(new Error(`git ${args[0]} gitlink count exceeded limit`));
            return;
          }
          records.push(buf.subarray(start, nul).toString("utf8"));
        }
        start = nul + 1;
      }
      const remLen = buf.length - start;
      if (remLen > MAX_GITLINK_RECORD_BYTES) {
        fail(new Error(`git ${args[0]} record exceeded byte limit`));
        return;
      }
      remainder = remLen > 0 ? Buffer.from(buf.subarray(start)) : Buffer.alloc(0);
    });

    child.on("error", (err) => {
      fail(err);
    });

    child.on("close", (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (remainder.length >= 7 && remainder.subarray(0, 7).equals(GITLINK_PREFIX)) {
        records.push(remainder.toString("utf8"));
      }
      if (code !== 0) {
        const errText = Buffer.concat(stderrChunks).toString("utf8").trim();
        rejectPromise(new Error(`git ${args[0]} failed (${signal ?? `exit ${code}`}): ${errText}`));
        return;
      }
      resolvePromise(records);
    });
  });
}

function isProtocolCompatibleWithHelper(protocol: string, allowedHelper: string): boolean {
  switch (allowedHelper) {
    case "http":
    case "https":
      return protocol === "http:" || protocol === "https:";
    case "ftp":
    case "ftps":
      return protocol === "ftp:" || protocol === "ftps:";
    case "ssh":
      return protocol === "ssh:" || protocol === "git+ssh:";
    case "git":
      return protocol === "git:";
    case "file":
      return protocol === "file:";
    default:
      return false;
  }
}

function sanitizeRemoteAddress(addr: string, allowedHelper?: string): string | null {
  if (!addr) return null;
  if (
    (allowedHelper === undefined || allowedHelper === "file") &&
    (addr.startsWith("/") || addr.startsWith("./") || addr.startsWith("../")) &&
    !addr.includes("\0") &&
    !addr.includes("::")
  ) {
    return addr;
  }
  if (addr.includes("://")) {
    try {
      const parsed = new URL(addr);
      if (!ALLOWED_URL_PROTOCOLS.has(parsed.protocol)) return null;
      if (parsed.protocol !== "file:" && parsed.hostname === "") return null;
      if (allowedHelper !== undefined && !isProtocolCompatibleWithHelper(parsed.protocol, allowedHelper)) {
        return null;
      }
      if (parsed.protocol === "ssh:" || parsed.protocol === "git+ssh:") {
        parsed.password = "";
        if (parsed.username !== "" && !/^[a-zA-Z0-9._-]+$/u.test(parsed.username)) {
          parsed.username = "";
        }
      } else {
        parsed.username = "";
        parsed.password = "";
      }
      parsed.search = "";
      parsed.hash = "";
      return parsed.toString();
    } catch {
      return null;
    }
  }
  if (allowedHelper !== undefined && allowedHelper !== "ssh" && allowedHelper !== "file") {
    return null;
  }
  if (allowedHelper === undefined || allowedHelper === "ssh") {
    const scpPlain = /^([a-zA-Z0-9._-]+)@([a-zA-Z0-9.-]+):([^\s@]+)$/u.exec(addr);
    if (scpPlain) {
      return addr;
    }
    const scpWithPass = /^([a-zA-Z0-9._-]+):([^/@\s]+)@([a-zA-Z0-9.-]+):([^\s@]+)$/u.exec(addr);
    if (scpWithPass) {
      return `${scpWithPass[1]}@${scpWithPass[3]}:${scpWithPass[4]}`;
    }
    if (/^[a-zA-Z0-9][a-zA-Z0-9._-]*:[^\s@:]+$/u.test(addr)) {
      return addr;
    }
  }
  if ((allowedHelper === undefined || allowedHelper === "file") && /^(?!\s)[^:@?#\0]+$/u.test(addr)) {
    return addr;
  }
  return null;
}

function sanitizeRemoteUrl(rawUrl: string): string | null {
  const helperMatch = /^([a-zA-Z0-9][a-zA-Z0-9+._-]*)::(.*)$/su.exec(rawUrl);
  if (helperMatch) {
    const helper = helperMatch[1]!;
    const helperLower = helper.toLowerCase();
    const addr = helperMatch[2]!;
    if (!SUPPORTED_REMOTE_HELPERS.has(helperLower) || addr.includes("::")) {
      return null;
    }
    const cleanAddr = sanitizeRemoteAddress(addr, helperLower);
    return cleanAddr === null ? null : `${helper}::${cleanAddr}`;
  }
  return sanitizeRemoteAddress(rawUrl);
}

function parsePorcelainV2Z(stdout: string): { changedFiles: string[]; submodules: string[] } {
  const tokens = stdout.split("\0");
  const changed = new Set<string>();
  const submodules = new Set<string>();

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!;
    if (!tok || tok.startsWith("# ")) continue;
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

  return { changedFiles: [...changed], submodules: [...submodules] };
}

function parseLsFilesStageRecords(records: readonly string[]): Map<string, { sha: string; unmerged: boolean }> {
  const out = new Map<string, { sha: string; unmerged: boolean }>();
  for (const tok of records) {
    const match = /^160000 ([0-9a-f]{40}|[0-9a-f]{64}) (\d)\t(.+)$/su.exec(tok);
    if (!match) continue;
    const path = match[3]!;
    const stage = match[2]!;
    const existing = out.get(path);
    out.set(path, {
      sha: match[1]!,
      unmerged: stage !== "0" || (existing?.unmerged ?? false),
    });
  }
  return out;
}

function parseLsTreeGitlinkRecords(records: readonly string[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const tok of records) {
    const match = /^160000 commit ([0-9a-f]{40}|[0-9a-f]{64})\t(.+)$/su.exec(tok);
    if (match) {
      out.set(match[2]!, match[1]!);
    }
  }
  return out;
}

function parseRemotes(stdout: string): CheckoutInspection["remotes"] {
  const out: CheckoutInspection["remotes"] = [];
  for (const rawLine of stdout.split("\n")) {
    const line = process.platform === "win32" ? rawLine.replace(/\r$/u, "") : rawLine;
    const m = /^(\S+)\t(.+) \((fetch|push)\)(?: \[[^\]]*\])?$/u.exec(line);
    if (!m) continue;
    const url = sanitizeRemoteUrl(m[2]!);
    if (url !== null) {
      out.push({ name: m[1]!, url, kind: m[3]! as "fetch" | "push" });
    }
  }
  return out;
}

export async function detectInProgressOp(gitDir: string): Promise<string | null> {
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

async function validatePlainDirTarget(
  baseDir: string,
  target: string,
): Promise<{ ok: true; dir: string } | { ok: false; issue: string }> {
  let cur: string;
  try {
    cur = isAbsolute(target) ? "/" : await realpath(baseDir);
  } catch {
    return { ok: false, issue: baseDir };
  }
  const segs = target.split("/").filter((s) => s !== "" && s !== ".");
  for (const seg of segs) {
    if (seg === "..") {
      cur = dirname(cur);
      continue;
    }
    const next = cur === "/" ? `/${seg}` : `${cur}/${seg}`;
    const lst = await lstat(next).catch(() => null);
    if (!lst || lst.isSymbolicLink()) {
      return { ok: false, issue: next };
    }
    cur = next;
  }
  const finalStat = await lstat(cur).catch(() => null);
  if (!finalStat || finalStat.isSymbolicLink() || !finalStat.isDirectory()) {
    return { ok: false, issue: cur };
  }
  return { ok: true, dir: cur };
}

export async function checkWorktreeDotGit(worktreeRoot: string): Promise<string | null> {
  const dotGitPath = join(worktreeRoot, ".git");
  try {
    const st = await lstat(dotGitPath);
    if (st.isSymbolicLink()) return dotGitPath;
    let gitDirPath: string;
    if (st.isDirectory()) {
      gitDirPath = dotGitPath;
    } else {
      if (!st.isFile() || st.size > MAX_GITFILE_BYTES) return dotGitPath;
      const raw = stripGitfileLineEndings(await readFile(dotGitPath, "utf8"));
      if (!raw.startsWith("gitdir: ")) return dotGitPath;
      const rawTarget = raw.slice("gitdir: ".length);
      if (!rawTarget) return dotGitPath;
      const targetRes = await validatePlainDirTarget(worktreeRoot, rawTarget);
      if (!targetRes.ok) return targetRes.issue;
      gitDirPath = targetRes.dir;
    }

    const commonDirFile = join(gitDirPath, "commondir");
    let commonStat: Awaited<ReturnType<typeof lstat>> | null = null;
    try {
      commonStat = await lstat(commonDirFile);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
      return commonDirFile;
    }
    if (commonStat.isSymbolicLink() || !commonStat.isFile() || commonStat.size > MAX_GITFILE_BYTES) {
      return commonDirFile;
    }
    const commonRaw = stripGitfileLineEndings(await readFile(commonDirFile, "utf8"));
    if (!commonRaw) return commonDirFile;
    const commonRes = await validatePlainDirTarget(gitDirPath, commonRaw);
    return commonRes.ok ? null : commonRes.issue;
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
  const topRoot = stripGitOutputLineDelimiter(topRes.stdout);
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
  const hasDotGit = await lstat(subDotGitPath).then(
    () => true,
    (err) => {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
      return true;
    },
  );
  if (!hasDotGit) {
    const entries = await readdir(subAbs).catch(() => null);
    if (entries !== null && entries.length === 0) {
      return { dirty: false, gitDirLinkIssue: null };
    }
    return { dirty: true, gitDirLinkIssue: null };
  }
  const subDotGitIssue = await checkWorktreeDotGit(subAbs);
  if (subDotGitIssue !== null) {
    return { dirty: true, gitDirLinkIssue: subDotGitIssue };
  }

  const gitOpts = { env: envs.execGitEnv };
  const [gitDirRes, commonDirRes, headRes] = await Promise.all([
    defaultGitExec(subAbs, ["rev-parse", "--path-format=absolute", "--git-dir"], gitOpts),
    defaultGitExec(subAbs, ["rev-parse", "--path-format=absolute", "--git-common-dir"], gitOpts),
    defaultGitExec(subAbs, ["rev-parse", "--verify", "--quiet", "--end-of-options", "HEAD^{commit}"], gitOpts),
  ]);
  const subGitDir = stripGitOutputLineDelimiter(gitDirRes.stdout);
  const subCommonDir = stripGitOutputLineDelimiter(commonDirRes.stdout);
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

  const rawHeadSha = stripGitOutputLineDelimiter(headRes.stdout);
  const subHeadSha = headRes.code === 0 && OID_RE.test(rawHeadSha) ? rawHeadSha : null;
  const [statusRes, lsFilesRecords, lsTreeRecords] = await Promise.all([
    runStatusInScratchGitDir(subAbs, subGitDir, subCommonDir, subHeadSha, envs),
    streamGitlinkRecords(subAbs, ["ls-files", "--stage", "-z"], envs),
    subHeadSha !== null
      ? streamGitlinkRecords(subAbs, ["ls-tree", "-r", "-z", "--end-of-options", subHeadSha], envs)
      : Promise.resolve([]),
  ]);

  if (statusRes.errorCode !== undefined || statusRes.code !== 0) {
    throw new Error(`git status inspection failed inside submodule: ${subAbs}`);
  }

  const parsed = parsePorcelainV2Z(statusRes.stdout);
  let dirty = subHeadSha !== expectedSha || parsed.changedFiles.length > 0;
  let gitDirLinkIssue: string | null = null;

  const headGitlinks = parseLsTreeGitlinkRecords(lsTreeRecords);
  const indexGitlinks = parseLsFilesStageRecords(lsFilesRecords);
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

  if (worktreeDotGitIssue !== null) {
    return {
      root: topRoot,
      gitDir: join(topRoot, ".git"),
      commonDir: join(topRoot, ".git"),
      headSha: null,
      branch: null,
      isDetached: true,
      isClean: false,
      inProgressOp: null,
      remotes: [],
      changedFiles: [],
      hardLinks: [],
      submodules: [],
      gitDirLinkIssue: worktreeDotGitIssue,
    };
  }

  const gitOpts = { env: envs.execGitEnv };
  const [gitDirRes, commonDirRes, headRes, symRefRes, remoteRes] = await Promise.all([
    defaultGitExec(topRoot, ["rev-parse", "--path-format=absolute", "--git-dir"], gitOpts),
    defaultGitExec(topRoot, ["rev-parse", "--path-format=absolute", "--git-common-dir"], gitOpts),
    defaultGitExec(topRoot, ["rev-parse", "--verify", "--quiet", "--end-of-options", "HEAD^{commit}"], gitOpts),
    runSafeReadOnlyGit(topRoot, ["symbolic-ref", "--quiet", "HEAD"], envs),
    runSafeReadOnlyGit(topRoot, ["remote", "-v"], envs),
  ]);

  const gitDir = stripGitOutputLineDelimiter(gitDirRes.stdout);
  const commonDir = stripGitOutputLineDelimiter(commonDirRes.stdout);
  if (
    gitDirRes.errorCode !== undefined ||
    commonDirRes.errorCode !== undefined ||
    headRes.errorCode !== undefined ||
    symRefRes.errorCode !== undefined ||
    remoteRes.errorCode !== undefined ||
    gitDirRes.code !== 0 ||
    commonDirRes.code !== 0 ||
    (symRefRes.code !== 0 && symRefRes.code !== 1) ||
    remoteRes.code !== 0 ||
    gitDir === "" ||
    commonDir === ""
  ) {
    throw new Error("git inspection failed inside checkout");
  }

  const rawHead = stripGitOutputLineDelimiter(headRes.stdout);
  const headSha = headRes.code === 0 && OID_RE.test(rawHead) ? rawHead : null;
  const rawSym = symRefRes.code === 0 ? stripGitOutputLineDelimiter(symRefRes.stdout) : "";
  const branch = rawSym.startsWith("refs/heads/") ? rawSym.slice("refs/heads/".length) : null;
  const isDetached = symRefRes.code === 1 || branch === null;
  const remotes = parseRemotes(remoteRes.stdout);

  let gitDirLinkIssue = await checkGitDirPlain(gitDir, commonDir);
  const inProgressOp = await detectInProgressOp(gitDir);

  if (gitDirLinkIssue !== null) {
    return {
      root: topRoot,
      gitDir,
      commonDir,
      headSha,
      branch,
      isDetached,
      isClean: false,
      inProgressOp,
      remotes,
      changedFiles: [],
      hardLinks: [],
      submodules: [],
      gitDirLinkIssue,
    };
  }

  const [statusRes, lsFilesRecords, lsTreeRecords] = await Promise.all([
    runStatusInScratchGitDir(topRoot, gitDir, commonDir, headSha, envs),
    streamGitlinkRecords(topRoot, ["ls-files", "--stage", "-z"], envs),
    headSha !== null ? streamGitlinkRecords(topRoot, ["ls-tree", "-r", "-z", "--end-of-options", headSha], envs) : Promise.resolve([]),
  ]);

  if (statusRes.errorCode !== undefined || statusRes.code !== 0) {
    throw new Error("git inspection failed inside checkout");
  }

  const parsed = parsePorcelainV2Z(statusRes.stdout);
  const changedSet = new Set<string>(parsed.changedFiles);
  const submoduleSet = new Set<string>(parsed.submodules);

  const headGitlinks = parseLsTreeGitlinkRecords(lsTreeRecords);
  const indexGitlinks = parseLsFilesStageRecords(lsFilesRecords);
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
    isDetached,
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
    inspectPublishContext: async (input) => inspectPublishContextAt(input),
    publishChanges: async (input) => publishChangesAt(input),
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
    inspectApprovalsContext: async (input) => inspectApprovalsContextAt(input),
    fetchPrCheckRuns: async (input) => fetchPrCheckRunsAt(input),
    inspectReviewContext: async (input) => inspectReviewContextAt(input),
  },
});
