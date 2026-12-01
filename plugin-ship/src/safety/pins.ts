import { createHash } from "node:crypto";
import type { Dir } from "node:fs";
import { access, constants, lstat, opendir, readFile, readlink, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { defaultGitExec, type GitExec, type GitExecOptions } from "./git-exec.js";

const MAX_PIN_FILE_BYTES = 1_000_000;
const MAX_HOOK_FILES_PER_DIR = 500;

export type PinSnapshotResult =
  | { ok: true; pins: Record<string, string> }
  | { ok: false; error: string };

export interface PinDrift {
  driftedKey: string;
  reason: string;
}

function sha256Text(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function sha256Buffer(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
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

async function hashFileContent(filePath: string): Promise<string> {
  try {
    const lst = await lstat(filePath);
    if (lst.isSymbolicLink()) {
      const rawLink = await readlink(filePath).catch(() => "unreadable");
      const resolved = await realpath(filePath).catch(() => "broken");
      const st = await stat(filePath).catch(() => null);
      if (!st || !st.isFile()) return `symlink:${rawLink}:${resolved}`;
      if (st.size > MAX_PIN_FILE_BYTES) return `symlink:${rawLink}:${resolved}:oversize:${st.size}`;
      const buf = await readFile(filePath);
      return `symlink:${rawLink}:${resolved}:${sha256Buffer(buf)}`;
    }
    if (!lst.isFile()) return `nonfile:${lst.isDirectory() ? "dir" : "other"}`;
    if (lst.size > MAX_PIN_FILE_BYTES) return `oversize:${lst.size}`;
    const buf = await readFile(filePath);
    return sha256Buffer(buf);
  } catch (err) {
    if (isMissingFsError(err)) return "none";
    const code = (err as NodeJS.ErrnoException).code ?? "ERR";
    return `error:${code}`;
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

async function statBinaryMeta(binPath: string): Promise<string> {
  try {
    const resolved = await realpath(binPath);
    const st = await stat(resolved);
    if (!st.isFile()) return "none";
    return `${resolved} ${st.size} ${st.mtimeMs} ${st.ctimeMs} ${st.ino}`;
  } catch {
    return "none";
  }
}

async function findExecutableOnPath(name: string, pathEnv: string): Promise<string | null> {
  for (const dir of pathEnv.split(delimiter).filter(Boolean)) {
    const candidate = join(dir, name);
    try {
      await access(candidate, constants.X_OK);
      const st = await stat(candidate);
      if (st.isFile()) return candidate;
    } catch {
      // Keep scanning PATH.
    }
  }
  return null;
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
    const val = nl === -1 ? "" : kv.slice(nl + 1).trim();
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
    const rawTarget = nl === -1 ? "" : kv.slice(nl + 1).trim();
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
 * Snapshot tamper-detection fingerprints across git config, git hooks, `.claude/`
 * settings/skills, `.mcp.json`, `gh` config, and resolved `git`/`gh` binaries.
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
  const env = opts.env ?? process.env;
  const home = opts.home ?? homedir();
  const execGit = opts.execGit ?? defaultGitExec;
  const gitOpts: GitExecOptions = opts.env ? { env: opts.env } : {};
  const ghConfigDir = opts.ghConfigDir ?? env.GH_CONFIG_DIR ?? join(env.XDG_CONFIG_HOME ?? join(home, ".config"), "gh");

  const [cfgList, cfgIncludes, gitDirRes, commonDirRes] = await Promise.all([
    execGit(root, ["config", "--show-scope", "--show-origin", "-z", "--list"], gitOpts),
    execGit(root, ["config", "--show-origin", "-z", "--type=path", "--get-regexp", String.raw`^include(if\..*)?\.path$`], gitOpts),
    execGit(root, ["rev-parse", "--path-format=absolute", "--git-dir"], gitOpts),
    execGit(root, ["rev-parse", "--path-format=absolute", "--git-common-dir"], gitOpts),
  ]);

  if (
    cfgList.errorCode !== undefined ||
    cfgIncludes.errorCode !== undefined ||
    gitDirRes.errorCode !== undefined ||
    commonDirRes.errorCode !== undefined ||
    cfgList.code !== 0 ||
    gitDirRes.code !== 0 ||
    commonDirRes.code !== 0 ||
    (cfgIncludes.code !== 0 && cfgIncludes.code !== 1)
  ) {
    return { ok: false, error: "git config or git-dir could not be read while pinning checkout" };
  }

  const gitDir = gitDirRes.stdout.trim();
  const commonDir = commonDirRes.stdout.trim();
  const parsedCfg = parseNulConfigInfo(cfgList.stdout, cfgIncludes.stdout, root, home);
  const hooksDirs = new Set<string>([join(commonDir, "hooks"), ...parsedCfg.hooksDirs]);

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
      pins[`file:${file}`] = await hashFileContent(file);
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
    [...watchedFiles].sort().map(async (f) => [`file:${f}`, await hashFileContent(f)] as const),
  );
  for (const [k, v] of hashedFiles) {
    pins[k] = v;
  }

  const pathEnv = env.PATH ?? "";
  for (const bin of ["git", "gh"] as const) {
    const binPath = await findExecutableOnPath(bin, pathEnv);
    pins[`bin:${bin}`] = binPath ? await statBinaryMeta(binPath) : "none";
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
