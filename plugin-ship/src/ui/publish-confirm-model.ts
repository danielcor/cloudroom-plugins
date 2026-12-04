/**
 * Browser-safe confirmation card payload parser, control-char display escaper,
 * and client-side outbound field validator for `ship-publish-confirm`.
 *
 * IMPORTANT: Keep this module strictly browser-safe (zero `node:*` imports).
 */

import { parseRepoSlug } from "../github/repo-slug.js";
import { INVISIBLE_SOURCE, stripInvisible } from "../safety/invisible.js";
import { MAX_OUTBOUND_CHARS, validateCommitMessage } from "../safety/outbound-text.js";
import { findSecrets } from "../safety/secrets.js";

export const PUBLISH_CONFIRM_RENDERER_ID = "ship-publish-confirm";
export const MAX_PR_TITLE_CHARS = 500;
export const MAX_PR_BODY_CHARS = MAX_OUTBOUND_CHARS;
export const MAX_COMMIT_MSG_CHARS = MAX_OUTBOUND_CHARS;

export interface PublishConfirmWarning {
  code: string;
  message: string;
  paths?: string[];
}

export interface PublishConfirmViewPayload {
  repoSlug: string;
  isPrivate: boolean;
  remote: string;
  targetBranch: string;
  createBranch: boolean;
  baseBranch: string;
  filesToStage: string[];
  expectedCommitPaths: string[];
  aheadCount: number;
  existingPrNumber: number | null;
  existingPrUrl: string | null;
  commitMessage: string;
  prTitle: string;
  prBody: string;
  draft: boolean;
  warnings: PublishConfirmWarning[];
  dwellMs: number;
}

export interface PublishConfirmSubmission {
  approved: true;
  prTitle?: string;
  prBody?: string;
  commitMessage?: string;
  draft?: boolean;
}

export interface PublishConfirmFieldErrors {
  prTitle?: string;
  prBody?: string;
  commitMessage?: string;
}

const PR_URL_RE = /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/pull\/([1-9][0-9]*)$/u;
const DISPLAY_ESCAPE_RE = new RegExp(`[\\x00-\\x1F\\x7F-\\x9F\\u2028\\u2029]|${INVISIBLE_SOURCE}`, "gu");
const TITLE_CTRL_RE = /[\r\n\x00-\x1F\x7F\u2028\u2029]/u;
const BODY_CTRL_RE = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F\u2028\u2029]/u;

/** Render control, separator, and invisible/BiDi spoofing characters as visible escapes. */
export function escapeDisplayControlChars(value: string): string {
  return value.replace(DISPLAY_ESCAPE_RE, (ch) => {
    if (ch === "\n") return "\\n";
    if (ch === "\r") return "\\r";
    if (ch === "\t") return "\\t";
    const cp = ch.codePointAt(0)!;
    if (cp <= 0xff) return `\\x${cp.toString(16).padStart(2, "0")}`;
    if (cp <= 0xffff) return `\\u${cp.toString(16).padStart(4, "0")}`;
    return `\\u{${cp.toString(16)}}`;
  });
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptySafePathArray(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.every((entry) => typeof entry === "string" && entry.length > 0 && !entry.includes("\0"))
  );
}

function isNonEmptyTrimmedString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && !value.includes("\0");
}

function parseWarnings(raw: unknown): PublishConfirmWarning[] | null {
  if (!Array.isArray(raw)) return null;
  const out: PublishConfirmWarning[] = [];
  for (const item of raw) {
    if (!isPlainRecord(item)) return null;
    if (!isNonEmptyTrimmedString(item.code) || typeof item.message !== "string") {
      return null;
    }
    if (item.paths !== undefined && !isNonEmptySafePathArray(item.paths)) {
      return null;
    }
    out.push({
      code: item.code,
      message: item.message,
      ...(item.paths !== undefined ? { paths: [...item.paths] } : {}),
    });
  }
  return out;
}

