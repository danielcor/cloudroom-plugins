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
      [9, LITERAL_KIND],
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

describe("config and HTTP key/value scanner", () => {
  it("allows safe references, scalar keywords, JSON members, comparisons, and non-secret lines", () => {
    const safe = [
      "API_KEY=$MY_KEY",
      "API_KEY=${MY_KEY}",
      "API_KEY=%MY_KEY%",
      "api_key: {{ secrets.API_KEY }}",
      "api_key: ${{ secrets.API_KEY }}",
      'token: "$TOKEN"',
      '"token": "$TOKEN"',
      "'token': '$TOKEN'",
      "'api_token\\': '$TOKEN'",
      "export API_KEY=$MY_KEY",
      "- api_key: $KEY",
      'database.password = "$DB_PASS"',
      'headers.Authorization = "Bearer $TOKEN"',
      "client+key: $KEY",
      "public+key: sample",
      'public.api_key = "sample"',
      "token: null",
      "token: nil",
      "token: none",
      "token: true",
      "token: false",
      "token: undefined",
      "token: on",
      "token: off",
      "token: yes",
      "token: no",
      "token: ~",
      'token: "null"',
      "token = false",
      "TOKEN=null",
      '"token":null',
      '"token": null,',
      '"token":"$TOKEN",',
      '{"token":"$TOKEN",',
      '{"token":null}',
      '{"token": "$TOKEN"}',
      '{"token": "$TOKEN"},',
      '{"token": {}}',
      '{"token": {},',
      '{"token": {}},',
      '{"token": []}',
      '{"token": ""}',
      '{"token": " $TOKEN"}',
      '{"token":\t"$TOKEN"}',
      '{ "token": null\n}',
      '{\n  "token": "$TOKEN",\n  "secret": "null",\n  "api_key": true,\n  "auth": {},\n  "keys": []\n}',
      'token: ""',
      "token: ''",
      'TOKEN=""',
      "token: {}",
      "token: []",
      "TOKEN=",
      "TOKEN=\n",
      "TOKEN=\r\n",
      "# token: sample",
      "  # TOKEN=sample",
      "Auth::Token::get()",
      "proxy_authorization::get()",
      "PROXY_AUTHORIZATION::new()",
      "::Auth::Token::get()",
      'token == "abc"',
      'token === "abc"',
      "token =~ /abc/",
      'token => "abc"',
      'token != "abc"',
      'token !== "abc"',
      'token <= "abc"',
      'token >= "abc"',
      'token ~= "abc"',
      'url = "https://auth:8443/login"',
      'if (token == "abc") {}',
      'throw new Error("token: expired")',
      'return token = "sample"',
      "if token:",
      "async with token:",
      "async for item in token:",
      "match token:",
      "class AuthToken:",
      "// token: sample",
      "client!token: $TOKEN",
      "client~token: $TOKEN",
      "token!=abc",
      "token!==abc",
      "token~=abc",
      '1.Authorization = "Bearer $TOKEN"',
      '{"a\\/token":"$TOKEN"}',
      '{"a\\"token":"$TOKEN"}',
      '{"token": { }}',
      '{"token": [ ]}',
      '{"token": {\t}}',
      '{"token": [ ]},',
      "token: { }",
      "token: [ ]",
      "token = [ ]",
      '- {"token": "$TOKEN"}',
      '- {"token": null}',
      '- {"token": { }}',
      '- - {"token": "$TOKEN"}',
      "token :: get()",
      "token::écrire()",
      "café_token::get()",
      'token = "\t$TOKEN"',
      '"token" = "\t$TOKEN"',
      'token: "\t$TOKEN"',
      'Authorization = "\tBearer $TOKEN"',
      "TOKEN != $TOKEN",
      "TOKEN!=$TOKEN",
      "token::𐐀()",
      "token :: 𐐀()",
      "client#token: $TOKEN",
      "client'token: $TOKEN",
      'token == "a\u2028b"',
      'token == "sample"  ',
      "token::get()  ",
      "# TOKEN=sample  ",
      "  # TOKEN=sample\t",
      '{"label":"a\u2028b"}',
      '- "token": "\t$TOKEN"',
      '- "\ttoken": "$TOKEN"',
      '- - "token": "\t$TOKEN"',
      "- #token: sample",
      "- # token: sample",
      "  - #token: sample",
      "- - #token: sample",
      "-\t#token: sample",
      "- #token: sample  ",
      "service;token: $TOKEN",
      ";TOKEN=sample",
      "  ;TOKEN=sample  ",
      ";TOKEN = $TOKEN",
      ";token: $TOKEN",
      "[app]\n;TOKEN=sample\nlabel=demo",
    ];
    for (const s of safe) expect(findSecrets(s), s).toEqual([]);
  });

  it("flags config literal secret assignments fail-closed", () => {
    const flagged = [
      "TOKEN=sample",
      "export TOKEN=sample",
      "api_key: sample",
      '"api_key": "sample"',
      "'api_key': 'sample'",
      '"client signing key": "sample"',
      "- token: sample",
      'database.password = "sample"',
      "client+key: sample",
      "client/key: sample",
      "client+key=sample",
      "--api-key=sample",
      "'api_token\\': sample",
      "'api_token\\': 'sample'",
      "'api_token\\': abc'=def",
      "'it''s_token': 'sample'",
      "token\u00a0= sample",
      "token\u000C=sample",
      "token\u000B=sample",
      "token\u0085=sample",
      '"token"\u00a0:null,',
      '\u00a0"token":null,',
      '{\u00a0"token":null,',
      '{"token":null\u00a0}',
      '{"token":"\t$TOKEN"}',
      '{"token": "\t$TOKEN"}',
      '  "token": "\t$TOKEN"',
      '  "\ttoken": null',
      '"token": "\t$TOKEN",',
      '"token":"\t$TOKEN"',
      '{"\ttoken":null}',
      '"\ttoken":null,',
      '{"token": "sample"}',
      '{"token": "$TOKEN",}',
      '"token": null}',
      '{"token": null}}',
      '{"token": off}',
      '{"token": $TOKEN}',
      '{token: "$TOKEN"}',
      '- {token: "$TOKEN"}',
      '- {token: "sample"}',
      "{'token': \"$TOKEN\"}",
      '{"token": "$TOKEN", "secret": "sample"}',
      "'token': null,",
      '- "token": "$TOKEN",',
      '"token":off',
      '"token":$TOKEN',
      "token:off",
      "token:$TOKEN",
      "token: `$TOKEN`",
      "token: $TOKEN # dev",
      "TOKEN=$TOKEN # dev",
      "token: $TOKEN // dev",
      "TOKEN=$REF,",
      "TOKEN=$REF;",
      "TOKEN=$TOKEN other=1",
      "token:",
      "auth: {",
      "TOKEN =",
      "TOKEN= ",
      "  TOKEN=",
      "export TOKEN=",
      '"TOKEN"=',
      "MY-TOKEN=",
      "TOKEN==sample",
      "TOKEN=~sample",
      "TOKEN===sample",
      "TOKEN====sample",
      "TOKEN ==== sample",
      "TOKEN=>sample",
      "token !=== sample",
      "token ~== sample",
      "token <== sample",
      "token >== sample",
      "token::12345",
      'token::"sample"',
      '"token"::sample',
      "token://sample",
      "# token: sample\u200B",
      "\u00a0# token: sample",
      '# export TOKEN = "sample"\u200B',
      "TOKEN =\u200B= sample",
      "TOKEN =\u200B== sample",
      "TOKEN =\u200B~ sample",
      "TOKEN =\u200B> sample",
      "token != sample\u200B",
      "token !== sample\u200B",
      "token <= sample\u200B",
      "token >= sample\u200B",
      "token ~= sample\u200B",
      "token !\u200B= sample",
      "token:\u200B:sample",
      "token: \u200B$TOKEN",
      "t\u200Boken: $TOKEN",
      'token: "\u00a0$TOKEN"',
      'token: "\\u006eull"',
      '{"token":null}\u200B',
      '{"token":"$TOKEN\u2028"}',
      '{"token":"sample\u2028"}',
      "client!token: sample",
      "client~token: sample",
      "client!token = sample",
      "token!=sample\u200B",
      "token!===sample",
      "token~==sample",
      "export TOKEN == sample",
      "export TOKEN === sample",
      "export TOKEN != sample",
      "export TOKEN <= sample",
      "export TOKEN >= sample",
      "export TOKEN ~= sample",
      "export TOKEN == $TOKEN",
      '{"\\q-token":"$TOKEN"}',
      '{"\\q-token": "$TOKEN"}',
      '{"\\u123g-token":"$TOKEN"}',
      '"\\q-token": "$TOKEN"',
      '"\\q-token": "$TOKEN",',
      '{"token": {\u00a0}}',
      '- {"token": "sample"}',
      '- {"token": "$TOKEN"},',
      '- {"token": "$TOKEN"',
      '- {"token": {}',
      '- {"token": "\t$TOKEN"}',
      '\u00a0- {"token": "$TOKEN"}',
      "token\u00a0::get()",
      "token::\u00a0get()",
      "token :: get()\u200B",
      "export token::get()",
      'token = "\u0000$TOKEN"',
      "export TOKEN != $TOKEN",
      "export TOKEN!=$TOKEN",
      "export TOKEN <= $TOKEN",
      "export TOKEN >= $TOKEN",
      "export TOKEN ~= $TOKEN",
      "export TOKEN~=$TOKEN",
      "\u00a0token::get()",
      '\u00a0token == "abc"',
      '\u00a0token != "abc"',
      'token\u00a0!= "abc"',
      "client#token: sample",
      "client'token: sample",
      '"token"\u00a0: "$TOKEN"',
      "'token'\u00a0: '$TOKEN'",
      "token\u00a0: $TOKEN",
      "token\u000C= $TOKEN",
      "\u00a0token: $TOKEN",
      "export\u00a0TOKEN=$TOKEN",
      "- \u00a0token: $TOKEN",
      'token == "a"\u200B',
      "token !=\u00a0sample",
      "token == \u00a0sample",
      "token !== \u00a0sample",
      "token <= \u00a0sample",
      "token >= \u00a0sample",
      "token ~= \u00a0sample",
      "token!=\u00a0sample",
      "token!==\u00a0sample",
      "token~=\u00a0sample",
      "token === \u00a0sample",
      "token => \u00a0sample",
      "token =~ \u00a0sample",
      'token == "sample"\u00a0',
      'token == "sample" \u00a0',
      'token == "sample"\u00a0 ',
      'token === "sample"\u00a0',
      'token => "sample"\u00a0',
      'token =~ /abc/\u00a0',
      'token != "sample"\u00a0',
      'token !== "sample"\u00a0',
      'token <= "sample"\u00a0',
      'token >= "sample"\u00a0',
      'token ~= "sample"\u00a0',
      "token!=sample\u00a0",
      "token!==sample\u00a0",
      "token~=sample\u00a0",
      "token::get()\u00a0",
      "token :: get()\u00a0",
      "# TOKEN=sample\u00a0",
      "# TOKEN=sample \u00a0",
      "  # TOKEN=sample\u00a0 ",
      "# token: sample\u000C",
      '- "token": "\u0000$TOKEN"',
      '- "token": "\t$TOKEN",',
      '- "\\q-token": "$TOKEN"',
      '- "\\u123g-token": "$TOKEN"',
      '- "\\x2Dtoken": "$TOKEN"',
      '- "\u0000token": "$TOKEN"',
      "- #token: sample\u200B",
      "- #token: sample\u00a0",
      "\u00a0- #token: sample",
      "- \u00a0#token: sample",
      "- # - token: sample\u200B",
      "-#token: sample",
      "- client#token: sample",
      "service;token: sample",
      ";TOKEN=sample\u200B",
      ";TOKEN=sample\u00a0",
      "\u00a0;TOKEN=sample",
      ";TOKEN\u00a0=sample",
      "export ;TOKEN=sample",
      ";token: sample",
      "service;token=sample",
    ];
    for (const s of flagged) expect(findSecrets(s), s).toEqual([{ kind: LITERAL_KIND, line: 1 }]);

    expect(findSecrets("TOKEN=\n# note")).toEqual([{ kind: LITERAL_KIND, line: 1 }]);
    expect(findSecrets('"credentials": {\n  "api_key": "$KEY"\n}')).toEqual([{ kind: LITERAL_KIND, line: 1 }]);
    expect(findSecrets('{\n"token":"$TOKEN",\n  "secret":"sample"\n}')).toEqual([{ kind: LITERAL_KIND, line: 3 }]);
    expect(findSecrets('{ "token": "\t$TOKEN"\n}')).toEqual([{ kind: LITERAL_KIND, line: 1 }]);
    expect(findSecrets('{ "\ttoken": null\n}')).toEqual([{ kind: LITERAL_KIND, line: 1 }]);
    expect(findSecrets("ok: 1\u2028TOKEN=sample")).toEqual([{ kind: LITERAL_KIND, line: 2 }]);
    expect(findSecrets("'a\"b': '$TOKEN'\u2028TOKEN=sample")).toEqual([{ kind: LITERAL_KIND, line: 2 }]);
    expect(findSecrets('# "note\u2028TOKEN=sample')).toEqual([{ kind: LITERAL_KIND, line: 2 }]);
    expect(findSecrets("TOKEN=\u2028")).toEqual([{ kind: LITERAL_KIND, line: 1 }]);
    expect(findSecrets("TOKEN=\u2029")).toEqual([{ kind: LITERAL_KIND, line: 1 }]);
    expect(findSecrets("TOKEN=\n\u200B")).toEqual([{ kind: LITERAL_KIND, line: 1 }]);
    expect(findSecrets('{"token\u2028":"$TOKEN"}\u2029TOKEN=sample')).toEqual([{ kind: LITERAL_KIND, line: 3 }]);
    expect(findSecrets('LABEL=2" fitting\u2028TOKEN=sample')).toEqual([{ kind: LITERAL_KIND, line: 2 }]);
    expect(findSecrets('foo: "unclosed\u2028TOKEN=sample')).toEqual([{ kind: LITERAL_KIND, line: 2 }]);
    expect(findSecrets('{"token":"sample\u2028"} "unclosed\u2028TOKEN=sample')).toEqual([
      { kind: LITERAL_KIND, line: 1 },
      { kind: LITERAL_KIND, line: 3 },
    ]);
    expect(findSecrets('LABEL=2 " fitting\u2028TOKEN="sample"')).toEqual([{ kind: LITERAL_KIND, line: 2 }]);
    expect(findSecrets('LABEL="unclosed\u2028TOKEN="sample"')).toEqual([{ kind: LITERAL_KIND, line: 2 }]);
    expect(findSecrets('{"label": "unclosed\u2028"token": "sample"}')).toEqual([{ kind: LITERAL_KIND, line: 2 }]);
    expect(findSecrets('"unclosed\u2028TOKEN="sample"')).toEqual([{ kind: LITERAL_KIND, line: 2 }]);
    expect(findSecrets('LABEL="ok" "unclosed\u2028TOKEN="sample"')).toEqual([{ kind: LITERAL_KIND, line: 2 }]);
    expect(findSecrets('echo "hello\u2028TOKEN="sample"')).toEqual([{ kind: LITERAL_KIND, line: 2 }]);
    expect(findSecrets('token == "a\u2028TOKEN="sample"')).toEqual([{ kind: LITERAL_KIND, line: 2 }]);
    expect(findSecrets('TOKEN=$TOKEN\u200B\u2028TOKEN=$TOKEN')).toEqual([{ kind: LITERAL_KIND, line: 1 }]);
    expect(findSecrets('{"token": "a\u2029b"}\u2028TOKEN=sample')).toEqual([
      { kind: LITERAL_KIND, line: 1 },
      { kind: LITERAL_KIND, line: 3 },
    ]);
    expect(findSecrets('{"token": "unclosed\u2028SECRET="sample"}')).toEqual([
      { kind: LITERAL_KIND, line: 1 },
      { kind: LITERAL_KIND, line: 2 },
    ]);
    expect(findSecrets('LABEL=="heading\u2028TOKEN=sample # "')).toEqual([{ kind: LITERAL_KIND, line: 2 }]);
    expect(findSecrets('LABEL =="heading\u2028TOKEN=sample # "')).toEqual([{ kind: LITERAL_KIND, line: 2 }]);
    expect(findSecrets('LABEL == "heading\u2028TOKEN=sample # "')).toEqual([{ kind: LITERAL_KIND, line: 2 }]);
    expect(findSecrets('LABEL!="heading\u2028TOKEN=sample # "')).toEqual([{ kind: LITERAL_KIND, line: 2 }]);
    expect(findSecrets('LABEL != "heading\u2028TOKEN=sample # "')).toEqual([{ kind: LITERAL_KIND, line: 2 }]);
    expect(findSecrets('LABEL!=== "heading\u2028TOKEN=sample # "')).toEqual([{ kind: LITERAL_KIND, line: 2 }]);
    expect(findSecrets('LABEL~== "heading\u2028TOKEN=sample # "')).toEqual([{ kind: LITERAL_KIND, line: 2 }]);
    expect(findSecrets('LABEL <= "heading\u2028TOKEN=sample # "')).toEqual([{ kind: LITERAL_KIND, line: 2 }]);
    expect(findSecrets('export LABEL == "heading\u2028TOKEN=sample # "')).toEqual([{ kind: LITERAL_KIND, line: 2 }]);
    expect(findSecrets('LABEL::"heading\u2028TOKEN=sample # "')).toEqual([{ kind: LITERAL_KIND, line: 2 }]);
    expect(findSecrets('LABEL+="heading\u2028TOKEN=sample # "')).toEqual([{ kind: LITERAL_KIND, line: 2 }]);
    expect(findSecrets('"heading\u2028TOKEN=sample # " == "ok"')).toEqual([{ kind: LITERAL_KIND, line: 2 }]);
    expect(findSecrets('{"label":"\\q\u2028TOKEN=sample # "}')).toEqual([{ kind: LITERAL_KIND, line: 2 }]);
    expect(findSecrets('{"label":"\u0007\u2028TOKEN=sample # "}')).toEqual([{ kind: LITERAL_KIND, line: 2 }]);
    expect(findSecrets('{"heading\u2028TOKEN=sample # ": "\\q"}')).toEqual([{ kind: LITERAL_KIND, line: 2 }]);
    expect(findSecrets('{"heading\u2028TOKEN=sample # ": not_json}')).toEqual([{ kind: LITERAL_KIND, line: 2 }]);
    expect(findSecrets('{"\\q\u2028TOKEN=sample": "ok"}')).toEqual([{ kind: LITERAL_KIND, line: 2 }]);
    expect(findSecrets('{\u200B"label":"a\u2028TOKEN=sample # "}')).toEqual([{ kind: LITERAL_KIND, line: 2 }]);
    expect(findSecrets('{\u00a0"label":"a\u2028TOKEN=sample # "}')).toEqual([{ kind: LITERAL_KIND, line: 2 }]);
    expect(findSecrets('{"label": "a\u2028TOKEN=sample # "')).toEqual([{ kind: LITERAL_KIND, line: 2 }]);
    expect(findSecrets('{"label": "a\u2028TOKEN=sample # ",}')).toEqual([{ kind: LITERAL_KIND, line: 2 }]);
    expect(findSecrets('{"label":"a\u2028TOKEN=sample # ",')).toEqual([{ kind: LITERAL_KIND, line: 2 }]);
    expect(findSecrets('{"token":"\\q\u2028TOKEN=sample # "}')).toEqual([
      { kind: LITERAL_KIND, line: 1 },
      { kind: LITERAL_KIND, line: 2 },
    ]);
    expect(findSecrets("# TOKEN=sample\u00a0\u2028NEXT=1")).toEqual([{ kind: LITERAL_KIND, line: 1 }]);
  });

  it("scans Authorization and Proxy-Authorization headers accurately", () => {
    const safe = [
      "Authorization: Bearer",
      "Authorization: Bearer $TOKEN",
      "Authorization: Bearer ${TOKEN}",
      "Authorization: Bearer {{ secrets.TOKEN }}",
      "Authorization: Basic $USER:$PASS",
      "Authorization: $AUTH",
      'Authorization: ""',
      "Authorization: null",
      "Proxy-Authorization: Bearer $PROXY_TOKEN",
      '"Authorization": "Bearer $TOKEN",',
      "Authorization:Bearer $TOKEN",
      "Proxy-Authorization:Bearer $PROXY_TOKEN",
      "Authorization:Basic $USER:$PASS",
      "Authorization:$AUTH",
      "Authorization:Bearer",
      "  Authorization:Bearer $TOKEN",
      "Authorization:Bearer\t$TOKEN",
      '{"Authorization": "Bearer $TOKEN"}',
      '{"Authorization": "Bearer $TOKEN"},',
      '{"Authorization":"Bearer $TOKEN"}',
      "Authorization: DPoP $TOKEN",
      "Authorization:DPoP $TOKEN",
      "Authorization: DPoP",
      "Authorization: Basic",
      '- {"Authorization": "Bearer $TOKEN"}',
      "Authorization: Custom+V2 $TOKEN",
      "Authorization:Custom+V2 $TOKEN",
      '- "Authorization": "\tBearer $TOKEN"',
      '{"Authorization":""}',
      "Authorization: ''",
    ];
    for (const s of safe) expect(findSecrets(s), s).toEqual([]);

    const flagged: Array<[string, string]> = [
      ["Authorization: Bearer sample", "bearer token"],
      ["Proxy-Authorization: Bearer sample", "bearer token"],
      ['"Authorization": "Bearer sample",', "bearer token"],
      ["Authorization:Bearer sample", "bearer token"],
      ["Authorization :Bearer $TOKEN", "bearer token"],
      ["\u00a0Authorization:Bearer $TOKEN", "bearer token"],
      ["Authorization: Bearer }", "bearer token"],
      ["Authorization: Bearer ,", "bearer token"],
      ["Authorization: Bearer },", "bearer token"],
      ["Authorization: 'Bearer sample\\'", "bearer token"],
      ["Authorization: 'Bearer it''s_sample'", "bearer token"],
      ["Authorization: 'Bearer it\\''s_sample'", "bearer token"],
      ['{"Authorization": "Bearer sample"}', "bearer token"],
      ['{"Authorization": "Bearer sample"},', "bearer token"],
      ['{"Authorization":"Bearer sample"}', "bearer token"],
      ['{"Authorization": "Bearer }"}', "bearer token"],
      ['{"Authorization":"\tBearer $TOKEN"}', "bearer token"],
      ['headers.Authorization = "Bearer sample"', "bearer token"],
      ['café.headers.Authorization = "Bearer sample"', "bearer token"],
      ["http.headers.Proxy-Authorization: Bearer sample", "bearer token"],
      ["# Authorization: Bearer sample\u200B", "bearer token"],
      ['# export Authorization="Bearer sample"\u200B', "bearer token"],
      ["Authorization: Basic dXNlcjpwYXNz", "Authorization header"],
      ["Authorization: Token sample", "Authorization header"],
      ["Authorization: sample", "Authorization header"],
      ["Authorization:null", "Authorization header"],
      ["Authorization://sample", "Authorization header"],
      ["Proxy-Authorization://sample", "Authorization header"],
      ["Authorization::sample", "Authorization header"],
      ["Proxy-Authorization::sample", "Authorization header"],
      ["proxy_authorization: sample", "Authorization header"],
      ["proxy_authorization:\u200B:sample", "Authorization header"],
      ["Authorization != sample\u200B", "Authorization header"],
      ['1.Authorization = "sample"', "Authorization header"],
      ['1.Authorization = "Bearer sample"', "bearer token"],
      ['0.1.Proxy-Authorization = "Bearer sample"', "bearer token"],
      ["Authorization: DPoP sample", "Authorization header"],
      ['Authorization = "Basic"', "Authorization header"],
      ['Authorization = "Bearer"', "Authorization header"],
      ["Authorization = Basic", "Authorization header"],
      ['{"Authorization": "Basic"}', "Authorization header"],
      ['Authorization: "Basic"', "Authorization header"],
      ["Authorization :: get()", "Authorization header"],
      ["Authorization: Custom+V2 sample", "Authorization header"],
      ["Authorization: # $TOKEN", "Authorization header"],
      ["Authorization: $TOKEN $OTHER", "Authorization header"],
      ["export Authorization != Bearer $TOKEN", "bearer token"],
      ['{"Authorization":" "}', "Authorization header"],
      ['{"Authorization":"\t"}', "Authorization header"],
      ['Authorization: " "', "Authorization header"],
      ["Authorization: ' '", "Authorization header"],
    ];
    for (const [s, kind] of flagged) expect(findSecrets(s), s).toEqual([{ kind, line: 1 }]);

    expect(findSecrets("Authorization:\n  Bearer $TOKEN")).toEqual([{ kind: "Authorization header", line: 1 }]);
  });

  it("leaves documented out-of-scope and deferred constructs ignored", () => {
    const outOfScope = [
      'const apiKey = "sample"',
      'let token = "sample"',
      'headers["token"] = "sample"',
      'match["token"] = "sample"',
      'global["token"] = "sample"',
      "\\u0054OKEN=secret",
      "deploy --token sample",
      "FOO=1 TOKEN=sample",
      '{"a": 1, "token": "sample"}',
      '{"token\u2028":"sample"}',
      '{"token\u2029":"sample"}',
      "-\u00a0#token: sample",
      'database."password" = "sample"',
      'database . password = "sample"',
      "- service:token: sample",
      "service,token: sample",
      'service"token: sample',
      "https://example.test/?token=abc",
    ];
    for (const s of outOfScope) expect(findSecrets(s), s).toEqual([]);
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
      "\u200B" + ":".repeat(80_000),
      "foo\u200B" + ":".repeat(80_000),
      "token" + " ".repeat(50_000) + "=sample",
      '"' + "a".repeat(50_000) + '":sample',
      "'" + "a".repeat(50_000) + "':sample",
      "#".repeat(50_000) + " token: sample\u200B",
      "- ".repeat(20_000) + "token: sample",
      '"' + "\\\\".repeat(25_000) + '":sample',
      '{"token": {' + " ".repeat(50_000) + "}}",
      'a: "' + "\u2028".repeat(20_000),
      ('a: "' + "x\u2028").repeat(10_000),
      '"' + "\u2028".repeat(20_000),
      Array(16_384).fill('"label": "ok"').join("\u2028"),
      '"' + "\u2028".repeat(10_000) + '": bad',
    ];
    for (const p of probes) {
      const t0 = performance.now();
      findSecrets(p);
      expect(performance.now() - t0, `probe len=${p.length}`).toBeLessThan(100);
    }
  });
});
