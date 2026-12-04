import { constants as fsConstants } from "node:fs";
import { access, copyFile, lstat, mkdir, mkdtemp, open, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  GIT_TIMEOUT_MS,
  OID_RE,
  assertSupportedGitVersion,
  buildEffectiveGitEnvs,
  checkWorktreeDotGit,
  detectInProgressOp,
  resolveWorktreeRoot,
  stripGitOutputLineDelimiter,
  type EffectiveGitEnvs,
} from "../../host.js";
import {
  defaultGhExec,
  parseGitHubRemoteUrl,
  parseRepoSlug,
  type AuthorGitExec,
  type GhExec,
} from "../github/client.js";
import { SAFE_GIT_FLAGS, defaultGitExec, runProcess, type ExecResult } from "../safety/git-exec.js";
import { checkGitDirPlain } from "../safety/merge-guard.js";
import { isNeverEditPath, isSecretFilename } from "../safety/never-edit.js";
import { validateCommitMessage } from "../safety/outbound-text.js";
import { computeCheckoutPins, diffPins } from "../safety/pins.js";
import {
  PUBLISH_RECOVERY_FILENAME,
  acquireCheckoutPublishLock,
  defaultFsyncDirectory,
  defaultFsyncFile,
  gitRefExists,
  isDirectGitBranchRef,
  pathEntryExistsNoFollow,
  readDirectSymrefNoRecurse,
  recoverPendingPublishAt,
  releaseCheckoutPublishLock,
  revParseCommitOid,
  runAtomicLockedPublishTransaction,
  type DirFsyncFn,
  type FileFsyncFn,
} from "./git-tx.js";
import {
  computeFileFingerprint,
  createValidatedTransportGitDir,
  hasDisallowedUrlCredentials,
  isSafeCheckoutRelPath,
  parseLsRemoteHeadSha,
  queryPushUrls,
  readAndValidateEndpointConfig,
  type ValidatedConfigEntry,
  type ValidatedTransportHandle,
} from "./host-transport.js";
import {
  decodeStrictUtf8NulPaths,
  isValidGitBranchName,
  isValidGitRemoteName,
  validateAndCanonicalizePrUrl,
} from "./preflight.js";
import type { PublishChangesInput, PublishChangesOutput, PublishErrorCode } from "./publisher.js";

export { recoverPendingPublishAt };

const MAX_ATTRIBUTE_SCAN_BYTES = 256 * 1024;
const MAX_LFS_POINTER_BYTES = 1024;
const MAX_OUTGOING_LFS_BLOBS = 2000;
const DIFF_SCAN_MAX_BUFFER = 10 * 1024 * 1024;
const STRICT_UTF8_DECODER = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export interface HostPublishDeps {
  env?: NodeJS.ProcessEnv;
  execGh?: GhExec;
  execAuthorGit?: AuthorGitExec;
  fsyncDirectory?: DirFsyncFn;
  fsyncFile?: FileFsyncFn;
  platform?: NodeJS.Platform;
}

function makeFailureOutput(opts: {
  branch: string;
  errorCode: PublishErrorCode;
  error: string;
  headSha?: string | null;
  observedHeadSha?: string | null;
  committed?: boolean;
  committedTreeOid?: string | null;
  pushed?: boolean;
  remoteHeadSha?: string | null;
  prNumber?: number | null;
  prUrl?: string | null;
  prCreated?: boolean;
}): PublishChangesOutput {
  return {
    ok: false,
    branch: opts.branch,
    headSha: opts.headSha ?? null,
    observedHeadSha: opts.observedHeadSha ?? null,
    committed: opts.committed ?? false,
    committedTreeOid: opts.committedTreeOid ?? null,
    pushed: opts.pushed ?? false,
    remoteHeadSha: opts.remoteHeadSha ?? null,
    prNumber: opts.prNumber ?? null,
    prUrl: opts.prUrl ?? null,
    prCreated: opts.prCreated ?? false,
    errorCode: opts.errorCode,
    error: opts.error || "Publish mutation failed.",
  };
}

function isPlainNonEmptyRecord(value: unknown): value is Record<string, string> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  if (keys.length === 0) return false;
  return keys.every((k) => {
    const v = (value as Record<string, unknown>)[k];
    return k.length > 0 && !k.includes("\0") && typeof v === "string" && v.length > 0 && !v.includes("\0");
  });
}

function isTimeoutErrorCode(errorCode: string | undefined): boolean {
  return errorCode === "ETIMEDOUT" || errorCode === "ABORT_ERR";
}

function getLastConfigValue(entries: readonly ValidatedConfigEntry[], keyLower: string): string | null {
  let found: string | null = null;
  for (const entry of entries) {
    if (entry.key.toLowerCase() === keyLower) {
      found = entry.value ?? "";
    }
  }
  return found;
}

/**
 * Determine whether any Git 2.56+ config-based hook (`hook.<name>.event = pre-push`)
 * remains enabled after applying multi-valued resets (`event =`) and `hook.<name>.enabled`.
 */
export function hasConfiguredPrePushHook(entries: readonly ValidatedConfigEntry[]): boolean {
  const eventsByHook = new Map<string, Set<string>>();
  const disabledByHook = new Map<string, boolean>();

  for (const entry of entries) {
    const keyLower = entry.key.toLowerCase();
    if (!keyLower.startsWith("hook.")) continue;
    let hookName: string;
    let prop: "event" | "enabled";
    if (keyLower.endsWith(".event") && entry.key.length >= "hook.".length + ".event".length) {
      hookName = entry.key.slice("hook.".length, -".event".length);
      prop = "event";
    } else if (keyLower.endsWith(".enabled") && entry.key.length >= "hook.".length + ".enabled".length) {
      hookName = entry.key.slice("hook.".length, -".enabled".length);
      prop = "enabled";
    } else {
      continue;
    }

    if (prop === "event") {
      if (entry.value === null || entry.value === "") {
        eventsByHook.set(hookName, new Set());
      } else {
        let set = eventsByHook.get(hookName);
        if (!set) {
          set = new Set<string>();
          eventsByHook.set(hookName, set);
        }
        set.add(entry.value);
      }
      continue;
    }

    if (entry.value === null) {
      disabledByHook.set(hookName, false);
    } else {
      const normalized = entry.value.toLowerCase();
      disabledByHook.set(
        hookName,
        normalized === "false" || normalized === "no" || normalized === "off" || normalized === "0" || normalized === "",
      );
    }
  }

  for (const [hookName, events] of eventsByHook.entries()) {
    if (events.has("pre-push") && disabledByHook.get(hookName) !== true) {
      return true;
    }
  }
  return false;
}

/** Determine whether active (non-comment) `.gitattributes` declarations set an exact `filter=lfs` attribute. */
export function hasActiveLfsFilterAttribute(text: string): boolean {
  const content = text.startsWith("\uFEFF") ? text.slice(1) : text;
  for (const rawLine of content.split(/\r?\n/u)) {
    const line = rawLine.replace(/^[ \t]+/u, "");
    if (line === "" || line.startsWith("#")) {
      continue;
    }
    let idx = 0;
    if (line.startsWith('"')) {
      idx = 1;
      let closed = false;
      while (idx < line.length) {
        const ch = line[idx]!;
        if (ch === "\\") {
          idx += 2;
          continue;
        }
        if (ch === '"') {
          idx += 1;
          closed = true;
          break;
        }
        idx += 1;
      }
      if (!closed) continue;
    } else {
      while (idx < line.length) {
        const ch = line[idx]!;
        if (ch === "\\") {
          idx += 2;
          continue;
        }
        if (ch === " " || ch === "\t") {
          break;
        }
        idx += 1;
      }
    }
    const attrPart = line.slice(idx);
    if (!attrPart) continue;
    for (const tok of attrPart.split(/[ \t]+/u)) {
      if (tok.toLowerCase() === "filter=lfs") {
        return true;
      }
    }
  }
  return false;
}

function hasOnBranchInclude(entries: readonly ValidatedConfigEntry[]): boolean {
  return entries.some((e) => {
    const k = e.key.toLowerCase();
    return (
      k.startsWith("includeif.onbranch:") &&
      k.endsWith(".path") &&
      e.key.length >= "includeif.onbranch:".length + ".path".length
    );
  });
}

function hasGitDirInclude(entries: readonly ValidatedConfigEntry[]): boolean {
  return entries.some((e) => {
    const k = e.key.toLowerCase();
    return (
      k.endsWith(".path") &&
      ((k.startsWith("includeif.gitdir:") && e.key.length >= "includeif.gitdir:".length + ".path".length) ||
        (k.startsWith("includeif.gitdir/i:") && e.key.length >= "includeif.gitdir/i:".length + ".path".length))
    );
  });
}

function isAbsoluteOrHomeConfigPath(value: string | null): boolean {
  return value !== null && (value.startsWith("/") || value.startsWith("~/"));
}

function hasRelativeWorktreeInclude(entries: readonly ValidatedConfigEntry[]): boolean {
  return entries.some((e) => {
    if (e.scope !== "worktree" || isAbsoluteOrHomeConfigPath(e.value)) return false;
    const k = e.key.toLowerCase();
    return (
      k === "include.path" ||
      (k.startsWith("includeif.") && k.endsWith(".path") && e.key.length > "includeif.".length + ".path".length)
    );
  });
}

function hasAmbiguousDisabledPrefixHook(entries: readonly ValidatedConfigEntry[]): boolean {
  return entries.some((e) => {
    const k = e.key.toLowerCase();
    return (
      k.startsWith("hook.disabled\t") &&
      k.endsWith(".event") &&
      e.key.length >= "hook.disabled\t".length + ".event".length
    );
  });
}

async function checkGitHookListNoActivePrePush(
  topRoot: string,
  envs: EffectiveGitEnvs,
  gitDirOverride?: string,
): Promise<{ ok: true; supported: boolean } | { ok: false; errorCode: PublishErrorCode; reason: string }> {
  const locationArgs =
    gitDirOverride !== undefined ? ["--git-dir", gitDirOverride, "--work-tree", topRoot] : ["-C", topRoot];
  const res = await runProcess(
    "git",
    [...SAFE_GIT_FLAGS, ...locationArgs, "hook", "list", "-z", "pre-push"],
    {
      cwd: topRoot,
      env: envs.childEnv,
      binary: true,
      maxBuffer: DIFF_SCAN_MAX_BUFFER,
      timeoutMs: GIT_TIMEOUT_MS,
    },
  );
  if (res.errorCode !== undefined) {
    return { ok: false, errorCode: "mutation_failed", reason: "Failed to verify configured Git pre-push hooks." };
  }
  if (res.code === 129) {
    // Git older than `git hook list`: caller falls back to `hasConfiguredPrePushHook` + filesystem check.
    return { ok: true, supported: false };
  }
  if (res.code === 1) {
    if ((res.stdoutBuffer?.length ?? 0) === 0 && /no hooks found for event/iu.test(res.stderr)) {
      return { ok: true, supported: true };
    }
    return { ok: false, errorCode: "mutation_failed", reason: "Failed to verify configured Git pre-push hooks." };
  }
  if (res.code !== 0) {
    return { ok: false, errorCode: "mutation_failed", reason: "Failed to verify configured Git pre-push hooks." };
  }
  const buf = res.stdoutBuffer ?? Buffer.alloc(0);
  if (buf.length > 0 && buf[buf.length - 1] !== 0) {
    return { ok: false, errorCode: "mutation_failed", reason: "Malformed output while verifying Git pre-push hooks." };
  }
  let start = 0;
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] !== 0) continue;
    const entry = decodeStrictUtf8NoNul(buf.subarray(start, i));
    start = i + 1;
    if (entry === null) {
      return { ok: false, errorCode: "mutation_failed", reason: "Invalid UTF-8 while verifying Git pre-push hooks." };
    }
    if (!entry.startsWith("disabled\t") || entry.length === "disabled\t".length) {
      return {
        ok: false,
        errorCode: "mutation_failed",
        reason: "Active Git pre-push hook detected; isolated publish refuses to bypass or execute checkout hooks.",
      };
    }
  }
  return { ok: true, supported: true };
}

