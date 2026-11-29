import { describe, expect, it } from "vitest";
import { findSecrets, isSecretName, LITERAL_KIND, referenceLiteral } from "../src/safety/secrets.js";

const kinds = (text: string) => findSecrets(text).map((f) => [f.line, f.kind]);

describe("secret name and reference helpers", () => {
  it("classifies secret-named keys across casings, qualifiers, public guards, and invisible chars", () => {
    expect(LITERAL_KIND).toBe("literal value for a secret-named key");

    for (const s of [
      "token", "api_key", "apiKey", "APIkey", "PassWord", "clientSigningKey", "client signing key",
      "x-api-key", "WEBHOOK_SECRET", "dbPassword", "passphrase", "credentials",
      "pwd", "auth", "pat", "bearer", "hmac_hash_key", "GITHUB_APIKEY",
      "RepublicApiKey", "REPUBLICAPIKEY", "t\u200Boken", "café's token",
    ]) expect(isSecretName(s), s).toBe(true);

    for (const s of [
      "key", "primaryKey", "primary_key", "db_primary_key", "ssh_public_key", "ssh_publicapikey",
      "publicApiKey", "PUBLICAPIKEY", "publicapikey", "PUBAPIKEY", "PUBLICSIGNINGKEY", "PUBLIC_APIKEY",
      "hash_key", "redis_cache_key", "author", "username", "token_expiry", "authorship",
      "team's label", "", "123",
    ]) expect(isSecretName(s), s).toBe(false);
  });

  it("handles pure references and fails closed on fallbacks, code, non-ASCII whitespace, and invisible chars", () => {
    for (const r of [
      "", "   ", "\t", "$VAR", " ${VAR} ", "\t%VAR%\t",
      "{{ secrets.KEY }}", "${{ secrets['KEY'] }}",
      "${{ secrets['-KEY'] }}", "${{ secrets['.KEY'] }}",
      "{{ steps.my-step.outputs.token }}", "{{ .Values.token }}", "${{ secrets['a'].b }}",
    ]) {
      expect(referenceLiteral(r), JSON.stringify(r)).toBeNull();
    }
    for (const bad of [
      "literal", "${VAR:-default}", "${VAR:-$OTHER}", "process.env.TOKEN",
      "{{a|b}}", "${{ secrets. }}", "${{ secrets..KEY }}", "{{ . }}", "{{ secrets.-foo }}",
      "{{ secrets[''] }}", "$VAR\nmore", "$VAR\n", "\n$VAR",
      "\n", "\r\n", "\v", "\f", "\u0085", "\u00a0", "$VAR\u2028", "\u00a0$VAR",
      "$\u200BTOKEN", "\uFEFF$TOKEN", "\uFEFF",
    ]) expect(referenceLiteral(bad), JSON.stringify(bad)).not.toBeNull();
  });
});

