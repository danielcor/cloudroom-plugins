import type Database from "better-sqlite3";
import {
  DETERMINISTIC_ERROR_CODES,
  isValidApprovalRuleId,
} from "../approvals/facts.js";
import { approvalActionSchema } from "../approvals/parser.js";
import { approvalsModeSchema, type ApprovalsMode } from "../contract.js";
import { normalizeRepoSlug } from "../db.js";
import { parseRepoSlug } from "../github/repo-slug.js";

const GIT_OID_RE = /^(?:[0-9a-fA-F]{40}|[0-9a-fA-F]{64})$/u;
const SHA256_HEX_RE = /^[0-9a-fA-F]{64}$/u;
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f-\u009f]/u;
// Classifier reasons may span lines/tabs, while still rejecting NUL and ANSI/control characters.
const DISALLOWED_REASON_CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/u;
const MAX_ID_LENGTH = 256;
const MAX_SHORT_LABEL_LENGTH = 64;
const MAX_RULE_OR_KEY_LENGTH = 128;
const DEFAULT_LIST_LIMIT = 50;
const MAX_LIST_LIMIT = 200;
const MAX_JSON_DEPTH = 8;

const RESERVED_JSON_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const DETERMINISTIC_ERROR_CODE_SET = new Set<string>(DETERMINISTIC_ERROR_CODES);
const ALLOWED_VERDICT_KEYS = new Set([
  "verdict",
  "requiredSeats",
  "matchedRuleIds",
  "classifierErrors",
  "deterministicErrors",
  "erroredRuleIds",
]);
const REQUIRED_CACHE_ENTRY_KEYS = new Set([
  "name",
  "classifierSha",
  "outcome",
  "passed",
  "reason",
  "evaluatedAt",
]);
const ALLOWED_CACHE_ENTRY_KEYS = new Set([
  "name",
  "classifierSha",
  "comparisonKey",
  "outcome",
  "passed",
  "reason",
  "evaluatedAt",
]);

const SQLITE_ENCODING_TO_DECODER = {
  "UTF-8": "utf-8",
  "UTF-16le": "utf-16le",
  "UTF-16be": "utf-16be",
} as const satisfies Record<string, string>;

const CORRUPT_VERDICT_JSON = JSON.stringify({
  verdict: "request_changes",
  requiredSeats: 1,
  matchedRuleIds: [],
  classifierErrors: ["Corrupt approval_runs record."],
});

/**
 * Cached result for a single PR classifier evaluation stored inside `classifier_cache_json`.
 */
export interface CachedClassifierEntry {
  name: string;
  classifierSha: string;
  comparisonKey?: string;
  outcome: string;
  passed: boolean;
  reason: string;
  evaluatedAt: number;
}

/**
 * Persisted approval gate evaluation record from `approval_runs`.
 */
export interface ApprovalRunRecord {
  id: string;
  repo: string;
  prNumber: number;
  headSha: string;
  policySha: string;
  mode: ApprovalsMode;
  verdictJson: string;
  classifierCacheJson: string;
  statusPosted: boolean;
  reviewPosted: boolean;
  createdAt: number;
}

/**
 * Input accepted by `ApprovalRunStore.insertApprovalRun`, defaulting optional columns.
 */
export interface InsertApprovalRunInput {
  id: string;
  repo: string;
  prNumber: number;
  headSha: string;
  policySha: string;
  mode: ApprovalsMode;
  verdictJson: string;
  classifierCacheJson?: string;
  statusPosted?: boolean | 0 | 1;
  reviewPosted?: boolean | 0 | 1;
  createdAt?: number;
}

/**
 * Query filters supported by `ApprovalRunStore.listApprovalRuns`.
 */
export interface ListApprovalRunsOptions {
  repo?: string;
  prNumber?: number;
  headSha?: string;
  limit?: number;
}

