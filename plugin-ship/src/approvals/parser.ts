import { createHash, type Hash } from "node:crypto";
import YAML from "yaml";
import { z } from "zod";
import { INVISIBLE_SOURCE } from "../safety/invisible.js";

export const MAX_APPROVALS_POLICY_BYTES = 256 * 1024;
export const MAX_CLASSIFIER_DEF_BYTES = 128 * 1024;
export const MAX_YAML_AST_DEPTH = 24;
export const MAX_YAML_AST_NODES = 10_000;
export const MAX_CLASSIFIER_COUNT = 200;
export const POLICY_BUNDLE_HASH_DOMAIN = "ship-approvals-policy-bundle:v1";

const INVISIBLE_RE = new RegExp(INVISIBLE_SOURCE, "u");
const SINGLE_LINE_CONTROL_RE = /[\u0000-\u001F\u007F-\u009F]/u;
// Allow \t (0x09), \n (0x0A), and \r (0x0D) in multiline text; reject NUL, ESC, and other C0/C1 controls.
const MULTILINE_CONTROL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/u;

const CLASSIFIER_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/u;
const RULE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/u;
const OUTCOME_LABEL_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u;
const CLASSIFIER_SHA_RE = /^[A-Za-z0-9_-]{1,128}$/u;
const AUTHOR_LOGIN_RE = /^[A-Za-z0-9](?:[A-Za-z0-9_-]{0,112}[A-Za-z0-9])?(?:\[bot\])?$/u;

const RESERVED_IDENTIFIER_NAMES: ReadonlySet<string> = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);

function isSafeIdentifier(value: string, re: RegExp): boolean {
  return re.test(value) && !RESERVED_IDENTIFIER_NAMES.has(value);
}

function isValidGlobPattern(value: string): boolean {
  if (value.length < 1 || value.length > 300) return false;
  if (value !== value.trim()) return false;
  if (SINGLE_LINE_CONTROL_RE.test(value) || INVISIBLE_RE.test(value)) return false;
  if (value.includes("\\")) return false;
  if (value.startsWith("/") || value.endsWith("/") || value.includes("//")) return false;
  if (/(?:^|\/)\.\.?(?:\/|$)/u.test(value)) return false;
  return true;
}