function decodeStrictUtf8NoNul(buf: Uint8Array): string | null {
  if (buf.includes(0)) return null;
  try {
    return STRICT_UTF8_DECODER.decode(buf);
  } catch {
    return null;
  }
}

const LFS_POINTER_VERSION_URLS = new Set([
  "http://git-media.io/v/2",
  "https://hawser.github.com/spec/v1",
  "https://git-lfs.github.com/spec/v1",
]);
const LFS_POINTER_KEYS = ["version", "oid", "size"] as const;
const LFS_OID_VALUE_RE = /^sha256:[0-9a-f]{64}$/u;
const MAX_LFS_SIZE_INT64 = 9223372036854775807n;

/** Match all 25 Go `unicode.IsSpace` (`White_Space`) UTF-8 sequences at `pos`, returning byte length or 0. */
function matchGoSpaceForward(buf: Uint8Array, pos: number, end: number): number {
  if (pos >= end) return 0;
  const b0 = buf[pos]!;
  if (b0 === 0x20 || (b0 >= 0x09 && b0 <= 0x0d)) return 1;
  if (b0 === 0xc2 && pos + 1 < end) {
    const b1 = buf[pos + 1]!;
    if (b1 === 0x85 || b1 === 0xa0) return 2;
  }
  if (pos + 2 < end) {
    const b1 = buf[pos + 1]!;
    const b2 = buf[pos + 2]!;
    if (b0 === 0xe1 && b1 === 0x9a && b2 === 0x80) return 3;
    if (b0 === 0xe2 && b1 === 0x80 && ((b2 >= 0x80 && b2 <= 0x8a) || b2 === 0xa8 || b2 === 0xa9 || b2 === 0xaf)) {
      return 3;
    }
    if (b0 === 0xe2 && b1 === 0x81 && b2 === 0x9f) return 3;
    if (b0 === 0xe3 && b1 === 0x80 && b2 === 0x80) return 3;
  }
  return 0;
}

/** Match all 25 Go `unicode.IsSpace` (`White_Space`) UTF-8 sequences ending at `end`, returning byte length or 0. */
function matchGoSpaceBackward(buf: Uint8Array, start: number, end: number): number {
  if (end <= start) return 0;
  const last = buf[end - 1]!;
  if (last === 0x20 || (last >= 0x09 && last <= 0x0d)) return 1;
  if (end - 2 >= start && buf[end - 2] === 0xc2 && (last === 0x85 || last === 0xa0)) return 2;
  if (end - 3 >= start) {
    const b0 = buf[end - 3]!;
    const b1 = buf[end - 2]!;
    if (b0 === 0xe1 && b1 === 0x9a && last === 0x80) return 3;
    if (b0 === 0xe2 && b1 === 0x80 && ((last >= 0x80 && last <= 0x8a) || last === 0xa8 || last === 0xa9 || last === 0xaf)) {
      return 3;
    }
    if (b0 === 0xe2 && b1 === 0x81 && last === 0x9f) return 3;
    if (b0 === 0xe3 && b1 === 0x80 && last === 0x80) return 3;
  }
  return 0;
}

function bytesEqualAscii(bytes: Uint8Array, ascii: string): boolean {
  if (bytes.length !== ascii.length) return false;
  for (let i = 0; i < ascii.length; i++) {
    if (bytes[i] !== ascii.charCodeAt(i)) return false;
  }
  return true;
}

function decodeAsciiBytes(bytes: Uint8Array): string | null {
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i]!;
    if (b === 0 || b > 0x7f) return null;
    out += String.fromCharCode(b);
  }
  return out;
}

function isAsciiWordByte(b: number): boolean {
  return (b >= 0x30 && b <= 0x39) || (b >= 0x41 && b <= 0x5a) || (b >= 0x61 && b <= 0x7a) || b === 0x5f;
}

/** Determine whether a bounded buffer matches a Git LFS v1 pointer accepted by upstream `git-lfs/lfs/pointer.go`. */
export function isGitLfsPointerBuffer(buf: Uint8Array): boolean {
  if (buf.length === 0 || buf.length > MAX_LFS_POINTER_BYTES) return false;

  // Match Go `bytes.TrimSpace` directly on raw bytes (stopping at invalid UTF-8 or non-space bytes).
  let start = 0;
  let end = buf.length;
  while (start < end) {
    const step = matchGoSpaceForward(buf, start, end);
    if (step === 0) break;
    start += step;
  }
  while (end > start) {
    const step = matchGoSpaceBackward(buf, start, end);
    if (step === 0) break;
    end -= step;
  }
  if (start >= end) return false;

  const trimmed = buf.subarray(start, end);
  const kvps: Partial<Record<(typeof LFS_POINTER_KEYS)[number], string>> = {};
  const exts = new Map<string, { priority: number; valBytes: Uint8Array }>();
  let keyIdx = 0;

  // Match Go `bufio.ScanLines`: split on raw 0x0a, drop a single trailing 0x0d, skip empty lines.
  let lineStart = 0;
  while (lineStart < trimmed.length) {
    const nl = trimmed.indexOf(0x0a, lineStart);
    let lineEnd = nl === -1 ? trimmed.length : nl;
    const nextStart = nl === -1 ? trimmed.length : nl + 1;
    if (lineEnd > lineStart && trimmed[lineEnd - 1] === 0x0d) {
      lineEnd -= 1;
    }
    const curStart = lineStart;
    lineStart = nextStart;
    if (lineEnd === curStart) continue;

    const line = trimmed.subarray(curStart, lineEnd);
    const sp = line.indexOf(0x20);
    if (sp === -1) return false;
    if (keyIdx >= LFS_POINTER_KEYS.length) return false;

    const keyBytes = line.subarray(0, sp);
    const valBytes = line.subarray(sp + 1);
    const expected = LFS_POINTER_KEYS[keyIdx]!;

    if (bytesEqualAscii(keyBytes, expected)) {
      const valAscii = decodeAsciiBytes(valBytes);
      if (valAscii === null) return false;
      kvps[expected] = valAscii;
      keyIdx += 1;
      continue;
    }

    // Match Go `extRE = \Aext-\d{1}-\w+` on raw key bytes; suffix bytes after `\w+` may be arbitrary bytes.
    if (
      keyBytes.length < 7 ||
      keyBytes[0] !== 0x65 ||
      keyBytes[1] !== 0x78 ||
      keyBytes[2] !== 0x74 ||
      keyBytes[3] !== 0x2d ||
      keyBytes[4]! < 0x30 ||
      keyBytes[4]! > 0x39 ||
      keyBytes[5] !== 0x2d ||
      !isAsciiWordByte(keyBytes[6]!)
    ) {
      return false;
    }
    const rawKey = Buffer.from(keyBytes).toString("latin1");
    exts.set(rawKey, { priority: keyBytes[4]! - 0x30, valBytes });
  }

  if (keyIdx !== LFS_POINTER_KEYS.length) return false;
  if (!LFS_POINTER_VERSION_URLS.has(kvps.version!)) return false;
  if (!LFS_OID_VALUE_RE.test(kvps.oid!)) return false;

  // Match Go `strconv.ParseInt(size, 10, 64)` with `size >= 0` (accepts `-0`, `-00`, `+0`, `+42`, up to MaxInt64).
  const sizeStr = kvps.size!;
  if (!/^[+-]?\d+$/u.test(sizeStr)) return false;
  const neg = sizeStr.startsWith("-");
  const digits = neg || sizeStr.startsWith("+") ? sizeStr.slice(1) : sizeStr;
  const sizeVal = BigInt(digits);
  if (neg ? sizeVal !== 0n : sizeVal > MAX_LFS_SIZE_INT64) return false;

  const seenPriorities = new Set<number>();
  for (const { priority, valBytes } of exts.values()) {
    const valAscii = decodeAsciiBytes(valBytes);
    if (valAscii === null || !LFS_OID_VALUE_RE.test(valAscii)) return false;
    if (seenPriorities.has(priority)) return false;
    seenPriorities.add(priority);
  }
  return true;
}

async function readBoundedFileBytes(fh: Awaited<ReturnType<typeof open>>, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  const buf = Buffer.allocUnsafe(16 * 1024);
  while (total < maxBytes) {
    const toRead = Math.min(buf.length, maxBytes - total);
    const { bytesRead } = await fh.read(buf, 0, toRead, null);
    if (bytesRead === 0) break;
    chunks.push(Buffer.from(buf.subarray(0, bytesRead)));
    total += bytesRead;
  }
  return Buffer.concat(chunks);
}

async function readRegularFilePrefixNoFollow(
  filePath: string,
  maxBytes: number,
): Promise<{ exists: boolean; isSymlink: boolean; oversized: boolean; buf: Buffer | null; error?: boolean }> {
  let st: Awaited<ReturnType<typeof lstat>>;
  try {
    st = await lstat(filePath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return { exists: false, isSymlink: false, oversized: false, buf: null };
    }
    return { exists: true, isSymlink: false, oversized: false, buf: null, error: true };
  }
  if (st.isSymbolicLink()) {
    return { exists: true, isSymlink: true, oversized: false, buf: null };
  }
  if (!st.isFile()) {
    return { exists: true, isSymlink: false, oversized: false, buf: null, error: true };
  }
  if (st.size > maxBytes) {
    return { exists: true, isSymlink: false, oversized: true, buf: null };
  }
  let fh: Awaited<ReturnType<typeof open>> | null = null;
  try {
    fh = await open(filePath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | (fsConstants.O_NONBLOCK ?? 0));
    const fStat = await fh.stat();
    if (!fStat.isFile()) {
      return { exists: true, isSymlink: false, oversized: false, buf: null, error: true };
    }
    if (fStat.size > maxBytes) {
      return { exists: true, isSymlink: false, oversized: true, buf: null };
    }
    const content = await readBoundedFileBytes(fh, maxBytes + 1);
    if (content.length > maxBytes) {
      return { exists: true, isSymlink: false, oversized: true, buf: null };
    }
    return { exists: true, isSymlink: false, oversized: false, buf: content };
  } catch {
    return { exists: true, isSymlink: false, oversized: false, buf: null, error: true };
  } finally {
    if (fh) {
      await fh.close().catch(() => undefined);
    }
  }
}

