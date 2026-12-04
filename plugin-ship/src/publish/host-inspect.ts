import { mkdtemp, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
  OID_RE,
  assertSupportedGitVersion,
  buildEffectiveGitEnvs,
  createScratchGitDir,
  inspectCheckoutAt,
  runStatusInScratchGitDir,
  stripGitOutputLineDelimiter,
} from "../../host.js";
import type { CheckoutInspection } from "../contract.js";
import {
  defaultGhExec,
  ghFetchRepoMeta,
  ghFindOpenPr,
  parseGitHubRemoteUrl,
  type AuthorGitExec,
  type GhExec,
  type PullRequestSummary,
  type RepoMeta,
} from "../github/client.js";
import { SAFE_GIT_FLAGS, defaultGitExec, mergeEnv, runProcess } from "../safety/git-exec.js";
import {
  collectLocalSecrets,
  findLocalSecretMatch,
  type LocalSecret,
  type LocalSecretCollection,
} from "../safety/local-secrets.js";
import { stripInvisible } from "../safety/never-edit.js";
import { findSecrets } from "../safety/secrets.js";
import { DISPOSABLE_INDEX_GIT_ARGS, pathEntryExistsNoFollow } from "./git-tx.js";
import {
  computeFileFingerprint,
  hasDisallowedUrlCredentials,
  hasSymlinkParentSegment,
  isSafeCheckoutRelPath,
  queryPushUrls,
  resolveApprovedPushBaseSha,
} from "./host-transport.js";
import { decodeStrictUtf8NulPaths } from "./preflight.js";
import type { InspectPublishContextOutput } from "./publisher.js";

const MAX_DIFF_TEXT_BYTES = 16_384;
const PREVIEW_DIFF_MAX_BUFFER = 2 * 1024 * 1024;
const DIFF_SCAN_MAX_BUFFER = 10 * 1024 * 1024;
const INSPECT_TIMEOUT_MS = 20_000;
const MAX_OUTGOING_BLOBS = 500;
const MAX_SINGLE_BLOB_BYTES = 1 * 1024 * 1024;
const MAX_TOTAL_BLOB_BYTES = 8 * 1024 * 1024;

export interface HostInspectDeps {
  env?: NodeJS.ProcessEnv;
  execGh?: GhExec;
  execAuthorGit?: AuthorGitExec;
  platform?: NodeJS.Platform;
}

/** Merge multiple point-in-time `LocalSecretCollection` snapshots by union without dropping early secrets or incompleteness flags. */
export function mergeLocalSecretCollections(
  ...collections: readonly LocalSecretCollection[]
): LocalSecretCollection {
  const secrets: LocalSecret[] = [];
  const seenSecrets = new Set<string>();
  const incompleteReasons: string[] = [];
  const seenReasons = new Set<string>();
  let incomplete = false;

  for (const col of collections) {
    if (col.incomplete) incomplete = true;
    for (const secret of col.secrets) {
      const key = `${secret.name}\0${secret.value}`;
      if (!seenSecrets.has(key)) {
        seenSecrets.add(key);
        secrets.push(secret);
      }
    }
    for (const reason of col.incompleteReasons) {
      if (!seenReasons.has(reason)) {
        seenReasons.add(reason);
        incompleteReasons.push(reason);
      }
    }
  }

  return { secrets, incomplete, incompleteReasons };
}

function stringContainsSecret(text: string, localSecrets: LocalSecretCollection): boolean {
  return text !== "" && (findSecrets(text).length > 0 || findLocalSecretMatch(text, localSecrets.secrets) !== null);
}

const SAFE_INCOMPLETE_REASON_CODES = new Set([
  "budget_exceeded",
  "truncated",
  "non_regular",
  "unreadable",
  "unreadable_dir",
  "parse_error",
]);

function formatSafeIncompleteReason(reasons: readonly string[]): string {
  const first = reasons[0] ?? "";
  const colonIdx = first.indexOf(":");
  const code = colonIdx === -1 ? first : first.slice(0, colonIdx);
  return `local_secrets_incomplete:${SAFE_INCOMPLETE_REASON_CODES.has(code) ? code : "unknown"}`;
}

function buildIncompleteSecretsRefusal(localSecrets: LocalSecretCollection): InspectPublishContextOutput {
  return {
    inspection: {
      root: "",
      gitDir: "",
      commonDir: "",
      headSha: null,
      branch: null,
      isDetached: false,
      isClean: false,
      inProgressOp: null,
      remotes: [],
      changedFiles: [],
      hardLinks: [],
      submodules: [],
      gitDirLinkIssue: null,
    },
    remoteName: "",
    rawPushRemoteUrl: "",
    pushUrlCount: 0,
    repoMeta: null,
    existingPr: null,
    inspectedBaseBranch: "",
    inspectedBaseSha: null,
    aheadCount: 0,
    commitSubjects: [],
    diffText: "",
    diffSecretFinding: null,
    localSecretMatchSource: formatSafeIncompleteReason(localSecrets.incompleteReasons),
    fileFingerprints: {},
    directoryPaths: [],
    trackedIndexPaths: [],
    stagedFiles: [],
    candidateCommitPaths: [],
    candidateTreeOid: null,
    indexTreeOid: "",
    hasInvalidUtf8Paths: false,
  };
}

/**
 * Redact every copy of secret-bearing refs, paths, metadata strings, diff previews, and commit subjects
 * across an `InspectPublishContextOutput` response using deterministic collision-free placeholders.
 */