interface RawApprovalRunRow {
  id: unknown;
  id_bytes: unknown;
  repo: unknown;
  repo_bytes: unknown;
  pr_number: unknown;
  head_sha: unknown;
  head_sha_bytes: unknown;
  policy_sha: unknown;
  policy_sha_bytes: unknown;
  mode: unknown;
  mode_bytes: unknown;
  verdict_json: unknown;
  verdict_json_bytes: unknown;
  classifier_cache_json: unknown;
  classifier_cache_json_bytes: unknown;
  status_posted: unknown;
  review_posted: unknown;
  created_at: unknown;
}

interface DecodedApprovalRun {
  record: ApprovalRunRecord;
  valid: boolean;
  classifierCacheEntries: CachedClassifierEntry[];
}

const SELECT_APPROVAL_RUN_COLUMNS = `
  id, CAST(id AS BLOB) AS id_bytes,
  repo, CAST(repo AS BLOB) AS repo_bytes,
  pr_number,
  head_sha, CAST(head_sha AS BLOB) AS head_sha_bytes,
  policy_sha, CAST(policy_sha AS BLOB) AS policy_sha_bytes,
  mode, CAST(mode AS BLOB) AS mode_bytes,
  verdict_json, CAST(verdict_json AS BLOB) AS verdict_json_bytes,
  classifier_cache_json, CAST(classifier_cache_json AS BLOB) AS classifier_cache_json_bytes,
  status_posted,
  review_posted,
  created_at
`;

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

function isValidWellFormedText(value: unknown): value is string {
  return typeof value === "string" && !value.includes("\0") && !hasLoneSurrogate(value);
}

function isValidTrimmedText(value: unknown, maxLength: number): value is string {
  return (
    isValidWellFormedText(value) &&
    value.length > 0 &&
    value.length <= maxLength &&
    value === value.trim() &&
    !CONTROL_CHARS_RE.test(value)
  );
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// Reject duplicate object keys (including unicode-escaped keys) after native JSON.parse validates RFC 8259 syntax.
function hasDuplicateOrDeepJsonKeys(raw: string): boolean {
  let pos = 0;

  const skipWs = (): void => {
    while (pos < raw.length) {
      const ch = raw[pos];
      if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") {
        pos += 1;
      } else {
        break;
      }
    }
  };

  const scanStringLiteral = (): string | null => {
    if (raw[pos] !== '"') return null;
    const start = pos;
    pos += 1;
    while (pos < raw.length) {
      const ch = raw[pos];
      pos += 1;
      if (ch === "\\") {
        if (pos >= raw.length) return null;
        pos += 1;
      } else if (ch === '"') {
        return raw.slice(start, pos);
      }
    }
    return null;
  };

  const scanValue = (depth: number): boolean => {
    if (depth > MAX_JSON_DEPTH) return true;
    skipWs();
    if (pos >= raw.length) return true;
    const ch = raw[pos];

    if (ch === "{") {
      pos += 1;
      skipWs();
      if (raw[pos] === "}") {
        pos += 1;
        return false;
      }
      const keys = new Set<string>();
      while (pos < raw.length) {
        skipWs();
        const keyLiteral = scanStringLiteral();
        if (keyLiteral === null) return true;
        const decodedKey = JSON.parse(keyLiteral) as string;
        if (keys.has(decodedKey)) return true;
        keys.add(decodedKey);

        skipWs();
        if (raw[pos] !== ":") return true;
        pos += 1;

        if (scanValue(depth + 1)) return true;
        skipWs();
        if (raw[pos] === ",") {
          pos += 1;
          continue;
        }
        if (raw[pos] === "}") {
          pos += 1;
          return false;
        }
        return true;
      }
      return true;
    }

    if (ch === "[") {
      pos += 1;
      skipWs();
      if (raw[pos] === "]") {
        pos += 1;
        return false;
      }
      while (pos < raw.length) {
        if (scanValue(depth + 1)) return true;
        skipWs();
        if (raw[pos] === ",") {
          pos += 1;
          continue;
        }
        if (raw[pos] === "]") {
          pos += 1;
          return false;
        }
        return true;
      }
      return true;
    }

    if (ch === '"') {
      return scanStringLiteral() === null;
    }

    const start = pos;
    while (pos < raw.length) {
      const c = raw[pos];
      if (c === " " || c === "\t" || c === "\n" || c === "\r" || c === "," || c === "]" || c === "}") {
        break;
      }
      pos += 1;
    }
    return pos === start;
  };

  if (scanValue(0)) return true;
  skipWs();
  return pos !== raw.length;
}

