import { stripInvisible } from "./never-edit.js";

/**
 * PR 1A-2b (config + HTTP): high-signal, strictly linear-time O(n) fail-closed
 * secret scanner. Includes PR 1A-2a (`isSecretName`, `referenceLiteral`, 7
 * literal patterns, standalone base64url JWTs, RFC-3986 token-delimited URL
 * credentials `scheme://user:pass@host`) plus single-line declaration-anchored
 * config & HTTP key/value scanning (`scanKeyValues`) for `.env`, YAML, JSON,
 * TOML, INI (`=`), and HTTP `Authorization` / `Proxy-Authorization` headers:
 * optional YAML `- ` bullets, optional leading JSON `{`, or optional `.env`
 * `export`, followed by a double-quoted (`"` with `\` escapes; U+2028/U+2029
 * preserved inside line-anchored quoted strings), YAML/TOML single-quoted
 * (`'` literal, doubled `''` only, no `\` escapes), or unquoted
 * whitespace-free key (YAML `!`/`~`/`#`/`'` plain keys and TOML dotted/
 * numeric keys such as `1.Authorization`) and `:` or `=`. Safe whole-line
 * exemptions require ASCII-only framing whitespace and cover pure refs
 * (including YAML/TOML raw tabs in quotes), HTTP `Authorization` /
 * `Proxy-Authorization` pure refs (letter-started RFC 9110 scheme tokens, with
 * or without space after `:`; scheme-only labels on unquoted headers only),
 * ASCII scalar keywords, empty `""`/`''`/`{ }`/`[ ]`, RFC-8259 JSON
 * double-quoted members (strict escape and U+0000..U+001F checks on
 * keys/values; single-pair YAML `- {...}`, optional `,` or `{...}`), and bare
 * `KEY=` at EOF; clean ASCII-indented `#` comments, clean comparison/arrow
 * skips (` == ` / ` === ` / ` =~ ` / ` => `, `!=`/`!==`/`<=`/`>=`/`~=`,
 * unless preceded by `.env` `export`), and clean non-header `::` namespaces
 * (including spaces or Unicode identifiers) are skipped. Any stripped invisible
 * char or non-ASCII framing whitespace disables skips and exemptions on that
 * line.
 * Out of scope / deferred (PR 1A-2c or ignored outside line anchor): language
 * code declarations (`const`/`let`/`var`/`readonly`/`local`), bracket indexing
 * (`obj["k"]`), JS/Python `\'` single-quote escapes, backtick quotes, unquoted
 * multi-word keys / statement headers (`return token = ...`, `if token:`),
 * Java `.properties` compact `:` or space-delimited syntax (`token:$TOKEN`,
 * `token $TOKEN`), compound/Make operators (`:=`/`::=`/`+=`/`||=`/`&&=`/`??=`/
 * `?=`/`.=`), TS `?`/`!` suffixes, chained/mid-line assignments (`FOO=1 TOKEN=x`),
 * multi-pair objects on one line, short generic URL query params, inline `#`
 * or `//` / block comments, cross-line indentation lookahead, CLI flags
 * (`--token sample`), escape decoding, hyphen-glued JWTs, cross-detector
 * Bearer masking, quoted/spaced URL userinfo, and tab-split URLs.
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
const SCALAR_KEYWORDS = new Set(["null", "nil", "none", "true", "false", "undefined", "on", "off", "yes", "no", "~"]);
const SHELL_VAR_RE = /^[A-Za-z_][A-Za-z0-9_]*$/u;
const AUTH_NAME_RE = /^(?:[Pp][Rr][Oo][Xx][Yy][_-])?[Aa][Uu][Tt][Hh][Oo][Rr][Ii][Zz][Aa][Tt][Ii][Oo][Nn]$/u;
const AUTH_HEADER_RE = /^(?:[Pp][Rr][Oo][Xx][Yy]-)?[Aa][Uu][Tt][Hh][Oo][Rr][Ii][Zz][Aa][Tt][Ii][Oo][Nn]$/u;
const AUTH_SCHEME_RE = /^([A-Za-z][!#$%&'*+\-.^_`|~0-9A-Za-z]*)[ \t]+([\s\S]+)$/u;
const AUTH_LABEL_RE = /^(?:[Bb][Ee][Aa][Rr][Ee][Rr]|[Bb][Aa][Ss][Ii][Cc]|[Dd][Pp][Oo][Pp]|[Dd][Ii][Gg][Ee][Ss][Tt]|[Oo][Aa][Uu][Tt][Hh]2?|[Nn][Tt][Ll][Mm]|[Nn][Ee][Gg][Oo][Tt][Ii][Aa][Tt][Ee]|[Hh][Oo][Bb][Aa]|[Mm][Uu][Tt][Uu][Aa][Ll])$/u;
const MEMBER_CHAIN_RE = /^[\p{ID_Start}0-9_$-][\p{ID_Continue}$-]*(?:\.[\p{ID_Start}0-9_$-][\p{ID_Continue}$-]*)*$/u;
const NS_IDENT_RE = /^[\p{ID_Start}_][\p{ID_Continue}]*$/u;
const EMPTY_CONTAINER_RE = /^(?:\{[ \t]*\}|\[[ \t]*\])$/u;
const UNQUOTED_KEY_STOP_RE = /[\p{White_Space}\p{Cc}:[\]{}=,;"`()<>]/u;

const isAlnumCode = (c: number): boolean => (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57);
const skipHws = (s: string, i: number): number => { while (i < s.length && (s[i] === " " || s[i] === "\t")) i += 1; return i; };
const rskipHws = (s: string, i: number, min: number): number => { while (i >= min && (s[i] === " " || s[i] === "\t")) i -= 1; return i; };
const trimHws = (s: string): string => { const a = skipHws(s, 0); return s.slice(a, rskipHws(s, s.length - 1, a) + 1); };
const skipWs = (s: string, i: number, end = s.length): number => { while (i < end && /\p{White_Space}/u.test(s[i]!)) i += 1; return i; };
const skipHwsTo = (s: string, i: number, end: number): number => { while (i < end && (s[i] === " " || s[i] === "\t")) i += 1; return i; };
const hasAsciiAfter = (s: string, i: number, requireOne: boolean): boolean => { const h = skipHws(s, i); return h === skipWs(s, i) && (!requireOne || h > i); };
const isJsonWsByte = (b: number): boolean => b === 0x20 || b === 0x09 || b === 0x0a || b === 0x0d;
interface AnchoredKV { name: string; keyStart: number; kEnd: number; sepPos: number; isColon: boolean; quoted: boolean; isDbl: boolean; jsonKey: boolean; asciiLead: boolean; asciiWs: boolean; hasOpenBrace: boolean; hadBullet: boolean; failClosed: boolean; }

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

function advanceQuotedEnd(s: string, start: number, end = s.length): number {
  const q = s[start]!;
  for (let i = start + 1; i < end; ) {
    if (q === "'") {
      if (s[i] === "'") { if (i + 1 < end && s[i + 1] === "'") { i += 2; continue; } return i + 1; }
      i += 1;
    } else {
      if (s[i] === "\\") { i += 2; continue; }
      if (s[i] === q) return i + 1;
      i += 1;
    }
  }
  return -1;
}

function isValidJsonStringContent(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c <= 0x1f) return false;
    if (c === 0x5c) {
      if (i + 1 >= s.length) return false;
      const n = s[i + 1]!;
      if (n === "u") {
        if (i + 5 >= s.length || !/^[0-9A-Fa-f]{4}$/u.test(s.slice(i + 2, i + 6))) return false;
        i += 5;
      } else if (n === '"' || n === "\\" || n === "/" || n === "b" || n === "f" || n === "n" || n === "r" || n === "t") {
        i += 1;
      } else {
        return false;
      }
    }
  }
  return true;
}

const unwrapQuoted = (v: string): string | null => v.length >= 2 && (v[0] === '"' || v[0] === "'") && advanceQuotedEnd(v, 0) === v.length ? v.slice(1, -1) : null;
const isSafeKeyword = (v: string): boolean => /^(?:[A-Za-z]+|~)$/u.test(v) && SCALAR_KEYWORDS.has(v.toLowerCase());
const isJsonStr = (v: string): boolean => { const inner = v.startsWith('"') ? unwrapQuoted(v) : null; return inner !== null && isValidJsonStringContent(inner); };
const isJsonCommaVal = (v: string): boolean => isJsonStr(v) || v === "null" || v === "true" || v === "false" || EMPTY_CONTAINER_RE.test(v);
const isBearerVal = (s: string): boolean => {
  const v = trimHws(s);
  let w = v;
  if (w.endsWith(",")) w = trimHws(w.slice(0, -1));
  if (w.endsWith("}")) w = trimHws(w.slice(0, -1));
  if (w.endsWith(",")) w = trimHws(w.slice(0, -1));
  const u = unwrapQuoted(v) ?? (w !== v ? unwrapQuoted(w) : null);
  return /^[Bb][Ee][Aa][Rr][Ee][Rr][ \t]+/u.test(trimHws(u ?? v));
};
const authKindLabel = (val: string): string => (isBearerVal(val) ? "bearer token" : "Authorization header");

function isPureAuth(raw: string, allowSchemeLabel = false): boolean {
  const v = trimHws(raw), q = unwrapQuoted(v);
  if (v !== "" && (v[0] === '"' || v[0] === "'") && q === null) return false;
  const rawInner = q ?? v, inner = trimHws(rawInner);
  if (inner === "" || (allowSchemeLabel && q === null && AUTH_LABEL_RE.test(inner)) || isPureRef(rawInner)) return true;
  const m = AUTH_SCHEME_RE.exec(inner);
  if (!m) return false;
  if (isPureRef(m[2]!)) return true;
  const col = /^[Bb][Aa][Ss][Ii][Cc]$/u.test(m[1]!) ? trimHws(m[2]!).indexOf(":") : -1;
  return col > 0 && isStrictRef(trimHws(m[2]!).slice(0, col)) && isStrictRef(trimHws(m[2]!).slice(col + 1));
}

function partOf(partEnd: readonly number[], idx: number, lo: number): number {
  let hi = partEnd.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (partEnd[mid]! < idx) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function splitConfigLines(text: string): Array<{ src: string; clean: boolean; line: number; eofNext: boolean }> {
  const out: Array<{ src: string; clean: boolean; line: number; eofNext: boolean }> = [];
  let lineNo = 1;
  for (let physStart = 0; ; ) {
    let nl = physStart;
    while (nl < text.length && text[nl] !== "\r" && text[nl] !== "\n") nl += 1;
    const hasNl = nl < text.length;
    const nlEnd = hasNl ? (text[nl] === "\r" && text[nl + 1] === "\n" ? nl + 2 : nl + 1) : text.length;
    const physEof = nlEnd === text.length;
    const physRaw = text.slice(physStart, nl);
    if (!physRaw.includes("\u2028") && !physRaw.includes("\u2029")) {
      const src = stripInvisible(physRaw);
      out.push({ src, clean: src === physRaw, line: lineNo, eofNext: physEof });
      lineNo += 1;
    } else {
      const chunks: string[] = [], partStart: number[] = [], partEnd: number[] = [], dirtyPrefix: number[] = [0];
      let normLen = 0;
      for (let rStart = 0; ; ) {
        let sep = rStart;
        while (sep < physRaw.length && physRaw[sep] !== "\u2028" && physRaw[sep] !== "\u2029") sep += 1;
        const rawPart = physRaw.slice(rStart, sep), normPart = stripInvisible(rawPart);
        dirtyPrefix.push(dirtyPrefix[dirtyPrefix.length - 1]! + (normPart !== rawPart ? 1 : 0));
        partStart.push(normLen);
        normLen += normPart.length;
        partEnd.push(normLen);
        chunks.push(normPart);
        if (sep >= physRaw.length) break;
        chunks.push(physRaw[sep]!);
        normLen += 1;
        rStart = sep + 1;
      }
      const norm = chunks.join(""), lastPart = partEnd.length - 1;
      const findEndPart = (a: number): number => {
        const lim = partEnd[a]!;
        const a0 = skipHwsTo(norm, partStart[a]!, lim);
        let p = skipWs(norm, partStart[a]!, lim);
        if (p >= lim) return a;
        if (norm[p] === "#") {
          if (dirtyPrefix[a + 1] === dirtyPrefix[a] && a0 === p) return a;
          while (p < lim && norm[p] === "#") p += 1;
          p = skipWs(norm, p, lim);
        }
        let hadBullet = false, hasOpenBrace = false;
        while (p < lim && norm[p] === "-" && p + 1 < lim && (norm[p + 1] === " " || norm[p + 1] === "\t")) {
          hadBullet = true;
          p = skipWs(norm, p + 1, lim);
        }
        if (p < lim && norm[p] === "{") {
          hasOpenBrace = true;
          p = skipWs(norm, p + 1, lim);
        }
        if (!hadBullet && !hasOpenBrace && norm.startsWith("export", p) && p + 6 < lim && /\p{White_Space}/u.test(norm[p + 6]!)) {
          const nx = skipWs(norm, p + 6, lim);
          if (nx < lim && norm[nx] !== ":" && norm[nx] !== "=") p = nx;
        }
        if (p >= lim) return a;
        let kEnd: number, curPart = a;
        const ch = norm[p]!;
        if (ch === '"') {
          kEnd = advanceQuotedEnd(norm, p);
          if (kEnd < 0 || kEnd - p <= 2) return a;
          curPart = partOf(partEnd, kEnd, a);
        } else if (ch === "'") {
          kEnd = advanceQuotedEnd(norm, p, lim);
          if (kEnd < 0 || kEnd - p <= 2) return a;
        } else {
          let q = p;
          while (q < lim && !UNQUOTED_KEY_STOP_RE.test(norm[q]!)) q += 1;
          if (q === p) return a;
          kEnd = q;
        }
        const opLim = partEnd[curPart]!;
        const op = skipWs(norm, kEnd, opLim);
        if (op >= opLim) return a;
        const oc = norm[op]!;
        let valPos: number, isColon = false;
        if (oc === ":") {
          isColon = true;
          valPos = op + 1;
        } else if (oc === "=") {
          const nx = op + 1 < opLim ? norm[op + 1] : "";
          valPos = nx === "=" || nx === ">" || nx === "~"
            ? (nx === "=" && op + 2 < opLim && norm[op + 2] === "=" ? op + 3 : op + 2)
            : op + 1;
        } else if ((oc === "<" || oc === ">" || oc === "!" || oc === "~") && op + 1 < opLim && norm[op + 1] === "=") {
          valPos = oc === "!" && op + 2 < opLim && norm[op + 2] === "=" ? op + 3 : op + 2;
        } else {
          return a;
        }
        const v = skipWs(norm, valPos, opLim);
        if (v >= opLim || norm[v] !== '"') return curPart;
        const vEnd = advanceQuotedEnd(norm, v);
        if (vEnd < 0) return curPart;
        const valPart = partOf(partEnd, vEnd, curPart);
        if (valPart === curPart) return curPart;
        const valLim = partEnd[valPart]!;
        let t = skipWs(norm, vEnd, valLim);
        if (hasOpenBrace && t < valLim && norm[t] === "}") t = skipWs(norm, t + 1, valLim);
        if (isColon && t < valLim && norm[t] === ",") t = skipWs(norm, t + 1, valLim);
        return t === valLim ? valPart : curPart;
      };
      for (let a = 0; a <= lastPart; ) {
        const endPart = findEndPart(a);
        out.push({
          src: norm.slice(partStart[a]!, partEnd[endPart]!),
          clean: dirtyPrefix[endPart + 1] === dirtyPrefix[a],
          line: lineNo + a,
          eofNext: endPart === lastPart && physEof,
        });
        a = endPart + 1;
      }
      lineNo += lastPart + 1;
    }
    if (!hasNl) break;
    physStart = nlEnd;
  }
  return out;
}

function parseAnchoredKV(src: string, clean: boolean): AnchoredKV | null {
  const a0 = skipHws(src, 0);
  let p = skipWs(src, 0);
  if (p >= src.length) return null;
  let hasOpenBrace = false, hadBullet = false, hadExport = false, asciiLead = a0 === p, asciiWs = a0 === p, jsonPrefix = a0 === p;
  if (src[p] === "#") {
    if (clean && a0 === p) return null;
    while (p < src.length && src[p] === "#") p += 1;
    p = skipWs(src, p);
    asciiLead = false; asciiWs = false; jsonPrefix = false;
  }
  while (p < src.length && src[p] === "-" && p + 1 < src.length && (src[p + 1] === " " || src[p + 1] === "\t")) {
    hadBullet = true; asciiLead = false; jsonPrefix = false;
    const a = skipHws(src, p + 1);
    p = skipWs(src, p + 1);
    asciiWs = asciiWs && a === p;
  }
  if (p < src.length && src[p] === "{") {
    hasOpenBrace = true; asciiLead = false;
    const a = skipHws(src, p + 1);
    p = skipWs(src, p + 1);
    asciiWs = asciiWs && a === p;
    jsonPrefix = asciiWs;
  }
  if (!hadBullet && !hasOpenBrace && src.startsWith("export", p) && p + 6 < src.length && /\p{White_Space}/u.test(src[p + 6]!)) {
    const a = skipHws(src, p + 6), nx = skipWs(src, p + 6);
    if (nx < src.length && src[nx] !== ":" && src[nx] !== "=") {
      p = nx; hadExport = true; asciiLead = false; jsonPrefix = false; asciiWs = asciiWs && a === nx;
    }
  }
  if (p >= src.length) return null;
  let name: string, rawEnd: number, quoted: boolean, isDbl: boolean;
  const ch = src[p]!;
  if (ch === '"' || ch === "'") {
    const close = advanceQuotedEnd(src, p);
    if (close < 0 || close - p <= 2) return null;
    name = src.slice(p + 1, close - 1); rawEnd = close; quoted = true; isDbl = ch === '"';
  } else {
    let q = p;
    while (q < src.length && !UNQUOTED_KEY_STOP_RE.test(src[q]!)) q += 1;
    if (q === p) return null;
    name = src.slice(p, q); rawEnd = q; quoted = false; isDbl = false;
  }
  const op = skipWs(src, rawEnd);
  if (op >= src.length) return null;
  asciiWs = asciiWs && skipHws(src, rawEnd) === op;
  const oc = src[op]!;
  if (oc === ":") {
    if (!quoted && !hadExport && !hadBullet && !hasOpenBrace && src[op + 1] === ":") {
      let endC = op + 1;
      while (endC < src.length && src[endC] === ":") endC += 1;
      const rhs = skipHws(src, endC);
      const rhsCp = rhs < src.length ? String.fromCodePoint(src.codePointAt(rhs)!) : "";
      if (clean && asciiLead && asciiWs && endC === op + 2 && NS_IDENT_RE.test(name) && !AUTH_HEADER_RE.test(name) && rhsCp !== "" && /^[\p{ID_Start}_]$/u.test(rhsCp)) {
        return null;
      }
    }
    const jsonKey = jsonPrefix && asciiWs && isDbl && isValidJsonStringContent(name);
    return { name, keyStart: p, kEnd: rawEnd, sepPos: op, isColon: true, quoted, isDbl, jsonKey, asciiLead, asciiWs, hasOpenBrace, hadBullet, failClosed: false };
  }
  if (oc === "<" || oc === ">") {
    if (src[op + 1] !== "=") return null;
    if (clean && asciiWs && !hadExport && src[op + 2] !== "=" && hasAsciiAfter(src, op + 2, false)) return null;
    return { name, keyStart: p, kEnd: rawEnd, sepPos: op + 1, isColon: false, quoted, isDbl, jsonKey: false, asciiLead, asciiWs, hasOpenBrace, hadBullet, failClosed: true };
  }
  if (oc === "!" || oc === "~") {
    if (src[op + 1] !== "=") return null;
    const opEnd = op + (oc === "!" && src[op + 2] === "=" ? 3 : 2);
    if (clean && asciiWs && !hadExport && src[opEnd] !== "=" && hasAsciiAfter(src, opEnd, false)) return null;
    return { name, keyStart: p, kEnd: rawEnd, sepPos: op + 1, isColon: false, quoted, isDbl, jsonKey: false, asciiLead, asciiWs, hasOpenBrace, hadBullet, failClosed: true };
  }
  if (oc === "=") {
    if (!quoted && op === rawEnd && name.length > 1 && (name[name.length - 1] === "!" || name[name.length - 1] === "~")) {
      const last = name[name.length - 1]!;
      const opEnd = op + (last === "!" && src[op + 1] === "=" ? 2 : 1);
      if (clean && asciiWs && !hadExport && src[opEnd] !== "=" && hasAsciiAfter(src, opEnd, false)) return null;
      return { name: name.slice(0, -1), keyStart: p, kEnd: rawEnd - 1, sepPos: op, isColon: false, quoted, isDbl, jsonKey: false, asciiLead, asciiWs, hasOpenBrace, hadBullet, failClosed: true };
    }
    if (clean && asciiWs && !hadExport && op + 1 < src.length && (src[op + 1] === "=" || src[op + 1] === ">" || src[op + 1] === "~")) {
      const opLen = src[op + 1] === "=" && op + 2 < src.length && src[op + 2] === "=" ? 3 : 2, opEnd = op + opLen;
      const pv = op > 0 ? src[op - 1]! : "";
      if ((pv === " " || pv === "\t") && hasAsciiAfter(src, opEnd, true)) return null;
    }
    return { name, keyStart: p, kEnd: rawEnd, sepPos: op, isColon: false, quoted, isDbl, jsonKey: false, asciiLead, asciiWs, hasOpenBrace, hadBullet, failClosed: false };
  }
  return null;
}

function isSafeJsonValue(cand: string, isAuth: boolean): boolean {
  if (isAuth && isPureAuth(cand, false)) return true;
  if (EMPTY_CONTAINER_RE.test(cand) || cand === "null" || cand === "true" || cand === "false") return true;
  if (cand[0] === '"') {
    const inner = unwrapQuoted(cand);
    return inner !== null && (inner === "" || isPureRef(inner) || isSafeKeyword(inner));
  }
  return false;
}

function tryWholeLineExempt(orig: string, eofNext: boolean, kv: AnchoredKV, isAuth: boolean, clean: boolean): boolean {
  if (!clean || kv.failClosed || !kv.asciiWs) return false;
  const afterRaw = trimHws(orig.slice(kv.sepPos + 1));
  if (afterRaw === "") {
    return !kv.isColon && !kv.quoted && !kv.hasOpenBrace && kv.keyStart === 0 && SHELL_VAR_RE.test(kv.name) && kv.kEnd === kv.sepPos && kv.sepPos === orig.length - 1 && eofNext;
  }
  if (kv.hasOpenBrace) {
    if (!kv.isColon || !kv.jsonKey) return false;
    if (kv.hadBullet) {
      if (!afterRaw.endsWith("}")) return false;
      const closed = trimHws(afterRaw.slice(0, -1));
      return isJsonCommaVal(closed) && isSafeJsonValue(closed, isAuth);
    }
    const base = afterRaw.endsWith(",") ? trimHws(afterRaw.slice(0, -1)) : afterRaw;
    let jsonCand = isJsonCommaVal(base) ? base : "";
    if (jsonCand === "" && base.endsWith("}")) {
      const closed = trimHws(base.slice(0, -1));
      if (isJsonCommaVal(closed)) jsonCand = closed;
    }
    return jsonCand !== "" && isSafeJsonValue(jsonCand, isAuth);
  }
  const hasColonWs = !kv.isColon || kv.sepPos + 1 >= orig.length || orig[kv.sepPos + 1] === " " || orig[kv.sepPos + 1] === "\t";
  if (kv.isColon && kv.jsonKey) {
    if (afterRaw.endsWith(",")) {
      const base = trimHws(afterRaw.slice(0, -1));
      return isJsonCommaVal(base) && isSafeJsonValue(base, isAuth);
    }
    if (!hasColonWs) return isJsonCommaVal(afterRaw) && isSafeJsonValue(afterRaw, isAuth);
  }
  const isHttpHeader = kv.isColon && !kv.quoted && kv.asciiLead && AUTH_HEADER_RE.test(kv.name) && kv.kEnd === kv.sepPos;
  if (!hasColonWs) return isHttpHeader && isPureAuth(afterRaw, true);
  if (kv.isColon && kv.isDbl) {
    if (!isValidJsonStringContent(kv.name)) return false;
    if (afterRaw.startsWith('"')) {
      const inner = unwrapQuoted(afterRaw);
      if (inner === null || !isValidJsonStringContent(inner)) return false;
    }
  }
  if (isAuth && isPureAuth(afterRaw, isHttpHeader)) return true;
  if (EMPTY_CONTAINER_RE.test(afterRaw)) return true;
  if (afterRaw[0] === '"' || afterRaw[0] === "'") {
    const inner = unwrapQuoted(afterRaw);
    return inner !== null && (inner === "" || isPureRef(inner) || isSafeKeyword(inner));
  }
  return isPureRef(afterRaw) || isSafeKeyword(afterRaw);
}

function scanKeyValues(text: string, add: (kind: string, line: number) => void): void {
  for (const { src, clean, line, eofNext } of splitConfigLines(text)) {
    const kv = parseAnchoredKV(src, clean);
    if (!kv) continue;
    const dot = !kv.quoted ? kv.name.lastIndexOf(".") : -1;
    const authTarget = dot > 0 && MEMBER_CHAIN_RE.test(kv.name.slice(0, dot)) ? kv.name.slice(dot + 1) : kv.name;
    const isAuth = AUTH_NAME_RE.test(authTarget);
    if (!isAuth && !isSecretName(kv.name)) continue;
    if (tryWholeLineExempt(src, eofNext, kv, isAuth, clean)) continue;
    add(isAuth ? authKindLabel(src.slice(kv.sepPos + 1)) : LITERAL_KIND, line);
  }
}

export function findSecrets(text: string): SecretFinding[] {
  const rawLines = text.split(/\r\n?|\n|\u2028|\u2029/gu), lines = rawLines.map(stripInvisible);
  const findings: SecretFinding[] = [], seen = new Set<string>();
  const add = (kind: string, line: number) => { const key = `${line}\0${kind}`; if (!seen.has(key)) { seen.add(key); findings.push({ kind, line }); } };
  scanPatternsAndJwts(lines, add); scanUrls(lines, rawLines, add); scanKeyValues(text, add);
  return findings.sort((a, b) => a.line - b.line);
}
