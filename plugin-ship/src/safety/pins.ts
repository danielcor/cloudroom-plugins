import { createHash } from "node:crypto";
import type { Dir } from "node:fs";
import { access, constants, lstat, open, opendir, readlink, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { defaultGitExec, mergeEnv, type GitExec, type GitExecOptions } from "./git-exec.js";

const MAX_PIN_FILE_BYTES = 1_000_000;
const MAX_HOOK_FILES_PER_DIR = 500;
const READ_CHUNK_BYTES = 65_536;
const DEFAULT_EXECVP_PATH = process.platform === "darwin" ? "/usr/bin:/bin" : "/bin:/usr/bin";
const MAX_SHEBANG_DEPTH = 8;

export type PinSnapshotResult =
  | { ok: true; pins: Record<string, string> }
  | { ok: false; error: string };

export interface PinDrift {
  driftedKey: string;
  reason: string;
}

const stripTrailingNewline = (s: string): string => s.replace(/\r?\n$/u, "");

function sha256Text(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function isMissingFsError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException).code;
  return code === "ENOENT" || code === "ENOTDIR";
}

function expandTilde(pathStr: string, home: string): string {
  if (pathStr === "~") return home;
  if (pathStr.startsWith("~/")) return join(home, pathStr.slice(2));
  return pathStr;
}

type BoundedHashResult =
  | { ok: true; hash: string; mode: number }
  | { ok: false; error: string; missing?: boolean; nonFile?: string };

async function hashFileBounded(filePath: string, maxBytes: number): Promise<BoundedHashResult> {
  let fh: Awaited<ReturnType<typeof open>> | null = null;
  try {
    fh = await open(filePath, "r");
    const st = await fh.stat();
    if (!st.isFile()) {
      return { ok: false, error: `nonfile:${filePath}`, nonFile: st.isDirectory() ? "dir" : "other" };
    }
    if (st.size > maxBytes) {
      return { ok: false, error: `pin_file_oversize:${filePath}:${st.size}` };
    }
    const hash = createHash("sha256");
    const buf = Buffer.allocUnsafe(READ_CHUNK_BYTES);
    let totalBytes = 0;
    for (;;) {
      const { bytesRead } = await fh.read(buf, 0, buf.length, null);
      if (bytesRead === 0) break;
      totalBytes += bytesRead;
      if (totalBytes > maxBytes) {
        return { ok: false, error: `pin_file_oversize:${filePath}:${totalBytes}` };
      }
      hash.update(buf.subarray(0, bytesRead));
    }
    return { ok: true, hash: hash.digest("hex"), mode: st.mode };
  } catch (err) {
    if (isMissingFsError(err)) return { ok: false, error: "none", missing: true };
    const code = (err as NodeJS.ErrnoException).code ?? "ERR";
    return { ok: false, error: `error:${code}` };
  } finally {
    if (fh) {
      await fh.close().catch(() => undefined);
    }
  }
}

