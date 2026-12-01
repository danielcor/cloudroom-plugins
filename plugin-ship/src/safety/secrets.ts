import { stripInvisible } from "./never-edit.js";

/**
 * PR 1A-2a: high-signal, strictly linear-time O(n) fail-closed secret scanner.
 * Scope: secret key-name classification (`isSecretName`), pure reference
 * validation (`referenceLiteral`), 7 independent literal token patterns,
 * standalone base64url-delimited JWTs, and RFC-3986 token-delimited URL
 * credentials (`scheme://user:pass@host`).
 * Excluded or deferred: key/value assignment scanning (`KEY=val`, `key: val`),
 * `Authorization` header key/value scanning, CLI flags, mid-token hyphen-glued
 * JWT prefixes (`prefix-eyJ...`), cross-detector Bearer masking, quotes/spaces
 * inside URL userinfo, nested template/shell quoting in URLs, and tab-split URLs.
 */
export interface SecretFinding { kind: string; line: number; }
export const LITERAL_KIND = "literal value for a secret-named key";

const PATTERNS: readonly { kind: string; re: RegExp }[] = [
  { kind: "private key block", re: /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----/u },
  { kind: "AWS access key id", re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/u },
  { kind: "GitHub token", re: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{22,})/u },
  { kind: "API key (sk-…)", re: /\bsk-(?:ant-|proj-|live-|test-)?[A-Za-z0-9_-]{20,}/u },
  { kind: "Slack token", re: /\bxox[abposr]-[A-Za-z0-9-]{10,}/u },
  { kind: "Google API key", re: /\bAIza[0-9A-Za-z_-]{35}(?![0-9A-Za-z_-])/u },
  { kind: "bearer token", re: /\b[Bb][Ee][Aa][Rr][Ee][Rr][ \t]+[A-Za-z0-9._~+/-]{24,}=*/u },
];

const SECRET_ENDINGS = ["token", "secret", "password", "passwd", "passphrase", "credential", "credentials"];
const COMPOUND_KEY_SUFFIXES = ["apikey", "accesskey", "secretkey", "privatekey", "clientkey", "signingkey", "passkey"];
const SECRET_WORDS = new Set(["pwd", "auth", "pat", "bearer", ...COMPOUND_KEY_SUFFIXES]);
const KEY_QUALIFIERS = new Set(["api", "access", "secret", "private", "client", "signing", "auth", "master", "encryption", "decrypt", "hmac", "jwt", "session", "oauth", "webhook", "ssh", "gpg", "pgp", "tls", "ssl", "aws", "gcp", "azure", "stripe", "github", "openai", "anthropic", "bearer", "license", "service", "app", "application", "consumer", "bot", "admin", "root", "user", "account", "db", "database", "redis", "smtp", "mail", "sendgrid", "twilio", "slack", "npm", "pypi", "docker", "vault", "kms", "x"]);
const NON_SECRET_KEY_MODS = new Set(["public", "pub", "primary", "foreign", "sort", "partition", "shard", "cache", "lookup", "index", "hot", "shortcut", "display", "label", "name", "id", "field", "column", "map", "object", "react", "translation", "i18n", "locale", "route", "path", "meta"]);

const SIMPLE_VAR_RE = /^\$[A-Za-z_][A-Za-z0-9_]*$/u;
const BRACE_VAR_RE = /^\$\{[A-Za-z_][A-Za-z0-9_]*\}$/u;
const PCT_VAR_RE = /^%[A-Za-z_][A-Za-z0-9_]*%$/u;
const TEMPLATE_INNER_RE = /^\.?[A-Za-z_][A-Za-z0-9_-]*(?:\.[A-Za-z0-9_][A-Za-z0-9_-]*|\[(?:"[A-Za-z0-9_.-]+"|'[A-Za-z0-9_.-]+')\])*$/u;
const JWT_RUN_RE = /[A-Za-z0-9_.-]{18,}/gu;

const isAlnumCode = (c: number): boolean => (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57);
const skipHws = (s: string, i: number): number => { while (i < s.length && (s[i] === " " || s[i] === "\t")) i += 1; return i; };
const rskipHws = (s: string, i: number, min: number): number => { while (i >= min && (s[i] === " " || s[i] === "\t")) i -= 1; return i; };
const isJsonWsByte = (b: number): boolean => b === 0x20 || b === 0x09 || b === 0x0a || b === 0x0d;