export function redactInspectPublishContextOutput(
  output: InspectPublishContextOutput,
  localSecrets: LocalSecretCollection,
): InspectPublishContextOutput {
  if (localSecrets.incomplete) {
    return buildIncompleteSecretsRefusal(localSecrets);
  }
  const allStrings = new Set<string>();
  const recordString = (s: string | null | undefined): void => {
    if (typeof s === "string" && s !== "") {
      allStrings.add(s);
    }
  };

  recordString(output.inspection.root);
  recordString(output.inspection.gitDir);
  recordString(output.inspection.commonDir);
  recordString(output.inspection.branch);
  recordString(output.inspection.gitDirLinkIssue);
  for (const p of output.inspection.changedFiles) recordString(p);
  for (const p of output.inspection.hardLinks) recordString(p);
  for (const p of output.inspection.submodules) recordString(p);
  for (const r of output.inspection.remotes) {
    recordString(r.name);
    recordString(r.url);
  }

  recordString(output.remoteName);
  recordString(output.rawPushRemoteUrl);
  recordString(output.inspectedBaseBranch);
  recordString(output.localSecretMatchSource);
  for (const k of Object.keys(output.fileFingerprints)) recordString(k);
  for (const p of output.directoryPaths) recordString(p);
  for (const p of output.trackedIndexPaths) recordString(p);
  for (const p of output.stagedFiles) recordString(p);
  for (const p of output.candidateCommitPaths) recordString(p);
  for (const s of output.commitSubjects) recordString(s);

  if (output.repoMeta !== null) {
    recordString(output.repoMeta.slug);
    recordString(output.repoMeta.owner);
    recordString(output.repoMeta.name);
    recordString(output.repoMeta.defaultBranch);
    recordString(output.repoMeta.parentSlug);
    recordString(output.repoMeta.viewerLogin);
    recordString(output.repoMeta.viewerPermission);
  }
  if (output.existingPr !== null) {
    recordString(output.existingPr.url);
    recordString(output.existingPr.title);
    recordString(output.existingPr.headRefName);
    recordString(output.existingPr.baseRefName);
    recordString(output.existingPr.authorLogin);
    for (const l of output.existingPr.labels) recordString(l);
  }

  const usedPlaceholders = new Set<string>(allStrings);
  let nextRedactedIdx = 0;
  const allocatePlaceholder = (): string => {
    for (;;) {
      nextRedactedIdx += 1;
      const candidate = `[REDACTED_SECRET_PATH_${nextRedactedIdx}]`;
      if (!usedPlaceholders.has(candidate)) {
        usedPlaceholders.add(candidate);
        return candidate;
      }
    }
  };

  const redactedMap = new Map<string, string>();
  const redact = (raw: string): string => {
    if (raw === "") return "";
    const cached = redactedMap.get(raw);
    if (cached !== undefined) return cached;
    if (!stringContainsSecret(raw, localSecrets)) {
      redactedMap.set(raw, raw);
      return raw;
    }
    const placeholder = allocatePlaceholder();
    redactedMap.set(raw, placeholder);
    return placeholder;
  };
  const redactNullable = (raw: string | null): string | null => (raw === null ? null : redact(raw));

  const safeInspection: CheckoutInspection = {
    ...output.inspection,
    root: redact(output.inspection.root),
    gitDir: redact(output.inspection.gitDir),
    commonDir: redact(output.inspection.commonDir),
    branch: redactNullable(output.inspection.branch),
    remotes: output.inspection.remotes.map((r) => ({
      ...r,
      name: redact(r.name),
      url: redact(r.url),
    })),
    changedFiles: output.inspection.changedFiles.map(redact),
    hardLinks: output.inspection.hardLinks.map(redact),
    submodules: output.inspection.submodules.map(redact),
    gitDirLinkIssue: redactNullable(output.inspection.gitDirLinkIssue),
  };

  const safeRepoMeta: RepoMeta | null =
    output.repoMeta === null
      ? null
      : {
          ...output.repoMeta,
          slug: redact(output.repoMeta.slug),
          owner: redact(output.repoMeta.owner),
          name: redact(output.repoMeta.name),
          defaultBranch: redact(output.repoMeta.defaultBranch),
          parentSlug: redactNullable(output.repoMeta.parentSlug),
          viewerLogin: redact(output.repoMeta.viewerLogin),
          viewerPermission: redact(output.repoMeta.viewerPermission),
        };

  const safeExistingPr: PullRequestSummary | null =
    output.existingPr === null
      ? null
      : {
          ...output.existingPr,
          url: redact(output.existingPr.url),
          title: redact(output.existingPr.title),
          headRefName: redact(output.existingPr.headRefName),
          baseRefName: redact(output.existingPr.baseRefName),
          authorLogin: redact(output.existingPr.authorLogin),
          labels: output.existingPr.labels.map(redact),
        };

  const safeFileFingerprints: Record<string, string> = {};
  for (const key of Object.keys(output.fileFingerprints)) {
    const safeKey = redact(key);
    const val = Object.getOwnPropertyDescriptor(output.fileFingerprints, key)?.value as string;
    Object.defineProperty(safeFileFingerprints, safeKey, {
      value: val,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }

  const diffHasSecret =
    output.diffText !== "" &&
    (output.diffText.includes("\0") ||
      stringContainsSecret(output.diffText, localSecrets) ||
      stringContainsSecret(extractAllDiffLineBodies(output.diffText), localSecrets));
  const subjectsHaveSecret =
    output.commitSubjects.length > 0 &&
    (stringContainsSecret(output.commitSubjects.join("\n"), localSecrets) ||
      output.commitSubjects.some((s) => stringContainsSecret(s, localSecrets)));

  return {
    ...output,
    inspection: safeInspection,
    remoteName: redact(output.remoteName),
    rawPushRemoteUrl: redact(output.rawPushRemoteUrl),
    repoMeta: safeRepoMeta,
    existingPr: safeExistingPr,
    inspectedBaseBranch: redact(output.inspectedBaseBranch),
    commitSubjects: subjectsHaveSecret ? [] : output.commitSubjects,
    diffText: diffHasSecret ? "" : output.diffText,
    localSecretMatchSource: redactNullable(output.localSecretMatchSource),
    fileFingerprints: safeFileFingerprints,
    directoryPaths: output.directoryPaths.map(redact),
    trackedIndexPaths: output.trackedIndexPaths.map(redact),
    stagedFiles: output.stagedFiles.map(redact),
    candidateCommitPaths: output.candidateCommitPaths.map(redact),
  };
}

function splitBufferOnNul(buf: Uint8Array): Buffer[] {
  const chunks: Buffer[] = [];
  let start = 0;
  for (let i = 0; i <= buf.length; i++) {
    if (i !== buf.length && buf[i] !== 0) continue;
    if (i > start) {
      chunks.push(Buffer.from(buf.subarray(start, i)));
    }
    start = i + 1;
  }
  return chunks;
}

function sliceAfterSpaces(buf: Buffer, spaceCount: number): Buffer {
  let seen = 0;
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] === 0x20) {
      seen += 1;
      if (seen === spaceCount) {
        return buf.subarray(i + 1);
      }
    }
  }
  return Buffer.alloc(0);
}

function countStatusPorcelainV2InvalidUtf8(buf: Uint8Array): number {
  let invalidCount = 0;
  const decodeOne = (slice: Uint8Array): void => {
    const decoded = decodeStrictUtf8NulPaths(slice);
    invalidCount += decoded.invalidCount;
  };
  const chunks = splitBufferOnNul(buf);
  for (let i = 0; i < chunks.length; i++) {
    const tok = chunks[i]!;
    if (tok.length === 0) continue;
    if (tok[0] === 0x23 && tok[1] === 0x20) continue;
    if (tok[0] === 0x3f && tok[1] === 0x20) {
      decodeOne(tok.subarray(2));
    } else if (tok[0] === 0x31 && tok[1] === 0x20) {
      decodeOne(sliceAfterSpaces(tok, 8));
    } else if (tok[0] === 0x32 && tok[1] === 0x20) {
      decodeOne(sliceAfterSpaces(tok, 9));
      i += 1;
      if (i < chunks.length) decodeOne(chunks[i]!);
    } else if (tok[0] === 0x75 && tok[1] === 0x20) {
      decodeOne(sliceAfterSpaces(tok, 10));
    }
  }
  return invalidCount;
}

function selectRemoteName(remotes: CheckoutInspection["remotes"], requestedRemote?: string): string {
  if (requestedRemote !== undefined) return requestedRemote;
  if (remotes.some((r) => r.name === "origin")) return "origin";
  const ghPush = remotes.find((r) => r.kind === "push" && parseGitHubRemoteUrl(r.url) !== null);
  if (ghPush) return ghPush.name;
  return remotes[0]?.name ?? "origin";
}

const UNIFIED_HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/u;

function parseUnifiedHunkCounts(line: string): { oldCount: number; newCount: number } | null {
  const match = UNIFIED_HUNK_HEADER_RE.exec(line);
  if (!match) return null;
  const oldCount = match[2] === undefined ? 1 : Number.parseInt(match[2], 10);
  const newCount = match[4] === undefined ? 1 : Number.parseInt(match[4], 10);
  if (!Number.isSafeInteger(oldCount) || !Number.isSafeInteger(newCount)) return null;
  return { oldCount, newCount };
}