function isValidExistingPrUrl(url: string, repoSlug: string, prNumber: number): boolean {
  if (!url || url !== url.trim()) return false;
  if (/[\x00-\x1F\x7F]/u.test(url) || stripInvisible(url) !== url || /[\\?%#]/u.test(url)) {
    return false;
  }
  const match = PR_URL_RE.exec(url);
  if (!match) return false;
  const [, owner, name, numText] = match;
  if (!owner || !name || !numText) return false;
  const urlSlug = parseRepoSlug(`${owner}/${name}`);
  if (!urlSlug) return false;
  if (urlSlug.slug.toLowerCase() !== repoSlug.toLowerCase()) {
    return false;
  }
  return numText === String(prNumber);
}

/** Validate and normalize an untrusted `ship-publish-confirm` interaction payload before rendering. */
export function parsePublishConfirmPayload(
  raw: unknown,
): { ok: true; payload: PublishConfirmViewPayload } | { ok: false; error: string } {
  if (!isPlainRecord(raw)) {
    return { ok: false, error: "Confirmation payload must be an object." };
  }
  const parsedSlug = typeof raw.repoSlug === "string" ? parseRepoSlug(raw.repoSlug) : null;
  if (!parsedSlug) {
    return { ok: false, error: "Confirmation payload is missing a valid repository slug." };
  }
  if (typeof raw.isPrivate !== "boolean") {
    return { ok: false, error: "Confirmation payload is missing repository visibility." };
  }
  if (
    !isNonEmptyTrimmedString(raw.remote) ||
    !isNonEmptyTrimmedString(raw.targetBranch) ||
    !isNonEmptyTrimmedString(raw.baseBranch)
  ) {
    return { ok: false, error: "Confirmation payload is missing remote or branch names." };
  }
  if (typeof raw.createBranch !== "boolean") {
    return { ok: false, error: "Confirmation payload is missing createBranch flag." };
  }
  if (!isNonEmptySafePathArray(raw.filesToStage) || !isNonEmptySafePathArray(raw.expectedCommitPaths)) {
    return { ok: false, error: "Confirmation payload contains invalid staged or commit file paths." };
  }
  if (typeof raw.aheadCount !== "number" || !Number.isSafeInteger(raw.aheadCount) || raw.aheadCount < 0) {
    return { ok: false, error: "Confirmation payload contains an invalid ahead commit count." };
  }

  let existingPrNumber: number | null = null;
  let existingPrUrl: string | null = null;
  if (raw.existingPrNumber !== null || raw.existingPrUrl !== null) {
    if (
      typeof raw.existingPrNumber !== "number" ||
      !Number.isSafeInteger(raw.existingPrNumber) ||
      raw.existingPrNumber <= 0 ||
      typeof raw.existingPrUrl !== "string" ||
      !isValidExistingPrUrl(raw.existingPrUrl, parsedSlug.slug, raw.existingPrNumber)
    ) {
      return { ok: false, error: "Confirmation payload contains an invalid or mismatched existing PR URL." };
    }
    existingPrNumber = raw.existingPrNumber;
    existingPrUrl = raw.existingPrUrl;
    if (raw.createBranch) {
      return { ok: false, error: "Confirmation payload cannot both create a new branch and update an existing PR." };
    }
  }

  if (
    typeof raw.commitMessage !== "string" ||
    typeof raw.prTitle !== "string" ||
    typeof raw.prBody !== "string" ||
    typeof raw.draft !== "boolean"
  ) {
    return { ok: false, error: "Confirmation payload is missing PR or commit text fields." };
  }

  const warnings = parseWarnings(raw.warnings);
  if (!warnings) {
    return { ok: false, error: "Confirmation payload contains malformed preflight warnings." };
  }

  if (typeof raw.dwellMs !== "number" || !Number.isFinite(raw.dwellMs) || raw.dwellMs < 0) {
    return { ok: false, error: "Confirmation payload contains an invalid confirmation dwell duration." };
  }

  return {
    ok: true,
    payload: {
      repoSlug: parsedSlug.slug,
      isPrivate: raw.isPrivate,
      remote: raw.remote,
      targetBranch: raw.targetBranch,
      createBranch: raw.createBranch,
      baseBranch: raw.baseBranch,
      filesToStage: [...raw.filesToStage],
      expectedCommitPaths: [...raw.expectedCommitPaths],
      aheadCount: raw.aheadCount,
      existingPrNumber,
      existingPrUrl,
      commitMessage: raw.commitMessage,
      prTitle: raw.prTitle,
      prBody: raw.prBody,
      draft: raw.draft,
      warnings,
      dwellMs: raw.dwellMs === 0 ? 0 : raw.dwellMs,
    },
  };
}

/** Validate user-edited confirmation fields before submitting back to the Ship backend. */
export function validateConfirmEdits(input: {
  prTitle: string;
  prBody: string;
  commitMessage: string;
  draft: boolean;
  requiresCommit: boolean;
  isExistingPr: boolean;
}): { ok: true; submission: PublishConfirmSubmission } | { ok: false; errors: PublishConfirmFieldErrors } {
  const errors: PublishConfirmFieldErrors = {};
  const prTitle = input.prTitle.trim();
  const prBody = input.prBody.trim();
  const commitMessage = input.commitMessage.trim();

  if (!input.isExistingPr) {
    if (!prTitle) {
      errors.prTitle = "PR title cannot be empty.";
    } else if (prTitle.length > MAX_PR_TITLE_CHARS) {
      errors.prTitle = `PR title cannot exceed ${MAX_PR_TITLE_CHARS} characters.`;
    } else if (TITLE_CTRL_RE.test(prTitle) || stripInvisible(prTitle) !== prTitle) {
      errors.prTitle = "PR title contains disallowed line breaks, control, or invisible characters.";
    } else {
      const titleSecret = findSecrets(prTitle)[0];
      if (titleSecret) {
        errors.prTitle = `Potential secret detected in PR title (${titleSecret.kind}).`;
      }
    }

    if (!prBody) {
      errors.prBody = "PR description cannot be empty.";
    } else if (prBody.length > MAX_PR_BODY_CHARS) {
      errors.prBody = `PR description cannot exceed ${MAX_PR_BODY_CHARS} characters.`;
    } else if (BODY_CTRL_RE.test(prBody) || stripInvisible(prBody) !== prBody) {
      errors.prBody = "PR description contains disallowed control, separator, or invisible characters.";
    } else {
      const bodySecret = findSecrets(prBody)[0];
      if (bodySecret) {
        errors.prBody = `Potential secret detected in PR description (${bodySecret.kind}).`;
      }
    }

    if (!errors.prTitle && !errors.prBody) {
      const combinedSecret = findSecrets(`${prTitle}\n${prBody}`)[0];
      if (combinedSecret) {
        if (combinedSecret.line === 1) {
          errors.prTitle = `Potential secret detected in PR title (${combinedSecret.kind}).`;
        } else {
          errors.prBody = `Potential secret detected in PR description (${combinedSecret.kind}).`;
        }
      }
    }
  }

  if (input.requiresCommit) {
    const cmCheck = validateCommitMessage(commitMessage);
    if (!cmCheck.ok) {
      errors.commitMessage = `Invalid commit message: ${cmCheck.reason ?? "validation failed"}`;
    }
  }

  if (errors.prTitle || errors.prBody || errors.commitMessage) {
    return { ok: false, errors };
  }

  if (input.isExistingPr) {
    return {
      ok: true,
      submission: {
        approved: true,
        ...(input.requiresCommit ? { commitMessage } : {}),
      },
    };
  }

  return {
    ok: true,
    submission: {
      approved: true,
      prTitle,
      prBody,
      ...(input.requiresCommit ? { commitMessage } : {}),
      draft: input.draft,
    },
  };
}