async function hashFileContent(
  filePath: string,
  includeExecutable = false,
): Promise<{ ok: true; value: string } | { ok: false; error: string }> {
  try {
    const lst = await lstat(filePath);
    if (lst.isSymbolicLink()) {
      const rawLink = await readlink(filePath).catch(() => "unreadable");
      const resolved = await realpath(filePath).catch(() => "broken");
      const targetStat = await stat(filePath).catch(() => null);
      if (!targetStat || !targetStat.isFile()) {
        return { ok: true, value: `symlink:${rawLink}:${resolved}` };
      }
      const targetExecBit = (targetStat.mode & 0o111) !== 0 ? 1 : 0;
      const targetModeOct = (targetStat.mode & 0o777).toString(8);
      if (targetStat.size > MAX_PIN_FILE_BYTES) {
        return { ok: false, error: `pin_file_oversize:${filePath}:${targetStat.size}` };
      }
      const bounded = await hashFileBounded(filePath, MAX_PIN_FILE_BYTES);
      if (!bounded.ok) {
        if (bounded.error.startsWith("pin_file_oversize:")) {
          return { ok: false, error: bounded.error };
        }
        if (includeExecutable) {
          if (targetExecBit === 1) {
            return { ok: false, error: `hook_unreadable:${filePath}:${bounded.error}` };
          }
          return { ok: true, value: `symlink:${rawLink}:${resolved}:exec=0:mode=${targetModeOct}:${bounded.error}` };
        }
        return { ok: true, value: `symlink:${rawLink}:${resolved}:${bounded.error}` };
      }
      if (includeExecutable) {
        const execBit = (bounded.mode & 0o111) !== 0 ? 1 : 0;
        const modeOct = (bounded.mode & 0o777).toString(8);
        return { ok: true, value: `symlink:${rawLink}:${resolved}:exec=${execBit}:mode=${modeOct}:${bounded.hash}` };
      }
      return { ok: true, value: `symlink:${rawLink}:${resolved}:${bounded.hash}` };
    }
    if (!lst.isFile()) {
      return { ok: true, value: `nonfile:${lst.isDirectory() ? "dir" : "other"}` };
    }
    const statExecBit = (lst.mode & 0o111) !== 0 ? 1 : 0;
    const statModeOct = (lst.mode & 0o777).toString(8);
    if (lst.size > MAX_PIN_FILE_BYTES) {
      return { ok: false, error: `pin_file_oversize:${filePath}:${lst.size}` };
    }
    const bounded = await hashFileBounded(filePath, MAX_PIN_FILE_BYTES);
    if (!bounded.ok) {
      if (bounded.error.startsWith("pin_file_oversize:")) {
        return { ok: false, error: bounded.error };
      }
      if (bounded.missing) return { ok: true, value: "none" };
      if (bounded.nonFile) return { ok: true, value: `nonfile:${bounded.nonFile}` };
      if (includeExecutable) {
        if (statExecBit === 1) {
          return { ok: false, error: `hook_unreadable:${filePath}:${bounded.error}` };
        }
        return { ok: true, value: `exec=0:mode=${statModeOct}:${bounded.error}` };
      }
      return { ok: true, value: bounded.error };
    }
    if (includeExecutable) {
      const execBit = (bounded.mode & 0o111) !== 0 ? 1 : 0;
      const modeOct = (bounded.mode & 0o777).toString(8);
      return { ok: true, value: `exec=${execBit}:mode=${modeOct}:${bounded.hash}` };
    }
    return { ok: true, value: bounded.hash };
  } catch (err) {
    if (isMissingFsError(err)) return { ok: true, value: "none" };
    const code = (err as NodeJS.ErrnoException).code ?? "ERR";
    return { ok: true, value: `error:${code}` };
  }
}

async function pinDirMeta(dirPath: string): Promise<string> {
  try {
    const lst = await lstat(dirPath);
    if (lst.isSymbolicLink()) {
      const rawLink = await readlink(dirPath).catch(() => "unreadable");
      const resolved = await realpath(dirPath).catch(() => "broken");
      return `symlink:${rawLink}:${resolved}:${lst.ino}`;
    }
    if (!lst.isDirectory()) return `nonfile:${lst.isFile() ? "file" : "other"}`;
    const resolved = await realpath(dirPath).catch(() => dirPath);
    return `dir:${resolved}:${lst.ino}`;
  } catch (err) {
    if (isMissingFsError(err)) return "none";
    const code = (err as NodeJS.ErrnoException).code ?? "ERR";
    return `error:${code}`;
  }
}

