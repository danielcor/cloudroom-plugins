import { stripInvisible } from "./invisible.js";

const REF_CTRL_RE = /[\x00-\x1F\x7F]/u;
const REF_FORBIDDEN_CHARS_RE = /[~^:?*[\\]/u;

function hasLoneSurrogate(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) {
        return true;
      }
      i += 1;
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

/**
 * Validate a Git ref name using Git-compatible ref rules without silent trimming.
 */
export function hasValidGitRefName(name: string): boolean {
  if (!name || name.startsWith("-") || name === "@") return false;
  if (
    hasLoneSurrogate(name) ||
    REF_CTRL_RE.test(name) ||
    /\p{White_Space}/u.test(name) ||
    stripInvisible(name) !== name
  ) {
    return false;
  }
  if (REF_FORBIDDEN_CHARS_RE.test(name)) return false;
  if (
    name.startsWith("/") ||
    name.endsWith("/") ||
    name.endsWith(".") ||
    name.includes("..") ||
    name.includes("//") ||
    name.includes("@{")
  ) {
    return false;
  }
  const parts = name.split("/");
  return parts.every((p) => p.length > 0 && !p.startsWith(".") && !p.endsWith(".lock"));
}

/**
 * Validate a Git branch name using Git-compatible ref rules without silent trimming.
 */
export function isValidGitBranchName(name: string): boolean {
  return name !== "HEAD" && hasValidGitRefName(name);
}

/**
 * Validate a Git remote name using Git-compatible ref rules without silent trimming.
 */
export function isValidGitRemoteName(name: string): boolean {
  return hasValidGitRefName(name);
}