function isValidBranchName(value: string): boolean {
  if (value.length < 1 || value.length > 200) return false;
  if (value !== value.trim()) return false;
  if (SINGLE_LINE_CONTROL_RE.test(value) || INVISIBLE_RE.test(value)) return false;
  if (/\s/u.test(value)) return false;
  if (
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

function isCanonicalRelativePosixPath(value: string): boolean {
  if (typeof value !== "string") return false;
  if (value.length < 1 || value.length > 512) return false;
  if (value !== value.trim()) return false;
  if (SINGLE_LINE_CONTROL_RE.test(value) || INVISIBLE_RE.test(value)) return false;
  if (value.includes("\\")) return false;
  if (value.startsWith("/") || value.endsWith("/") || value.includes("//")) return false;
  return !value.split("/").some((seg) => seg.length === 0 || seg === "." || seg === "..");
}

function singleLineTextSchema(maxLen: number, label: string) {
  return z
    .string()
    .min(1, `${label} must not be empty`)
    .max(maxLen, `${label} exceeds maximum length of ${maxLen}`)
    .refine((v) => v === v.trim(), `${label} must not have leading or trailing whitespace`)
    .refine((v) => !SINGLE_LINE_CONTROL_RE.test(v), `${label} contains disallowed control characters`)
    .refine(
      (v) => !INVISIBLE_RE.test(v),
      `${label} contains disallowed invisible or bidirectional characters`,
    );
}

function multilineTextSchema(maxLen: number, label: string) {
  return z
    .string()
    .min(1, `${label} must not be empty`)
    .max(maxLen, `${label} exceeds maximum length of ${maxLen}`)
    .refine((v) => v.trim().length > 0, `${label} must not be whitespace-only`)
    .refine((v) => !MULTILINE_CONTROL_RE.test(v), `${label} contains disallowed control characters`)
    .refine(
      (v) => !INVISIBLE_RE.test(v),
      `${label} contains disallowed invisible or bidirectional characters`,
    );
}

function parseStrictYamlMapping(raw: string, label: string, maxBytes: number): unknown {
  if (typeof raw !== "string") {
    throw new Error(`${label} must be a string.`);
  }
  if (Buffer.byteLength(raw, "utf8") > maxBytes) {
    throw new Error(`${label} exceeds maximum size of ${maxBytes} bytes.`);
  }
  if (MULTILINE_CONTROL_RE.test(raw)) {
    throw new Error(`${label} contains disallowed control characters.`);
  }
  if (INVISIBLE_RE.test(raw)) {
    throw new Error(`${label} contains disallowed invisible or bidirectional Unicode characters.`);
  }

  const docs = YAML.parseAllDocuments(raw, {
    uniqueKeys: true,
    merge: false,
    strict: true,
    schema: "core",
    version: "1.2",
  });

  if (docs.length === 0) {
    throw new Error(`${label} is empty; expected a single YAML mapping.`);
  }
  if (docs.length > 1) {
    throw new Error(`${label} must contain only a single YAML document.`);
  }

  const doc = docs[0]!;
  if (doc.errors.length > 0) {
    throw new Error(`${label} has invalid YAML: ${doc.errors[0]!.message}`);
  }
  if (doc.warnings.length > 0) {
    throw new Error(`${label} has disallowed YAML construct: ${doc.warnings[0]!.message}`);
  }
  if (!YAML.isMap(doc.contents)) {
    throw new Error(`${label} root must be a YAML mapping.`);
  }

  let nodeCount = 0;
  let astViolation: string | null = null;
  YAML.visit(doc.contents, (_key, node, path) => {
    nodeCount += 1;
    if (nodeCount > MAX_YAML_AST_NODES) {
      astViolation = `${label} exceeds maximum YAML AST node count (${MAX_YAML_AST_NODES}).`;
      return YAML.visit.BREAK;
    }
    if (path.length > MAX_YAML_AST_DEPTH) {
      astViolation = `${label} exceeds maximum YAML nesting depth (${MAX_YAML_AST_DEPTH}).`;
      return YAML.visit.BREAK;
    }
    if (YAML.isAlias(node)) {
      astViolation = `${label} must not contain YAML aliases.`;
      return YAML.visit.BREAK;
    }
    if (node !== null && typeof node === "object") {
      if ("anchor" in node && node.anchor) {
        astViolation = `${label} must not contain YAML anchors.`;
        return YAML.visit.BREAK;
      }
      if ("tag" in node && node.tag) {
        astViolation = `${label} must not contain explicit YAML tags.`;
        return YAML.visit.BREAK;
      }
      if (YAML.isPair(node)) {
        if (!YAML.isScalar(node.key) || typeof node.key.value !== "string") {
          astViolation = `${label} mapping keys must be plain strings.`;
          return YAML.visit.BREAK;
        }
        if (RESERVED_IDENTIFIER_NAMES.has(node.key.value)) {
          astViolation = `${label} contains forbidden mapping key "${node.key.value}".`;
          return YAML.visit.BREAK;
        }
      }
    }
    return undefined;
  });

  if (astViolation) {
    throw new Error(astViolation);
  }

  return doc.toJS({ maxAliasCount: 0 });
}

export const approvalActionSchema = z.enum(["approve", "comment", "request_changes"]);
export type ApprovalAction = z.infer<typeof approvalActionSchema>;

export const authorAssociationSchema = z.enum([
  "OWNER",
  "MEMBER",
  "COLLABORATOR",
  "CONTRIBUTOR",
  "FIRST_TIMER",
  "FIRST_TIME_CONTRIBUTOR",
  "MANNEQUIN",
  "NONE",
]);
export type AuthorAssociation = z.infer<typeof authorAssociationSchema>;

export const outcomeLabelSchema = z
  .string()
  .refine(
    (v) => isSafeIdentifier(v, OUTCOME_LABEL_RE),
    "Invalid outcome label (expected alphanumeric start, 1-64 chars of [A-Za-z0-9_-])",
  );

const globPatternSchema = z
  .string()
  .refine(isValidGlobPattern, "Invalid relative POSIX glob pattern");

const branchNameSchema = z.string().refine(isValidBranchName, "Invalid Git branch name");

const authorLoginSchema = z
  .string()
  .min(1)
  .max(120)
  .refine((v) => isSafeIdentifier(v, AUTHOR_LOGIN_RE), "Invalid GitHub author login");

const labelNameSchema = singleLineTextSchema(120, "label");

export const approvalWhenSchema = z
  .object({
    all_paths_match: z.array(globPatternSchema).min(1).max(100).optional(),
    any_path_matches: z.array(globPatternSchema).min(1).max(100).optional(),
    no_path_matches: z.array(globPatternSchema).min(1).max(100).optional(),
    max_changed_files: z.number().int().min(0).max(10_000).optional(),
    max_changed_lines: z.number().int().min(0).max(1_000_000).optional(),
    base_branches: z.array(branchNameSchema).min(1).max(50).optional(),
    authors: z.array(authorLoginSchema).min(1).max(100).optional(),
    author_associations: z.array(authorAssociationSchema).min(1).max(10).optional(),
    labels_include: z.array(labelNameSchema).min(1).max(50).optional(),
    labels_exclude: z.array(labelNameSchema).min(1).max(50).optional(),
    is_draft: z.boolean().optional(),
    ci_green: z.boolean().optional(),
    gate_receipt_pass: z.boolean().optional(),
    no_never_edit_paths: z.boolean().optional(),
  })
  .strict();

export type ApprovalWhen = z.infer<typeof approvalWhenSchema>;

export const approvalClassifierPredicateSchema = z
  .object({
    name: z
      .string()
      .refine((v) => isSafeIdentifier(v, CLASSIFIER_NAME_RE), "Invalid classifier name"),
    expect: outcomeLabelSchema.default("pass"),
  })
  .strict();

export const approvalRuleSchema = z
  .object({
    id: z.string().refine((v) => isSafeIdentifier(v, RULE_ID_RE), "Invalid rule id"),
    description: multilineTextSchema(500, "rule description").optional(),
    when: approvalWhenSchema.default({}),
    classifier: approvalClassifierPredicateSchema.optional(),
    action: approvalActionSchema,
    seats: z.number().int().min(0).max(10).default(0),
  })
  .strict();

export type ApprovalRule = z.infer<typeof approvalRuleSchema>;

export const approvalsPolicySchema = z
  .object({
    version: z.literal(1),
    mode: z.enum(["observe", "enforce"]).default("observe"),
    status_context: singleLineTextSchema(120, "status_context").default(
      "Cloudroom Ship / Approvals",
    ),
    default_action: approvalActionSchema.default("comment"),
    rules: z.array(approvalRuleSchema).max(100),
  })
  .strict()
  .superRefine((policy, ctx) => {
    const seen = new Set<string>();
    for (let i = 0; i < policy.rules.length; i++) {
      const rule = policy.rules[i]!;
      if (seen.has(rule.id)) {
        ctx.addIssue({
          code: "custom",
          path: ["rules", i, "id"],
          message: `Duplicate approval rule id "${rule.id}" in .claude/approvals.yml.`,
        });
      }
      seen.add(rule.id);
    }
  });

export type ApprovalsPolicy = z.infer<typeof approvalsPolicySchema>;

export const classifierDefSchema = z
  .object({
    version: z.literal(1),
    name: z
      .string()
      .refine((v) => isSafeIdentifier(v, CLASSIFIER_NAME_RE), "Invalid classifier name"),
    description: multilineTextSchema(1000, "classifier description"),
    prompt: multilineTextSchema(16_000, "classifier prompt"),
    outcomes: z.array(outcomeLabelSchema).min(1).max(10).default(["pass", "fail"]),
    fail_closed: z.boolean().default(true),
  })
  .strict()
  .superRefine((def, ctx) => {
    const seen = new Set<string>();
    for (let i = 0; i < def.outcomes.length; i++) {
      const lower = def.outcomes[i]!.toLowerCase();
      if (seen.has(lower)) {
        ctx.addIssue({
          code: "custom",
          path: ["outcomes", i],
          message: `Classifier "${def.name}" defines duplicate outcome labels.`,
        });
      }
      seen.add(lower);
    }
  });

export type ClassifierDef = z.infer<typeof classifierDefSchema>;

export interface ClassifierSource {
  name: string;
  path: string;
  raw: string;
  sha: string;
}

export interface LoadedClassifier extends ClassifierDef {
  path: string;
  sha: string;
}

/**
 * Parse and validate `.claude/approvals.yml` (strict YAML 1.2 mapping, version: 1, unique rule IDs).
 */
export function parseApprovalsPolicy(raw: string): ApprovalsPolicy {
  const doc = parseStrictYamlMapping(raw, ".claude/approvals.yml", MAX_APPROVALS_POLICY_BYTES);
  return approvalsPolicySchema.parse(doc);
}

/**
 * Parse and validate a `.claude/classifiers/<name>/def.yml` classifier definition.
 */
export function parseClassifierDef(raw: string, expectedName?: string): ClassifierDef {
  if (expectedName !== undefined) {
    if (typeof expectedName !== "string" || !isSafeIdentifier(expectedName, CLASSIFIER_NAME_RE)) {
      throw new Error(`Invalid expected classifier name "${String(expectedName)}".`);
    }
  }

  const label =
    expectedName !== undefined
      ? `.claude/classifiers/${expectedName}/def.yml`
      : "classifier definition";
  const doc = parseStrictYamlMapping(raw, label, MAX_CLASSIFIER_DEF_BYTES);
  const parsed = classifierDefSchema.parse(doc);

  if (expectedName !== undefined && parsed.name !== expectedName) {
    throw new Error(
      `Classifier definition name "${parsed.name}" does not match directory name "${expectedName}".`,
    );
  }
  return parsed;
}

/**
 * Load all default-branch classifier definitions and validate canonical paths, SHAs, and rule references.
 */
export function loadAndValidateClassifiers(
  policy: ApprovalsPolicy,
  sources: readonly ClassifierSource[],
): Map<string, LoadedClassifier> {
  if (sources.length > MAX_CLASSIFIER_COUNT) {
    throw new Error(
      `Classifier count (${sources.length}) exceeds maximum allowed (${MAX_CLASSIFIER_COUNT}).`,
    );
  }

  const map = new Map<string, LoadedClassifier>();
  for (const src of sources) {
    if (typeof src.name !== "string" || !isSafeIdentifier(src.name, CLASSIFIER_NAME_RE)) {
      throw new Error(`Invalid classifier name "${String(src.name)}" from "${src.path}".`);
    }
    const expectedPath = `.claude/classifiers/${src.name}/def.yml`;
    if (src.path !== expectedPath) {
      throw new Error(
        `Classifier "${src.name}" path "${src.path}" must equal canonical path "${expectedPath}".`,
      );
    }
    if (typeof src.sha !== "string" || !CLASSIFIER_SHA_RE.test(src.sha)) {
      throw new Error(`Invalid classifier blob sha "${String(src.sha)}" for "${src.name}".`);
    }
    if (map.has(src.name)) {
      throw new Error(`Duplicate classifier definition "${src.name}".`);
    }
    const def = parseClassifierDef(src.raw, src.name);
    map.set(src.name, { ...def, path: src.path, sha: src.sha });
  }

  for (const rule of policy.rules) {
    if (!rule.classifier) continue;
    const cls = map.get(rule.classifier.name);
    if (!cls) {
      throw new Error(
        `Approval rule "${rule.id}" references missing default-branch classifier "${rule.classifier.name}".`,
      );
    }
    const validExpect = cls.outcomes.some(
      (outcome) => outcome.toLowerCase() === rule.classifier!.expect.toLowerCase(),
    );
    if (!validExpect) {
      throw new Error(
        `Approval rule "${rule.id}" expects outcome "${rule.classifier.expect}" which is not in classifier "${cls.name}" outcomes (${cls.outcomes.join(", ")}).`,
      );
    }
  }

  return map;
}

function updateLengthPrefixed(hash: Hash, value: string): void {
  const bytes = Buffer.from(value, "utf8");
  hash.update(`${bytes.length}:`, "utf8");
  hash.update(bytes);
  hash.update("\0", "utf8");
}

/**
 * Compute a deterministic, domain-separated, length-prefixed SHA-256 over default-branch policy and classifier sources.
 */
export function computePolicyBundleSha(
  policyRaw: string,
  classifiers: readonly { path: string; sha: string }[],
): string {
  if (typeof policyRaw !== "string") {
    throw new Error("Policy raw content must be a string.");
  }
  if (Buffer.byteLength(policyRaw, "utf8") > MAX_APPROVALS_POLICY_BYTES) {
    throw new Error(
      `Policy raw content exceeds maximum size of ${MAX_APPROVALS_POLICY_BYTES} bytes.`,
    );
  }
  if (classifiers.length > MAX_CLASSIFIER_COUNT) {
    throw new Error(
      `Classifier count (${classifiers.length}) exceeds maximum allowed (${MAX_CLASSIFIER_COUNT}).`,
    );
  }

  const seenPaths = new Set<string>();
  const validated = classifiers.map((c) => {
    if (!isCanonicalRelativePosixPath(c.path)) {
      throw new Error(`Invalid classifier path "${String(c.path)}" in policy bundle hash.`);
    }
    if (typeof c.sha !== "string" || !CLASSIFIER_SHA_RE.test(c.sha)) {
      throw new Error(`Invalid classifier sha "${String(c.sha)}" for "${c.path}".`);
    }
    if (seenPaths.has(c.path)) {
      throw new Error(`Duplicate classifier path "${c.path}" in policy bundle hash.`);
    }
    seenPaths.add(c.path);
    return { path: c.path, sha: c.sha };
  });

  const sorted = [...validated].sort((a, b) =>
    a.path < b.path ? -1 : a.path > b.path ? 1 : 0,
  );

  const hash = createHash("sha256");
  updateLengthPrefixed(hash, POLICY_BUNDLE_HASH_DOMAIN);
  updateLengthPrefixed(hash, policyRaw);
  updateLengthPrefixed(hash, String(sorted.length));
  for (const c of sorted) {
    updateLengthPrefixed(hash, c.path);
    updateLengthPrefixed(hash, c.sha);
  }
  return hash.digest("hex");
}
