import { stripInvisible } from "../safety/invisible.js";

export interface GateCheckRun {
  status: string;
  conclusion: string | null;
}

export interface ParsedGateReceipt {
  repo: string;
  base: string;
  commit: string;
  gate: string;
  result: "PASS" | "FAIL";
  passedCount: number | null;
  failedCount: number | null;
  skippedCount: number | null;
  wall: string | null;
  host: string | null;
  bootstrap: string | null;
  notRun: string | null;
  sourceAuthor: string | null;
  sourceKind: string | null;
}

export interface EffectiveGateStatus {
  ciGreen: boolean;
  gateSatisfied: boolean;
  gateSource: "github_checks" | "sandbox_receipt" | "none";
  failingChecks: number;
  pendingChecks: number;
  totalChecks: number;
  receipt: ParsedGateReceipt | null;
}

const PASSING_CHECK_CONCLUSIONS = new Set(["success", "neutral", "skipped"]);
const GIT_SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;

function hasLoneSurrogate(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) {
        return true;
      }
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function assertSingleLineField(
  name: string,
  value: string,
  options: { allowEmpty?: boolean } = {},
): string {
  if (typeof value !== "string") {
    throw new Error(`Invalid Gate receipt ${name}: expected string.`);
  }
  if (hasLoneSurrogate(value)) {
    throw new Error(`Invalid Gate receipt ${name}: contains malformed UTF-16 surrogate.`);
  }
  if (/[\x00-\x1f\x7f-\x9f\u2028\u2029]/u.test(value)) {
    throw new Error(`Invalid Gate receipt ${name}: contains control or newline characters.`);
  }
  if (stripInvisible(value) !== value) {
    throw new Error(`Invalid Gate receipt ${name}: contains invisible or bidirectional characters.`);
  }
  if (/<!--/u.test(value)) {
    throw new Error(`Invalid Gate receipt ${name}: contains HTML comment opener.`);
  }
  if (/<\s*\/?\s*blockquote(?=[\s>/]|$)/iu.test(value)) {
    throw new Error(`Invalid Gate receipt ${name}: contains HTML blockquote markup.`);
  }
  const trimmed = value.trim();
  if (!options.allowEmpty && trimmed.length === 0) {
    throw new Error(`Invalid Gate receipt ${name}: must be non-empty.`);
  }
  return trimmed;
}

function assertOptionalCount(name: string, value: number | null | undefined): number | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(`Invalid Gate receipt ${name}: expected non-negative safe integer.`);
  }
  return value;
}

function isNonNegativeCount(value: number | null): boolean {
  return value === null || (typeof value === "number" && Number.isSafeInteger(value) && value >= 0);
}

function hasValidPassingCounts(
  passedCount: number | null,
  failedCount: number | null,
  skippedCount: number | null,
): boolean {
  if (
    !isNonNegativeCount(passedCount) ||
    !isNonNegativeCount(failedCount) ||
    !isNonNegativeCount(skippedCount)
  ) {
    return false;
  }
  if (failedCount !== null && failedCount > 0) return false;
  if (passedCount === 0) return false;
  if (passedCount === null && skippedCount !== null && skippedCount > 0) return false;
  return true;
}

function isValidPassingReceipt(
  receipt: ParsedGateReceipt | null | undefined,
): receipt is ParsedGateReceipt {
  if (!receipt || typeof receipt !== "object") return false;
  if (typeof receipt.commit !== "string" || !GIT_SHA_RE.test(receipt.commit)) return false;
  if (receipt.result !== "PASS") return false;
  return hasValidPassingCounts(receipt.passedCount, receipt.failedCount, receipt.skippedCount);
}

/**
 * Format a canonical `cloudroom-sandbox-gates` `Gate receipt` block.
 */