describe("independent literal token pattern detectors", () => {
  it("flags all 7 patterns without exposing secret values, preserves leading BOM detection, and avoids false Bearer hits on $VAR", () => {
    const priv = ["-----BEGIN RSA ", "PRIVATE KEY-----"].join("");
    const aws = ["AKIA", "ABCDEFGHIJKLMNOP"].join("");
    const asia = ["ASIA", "1234567890ABCDEF"].join("");
    const ghp = ["ghp_", "a".repeat(36)].join("");
    const pat = ["github_pat_", "b_".repeat(12)].join("");
    const sk = ["sk-", "ant-", "x".repeat(24)].join("");
    const slack = ["xoxb-", "1234-5678-abcdef"].join("");
    const gcp = ["AIza", "0123456789abcdefghijklmnopqrstuvwxyz".slice(0, 35)].join("");
    const bearerLit = ["Bearer ", "aB3".repeat(9)].join("");
    const bearerEqTail = ["Bearer ", "aB3".repeat(8), "=more"].join("");

    const doc = [
      `\uFEFF${priv}`, aws, asia, ghp, pat, sk, slack, gcp, bearerLit, bearerEqTail,
      "see bearer token documentation",
      "Authorization: Bearer $LONG_VAR_NAME_1234567890123456",
      `Bearer ${"K".repeat(24)}`,
      `Bearer ${"ſ".repeat(24)}`,
    ].join("\n");

    expect(kinds(doc)).toEqual([
      [1, "private key block"],
      [2, "AWS access key id"],
      [3, "AWS access key id"],
      [4, "GitHub token"],
      [5, "GitHub token"],
      [6, "API key (sk-…)"],
      [7, "Slack token"],
      [8, "Google API key"],
      [9, "bearer token"],
      [10, "bearer token"],
    ]);
    const serialized = JSON.stringify(findSecrets(doc));
    for (const v of [aws, asia, ghp, pat, sk, slack, gcp, "aB3".repeat(9), "aB3".repeat(8) + "=more"]) {
      expect(serialized).not.toContain(v);
    }

    // Provider-specific detectors fire independently without cross-detector Bearer masking.
    for (const independent of [
      "Bearer $AKIAABCDEFGHIJKLMNOP",
      "Bearer $AKIAABCDEFGHIJKLMNOP extra",
      "\uFEFFBearer $AKIAABCDEFGHIJKLMNOP",
    ]) expect(kinds(independent), independent).toEqual([[1, "AWS access key id"]]);

    const akia = ["AKIA", "\u200B", "ABCDEFGHIJKLMNOP"].join("");
    expect(kinds(`ok: 1\n${akia}`)).toEqual([[2, "AWS access key id"]]);
    expect(kinds(`ok: 1\r\nok: 2\r${aws}\u2028ok: 4\u2029${slack}`)).toEqual([
      [3, "AWS access key id"],
      [5, "Slack token"],
    ]);
  });
});

describe("standalone base64url-delimited JWT detection", () => {
  it("detects standard, padded, non-eyJ object headers, empty-object, RFC 7519 alg:none, and dot-prefixed JWTs", () => {
    const stdHdr = Buffer.from('{"alg":"HS256"}', "utf8").toString("base64url");
    const noneHdr = Buffer.from('{"alg":"none"}', "utf8").toString("base64url");
    const upperNoneHdr = Buffer.from('{"alg":"NONE"}', "utf8").toString("base64url");
    const padHdr = Buffer.from('  { "n":"é" }  ', "utf8").toString("base64url");
    const numHdr = Buffer.from('{ "1": 2 }', "utf8").toString("base64url");
    const uniHdr = Buffer.from('{"é":"1"}', "utf8").toString("base64url");
    const pay = Buffer.from('{"sub":"1"}', "utf8").toString("base64url");
    const sig = Buffer.from("signature123", "utf8").toString("base64url");
    const shortSig = Buffer.from("01234567", "utf8").toString("base64url");

    const doc = [
      `${stdHdr}.${pay}.${sig}`,
      `${padHdr}.${pay}.${sig}`,
      `${numHdr}.${pay}.${sig}`,
      `${uniHdr}.${pay}.${sig}`,
      `e30.e30.${shortSig}`,
      `${noneHdr}.${pay}.`,
      `${noneHdr}.e30.`,
      `foo.${stdHdr}.${pay}.${sig}`,
      `token=${stdHdr}.${pay}.${sig}`,
      "eyJaaaaaaaaaaaaaa.eyJbbbbbbbbbbbbbb.cccccccccc",
      "com.example.service.v1.abcdefghijkl",
      "not_a_jwt_header_12345678901234567890",
      `abcd.efgh.${sig}`,
      "eyJhbGciOiJub25lIn0.wqB7InN1YiI6IjEifQ.",
      `${upperNoneHdr}.e30.`,
      "e30.e30.AAAAAAAAAAAAA",
      "e30.e30.abcdefghij",
      "e30.e30.AAAAAAAAAA==",
      "foo.e30.e30.AAAAAAAAAA==",
      "eyJhbGciOiJub25lIn0.e30.=",
      // Mid-token hyphen-glued prefixes are outside the PR 1A-2a delimited JWT contract.
      `prefix-${stdHdr}.${pay}.${sig}`,
    ].join("\n");

    expect(kinds(doc)).toEqual([
      [1, "JSON Web Token"],
      [2, "JSON Web Token"],
      [3, "JSON Web Token"],
      [4, "JSON Web Token"],
      [5, "JSON Web Token"],
      [6, "JSON Web Token"],
      [7, "JSON Web Token"],
      [8, "JSON Web Token"],
      [9, "JSON Web Token"],
    ]);
  });
});