async function readShebangInterpreter(filePath: string): Promise<string | null> {
  let fh: Awaited<ReturnType<typeof open>> | null = null;
  try {
    fh = await open(filePath, "r");
    const buf = Buffer.alloc(256);
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
    if (bytesRead < 2 || buf[0] !== 0x23 || buf[1] !== 0x21) return null;
    const line = buf.subarray(2, bytesRead).toString("utf8").split(/\r?\n|\0/u, 1)[0] ?? "";
    const interp = line.trimStart().split(/[ \t]/u, 1)[0] ?? "";
    return interp === "" ? null : interp;
  } catch {
    return null;
  } finally {
    if (fh) await fh.close().catch(() => undefined);
  }
}

async function statBinaryMeta(
  binPath: string,
  cwd: string,
  visited: ReadonlySet<string> = new Set(),
  depth = 0,
): Promise<{ ok: true; value: string } | { ok: false; error: string }> {
  try {
    const resolved = await realpath(binPath);
    const st = await stat(resolved);
    if (!st.isFile()) return { ok: true, value: "none" };
    const base = `${resolved} ${st.size} ${st.mtimeMs} ${st.ctimeMs} ${st.ino}`;
    if (visited.has(resolved)) {
      return { ok: true, value: `cycle:${resolved}` };
    }
    const interp = await readShebangInterpreter(resolved);
    if (!interp) return { ok: true, value: base };
    if (depth >= MAX_SHEBANG_DEPTH) {
      return { ok: false, error: `pin_shebang_depth:${resolved}` };
    }
    const nextVisited = new Set(visited);
    nextVisited.add(resolved);
    const interpPath = isAbsolute(interp) ? interp : joinRaw(cwd, interp);
    const interpRes = await statBinaryMeta(interpPath, cwd, nextVisited, depth + 1);
    if (!interpRes.ok) return interpRes;
    return { ok: true, value: `${base} interp=${interp}:${interpRes.value}` };
  } catch {
    return { ok: true, value: "none" };
  }
}

function joinRaw(base: string, rel: string): string {
  if (base === "") return rel;
  return base.endsWith("/") ? `${base}${rel}` : `${base}/${rel}`;
}

async function findExecutablesOnPath(name: string, pathEnv: string | undefined, cwd: string): Promise<string[]> {
  const effectivePath = pathEnv === undefined ? DEFAULT_EXECVP_PATH : pathEnv;
  const matches: string[] = [];
  for (const seg of effectivePath.split(delimiter)) {
    const dir = seg === "" ? cwd : isAbsolute(seg) ? seg : joinRaw(cwd, seg);
    const candidate = joinRaw(dir, name);
    try {
      await access(candidate, constants.X_OK);
      const st = await stat(candidate);
      if (st.isFile()) matches.push(candidate);
    } catch {
      // Keep scanning PATH.
    }
  }
  return matches;
}

async function listDirFilesBounded(
  dirPath: string,
  cap: number,
): Promise<{ ok: true; files: string[] } | { ok: false; error: string }> {
  const files: string[] = [];
  let dir: Dir | null = null;
  try {
    dir = await opendir(dirPath, { recursive: true });
    for await (const entry of dir) {
      if (entry.isDirectory()) continue;
      files.push(join(entry.parentPath, entry.name));
      if (files.length > cap) {
        return { ok: false, error: `too_many_hooks:${dirPath}` };
      }
    }
    return { ok: true, files: files.sort() };
  } catch (err) {
    if (isMissingFsError(err)) return { ok: true, files: [] };
    const code = (err as NodeJS.ErrnoException).code ?? "ERR";
    return { ok: false, error: `hooks_unreadable:${dirPath}:${code}` };
  } finally {
    if (dir) {
      await dir.close().catch(() => undefined);
    }
  }
}

interface ParsedConfigInfo {
  configFiles: string[];
  hooksDirs: string[];
}