async function verifyTargetBranchEndpointNotRewritten(
  topRoot: string,
  gitDir: string,
  commonDir: string,
  targetBranch: string,
  endpointUrl: string,
  envs: EffectiveGitEnvs,
  baseEntries: readonly ValidatedConfigEntry[],
): Promise<
  { ok: true; entries: ValidatedConfigEntry[]; hookListSupported: boolean } | { ok: false; errorCode: PublishErrorCode; reason: string }
> {
  let scratchDir: string | null = null;
  try {
    scratchDir = await mkdtemp(join(tmpdir(), "ship-branch-url-"));
    await writeFile(join(scratchDir, "commondir"), `${commonDir}\n`, "utf8");
    const wtConfigSrc = join(gitDir, "config.worktree");
    if (pathEntryExistsNoFollow(wtConfigSrc)) {
      const st = await lstat(wtConfigSrc);
      if (!st.isFile()) {
        return {
          ok: false,
          errorCode: "remote_mismatch",
          reason: "Refusing non-regular config.worktree while checking branch URL rules.",
        };
      }
      await copyFile(wtConfigSrc, join(scratchDir, "config.worktree"));
    }

    const isReftable =
      baseEntries.some(
        (e) => e.key.toLowerCase() === "extensions.refstorage" && e.value?.toLowerCase() === "reftable",
      ) || pathEntryExistsNoFollow(join(commonDir, "reftable"));
    if (isReftable) {
      await writeFile(join(scratchDir, "HEAD"), "ref: refs/heads/.invalid\n", "utf8");
      await mkdir(join(scratchDir, "reftable"));
      await writeFile(join(scratchDir, "reftable", "tables.list"), "", "utf8");
      const symRes = await runProcess(
        "git",
        [
          ...SAFE_GIT_FLAGS,
          "--git-dir",
          scratchDir,
          "symbolic-ref",
          "--no-recurse",
          "HEAD",
          `refs/heads/${targetBranch}`,
        ],
        { cwd: topRoot, env: envs.childEnv, timeoutMs: GIT_TIMEOUT_MS },
      );
      if (symRes.errorCode !== undefined || symRes.code !== 0) {
        return {
          ok: false,
          errorCode: "remote_mismatch",
          reason: "Failed to verify branch-conditional Git configuration.",
        };
      }
    } else {
      await writeFile(join(scratchDir, "HEAD"), `ref: refs/heads/${targetBranch}\n`, "utf8");
    }

    const endpointRes = await readAndValidateEndpointConfig(topRoot, endpointUrl, envs, scratchDir);
    if (!endpointRes.ok) {
      return {
        ok: false,
        errorCode: "remote_mismatch",
        reason: "Git URL rewrite rule modifies verified push endpoint on target branch.",
      };
    }

    if (hasGitDirInclude(endpointRes.entries) || hasRelativeWorktreeInclude(endpointRes.entries)) {
      return {
        ok: false,
        errorCode: "mutation_failed",
        reason: "Unsupported conditional Git configuration include with active onbranch rules.",
      };
    }

    const hookListRes = await checkGitHookListNoActivePrePush(topRoot, envs, scratchDir);
    if (!hookListRes.ok) {
      return hookListRes;
    }

    return { ok: true, entries: endpointRes.entries, hookListSupported: hookListRes.supported };
  } catch {
    return {
      ok: false,
      errorCode: "mutation_failed",
      reason: "Failed to prepare branch-conditional Git configuration probe.",
    };
  } finally {
    if (scratchDir !== null) {
      await rm(scratchDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}

async function checkPathsFilterAttrNotLfs(
  topRoot: string,
  paths: readonly string[],
  envs: EffectiveGitEnvs,
  extraArgs: readonly string[],
): Promise<{ ok: true } | { ok: false; errorCode: PublishErrorCode; reason: string }> {
  const uniquePaths = [...new Set(paths)].filter((p) => p.length > 0 && !p.includes("\0"));
  if (uniquePaths.length === 0) {
    return { ok: true };
  }
  const res = await runProcess(
    "git",
    [...SAFE_GIT_FLAGS, "-C", topRoot, "check-attr", ...extraArgs, "--stdin", "-z", "filter"],
    {
      cwd: topRoot,
      env: envs.childEnv,
      stdin: `${uniquePaths.join("\0")}\0`,
      binary: true,
      maxBuffer: DIFF_SCAN_MAX_BUFFER,
      timeoutMs: GIT_TIMEOUT_MS,
    },
  );
  if (res.errorCode !== undefined || res.code !== 0) {
    return {
      ok: false,
      errorCode: "mutation_failed",
      reason: "Failed to inspect Git filter attributes for publish paths.",
    };
  }
  const buf = res.stdoutBuffer ?? Buffer.alloc(0);
  if (buf.length > 0 && buf[buf.length - 1] !== 0) {
    return {
      ok: false,
      errorCode: "mutation_failed",
      reason: "Malformed Git check-attr output while verifying LFS filters.",
    };
  }
  const tokens: string[] = [];
  let start = 0;
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] !== 0) continue;
    const decoded = decodeStrictUtf8NoNul(buf.subarray(start, i));
    if (decoded === null) {
      return {
        ok: false,
        errorCode: "mutation_failed",
        reason: "Invalid UTF-8 while verifying Git filter attributes.",
      };
    }
    tokens.push(decoded);
    start = i + 1;
  }
  if (tokens.length % 3 !== 0) {
    return {
      ok: false,
      errorCode: "mutation_failed",
      reason: "Malformed record while verifying Git filter attributes.",
    };
  }
  for (let i = 0; i + 2 < tokens.length; i += 3) {
    if (tokens[i + 1] === "filter" && tokens[i + 2]!.toLowerCase() === "lfs") {
      return {
        ok: false,
        errorCode: "mutation_failed",
        reason: "Git LFS filter attribute detected on publish path; isolated publish transport does not support Git LFS.",
      };
    }
  }
  return { ok: true };
}

function parseCatFileBatchPointerBlobs(
  buf: Buffer,
  expectedOids: readonly string[],
): { ok: true; blobs: Buffer[] } | { ok: false } {
  const blobs: Buffer[] = [];
  let offset = 0;
  for (const expectedOid of expectedOids) {
    const nl = buf.indexOf(0x0a, offset);
    if (nl === -1) return { ok: false };
    const header = buf.subarray(offset, nl).toString("utf8");
    const match = /^([0-9a-f]+) blob (\d+)$/u.exec(header);
    if (!match || match[1] !== expectedOid) {
      return { ok: false };
    }
    const size = Number.parseInt(match[2]!, 10);
    if (!Number.isSafeInteger(size) || size <= 0 || size > MAX_LFS_POINTER_BYTES) {
      return { ok: false };
    }
    const contentStart = nl + 1;
    const contentEnd = contentStart + size;
    if (contentEnd >= buf.length || buf[contentEnd] !== 0x0a) {
      return { ok: false };
    }
    blobs.push(buf.subarray(contentStart, contentEnd));
    offset = contentEnd + 1;
  }
  if (offset !== buf.length || blobs.length !== expectedOids.length) {
    return { ok: false };
  }
  return { ok: true, blobs };
}

async function scanObjectOidsForLfsPointers(
  topRoot: string,
  objOids: readonly string[],
  envs: EffectiveGitEnvs,
): Promise<{ ok: true } | { ok: false; errorCode: PublishErrorCode; reason: string }> {
  if (objOids.length === 0) {
    return { ok: true };
  }
  if (objOids.length > MAX_OUTGOING_LFS_BLOBS) {
    return {
      ok: false,
      errorCode: "mutation_failed",
      reason: "Outgoing object count exceeds bounded LFS pointer scan limit.",
    };
  }
  for (const oid of objOids) {
    if (!OID_RE.test(oid)) {
      return { ok: false, errorCode: "mutation_failed", reason: "Malformed object OID while scanning for LFS pointers." };
    }
  }

  const batchCheckRes = await runProcess(
    "git",
    [...SAFE_GIT_FLAGS, "-C", topRoot, "cat-file", "--batch-check=%(objectname) %(objecttype) %(objectsize)"],
    {
      cwd: topRoot,
      env: envs.childEnv,
      stdin: `${objOids.join("\n")}\n`,
      maxBuffer: DIFF_SCAN_MAX_BUFFER,
      timeoutMs: GIT_TIMEOUT_MS,
    },
  );
  if (isTimeoutErrorCode(batchCheckRes.errorCode)) {
    return { ok: false, errorCode: "timeout", reason: "Timed out scanning Git blobs for LFS pointers." };
  }
  if (batchCheckRes.errorCode !== undefined || batchCheckRes.code !== 0) {
    return { ok: false, errorCode: "mutation_failed", reason: "Failed to inspect outgoing blob sizes for LFS pointer scan." };
  }
  const lines = batchCheckRes.stdout.split(/\r?\n/u).filter(Boolean);
  if (lines.length !== objOids.length) {
    return { ok: false, errorCode: "mutation_failed", reason: "Unexpected cat-file --batch-check line count for LFS scan." };
  }
  const smallBlobOids: string[] = [];
  for (let i = 0; i < objOids.length; i++) {
    const match = /^([0-9a-f]+) (blob|commit|tree|tag|missing) (\d+)$/u.exec(lines[i]!);
    if (!match || match[1] !== objOids[i] || match[2] === "missing") {
      return { ok: false, errorCode: "mutation_failed", reason: "Missing or malformed Git object during LFS pointer scan." };
    }
    const sz = Number.parseInt(match[3]!, 10);
    if (!Number.isSafeInteger(sz) || sz < 0) {
      return { ok: false, errorCode: "mutation_failed", reason: "Invalid Git object size during LFS pointer scan." };
    }
    if (match[2] === "blob" && sz > 0 && sz <= MAX_LFS_POINTER_BYTES) {
      smallBlobOids.push(match[1]);
    }
  }

  if (smallBlobOids.length > 0) {
    const batchRes = await runProcess(
      "git",
      [...SAFE_GIT_FLAGS, "-C", topRoot, "cat-file", "--batch"],
      {
        cwd: topRoot,
        env: envs.childEnv,
        stdin: `${smallBlobOids.join("\n")}\n`,
        binary: true,
        maxBuffer: smallBlobOids.length * (MAX_LFS_POINTER_BYTES + 128),
        timeoutMs: GIT_TIMEOUT_MS,
      },
    );
    if (isTimeoutErrorCode(batchRes.errorCode)) {
      return { ok: false, errorCode: "timeout", reason: "Timed out scanning Git blobs for LFS pointers." };
    }
    if (batchRes.errorCode !== undefined || batchRes.code !== 0) {
      return { ok: false, errorCode: "mutation_failed", reason: "Failed to read outgoing blobs during LFS pointer scan." };
    }
    const parsed = parseCatFileBatchPointerBlobs(batchRes.stdoutBuffer ?? Buffer.alloc(0), smallBlobOids);
    if (!parsed.ok) {
      return { ok: false, errorCode: "mutation_failed", reason: "Malformed cat-file --batch output during LFS pointer scan." };
    }
    for (const blobBuf of parsed.blobs) {
      if (isGitLfsPointerBuffer(blobBuf)) {
        return {
          ok: false,
          errorCode: "mutation_failed",
          reason: "Git LFS pointer blob detected; isolated publish transport does not support Git LFS.",
        };
      }
    }
  }
  return { ok: true };
}

