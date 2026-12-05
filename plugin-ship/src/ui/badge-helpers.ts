import { stripInvisible } from "../safety/invisible.js";

export type ShipBadgeTone = "is-ok" | "is-warn" | "is-err" | "is-info" | "is-neu";

const MAX_AUDIT_DETAIL_JSON_CHARS = 16_384;
const MAX_SUMMARY_ITEMS = 3;
const MAX_SUMMARY_KEY_CHARS = 32;
const MAX_SUMMARY_VALUE_CHARS = 80;

function normalizeWellFormedUtf16(value: string): string {
  let out = "";
  let lastClean = 0;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        i += 1;
        continue;
      }
      out += value.slice(lastClean, i) + "\uFFFD";
      lastClean = i + 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      out += value.slice(lastClean, i) + "\uFFFD";
      lastClean = i + 1;
    }
  }
  return lastClean === 0 ? value : out + value.slice(lastClean);
}

function sanitizeInlineText(raw: string, maxChars: number): string {
  // Normalize malformed UTF-16 before stripping invisible chars so separated lone surrogates cannot fuse into tag chars.
  const cleaned = stripInvisible(normalizeWellFormedUtf16(raw))
    .replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  if (!cleaned) return "";

  const truncLimit = maxChars - 1;
  let full = "";
  let truncEnd = 0;
  let width = 0;

  for (const cp of cleaned) {
    const escaped = cp === "\\" || cp === "=" || cp === "·";
    const tokenWidth = escaped ? 2 : 1;
    if (width + tokenWidth > maxChars) {
      return `${full.slice(0, truncEnd).trimEnd()}…`;
    }
    full += escaped ? `\\${cp}` : cp;
    width += tokenWidth;
    if (width <= truncLimit) {
      truncEnd = full.length;
    }
  }

  return full;
}

/**
 * Map a PR Steward watch state string to its CSS pill tone class.
 */
export function watchStateTone(state: string | null | undefined): ShipBadgeTone {
  switch ((state ?? "").trim().toLowerCase()) {
    case "ready":
    case "merged":
      return "is-ok";
    case "needs_human":
    case "paused":
    case "waking":
      return "is-warn";
    case "stopped":
    case "closed":
      return "is-err";
    case "working":
    case "watching":
      return "is-info";
    default:
      return "is-neu";
  }
}

/**
 * Map a review or approvals verdict string (event name or GitHub state) to its CSS pill tone class.
 */
export function verdictTone(verdict: string | null | undefined): ShipBadgeTone {
  switch ((verdict ?? "").trim().toUpperCase()) {
    case "APPROVE":
    case "APPROVED":
      return "is-ok";
    case "REQUEST_CHANGES":
    case "CHANGES_REQUESTED":
    case "CHANGES":
      return "is-err";
    case "COMMENT":
    case "COMMENTED":
      return "is-warn";
    default:
      return "is-neu";
  }
}

/**
 * Format an epoch millisecond timestamp as local `HH:MM`, or `"—"` for non-finite / invalid inputs.
 */
export function formatShortTime(ts: number): string {
  if (typeof ts !== "number" || !Number.isFinite(ts)) {
    return "—";
  }
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) {
    return "—";
  }
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

/**
 * Summarize up to three bounded, sanitized scalar entries from a JSON audit detail object.
 */
export function summarizeAuditDetail(detailJson: string): string {
  if (
    typeof detailJson !== "string" ||
    detailJson.length === 0 ||
    detailJson.length > MAX_AUDIT_DETAIL_JSON_CHARS
  ) {
    return "";
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(detailJson);
  } catch {
    return "";
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return "";
  }

  const parts: string[] = [];
  for (const [rawKey, v] of Object.entries(parsed as Record<string, unknown>)) {
    let valText: string | null = null;
    if (typeof v === "string") {
      valText = sanitizeInlineText(v, MAX_SUMMARY_VALUE_CHARS);
      if (!valText) continue;
    } else if (typeof v === "number") {
      if (!Number.isFinite(v)) continue;
      valText = String(v);
    } else if (typeof v === "boolean") {
      valText = String(v);
    } else {
      continue;
    }

    const keyText = sanitizeInlineText(rawKey, MAX_SUMMARY_KEY_CHARS);
    if (!keyText) continue;

    parts.push(`${keyText}=${valText}`);
    if (parts.length >= MAX_SUMMARY_ITEMS) break;
  }

  return parts.join(" · ");
}