function parseNulConfigInfo(
  listStdout: string,
  includeStdout: string,
  root: string,
  home: string,
): ParsedConfigInfo {
  const files = new Set<string>();
  const hooksDirs = new Set<string>();

  const listTokens = listStdout.split("\0");
  for (let i = 0; i + 2 < listTokens.length; i += 3) {
    const origin = listTokens[i + 1]!;
    const kv = listTokens[i + 2]!;
    if (origin.startsWith("file:")) {
      const p = origin.slice(5);
      files.add(isAbsolute(p) ? p : resolve(root, p));
    }
    const nl = kv.indexOf("\n");
    const key = (nl === -1 ? kv : kv.slice(0, nl)).toLowerCase();
    const val = nl === -1 ? "" : kv.slice(nl + 1);
    if (key === "core.hookspath" && val !== "") {
      const expanded = expandTilde(val, home);
      hooksDirs.add(isAbsolute(expanded) ? expanded : resolve(root, expanded));
    }
  }

  const incTokens = includeStdout.split("\0");
  for (let i = 0; i + 1 < incTokens.length; i += 2) {
    const origin = incTokens[i]!;
    const kv = incTokens[i + 1]!;
    const nl = kv.indexOf("\n");
    const rawTarget = nl === -1 ? "" : kv.slice(nl + 1);
    if (!rawTarget) continue;
    const expanded = expandTilde(rawTarget, home);
    const base = origin.startsWith("file:") ? dirname(resolve(root, origin.slice(5))) : root;
    files.add(isAbsolute(expanded) ? expanded : resolve(base, expanded));
  }

  return {
    configFiles: [...files].sort(),
    hooksDirs: [...hooksDirs].sort(),
  };
}

/**
 * Snapshot tamper-detection fingerprints across git config, git hooks (including
 * executability), `.claude/` settings/skills, `.mcp.json`, `gh` config, and resolved `git`/`gh` binaries.
 */