function parseJsonPlainObject(raw: unknown): Record<string, unknown> | null {
  if (!isValidWellFormedText(raw)) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isPlainObject(parsed)) return null;
  if (hasDuplicateOrDeepJsonKeys(raw)) return null;
  return parsed;
}

function parseValidId(value: unknown): string | null {
  if (!isValidTrimmedText(value, MAX_ID_LENGTH) || /\s/u.test(value)) {
    return null;
  }
  return value;
}

function parseNormalizedRepo(value: unknown, allowTrim: boolean): string | null {
  if (!isValidWellFormedText(value)) return null;
  const candidate = allowTrim ? value.trim() : value;
  if (candidate !== candidate.trim()) return null;
  // Parse strictly as ASCII owner/name before normalizing case so non-ASCII folds like Kelvin sign never pass.
  const parsed = parseRepoSlug(candidate);
  if (!parsed) return null;
  return normalizeRepoSlug(parsed.slug);
}

function parsePositiveSafeInt(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1 ? value : null;
}

function parseNonNegativeSafeInt(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    return null;
  }
  return value === 0 ? 0 : value;
}

function parseNormalizedOid(value: unknown): string | null {
  if (typeof value !== "string" || !GIT_OID_RE.test(value)) return null;
  return value.toLowerCase();
}

function parseNormalizedSha256(value: unknown): string | null {
  if (typeof value !== "string" || !SHA256_HEX_RE.test(value)) return null;
  return value.toLowerCase();
}