export function formatGateReceipt(input: {
  repo: string;
  base: string;
  commit: string;
  gate: string;
  result: "PASS" | "FAIL";
  passedCount?: number | null;
  failedCount?: number | null;
  skippedCount?: number | null;
  wall: string;
  host: string;
  bootstrap: string;
  notRun?: string | null;
}): string {
  const repo = assertSingleLineField("repo", input.repo);
  if (/\s+base:/iu.test(repo)) {
    throw new Error('Invalid Gate receipt repo: cannot contain inline "base:" delimiter.');
  }
  const base = assertSingleLineField("base", input.base);
  const commit = assertSingleLineField("commit", input.commit).toLowerCase();
  if (!GIT_SHA_RE.test(commit)) {
    throw new Error("Invalid Gate receipt commit: expected 40-char SHA-1 or 64-char SHA-256 hex digest.");
  }
  const gate = assertSingleLineField("gate", input.gate);
  if (input.result !== "PASS" && input.result !== "FAIL") {
    throw new Error(`Invalid Gate receipt result: expected "PASS" or "FAIL".`);
  }
  const passedCount = assertOptionalCount("passedCount", input.passedCount);
  const failedCount = assertOptionalCount("failedCount", input.failedCount);
  const skippedCount = assertOptionalCount("skippedCount", input.skippedCount);
  if (input.result === "PASS" && !hasValidPassingCounts(passedCount, failedCount, skippedCount)) {
    throw new Error(
      "Invalid Gate receipt PASS counts: failedCount must be 0/null and suite cannot have zero passed or skipped-only tests.",
    );
  }
  const wall = assertSingleLineField("wall", input.wall);
  const host = assertSingleLineField("host", input.host);
  const bootstrap = assertSingleLineField("bootstrap", input.bootstrap);
  const notRunRaw =
    input.notRun === undefined || input.notRun === null
      ? ""
      : assertSingleLineField("notRun", input.notRun, { allowEmpty: true });
  const notRun = notRunRaw || "none";

  const counts: string[] = [];
  if (passedCount !== null) counts.push(`passed=${passedCount}`);
  if (failedCount !== null) counts.push(`failed=${failedCount}`);
  if (skippedCount !== null) counts.push(`skipped=${skippedCount}`);
  const resultLine = counts.length > 0 ? `${input.result} ${counts.join(" ")}` : input.result;

  return [
    "Gate receipt",
    `  repo:      ${repo}`,
    `  base:      ${base}`,
    `  commit:    ${commit}`,
    `  gate:      ${gate}`,
    `  result:    ${resultLine}`,
    `  wall:      ${wall}`,
    `  host:      ${host}`,
    `  bootstrap: ${bootstrap}`,
    `  not run:   ${notRun}`,
  ].join("\n");
}

/**
 * Combine GitHub check runs with an optional trusted exact-SHA sandbox `Gate receipt`.
 * Real failing or pending GitHub checks are NEVER overridden by a sandbox receipt.
 */
export function evaluateEffectiveGateStatus(
  checkRuns: readonly GateCheckRun[],
  passingReceipt: ParsedGateReceipt | null,
): EffectiveGateStatus {
  const validReceipt = isValidPassingReceipt(passingReceipt) ? passingReceipt : null;

  let pendingChecks = 0;
  let failingChecks = 0;
  for (const check of checkRuns) {
    const status = check.status.trim().toLowerCase();
    const conclusion =
      check.conclusion === null ? null : check.conclusion.trim().toLowerCase() || null;
    if (status !== "completed" || conclusion === null) {
      pendingChecks += 1;
    } else if (!PASSING_CHECK_CONCLUSIONS.has(conclusion)) {
      failingChecks += 1;
    }
  }

  const totalChecks = checkRuns.length;

  if (totalChecks > 0 && pendingChecks === 0 && failingChecks === 0) {
    return {
      ciGreen: true,
      gateSatisfied: true,
      gateSource: "github_checks",
      failingChecks,
      pendingChecks,
      totalChecks,
      receipt: validReceipt,
    };
  }

  if (totalChecks === 0 && validReceipt !== null) {
    return {
      ciGreen: true,
      gateSatisfied: true,
      gateSource: "sandbox_receipt",
      failingChecks: 0,
      pendingChecks: 0,
      totalChecks: 0,
      receipt: validReceipt,
    };
  }

  return {
    ciGreen: false,
    gateSatisfied: false,
    gateSource: "none",
    failingChecks,
    pendingChecks,
    totalChecks,
    receipt: null,
  };
}
