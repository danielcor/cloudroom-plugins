import { types } from "node:util";
import type { ApprovalAction } from "./parser.js";

/** Maximum number of approval rules permitted in a single evaluation pass (matches parser cap). */
export const MAX_APPROVAL_RULES = 100;

/** Maximum required review seats permitted on any individual rule (matches parser cap). */
export const MAX_RULE_SEATS = 10;

/** Closed allowlist of classifier failure codes accepted by the combiner and reporter. */
export const APPROVAL_CLASSIFIER_ERROR_CODES = Object.freeze([
  "budget_exceeded",
  "timeout",
  "empty_output",
  "missing_verdict",
  "invalid_outcome",
  "missing_definition",
  "execution_failed",
  "classifier_error",
] as const);

export type ApprovalClassifierErrorCode = (typeof APPROVAL_CLASSIFIER_ERROR_CODES)[number];

/** Severity ordering across approval verdicts (`request_changes > comment > approve`). */
export const ACTION_SEVERITY: Readonly<Record<ApprovalAction, number>> = Object.freeze({
  approve: 1,
  comment: 2,
  request_changes: 3,
});

/** Classifier outcome state attached to an evaluated approval rule. */
export type EvaluatedClassifierInput =
  | { readonly kind: "none" }
  | { readonly kind: "skipped" }
  | { readonly kind: "passed" }
  | { readonly kind: "failed" }
  | { readonly kind: "error"; readonly errorCode: ApprovalClassifierErrorCode };

/** Single rule evaluation input passed to `combineApprovalRuleResults`. */
export interface EvaluatedApprovalRuleInput {
  readonly ruleId: string;
  readonly action: ApprovalAction;
  readonly seats: number;
  readonly deterministicMatched: boolean;
  readonly classifier: EvaluatedClassifierInput;
}

/** Policy evaluation inputs required to combine rule verdicts into a single decision. */
export interface CombineApprovalRulesInput {
  readonly defaultAction: ApprovalAction;
  readonly rules: readonly EvaluatedApprovalRuleInput[];
}

/** Normalized per-rule outcome recorded in `CombinedApprovalVerdict`. */
export interface CombinedApprovalRuleOutcome {
  readonly ruleId: string;
  readonly action: ApprovalAction;
  readonly seats: number;
  readonly deterministicMatched: boolean;
  readonly classifierKind: EvaluatedClassifierInput["kind"];
  readonly classifierErrorCode: ApprovalClassifierErrorCode | null;
  readonly matched: boolean;
}

/** Combined policy decision ready for audit persistence and GitHub status/review reporting. */
export interface CombinedApprovalVerdict {
  readonly verdict: ApprovalAction;
  readonly requiredSeats: number;
  readonly usedFallbackDefault: boolean;
  readonly failClosedTriggered: boolean;
  readonly matchedRuleIds: readonly string[];
  readonly erroredRuleIds: readonly string[];
  readonly classifierErrors: readonly ApprovalClassifierErrorCode[];
  readonly ruleOutcomes: readonly CombinedApprovalRuleOutcome[];
}

const VALID_ACTIONS: ReadonlySet<string> = new Set<string>(["approve", "comment", "request_changes"]);
const CLASSIFIER_ERROR_CODE_SET: ReadonlySet<string> = new Set<string>(APPROVAL_CLASSIFIER_ERROR_CODES);
const RULE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/u;
const RESERVED_RULE_IDS: ReadonlySet<string> = new Set<string>(["__proto__", "constructor", "prototype"]);

const ALLOWED_INPUT_KEYS: ReadonlySet<string> = new Set<string>(["defaultAction", "rules"]);
const ALLOWED_RULE_KEYS: ReadonlySet<string> = new Set<string>([
  "ruleId",
  "action",
  "seats",
  "deterministicMatched",
  "classifier",
]);
const ALLOWED_SIMPLE_CLASSIFIER_KEYS: ReadonlySet<string> = new Set<string>(["kind"]);
const ALLOWED_ERROR_CLASSIFIER_KEYS: ReadonlySet<string> = new Set<string>(["kind", "errorCode"]);