function extractAllDiffLineBodies(unifiedDiff: string): string {
  const bodies: string[] = [];
  let remainingOld = 0;
  let remainingNew = 0;

  for (const line of unifiedDiff.split(/\r?\n/u)) {
    if (remainingOld > 0 || remainingNew > 0) {
      if (line.startsWith("+") && remainingNew > 0) {
        bodies.push(line.slice(1));
        remainingNew -= 1;
        continue;
      }
      if (line.startsWith("-") && remainingOld > 0) {
        bodies.push(line.slice(1));
        remainingOld -= 1;
        continue;
      }
      if (line.startsWith(" ") && remainingOld > 0 && remainingNew > 0) {
        bodies.push(line.slice(1));
        remainingOld -= 1;
        remainingNew -= 1;
        continue;
      }
      if (line.startsWith("\\")) {
        bodies.push(line);
        continue;
      }
      remainingOld = 0;
      remainingNew = 0;
    }

    const counts = parseUnifiedHunkCounts(line);
    if (counts) {
      remainingOld = counts.oldCount;
      remainingNew = counts.newCount;
    }
    bodies.push(line);
  }
  return bodies.join("\n");
}

export interface ChangedBlobPair {
  oldOid: string | null;
  newOid: string;
}

export interface ParsedRawDiffZResult {
  ok: boolean;
  pairs: ChangedBlobPair[];
  paths: string[];
  invalidUtf8Paths: string[];
  invalidUtf8Count: number;
}

const RAW_DIFF_HEADER_RE = /^:(\d{6}) (\d{6}) ([0-9a-f]{40}|[0-9a-f]{64}) ([0-9a-f]{40}|[0-9a-f]{64}) ([A-Z]\d*)$/u;

/**
 * Strictly parse NUL-terminated `git log/diff --raw --no-abbrev -z` records by record structure
 * (`header \0 path1 [\0 path2] \0`) so filenames matching `:mode mode ...` can never spoof headers.
 */
export function parseRawDiffZBuffer(buf: Buffer): ParsedRawDiffZResult {
  if (buf.length === 0) {
    return { ok: true, pairs: [], paths: [], invalidUtf8Paths: [], invalidUtf8Count: 0 };
  }
  if (buf[buf.length - 1] !== 0) {
    return { ok: false, pairs: [], paths: [], invalidUtf8Paths: [], invalidUtf8Count: 0 };
  }

  const pairs: ChangedBlobPair[] = [];
  const paths: string[] = [];
  const invalidUtf8Paths: string[] = [];
  let invalidUtf8Count = 0;
  let pos = 0;

  while (pos < buf.length) {
    const headerNul = buf.indexOf(0, pos);
    if (headerNul === -1 || headerNul === pos) {
      return { ok: false, pairs: [], paths: [], invalidUtf8Paths: [], invalidUtf8Count: 0 };
    }
    const headerStr = decodeStrictUtf8NoNul(buf.subarray(pos, headerNul));
    const match = headerStr === null ? null : RAW_DIFF_HEADER_RE.exec(headerStr);
    if (!match || match[3]!.length !== match[4]!.length) {
      return { ok: false, pairs: [], paths: [], invalidUtf8Paths: [], invalidUtf8Count: 0 };
    }
    const oldMode = match[1]!;
    const newMode = match[2]!;
    const oldOidRaw = match[3]!;
    const newOid = match[4]!;
    const status = match[5]!;
    pos = headerNul + 1;

    const pathCount = status.startsWith("R") || status.startsWith("C") ? 2 : 1;
    for (let pIdx = 0; pIdx < pathCount; pIdx++) {
      if (pos >= buf.length) {
        return { ok: false, pairs: [], paths: [], invalidUtf8Paths: [], invalidUtf8Count: 0 };
      }
      const pathNul = buf.indexOf(0, pos);
      if (pathNul === -1 || pathNul === pos) {
        return { ok: false, pairs: [], paths: [], invalidUtf8Paths: [], invalidUtf8Count: 0 };
      }
      const pathSlice = buf.subarray(pos, pathNul);
      const decodedPath = decodeStrictUtf8NoNul(pathSlice);
      if (decodedPath !== null) {
        paths.push(decodedPath);
      } else {
        invalidUtf8Count += 1;
        invalidUtf8Paths.push(pathSlice.toString("latin1"));
      }
      pos = pathNul + 1;
    }

    if (newMode === "160000" || newMode === "000000" || /^0+$/u.test(newOid) || !OID_RE.test(newOid)) {
      continue;
    }
    const oldOid =
      oldMode === "160000" ||
      oldMode === "000000" ||
      /^0+$/u.test(oldOidRaw) ||
      !OID_RE.test(oldOidRaw) ||
      status === "A"
        ? null
        : oldOidRaw;
    if (oldOid === newOid) {
      continue;
    }
    pairs.push({ oldOid, newOid });
  }

  return { ok: true, pairs, paths, invalidUtf8Paths, invalidUtf8Count };
}

function countSubstringOccurrences(haystack: string, needle: string): number {
  if (needle === "") return 0;
  let count = 0;
  let pos = 0;
  while (pos <= haystack.length - needle.length) {
    const idx = haystack.indexOf(needle, pos);
    if (idx === -1) break;
    count += 1;
    pos = idx + 1;
  }
  return count;
}

function findNewSecretFindingInBlobPair(
  oldText: string | null,
  newText: string,
): { kind: string; line: number } | null {
  const newFindings = findSecrets(newText);
  if (newFindings.length === 0) return null;
  if (oldText === null) return newFindings[0]!;

  const oldLines = oldText.split(/\r\n?|\n|\u2028|\u2029/gu);
  const newLines = newText.split(/\r\n?|\n|\u2028|\u2029/gu);
  const oldCounts = new Map<string, number>();
  for (const finding of findSecrets(oldText)) {
    const lineText = oldLines[finding.line - 1] ?? "";
    const key = `${finding.kind}\0${lineText}`;
    oldCounts.set(key, (oldCounts.get(key) ?? 0) + 1);
  }
  for (const finding of newFindings) {
    const lineText = newLines[finding.line - 1] ?? "";
    const key = `${finding.kind}\0${lineText}`;
    const remaining = oldCounts.get(key) ?? 0;
    if (remaining > 0) {
      oldCounts.set(key, remaining - 1);
    } else {
      return finding;
    }
  }
  return null;
}