export function isSecretName(name: string): boolean {
  const s = stripInvisible(name), words: string[] = [];
  for (let i = 0, start = -1; i <= s.length; i++) {
    const c = i < s.length ? s.charCodeAt(i) : 0, up = c >= 65 && c <= 90;
    if (!isAlnumCode(c)) { if (start >= 0) { words.push(s.slice(start, i)); start = -1; } continue; }
    if (start < 0) { start = i; continue; }
    const p = s.charCodeAt(i - 1), nx = i + 1 < s.length ? s.charCodeAt(i + 1) : 0;
    if (up && ((p >= 97 && p <= 122) || (p >= 48 && p <= 57) || (p >= 65 && p <= 90 && nx >= 97 && nx <= 122))) { words.push(s.slice(start, i)); start = i; }
  }
  let segEnd = s.length; while (segEnd > 0 && !isAlnumCode(s.charCodeAt(segEnd - 1))) segEnd -= 1;
  let segStart = segEnd; while (segStart > 0 && isAlnumCode(s.charCodeAt(segStart - 1))) segStart -= 1;
  const lastSeg = segStart < segEnd ? s.slice(segStart, segEnd).toLowerCase() : undefined;
  const hasPublic = words.some((w) => { const lw = w.toLowerCase(); return lw === "public" || lw === "pub"; });
  const last = words.at(-1)?.toLowerCase();
  if (last && ((SECRET_WORDS.has(last) && !(hasPublic && last.endsWith("key"))) || SECRET_ENDINGS.some((e) => last.endsWith(e)))) return true;
  if (lastSeg) {
    if (SECRET_ENDINGS.some((e) => lastSeg.endsWith(e))) return true;
    const cmpKey = COMPOUND_KEY_SUFFIXES.find((e) => lastSeg.endsWith(e));
    if (cmpKey) { const p = lastSeg.slice(0, -cmpKey.length); return !hasPublic && p !== "public" && p !== "pub"; }
  }
  if (last !== "key") return false;
  const quals = words.slice(0, -1).map((w) => w.toLowerCase()), prev = quals.at(-1);
  return !hasPublic && (prev === undefined || !NON_SECRET_KEY_MODS.has(prev)) && quals.some((w) => KEY_QUALIFIERS.has(w));
}

function isTemplateRef(t: string): boolean {
  const open = t.startsWith("${{") ? 3 : t.startsWith("{{") ? 2 : 0;
  if (open === 0 || !t.endsWith("}}") || t.length <= open + 2 || t.indexOf("}}", open) !== t.length - 2) return false;
  const s = skipHws(t, open), e = rskipHws(t, t.length - 3, s) + 1;
  return TEMPLATE_INNER_RE.test(t.slice(s, e));
}

function isPureRef(raw: string): boolean {
  if (stripInvisible(raw) !== raw) return false;
  const s = skipHws(raw, 0), e = rskipHws(raw, raw.length - 1, s) + 1, t = raw.slice(s, e);
  return t !== "" && (SIMPLE_VAR_RE.test(t) || BRACE_VAR_RE.test(t) || PCT_VAR_RE.test(t) || isTemplateRef(t));
}

const isStrictRef = (s: string): boolean => s.length > 0 && s[0] !== " " && s[0] !== "\t" && s[s.length - 1] !== " " && s[s.length - 1] !== "\t" && isPureRef(s);

export function referenceLiteral(text: string): string | null {
  const s = skipHws(text, 0), e = rskipHws(text, text.length - 1, s) + 1, t = text.slice(s, e);
  if (stripInvisible(text) !== text) return t || text;
  if (t === "") return null;
  return isPureRef(text) ? null : t;
}

function decodeB64Url(seg: string): Buffer | null {
  if (seg.length < 3 || seg.length % 4 === 1) return null;
  const b64 = seg.replace(/-/gu, "+").replace(/_/gu, "/"), buf = Buffer.from(b64, "base64");
  return b64 === buf.toString("base64").replace(/=+$/u, "") ? buf : null;
}

function parseBase64UrlJsonObj(seg: string): Record<string, unknown> | null {
  const buf = /^[A-Za-z0-9_-]+$/u.test(seg) ? decodeB64Url(seg) : null;
  if (!buf) return null;
  const s = buf.toString("utf8");
  if (!Buffer.from(s, "utf8").equals(buf)) return null;
  let i = 0; while (i < s.length && isJsonWsByte(s.charCodeAt(i))) i += 1;
  if (i >= s.length || s[i] !== "{") return null;
  try { const v: unknown = JSON.parse(s); return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null; }
  catch { return null; }
}