describe("token-delimited URL credential scanner", () => {
  it("flags URL passwords, IDNA/astral hosts, fallbacks, adjacent URLs, invisibles, and quoted refs; exempts bare unquoted refs", () => {
    const flagged = [
      "https://user:pass@host",
      "https://:pass@host",
      "https://token:@host",
      "https://user:p@ss@host",
      "https://user:pass@host,@",
      "https://user:pass@[::1]:8080",
      "https://user:pass@$HOST",
      "https://user:sample@éxample.test",
      "https://user:sample@𐐀.test",
      "https://user:sample@🔥.test",
      "${SCHEME}://user:pass@host",
      "%SCHEME%://user:pass@host",
      "{{ scheme }}://user:pass@host",
      "--https://user:pass@host",
      "${1-https://user:pass@host}",
      "${A:-https://user:pass@host}",
      "https://user:${PASS:-fallback}@host",
      "https://user:${PASS:-$OTHER}@host",
      "https://user:${{secrets.}}@host",
      "https://user:${{secrets..KEY}}@host",
      "urls: [https://one.test,https://user:sample@two.test]",
      "https://u:p@a\thttps://b",
      "https://https://user:pass@host",
      "curl 'https://user:$PASS@host'",
      'const u = "https://user:$PASS@host";',
      "const u = `https://user:$PASS@host`;",
      "\uFEFFhttps://user:$PASS@host",
      "https://user:\u200B$PASS@host",
    ];
    for (const s of flagged) {
      expect(findSecrets(s).map((f) => f.kind), s).toContain("password in a URL");
    }

    const safe = [
      "https://user:$PASS@host",
      "\thttps://user:$PASS@host",
      "url:\thttps://user:$PASS@host",
      "https://user:${PASS}@host",
      "https://user:%PASS%@host",
      "https://user:{{secrets.PASS}}@host",
      "https://user:${{secrets.PASS}}@host",
      "https://token:${PASS}@host",
      "https://$TOKEN:@host",
      "https://:@host",
      "https://user@host:8080/path",
      "https://auth:8443/login",
      "https://user:pass@)",
      "https://example.test/docs/token:reference",
      "https://[::1]/docs/token:reference",
      "https://example.test/a,b/token:reference",
      "file:///foo:bar@baz",
      "https://host:8080/path?email=a@b.com",
      "['prefix https://host:443','x@y.test']",
      '["https://host:443","x@y.test"]',
      "(https://user@host), contact@example.com",
      "[https://one.test:8080,https://user@two.test]",
      "urls: [https://one.test,https://user:$PASS@two.test]",
      "https://user:$PASS@one.test,\thttps://two.test",
      "https://a\thttps://u:$P@b",
      "https://u:p@\u0085host",
      "https://u:p@\u00a0host",
      "https://u:p@\u0000host",
      "https://u:p@\u009fhost",
    ];
    for (const s of safe) expect(findSecrets(s), s).toEqual([]);
  });
});

describe("adversarial linear-time O(n) scaling", () => {
  it("handles pathological inputs without quadratic blowup or ReDoS", () => {
    const tRef0 = performance.now();
    expect(referenceLiteral(`{{a${" ".repeat(16_000)}b}}`)).not.toBeNull();
    expect(performance.now() - tRef0, "referenceLiteral 16k spaces").toBeLessThan(100);

    const probes = [
      `${" ".repeat(5_000)}}://`.repeat(10) + "a:b@c",
      "123://".repeat(10_000) + "@host",
      "https://".repeat(20_000) + "a:b@c",
      "a://b://".repeat(10_000) + "@host",
      "dev@example.test ".repeat(4_000) + "https://example.test",
      "https://u:$PASS@h ".repeat(4_000),
      "e30.".repeat(20_000),
      `Bearer ${"a".repeat(24)}${"=".repeat(50_000)}a`,
      `-----BEGIN ${"A ".repeat(20_000)}`,
    ];
    for (const p of probes) {
      const t0 = performance.now();
      findSecrets(p);
      expect(performance.now() - t0, `probe len=${p.length}`).toBeLessThan(100);
    }
  });
});