function findNewLocalSecretInBlobPair(
  oldText: string | null,
  newText: string,
  localSecrets: readonly LocalSecret[],
): string | null {
  if (localSecrets.length === 0) return null;
  if (oldText === null) {
    return findLocalSecretMatch(newText, localSecrets);
  }
  const newNorm = newText.replace(/\r\n?/gu, "\n");
  const newClean = stripInvisible(newNorm);
  let oldNorm: string | null = null;
  let oldClean: string | null = null;

  for (const secret of localSecrets) {
    if (secret.value === "") continue;
    if (
      newText.includes(secret.value) &&
      countSubstringOccurrences(newText, secret.value) > countSubstringOccurrences(oldText, secret.value)
    ) {
      return secret.name;
    }
    const normSecret = secret.value.replace(/\r\n?/gu, "\n");
    if (normSecret !== "" && newNorm.includes(normSecret)) {
      oldNorm ??= oldText.replace(/\r\n?/gu, "\n");
      if (countSubstringOccurrences(newNorm, normSecret) > countSubstringOccurrences(oldNorm, normSecret)) {
        return secret.name;
      }
    }
    const cleanSecret = stripInvisible(normSecret);
    if (cleanSecret !== "" && newClean.includes(cleanSecret)) {
      oldNorm ??= oldText.replace(/\r\n?/gu, "\n");
      oldClean ??= stripInvisible(oldNorm);
      if (countSubstringOccurrences(newClean, cleanSecret) > countSubstringOccurrences(oldClean, cleanSecret)) {
        return secret.name;
      }
    }
  }
  return null;
}

const STRICT_UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });

function decodeStrictUtf8NoNul(buf: Uint8Array): string | null {
  if (buf.includes(0)) return null;
  try {
    return STRICT_UTF8_DECODER.decode(buf);
  } catch {
    return null;
  }
}

interface ParsedCatFileBatchResult {
  ok: boolean;
  truncated?: boolean;
  blobs: Buffer[];
}

function parseCatFileBatchBuffer(buf: Buffer, expectedOids: readonly string[]): ParsedCatFileBatchResult {
  const blobs: Buffer[] = [];
  let offset = 0;
  for (const expectedOid of expectedOids) {
    const nl = buf.indexOf(0x0a, offset);
    if (nl === -1) return { ok: false, blobs };
    const header = buf.subarray(offset, nl).toString("utf8");
    const match = /^([0-9a-f]+) blob (\d+)$/u.exec(header);
    if (!match || match[1] !== expectedOid) {
      return { ok: false, blobs };
    }
    const size = Number.parseInt(match[2]!, 10);
    if (!Number.isSafeInteger(size) || size < 0 || size > MAX_SINGLE_BLOB_BYTES) {
      return { ok: false, truncated: size > MAX_SINGLE_BLOB_BYTES, blobs };
    }
    const contentStart = nl + 1;
    const contentEnd = contentStart + size;
    if (contentEnd >= buf.length || buf[contentEnd] !== 0x0a) {
      return { ok: false, blobs };
    }
    blobs.push(buf.subarray(contentStart, contentEnd));
    offset = contentEnd + 1;
  }
  if (offset !== buf.length || blobs.length !== expectedOids.length) {
    return { ok: false, blobs };
  }
  return { ok: true, blobs };
}

function parseCatFileBatchCheckLine(line: string, expectedOid: string): number | null {
  const match = /^([0-9a-f]+) (blob|commit|tree|tag|missing) (\d+)$/u.exec(line);
  if (!match || match[1] !== expectedOid || match[2] !== "blob") {
    return null;
  }
  const sz = Number.parseInt(match[3]!, 10);
  if (!Number.isSafeInteger(sz) || sz < 0) {
    return null;
  }
  return sz;
}

function truncateUtf8(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  let end = 0;
  let bytes = 0;
  for (const ch of text) {
    const b = Buffer.byteLength(ch, "utf8");
    if (bytes + b > maxBytes) break;
    bytes += b;
    end += ch.length;
  }
  return text.slice(0, end);
}

/**
 * Inspect local repository, remote metadata, candidate commit tree/paths, file fingerprints,
 * and secret scan signals without executing repo hooks/filters or mutating live index/objects.
 */