function scanPatternsAndJwts(lines: readonly string[], add: (kind: string, line: number) => void): void {
  for (let k = 0; k < lines.length; k++) {
    const line = lines[k]!, lineNo = k + 1;
    for (const { kind, re } of PATTERNS) if (re.test(line)) add(kind, lineNo);
    JWT_RUN_RE.lastIndex = 0;
    for (let m: RegExpExecArray | null, found = false; !found && (m = JWT_RUN_RE.exec(line)) !== null; ) {
      if (!m[0].includes(".")) continue;
      const parts = m[0].split(".");
      for (let p = 0; p + 2 < parts.length; p++) {
        const hdr = parseBase64UrlJsonObj(parts[p]!);
        if (!hdr) continue;
        const sig = parts[p + 2]!;
        if (p + 2 === parts.length - 1 && line[m.index + m[0].length] === "=") continue;
        const okSig = (sig.length >= 10 && decodeB64Url(sig) !== null) || (hdr.alg === "none" && sig === "");
        if (okSig && parseBase64UrlJsonObj(parts[p + 1]!)) { add("JSON Web Token", lineNo); found = true; break; }
      }
    }
  }
}

function schemeStart(line: string, sep: number, min: number): number {
  if (sep <= min) return -1;
  const last = line[sep - 1]!;
  if (last === "%") {
    let p = sep - 2; while (p >= min && /[A-Za-z0-9_]/u.test(line[p]!)) p -= 1;
    return p >= min && line[p] === "%" && p + 1 < sep - 1 && /[A-Za-z_]/u.test(line[p + 1]!) ? p : -1;
  }
  if (last === "}") {
    const dbl = sep - 2 >= min && line[sep - 2] === "}";
    let p = sep - (dbl ? 2 : 1); while (p > min && /[A-Za-z0-9_. \t-]/u.test(line[p - 1]!)) p -= 1;
    const open = p >= min + 2 && line[p - 1] === "{" ? (dbl ? (line[p - 2] === "{" ? (p - 3 >= min && line[p - 3] === "$" ? p - 3 : p - 2) : -1) : (line[p - 2] === "$" ? p - 2 : -1)) : -1;
    return open >= 0 && isStrictRef(line.slice(open, sep)) ? open : -1;
  }
  let st = sep;
  while (st > min && /[A-Za-z0-9+.-]/u.test(line[st - 1]!)) st -= 1;
  return st < sep && /^(?:[-+]*[A-Za-z]|\d+[-+]+[A-Za-z])[A-Za-z0-9+.-]*$/u.test(line.slice(st, sep)) ? st : -1;
}

function scanUrls(lines: readonly string[], rawLines: readonly string[], add: (kind: string, line: number) => void): void {
  for (let k = 0; k < lines.length; k++) {
    const line = lines[k]!, clean = rawLines[k] === line;
    if (!line.includes("://") || !line.includes("@")) continue;
    const firstQuote = line.search(/['"`]/u);
    for (let sep = line.indexOf("://"), prevAfter = 0; sep >= 0; prevAfter = sep + 3, sep = line.indexOf("://", sep + 3)) {
      if (schemeStart(line, sep, prevAfter) < 0) continue;
      let authEnd = sep + 3;
      while (authEnd < line.length && !/[\p{White_Space}\p{Cc}"'`<>/?#]/u.test(line[authEnd]!)) authEnd += 1;
      let lastAt = -1;
      for (let j = authEnd - 1, hasHost = false; j >= sep + 3; j -= 1) {
        const ch = line[j]!;
        if (ch === "@") { if (hasHost) { lastAt = j; break; } continue; }
        let sym = ch;
        const code = line.charCodeAt(j);
        if (code >= 0xdc00 && code <= 0xdfff && j > sep + 3) {
          const hi = line.charCodeAt(j - 1);
          if (hi >= 0xd800 && hi <= 0xdbff) { sym = line.slice(j - 1, j + 1); j -= 1; }
        }
        hasHost = (sym.codePointAt(0)! > 0xa0 && !/\p{White_Space}/u.test(sym)) || /[A-Za-z0-9._~%[\]${-]/u.test(sym);
      }
      if (lastAt < 0) continue;
      const ui = line.slice(sep + 3, lastAt), col = ui.indexOf(":");
      if (col < 0) continue;
      const user = ui.slice(0, col), pass = ui.slice(col + 1);
      const okRef = clean && (firstQuote < 0 || firstQuote >= lastAt) && isStrictRef(pass !== "" ? pass : user);
      if ((user !== "" || pass !== "") && !okRef) { add("password in a URL", k + 1); break; }
    }
  }
}

export function findSecrets(text: string): SecretFinding[] {
  const rawLines = text.split(/\r\n?|\n|\u2028|\u2029/gu), lines = rawLines.map(stripInvisible);
  const findings: SecretFinding[] = [], seen = new Set<string>();
  const add = (kind: string, line: number) => { const key = `${line}\0${kind}`; if (!seen.has(key)) { seen.add(key); findings.push({ kind, line }); } };
  scanPatternsAndJwts(lines, add); scanUrls(lines, rawLines, add);
  return findings.sort((a, b) => a.line - b.line);
}