async function verifyCandidateTreeNoLfsPointers(
  topRoot: string,
  expectedHeadSha: string,
  candidateTreeOid: string,
  envs: EffectiveGitEnvs,
): Promise<{ ok: true } | { ok: false; errorCode: PublishErrorCode; reason: string }> {
  const diffRes = await runProcess(
    "git",
    [
      ...SAFE_GIT_FLAGS,
      "-C",
      topRoot,
      "diff-tree",
      "-r",
      "--raw",
      "--no-renames",
      "-z",
      "--end-of-options",
      expectedHeadSha,
      candidateTreeOid,
    ],
    {
      cwd: topRoot,
      env: envs.childEnv,
      binary: true,
      maxBuffer: DIFF_SCAN_MAX_BUFFER,
      timeoutMs: GIT_TIMEOUT_MS,
    },
  );
  if (isTimeoutErrorCode(diffRes.errorCode)) {
    return { ok: false, errorCode: "timeout", reason: "Timed out inspecting candidate tree blobs for LFS pointers." };
  }
  if (diffRes.errorCode !== undefined || diffRes.code !== 0) {
    return { ok: false, errorCode: "mutation_failed", reason: "Failed to inspect candidate tree blobs for LFS pointers." };
  }
  const buf = diffRes.stdoutBuffer ?? Buffer.alloc(0);
  if (buf.length === 0) {
    return { ok: true };
  }
  if (buf[buf.length - 1] !== 0) {
    return { ok: false, errorCode: "mutation_failed", reason: "Malformed candidate diff output during LFS pointer scan." };
  }
  const tokens: Buffer[] = [];
  let start = 0;
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] !== 0) continue;
    tokens.push(buf.subarray(start, i));
    start = i + 1;
  }
  if (tokens.length % 2 !== 0) {
    return { ok: false, errorCode: "mutation_failed", reason: "Malformed candidate diff record during LFS pointer scan." };
  }
  const blobOids = new Set<string>();
  for (let i = 0; i < tokens.length; i += 2) {
    const meta = decodeStrictUtf8NoNul(tokens[i]!);
    const relPath = decodeStrictUtf8NoNul(tokens[i + 1]!);
    if (meta === null || relPath === null || relPath.length === 0) {
      return { ok: false, errorCode: "mutation_failed", reason: "Non-UTF-8 or malformed entry in candidate tree diff." };
    }
    const match = /^:\d{6} (\d{6}) ([0-9a-f]+) ([0-9a-f]+) [A-Z]\d*$/u.exec(meta);
    if (!match) {
      return { ok: false, errorCode: "mutation_failed", reason: "Unexpected diff metadata during candidate LFS pointer scan." };
    }
    const newMode = match[1]!;
    const newOid = match[3]!;
    if ((newMode === "100644" || newMode === "100755") && !/^0+$/u.test(newOid)) {
      if (!OID_RE.test(newOid)) {
        return { ok: false, errorCode: "mutation_failed", reason: "Malformed blob OID in candidate tree diff." };
      }
      blobOids.add(newOid);
    }
  }
  return scanObjectOidsForLfsPointers(topRoot, [...blobOids], envs);
}

async function verifyNoOutgoingLfsObjectsOrPointers(opts: {
  topRoot: string;
  expectedBaseSha: string;
  expectedHeadSha: string;
  filesToStage: readonly string[];
  envs: EffectiveGitEnvs;
}): Promise<{ ok: true } | { ok: false; errorCode: PublishErrorCode; reason: string }> {
  const stagedAndCommittedPaths = new Set<string>(opts.filesToStage);

  if (opts.expectedBaseSha !== opts.expectedHeadSha) {
    const logPathsRes = await runProcess(
      "git",
      [
        ...SAFE_GIT_FLAGS,
        "-c",
        "log.diffMerges=separate",
        "-C",
        opts.topRoot,
        "log",
        "-z",
        "--diff-merges=separate",
        "--root",
        "--no-renames",
        "--name-only",
        "--format=",
        "--end-of-options",
        `${opts.expectedBaseSha}..${opts.expectedHeadSha}`,
      ],
      { cwd: opts.topRoot, env: opts.envs.childEnv, binary: true, maxBuffer: DIFF_SCAN_MAX_BUFFER, timeoutMs: GIT_TIMEOUT_MS },
    );
    if (logPathsRes.errorCode !== undefined || logPathsRes.code !== 0) {
      return { ok: false, errorCode: "mutation_failed", reason: "Failed to inspect outgoing commit paths for LFS verification." };
    }
    const logBuf = logPathsRes.stdoutBuffer ?? Buffer.alloc(0);
    if (logBuf.length > 0 && logBuf[logBuf.length - 1] !== 0) {
      return {
        ok: false,
        errorCode: "mutation_failed",
        reason: "Malformed commit path output during LFS verification.",
      };
    }
    const decodedPaths = decodeStrictUtf8NulPaths(logBuf);
    if (!decodedPaths.ok) {
      return {
        ok: false,
        errorCode: "mutation_failed",
        reason: "Repository contains non-UTF-8 paths in outgoing commits.",
      };
    }
    for (const p of decodedPaths.paths) {
      stagedAndCommittedPaths.add(p);
    }

    const revBlobsRes = await runProcess(
      "git",
      [
        ...SAFE_GIT_FLAGS,
        "-C",
        opts.topRoot,
        "rev-list",
        "--objects",
        "--no-object-names",
        "--filter=object:type=blob",
        "--end-of-options",
        `${opts.expectedBaseSha}..${opts.expectedHeadSha}`,
      ],
      { cwd: opts.topRoot, env: opts.envs.childEnv, maxBuffer: DIFF_SCAN_MAX_BUFFER, timeoutMs: GIT_TIMEOUT_MS },
    );
    if (revBlobsRes.errorCode !== undefined || revBlobsRes.code !== 0) {
      return { ok: false, errorCode: "mutation_failed", reason: "Failed to enumerate outgoing objects for LFS pointer scan." };
    }
    const objOids = revBlobsRes.stdout.split(/\r?\n/u).filter(Boolean);
    const pointerScanRes = await scanObjectOidsForLfsPointers(opts.topRoot, objOids, opts.envs);
    if (!pointerScanRes.ok) return pointerScanRes;
  }

  // Check worktree, index, and HEAD tree attributes across all touched paths.
  const allPaths = [...stagedAndCommittedPaths];
  for (const extraArgs of [[], ["--cached"], [`--source=${opts.expectedHeadSha}`]] as const) {
    const attrCheck = await checkPathsFilterAttrNotLfs(opts.topRoot, allPaths, opts.envs, extraArgs);
    if (!attrCheck.ok) return attrCheck;
  }

  return { ok: true };
}

async function verifyNoLfsStaticAndHooks(opts: {
  topRoot: string;
  commonDir: string;
  envs: EffectiveGitEnvs;
  baseEntries: readonly ValidatedConfigEntry[];
  branchEntries: readonly ValidatedConfigEntry[] | null;
  branchHookListSupported: boolean;
}): Promise<{ ok: true } | { ok: false; errorCode: PublishErrorCode; reason: string }> {
  if (pathEntryExistsNoFollow(join(opts.commonDir, "lfs"))) {
    return {
      ok: false,
      errorCode: "mutation_failed",
      reason: "Git LFS repositories are not supported by isolated publish transport.",
    };
  }

  for (const entries of opts.branchEntries ? [opts.baseEntries, opts.branchEntries] : [opts.baseEntries]) {
    for (const entry of entries) {
      if (entry.scope !== "local" && entry.scope !== "worktree") continue;
      const keyLower = entry.key.toLowerCase();
      if (keyLower.startsWith("lfs.") || keyLower.startsWith("filter.lfs.")) {
        return {
          ok: false,
          errorCode: "mutation_failed",
          reason: "Git LFS config is not supported by isolated publish transport.",
        };
      }
    }
  }

  for (const attrPath of [join(opts.topRoot, ".gitattributes"), join(opts.commonDir, "info", "attributes")]) {
    const attrRead = await readRegularFilePrefixNoFollow(attrPath, MAX_ATTRIBUTE_SCAN_BYTES);
    if (attrRead.error || attrRead.oversized || attrRead.isSymlink) {
      return {
        ok: false,
        errorCode: "mutation_failed",
        reason: "Failed to inspect Git attributes file for LFS filters.",
      };
    }
    if (attrRead.buf !== null && hasActiveLfsFilterAttribute(attrRead.buf.toString("utf8"))) {
      return {
        ok: false,
        errorCode: "mutation_failed",
        reason: "Git LFS attributes are not supported by isolated publish transport.",
      };
    }
  }

  const baseHookListRes = await checkGitHookListNoActivePrePush(opts.topRoot, opts.envs);
  if (!baseHookListRes.ok) {
    return baseHookListRes;
  }

  if (
    hasAmbiguousDisabledPrefixHook(opts.baseEntries) ||
    (opts.branchEntries !== null && hasAmbiguousDisabledPrefixHook(opts.branchEntries))
  ) {
    return {
      ok: false,
      errorCode: "mutation_failed",
      reason: "Ambiguous configured Git pre-push hook name detected; isolated publish refuses to bypass or execute checkout hooks.",
    };
  }

  if (
    (!baseHookListRes.supported && hasConfiguredPrePushHook(opts.baseEntries)) ||
    (opts.branchEntries !== null && !opts.branchHookListSupported && hasConfiguredPrePushHook(opts.branchEntries))
  ) {
    return {
      ok: false,
      errorCode: "mutation_failed",
      reason:
        "Configured Git pre-push hook (hook.<name>.event=pre-push) detected; isolated publish refuses to bypass or execute checkout hooks.",
    };
  }

  if (opts.branchEntries !== null) {
    const baseHooksPath = getLastConfigValue(opts.baseEntries, "core.hookspath");
    const branchHooksPath = getLastConfigValue(opts.branchEntries, "core.hookspath");
    if (baseHooksPath !== branchHooksPath) {
      return {
        ok: false,
        errorCode: "pin_drift",
        reason: "Branch-conditional core.hooksPath differs from pinned checkout hooks.",
      };
    }
  }

  const hooksDirRes = await runProcess(
    "git",
    [...SAFE_GIT_FLAGS, "-C", opts.topRoot, "rev-parse", "--path-format=absolute", "--git-path", "hooks"],
    { cwd: opts.topRoot, env: opts.envs.childEnv, timeoutMs: GIT_TIMEOUT_MS },
  );
  const hooksDir = stripGitOutputLineDelimiter(hooksDirRes.stdout);
  if (hooksDirRes.errorCode !== undefined || hooksDirRes.code !== 0 || hooksDir === "") {
    return { ok: false, errorCode: "mutation_failed", reason: "Failed to resolve checkout Git hooks directory." };
  }

  const prePushPath = join(hooksDir, "pre-push");
  let prePushStat: Awaited<ReturnType<typeof stat>>;
  try {
    prePushStat = await stat(prePushPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      try {
        await lstat(prePushPath);
        return {
          ok: false,
          errorCode: "mutation_failed",
          reason: "Failed to inspect checkout pre-push hook.",
        };
      } catch (lstatErr) {
        const lstatCode = (lstatErr as NodeJS.ErrnoException).code;
        if (lstatCode === "ENOENT" || lstatCode === "ENOTDIR") {
          return { ok: true };
        }
        return { ok: false, errorCode: "mutation_failed", reason: "Failed to inspect checkout pre-push hook." };
      }
    }
    return { ok: false, errorCode: "mutation_failed", reason: "Failed to inspect checkout pre-push hook." };
  }

  if (prePushStat.isDirectory()) {
    return { ok: true };
  }
  if (!prePushStat.isFile()) {
    return {
      ok: false,
      errorCode: "mutation_failed",
      reason: "Failed to inspect checkout pre-push hook.",
    };
  }
  const executable = await access(prePushPath, fsConstants.X_OK).then(
    () => true,
    () => false,
  );
  if (executable) {
    return {
      ok: false,
      errorCode: "mutation_failed",
      reason: "Active checkout pre-push hook detected; isolated publish refuses to bypass or execute checkout hooks.",
    };
  }
  return { ok: true };
}

