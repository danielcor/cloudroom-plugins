import { createHmac, timingSafeEqual } from "node:crypto";
import { types } from "node:util";
import { INVISIBLE_SOURCE } from "./safety/invisible.js";

export const SHIP_WEBHOOK_PATH = "/api/v1/plugins/ship/http/webhook/github";
export const MAX_WEBHOOK_SECRET_LENGTH = 4096;
export const MAX_WEBHOOK_EVENT_LENGTH = 128;

const SUPPORTED_GITHUB_WEBHOOK_EVENT_LIST = [
  "pull_request",
  "check_run",
  "check_suite",
  "issue_comment",
  "pull_request_review",
  "pull_request_review_comment",
] as const;

export const SUPPORTED_GITHUB_WEBHOOK_EVENTS: ReadonlySet<string> = new Set(
  SUPPORTED_GITHUB_WEBHOOK_EVENT_LIST,
);

const PRIVATE_SUPPORTED_WEBHOOK_EVENTS: ReadonlySet<string> = new Set(
  SUPPORTED_GITHUB_WEBHOOK_EVENT_LIST,
);

const GITHUB_SIGNATURE_PREFIX = "sha256=";
const SHA256_DIGEST_BYTES = 32;
const GITHUB_SIGNATURE_256_LENGTH = GITHUB_SIGNATURE_PREFIX.length + SHA256_DIGEST_BYTES * 2;
const GITHUB_SIGNATURE_256_RE = /^sha256=([0-9a-fA-F]{64})$/u;
const EVENT_CONTROL_RE = /[\u0000-\u001F\u007F-\u009F\u2028\u2029]/u;
const INVISIBLE_RE = new RegExp(INVISIBLE_SOURCE, "u");
const ASCII_EVENT_NAME_RE = /^[A-Za-z][A-Za-z0-9_]{0,63}$/u;

function hasLoneSurrogate(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 >= value.length) return true;
      const next = value.charCodeAt(i + 1);
      if (next < 0xdc00 || next > 0xdfff) return true;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function isUsableUint8Array(value: unknown): value is Uint8Array {
  if (!types.isUint8Array(value)) return false;
  try {
    // Invokes ECMAScript ValidateTypedArray to reject detached and out-of-bounds views while allowing empty views.
    Uint8Array.prototype.at.call(value, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Verify GitHub `X-Hub-Signature-256` (`sha256=<64-hex>`).
 * Uses constant-time `timingSafeEqual` for comparing the two 32-byte HMAC-SHA256 digests; input/secret validation and UTF-8 encoding occur beforehand.
 * Fails closed without throwing on invalid runtime types, detached/out-of-bounds views, blank secrets, malformed headers, or lone surrogates.
 */
export function verifyGitHubWebhookSignature(
  rawBody: string | Uint8Array,
  signatureHeader: string | null | undefined,
  secret: string,
): boolean {
  if (
    typeof secret !== "string" ||
    secret.length === 0 ||
    secret.length > MAX_WEBHOOK_SECRET_LENGTH
  ) {
    return false;
  }
  if (
    typeof signatureHeader !== "string" ||
    signatureHeader.length !== GITHUB_SIGNATURE_256_LENGTH
  ) {
    return false;
  }

  const match = GITHUB_SIGNATURE_256_RE.exec(signatureHeader);
  if (!match) return false;

  if (secret.trim().length === 0 || hasLoneSurrogate(secret)) {
    return false;
  }

  let bodyBytes: Uint8Array;
  if (typeof rawBody === "string") {
    if (hasLoneSurrogate(rawBody)) return false;
    bodyBytes = Buffer.from(rawBody, "utf8");
  } else if (isUsableUint8Array(rawBody)) {
    bodyBytes = rawBody;
  } else {
    return false;
  }

  const providedDigest = Buffer.from(match[1]!, "hex");
  const expectedDigest = createHmac("sha256", Buffer.from(secret, "utf8"))
    .update(bodyBytes)
    .digest();

  if (
    providedDigest.length !== SHA256_DIGEST_BYTES ||
    expectedDigest.length !== SHA256_DIGEST_BYTES
  ) {
    return false;
  }

  return timingSafeEqual(providedDigest, expectedDigest);
}

/**
 * Classify a GitHub `X-GitHub-Event` header strictly into `ping`, `trigger`, or `ignore`.
 */
export function classifyGitHubWebhookEvent(
  eventHeader: string | null | undefined,
): "ping" | "trigger" | "ignore" {
  if (
    typeof eventHeader !== "string" ||
    eventHeader.length === 0 ||
    eventHeader.length > MAX_WEBHOOK_EVENT_LENGTH
  ) {
    return "ignore";
  }
  if (
    hasLoneSurrogate(eventHeader) ||
    EVENT_CONTROL_RE.test(eventHeader) ||
    INVISIBLE_RE.test(eventHeader)
  ) {
    return "ignore";
  }

  const trimmed = eventHeader.replace(/^ +| +$/gu, "");
  if (!ASCII_EVENT_NAME_RE.test(trimmed)) {
    return "ignore";
  }

  const normalized = trimmed.toLowerCase();
  if (normalized === "ping") return "ping";
  if (PRIVATE_SUPPORTED_WEBHOOK_EVENTS.has(normalized)) return "trigger";
  return "ignore";
}
