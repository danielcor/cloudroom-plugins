import { types } from "node:util";
import { stripInvisible } from "../safety/invisible.js";
import { isSecretFilename } from "../safety/never-edit.js";
import { findSecrets } from "../safety/secrets.js";

/** Maximum allowed raw UTF-8 bytes for a single file's content string. */
export const MAX_FILE_CONTENT_BYTES = 4 * 1024 * 1024;

/** Notice emitted when a file's current or previous path matches a secret/key filename. */
export const WITHHELD_SECRET_FILE_NOTICE =
  "[FILE CONTENT WITHHELD: secret or key file excluded]";
/** Notice emitted when a file contains an unclosed, nested, or mismatched PEM private key block. */
export const WITHHELD_PEM_NOTICE =
  "[FILE CONTENT WITHHELD: incomplete or mismatched private key block]";
/** Notice emitted when a non-secret file is flagged binary or contains NUL bytes. */
export const BINARY_FILE_NOTICE = "[BINARY FILE CONTENT OMITTED]";
/** Notice emitted when a non-secret file's content is unavailable (`null`). */
export const OMITTED_CONTENT_NOTICE = "[FILE CONTENT OMITTED]";

/** Structured full-file content input accepted by `redactFileContent`. */
export interface FileContentInput {
  path: string;
  previousPath?: string | null;
  content: string | null;
  isBinary?: boolean;
}

/** Terminal classification produced by `redactFileContent`. */
export type RedactedFileContentStatus =
  | "redacted"
  | "binary"
  | "omitted"
  | "withheld_secret_file"
  | "withheld_incomplete_pem";

/** Immutable full-file redaction outcome returned by `redactFileContent`. */
export interface RedactedFileContent {
  readonly path: string;
  readonly previousPath: string | null;
  readonly status: RedactedFileContentStatus;
  readonly text: string;
  readonly redactedLines: number;
}

const CANONICAL_ARRAY_INDEX_RE = /^(?:0|[1-9]\d{0,9})$/u;
const SECRETS_LINE_SPLIT_RE = /\r\n?|\u2028|\u2029/gu;
const PEM_MARKER_RE =
  /-----(BEGIN|END) ([A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?)-----/gu;

const CONSUMED_ENTRY_KEYS: ReadonlySet<string> = new Set<string>([
  "path",
  "previousPath",
  "content",
  "isBinary",
]);
const REQUIRED_ENTRY_KEYS: ReadonlySet<string> = new Set<string>([
  "path",
  "content",
]);

function appendElement<T>(arr: T[], value: T): void {
  const desc: PropertyDescriptor = Object.create(null);
  desc.value = value;
  desc.writable = true;
  desc.enumerable = true;
  desc.configurable = true;
  Object.defineProperty(arr, arr.length, desc);
}

function hasUnsafeNumericPropOnProto(proto: object): boolean {
  for (const key of Object.getOwnPropertyNames(proto)) {
    if (!CANONICAL_ARRAY_INDEX_RE.test(key)) {
      continue;
    }
    if (Number(key) < 0xffffffff) {
      return true;
    }
  }
  return false;
}

function assertCleanRuntimePrototype(): void {
  if (
    hasUnsafeNumericPropOnProto(Array.prototype) ||
    hasUnsafeNumericPropOnProto(Object.prototype)
  ) {
    throw new Error("Unsafe inherited numeric array property detected on runtime prototype.");
  }
}

function isPlainObjectBase(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || types.isProxy(value) || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    return false;
  }
  return Object.getOwnPropertySymbols(value).length === 0;
}

function snapshotPlainObject(
  value: unknown,
  consumedKeys: ReadonlySet<string>,
  requiredKeys: ReadonlySet<string>,
  label: string,
): Record<string, unknown> {
  if (!isPlainObjectBase(value)) {
    throw new Error(`Invalid ${label}: expected plain object.`);
  }
  const out: Record<string, unknown> = Object.create(null);
  for (const key of Object.getOwnPropertyNames(value)) {
    const desc = Object.getOwnPropertyDescriptor(value, key);
    if (!desc || !Object.hasOwn(desc, "value")) {
      throw new Error(`Invalid ${label}: accessor properties are disallowed.`);
    }
    if (!consumedKeys.has(key)) {
      continue;
    }
    if (!desc.enumerable) {
      throw new Error(`Invalid ${label}: consumed property must be an enumerable data property.`);
    }
    out[key] = desc.value;
  }
  for (const reqKey of requiredKeys) {
    if (!Object.hasOwn(out, reqKey)) {
      throw new Error(`Invalid ${label}: missing required field "${reqKey}".`);
    }
  }
  return out;
}

function stripLoneSurrogates(value: string): string {
  let hasLone = false;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) {
        hasLone = true;
        break;
      }
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      hasLone = true;
      break;
    }
  }
  if (!hasLone) {
    return value;
  }
  let out = "";
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += value.slice(i, i + 2);
        i += 1;
      }
    } else if (code < 0xdc00 || code > 0xdfff) {
      out += value[i]!;
    }
  }
  return out;
}

function advancePemState(
  currentLabel: string | null,
  visibleLine: string,
):
  | { readonly ok: true; readonly nextLabel: string | null; readonly touchedPem: boolean }
  | { readonly ok: false } {
  let label = currentLabel;
  let touchedPem = currentLabel !== null;
  PEM_MARKER_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = PEM_MARKER_RE.exec(visibleLine)) !== null) {
    const kind = match[1]!;
    const markerLabel = match[2]!;
    touchedPem = true;
    if (kind === "BEGIN") {
      if (label !== null) {
        return { ok: false };
      }
      label = markerLabel;
    } else {
      if (label === null || label !== markerLabel) {
        return { ok: false };
      }
      label = null;
    }
  }
  return { ok: true, nextLabel: label, touchedPem };
}

