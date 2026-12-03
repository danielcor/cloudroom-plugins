import { createHash } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { lstat, mkdir, mkdtemp, open, readlink, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  GIT_TIMEOUT_MS,
  OID_RE,
  assertSupportedGitVersion,
  stripGitOutputLineDelimiter,
  type EffectiveGitEnvs,
} from "../../host.js";
import type { AuthorGitExec } from "../github/client.js";
import { SAFE_GIT_FLAGS, runProcess } from "../safety/git-exec.js";
import { normalizePathForCheck } from "../safety/never-edit.js";
import { revParseCommitOid } from "./git-tx.js";
import { isValidGitBranchName, isValidGitRemoteName } from "./preflight.js";

/** Reject URLs carrying embedded credentials before inspecting or pushing via a remote URL. */
export function hasDisallowedUrlCredentials(rawUrl: string): boolean {
  const trimmed = rawUrl.trim();
  if (/^https?:\/\//iu.test(trimmed)) {
    if (/^https?:\/\/[^/?#]*@/iu.test(trimmed)) return true;
    try {
      const parsed = new URL(trimmed);
      return parsed.username !== "" || parsed.password !== "";
    } catch {
      return true;
    }
  }
  if (/^ssh:\/\//iu.test(trimmed)) {
    if (/^ssh:\/\/[^/?#@]*:[^/?#@]*@/iu.test(trimmed)) return true;
    try {
      const parsed = new URL(trimmed);
      return parsed.password !== "";
    } catch {
      return true;
    }
  }
  if (/^[^/?#@:\s]+:[^/?#@\s]+@[^/?#@\s]+:/u.test(trimmed)) {
    return true;
  }
  return false;
}

/** Validate that a relative checkout path stays strictly inside the repository root without traversal or NULs. */
export function isSafeCheckoutRelPath(rel: string): boolean {
  if (!rel || rel.includes("\0") || /[\r\n]/u.test(rel)) return false;
  if (rel.startsWith("/") || rel.startsWith("\\") || rel.endsWith("/") || rel.endsWith("\\") || /^[A-Za-z]:/u.test(rel)) {
    return false;
  }
  const rawSegs = rel.split(/[\\/]/u);
  if (rawSegs.some((seg) => seg === "" || seg === "." || seg === "..")) return false;
  const norm = normalizePathForCheck(rel);
  return norm !== "" && norm !== "." && norm !== ".." && !norm.startsWith("../");
}

function parseRelativeSegments(rel: string): string[] | null {
  const cleanRel = rel.replace(/\/+$/u, "");
  if (
    !cleanRel ||
    cleanRel.includes("\0") ||
    cleanRel.startsWith("/") ||
    cleanRel.includes("\\") ||
    /^[A-Za-z]:/u.test(cleanRel)
  ) {
    return null;
  }
  const segs = cleanRel.split("/");
  if (segs.some((seg) => seg === "" || seg === "." || seg === "..")) {
    return null;
  }
  return segs;
}

export interface FileFingerprintResult {
  fingerprint: string;
  isDirectory: boolean;
  isHardlink: boolean;
  unreadableError: boolean;
}

type AnchoredParentWalkResult =
  | { kind: "ok"; parentHandle: Awaited<ReturnType<typeof open>> }
  | { kind: "missing_parent" }
  | { kind: "non_dir_parent" }
  | { kind: "symlink_parent" }
  | { kind: "error"; code: string };

async function openAnchoredRootDirLinux(topRoot: string): Promise<AnchoredParentWalkResult> {
  if (!topRoot.startsWith("/") || topRoot.includes("\0")) {
    return { kind: "error", code: "EINVAL" };
  }
  const cleanTopRoot = topRoot === "/" ? "/" : topRoot.replace(/\/+$/u, "");
  const rootSegs = cleanTopRoot === "/" ? [] : cleanTopRoot.slice(1).split("/");
  if (rootSegs.some((seg) => seg === "" || seg === "." || seg === "..")) {
    return { kind: "error", code: "EINVAL" };
  }

  let curDir: Awaited<ReturnType<typeof open>>;
  try {
    curDir = await open("/", fsConstants.O_RDONLY | fsConstants.O_DIRECTORY);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return { kind: "error", code: code ?? "ERR" };
  }

  for (const seg of rootSegs) {
    const segPath = `/proc/self/fd/${curDir.fd}/${seg}`;
    try {
      const nextDir = await open(segPath, fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | fsConstants.O_NOFOLLOW);
      await curDir.close().catch(() => undefined);
      curDir = nextDir;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOTDIR") {
        try {
          const st = await lstat(segPath);
          await curDir.close().catch(() => undefined);
          return st.isSymbolicLink() ? { kind: "symlink_parent" } : { kind: "error", code: "ENOTDIR" };
        } catch (lstatErr) {
          await curDir.close().catch(() => undefined);
          const lstatCode = (lstatErr as NodeJS.ErrnoException).code;
          return { kind: "error", code: lstatCode ?? "ENOTDIR" };
        }
      }
      await curDir.close().catch(() => undefined);
      if (code === "ELOOP") return { kind: "symlink_parent" };
      return { kind: "error", code: code ?? "ERR" };
    }
  }

  try {
    const resolvedRoot = await readlink(`/proc/self/fd/${curDir.fd}`);
    if (resolvedRoot !== cleanTopRoot) {
      await curDir.close().catch(() => undefined);
      return { kind: "symlink_parent" };
    }
  } catch (err) {
    await curDir.close().catch(() => undefined);
    const code = (err as NodeJS.ErrnoException).code;
    return { kind: "error", code: code ?? "ERR" };
  }

  return { kind: "ok", parentHandle: curDir };
}

async function walkAnchoredParentDirsLinux(
  topRoot: string,
  parentSegs: readonly string[],
): Promise<AnchoredParentWalkResult> {
  const rootOpen = await openAnchoredRootDirLinux(topRoot);
  if (rootOpen.kind !== "ok") {
    return rootOpen;
  }
  let curDir = rootOpen.parentHandle;

  for (const seg of parentSegs) {
    const segPath = `/proc/self/fd/${curDir.fd}/${seg}`;
    try {
      const nextDir = await open(segPath, fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | fsConstants.O_NOFOLLOW);
      await curDir.close().catch(() => undefined);
      curDir = nextDir;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOTDIR") {
        try {
          const st = await lstat(segPath);
          await curDir.close().catch(() => undefined);
          if (st.isSymbolicLink()) return { kind: "symlink_parent" };
          return st.isDirectory() ? { kind: "error", code: "ENOTDIR" } : { kind: "non_dir_parent" };
        } catch (lstatErr) {
          await curDir.close().catch(() => undefined);
          const lstatCode = (lstatErr as NodeJS.ErrnoException).code;
          return { kind: "error", code: lstatCode ?? "ENOTDIR" };
        }
      }
      await curDir.close().catch(() => undefined);
      if (code === "ENOENT") return { kind: "missing_parent" };
      if (code === "ELOOP") return { kind: "symlink_parent" };
      return { kind: "error", code: code ?? "ERR" };
    }
  }

  return { kind: "ok", parentHandle: curDir };
}

/** Return true if `topRoot` or any parent directory segment contains a symlink or non-directory (fails closed off Linux). */
export async function hasSymlinkParentSegment(
  topRoot: string,
  rel: string,
  opts: { platform?: NodeJS.Platform } = {},
): Promise<boolean> {
  const platform = opts.platform ?? process.platform;
  if (platform !== "linux") {
    return true;
  }
  const segs = parseRelativeSegments(rel);
  if (!segs) {
    return true;
  }
  const walked = await walkAnchoredParentDirsLinux(topRoot, segs.slice(0, -1));
  if (walked.kind === "ok") {
    await walked.parentHandle.close().catch(() => undefined);
    return false;
  }
  return walked.kind !== "missing_parent";
}

async function fingerprintOpenFileHandle(
  fh: Awaited<ReturnType<typeof open>>,
): Promise<FileFingerprintResult> {
  const fStat = await fh.stat();
  if (fStat.isDirectory()) {
    return { fingerprint: `dir:${fStat.ino}`, isDirectory: true, isHardlink: false, unreadableError: false };
  }
  const isHardlink = fStat.nlink > 1;
  if (!fStat.isFile()) {
    return { fingerprint: `other:${fStat.mode}`, isDirectory: false, isHardlink, unreadableError: true };
  }
  const hash = createHash("sha256");
  const buf = Buffer.allocUnsafe(64 * 1024);
  for (;;) {
    const { bytesRead } = await fh.read(buf, 0, buf.length, null);
    if (bytesRead === 0) break;
    hash.update(buf.subarray(0, bytesRead));
  }
  const execBit = (fStat.mode & 0o111) !== 0 ? 1 : 0;
  return {
    fingerprint: `file:${execBit}:${hash.digest("hex")}`,
    isDirectory: false,
    isHardlink,
    unreadableError: false,
  };
}

/**
 * Compute an anchored component-by-component `O_NOFOLLOW` hash/type fingerprint for a single
 * working-tree path (verifying `topRoot` and all ancestors on Linux; fails closed off Linux).
 */
export async function computeFileFingerprint(
  topRoot: string,
  rel: string,
  opts: { platform?: NodeJS.Platform } = {},
): Promise<FileFingerprintResult> {
  const platform = opts.platform ?? process.platform;
  if (platform !== "linux") {
    return { fingerprint: "error:UNSUPPORTED_PLATFORM", isDirectory: false, isHardlink: false, unreadableError: true };
  }

  const segs = parseRelativeSegments(rel);
  if (!segs) {
    return { fingerprint: "invalid", isDirectory: false, isHardlink: false, unreadableError: true };
  }

  const walked = await walkAnchoredParentDirsLinux(topRoot, segs.slice(0, -1));
  if (walked.kind === "missing_parent" || walked.kind === "non_dir_parent") {
    return { fingerprint: "deleted", isDirectory: false, isHardlink: false, unreadableError: false };
  }
  if (walked.kind === "symlink_parent") {
    return { fingerprint: "symlink_parent", isDirectory: false, isHardlink: false, unreadableError: true };
  }
  if (walked.kind === "error") {
    return { fingerprint: `error:${walked.code}`, isDirectory: false, isHardlink: false, unreadableError: true };
  }

  try {
    const leafPath = `/proc/self/fd/${walked.parentHandle.fd}/${segs[segs.length - 1]!}`;
    let fh: Awaited<ReturnType<typeof open>> | null = null;
    try {
      fh = await open(leafPath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | (fsConstants.O_NONBLOCK ?? 0));
      return await fingerprintOpenFileHandle(fh);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") {
        return { fingerprint: "deleted", isDirectory: false, isHardlink: false, unreadableError: false };
      }
      if (code === "ELOOP") {
        try {
          const target = await readlink(leafPath);
          const hex = createHash("sha256").update(target, "utf8").digest("hex");
          return { fingerprint: `symlink:${hex}`, isDirectory: false, isHardlink: false, unreadableError: false };
        } catch {
          return { fingerprint: "error:READLINK", isDirectory: false, isHardlink: false, unreadableError: true };
        }
      }
      if (code === "EISDIR") {
        try {
          const st = await lstat(leafPath);
          return st.isDirectory()
            ? { fingerprint: `dir:${st.ino}`, isDirectory: true, isHardlink: false, unreadableError: false }
            : { fingerprint: "error:EISDIR", isDirectory: false, isHardlink: false, unreadableError: true };
        } catch (dirErr) {
          const dCode = (dirErr as NodeJS.ErrnoException).code;
          return {
            fingerprint: `error:${dCode ?? "EISDIR"}`,
            isDirectory: false,
            isHardlink: false,
            unreadableError: true,
          };
        }
      }
      return {
        fingerprint: `error:${code ?? "ERR"}`,
        isDirectory: false,
        isHardlink: false,
        unreadableError: true,
      };
    } finally {
      if (fh) {
        await fh.close().catch(() => undefined);
      }
    }
  } finally {
    await walked.parentHandle.close().catch(() => undefined);
  }
}

/** Query the raw configured push URLs for `remoteName` using hardened Git flags. */
export async function queryPushUrls(
  cwd: string,
  remoteName: string,
  envs: EffectiveGitEnvs,
): Promise<{ urls: string[]; ok: boolean }> {
  if (!isValidGitRemoteName(remoteName)) return { urls: [], ok: false };
  const verErr = await assertSupportedGitVersion(cwd, envs);
  if (verErr) return { urls: [], ok: false };
  const res = await runProcess("git", [...SAFE_GIT_FLAGS, "remote", "get-url", "--push", "--all", "--", remoteName], {
    cwd,
    env: envs.childEnv,
    timeoutMs: GIT_TIMEOUT_MS,
  });
  if (res.errorCode !== undefined || res.code !== 0) {
    return { urls: [], ok: false };
  }
  const trimmedOut = res.stdout.replace(/\r?\n$/u, "");
  const urls = trimmedOut === "" ? [] : trimmedOut.split(/\r?\n/u);
  return { urls, ok: true };
}

/** Parse the commit OID advertised for `refs/heads/<branchName>` from `git ls-remote` stdout. */
export function parseLsRemoteHeadSha(stdout: string, branchName: string): string | null {
  const fullRef = `refs/heads/${branchName}`;
  for (const rawLine of stdout.split(/\r?\n/u)) {
    const tab = rawLine.indexOf("\t");
    if (tab <= 0) continue;
    const sha = rawLine.slice(0, tab).trim();
    const ref = rawLine.slice(tab + 1).trim();
    if (ref === fullRef && OID_RE.test(sha)) {
      return sha;
    }
  }
  return null;
}

export interface UrlRewriteRule {
  base: string;
  prefix: string;
}

export interface UrlRewriteEvalResult {
  matched: boolean;
  rewritten: string;
  ambiguous: boolean;
}

const TRUSTED_HOST_CONFIG_SCOPES = new Set(["system", "global", "command"]);

export function applyLongestUrlRewrite(url: string, rules: readonly UrlRewriteRule[]): UrlRewriteEvalResult {
  let bestPrefixLen = -1;
  let bestBase: string | null = null;
  let ambiguous = false;
  for (const rule of rules) {
    if (!url.startsWith(rule.prefix)) continue;
    if (rule.prefix.length > bestPrefixLen) {
      bestPrefixLen = rule.prefix.length;
      bestBase = rule.base;
      ambiguous = false;
    } else if (rule.prefix.length === bestPrefixLen && rule.base !== bestBase) {
      ambiguous = true;
    }
  }
  if (bestBase === null) {
    return { matched: false, rewritten: url, ambiguous: false };
  }
  return {
    matched: true,
    rewritten: `${bestBase}${url.slice(bestPrefixLen)}`,
    ambiguous,
  };
}

export interface ValidatedConfigEntry {
  scope: string;
  key: string;
  value: string | null;
}

export interface ValidatedTransportHandle {
  transportGitDir: string;
  transportEnv: NodeJS.ProcessEnv;
  cleanup: () => Promise<void>;
}

export function isAllowlistedTransportConfigKey(key: string): boolean {
  const k = key.toLowerCase();
  return (
    k === "core.sshcommand" ||
    k.startsWith("credential.") ||
    k.startsWith("http.") ||
    k.startsWith("ssh.") ||
    k.startsWith("protocol.") ||
    k.startsWith("pack.") ||
    k.startsWith("transfer.") ||
    k === "push.usebitmaps"
  );
}

export function validateConfigStdoutHasNoUrlRewrite(
  cfgStdout: string,
  getUrlStdout: string,
  endpointUrl: string,
): { ok: true; entries: ValidatedConfigEntry[] } | { ok: false; reason: string } {
  if (stripGitOutputLineDelimiter(getUrlStdout).trim() !== endpointUrl) {
    return { ok: false, reason: "Git URL rewrite rule modifies verified push endpoint." };
  }

  const entries: ValidatedConfigEntry[] = [];
  const insteadOfRules: UrlRewriteRule[] = [];
  const pushInsteadOfRules: UrlRewriteRule[] = [];
  if (cfgStdout !== "") {
    if (!cfgStdout.endsWith("\0")) {
      return { ok: false, reason: "Malformed scoped Git configuration output." };
    }
    const tokens = cfgStdout.slice(0, -1).split("\0");
    if (tokens.length % 2 !== 0) {
      return { ok: false, reason: "Malformed scoped Git configuration output." };
    }
    for (let i = 0; i < tokens.length; i += 2) {
      const scope = tokens[i]!;
      const kv = tokens[i + 1]!;
      if (!scope || !kv) {
        return { ok: false, reason: "Malformed scoped Git configuration output." };
      }
      const nl = kv.indexOf("\n");
      const key = nl === -1 ? kv : kv.slice(0, nl);
      const value = nl === -1 ? null : kv.slice(nl + 1);
      entries.push({ scope, key, value });
      const match = /^url\.(.*)\.(insteadof|pushinsteadof)$/iu.exec(key);
      if (!match) continue;
      if (value === null) {
        return { ok: false, reason: "Invalid valueless Git URL rewrite rule." };
      }
      const rule: UrlRewriteRule = { base: match[1]!, prefix: value };
      if (match[2]!.toLowerCase() === "insteadof") {
        insteadOfRules.push(rule);
      } else {
        pushInsteadOfRules.push(rule);
      }
    }
  }

  const fetchEval = applyLongestUrlRewrite(endpointUrl, insteadOfRules);
  const pushFromOrigEval = applyLongestUrlRewrite(endpointUrl, pushInsteadOfRules);
  const pushAfterFetchEval = applyLongestUrlRewrite(fetchEval.rewritten, pushInsteadOfRules);
  if (
    fetchEval.ambiguous ||
    pushFromOrigEval.ambiguous ||
    pushAfterFetchEval.ambiguous ||
    fetchEval.rewritten !== endpointUrl ||
    pushFromOrigEval.rewritten !== endpointUrl ||
    pushAfterFetchEval.rewritten !== endpointUrl
  ) {
    return { ok: false, reason: "Git URL rewrite rule modifies verified push endpoint." };
  }
  return { ok: true, entries };
}

/** Verify no Git `url.*.insteadOf` / `pushInsteadOf` rewrite alters `endpointUrl` and collect effective config entries. */
export async function readAndValidateEndpointConfig(
  topRoot: string,
  endpointUrl: string,
  envs: EffectiveGitEnvs,
): Promise<{ ok: true; entries: ValidatedConfigEntry[] } | { ok: false; reason: string }> {
  const verErr = await assertSupportedGitVersion(topRoot, envs);
  if (verErr) {
    return { ok: false, reason: verErr.stderr || "Unsupported git version." };
  }
  const [cfgRes, getUrlRes] = await Promise.all([
    runProcess("git", [...SAFE_GIT_FLAGS, "-C", topRoot, "config", "--show-scope", "--null", "--list"], {
      cwd: topRoot,
      env: envs.childEnv,
      timeoutMs: GIT_TIMEOUT_MS,
    }),
    runProcess("git", [...SAFE_GIT_FLAGS, "-C", topRoot, "ls-remote", "--get-url", "--", endpointUrl], {
      cwd: topRoot,
      env: envs.childEnv,
      timeoutMs: GIT_TIMEOUT_MS,
    }),
  ]);
  if (
    cfgRes.errorCode !== undefined ||
    cfgRes.code !== 0 ||
    getUrlRes.errorCode !== undefined ||
    getUrlRes.code !== 0
  ) {
    return { ok: false, reason: "Failed to verify effective Git URL rewrite rules." };
  }
  return validateConfigStdoutHasNoUrlRewrite(cfgRes.stdout, getUrlRes.stdout, endpointUrl);
}

/**
 * Create an isolated bare scratch Git directory with `core.hooksPath = /dev/null`,
 * symlinked object store, and only allowlisted transport config keys from trusted host scopes.
 */
export async function createValidatedTransportGitDir(opts: {
  topRoot: string;
  commonDir: string;
  endpointUrl: string;
  headOid: string | null;
  envs: EffectiveGitEnvs;
}): Promise<{ ok: true; transport: ValidatedTransportHandle } | { ok: false; reason: string }> {
  const validated = await readAndValidateEndpointConfig(opts.topRoot, opts.endpointUrl, opts.envs);
  if (!validated.ok) return validated;

  const isSha256 =
    validated.entries.some(
      (e) => e.key.toLowerCase() === "extensions.objectformat" && e.value?.toLowerCase() === "sha256",
    ) || opts.headOid?.length === 64;
  const zeroOid = "0".repeat(isSha256 ? 64 : 40);

  const transportGitDir = await mkdtemp(join(tmpdir(), "ship-transport-"));
  const transportEnv: NodeJS.ProcessEnv = {
    ...opts.envs.childEnv,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_SYSTEM: "/dev/null",
  };

  try {
    const configPath = join(transportGitDir, "config");
    const coreLines = [
      "[core]",
      `\trepositoryformatversion = ${isSha256 ? 1 : 0}`,
      "\tbare = true",
      "\thooksPath = /dev/null",
    ];
    if (isSha256) {
      coreLines.push("[extensions]", "\tobjectformat = sha256");
    }
    await Promise.all([
      mkdir(join(transportGitDir, "refs")),
      writeFile(join(transportGitDir, "HEAD"), `${opts.headOid ?? zeroOid}\n`, "utf8"),
      writeFile(configPath, `${coreLines.join("\n")}\n`, { encoding: "utf8", mode: 0o600 }),
    ]);

    const objectsTarget = join(opts.commonDir, "objects");
    await symlink(objectsTarget, join(transportGitDir, "objects"));

    for (const entry of validated.entries) {
      if (!TRUSTED_HOST_CONFIG_SCOPES.has(entry.scope)) continue;
      if (!isAllowlistedTransportConfigKey(entry.key)) continue;
      if (entry.key.includes("\0") || (entry.value !== null && entry.value.includes("\0"))) {
        throw new Error(`Invalid NUL byte in transport config key: ${entry.key}`);
      }
      const addRes = await runProcess(
        "git",
        ["config", "--file", configPath, "--add", "--", entry.key, entry.value ?? "true"],
        { cwd: transportGitDir, env: transportEnv, timeoutMs: GIT_TIMEOUT_MS },
      );
      if (addRes.errorCode !== undefined || addRes.code !== 0) {
        throw new Error(`Failed to write immutable transport config key: ${entry.key}`);
      }
    }

    return {
      ok: true,
      transport: {
        transportGitDir,
        transportEnv,
        cleanup: async () => {
          await rm(transportGitDir, { recursive: true, force: true });
        },
      },
    };
  } catch (err) {
    await rm(transportGitDir, { recursive: true, force: true });
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
}

/** Query the live remote OID of `refs/heads/<baseBranch>` via an isolated transport dir and verify it exists locally. */
export async function resolveApprovedPushBaseSha(opts: {
  topRoot: string;
  commonDir: string;
  headSha: string;
  endpointUrl: string;
  baseBranch: string;
  envs: EffectiveGitEnvs;
  execAuthorGit: AuthorGitExec;
}): Promise<{ ok: true; baseSha: string } | { ok: false; reason: "history_base_unresolved" | "history_base_unavailable_locally" }> {
  if (!opts.endpointUrl || !isValidGitBranchName(opts.baseBranch)) {
    return { ok: false, reason: "history_base_unresolved" };
  }
  const transportRes = await createValidatedTransportGitDir({
    topRoot: opts.topRoot,
    commonDir: opts.commonDir,
    endpointUrl: opts.endpointUrl,
    headOid: opts.headSha,
    envs: opts.envs,
  });
  if (!transportRes.ok) {
    return { ok: false, reason: "history_base_unresolved" };
  }

  let remoteBaseSha: string | null = null;
  try {
    const lsRes = await opts.execAuthorGit(
      opts.topRoot,
      [
        "--git-dir",
        transportRes.transport.transportGitDir,
        "ls-remote",
        "--heads",
        "--",
        opts.endpointUrl,
        `refs/heads/${opts.baseBranch}`,
      ],
      transportRes.transport.transportEnv,
    );
    if (lsRes.errorCode === undefined && lsRes.code === 0) {
      remoteBaseSha = parseLsRemoteHeadSha(lsRes.stdout, opts.baseBranch);
    }
  } finally {
    await transportRes.transport.cleanup().catch(() => {});
  }

  if (remoteBaseSha === null) {
    return { ok: false, reason: "history_base_unresolved" };
  }
  const localCheck = await revParseCommitOid(opts.topRoot, `${remoteBaseSha}^{commit}`, opts.envs);
  if (localCheck !== remoteBaseSha) {
    return { ok: false, reason: "history_base_unavailable_locally" };
  }
  return { ok: true, baseSha: remoteBaseSha };
}