export async function computeCheckoutPins(
  root: string,
  opts: {
    ghConfigDir?: string;
    env?: NodeJS.ProcessEnv;
    home?: string;
    execGit?: GitExec;
  } = {},
): Promise<PinSnapshotResult> {
  const effectiveEnv = mergeEnv(process.env, opts.env);
  const home = opts.home ?? effectiveEnv.HOME ?? homedir();
  const execGit = opts.execGit ?? defaultGitExec;
  const gitOpts: GitExecOptions = opts.env ? { env: opts.env } : {};
  const ghConfigDir =
    opts.ghConfigDir ?? effectiveEnv.GH_CONFIG_DIR ?? join(effectiveEnv.XDG_CONFIG_HOME ?? join(home, ".config"), "gh");

  const [cfgList, cfgIncludes, gitDirRes, commonDirRes, hooksPathRes] = await Promise.all([
    execGit(root, ["config", "--show-scope", "--show-origin", "-z", "--list"], gitOpts),
    execGit(root, ["config", "--show-origin", "-z", "--type=path", "--get-regexp", String.raw`^include(if\..*)?\.path$`], gitOpts),
    execGit(root, ["rev-parse", "--path-format=absolute", "--git-dir"], gitOpts),
    execGit(root, ["rev-parse", "--path-format=absolute", "--git-common-dir"], gitOpts),
    execGit(root, ["rev-parse", "--path-format=absolute", "--git-path", "hooks"], gitOpts),
  ]);

  if (
    cfgList.errorCode !== undefined ||
    cfgIncludes.errorCode !== undefined ||
    gitDirRes.errorCode !== undefined ||
    commonDirRes.errorCode !== undefined ||
    hooksPathRes.errorCode !== undefined ||
    cfgList.code !== 0 ||
    gitDirRes.code !== 0 ||
    commonDirRes.code !== 0 ||
    hooksPathRes.code !== 0 ||
    (cfgIncludes.code !== 0 && cfgIncludes.code !== 1)
  ) {
    return { ok: false, error: "git config or git-dir could not be read while pinning checkout" };
  }

  const gitDir = stripTrailingNewline(gitDirRes.stdout);
  const commonDir = stripTrailingNewline(commonDirRes.stdout);
  const effectiveHooksDir = stripTrailingNewline(hooksPathRes.stdout);
  if (gitDir === "" || commonDir === "" || effectiveHooksDir === "") {
    return { ok: false, error: "git-dir, common-dir, or hooks path resolved empty while pinning checkout" };
  }

  const parsedCfg = parseNulConfigInfo(cfgList.stdout, cfgIncludes.stdout, root, home);
  const hooksDirs = new Set<string>([join(commonDir, "hooks"), effectiveHooksDir, ...parsedCfg.hooksDirs]);

  const pins: Record<string, string> = {
    "git:config": sha256Text(cfgList.stdout),
  };

  for (const hookDir of [...hooksDirs].sort()) {
    pins[`hooks:dir:${hookDir}`] = await pinDirMeta(hookDir);
    const listed = await listDirFilesBounded(hookDir, MAX_HOOK_FILES_PER_DIR);
    if (!listed.ok) {
      return { ok: false, error: listed.error };
    }
    const activeHooks = listed.files.filter((f) => !f.endsWith(".sample"));
    pins[`hooks:count:${hookDir}`] = String(activeHooks.length);
    for (const file of activeHooks) {
      const hashed = await hashFileContent(file, true);
      if (!hashed.ok) return { ok: false, error: hashed.error };
      pins[`file:${file}`] = hashed.value;
    }
  }

  const watchedFiles = new Set<string>([
    ...parsedCfg.configFiles,
    join(commonDir, "config"),
    join(gitDir, "config.worktree"),
    join(commonDir, "info", "attributes"),
    join(ghConfigDir, "config.yml"),
    join(ghConfigDir, "hosts.yml"),
    join(root, ".claude", "settings.json"),
    join(root, ".claude", "settings.local.json"),
    join(root, ".mcp.json"),
    join(root, ".claude", "skills", "steward", "SKILL.md"),
    join(root, ".claude", "skills", "babysit", "SKILL.md"),
    join(root, ".claude", "skills", "ship", "SKILL.md"),
    join(root, ".claude", "skills", "ship-approvals", "SKILL.md"),
  ]);

  const hashedFiles = await Promise.all(
    [...watchedFiles].sort().map(async (f) => [f, await hashFileContent(f, false)] as const),
  );
  for (const [filePath, hashed] of hashedFiles) {
    if (!hashed.ok) return { ok: false, error: hashed.error };
    pins[`file:${filePath}`] = hashed.value;
  }

  for (const bin of ["git", "gh"] as const) {
    const binPaths = await findExecutablesOnPath(bin, effectiveEnv.PATH, root);
    const metas: string[] = [];
    const seen = new Set<string>();
    for (const binPath of binPaths) {
      const res = await statBinaryMeta(binPath, root);
      if (!res.ok) return { ok: false, error: res.error };
      if (res.value === "none" || seen.has(res.value)) continue;
      seen.add(res.value);
      metas.push(res.value);
    }
    pins[`bin:${bin}`] = metas.length > 0 ? metas.join("\n") : "none";
  }

  return { ok: true, pins };
}

/** Compare two pin snapshots and return the first drifted key, or null if identical. */
export function diffPins(before: Readonly<Record<string, string>>, after: Readonly<Record<string, string>>): PinDrift | null {
  const allKeys = new Set([...Object.keys(before), ...Object.keys(after)]);
  for (const key of [...allKeys].sort()) {
    const prev = before[key] ?? "none";
    const next = after[key] ?? "none";
    if (prev !== next) {
      const label = key.startsWith("file:")
        ? key.slice(5)
        : key.startsWith("hooks:count:")
          ? `hook file count in ${key.slice(12)}`
          : key.startsWith("hooks:dir:")
            ? `hooks directory ${key.slice(10)}`
            : key.startsWith("bin:")
              ? `executable ${key.slice(4)}`
              : key;
      return {
        driftedKey: key,
        reason: `${label} changed since watch started`,
      };
    }
  }
  return null;
}