function frozenContentResult(
  path: string,
  previousPath: string | null,
  status: RedactedFileContentStatus,
  text: string,
  redactedLines: number,
): RedactedFileContent {
  return Object.freeze({ path, previousPath, status, text, redactedLines });
}

/**
 * Validate and redact a complete pre/post-change file's contents from line 1 to EOF:
 * excludes secret filenames on both `path` and `previousPath`, omits binary or NUL-byte files
 * and unavailable contents, maps `findSecrets` findings accurately across LF/CRLF/U+2028/U+2029,
 * and enforces full-file balanced PEM private key blocks with exact BEGIN/END label matching.
 */
export function redactFileContent(entry: FileContentInput): RedactedFileContent {
  assertCleanRuntimePrototype();

  const snap = snapshotPlainObject(
    entry,
    CONSUMED_ENTRY_KEYS,
    REQUIRED_ENTRY_KEYS,
    "file content entry",
  );

  const path = snap.path;
  if (typeof path !== "string" || path.length === 0) {
    throw new Error("Invalid file content entry: path must be a non-empty string.");
  }

  let previousPath: string | null = null;
  if (Object.hasOwn(snap, "previousPath") && snap.previousPath !== undefined && snap.previousPath !== null) {
    if (typeof snap.previousPath !== "string" || snap.previousPath.length === 0) {
      throw new Error("Invalid file content entry: previousPath must be a non-empty string or null.");
    }
    previousPath = snap.previousPath;
  }

  let isBinary = false;
  if (Object.hasOwn(snap, "isBinary") && snap.isBinary !== undefined) {
    if (typeof snap.isBinary !== "boolean") {
      throw new Error("Invalid file content entry: isBinary must be a boolean.");
    }
    isBinary = snap.isBinary;
  }

  const content = snap.content;
  if (content !== null && typeof content !== "string") {
    throw new Error("Invalid file content entry: content must be a string or null.");
  }
  if (typeof content === "string" && Buffer.byteLength(content, "utf8") > MAX_FILE_CONTENT_BYTES) {
    throw new Error(
      `Invalid file content entry: content exceeds maximum byte limit (${MAX_FILE_CONTENT_BYTES}).`,
    );
  }

  if (isSecretFilename(path) || (previousPath !== null && isSecretFilename(previousPath))) {
    return frozenContentResult(path, previousPath, "withheld_secret_file", WITHHELD_SECRET_FILE_NOTICE, 0);
  }
  if (isBinary || (typeof content === "string" && content.includes("\0"))) {
    return frozenContentResult(path, previousPath, "binary", BINARY_FILE_NOTICE, 0);
  }
  if (content === null) {
    return frozenContentResult(path, previousPath, "omitted", OMITTED_CONTENT_NOTICE, 0);
  }
  if (content.length === 0) {
    return frozenContentResult(path, previousPath, "redacted", "", 0);
  }

  const safeContent = stripLoneSurrogates(content);
  const hasTrailingNewline = safeContent.endsWith("\n");
  const rawLines = (hasTrailingNewline ? safeContent.slice(0, -1) : safeContent).split("\n");

  const lfLines: string[] = [];
  const subLineToLfLine: number[] = [];
  for (let i = 0; i < rawLines.length; i++) {
    const seg = rawLines[i]!;
    const hadFollowingLf = i < rawLines.length - 1 || hasTrailingNewline;
    const lfLine = hadFollowingLf && seg.endsWith("\r") ? seg.slice(0, -1) : seg;
    appendElement(lfLines, lfLine);
    const subCount = lfLine.split(SECRETS_LINE_SPLIT_RE).length;
    for (let s = 0; s < subCount; s++) {
      appendElement(subLineToLfLine, i);
    }
  }

  const secretKindByLfLine = new Map<number, string>();
  const findings = findSecrets(safeContent);
  for (let f = 0; f < findings.length; f++) {
    const finding = findings[f]!;
    const lfIdx = subLineToLfLine[finding.line - 1];
    if (lfIdx !== undefined && !secretKindByLfLine.has(lfIdx)) {
      secretKindByLfLine.set(lfIdx, finding.kind);
    }
  }

  const out: string[] = [];
  let pemLabel: string | null = null;
  let redactedLines = 0;

  for (let i = 0; i < lfLines.length; i++) {
    const lfLine = lfLines[i]!;
    const pemRes = advancePemState(pemLabel, stripInvisible(lfLine));
    if (!pemRes.ok) {
      return frozenContentResult(path, previousPath, "withheld_incomplete_pem", WITHHELD_PEM_NOTICE, 0);
    }
    pemLabel = pemRes.nextLabel;
    if (pemRes.touchedPem) {
      appendElement(out, "[REDACTED: private key block]");
      redactedLines += 1;
    } else if (secretKindByLfLine.has(i)) {
      appendElement(out, `[REDACTED: ${secretKindByLfLine.get(i)!}]`);
      redactedLines += 1;
    } else {
      appendElement(out, lfLine);
    }
  }

  if (pemLabel !== null) {
    return frozenContentResult(path, previousPath, "withheld_incomplete_pem", WITHHELD_PEM_NOTICE, 0);
  }

  const joined = out.join("\n");
  return frozenContentResult(
    path,
    previousPath,
    "redacted",
    hasTrailingNewline ? `${joined}\n` : joined,
    redactedLines,
  );
}