async function validateEndpointConfigAndStaticGuards(opts: {
  topRoot: string;
  gitDir: string;
  commonDir: string;
  endpointUrl: string;
  envs: EffectiveGitEnvs;
  targetBranchForOnBranchCheck: string | null;
}): Promise<
  { ok: true; entries: ValidatedConfigEntry[] } | { ok: false; errorCode: PublishErrorCode; reason: string }
> {
  const validated = await readAndValidateEndpointConfig(opts.topRoot, opts.endpointUrl, opts.envs);
  if (!validated.ok) {
    return { ok: false, errorCode: "remote_mismatch", reason: "Failed to validate effective Git endpoint configuration." };
  }

  let branchEntries: readonly ValidatedConfigEntry[] | null = null;
  let branchHookListSupported = false;
  if (opts.targetBranchForOnBranchCheck !== null && hasOnBranchInclude(validated.entries)) {
    if (hasGitDirInclude(validated.entries) || hasRelativeWorktreeInclude(validated.entries)) {
      return {
        ok: false,
        errorCode: "mutation_failed",
        reason: "Unsupported conditional Git configuration include with active onbranch rules.",
      };
    }
    const branchCheck = await verifyTargetBranchEndpointNotRewritten(
      opts.topRoot,
      opts.gitDir,
      opts.commonDir,
      opts.targetBranchForOnBranchCheck,
      opts.endpointUrl,
      opts.envs,
      validated.entries,
    );
    if (!branchCheck.ok) {
      return branchCheck;
    }
    branchEntries = branchCheck.entries;
    branchHookListSupported = branchCheck.hookListSupported;
  }

  const precheckRes = await verifyNoLfsStaticAndHooks({
    topRoot: opts.topRoot,
    commonDir: opts.commonDir,
    envs: opts.envs,
    baseEntries: validated.entries,
    branchEntries,
    branchHookListSupported,
  });
  if (!precheckRes.ok) return precheckRes;

  return { ok: true, entries: validated.entries };
}

const EXPLICIT_GIT_PUSH_REJECTION_PATTERNS = [
  /\[(?:remote\s+)?rejected\]/iu,
  /\bdoes not support --atomic push\b/iu,
  /\b(?:pre-receive|update|pre-push)\s+hook\s+declined\b/iu,
  /\bhook\s+declined\b/iu,
  /\bprotected branch hook declined\b/iu,
  /\bpush declined due to repository rule violations\b/iu,
  /\bGH0\d\d:/u,
  /\bThe following submodule paths contain changes that can\b/iu,
  /\b(?:Authentication failed|Permission to .+ denied|Repository not found|could not read Username|terminal prompts disabled|HTTP Basic: Access denied|403 Forbidden|401 Unauthorized)\b/iu,
] as const;

const AMBIGUOUS_REMOTE_FAILURE_RE = /(?:\[remote failure\]|remote failed to report status)/iu;

function hasPorcelainUpToDateLine(stdout: string, targetBranch: string): boolean {
  const refSuffix = `:refs/heads/${targetBranch}\t`;
  return stdout.split(/\r?\n/u).some((line) => line.startsWith("=\t") && line.includes(refSuffix));
}

function isExplicitGitPushRejection(pushRes: ExecResult, targetBranch: string, baseBranch: string): boolean {
  if (AMBIGUOUS_REMOTE_FAILURE_RE.test(pushRes.stdout) || AMBIGUOUS_REMOTE_FAILURE_RE.test(pushRes.stderr)) {
    return false;
  }
  const targetRefSuffix = `:refs/heads/${targetBranch}`;
  const baseRefSuffix = `:refs/heads/${baseBranch}`;
  for (const line of pushRes.stdout.split(/\r?\n/u)) {
    if (!line.startsWith("!\t")) continue;
    const parts = line.split("\t");
    const refPart = parts[1] ?? "";
    const statusPart = parts[2] ?? "";
    if (!refPart.endsWith(targetRefSuffix) && !refPart.endsWith(baseRefSuffix)) continue;
    if (statusPart.startsWith("[rejected]") || statusPart.startsWith("[remote rejected]")) {
      return true;
    }
  }
  return EXPLICIT_GIT_PUSH_REJECTION_PATTERNS.some((re) => re.test(pushRes.stderr));
}

const EXPLICIT_PR_CREATE_REJECTION_PATTERNS = [
  /\bHTTP\s+4(?:0[0134]|22)\b/iu,
  /\bGraphQL:/iu,
  /\ba pull request for branch .+ already exists\b/iu,
  /\bNo commits between\b/iu,
  /\bhead sha can't be blank\b/iu,
  /\bmust first push the current branch\b/iu,
  /\bValidation Failed\b/iu,
  /\b(?:not logged into|authentication failed|Bad credentials|HTTP\s+401|HTTP\s+403|Resource not accessible by integration)\b/iu,
] as const;

const AUTH_ONLY_PR_CREATE_REJECTION_RE =
  /\b(?:not logged into|authentication failed|Bad credentials|HTTP\s+401|HTTP\s+403|Resource not accessible by integration)\b/iu;

const NO_PULL_REQUEST_FOUND_RE = /(?:\bno pull requests? found\b|\bcould not find any pull requests?\b|\bHTTP\s+404\b)/iu;

function isExplicitPrCreateRejection(res: ExecResult): boolean {
  const combined = `${res.stderr}\n${res.stdout}`;
  return EXPLICIT_PR_CREATE_REJECTION_PATTERNS.some((re) => re.test(combined));
}

function isAuthOnlyPrCreateRejection(res: ExecResult): boolean {
  return AUTH_ONLY_PR_CREATE_REJECTION_RE.test(`${res.stderr}\n${res.stdout}`);
}

function isNoPullRequestFoundError(res: ExecResult): boolean {
  return NO_PULL_REQUEST_FOUND_RE.test(`${res.stderr}\n${res.stdout}`);
}

const PR_VIEW_JSON_FIELDS = "number,url,state,headRefName,baseRefName,headRefOid,isCrossRepository";

/** Validate `gh pr view` JSON strictly against expected repo slug, OPEN state, head/base refs, and head OID. */
export function parseVerifiedPrView(
  stdout: string,
  repoSlug: string,
  expectedHeadBranch: string,
  expectedBaseBranch: string,
  targetOid: string,
): { ok: true; prNumber: number; canonicalUrl: string; headRefOid: string } | { ok: false; error: string } {
  let raw: unknown;
  try {
    raw = JSON.parse(stdout) as unknown;
  } catch {
    return { ok: false, error: "gh pr view returned invalid JSON." };
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { ok: false, error: "gh pr view returned malformed PR metadata." };
  }
  const viewed = raw as {
    number?: unknown;
    url?: unknown;
    state?: unknown;
    headRefName?: unknown;
    baseRefName?: unknown;
    headRefOid?: unknown;
    isCrossRepository?: unknown;
  };
  const urlCheck =
    typeof viewed.number === "number" && Number.isSafeInteger(viewed.number) && viewed.number > 0
      ? validateAndCanonicalizePrUrl(viewed.url, repoSlug, viewed.number)
      : { ok: false as const };
  const headOidValid =
    typeof viewed.headRefOid === "string" &&
    OID_RE.test(viewed.headRefOid) &&
    viewed.headRefOid === targetOid;
  const openState = typeof viewed.state === "string" && viewed.state.toUpperCase() === "OPEN";
  const branchesMatch =
    viewed.headRefName === expectedHeadBranch &&
    viewed.baseRefName === expectedBaseBranch &&
    viewed.isCrossRepository === false;
  if (!urlCheck.ok || !headOidValid || !openState || !branchesMatch) {
    return { ok: false, error: "gh pr view returned mismatched or malformed PR metadata." };
  }
  return {
    ok: true,
    prNumber: viewed.number as number,
    canonicalUrl: urlCheck.canonicalUrl,
    headRefOid: viewed.headRefOid as string,
  };
}

function parseCreatedPrUrlFromStdout(stdout: string, repoSlug: string): string | null {
  for (const tok of stdout.split(/\s+/u)) {
    if (!tok) continue;
    const res = validateAndCanonicalizePrUrl(tok, repoSlug, null);
    if (res.ok) return res.canonicalUrl;
  }
  return null;
}

/**
 * Re-verify checkout safety pins, remote destination, branch/HEAD, and file fingerprints,
 * commit approved tree atomically with durable journal/locks, push unambiguously, and create/verify PR.
 */
