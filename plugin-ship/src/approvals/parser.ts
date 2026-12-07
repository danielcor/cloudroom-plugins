import { createHash, type Hash } from "node:crypto";
import {
  Composer,
  CST,
  isAlias,
  isMap,
  isPair,
  isScalar,
  isSeq,
  Lexer,
  Parser,
} from "yaml";
import { z } from "zod";
import { gitOidSchema } from "../contract.js";
import { INVISIBLE_SOURCE } from "../safety/invisible.js";
import { isValidApprovalRuleId } from "./facts.js";

export const MAX_APPROVALS_POLICY_BYTES = 256 * 1024;
export const MAX_CLASSIFIER_DEF_BYTES = 128 * 1024;
export const MAX_YAML_AST_DEPTH = 24;
export const MAX_YAML_AST_NODES = 10_000;
export const MAX_CLASSIFIER_COUNT = 200;
export const POLICY_BUNDLE_HASH_DOMAIN = "ship-approvals-policy-bundle:v1";

// Bounded pre-composition budgets keep worst-case lexeme/CST overhead separate from the 10k AST node cap.
const MAX_YAML_STRUCTURAL_TOKENS = MAX_YAML_AST_NODES * 3;
const MAX_YAML_CST_WORK_ITEMS = MAX_YAML_AST_NODES * 3;

const INVISIBLE_RE = new RegExp(INVISIBLE_SOURCE, "u");
const SINGLE_LINE_CONTROL_RE = /[\u0000-\u001F\u007F-\u009F\u2028\u2029]/u;
// Allow \t (0x09), \n (0x0A), and \r (0x0D) in multiline text; reject NUL, ESC, and other C0/C1 controls.
const MULTILINE_CONTROL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/u;

const CLASSIFIER_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/u;
const OUTCOME_LABEL_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u;
const AUTHOR_LOGIN_RE = /^[A-Za-z0-9](?:[A-Za-z0-9_-]{0,112}[A-Za-z0-9])?(?:\[bot\])?$/u;

const RESERVED_IDENTIFIER_NAMES: ReadonlySet<string> = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);

const FORBIDDEN_CST_TOKEN_TYPES: ReadonlySet<string> = new Set([
  "tag",
  "anchor",
  "alias",
  "error",
  "flow-error-end",
  "directive",
  "directive-line",
]);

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

function isValidGitOid(value: unknown): value is string {
  return typeof value === "string" && gitOidSchema.safeParse(value).success;
}

function isSafeIdentifier(value: string, re: RegExp): boolean {
  return re.test(value) && !RESERVED_IDENTIFIER_NAMES.has(value);
}

function isValidGlobPattern(value: string): boolean {
  if (value.length < 1 || value.length > 300) return false;
  if (hasLoneSurrogate(value)) return false;
  if (value !== value.trim()) return false;
  if (SINGLE_LINE_CONTROL_RE.test(value) || INVISIBLE_RE.test(value)) return false;
  if (value.includes("\\")) return false;
  if (value.startsWith("/") || value.endsWith("/") || value.includes("//")) return false;
  if (/(?:^|\/)\.\.?(?:\/|$)/u.test(value)) return false;
  return true;
}

function isValidBranchName(value: string): boolean {
  if (value.length < 1 || value.length > 200) return false;
  if (hasLoneSurrogate(value)) return false;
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
  if (hasLoneSurrogate(value)) return false;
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
    .refine((v) => !hasLoneSurrogate(v), `${label} contains malformed Unicode (lone surrogate)`)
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
    .refine((v) => !hasLoneSurrogate(v), `${label} contains malformed Unicode (lone surrogate)`)
    .refine((v) => v.trim().length > 0, `${label} must not be whitespace-only`)
    .refine((v) => !MULTILINE_CONTROL_RE.test(v), `${label} contains disallowed control characters`)
    .refine(
      (v) => !INVISIBLE_RE.test(v),
      `${label} contains disallowed invisible or bidirectional characters`,
    );
}