function parseApprovalMode(value: unknown): ApprovalsMode | null {
  if (!isValidWellFormedText(value)) return null;
  const parsed = approvalsModeSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

function parseBooleanFlagInput(value: unknown): boolean | null {
  if (typeof value === "boolean") return value;
  if (value === 1) return true;
  if (value === 0) return false;
  return null;
}

function parseStrictVerdictJson(raw: unknown): string | null {
  const parsed = parseJsonPlainObject(raw);
  if (!parsed) return null;

  for (const key of Object.getOwnPropertyNames(parsed)) {
    if (RESERVED_JSON_KEYS.has(key) || !ALLOWED_VERDICT_KEYS.has(key)) {
      return null;
    }
  }

  const verdictResult = approvalActionSchema.safeParse(parsed.verdict);
  if (!verdictResult.success) return null;

  let parsedSeats: number | undefined;
  if (parsed.requiredSeats !== undefined) {
    const validSeats = parseNonNegativeSafeInt(parsed.requiredSeats);
    if (validSeats === null) return null;
    parsedSeats = validSeats;
  }

  let matchedRuleIds: string[] | undefined;
  if (parsed.matchedRuleIds !== undefined) {
    if (!Array.isArray(parsed.matchedRuleIds)) return null;
    for (const ruleId of parsed.matchedRuleIds) {
      if (!isValidApprovalRuleId(ruleId)) return null;
    }
    matchedRuleIds = [...parsed.matchedRuleIds];
  }

  let classifierErrors: string[] | undefined;
  if (parsed.classifierErrors !== undefined) {
    if (!Array.isArray(parsed.classifierErrors)) return null;
    for (const err of parsed.classifierErrors) {
      if (
        !isValidWellFormedText(err) ||
        err.trim().length === 0 ||
        DISALLOWED_REASON_CONTROL_RE.test(err)
      ) {
        return null;
      }
    }
    classifierErrors = [...parsed.classifierErrors];
  }

  let deterministicErrors: string[] | undefined;
  if (parsed.deterministicErrors !== undefined) {
    if (!Array.isArray(parsed.deterministicErrors)) return null;
    for (const err of parsed.deterministicErrors) {
      if (typeof err !== "string" || !DETERMINISTIC_ERROR_CODE_SET.has(err)) {
        return null;
      }
    }
    deterministicErrors = [...parsed.deterministicErrors];
  }

  let erroredRuleIds: string[] | undefined;
  if (parsed.erroredRuleIds !== undefined) {
    if (!Array.isArray(parsed.erroredRuleIds)) return null;
    for (const ruleId of parsed.erroredRuleIds) {
      if (!isValidApprovalRuleId(ruleId)) return null;
    }
    erroredRuleIds = [...parsed.erroredRuleIds];
  }

  if (
    verdictResult.data === "approve" &&
    ((classifierErrors?.length ?? 0) > 0 ||
      (deterministicErrors?.length ?? 0) > 0 ||
      (erroredRuleIds?.length ?? 0) > 0)
  ) {
    return null;
  }

  const canonical: Record<string, unknown> = Object.create(null);
  canonical.verdict = verdictResult.data;
  if (parsedSeats !== undefined) {
    canonical.requiredSeats = parsedSeats;
  }
  if (matchedRuleIds !== undefined) {
    canonical.matchedRuleIds = matchedRuleIds;
  }
  if (classifierErrors !== undefined) {
    canonical.classifierErrors = classifierErrors;
  }
  if (deterministicErrors !== undefined) {
    canonical.deterministicErrors = deterministicErrors;
  }
  if (erroredRuleIds !== undefined) {
    canonical.erroredRuleIds = erroredRuleIds;
  }
  return JSON.stringify(canonical);
}

function parseCacheEntry(
  key: string,
  value: unknown,
  seenShas: Set<string>,
): CachedClassifierEntry | null {
  if (!isPlainObject(value)) return null;

  const ownKeys = Object.getOwnPropertyNames(value);
  if (ownKeys.length < REQUIRED_CACHE_ENTRY_KEYS.size || ownKeys.length > ALLOWED_CACHE_ENTRY_KEYS.size) {
    return null;
  }
  for (const entryKey of ownKeys) {
    if (RESERVED_JSON_KEYS.has(entryKey) || !ALLOWED_CACHE_ENTRY_KEYS.has(entryKey)) {
      return null;
    }
  }
  for (const reqKey of REQUIRED_CACHE_ENTRY_KEYS) {
    if (!Object.hasOwn(value, reqKey)) {
      return null;
    }
  }

  let comparisonKey: string | undefined;
  if (Object.hasOwn(value, "comparisonKey")) {
    const normalizedComp = parseNormalizedSha256(value.comparisonKey);
    if (normalizedComp === null) {
      return null;
    }
    comparisonKey = normalizedComp;
  }

  const name = isValidTrimmedText(value.name, MAX_SHORT_LABEL_LENGTH) ? value.name : null;
  const classifierSha = parseNormalizedOid(value.classifierSha);
  const outcome = isValidTrimmedText(value.outcome, MAX_SHORT_LABEL_LENGTH) ? value.outcome : null;
  const passed = typeof value.passed === "boolean" ? value.passed : null;
  const reason =
    isValidWellFormedText(value.reason) &&
    value.reason.trim().length > 0 &&
    !DISALLOWED_REASON_CONTROL_RE.test(value.reason)
      ? value.reason
      : null;
  const evaluatedAt = parseNonNegativeSafeInt(value.evaluatedAt);

  if (
    name === null ||
    classifierSha === null ||
    outcome === null ||
    passed === null ||
    reason === null ||
    evaluatedAt === null
  ) {
    return null;
  }

  if (GIT_OID_RE.test(key) && key.toLowerCase() !== classifierSha) {
    return null;
  }
  if (seenShas.has(classifierSha)) {
    return null;
  }
  seenShas.add(classifierSha);

  return {
    name,
    classifierSha,
    ...(comparisonKey !== undefined ? { comparisonKey } : {}),
    outcome,
    passed,
    reason,
    evaluatedAt,
  };
}

function parseStrictClassifierCacheJson(
  raw: unknown,
): { json: string; entries: CachedClassifierEntry[] } | null {
  const parsed = parseJsonPlainObject(raw);
  if (!parsed) return null;

  const seenShas = new Set<string>();
  const entries: CachedClassifierEntry[] = [];
  const canonical: Record<string, CachedClassifierEntry> = Object.create(null);

  for (const key of Object.getOwnPropertyNames(parsed)) {
    if (RESERVED_JSON_KEYS.has(key) || !isValidTrimmedText(key, MAX_RULE_OR_KEY_LENGTH)) {
      return null;
    }
    const entry = parseCacheEntry(key, parsed[key], seenShas);
    if (!entry) {
      return null;
    }
    entries.push(entry);
    canonical[key] = entry;
  }

  return { json: JSON.stringify(canonical), entries };
}

function getSqliteTextDecoder(db: Database.Database): TextDecoder | null {
  let rawEncoding: unknown;
  try {
    rawEncoding = db.pragma("encoding", { simple: true });
  } catch {
    return null;
  }
  if (typeof rawEncoding !== "string") return null;
  const decoderEncoding = (SQLITE_ENCODING_TO_DECODER as Record<string, string | undefined>)[
    rawEncoding
  ];
  if (!decoderEncoding) return null;
  try {
    return new TextDecoder(decoderEncoding, { fatal: true, ignoreBOM: true });
  } catch {
    return null;
  }
}

function decodeStrictText(
  value: unknown,
  rawBytes: unknown,
  decoder: TextDecoder | null,
): string | null {
  if (decoder === null) return null;
  if (!isValidWellFormedText(value) || !(rawBytes instanceof Uint8Array)) {
    return null;
  }
  try {
    const decoded = decoder.decode(rawBytes);
    if (!isValidWellFormedText(decoded) || decoded !== value) {
      return null;
    }
    return decoded;
  } catch {
    return null;
  }
}

function decodeApprovalRunRow(
  row: RawApprovalRunRow,
  decoder: TextDecoder | null,
): DecodedApprovalRun {
  const rawId = decodeStrictText(row.id, row.id_bytes, decoder);
  const id = rawId === null ? null : parseValidId(rawId);

  const rawRepo = decodeStrictText(row.repo, row.repo_bytes, decoder);
  const repo = rawRepo === null ? null : parseNormalizedRepo(rawRepo, false);

  const prNumber = parsePositiveSafeInt(row.pr_number);

  const rawHeadSha = decodeStrictText(row.head_sha, row.head_sha_bytes, decoder);
  const headSha = rawHeadSha === null ? null : parseNormalizedOid(rawHeadSha);

  const rawPolicySha = decodeStrictText(row.policy_sha, row.policy_sha_bytes, decoder);
  const policySha = rawPolicySha === null ? null : parseNormalizedOid(rawPolicySha);

  const rawMode = decodeStrictText(row.mode, row.mode_bytes, decoder);
  const mode = rawMode === null ? null : parseApprovalMode(rawMode);

  const rawVerdictJson = decodeStrictText(row.verdict_json, row.verdict_json_bytes, decoder);
  const verdictJson = rawVerdictJson === null ? null : parseStrictVerdictJson(rawVerdictJson);

  const rawCacheJson = decodeStrictText(
    row.classifier_cache_json,
    row.classifier_cache_json_bytes,
    decoder,
  );
  const parsedCache = rawCacheJson === null ? null : parseStrictClassifierCacheJson(rawCacheJson);

  const statusPosted =
    typeof row.status_posted === "number" && (row.status_posted === 0 || row.status_posted === 1)
      ? row.status_posted === 1
      : null;
  const reviewPosted =
    typeof row.review_posted === "number" && (row.review_posted === 0 || row.review_posted === 1)
      ? row.review_posted === 1
      : null;

  const createdAt = parseNonNegativeSafeInt(row.created_at);

  const allValid =
    id !== null &&
    repo !== null &&
    prNumber !== null &&
    headSha !== null &&
    policySha !== null &&
    mode !== null &&
    verdictJson !== null &&
    parsedCache !== null &&
    statusPosted !== null &&
    reviewPosted !== null &&
    createdAt !== null;

  if (!allValid) {
    return {
      record: {
        id: id ?? "",
        repo: repo ?? "",
        prNumber: prNumber ?? 0,
        headSha: headSha ?? "",
        policySha: policySha ?? "",
        mode: "enforce",
        verdictJson: CORRUPT_VERDICT_JSON,
        classifierCacheJson: "{}",
        statusPosted: false,
        reviewPosted: false,
        createdAt: createdAt ?? 0,
      },
      valid: false,
      classifierCacheEntries: [],
    };
  }

  return {
    record: {
      id,
      repo,
      prNumber,
      headSha,
      policySha,
      mode,
      verdictJson,
      classifierCacheJson: parsedCache.json,
      statusPosted,
      reviewPosted,
      createdAt,
    },
    valid: true,
    classifierCacheEntries: parsedCache.entries,
  };
}

function normalizeListLimit(limit: unknown): number {
  if (limit === undefined) return DEFAULT_LIST_LIMIT;
  if (typeof limit !== "number" || !Number.isSafeInteger(limit)) {
    throw new Error("Invalid listApprovalRuns limit: expected a finite integer.");
  }
  return Math.min(Math.max(limit, 1), MAX_LIST_LIMIT);
}

/**
 * Validating SQLite store for `approval_runs` records and cached PR classifier results.
 */
export class ApprovalRunStore {
  constructor(private readonly db: Database.Database) {}

  /**
   * Validate and insert a new `approval_runs` record atomically.
   */
  insertApprovalRun(run: InsertApprovalRunInput): ApprovalRunRecord {
    if (!isPlainObject(run)) {
      throw new Error("Invalid approval run input: expected an object.");
    }

    const id = parseValidId(run.id);
    if (id === null) {
      throw new Error("Invalid approval run id.");
    }

    const repo = parseNormalizedRepo(run.repo, true);
    if (repo === null) {
      throw new Error("Invalid approval run repo slug.");
    }

    const prNumber = parsePositiveSafeInt(run.prNumber);
    if (prNumber === null) {
      throw new Error("Invalid approval run prNumber.");
    }

    const headSha = parseNormalizedOid(run.headSha);
    if (headSha === null) {
      throw new Error("Invalid approval run headSha.");
    }

    const policySha = parseNormalizedOid(run.policySha);
    if (policySha === null) {
      throw new Error("Invalid approval run policySha.");
    }

    const mode = parseApprovalMode(run.mode);
    if (mode === null) {
      throw new Error("Invalid approval run mode.");
    }

    const verdictJson = parseStrictVerdictJson(run.verdictJson);
    if (verdictJson === null) {
      throw new Error("Invalid approval run verdictJson.");
    }

    const cacheInput = run.classifierCacheJson === undefined ? "{}" : run.classifierCacheJson;
    const parsedCache = parseStrictClassifierCacheJson(cacheInput);
    if (parsedCache === null) {
      throw new Error("Invalid approval run classifierCacheJson.");
    }

    const statusPosted =
      run.statusPosted === undefined ? false : parseBooleanFlagInput(run.statusPosted);
    if (statusPosted === null) {
      throw new Error("Invalid approval run statusPosted flag.");
    }

    const reviewPosted =
      run.reviewPosted === undefined ? false : parseBooleanFlagInput(run.reviewPosted);
    if (reviewPosted === null) {
      throw new Error("Invalid approval run reviewPosted flag.");
    }

    const createdAt =
      run.createdAt === undefined ? Date.now() : parseNonNegativeSafeInt(run.createdAt);
    if (createdAt === null) {
      throw new Error("Invalid approval run createdAt timestamp.");
    }

    const decoder = getSqliteTextDecoder(this.db);
    if (decoder === null) {
      throw new Error("Unsupported SQLite database text encoding.");
    }

    const insertTx = this.db.transaction(() => {
      // Guard against non-STRICT SQLite primary-key collisions with corrupt BLOB IDs in DB encoding.
      const existing = this.db
        .prepare(
          `SELECT 1 FROM approval_runs
           WHERE (typeof(id) = 'text' AND id = ?)
              OR (typeof(id) = 'blob' AND id = CAST(? AS BLOB))
           LIMIT 1`,
        )
        .get(id, id);
      if (existing !== undefined) {
        throw new Error(`Approval run "${id}" already exists.`);
      }

      this.db
        .prepare(
          `INSERT INTO approval_runs (
            id, repo, pr_number, head_sha, policy_sha, mode, verdict_json,
            classifier_cache_json, status_posted, review_posted, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          repo,
          prNumber,
          headSha,
          policySha,
          mode,
          verdictJson,
          parsedCache.json,
          statusPosted ? 1 : 0,
          reviewPosted ? 1 : 0,
          createdAt,
        );
    });
    insertTx.immediate();

    return {
      id,
      repo,
      prNumber,
      headSha,
      policySha,
      mode,
      verdictJson,
      classifierCacheJson: parsedCache.json,
      statusPosted,
      reviewPosted,
      createdAt,
    };
  }

  /**
   * Fetch a single `approval_runs` record by ID, failing closed if the stored row is corrupt.
   */
  getApprovalRun(id: string): ApprovalRunRecord | null {
    const validId = parseValidId(id);
    if (validId === null) {
      throw new Error("Invalid approval run id.");
    }

    const decoder = getSqliteTextDecoder(this.db);
    const rows = this.db
      .prepare(
        `SELECT ${SELECT_APPROVAL_RUN_COLUMNS}
         FROM approval_runs
         WHERE (typeof(id) = 'text' AND id = ?)
            OR (typeof(id) = 'blob' AND id = CAST(? AS BLOB))
         ORDER BY rowid DESC`,
      )
      .all(validId, validId) as RawApprovalRunRow[];

    if (rows.length === 0) return null;
    if (rows.length > 1) {
      const firstDecoded = decodeApprovalRunRow(rows[0], decoder).record;
      return {
        ...firstDecoded,
        mode: "enforce",
        verdictJson: CORRUPT_VERDICT_JSON,
        classifierCacheJson: "{}",
        statusPosted: false,
        reviewPosted: false,
      };
    }

    return decodeApprovalRunRow(rows[0], decoder).record;
  }

  /**
   * List `approval_runs` rows matching optional filters, newest first (`created_at DESC, rowid DESC`).
   */
  listApprovalRuns(opts: ListApprovalRunsOptions = {}): ApprovalRunRecord[] {
    if (!isPlainObject(opts)) {
      throw new Error("Invalid listApprovalRuns options: expected an object.");
    }

    const conditions: string[] = [];
    const params: unknown[] = [];

    if (opts.repo !== undefined) {
      const normalizedRepo = parseNormalizedRepo(opts.repo, true);
      if (normalizedRepo === null) {
        throw new Error("Invalid listApprovalRuns repo filter.");
      }
      conditions.push(
        "((typeof(repo) = 'text' AND LOWER(repo) = ?) OR (typeof(repo) = 'blob' AND length(repo) = length(CAST(? AS BLOB)) AND LOWER(CAST(repo AS TEXT)) = ?))",
      );
      params.push(normalizedRepo, normalizedRepo, normalizedRepo);
    }

    if (opts.prNumber !== undefined) {
      const validPrNumber = parsePositiveSafeInt(opts.prNumber);
      if (validPrNumber === null) {
        throw new Error("Invalid listApprovalRuns prNumber filter.");
      }
      conditions.push("typeof(pr_number) = 'integer' AND pr_number = ?");
      params.push(validPrNumber);
    }

    if (opts.headSha !== undefined) {
      const normalizedHeadSha = parseNormalizedOid(opts.headSha);
      if (normalizedHeadSha === null) {
        throw new Error("Invalid listApprovalRuns headSha filter.");
      }
      conditions.push(
        "((typeof(head_sha) = 'text' AND LOWER(head_sha) = ?) OR (typeof(head_sha) = 'blob' AND length(head_sha) = length(CAST(? AS BLOB)) AND LOWER(CAST(head_sha AS TEXT)) = ?))",
      );
      params.push(normalizedHeadSha, normalizedHeadSha, normalizedHeadSha);
    }

    const limit = normalizeListLimit(opts.limit);
    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const rows = this.db
      .prepare(
        `SELECT ${SELECT_APPROVAL_RUN_COLUMNS}
         FROM approval_runs
         ${whereClause}
         ORDER BY created_at DESC, rowid DESC
         LIMIT ?`,
      )
      .all(...params, limit) as RawApprovalRunRow[];

    const decoder = getSqliteTextDecoder(this.db);
    return rows.map((row) => decodeApprovalRunRow(row, decoder).record);
  }

  /**
   * Return the newest `approval_runs` record for `(repo, prNumber)` and optional `headSha`.
   */
  getLatestApprovalRun(
    repo: string,
    prNumber: number,
    headSha?: string,
  ): ApprovalRunRecord | null {
    const validRepo = parseNormalizedRepo(repo, true);
    if (validRepo === null) {
      throw new Error("Invalid approval run repo.");
    }
    const validPrNumber = parsePositiveSafeInt(prNumber);
    if (validPrNumber === null) {
      throw new Error("Invalid approval run prNumber.");
    }
    if (headSha !== undefined && parseNormalizedOid(headSha) === null) {
      throw new Error("Invalid approval run headSha.");
    }
    return (
      this.listApprovalRuns({
        repo: validRepo,
        prNumber: validPrNumber,
        headSha,
        limit: 1,
      })[0] ?? null
    );
  }

  /**
   * Look up the newest valid cached classifier entry matching `(repo, prNumber, headSha, classifierSha)`
   * and optional `comparisonKey`. Corrupt `approval_runs` rows are skipped fail-closed, and when
   * `comparisonKey` is specified, entries lacking it or bound to a different comparison are skipped as misses.
   */
  getCachedClassifierResult(
    repo: string,
    prNumber: number,
    headSha: string,
    classifierSha: string,
    comparisonKey?: string,
  ): CachedClassifierEntry | null {
    const normalizedRepo = parseNormalizedRepo(repo, true);
    if (normalizedRepo === null) {
      throw new Error("Invalid classifier cache repo.");
    }
    const validPrNumber = parsePositiveSafeInt(prNumber);
    if (validPrNumber === null) {
      throw new Error("Invalid classifier cache prNumber.");
    }
    const normalizedHeadSha = parseNormalizedOid(headSha);
    if (normalizedHeadSha === null) {
      throw new Error("Invalid classifier cache headSha.");
    }
    const normalizedClassifierSha = parseNormalizedOid(classifierSha);
    if (normalizedClassifierSha === null) {
      throw new Error("Invalid classifier cache classifierSha.");
    }
    let normalizedComparisonKey: string | null = null;
    if (comparisonKey !== undefined) {
      normalizedComparisonKey = parseNormalizedSha256(comparisonKey);
      if (normalizedComparisonKey === null) {
        throw new Error("Invalid classifier cache comparisonKey.");
      }
    }

    const stmt = this.db.prepare(
      `SELECT ${SELECT_APPROVAL_RUN_COLUMNS}
       FROM approval_runs
       WHERE typeof(repo) = 'text' AND LOWER(repo) = ?
         AND typeof(pr_number) = 'integer' AND pr_number = ?
         AND typeof(head_sha) = 'text' AND LOWER(head_sha) = ?
       ORDER BY created_at DESC, rowid DESC`,
    );

    const decoder = getSqliteTextDecoder(this.db);
    for (const row of stmt.iterate(
      normalizedRepo,
      validPrNumber,
      normalizedHeadSha,
    ) as IterableIterator<RawApprovalRunRow>) {
      const decoded = decodeApprovalRunRow(row, decoder);
      if (!decoded.valid) {
        continue;
      }
      for (const entry of decoded.classifierCacheEntries) {
        if (entry.classifierSha !== normalizedClassifierSha) {
          continue;
        }
        if (
          normalizedComparisonKey !== null &&
          entry.comparisonKey !== normalizedComparisonKey
        ) {
          continue;
        }
        return { ...entry };
      }
    }
    return null;
  }
}
