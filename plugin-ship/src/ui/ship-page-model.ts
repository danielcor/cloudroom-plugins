import type { WatchRecord } from "../contract.js";
import { parseRepoSlug } from "../github/repo-slug.js";
import { stripInvisible } from "../safety/invisible.js";

export type ShipDashboardTab = "watches" | "repos" | "setup";
export type ShipWatchFilter = "all" | "active" | "needs_human";

/**
 * Decoded route target from `ShipPage`'s `subPath` prop.
 */
export interface ShipSubPathRoute {
  tab: ShipDashboardTab;
  selectedWatchId: string | null;
}

/**
 * Editable form inputs captured by `ShipPage`'s `+ Watch PR` modal.
 */
export interface StartWatchFormDraft {
  repo: string;
  prNumberText: string;
  baseBranch?: string;
  acceptTerms: boolean;
}

/**
 * Validated `startWatch` RPC payload emitted from the `+ Watch PR` modal.
 */
export interface StartWatchPayload {
  repo: string;
  prNumber: number;
  baseBranch?: string;
  acceptTerms: boolean;
}

/**
 * Summary counters rendered on the `ShipPage` watch filter pills.
 */
export interface WatchCategoryCounts {
  total: number;
  active: number;
  needsHuman: number;
}

export type ModelResult<T> = { ok: true; value: T } | { ok: false; error: string };

// Exact non-terminal Steward states from src/steward/state-machine.ts (unrecognized states never count as active).
const ACTIVE_WATCH_STATES: ReadonlySet<string> = new Set([
  "watching",
  "waking",
  "working",
  "ready",
  "needs_human",
  "paused",
]);

const WATCH_ID_RE = /^[A-Za-z0-9._-]{1,128}$/u;
const PR_NUMBER_TEXT_RE = /^[1-9][0-9]{0,15}$/u;
const CONTROL_OR_LINE_SEP_RE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u;

function ok<T>(value: T): ModelResult<T> {
  return { ok: true, value };
}

function fail<T>(error: string): ModelResult<T> {
  return { ok: false, error };
}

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

function isSafeWatchId(value: string): boolean {
  return WATCH_ID_RE.test(value) && value !== "." && value !== "..";
}

function isValidBranchName(value: string): boolean {
  if (value.length < 1 || value.length > 200) return false;
  if (hasLoneSurrogate(value)) return false;
  if (value !== value.trim()) return false;
  if (CONTROL_OR_LINE_SEP_RE.test(value) || stripInvisible(value) !== value) return false;
  if (/\s/u.test(value)) return false;
  if (
    value === "@" ||
    value.startsWith("-") ||
    value.startsWith("/") ||
    value.endsWith("/") ||
    value.endsWith(".")
  ) {
    return false;
  }
  if (
    value.includes("//") ||
    value.includes("..") ||
    value.includes("@{") ||
    value.includes("\\")
  ) {
    return false;
  }
  if (/[~^:?*\[]/u.test(value)) return false;
  return !value
    .split("/")
    .some(
      (seg) =>
        seg.length === 0 ||
        seg === "." ||
        seg === ".." ||
        seg.startsWith(".") ||
        seg.endsWith(".lock"),
    );
}

/**
 * Parse a plugin navigation `subPath` into an initial tab and validated optional `watchId` selection.
 * Returns `null` when `subPath` is absent or empty.
 */
export function parseShipPageSubPath(subPath: string | null | undefined): ShipSubPathRoute | null {
  if (typeof subPath !== "string") {
    return null;
  }
  const clean = subPath.trim().replace(/^\/+|\/+$/gu, "");
  if (!clean) {
    return null;
  }
  if (clean === "repos" || clean === "setup" || clean === "watches") {
    return { tab: clean, selectedWatchId: null };
  }

  let decoded: string;
  try {
    decoded = decodeURIComponent(clean);
  } catch {
    return { tab: "watches", selectedWatchId: null };
  }

  if (decoded === "repos" || decoded === "setup" || decoded === "watches") {
    return { tab: decoded, selectedWatchId: null };
  }
  if (isSafeWatchId(decoded)) {
    return { tab: "watches", selectedWatchId: decoded };
  }
  return { tab: "watches", selectedWatchId: null };
}

/**
 * Return a filtered copy of `watches` matching the selected category pill and search query.
 */
export function filterWatches(
  watches: readonly WatchRecord[],
  filter: ShipWatchFilter,
  searchQuery: string,
): WatchRecord[] {
  const q = searchQuery.trim().toLowerCase();
  return watches.filter((w) => {
    if (filter === "active" && !ACTIVE_WATCH_STATES.has(w.state)) return false;
    if (filter === "needs_human" && w.state !== "needs_human") return false;
    if (!q) return true;
    return (
      `${w.repo}#${w.prNumber}`.toLowerCase().includes(q) ||
      w.headBranch.toLowerCase().includes(q) ||
      w.baseBranch.toLowerCase().includes(q)
    );
  });
}

/**
 * Compute watch summary pill counts across all, active non-terminal, and `needs_human` states.
 */
export function countWatchesByCategory(watches: readonly WatchRecord[]): WatchCategoryCounts {
  let active = 0;
  let needsHuman = 0;
  for (const w of watches) {
    if (ACTIVE_WATCH_STATES.has(w.state)) {
      active += 1;
      if (w.state === "needs_human") {
        needsHuman += 1;
      }
    }
  }
  return {
    total: watches.length,
    active,
    needsHuman,
  };
}

/**
 * Validate and normalize the `+ Watch PR` modal draft into a `startWatch` RPC payload.
 */
export function buildStartWatchInput(draft: StartWatchFormDraft): ModelResult<StartWatchPayload> {
  if (!draft || typeof draft !== "object" || Array.isArray(draft)) {
    return fail("Start-watch form draft must be an object.");
  }

  if (typeof draft.repo !== "string" || CONTROL_OR_LINE_SEP_RE.test(draft.repo)) {
    return fail("Repository must use valid ASCII owner/repo format.");
  }
  const parsedRepo = parseRepoSlug(draft.repo.trim());
  if (!parsedRepo) {
    return fail("Repository must use valid ASCII owner/repo format.");
  }

  if (typeof draft.prNumberText !== "string" || CONTROL_OR_LINE_SEP_RE.test(draft.prNumberText)) {
    return fail("PR number must be a positive integer.");
  }
  const prTrim = draft.prNumberText.trim();
  if (!PR_NUMBER_TEXT_RE.test(prTrim)) {
    return fail("PR number must be a positive integer.");
  }
  const prNumber = Number(prTrim);
  if (!Number.isSafeInteger(prNumber) || prNumber < 1) {
    return fail("PR number exceeds safe integer range.");
  }

  let baseBranch: string | undefined;
  if (draft.baseBranch !== undefined) {
    if (typeof draft.baseBranch !== "string" || CONTROL_OR_LINE_SEP_RE.test(draft.baseBranch)) {
      return fail("Invalid base branch name.");
    }
    const branchTrim = draft.baseBranch.trim();
    if (branchTrim.length > 0) {
      if (!isValidBranchName(branchTrim)) {
        return fail("Invalid base branch name.");
      }
      baseBranch = branchTrim;
    }
  }

  if (typeof draft.acceptTerms !== "boolean") {
    return fail("acceptTerms must be a boolean.");
  }

  return ok({
    repo: parsedRepo.slug.toLowerCase(),
    prNumber,
    ...(baseBranch !== undefined ? { baseBranch } : {}),
    acceptTerms: draft.acceptTerms,
  });
}