function offsetToLineCol(source: string, offset: number): { line: number; col: number } {
  const clamped = Math.max(0, Math.min(offset, source.length));
  let line = 1;
  let lineStart = 0;
  for (let i = 0; i < clamped; i++) {
    const ch = source.charCodeAt(i);
    if (ch === 0x0a) {
      line += 1;
      lineStart = i + 1;
    } else if (ch === 0x0d) {
      line += 1;
      if (i + 1 < clamped && source.charCodeAt(i + 1) === 0x0a) {
        i += 1;
      }
      lineStart = i + 1;
    }
  }
  return { line, col: clamped - lineStart + 1 };
}

function formatYamlError(
  label: string,
  prefix: string,
  source: string,
  message: string,
  offset?: number,
): string {
  if (offset !== undefined && Number.isFinite(offset)) {
    const { line, col } = offsetToLineCol(source, offset);
    return `${label} ${prefix} at line ${line}, column ${col}: ${message}`;
  }
  return `${label} ${prefix}: ${message}`;
}

function assertCleanSourceTokens(
  tokens: readonly CST.Token[] | undefined,
  label: string,
  raw: string,
): void {
  if (!tokens) return;
  for (const tok of tokens) {
    if (FORBIDDEN_CST_TOKEN_TYPES.has(tok.type)) {
      if (tok.type === "error") {
        throw new Error(formatYamlError(label, "has invalid YAML", raw, tok.message, tok.offset));
      }
      if (tok.type === "flow-error-end") {
        throw new Error(
          formatYamlError(label, "has invalid YAML", raw, "Unexpected end of flow collection.", tok.offset),
        );
      }
      throw new Error(`${label} contains disallowed YAML token (${tok.type}).`);
    }
  }
}