function assertPlainObjectBase(value: unknown, label: string): void {
  if (typeof value !== "object" || value === null || types.isProxy(value) || Array.isArray(value)) {
    throw new Error(`${label} must be a non-null plain object.`);
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    throw new Error(`${label} must have Object.prototype or null prototype.`);
  }
  if (Object.getOwnPropertySymbols(value).length > 0) {
    throw new Error(`${label} must not contain symbol properties.`);
  }
}

function snapshotPlainObject(
  value: unknown,
  label: string,
  allowedKeys: ReadonlySet<string>,
): Record<string, unknown> {
  assertPlainObjectBase(value, label);
  const target = value as Record<string, unknown>;
  const out: Record<string, unknown> = Object.create(null);

  for (const key of Object.getOwnPropertyNames(target)) {
    if (!allowedKeys.has(key)) {
      throw new Error(`${label} contains unexpected property.`);
    }
    const desc = Object.getOwnPropertyDescriptor(target, key);
    if (!desc || !desc.enumerable || !("value" in desc)) {
      throw new Error(`${label} contains non-enumerable or accessor property.`);
    }
    Object.defineProperty(out, key, {
      value: desc.value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }

  for (const requiredKey of allowedKeys) {
    if (!Object.hasOwn(out, requiredKey)) {
      throw new Error(`${label} is missing required property "${requiredKey}".`);
    }
  }

  return out;
}

function snapshotDenseArray(value: unknown, label: string, maxLength: number): unknown[] {
  if (types.isProxy(value) || !Array.isArray(value)) {
    throw new Error(`${label} must be a plain array.`);
  }
  if (Object.getPrototypeOf(value) !== Array.prototype) {
    throw new Error(`${label} must inherit directly from Array.prototype.`);
  }
  if (Object.getOwnPropertySymbols(value).length > 0) {
    throw new Error(`${label} must not contain symbol properties.`);
  }

  const len = value.length;
  if (!Number.isSafeInteger(len) || len < 0 || len > maxLength) {
    throw new Error(`${label} length exceeds maximum allowed count of ${maxLength}.`);
  }

  const names = Object.getOwnPropertyNames(value);
  if (names.length !== len + 1) {
    throw new Error(`${label} must be a dense array without holes or extra properties.`);
  }
  for (const name of names) {
    if (name === "length") continue;
    const idx = Number(name);
    if (!Number.isInteger(idx) || idx < 0 || idx >= len || String(idx) !== name) {
      throw new Error(`${label} contains unexpected non-index property.`);
    }
  }

  const out: unknown[] = [];
  for (let i = 0; i < len; i++) {
    const desc = Object.getOwnPropertyDescriptor(value, i);
    if (!desc || !desc.enumerable || !("value" in desc)) {
      throw new Error(`${label}[${i}] must be an enumerable own data element.`);
    }
    out.push(desc.value);
  }
  return out;
}

function validateAction(value: unknown, label: string): ApprovalAction {
  if (typeof value !== "string" || !VALID_ACTIONS.has(value)) {
    throw new Error(`${label} must be a valid approval action.`);
  }
  return value as ApprovalAction;
}

function snapshotClassifierInput(
  value: unknown,
  label: string,
  deterministicMatched: boolean,
): { readonly kind: EvaluatedClassifierInput["kind"]; readonly errorCode: ApprovalClassifierErrorCode | null } {
  assertPlainObjectBase(value, label);
  const kindDesc = Object.getOwnPropertyDescriptor(value, "kind");
  if (!kindDesc || !kindDesc.enumerable || !("value" in kindDesc) || typeof kindDesc.value !== "string") {
    throw new Error(`${label}.kind must be an enumerable string data property.`);
  }
  const rawKind = kindDesc.value;

  let allowedKeys: ReadonlySet<string>;
  if (rawKind === "none" || rawKind === "skipped" || rawKind === "passed" || rawKind === "failed") {
    allowedKeys = ALLOWED_SIMPLE_CLASSIFIER_KEYS;
  } else if (rawKind === "error") {
    allowedKeys = ALLOWED_ERROR_CLASSIFIER_KEYS;
  } else {
    throw new Error(`${label}.kind is not a valid classifier state.`);
  }

  const snap = snapshotPlainObject(value, label, allowedKeys);
  const kind = snap.kind as EvaluatedClassifierInput["kind"];

  if (!deterministicMatched && kind !== "none" && kind !== "skipped") {
    throw new Error(`${label}.kind cannot represent classifier execution when deterministicMatched is false.`);
  }
  if (deterministicMatched && kind === "skipped") {
    throw new Error(`${label}.kind cannot be "skipped" when deterministicMatched is true.`);
  }

  if (kind === "error") {
    const rawCode = snap.errorCode;
    if (typeof rawCode !== "string" || !CLASSIFIER_ERROR_CODE_SET.has(rawCode)) {
      throw new Error(`${label}.errorCode must be an allowlisted classifier error code.`);
    }
    return { kind, errorCode: rawCode as ApprovalClassifierErrorCode };
  }

  return { kind, errorCode: null };
}

function validateAndSnapshotRule(
  rawRule: unknown,
  index: number,
  seenRuleIds: Set<string>,
): {
  readonly ruleId: string;
  readonly action: ApprovalAction;
  readonly seats: number;
  readonly deterministicMatched: boolean;
  readonly classifierKind: EvaluatedClassifierInput["kind"];
  readonly classifierErrorCode: ApprovalClassifierErrorCode | null;
} {
  const label = `rules[${index}]`;
  const snap = snapshotPlainObject(rawRule, label, ALLOWED_RULE_KEYS);

  const rawRuleId = snap.ruleId;
  if (
    typeof rawRuleId !== "string" ||
    RESERVED_RULE_IDS.has(rawRuleId) ||
    !RULE_ID_RE.test(rawRuleId)
  ) {
    throw new Error(`${label}.ruleId must be a valid lowercase approval rule identifier.`);
  }
  if (seenRuleIds.has(rawRuleId)) {
    throw new Error(`Duplicate ruleId "${rawRuleId}" at ${label}.`);
  }
  seenRuleIds.add(rawRuleId);

  const action = validateAction(snap.action, `${label}.action`);

  const rawSeats = snap.seats;
  if (
    typeof rawSeats !== "number" ||
    !Number.isSafeInteger(rawSeats) ||
    rawSeats < 0 ||
    rawSeats > MAX_RULE_SEATS
  ) {
    throw new Error(`${label}.seats must be an integer between 0 and ${MAX_RULE_SEATS}.`);
  }
  // Normalize signed -0 so outputs never expose Object.is(seats, -0).
  const seats = rawSeats === 0 ? 0 : rawSeats;

  const deterministicMatched = snap.deterministicMatched;
  if (typeof deterministicMatched !== "boolean") {
    throw new Error(`${label}.deterministicMatched must be a boolean.`);
  }

  const classifier = snapshotClassifierInput(
    snap.classifier,
    `${label}.classifier`,
    deterministicMatched,
  );

  return {
    ruleId: rawRuleId,
    action,
    seats,
    deterministicMatched,
    classifierKind: classifier.kind,
    classifierErrorCode: classifier.errorCode,
  };
}

/** Return the stricter of two validated approval actions (`request_changes > comment > approve`). */
export function strictestAction(a: ApprovalAction, b: ApprovalAction): ApprovalAction {
  const validA = validateAction(a, "first action");
  const validB = validateAction(b, "second action");
  return ACTION_SEVERITY[validA] >= ACTION_SEVERITY[validB] ? validA : validB;
}

/**
 * Combine evaluated `.claude/approvals.yml` rule results into one fail-closed policy verdict:
 * - among matching rules, `request_changes` > `comment` > `approve` and `requiredSeats` is the max;
 * - any non-approve verdict requires at least 1 approval seat;
 * - if zero rules matched, fallback to `defaultAction` (`0` seats for `approve`, `1` otherwise);
 * - any classifier error unconditionally triggers fail-closed escalation so errored rules cannot
 *   auto-approve and cannot drop stricter `request_changes` or higher seat counts.
 */
export function combineApprovalRuleResults(
  input: CombineApprovalRulesInput,
): CombinedApprovalVerdict {
  const inputSnap = snapshotPlainObject(input, "input", ALLOWED_INPUT_KEYS);
  const defaultAction = validateAction(inputSnap.defaultAction, "input.defaultAction");
  const rawRules = snapshotDenseArray(inputSnap.rules, "input.rules", MAX_APPROVAL_RULES);

  const seenRuleIds = new Set<string>();
  const ruleOutcomes: CombinedApprovalRuleOutcome[] = [];
  const matchedOutcomes: CombinedApprovalRuleOutcome[] = [];
  const erroredOutcomes: CombinedApprovalRuleOutcome[] = [];
  const matchedRuleIds: string[] = [];
  const erroredRuleIds: string[] = [];
  const classifierErrors: ApprovalClassifierErrorCode[] = [];

  for (let i = 0; i < rawRules.length; i++) {
    const validated = validateAndSnapshotRule(rawRules[i], i, seenRuleIds);
    const matched =
      validated.deterministicMatched &&
      (validated.classifierKind === "none" || validated.classifierKind === "passed");

    const outcome: CombinedApprovalRuleOutcome = Object.freeze({
      ruleId: validated.ruleId,
      action: validated.action,
      seats: validated.seats,
      deterministicMatched: validated.deterministicMatched,
      classifierKind: validated.classifierKind,
      classifierErrorCode: validated.classifierErrorCode,
      matched,
    });
    ruleOutcomes.push(outcome);

    if (matched) {
      matchedOutcomes.push(outcome);
      matchedRuleIds.push(outcome.ruleId);
    }
    if (outcome.classifierErrorCode !== null) {
      erroredOutcomes.push(outcome);
      erroredRuleIds.push(outcome.ruleId);
      classifierErrors.push(outcome.classifierErrorCode);
    }
  }

  let verdict: ApprovalAction;
  let requiredSeats: number;
  let usedFallbackDefault: boolean;

  if (matchedOutcomes.length === 0) {
    usedFallbackDefault = true;
    verdict = defaultAction;
    requiredSeats = defaultAction === "approve" ? 0 : 1;
  } else {
    usedFallbackDefault = false;
    verdict = "approve";
    requiredSeats = 0;
    for (const mr of matchedOutcomes) {
      verdict = strictestAction(verdict, mr.action);
      if (mr.seats > requiredSeats) {
        requiredSeats = mr.seats;
      }
    }
    if (verdict !== "approve" && requiredSeats < 1) {
      requiredSeats = 1;
    }
  }

  // Unconditional fail-closed escalation on classifier errors so errored rules never auto-approve
  // and never lose stricter `request_changes` actions or higher seat counts.
  const failClosedTriggered = erroredOutcomes.length > 0;
  for (const er of erroredOutcomes) {
    verdict = strictestAction(verdict, strictestAction("comment", er.action));
    requiredSeats = Math.max(requiredSeats, 1, er.seats);
  }

  return Object.freeze({
    verdict,
    requiredSeats,
    usedFallbackDefault,
    failClosedTriggered,
    matchedRuleIds: Object.freeze(matchedRuleIds),
    erroredRuleIds: Object.freeze(erroredRuleIds),
    classifierErrors: Object.freeze(classifierErrors),
    ruleOutcomes: Object.freeze(ruleOutcomes),
  });
}