export async function inspectPublishContextAt(
  input: {
    root: string;
    remote?: string;
    baseBranch?: string;
    requestedBranch?: string;
    includeFiles?: readonly string[];
  },
  deps: HostInspectDeps = {},
): Promise<InspectPublishContextOutput> {
  const envs = buildEffectiveGitEnvs(deps.env);
  const execGh = deps.execGh ?? defaultGhExec;
  const execAuthorGit: AuthorGitExec =
    deps.execAuthorGit ??
    ((cwd, args, env) =>
      runProcess("git", [...SAFE_GIT_FLAGS, ...args], {
        cwd,
        env: env ?? envs.childEnv,
        timeoutMs: INSPECT_TIMEOUT_MS,
      }));
  const inspection = await inspectCheckoutAt(input.root, deps.env);
  const remoteName = selectRemoteName(inspection.remotes, input.remote);

  const secretEnv = deps.env ? mergeEnv(process.env, deps.env) : process.env;
  const secretHome = secretEnv.HOME || homedir();
  const readLocalSecrets = (): Promise<LocalSecretCollection> =>
    collectLocalSecrets(inspection.root, secretEnv, secretHome);

  const earlyLocalSecrets = await readLocalSecrets();
  if (earlyLocalSecrets.incomplete) {
    return buildIncompleteSecretsRefusal(earlyLocalSecrets);
  }

  if (inspection.gitDirLinkIssue !== null) {
    const earlyOutput: InspectPublishContextOutput = {
      inspection,
      remoteName,
      rawPushRemoteUrl: "",
      pushUrlCount: 0,
      repoMeta: null,
      existingPr: null,
      inspectedBaseBranch: input.baseBranch ?? "main",
      inspectedBaseSha: null,
      aheadCount: 0,
      commitSubjects: [],
      diffText: "",
      diffSecretFinding: null,
      localSecretMatchSource: null,
      fileFingerprints: {},
      directoryPaths: [],
      trackedIndexPaths: [],
      stagedFiles: [],
      candidateCommitPaths: [],
      candidateTreeOid: null,
      indexTreeOid: "",
      hasInvalidUtf8Paths: false,
    };
    return redactInspectPublishContextOutput(earlyOutput, earlyLocalSecrets);
  }

  const pushQuery = await queryPushUrls(inspection.root, remoteName, envs);
  const pushUrlCount = pushQuery.urls.length;
  const candidatePushUrl = pushUrlCount === 1 ? pushQuery.urls[0]! : "";
  const pushUrlSafeForRpc =
    pushUrlCount === 1 &&
    candidatePushUrl === candidatePushUrl.trim() &&
    !hasDisallowedUrlCredentials(candidatePushUrl) &&
    parseGitHubRemoteUrl(candidatePushUrl) !== null;
  const rawPushRemoteUrl = pushUrlSafeForRpc ? candidatePushUrl : "";

  const sanitizedPushRemotes = inspection.remotes.filter((r) => r.name === remoteName && r.kind === "push");
  const parsedRawRemote =
    pushUrlSafeForRpc && sanitizedPushRemotes.length === 1
      ? parseGitHubRemoteUrl(rawPushRemoteUrl)
      : null;
  const remoteUrlHasSecret = rawPushRemoteUrl !== "" && stringContainsSecret(rawPushRemoteUrl, earlyLocalSecrets);

  let repoMeta: RepoMeta | null = null;
  let existingPr: PullRequestSummary | null = null;
  let postRepoMetaSecrets = earlyLocalSecrets;

  if (parsedRawRemote && !remoteUrlHasSecret) {
    try {
      repoMeta = await ghFetchRepoMeta(inspection.root, parsedRawRemote.owner, parsedRawRemote.name, execGh);
      postRepoMetaSecrets = mergeLocalSecretCollections(earlyLocalSecrets, await readLocalSecrets());
      if (postRepoMetaSecrets.incomplete) {
        return buildIncompleteSecretsRefusal(postRepoMetaSecrets);
      }
      const branchHasSecret =
        inspection.branch !== null && stringContainsSecret(inspection.branch, postRepoMetaSecrets);
      const repoSlugHasSecret = stringContainsSecret(repoMeta.slug, postRepoMetaSecrets);
      const requested = input.requestedBranch ?? "";
      if (
        !branchHasSecret &&
        !repoSlugHasSecret &&
        !inspection.isDetached &&
        inspection.branch &&
        inspection.branch !== repoMeta.defaultBranch &&
        (requested === "" || requested === inspection.branch)
      ) {
        existingPr = await ghFindOpenPr(inspection.root, repoMeta.slug, inspection.branch, execGh);
      }
    } catch {
      repoMeta = null;
      existingPr = null;
    }
  }

  const postGhSecrets = parsedRawRemote
    ? mergeLocalSecretCollections(postRepoMetaSecrets, await readLocalSecrets())
    : earlyLocalSecrets;
  if (postGhSecrets.incomplete) {
    return buildIncompleteSecretsRefusal(postGhSecrets);
  }

  const defaultBranch = repoMeta ? repoMeta.defaultBranch : "main";
  const explicitBase = input.baseBranch ?? "";
  const requested = input.requestedBranch ?? "";
  const matchingExistingPr =
    existingPr !== null &&
    existingPr.state.toUpperCase() === "OPEN" &&
    !existingPr.isCrossRepository &&
    inspection.branch !== null &&
    existingPr.headRefName === inspection.branch
      ? existingPr
      : null;

  const inspectedBaseBranch =
    explicitBase !== ""
      ? explicitBase
      : matchingExistingPr !== null &&
          (requested === "" || requested === inspection.branch) &&
          matchingExistingPr.baseRefName
        ? matchingExistingPr.baseRefName
        : defaultBranch;

  const directoryPaths: string[] = [];
  const unreadablePaths = new Set<string>();
  const fileFingerprints: Record<string, string> = {};
  for (const rel of inspection.changedFiles) {
    const fpRes = await computeFileFingerprint(inspection.root, rel, { platform: deps.platform });
    if (fpRes.isDirectory) {
      directoryPaths.push(rel);
    }
    if (fpRes.unreadableError) {
      unreadablePaths.add(rel);
    }
    Object.defineProperty(fileFingerprints, rel, {
      value: fpRes.fingerprint,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }

  const changedSet = new Set(inspection.changedFiles);
  const dirSet = new Set(directoryPaths);
  const toStage =
    input.includeFiles !== undefined
      ? [...new Set(input.includeFiles)].filter((p) => changedSet.has(p) && !dirSet.has(p))
      : inspection.changedFiles.filter((p) => !dirSet.has(p));

  let invalidUtf8Count = 0;
  let trackedIndexPaths: string[] = [];
  let stagedFiles: string[] = [];
  let candidateCommitPaths: string[] = [];
  let candidateTreeOid: string | null = null;
  let indexTreeOid = "";
  let aheadCount = 0;
  let commitSubjects: string[] = [];
  const diffChunks: string[] = [];
  let previewUnavailable = false;
  let outgoingCommitMetadataText = "";
  const outgoingBlobPairs: ChangedBlobPair[] = [];
  const seenBlobPairs = new Set<string>();
  const outgoingNewBlobOids = new Set<string>();
  const outgoingPreimageCandidates = new Set<string>();
  const outgoingRawPaths = new Set<string>();
  const decodedBlobByOid = new Map<string, string | null>();
  const outgoingBinaryFallbackTexts: string[] = [];
  let diffScanTruncated = false;
  let scanFailureReason: string | null = null;
  let baseSha: string | null = null;

  const appendStrictPreviewChunk = (res: Awaited<ReturnType<typeof runProcess>>): void => {
    if (res.errorCode !== undefined || res.code !== 0) {
      previewUnavailable = true;
      return;
    }
    const buf = res.stdoutBuffer ?? Buffer.alloc(0);
    if (buf.length === 0) return;
    const decodedPreview = decodeStrictUtf8NoNul(buf);
    if (decodedPreview === null) {
      previewUnavailable = true;
    } else {
      diffChunks.push(decodedPreview);
    }
  };

  const recordRawBlobPairs = (rawBuf: Buffer, allowedNewBlobOids?: ReadonlySet<string>): void => {
    const parsed = parseRawDiffZBuffer(rawBuf);
    if (!parsed.ok) {
      scanFailureReason ??= "diff_scan_failed";
      return;
    }
    invalidUtf8Count += parsed.invalidUtf8Count;
    for (const p of parsed.paths) outgoingRawPaths.add(p);
    for (const p of parsed.invalidUtf8Paths) outgoingRawPaths.add(p);
    for (const pair of parsed.pairs) {
      if (allowedNewBlobOids !== undefined && !allowedNewBlobOids.has(pair.newOid)) continue;
      const key = `${pair.oldOid ?? ""}\0${pair.newOid}`;
      if (!seenBlobPairs.has(key)) {
        seenBlobPairs.add(key);
        outgoingBlobPairs.push(pair);
      }
      outgoingNewBlobOids.add(pair.newOid);
      if (pair.oldOid !== null) {
        outgoingPreimageCandidates.add(pair.oldOid);
      }
    }
  };

  const tempObjDir = await mkdtemp(join(tmpdir(), "ship-inspect-obj-"));
  let scratch: Awaited<ReturnType<typeof createScratchGitDir>> | null = null;
  let preLsRemoteSecrets = postGhSecrets;
  try {
    const verErr = await assertSupportedGitVersion(inspection.root, envs);
    if (verErr) {
      throw new Error(verErr.stderr || "Unsupported git version");
    }

    preLsRemoteSecrets = mergeLocalSecretCollections(postGhSecrets, await readLocalSecrets());
    if (preLsRemoteSecrets.incomplete) {
      return buildIncompleteSecretsRefusal(preLsRemoteSecrets);
    }
    const preLsRemoteUrlHasSecret =
      rawPushRemoteUrl !== "" && stringContainsSecret(rawPushRemoteUrl, preLsRemoteSecrets);
    const preLsRemoteBaseBranchHasSecret = stringContainsSecret(inspectedBaseBranch, preLsRemoteSecrets);

    const [statusRawRes, baseShaRes] = await Promise.all([
      runStatusInScratchGitDir(
        inspection.root,
        inspection.gitDir,
        inspection.commonDir,
        inspection.headSha,
        envs,
        { binary: true },
      ),
      inspection.headSha !== null &&
        pushUrlSafeForRpc &&
        !preLsRemoteUrlHasSecret &&
        !preLsRemoteBaseBranchHasSecret
        ? resolveApprovedPushBaseSha({
            topRoot: inspection.root,
            commonDir: inspection.commonDir,
            headSha: inspection.headSha,
            endpointUrl: rawPushRemoteUrl,
            baseBranch: inspectedBaseBranch,
            envs,
            execAuthorGit,
          })
        : Promise.resolve({ ok: false as const, reason: "history_base_unresolved" as const }),
    ]);
    if (inspection.headSha !== null) {
      if (baseShaRes.ok) {
        baseSha = baseShaRes.baseSha;
      } else {
        scanFailureReason ??= baseShaRes.reason;
      }
    }
    if (statusRawRes.errorCode !== undefined || statusRawRes.code !== 0) {
      throw new Error("git status inspection failed inside publish context");
    }
    invalidUtf8Count += countStatusPorcelainV2InvalidUtf8(statusRawRes.stdoutBuffer ?? Buffer.alloc(0));

    scratch = await createScratchGitDir(
      inspection.root,
      inspection.gitDir,
      inspection.commonDir,
      inspection.headSha,
      envs,
      {
        copyIndexPreservingMtime: true,
        tempObjectDir: tempObjDir,
      },
    );

    const runScratchGit = (args: readonly string[], runOpts: { binary?: boolean; stdin?: string; maxBuffer?: number } = {}) =>
      runProcess(
        "git",
        [
          ...SAFE_GIT_FLAGS,
          "--git-dir",
          scratch!.scratchDir,
          "--work-tree",
          inspection.root,
          ...DISPOSABLE_INDEX_GIT_ARGS,
          ...args,
        ],
        {
          cwd: inspection.root,
          env: scratch!.scratchEnv,
          binary: runOpts.binary,
          stdin: runOpts.stdin,
          maxBuffer: runOpts.maxBuffer ?? DIFF_SCAN_MAX_BUFFER,
          timeoutMs: INSPECT_TIMEOUT_MS,
        },
      );

    const [lsRes, indexTreeRes] = await Promise.all([
      runScratchGit(["ls-files", "-z"], { binary: true }),
      runScratchGit(["write-tree"]),
    ]);

    if (lsRes.errorCode === undefined && lsRes.code === 0) {
      const lsDecoded = decodeStrictUtf8NulPaths(lsRes.stdoutBuffer ?? Buffer.alloc(0));
      invalidUtf8Count += lsDecoded.invalidCount;
      trackedIndexPaths = lsDecoded.paths;
    } else {
      scanFailureReason ??= "diff_scan_failed";
    }

    if (indexTreeRes.errorCode === undefined && indexTreeRes.code === 0) {
      const treeCandidate = stripGitOutputLineDelimiter(indexTreeRes.stdout).trim();
      if (OID_RE.test(treeCandidate)) {
        indexTreeOid = treeCandidate;
      } else {
        scanFailureReason ??= "diff_scan_failed";
      }
    } else {
      scanFailureReason ??= "diff_scan_failed";
    }

    if (inspection.headSha !== null) {
      const stagedRes = await runScratchGit(
        ["diff", "--cached", "--no-renames", "--ignore-submodules=none", "--name-only", "-z", "--end-of-options", inspection.headSha, "--"],
        { binary: true },
      );
      if (stagedRes.errorCode === undefined && stagedRes.code === 0) {
        const stagedDecoded = decodeStrictUtf8NulPaths(stagedRes.stdoutBuffer ?? Buffer.alloc(0));
        invalidUtf8Count += stagedDecoded.invalidCount;
        stagedFiles = stagedDecoded.paths;
      } else {
        scanFailureReason ??= "diff_scan_failed";
      }
    } else {
      stagedFiles = [...trackedIndexPaths];
    }

    if (inspection.headSha !== null) {
      if (baseSha === null) {
        scanFailureReason ??= "history_base_unresolved";
      } else {
        const mergeBaseRes = await defaultGitExec(
          inspection.root,
          ["merge-base", "--end-of-options", baseSha, inspection.headSha],
          { env: envs.execGitEnv },
        );
        const mergeBaseSha = stripGitOutputLineDelimiter(mergeBaseRes.stdout).trim();
        if (mergeBaseRes.errorCode !== undefined || mergeBaseRes.code !== 0 || !OID_RE.test(mergeBaseSha)) {
          scanFailureReason ??= "history_merge_base_unresolved";
        } else {
          const [countRes, logRes, commitMetaRes, committedDiffRes, commitRawRes, newHistoryBlobsRes] =
            await Promise.all([
              runScratchGit(["rev-list", "--count", "--end-of-options", `${baseSha}..${inspection.headSha}`]),
              runScratchGit(["log", "--format=%s", "-n", "20", "--no-color", "--end-of-options", `${baseSha}..${inspection.headSha}`]),
              runScratchGit(
                ["log", "--format=%an%n%ae%n%cn%n%ce%n%B", "-z", "--no-color", "--end-of-options", `${baseSha}..${inspection.headSha}`],
                { binary: true },
              ),
              runScratchGit(
                [
                  "diff",
                  "--no-ext-diff",
                  "--no-textconv",
                  "--submodule=short",
                  "--unified=2",
                  "--no-color",
                  "--end-of-options",
                  mergeBaseSha,
                  inspection.headSha,
                ],
                { binary: true, maxBuffer: PREVIEW_DIFF_MAX_BUFFER },
              ),
              runScratchGit(
                [
                  "log",
                  "-m",
                  "--root",
                  "--no-renames",
                  "--no-abbrev",
                  "--raw",
                  "-z",
                  "--format=",
                  "--no-color",
                  "--end-of-options",
                  `${baseSha}..${inspection.headSha}`,
                ],
                { binary: true },
              ),
              runScratchGit([
                "rev-list",
                "--objects",
                "--no-object-names",
                "--filter=object:type=blob",
                "--end-of-options",
                `${baseSha}..${inspection.headSha}`,
              ]),
            ]);
          const countTrimmed = countRes.stdout.trim();
          if (countRes.errorCode === undefined && countRes.code === 0 && /^\d+$/u.test(countTrimmed)) {
            const parsedCount = Number.parseInt(countTrimmed, 10);
            if (Number.isSafeInteger(parsedCount) && parsedCount >= 0) {
              aheadCount = parsedCount;
            } else {
              scanFailureReason ??= "diff_scan_failed";
            }
          } else {
            scanFailureReason ??= "diff_scan_failed";
          }
          if (logRes.errorCode === undefined && logRes.code === 0) {
            if (logRes.stdout.trim()) {
              commitSubjects = logRes.stdout.trim().split(/\r?\n/u).filter(Boolean);
            }
          } else {
            scanFailureReason ??= "diff_scan_failed";
          }
          if (commitMetaRes.errorCode === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
            diffScanTruncated = true;
          } else if (commitMetaRes.errorCode !== undefined || commitMetaRes.code !== 0) {
            scanFailureReason ??= "diff_scan_failed";
          } else {
            const metaChunks = splitBufferOnNul(commitMetaRes.stdoutBuffer ?? Buffer.alloc(0));
            const decodedMeta: string[] = [];
            for (const chunk of metaChunks) {
              const strict = decodeStrictUtf8NoNul(chunk);
              if (strict !== null) {
                decodedMeta.push(strict);
              } else {
                scanFailureReason ??= "uninspectable_commit_metadata";
                decodedMeta.push(chunk.toString("latin1"));
              }
            }
            outgoingCommitMetadataText = decodedMeta.join("\n");
          }
          appendStrictPreviewChunk(committedDiffRes);
          let newHistoryBlobOids: Set<string> | null = null;
          if (newHistoryBlobsRes.errorCode === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
            diffScanTruncated = true;
          } else if (newHistoryBlobsRes.errorCode !== undefined || newHistoryBlobsRes.code !== 0) {
            scanFailureReason ??= "diff_scan_failed";
          } else {
            const parsedOids = new Set<string>();
            let oidsValid = true;
            for (const line of newHistoryBlobsRes.stdout.split(/\r?\n/u)) {
              if (line === "") continue;
              if (!OID_RE.test(line)) {
                oidsValid = false;
                break;
              }
              parsedOids.add(line);
            }
            if (!oidsValid) {
              scanFailureReason ??= "diff_scan_failed";
            } else {
              newHistoryBlobOids = parsedOids;
            }
          }
          if (commitRawRes.errorCode === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
            diffScanTruncated = true;
          } else if (commitRawRes.errorCode !== undefined || commitRawRes.code !== 0) {
            scanFailureReason ??= "diff_scan_failed";
          } else {
            recordRawBlobPairs(commitRawRes.stdoutBuffer ?? Buffer.alloc(0), newHistoryBlobOids ?? undefined);
          }
        }
      }
    }

    if (invalidUtf8Count === 0 && indexTreeOid !== "" && inspection.headSha !== null) {
      const trackedSet = new Set(trackedIndexPaths);
      const pathsToAdd: string[] = [];
      for (const rel of toStage) {
        if (unreadablePaths.has(rel)) continue;
        if (!isSafeCheckoutRelPath(rel)) continue;
        if (await hasSymlinkParentSegment(inspection.root, rel, { platform: deps.platform })) continue;
        if (pathEntryExistsNoFollow(join(inspection.root, rel)) || trackedSet.has(rel)) {
          pathsToAdd.push(rel);
        }
      }

      let stageOk = true;
      if (pathsToAdd.length > 0) {
        const addRes = await runScratchGit(
          ["add", "--pathspec-from-file=-", "--pathspec-file-nul"],
          { stdin: `${pathsToAdd.join("\0")}\0` },
        );
        if (addRes.errorCode !== undefined || addRes.code !== 0) {
          stageOk = false;
          scanFailureReason ??= "candidate_stage_failed";
        }
      }

      if (stageOk) {
        const [candPathsRes, candRawRes, candDiffRes, candTreeRes] = await Promise.all([
          runScratchGit(
            [
              "diff",
              "--cached",
              "--no-renames",
              "--ignore-submodules=none",
              "--name-only",
              "-z",
              "--end-of-options",
              inspection.headSha,
              "--",
            ],
            { binary: true },
          ),
          runScratchGit(
            [
              "diff",
              "--cached",
              "--no-renames",
              "--no-abbrev",
              "--ignore-submodules=none",
              "--raw",
              "-z",
              "--end-of-options",
              inspection.headSha,
              "--",
            ],
            { binary: true },
          ),
          runScratchGit(
            [
              "diff",
              "--cached",
              "--no-ext-diff",
              "--no-textconv",
              "--submodule=short",
              "--unified=2",
              "--no-color",
              "--no-renames",
              "--ignore-submodules=none",
              "--end-of-options",
              inspection.headSha,
              "--",
            ],
            { binary: true, maxBuffer: PREVIEW_DIFF_MAX_BUFFER },
          ),
          runScratchGit(["write-tree"]),
        ]);

        if (candPathsRes.errorCode === undefined && candPathsRes.code === 0) {
          const candDecoded = decodeStrictUtf8NulPaths(candPathsRes.stdoutBuffer ?? Buffer.alloc(0));
          invalidUtf8Count += candDecoded.invalidCount;
          candidateCommitPaths = candDecoded.paths;
        } else {
          scanFailureReason ??= "diff_scan_failed";
        }
        if (candRawRes.errorCode === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
          diffScanTruncated = true;
        } else if (candRawRes.errorCode !== undefined || candRawRes.code !== 0) {
          scanFailureReason ??= "diff_scan_failed";
        } else {
          recordRawBlobPairs(candRawRes.stdoutBuffer ?? Buffer.alloc(0));
        }
        appendStrictPreviewChunk(candDiffRes);
        if (candTreeRes.errorCode !== undefined || candTreeRes.code !== 0) {
          scanFailureReason ??= "diff_scan_failed";
        } else if (candidateCommitPaths.length > 0 && invalidUtf8Count === 0) {
          const candTree = stripGitOutputLineDelimiter(candTreeRes.stdout).trim();
          if (OID_RE.test(candTree)) {
            candidateTreeOid = candTree;
          } else {
            scanFailureReason ??= "diff_scan_failed";
          }
        }
      }
    }

    // 1. Fail closed on postimage OIDs exceeding count/size budgets.
    if (outgoingNewBlobOids.size > MAX_OUTGOING_BLOBS) {
      diffScanTruncated = true;
    } else if (outgoingNewBlobOids.size > 0) {
      const newOidList = [...outgoingNewBlobOids];
      const stdinPayload = `${newOidList.join("\n")}\n`;
      const checkRes = await runScratchGit(
        ["cat-file", "--batch-check=%(objectname) %(objecttype) %(objectsize)"],
        { stdin: stdinPayload },
      );
      if (checkRes.errorCode === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
        diffScanTruncated = true;
      } else if (checkRes.errorCode !== undefined || checkRes.code !== 0) {
        scanFailureReason ??= "diff_scan_failed";
      } else {
        const lines = checkRes.stdout.split(/\r?\n/u).filter(Boolean);
        if (lines.length !== newOidList.length) {
          scanFailureReason ??= "diff_scan_failed";
        } else {
          let totalNewBytes = 0;
          let exceedSize = false;
          let checkOk = true;
          for (let i = 0; i < newOidList.length; i++) {
            const sz = parseCatFileBatchCheckLine(lines[i]!, newOidList[i]!);
            if (sz === null) {
              checkOk = false;
              break;
            }
            totalNewBytes += sz;
            if (sz > MAX_SINGLE_BLOB_BYTES || totalNewBytes > MAX_TOTAL_BLOB_BYTES) {
              exceedSize = true;
              break;
            }
          }
          if (!checkOk) {
            scanFailureReason ??= "diff_scan_failed";
          } else if (exceedSize) {
            diffScanTruncated = true;
          } else {
            const batchMaxBuffer = Math.max(DIFF_SCAN_MAX_BUFFER, totalNewBytes + newOidList.length * 128);
            const batchRes = await runScratchGit(["cat-file", "--batch"], {
              binary: true,
              stdin: stdinPayload,
              maxBuffer: batchMaxBuffer,
            });
            if (batchRes.errorCode === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
              diffScanTruncated = true;
            } else if (batchRes.errorCode !== undefined || batchRes.code !== 0) {
              scanFailureReason ??= "diff_scan_failed";
            } else {
              const parsed = parseCatFileBatchBuffer(batchRes.stdoutBuffer ?? Buffer.alloc(0), newOidList);
              if (!parsed.ok) {
                if (parsed.truncated) {
                  diffScanTruncated = true;
                } else {
                  scanFailureReason ??= "diff_scan_failed";
                }
              } else {
                for (let i = 0; i < parsed.blobs.length; i++) {
                  const blobBuf = parsed.blobs[i]!;
                  const oid = newOidList[i]!;
                  const decoded = decodeStrictUtf8NoNul(blobBuf);
                  decodedBlobByOid.set(oid, decoded);
                  if (decoded === null) {
                    scanFailureReason ??= "uninspectable_binary_blob";
                    outgoingBinaryFallbackTexts.push(blobBuf.toString("latin1").replace(/\0/gu, "\n"));
                  }
                }
              }
            }
          }
        }
      }
    }

    // 2. Separately budget preimage-only blobs (do NOT trip diffScanTruncated if an old preimage >1 MiB is replaced;
    // any omitted preimage yields oldText=null so the bounded postimage is scanned conservatively).
    const outgoingPreimageOnlyOids = [...outgoingPreimageCandidates].filter((oid) => !outgoingNewBlobOids.has(oid));
    if (!diffScanTruncated && decodedBlobByOid.size > 0 && outgoingPreimageOnlyOids.length > 0) {
      const preimageCandidates = outgoingPreimageOnlyOids.slice(0, MAX_OUTGOING_BLOBS);
      const preCheckRes = await runScratchGit(
        ["cat-file", "--batch-check=%(objectname) %(objecttype) %(objectsize)"],
        { stdin: `${preimageCandidates.join("\n")}\n` },
      );
      if (preCheckRes.errorCode === undefined && preCheckRes.code === 0) {
        const lines = preCheckRes.stdout.split(/\r?\n/u).filter(Boolean);
        if (lines.length === preimageCandidates.length) {
          let totalPreBytes = 0;
          const preimageOidsToFetch: string[] = [];
          for (let i = 0; i < preimageCandidates.length; i++) {
            const expectedOid = preimageCandidates[i]!;
            const sz = parseCatFileBatchCheckLine(lines[i]!, expectedOid);
            if (sz === null || sz > MAX_SINGLE_BLOB_BYTES || totalPreBytes + sz > MAX_TOTAL_BLOB_BYTES) {
              continue;
            }
            totalPreBytes += sz;
            preimageOidsToFetch.push(expectedOid);
          }
          if (preimageOidsToFetch.length > 0) {
            const preBatchMaxBuffer = Math.max(
              DIFF_SCAN_MAX_BUFFER,
              totalPreBytes + preimageOidsToFetch.length * 128,
            );
            const preBatchRes = await runScratchGit(["cat-file", "--batch"], {
              binary: true,
              stdin: `${preimageOidsToFetch.join("\n")}\n`,
              maxBuffer: preBatchMaxBuffer,
            });
            if (preBatchRes.errorCode === undefined && preBatchRes.code === 0) {
              const parsed = parseCatFileBatchBuffer(
                preBatchRes.stdoutBuffer ?? Buffer.alloc(0),
                preimageOidsToFetch,
              );
              if (parsed.ok) {
                for (let i = 0; i < parsed.blobs.length; i++) {
                  decodedBlobByOid.set(preimageOidsToFetch[i]!, decodeStrictUtf8NoNul(parsed.blobs[i]!));
                }
              }
            }
          }
        }
      }
    }
  } finally {
    if (scratch) {
      await scratch.cleanup().catch(() => {});
    }
    await rm(tempObjDir, { recursive: true, force: true }).catch(() => {});
  }

  // Refresh local credentials after async GitHub lookups & scratch Git staging so newly added secrets cannot bypass scanning.
  const finalLocalSecrets = mergeLocalSecretCollections(preLsRemoteSecrets, await readLocalSecrets());
  if (finalLocalSecrets.incomplete) {
    return buildIncompleteSecretsRefusal(finalLocalSecrets);
  }

  const combinedDiff = diffChunks.join("\n");
  const addedContent = [outgoingCommitMetadataText, ...outgoingBinaryFallbackTexts]
    .filter(Boolean)
    .join("\n");
  const joinedCommitSubjects = commitSubjects.join("\n");
  let diffSecretFinding: { kind: string; line: number } | null =
    findSecrets(addedContent)[0] ?? findSecrets(joinedCommitSubjects)[0] ?? null;
  let localSecretMatchSource =
    findLocalSecretMatch(addedContent, finalLocalSecrets.secrets) ??
    findLocalSecretMatch(joinedCommitSubjects, finalLocalSecrets.secrets);
  for (const pair of outgoingBlobPairs) {
    const newText = decodedBlobByOid.get(pair.newOid) ?? null;
    if (newText === null) continue;
    const oldText = pair.oldOid !== null ? (decodedBlobByOid.get(pair.oldOid) ?? null) : null;
    if (diffSecretFinding === null) {
      diffSecretFinding = findNewSecretFindingInBlobPair(oldText, newText);
    }
    if (localSecretMatchSource === null) {
      localSecretMatchSource = findNewLocalSecretInBlobPair(oldText, newText, finalLocalSecrets.secrets);
    }
    if (diffSecretFinding !== null && localSecretMatchSource !== null) break;
  }

  const outgoingPathsToScan = new Set<string>([
    ...outgoingRawPaths,
    ...candidateCommitPaths,
    ...stagedFiles,
    ...toStage,
    inspectedBaseBranch,
    ...(inspection.branch !== null ? [inspection.branch] : []),
  ]);
  for (const pathStr of outgoingPathsToScan) {
    if (diffSecretFinding === null) {
      diffSecretFinding = findSecrets(pathStr)[0] ?? null;
    }
    if (localSecretMatchSource === null) {
      localSecretMatchSource = findLocalSecretMatch(pathStr, finalLocalSecrets.secrets);
    }
    if (diffSecretFinding !== null && localSecretMatchSource !== null) break;
  }

  if (diffScanTruncated) {
    localSecretMatchSource ??= "diff_scan_truncated";
  }
  if (scanFailureReason !== null) {
    localSecretMatchSource ??= scanFailureReason;
  }

  const combinedBodies = extractAllDiffLineBodies(combinedDiff);
  const subjectsBlocked =
    diffSecretFinding !== null ||
    localSecretMatchSource !== null ||
    diffScanTruncated ||
    scanFailureReason !== null ||
    findSecrets(joinedCommitSubjects).length > 0 ||
    findLocalSecretMatch(joinedCommitSubjects, finalLocalSecrets.secrets) !== null ||
    commitSubjects.some(
      (s) => findSecrets(s).length > 0 || findLocalSecretMatch(s, finalLocalSecrets.secrets) !== null,
    );
  const previewBlocked =
    previewUnavailable ||
    subjectsBlocked ||
    findSecrets(combinedDiff).length > 0 ||
    findSecrets(combinedBodies).length > 0 ||
    findLocalSecretMatch(combinedDiff, finalLocalSecrets.secrets) !== null ||
    findLocalSecretMatch(combinedBodies, finalLocalSecrets.secrets) !== null;

  const rawOutput: InspectPublishContextOutput = {
    inspection,
    remoteName,
    rawPushRemoteUrl,
    pushUrlCount,
    repoMeta,
    existingPr,
    inspectedBaseBranch,
    inspectedBaseSha: baseSha,
    aheadCount,
    commitSubjects: subjectsBlocked ? [] : commitSubjects,
    diffText: previewBlocked ? "" : truncateUtf8(combinedDiff, MAX_DIFF_TEXT_BYTES),
    diffSecretFinding,
    localSecretMatchSource,
    fileFingerprints,
    directoryPaths,
    trackedIndexPaths,
    stagedFiles,
    candidateCommitPaths,
    candidateTreeOid,
    indexTreeOid,
    hasInvalidUtf8Paths: invalidUtf8Count > 0,
  };

  return redactInspectPublishContextOutput(rawOutput, finalLocalSecrets);
}