function parseStrictYamlMapping(raw: string, label: string, maxBytes: number): unknown {
  // Stage A: Check cheap string bounds and UTF-8 byte length BEFORE scanning code units or control chars.
  if (typeof raw !== "string") {
    throw new Error(`${label} must be a string.`);
  }
  if (raw.length > maxBytes || Buffer.byteLength(raw, "utf8") > maxBytes) {
    throw new Error(`${label} exceeds maximum size of ${maxBytes} bytes.`);
  }
  if (hasLoneSurrogate(raw)) {
    throw new Error(`${label} contains malformed Unicode (lone surrogate).`);
  }
  if (MULTILINE_CONTROL_RE.test(raw)) {
    throw new Error(`${label} contains disallowed control characters.`);
  }
  if (INVISIBLE_RE.test(raw)) {
    throw new Error(`${label} contains disallowed invisible or bidirectional Unicode characters.`);
  }

  // Stage B: Pre-composition streaming Lexer + Parser with live depth, structural token, directive, and tag guards.
  const lexer = new Lexer();
  const parser = new Parser();
  const tokens: CST.Token[] = [];
  let atScalar = false;
  let structuralCount = 0;
  let docCount = 0;
  let yamlDirectiveCount = 0;

  const consumeToken = (tok: CST.Token): void => {
    if (tok.type === "error") {
      throw new Error(formatYamlError(label, "has invalid YAML", raw, tok.message, tok.offset));
    }
    if (tok.type === "directive") {
      if (docCount > 0) {
        throw new Error(`${label} must not contain YAML directives after the document.`);
      }
      if (/^%YAML[ \t]+1\.2$/u.test(tok.source)) {
        yamlDirectiveCount += 1;
        if (yamlDirectiveCount > 1) {
          throw new Error(`${label} must not contain duplicate %YAML directives.`);
        }
      } else {
        throw new Error(`${label} contains disallowed YAML directive "${tok.source}".`);
      }
    }
    if (tok.type === "document") {
      docCount += 1;
      if (docCount > 1) {
        throw new Error(`${label} must contain only a single YAML document.`);
      }
    }
    tokens.push(tok);
  };

  for (const lexeme of lexer.lex(raw)) {
    if (atScalar) {
      atScalar = false;
    } else if (lexeme === CST.SCALAR) {
      atScalar = true;
      structuralCount += 1;
    } else {
      const tt = CST.tokenType(lexeme);
      if (tt === "tag") {
        throw new Error(`${label} must not contain explicit YAML tags.`);
      }
      if (tt === "anchor") {
        throw new Error(`${label} must not contain YAML anchors.`);
      }
      if (tt === "alias") {
        throw new Error(`${label} must not contain YAML aliases.`);
      }
      if (tt === "flow-error-end") {
        throw new Error(
          formatYamlError(
            label,
            "has invalid YAML",
            raw,
            "Unexpected end of flow collection.",
            parser.offset,
          ),
        );
      }
      if (
        tt === "flow-map-start" ||
        tt === "flow-seq-start" ||
        tt === "seq-item-ind" ||
        tt === "map-value-ind" ||
        tt === "explicit-key-ind" ||
        tt === "comma"
      ) {
        structuralCount += 1;
      }
    }

    if (structuralCount > MAX_YAML_STRUCTURAL_TOKENS) {
      throw new Error(`${label} exceeds maximum YAML AST node count (${MAX_YAML_AST_NODES}).`);
    }

    for (const tok of parser.next(lexeme)) {
      consumeToken(tok);
    }

    if (parser.stack.length > MAX_YAML_AST_DEPTH + 4) {
      throw new Error(`${label} exceeds maximum YAML nesting depth (${MAX_YAML_AST_DEPTH}).`);
    }
  }
  for (const tok of parser.end()) {
    consumeToken(tok);
  }

  if (docCount === 0) {
    throw new Error(`${label} is empty; expected a single YAML mapping.`);
  }

  // Stage C: Pre-composition iterative CST walk enforcing depth, separate CST work budget, and token hygiene.
  const docTokens = tokens.filter((t): t is CST.Document => t.type === "document");
  if (docTokens.length !== 1) {
    throw new Error(`${label} must contain only a single YAML document.`);
  }
  const docToken = docTokens[0]!;
  assertCleanSourceTokens(docToken.start, label, raw);
  assertCleanSourceTokens(docToken.end, label, raw);

  for (const tok of tokens) {
    if (tok.type === "doc-end") {
      assertCleanSourceTokens(tok.end, label, raw);
    }
  }

  if (
    !docToken.value ||
    (docToken.value.type !== "block-map" &&
      !(docToken.value.type === "flow-collection" && docToken.value.start.type === "flow-map-start"))
  ) {
    throw new Error(`${label} root must be a YAML mapping.`);
  }

  let cstWorkItems = 0;
  const cstStack: Array<{ token: CST.Token; depth: number }> = [{ token: docToken.value, depth: 0 }];
  while (cstStack.length > 0) {
    const { token, depth } = cstStack.pop()!;
    cstWorkItems += 1;
    if (cstWorkItems > MAX_YAML_CST_WORK_ITEMS) {
      throw new Error(`${label} exceeds maximum YAML AST node count (${MAX_YAML_AST_NODES}).`);
    }
    if (depth > MAX_YAML_AST_DEPTH) {
      throw new Error(`${label} exceeds maximum YAML nesting depth (${MAX_YAML_AST_DEPTH}).`);
    }
    if (FORBIDDEN_CST_TOKEN_TYPES.has(token.type)) {
      throw new Error(`${label} contains disallowed YAML construct (${token.type}).`);
    }

    if (token.type === "block-scalar") {
      assertCleanSourceTokens(token.props, label, raw);
    } else if (
      token.type === "scalar" ||
      token.type === "single-quoted-scalar" ||
      token.type === "double-quoted-scalar"
    ) {
      assertCleanSourceTokens(token.end, label, raw);
    } else if (
      token.type === "block-map" ||
      token.type === "block-seq" ||
      token.type === "flow-collection"
    ) {
      if (token.type === "flow-collection") {
        assertCleanSourceTokens([token.start], label, raw);
        assertCleanSourceTokens(token.end, label, raw);
      }
      for (const item of token.items) {
        cstWorkItems += 1;
        if (cstWorkItems > MAX_YAML_CST_WORK_ITEMS) {
          throw new Error(`${label} exceeds maximum YAML AST node count (${MAX_YAML_AST_NODES}).`);
        }
        assertCleanSourceTokens(item.start, label, raw);
        assertCleanSourceTokens(item.sep, label, raw);
        if (item.key) {
          cstStack.push({ token: item.key, depth: depth + 1 });
        }
        if (item.value) {
          cstStack.push({ token: item.value, depth: depth + 1 });
        }
      }
    }
  }

  // Stage D: Compose with uniqueKeys: false so Composer does not spend O(N^2) checking keys,
  // then count actual AST nodes (including mapping keys) and run O(N) duplicate-key + scalar checks iteratively.
  const composer = new Composer({
    uniqueKeys: false,
    merge: false,
    strict: true,
    schema: "core",
    version: "1.2",
  });
  const docs = Array.from(composer.compose(tokens));
  const streamInfo = composer.streamInfo();
  if (streamInfo.errors.length > 0) {
    const err = streamInfo.errors[0]!;
    throw new Error(formatYamlError(label, "has invalid YAML", raw, err.message, err.pos?.[0]));
  }
  if (streamInfo.warnings.length > 0) {
    const warn = streamInfo.warnings[0]!;
    throw new Error(
      formatYamlError(label, "has disallowed YAML construct", raw, warn.message, warn.pos?.[0]),
    );
  }
  if (docs.length === 0) {
    throw new Error(`${label} is empty; expected a single YAML mapping.`);
  }
  if (docs.length > 1) {
    throw new Error(`${label} must contain only a single YAML document.`);
  }

  const doc = docs[0]!;
  if (doc.errors.length > 0) {
    const err = doc.errors[0]!;
    throw new Error(formatYamlError(label, "has invalid YAML", raw, err.message, err.pos?.[0]));
  }
  if (doc.warnings.length > 0) {
    const warn = doc.warnings[0]!;
    throw new Error(
      formatYamlError(label, "has disallowed YAML construct", raw, warn.message, warn.pos?.[0]),
    );
  }
  if (!isMap(doc.contents)) {
    throw new Error(`${label} root must be a YAML mapping.`);
  }

  let astNodes = 0;
  const astStack: Array<{ node: unknown; depth: number }> = [{ node: doc.contents, depth: 0 }];
  while (astStack.length > 0) {
    const { node, depth } = astStack.pop()!;
    astNodes += 1;
    if (astNodes > MAX_YAML_AST_NODES) {
      throw new Error(`${label} exceeds maximum YAML AST node count (${MAX_YAML_AST_NODES}).`);
    }
    if (depth > MAX_YAML_AST_DEPTH) {
      throw new Error(`${label} exceeds maximum YAML nesting depth (${MAX_YAML_AST_DEPTH}).`);
    }
    if (isAlias(node)) {
      throw new Error(`${label} must not contain YAML aliases.`);
    }
    if (node !== null && typeof node === "object") {
      if ("anchor" in node && node.anchor) {
        throw new Error(`${label} must not contain YAML anchors.`);
      }
      if ("tag" in node && node.tag) {
        throw new Error(`${label} must not contain explicit YAML tags.`);
      }
    }

    if (isMap(node)) {
      const seenKeys = new Set<string>();
      for (const pair of node.items) {
        // Count the mapping key node once here; pair.value is counted once when popped from astStack.
        astNodes += 1;
        if (astNodes > MAX_YAML_AST_NODES) {
          throw new Error(`${label} exceeds maximum YAML AST node count (${MAX_YAML_AST_NODES}).`);
        }
        if (!isPair(pair) || !isScalar(pair.key) || typeof pair.key.value !== "string") {
          throw new Error(`${label} mapping keys must be plain strings.`);
        }
        if (("anchor" in pair.key && pair.key.anchor) || ("tag" in pair.key && pair.key.tag)) {
          throw new Error(`${label} mapping keys must not have YAML anchors or tags.`);
        }
        const key = pair.key.value;
        if (hasLoneSurrogate(key)) {
          throw new Error(`${label} contains malformed Unicode (lone surrogate).`);
        }
        if (SINGLE_LINE_CONTROL_RE.test(key)) {
          throw new Error(`${label} mapping key contains disallowed control characters.`);
        }
        if (INVISIBLE_RE.test(key)) {
          throw new Error(`${label} contains disallowed invisible or bidirectional Unicode characters.`);
        }
        if (RESERVED_IDENTIFIER_NAMES.has(key)) {
          throw new Error(`${label} contains forbidden mapping key "${key}".`);
        }
        if (seenKeys.has(key)) {
          throw new Error(`${label} contains duplicate mapping key "${key}".`);
        }
        seenKeys.add(key);
        if (pair.value !== null && pair.value !== undefined) {
          astStack.push({ node: pair.value, depth: depth + 1 });
        }
      }
    } else if (isSeq(node)) {
      for (const item of node.items) {
        if (item !== null && item !== undefined) {
          astStack.push({ node: item, depth: depth + 1 });
        } else {
          astNodes += 1;
          if (astNodes > MAX_YAML_AST_NODES) {
            throw new Error(`${label} exceeds maximum YAML AST node count (${MAX_YAML_AST_NODES}).`);
          }
        }
      }
    } else if (isScalar(node) && typeof node.value === "string") {
      if (hasLoneSurrogate(node.value)) {
        throw new Error(`${label} contains malformed Unicode (lone surrogate).`);
      }
      if (MULTILINE_CONTROL_RE.test(node.value)) {
        throw new Error(`${label} contains disallowed control characters.`);
      }
      if (INVISIBLE_RE.test(node.value)) {
        throw new Error(`${label} contains disallowed invisible or bidirectional Unicode characters.`);
      }
    }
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
    (v) =>
      isSafeIdentifier(v, OUTCOME_LABEL_RE) &&
      !RESERVED_IDENTIFIER_NAMES.has(v.toLowerCase()),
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
    id: z.string().refine(isValidApprovalRuleId, "Invalid rule id"),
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
          message: isValidApprovalRuleId(rule.id)
            ? `Duplicate approval rule id "${rule.id}" in .claude/approvals.yml.`
            : "Duplicate approval rule id in .claude/approvals.yml.",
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
 * Load all default-branch classifier definitions and validate canonical paths, full Git OIDs, and rule references.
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
    if (!isValidGitOid(src.sha)) {
      throw new Error(
        `Invalid classifier blob sha "${String(src.sha)}" for "${src.name}" (expected 40- or 64-char hex Git OID).`,
      );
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

function updateLengthPrefixedBytes(hash: Hash, bytes: Buffer): void {
  hash.update(`${bytes.length}:`, "utf8");
  hash.update(bytes);
  hash.update("\0", "utf8");
}

function updateLengthPrefixed(hash: Hash, value: string): void {
  updateLengthPrefixedBytes(hash, Buffer.from(value, "utf8"));
}

/**
 * Compute a deterministic, domain-separated, length-prefixed SHA-256 over default-branch policy and classifier sources.
 * Classifiers are sorted in Unicode code-point (equivalently UTF-8 byte) lexicographic order over `path`.
 */
export function computePolicyBundleSha(
  policyRaw: string,
  classifiers: readonly { path: string; sha: string }[],
): string {
  if (typeof policyRaw !== "string") {
    throw new Error("Policy raw content must be a string.");
  }
  if (
    policyRaw.length > MAX_APPROVALS_POLICY_BYTES ||
    Buffer.byteLength(policyRaw, "utf8") > MAX_APPROVALS_POLICY_BYTES
  ) {
    throw new Error(
      `Policy raw content exceeds maximum size of ${MAX_APPROVALS_POLICY_BYTES} bytes.`,
    );
  }
  if (hasLoneSurrogate(policyRaw)) {
    throw new Error("Policy raw content contains malformed Unicode (lone surrogate).");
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
    if (!isValidGitOid(c.sha)) {
      throw new Error(
        `Invalid classifier sha "${String(c.sha)}" for "${c.path}" (expected 40- or 64-char hex Git OID).`,
      );
    }
    if (seenPaths.has(c.path)) {
      throw new Error(`Duplicate classifier path "${c.path}" in policy bundle hash.`);
    }
    seenPaths.add(c.path);
    return {
      pathUtf8: Buffer.from(c.path, "utf8"),
      sha: c.sha,
    };
  });

  const sorted = [...validated].sort((a, b) => Buffer.compare(a.pathUtf8, b.pathUtf8));

  const hash = createHash("sha256");
  updateLengthPrefixed(hash, POLICY_BUNDLE_HASH_DOMAIN);
  updateLengthPrefixed(hash, policyRaw);
  updateLengthPrefixed(hash, String(sorted.length));
  for (const c of sorted) {
    updateLengthPrefixedBytes(hash, c.pathUtf8);
    updateLengthPrefixed(hash, c.sha);
  }
  return hash.digest("hex");
}