export async function publishChangesAt(
  input: PublishChangesInput,
  deps: HostPublishDeps = {},
): Promise<PublishChangesOutput> {
  const envs = buildEffectiveGitEnvs(deps.env);
  const execGh = deps.execGh ?? defaultGhExec;
  const execAuthorGit: AuthorGitExec =
    deps.execAuthorGit ??
    ((cwd, args, env) =>
      runProcess("git", [...SAFE_GIT_FLAGS, ...args], {
        cwd,
        env: env ?? envs.childEnv,
        timeoutMs: 60_000,
      }));
  const dirFsync = deps.fsyncDirectory ?? defaultFsyncDirectory;
  const fileFsync = deps.fsyncFile ?? defaultFsyncFile;
  const preCommitBranch = input.expectedCurrentBranch || input.targetBranch;

  const parsedSlug = parseRepoSlug(input.repoSlug);
  if (
    !isValidGitRemoteName(input.remote) ||
    !isValidGitBranchName(input.expectedCurrentBranch) ||
    !isValidGitBranchName(input.targetBranch) ||
    !isValidGitBranchName(input.baseBranch) ||
    !parsedSlug ||
    !OID_RE.test(input.expectedHeadSha) ||
    !OID_RE.test(input.expectedBaseSha) ||
    !OID_RE.test(input.expectedIndexTreeOid) ||
    input.expectedBaseSha.length !== input.expectedHeadSha.length ||
    (input.expectedTreeOid !== null &&
      (!OID_RE.test(input.expectedTreeOid) || input.expectedTreeOid.length !== input.expectedHeadSha.length)) ||
    input.expectedIndexTreeOid.length !== input.expectedHeadSha.length ||
    (input.createBranch
      ? input.targetBranch === input.expectedCurrentBranch
      : input.targetBranch !== input.expectedCurrentBranch) ||
    (input.expectedCommitPaths.length > 0) !== (input.expectedTreeOid !== null) ||
    (input.expectedCommitPaths.length > 0 && !validateCommitMessage(input.commitMessage).ok)
  ) {
    return makeFailureOutput({
      branch: preCommitBranch,
      errorCode: "mutation_failed",
      error: "Invalid publish mutation parameters.",
    });
  }

  let topRoot: string;
  try {
    topRoot = await resolveWorktreeRoot(input.root, deps.env);
  } catch {
    return makeFailureOutput({
      branch: preCommitBranch,
      errorCode: "mutation_failed",
      error: "Failed to resolve checkout worktree root.",
    });
  }

  const verErr = await assertSupportedGitVersion(topRoot, envs);
  if (verErr) {
    return makeFailureOutput({
      branch: preCommitBranch,
      errorCode: "mutation_failed",
      error: "Unsupported git version.",
    });
  }

  const dotGitIssue = await checkWorktreeDotGit(topRoot);
  if (dotGitIssue !== null) {
    return makeFailureOutput({
      branch: preCommitBranch,
      errorCode: "mutation_failed",
      error: "Refusing checkout with unsafe gitdir path.",
    });
  }

  const [gitDirRes, commonDirRes] = await Promise.all([
    defaultGitExec(topRoot, ["rev-parse", "--path-format=absolute", "--git-dir"], { env: envs.execGitEnv }),
    defaultGitExec(topRoot, ["rev-parse", "--path-format=absolute", "--git-common-dir"], { env: envs.execGitEnv }),
  ]);
  const gitDir = stripGitOutputLineDelimiter(gitDirRes.stdout);
  const commonDir = stripGitOutputLineDelimiter(commonDirRes.stdout);
  if (
    gitDirRes.errorCode !== undefined ||
    commonDirRes.errorCode !== undefined ||
    gitDirRes.code !== 0 ||
    commonDirRes.code !== 0 ||
    gitDir === "" ||
    commonDir === ""
  ) {
    return makeFailureOutput({
      branch: preCommitBranch,
      errorCode: "mutation_failed",
      error: "Failed to resolve checkout git-dir.",
    });
  }
  const plainIssue = await checkGitDirPlain(gitDir, commonDir);
  if (plainIssue !== null) {
    return makeFailureOutput({
      branch: preCommitBranch,
      errorCode: "mutation_failed",
      error: "Refusing checkout with unsafe git metadata file.",
    });
  }

  const publishLock = acquireCheckoutPublishLock(gitDir);
  if (!publishLock.ok) {
    return makeFailureOutput({
      branch: preCommitBranch,
      errorCode: "mutation_failed",
      error: "Another publish or recovery holds checkout lock.",
    });
  }

  let transport: ValidatedTransportHandle | null = null;
  try {
    const recoveryPath = join(gitDir, PUBLISH_RECOVERY_FILENAME);
    if (pathEntryExistsNoFollow(recoveryPath)) {
      return makeFailureOutput({
        branch: preCommitBranch,
        errorCode: "mutation_failed",
        error: "Refusing publish while an interrupted recovery journal exists.",
      });
    }

    const readLiveHeadOid = () => revParseCommitOid(topRoot, "HEAD^{commit}", envs);

    // 1. Re-verify checkout tamper-detection pins inside the lock before trusting checkout state.
    if (!isPlainNonEmptyRecord(input.expectedPins)) {
      return makeFailureOutput({
        branch: preCommitBranch,
        errorCode: "pin_drift",
        error: "Expected checkout safety pins are missing or invalid.",
      });
    }
    const pinSnap = await computeCheckoutPins(topRoot, deps.env ? { env: deps.env } : {});
    if (!pinSnap.ok) {
      const liveHead = await readLiveHeadOid();
      return makeFailureOutput({
        branch: preCommitBranch,
        errorCode: "pin_drift",
        observedHeadSha: liveHead !== input.expectedHeadSha ? liveHead : null,
        error: "Failed to verify checkout safety pins.",
      });
    }
    const pinDrift = diffPins(input.expectedPins, pinSnap.pins);
    if (pinDrift) {
      const liveHead = await readLiveHeadOid();
      return makeFailureOutput({
        branch: preCommitBranch,
        errorCode: "pin_drift",
        observedHeadSha: liveHead !== input.expectedHeadSha ? liveHead : null,
        error: "Checkout safety pins drifted before mutation.",
      });
    }

    // 2. Re-verify single raw push URL, approved base/head commits, absence of LFS/pre-push hooks, and build isolated transport.
    const pushQuery = await queryPushUrls(topRoot, input.remote, envs);
    if (!pushQuery.ok || pushQuery.urls.length !== 1 || pushQuery.urls[0] !== input.expectedRemoteUrl) {
      return makeFailureOutput({
        branch: preCommitBranch,
        errorCode: "remote_mismatch",
        error: "Push remote destination changed before publish.",
      });
    }
    const parsedLiveRemote = parseGitHubRemoteUrl(pushQuery.urls[0]!);
    if (
      !parsedLiveRemote ||
      hasDisallowedUrlCredentials(pushQuery.urls[0]!) ||
      parsedLiveRemote.slug.toLowerCase() !== parsedSlug.slug.toLowerCase()
    ) {
      return makeFailureOutput({
        branch: preCommitBranch,
        errorCode: "remote_mismatch",
        error: "Push remote destination does not match approved repository.",
      });
    }

    const endpointGuardRes = await validateEndpointConfigAndStaticGuards({
      topRoot,
      gitDir,
      commonDir,
      endpointUrl: input.expectedRemoteUrl,
      envs,
      targetBranchForOnBranchCheck: input.createBranch ? input.targetBranch : null,
    });
    if (!endpointGuardRes.ok) {
      return makeFailureOutput({
        branch: preCommitBranch,
        errorCode: endpointGuardRes.errorCode,
        error: endpointGuardRes.reason,
      });
    }

    // 3. Re-verify distinct branches, local direct symref/HEAD, absence of in-progress op, and base commit.
    if (input.targetBranch === input.baseBranch) {
      return makeFailureOutput({
        branch: preCommitBranch,
        errorCode: "branch_mismatch",
        error: "Target branch cannot equal base branch.",
      });
    }

    const headSym = await readDirectSymrefNoRecurse(topRoot, "HEAD", envs);
    if (
      headSym !== `refs/heads/${input.expectedCurrentBranch}` ||
      !(await isDirectGitBranchRef(topRoot, input.expectedCurrentBranch, envs))
    ) {
      const liveHead = await readLiveHeadOid();
      return makeFailureOutput({
        branch: preCommitBranch,
        errorCode: "branch_mismatch",
        observedHeadSha: liveHead !== input.expectedHeadSha ? liveHead : null,
        error: "Checked-out branch drifted before publish.",
      });
    }

    const liveHead = await readLiveHeadOid();
    if (liveHead !== input.expectedHeadSha) {
      return makeFailureOutput({
        branch: preCommitBranch,
        errorCode: "head_mismatch",
        observedHeadSha: liveHead,
        error: "Repository HEAD moved before publish.",
      });
    }

    const inProgress = await detectInProgressOp(gitDir);
    if (inProgress !== null) {
      return makeFailureOutput({
        branch: preCommitBranch,
        errorCode: "mutation_failed",
        error: "An in-progress Git operation is active in this checkout.",
      });
    }

    if (input.createBranch && (await gitRefExists(topRoot, `refs/heads/${input.targetBranch}`, envs))) {
      return makeFailureOutput({
        branch: preCommitBranch,
        errorCode: "branch_mismatch",
        error: "Target branch already exists.",
      });
    }

    const localBaseCommit = await revParseCommitOid(topRoot, `${input.expectedBaseSha}^{commit}`, envs);
    if (localBaseCommit !== input.expectedBaseSha) {
      return makeFailureOutput({
        branch: preCommitBranch,
        errorCode: "mutation_failed",
        error: "Expected base commit is unavailable locally.",
      });
    }

    // 4. Verify selected staging/commit paths and re-verify file fingerprints (ensuring parent dirs are symlink-free).
    const filesToStageSet = new Set(input.filesToStage);
    for (const rel of input.filesToStage) {
      if (!isSafeCheckoutRelPath(rel) || isSecretFilename(rel) || isNeverEditPath(rel)) {
        return makeFailureOutput({
          branch: preCommitBranch,
          errorCode: "fingerprint_mismatch",
          error: "Selected file path is disallowed for staging.",
        });
      }
    }
    for (const p of input.expectedCommitPaths) {
      if (!isSafeCheckoutRelPath(p) || isSecretFilename(p) || isNeverEditPath(p) || !filesToStageSet.has(p)) {
        return makeFailureOutput({
          branch: preCommitBranch,
          errorCode: "commit_delta_mismatch",
          error: "Expected commit path is outside approved staged paths or disallowed.",
        });
      }
    }

    for (const rel of input.filesToStage) {
      const expectedFp = Object.hasOwn(input.expectedFileFingerprints, rel)
        ? input.expectedFileFingerprints[rel]
        : undefined;
      const liveFp = await computeFileFingerprint(topRoot, rel, { platform: deps.platform });
      if (
        typeof expectedFp !== "string" ||
        liveFp.isDirectory ||
        liveFp.isHardlink ||
        liveFp.unreadableError ||
        liveFp.fingerprint !== expectedFp
      ) {
        return makeFailureOutput({
          branch: preCommitBranch,
          errorCode: "fingerprint_mismatch",
          error: "Selected file contents changed before publish mutation.",
        });
      }
    }

    // 4b. Inspect outgoing commits/objects & touched paths for LFS attributes/pointers, then create isolated transport.
    const outgoingLfsRes = await verifyNoOutgoingLfsObjectsOrPointers({
      topRoot,
      expectedBaseSha: input.expectedBaseSha,
      expectedHeadSha: input.expectedHeadSha,
      filesToStage: input.filesToStage,
      envs,
    });
    if (!outgoingLfsRes.ok) {
      return makeFailureOutput({
        branch: preCommitBranch,
        errorCode: outgoingLfsRes.errorCode,
        error: outgoingLfsRes.reason,
      });
    }

    const transportRes = await createValidatedTransportGitDir({
      topRoot,
      commonDir,
      endpointUrl: input.expectedRemoteUrl,
      headOid: input.expectedHeadSha,
      envs,
      prevalidatedEntries: endpointGuardRes.entries,
    });
    if (!transportRes.ok) {
      return makeFailureOutput({
        branch: preCommitBranch,
        errorCode: "remote_mismatch",
        error: "Failed to initialize validated publish transport.",
      });
    }
    transport = transportRes.transport;

    // 4c. Verify inspected remote base commit OID and target-branch absence before local mutation.
    const preLsRefs = [`refs/heads/${input.baseBranch}`];
    if (input.createBranch) {
      preLsRefs.push(`refs/heads/${input.targetBranch}`);
    }
    const preLsRes = await execAuthorGit(
      topRoot,
      ["--git-dir", transport.transportGitDir, "ls-remote", "--heads", "--", input.expectedRemoteUrl, ...preLsRefs],
      transport.transportEnv,
    );
    if (preLsRes.errorCode !== undefined || preLsRes.code !== 0) {
      return makeFailureOutput({
        branch: preCommitBranch,
        errorCode: isTimeoutErrorCode(preLsRes.errorCode) ? "timeout" : "mutation_failed",
        error: isTimeoutErrorCode(preLsRes.errorCode)
          ? "Timed out verifying remote base branch before publish."
          : "Failed to verify remote base branch before publish.",
      });
    }
    const preLiveBaseSha = parseLsRemoteHeadSha(preLsRes.stdout, input.baseBranch);
    if (preLiveBaseSha !== input.expectedBaseSha) {
      return makeFailureOutput({
        branch: preCommitBranch,
        errorCode: "mutation_failed",
        error: "Remote base branch moved from inspected commit before publish.",
      });
    }
    if (input.createBranch) {
      const preLiveTargetSha = parseLsRemoteHeadSha(preLsRes.stdout, input.targetBranch);
      if (preLiveTargetSha !== null) {
        return makeFailureOutput({
          branch: preCommitBranch,
          errorCode: "branch_mismatch",
          error: "Remote target branch already exists.",
        });
      }
    }

    // 5. Execute locked disposable staging, candidate LFS blob verification, commit-tree, ref tx, durable journal & index install.
    let candidateRejection: { errorCode: PublishErrorCode; reason: string } | null = null;
    let txRes: Awaited<ReturnType<typeof runAtomicLockedPublishTransaction>>;
    try {
      txRes = await runAtomicLockedPublishTransaction({
        repoDir: topRoot,
        createBranch: input.createBranch,
        targetBranch: input.targetBranch,
        expectedCurrentBranch: input.expectedCurrentBranch,
        expectedHeadSha: input.expectedHeadSha,
        expectedIndexTreeOid: input.expectedIndexTreeOid,
        expectedTreeOid: input.expectedTreeOid,
        filesToStage: input.filesToStage,
        expectedCommitPaths: input.expectedCommitPaths,
        commitMessage: input.commitMessage,
        env: deps.env,
        lockAlreadyHeld: true,
        fsyncDirectory: dirFsync,
        fsyncFile: fileFsync,
        ...(input.expectedTreeOid !== null
          ? {
              onBeforeCommit: async ({ candidateTreeOid }: { candidateTreeOid: string }) => {
                const res = await verifyCandidateTreeNoLfsPointers(topRoot, input.expectedHeadSha, candidateTreeOid, envs);
                if (res.ok) return { ok: true };
                candidateRejection = { errorCode: res.errorCode, reason: res.reason };
                return { ok: false, stderr: res.reason };
              },
            }
          : {}),
      });
    } catch {
      const hasRecoveryJournal = pathEntryExistsNoFollow(recoveryPath);
      const currentSym = await readDirectSymrefNoRecurse(topRoot, "HEAD", envs);
      const currentHead = await readLiveHeadOid();
      const headMutated =
        currentHead !== input.expectedHeadSha || currentSym !== `refs/heads/${input.expectedCurrentBranch}`;
      if (hasRecoveryJournal || headMutated) {
        return makeFailureOutput({
          branch: currentSym === `refs/heads/${input.targetBranch}` ? input.targetBranch : preCommitBranch,
          observedHeadSha: currentHead !== input.expectedHeadSha ? currentHead : null,
          errorCode: "unknown_outcome",
          error: "Publish mutation was interrupted while finalizing refs or index; outcome is unknown.",
        });
      }
      return makeFailureOutput({
        branch: preCommitBranch,
        errorCode: "mutation_failed",
        error: "Publish local staging failed.",
      });
    }

    if (!txRes.ok) {
      if (txRes.stage === "finalize" || txRes.stage === "index_install") {
        return makeFailureOutput({
          branch: preCommitBranch,
          errorCode: "unknown_outcome",
          error: "Publish mutation was interrupted while finalizing refs or index; outcome is unknown.",
        });
      }
      if (txRes.stage === "pre_stage_index_drift" || txRes.stage === "candidate_mismatch") {
        return makeFailureOutput({
          branch: preCommitBranch,
          errorCode: "tree_oid_mismatch",
          error: "Staged commit tree did not match the inspected candidate tree.",
        });
      }
      if (txRes.stage === "candidate_rejected") {
        const rejected = candidateRejection as { errorCode: PublishErrorCode; reason: string } | null;
        return makeFailureOutput({
          branch: preCommitBranch,
          errorCode: rejected?.errorCode ?? "mutation_failed",
          error: rejected?.reason ?? "Failed to verify staged candidate tree before commit.",
        });
      }
      if (txRes.stage === "commit_delta_mismatch") {
        return makeFailureOutput({
          branch: preCommitBranch,
          errorCode: "commit_delta_mismatch",
          error: "Staged commit delta did not match approved paths.",
        });
      }
      if (txRes.stage === "stage_failed") {
        return makeFailureOutput({
          branch: preCommitBranch,
          errorCode: input.filesToStage.length > 0 ? "git_stage_failed" : "mutation_failed",
          error: input.filesToStage.length > 0 ? "Failed to stage approved files." : "Publish staging failed.",
        });
      }
      if (txRes.stage === "commit_failed") {
        return makeFailureOutput({
          branch: preCommitBranch,
          errorCode: input.expectedCommitPaths.length > 0 ? "git_commit_failed" : "mutation_failed",
          error: input.expectedCommitPaths.length > 0 ? "Failed to create publish commit." : "Publish commit failed.",
        });
      }
      if (txRes.stage === "symbolic_ref") {
        return makeFailureOutput({
          branch: preCommitBranch,
          errorCode: "branch_mismatch",
          error: "Checked-out branch ref was invalid or drifted during mutation.",
        });
      }
      if (txRes.stage === "head_mismatch") {
        return makeFailureOutput({
          branch: preCommitBranch,
          errorCode: "head_mismatch",
          observedHeadSha: txRes.observedHeadSha ?? null,
          error: "Repository HEAD changed before mutation.",
        });
      }
      if (txRes.stage === "prepare") {
        const currentHead = await readLiveHeadOid();
        if (currentHead !== input.expectedHeadSha) {
          return makeFailureOutput({
            branch: preCommitBranch,
            errorCode: "head_mismatch",
            observedHeadSha: currentHead,
            error: "Repository HEAD changed before mutation.",
          });
        }
      }
      return makeFailureOutput({
        branch: preCommitBranch,
        errorCode: "mutation_failed",
        error: "Publish local mutation failed.",
      });
    }

    if (txRes.decision === "abort") {
      return makeFailureOutput({
        branch: preCommitBranch,
        errorCode: "mutation_failed",
        error: "Publish ref transaction aborted.",
      });
    }

    const targetOid = txRes.targetOid;
    const committed = input.expectedCommitPaths.length > 0;
    const committedTreeOid = committed ? input.expectedTreeOid : null;

    // 6. Push exact OID through the validated, immutable transport gitDir.
    // Note: Standard `git push` omits unchanged refs (`old_oid == new_oid`, `REF_STATUS_UPTODATE`) from
    // `receive-pack` on all remotes (including bare remotes), so `--atomic --force-with-lease` enforces exact
    // base equality at `git push` ref-advertisement time while post-advertisement / mid-`receive-pack` base
    // drift on any standard Git remote is detected by post-push `ls-remote` prior to PR creation.
    try {
      await writeFile(join(transport.transportGitDir, "HEAD"), `${targetOid}\n`, "utf8");
    } catch {
      return makeFailureOutput({
        branch: input.targetBranch,
        headSha: targetOid,
        committed,
        committedTreeOid,
        pushed: false,
        remoteHeadSha: null,
        errorCode: "git_push_failed",
        error: "Failed to prepare isolated publish transport HEAD.",
      });
    }

    const prePushCheckRefs = [`refs/heads/${input.baseBranch}`];
    if (input.createBranch) {
      prePushCheckRefs.push(`refs/heads/${input.targetBranch}`);
    }
    const prePushBaseLsRes = await execAuthorGit(
      topRoot,
      [
        "--git-dir",
        transport.transportGitDir,
        "ls-remote",
        "--heads",
        "--",
        input.expectedRemoteUrl,
        ...prePushCheckRefs,
      ],
      transport.transportEnv,
    );
    if (prePushBaseLsRes.errorCode !== undefined || prePushBaseLsRes.code !== 0) {
      return makeFailureOutput({
        branch: input.targetBranch,
        headSha: targetOid,
        committed,
        committedTreeOid,
        pushed: false,
        remoteHeadSha: null,
        errorCode: isTimeoutErrorCode(prePushBaseLsRes.errorCode) ? "timeout" : "git_push_failed",
        error: isTimeoutErrorCode(prePushBaseLsRes.errorCode)
          ? "Timed out verifying remote base branch before push."
          : "Failed to re-verify remote base branch before push.",
      });
    }
    const prePushBaseSha = parseLsRemoteHeadSha(prePushBaseLsRes.stdout, input.baseBranch);
    if (prePushBaseSha !== input.expectedBaseSha) {
      return makeFailureOutput({
        branch: input.targetBranch,
        headSha: targetOid,
        committed,
        committedTreeOid,
        pushed: false,
        remoteHeadSha: null,
        errorCode: "git_push_failed",
        error: "Remote base branch moved from expected commit before push.",
      });
    }
    if (input.createBranch) {
      const prePushTargetSha = parseLsRemoteHeadSha(prePushBaseLsRes.stdout, input.targetBranch);
      if (prePushTargetSha !== null) {
        return makeFailureOutput({
          branch: input.targetBranch,
          headSha: targetOid,
          committed,
          committedTreeOid,
          pushed: false,
          remoteHeadSha: null,
          errorCode: "git_push_failed",
          error: "Remote target branch already exists before push.",
        });
      }
    }

    const pushArgs = [
      "--git-dir",
      transport.transportGitDir,
      "push",
      "--porcelain",
      "--atomic",
      "--no-follow-tags",
      "--recurse-submodules=check",
      `--force-with-lease=refs/heads/${input.baseBranch}:${input.expectedBaseSha}`,
      ...(input.createBranch ? [`--force-with-lease=refs/heads/${input.targetBranch}:`] : []),
      "--",
      input.expectedRemoteUrl,
      `${targetOid}^{commit}:refs/heads/${input.targetBranch}`,
      `${input.expectedBaseSha}^{commit}:refs/heads/${input.baseBranch}`,
    ];
    const pushRes = await execAuthorGit(topRoot, pushArgs, transport.transportEnv);
    if (pushRes.errorCode !== undefined || pushRes.code !== 0) {
      if (isTimeoutErrorCode(pushRes.errorCode)) {
        return makeFailureOutput({
          branch: input.targetBranch,
          headSha: targetOid,
          committed,
          committedTreeOid,
          pushed: false,
          remoteHeadSha: null,
          errorCode: "timeout",
          error: "git push timed out.",
        });
      }
      if (pushRes.errorCode === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
        return makeFailureOutput({
          branch: input.targetBranch,
          headSha: targetOid,
          committed,
          committedTreeOid,
          pushed: false,
          remoteHeadSha: null,
          errorCode: "unknown_outcome",
          error: "git push output exceeded buffer limit; outcome unknown.",
        });
      }
      if (isExplicitGitPushRejection(pushRes, input.targetBranch, input.baseBranch)) {
        return makeFailureOutput({
          branch: input.targetBranch,
          headSha: targetOid,
          committed,
          committedTreeOid,
          pushed: false,
          remoteHeadSha: null,
          errorCode: "git_push_failed",
          error: "git push rejected.",
        });
      }

      const verifyLsRes = await execAuthorGit(
        topRoot,
        [
          "--git-dir",
          transport.transportGitDir,
          "ls-remote",
          "--heads",
          "--",
          input.expectedRemoteUrl,
          `refs/heads/${input.targetBranch}`,
        ],
        transport.transportEnv,
      );
      if (isTimeoutErrorCode(verifyLsRes.errorCode)) {
        return makeFailureOutput({
          branch: input.targetBranch,
          headSha: targetOid,
          committed,
          committedTreeOid,
          pushed: false,
          remoteHeadSha: null,
          errorCode: "timeout",
          error: "Timed out verifying remote branch after interrupted push.",
        });
      }
      if (verifyLsRes.errorCode === undefined && verifyLsRes.code === 0) {
        const observedRemoteSha = parseLsRemoteHeadSha(verifyLsRes.stdout, input.targetBranch);
        if (observedRemoteSha === targetOid) {
          return makeFailureOutput({
            branch: input.targetBranch,
            headSha: targetOid,
            committed,
            committedTreeOid,
            pushed: true,
            remoteHeadSha: targetOid,
            errorCode: "unknown_outcome",
            error: "git push exited unexpectedly after remote accepted target commit.",
          });
        }
        return makeFailureOutput({
          branch: input.targetBranch,
          headSha: targetOid,
          committed,
          committedTreeOid,
          pushed: false,
          remoteHeadSha: observedRemoteSha,
          errorCode: "unknown_outcome",
          error: "git push interrupted with unknown outcome.",
        });
      }
      return makeFailureOutput({
        branch: input.targetBranch,
        headSha: targetOid,
        committed,
        committedTreeOid,
        pushed: false,
        remoteHeadSha: null,
        errorCode: "unknown_outcome",
        error: "git push interrupted and remote state could not be verified.",
      });
    }

    if (input.createBranch && hasPorcelainUpToDateLine(pushRes.stdout, input.targetBranch)) {
      return makeFailureOutput({
        branch: input.targetBranch,
        headSha: targetOid,
        committed,
        committedTreeOid,
        pushed: false,
        remoteHeadSha: targetOid,
        errorCode: "git_push_failed",
        error: "Remote target branch already exists at target commit.",
      });
    }

    const lsRes = await execAuthorGit(
      topRoot,
      [
        "--git-dir",
        transport.transportGitDir,
        "ls-remote",
        "--heads",
        "--",
        input.expectedRemoteUrl,
        `refs/heads/${input.targetBranch}`,
        `refs/heads/${input.baseBranch}`,
      ],
      transport.transportEnv,
    );
    const observedRemoteSha =
      lsRes.errorCode === undefined && lsRes.code === 0
        ? parseLsRemoteHeadSha(lsRes.stdout, input.targetBranch)
        : null;
    const observedBaseSha =
      lsRes.errorCode === undefined && lsRes.code === 0
        ? parseLsRemoteHeadSha(lsRes.stdout, input.baseBranch)
        : null;
    if (isTimeoutErrorCode(lsRes.errorCode)) {
      return makeFailureOutput({
        branch: input.targetBranch,
        headSha: targetOid,
        committed,
        committedTreeOid,
        pushed: false,
        remoteHeadSha: null,
        errorCode: "timeout",
        error: "Timed out verifying remote branch after push.",
      });
    }
    if (lsRes.errorCode !== undefined || lsRes.code !== 0 || observedRemoteSha !== targetOid) {
      return makeFailureOutput({
        branch: input.targetBranch,
        headSha: targetOid,
        committed,
        committedTreeOid,
        pushed: false,
        remoteHeadSha: observedRemoteSha,
        errorCode: "unknown_outcome",
        error:
          lsRes.errorCode !== undefined || lsRes.code !== 0
            ? "git ls-remote failed while verifying push."
            : "Remote ref SHA mismatch after push.",
      });
    }
    if (observedBaseSha !== input.expectedBaseSha) {
      return makeFailureOutput({
        branch: input.targetBranch,
        headSha: targetOid,
        committed,
        committedTreeOid,
        pushed: true,
        remoteHeadSha: targetOid,
        prCreated: false,
        errorCode: "mutation_failed",
        error: "Remote base branch changed from expected commit after push.",
      });
    }

    if (!input.createPr) {
      return {
        ok: true,
        branch: input.targetBranch,
        headSha: targetOid,
        observedHeadSha: null,
        committed,
        committedTreeOid,
        pushed: true,
        remoteHeadSha: targetOid,
        prNumber: null,
        prUrl: null,
        prCreated: false,
        errorCode: null,
        error: null,
      };
    }

    // 7. Create pull request on GitHub and verify state, head/base refs, and headRefOid via `gh pr view`.
    const createRes: ExecResult = await execGh(
      topRoot,
      [
        "pr",
        "create",
        `--repo=github.com/${parsedSlug.slug}`,
        `--base=${input.baseBranch}`,
        `--head=${input.targetBranch}`,
        `--title=${input.prTitle}`,
        "--body-file=-",
        ...(input.draft ? ["--draft"] : []),
      ],
      input.prBody,
    );
    if (createRes.errorCode !== undefined || createRes.code !== 0) {
      const createTimedOut = isTimeoutErrorCode(createRes.errorCode);
      const createMaxBuffer = createRes.errorCode === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER";
      const verifyViewRes = await execGh(topRoot, [
        "pr",
        "view",
        input.targetBranch,
        `--repo=github.com/${parsedSlug.slug}`,
        `--json=${PR_VIEW_JSON_FIELDS}`,
      ]);
      if (verifyViewRes.errorCode === undefined && verifyViewRes.code === 0) {
        const verified = parseVerifiedPrView(
          verifyViewRes.stdout,
          parsedSlug.slug,
          input.targetBranch,
          input.baseBranch,
          targetOid,
        );
        if (verified.ok) {
          return makeFailureOutput({
            branch: input.targetBranch,
            headSha: targetOid,
            committed,
            committedTreeOid,
            pushed: true,
            remoteHeadSha: targetOid,
            prNumber: verified.prNumber,
            prUrl: verified.canonicalUrl,
            prCreated: false,
            errorCode: createTimedOut ? "timeout" : "unknown_outcome",
            error: createTimedOut
              ? "gh pr create timed out after PR became observable."
              : "gh pr create exited unexpectedly after PR became observable.",
          });
        }
        return makeFailureOutput({
          branch: input.targetBranch,
          headSha: targetOid,
          committed,
          committedTreeOid,
          pushed: true,
          remoteHeadSha: targetOid,
          prCreated: false,
          errorCode: createTimedOut ? "timeout" : "unknown_outcome",
          error: createTimedOut
            ? "gh pr create timed out with unconfirmed PR state."
            : "gh pr create exited with unconfirmed PR state.",
        });
      }
      if (createTimedOut || isTimeoutErrorCode(verifyViewRes.errorCode)) {
        return makeFailureOutput({
          branch: input.targetBranch,
          headSha: targetOid,
          committed,
          committedTreeOid,
          pushed: true,
          remoteHeadSha: targetOid,
          prCreated: false,
          errorCode: "timeout",
          error: createTimedOut ? "gh pr create timed out." : "Timed out verifying PR creation.",
        });
      }
      if (createMaxBuffer) {
        return makeFailureOutput({
          branch: input.targetBranch,
          headSha: targetOid,
          committed,
          committedTreeOid,
          pushed: true,
          remoteHeadSha: targetOid,
          prCreated: false,
          errorCode: "unknown_outcome",
          error: "gh pr create output exceeded buffer limit; outcome unknown.",
        });
      }

      const definitePrCreateFailure =
        isExplicitPrCreateRejection(createRes) &&
        (isNoPullRequestFoundError(verifyViewRes) || isAuthOnlyPrCreateRejection(createRes));
      return makeFailureOutput({
        branch: input.targetBranch,
        headSha: targetOid,
        committed,
        committedTreeOid,
        pushed: true,
        remoteHeadSha: targetOid,
        prCreated: false,
        errorCode: definitePrCreateFailure ? "pr_create_failed" : "unknown_outcome",
        error: definitePrCreateFailure ? "gh pr create failed." : "gh pr create exited with unknown outcome.",
      });
    }

    const parsedCreatedUrl = parseCreatedPrUrlFromStdout(createRes.stdout, parsedSlug.slug);
    const viewTarget = parsedCreatedUrl ?? input.targetBranch;
    const viewRes = await execGh(topRoot, [
      "pr",
      "view",
      viewTarget,
      `--repo=github.com/${parsedSlug.slug}`,
      `--json=${PR_VIEW_JSON_FIELDS}`,
    ]);
    if (viewRes.errorCode !== undefined || viewRes.code !== 0) {
      return makeFailureOutput({
        branch: input.targetBranch,
        headSha: targetOid,
        committed,
        committedTreeOid,
        pushed: true,
        remoteHeadSha: targetOid,
        prCreated: false,
        errorCode: isTimeoutErrorCode(viewRes.errorCode) ? "timeout" : "unknown_outcome",
        error: isTimeoutErrorCode(viewRes.errorCode)
          ? "Timed out verifying PR creation."
          : "gh pr view verification failed.",
      });
    }

    const verifiedPr = parseVerifiedPrView(
      viewRes.stdout,
      parsedSlug.slug,
      input.targetBranch,
      input.baseBranch,
      targetOid,
    );
    if (!verifiedPr.ok) {
      return makeFailureOutput({
        branch: input.targetBranch,
        headSha: targetOid,
        committed,
        committedTreeOid,
        pushed: true,
        remoteHeadSha: targetOid,
        prCreated: false,
        errorCode: "unknown_outcome",
        error: "gh pr view returned mismatched or malformed PR metadata.",
      });
    }

    const { prNumber, canonicalUrl } = verifiedPr;

    return {
      ok: true,
      branch: input.targetBranch,
      headSha: targetOid,
      observedHeadSha: null,
      committed,
      committedTreeOid,
      pushed: true,
      remoteHeadSha: targetOid,
      prNumber,
      prUrl: canonicalUrl,
      prCreated: true,
      errorCode: null,
      error: null,
    };
  } finally {
    await transport?.cleanup().catch(() => {});
    releaseCheckoutPublishLock(publishLock.lock);
  }
}
