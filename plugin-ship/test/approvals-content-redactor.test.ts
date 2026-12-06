import { describe, expect, it } from "vitest";
import {
  BINARY_FILE_NOTICE,
  MAX_FILE_CONTENT_BYTES,
  OMITTED_CONTENT_NOTICE,
  redactFileContent,
  WITHHELD_PEM_NOTICE,
  WITHHELD_SECRET_FILE_NOTICE,
} from "../src/approvals/content-redactor.js";

describe("approvals full-file content redactor (PR 5B-3a)", () => {
  it("withholds secret filenames on path and previousPath across text, confusables, binary, NUL, and omitted inputs", () => {
    const cases = [
      { path: ".env", content: "SAFE_VAR=1\n" },
      { path: ".\u0435nv", content: "EXPOSED_SECRET_LINE=topSecret99\n" },
      { path: "keys/server.pem", content: "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcw\n" },
      {
        path: "docs/public.md",
        previousPath: "keys/id_rsa",
        content: "MIIE_secret_rename_content\n",
      },
      { path: "keys/server.p12", content: null, isBinary: true },
      { path: ".env.local", content: "SECRET=1\0bin" },
      { path: ".env.production", content: null },
    ];

    for (const entry of cases) {
      const res = redactFileContent(entry);
      expect(res.status).toBe("withheld_secret_file");
      expect(res.text).toBe(WITHHELD_SECRET_FILE_NOTICE);
      expect(res.redactedLines).toBe(0);
    }
  });

  it("preserves safe filenames (including ' b/' and trailing spaces) and handles binary, NUL, omitted, empty, and blank inputs", () => {
    for (const safePath of [".env b/notes.txt", ".env b/notes.txt ", "src/a b/file.ts"]) {
      const res = redactFileContent({
        path: safePath,
        previousPath: safePath === "src/a b/file.ts" ? ".env b/old.ts " : null,
        content: "safe line\n",
      });
      expect(res).toEqual({
        path: safePath,
        previousPath: safePath === "src/a b/file.ts" ? ".env b/old.ts " : null,
        status: "redacted",
        text: "safe line\n",
        redactedLines: 0,
      });
    }

    expect(
      redactFileContent({
        path: "assets/logo.png",
        content: "ignored",
        isBinary: true,
      }),
    ).toEqual({
      path: "assets/logo.png",
      previousPath: null,
      status: "binary",
      text: BINARY_FILE_NOTICE,
      redactedLines: 0,
    });

    // Unflagged NUL bytes (including NUL-obfuscated PEM markers) are safely omitted as binary
    const pemBeginNul = ["-----BEGIN", "\0", " RSA PRIVATE KEY-----"].join("");
    expect(
      redactFileContent({
        path: "notes/payload.txt",
        content: `${pemBeginNul}\nSECRET_MATERIAL\n`,
      }),
    ).toEqual({
      path: "notes/payload.txt",
      previousPath: null,
      status: "binary",
      text: BINARY_FILE_NOTICE,
      redactedLines: 0,
    });

    expect(redactFileContent({ path: "large/generated.json", content: null })).toEqual({
      path: "large/generated.json",
      previousPath: null,
      status: "omitted",
      text: OMITTED_CONTENT_NOTICE,
      redactedLines: 0,
    });

    for (const trivial of ["", "\n", "\n\n"]) {
      expect(redactFileContent({ path: "empty.txt", content: trivial })).toEqual({
        path: "empty.txt",
        previousPath: null,
        status: "redacted",
        text: trivial,
        redactedLines: 0,
      });
    }

    expect(redactFileContent({ path: "crlf-empty.txt", content: "\r\n" })).toEqual({
      path: "crlf-empty.txt",
      previousPath: null,
      status: "redacted",
      text: "\n",
      redactedLines: 0,
    });
  });

  it("maps findSecrets findings accurately across LF, CRLF, CR, U+2028/U+2029, and EOF placeholder semantics", () => {
    const ghpSecret = ["ghp_", "0123456789abcdef0123456789abcdef0123"].join("");

    // Alignment across U+2028 / U+2029 and CR+CRLF before subsequent lines
    const res = redactFileContent({
      path: "src/config.ts",
      content: [
        'const benign = "a\u2028b\u2029c";',
        "before_cr\r\rafter_cr",
        "safe_line=1",
        `GITHUB_TOKEN=${ghpSecret}`,
        "const x = 1;\u2028API_SECRET=lineSepSecret999\u2029trailing",
        "prefix\rAPI_KEY=embeddedCrSecret77",
        "finalSafeLine",
      ].join("\n") + "\n",
    });
    expect(res.status).toBe("redacted");
    expect(res.redactedLines).toBe(3);
    expect(res.text).toBe(
      [
        'const benign = "a\u2028b\u2029c";',
        "before_cr\r\rafter_cr",
        "safe_line=1",
        "[REDACTED: GitHub token]",
        "[REDACTED: literal value for a secret-named key]",
        "[REDACTED: literal value for a secret-named key]",
        "finalSafeLine",
      ].join("\n") + "\n",
    );
    expect(res.text).not.toContain("ghp_");
    expect(res.text).not.toContain("lineSepSecret999");
    expect(res.text).not.toContain("embeddedCrSecret77");

    // CRLF normalizes cleanly on every line, including \r\r\n immediately before a secret
    const crlfRes = redactFileContent({
      path: "src/crlf.env.example",
      content: "FIRST=ok\r\r\nAPI_KEY=crlfSecret888\r\n",
    });
    expect(crlfRes.status).toBe("redacted");
    expect(crlfRes.redactedLines).toBe(1);
    expect(crlfRes.text).toBe("FIRST=ok\r\n[REDACTED: literal value for a secret-named key]\n");

    // Exact secrets.ts EOF behavior: bare KEY= at EOF exempt vs KEY= followed by another line flagged
    expect(redactFileContent({ path: ".env.example", content: "API_KEY=\n" })).toEqual({
      path: ".env.example",
      previousPath: null,
      status: "redacted",
      text: "API_KEY=\n",
      redactedLines: 0,
    });
    const nonEofEmpty = redactFileContent({ path: ".env.example", content: "API_KEY=\nNEXT=1\n" });
    expect(nonEofEmpty.status).toBe("redacted");
    expect(nonEofEmpty.redactedLines).toBe(1);
    expect(nonEofEmpty.text).toBe("[REDACTED: literal value for a secret-named key]\nNEXT=1\n");

    // S1: lone surrogates do not erase word boundaries before tokens in findSecrets
    const surrogateBoundary = redactFileContent({
      path: "src/surrogate-token.ts",
      content: `x\uD800${ghpSecret}\n`,
    });
    expect(surrogateBoundary.status).toBe("redacted");
    expect(surrogateBoundary.redactedLines).toBe(1);
    expect(surrogateBoundary.text).toBe("[REDACTED: GitHub token]\n");
    expect(surrogateBoundary.text).not.toContain("ghp_");
  });

  it("redacts full-file PEM blocks (including short unpadded rows) and withholds incomplete or mismatched blocks", () => {
    const rsaBegin = ["-----BEGIN ", "RSA PRIVATE KEY-----"].join("");
    const rsaEnd = ["-----END ", "RSA PRIVATE KEY-----"].join("");
    const ecBegin = ["-----BEGIN ", "EC PRIVATE KEY-----"].join("");
    const ecEnd = ["-----END ", "EC PRIVATE KEY-----"].join("");

    // Short 12-char and 4-char unpadded base64 rows inside a balanced PEM block are redacted in full
    const shortRowFile = [
      "# app configuration",
      "const label = 'primary';",
      rsaBegin,
      "Proc-Type: 4,ENCRYPTED",
      "shortrow1234",
      "abcd",
      rsaEnd,
      "# post-key section",
      ecBegin,
      "ECKEYBODYLINE12",
      ecEnd,
    ].join("\n");
    const redactedPem = redactFileContent({ path: "notes.txt", content: shortRowFile });
    expect(redactedPem.status).toBe("redacted");
    expect(redactedPem.redactedLines).toBe(8);
    expect(redactedPem.text).toBe(
      [
        "# app configuration",
        "const label = 'primary';",
        "[REDACTED: private key block]",
        "[REDACTED: private key block]",
        "[REDACTED: private key block]",
        "[REDACTED: private key block]",
        "[REDACTED: private key block]",
        "# post-key section",
        "[REDACTED: private key block]",
        "[REDACTED: private key block]",
        "[REDACTED: private key block]",
      ].join("\n"),
    );
    expect(redactedPem.text).not.toContain("shortrow1234");
    expect(redactedPem.text).not.toContain("ECKEYBODYLINE12");

    // Single-line embedded PEM (e.g. inside JS/JSON string literal) and embedded CR/ZWS obfuscation
    const inlinePem = redactFileContent({
      path: "src/fixture.ts",
      content: `export const k = "${rsaBegin}\\ninlinePayload\\n${rsaEnd}";\n`,
    });
    expect(inlinePem.status).toBe("redacted");
    expect(inlinePem.redactedLines).toBe(1);
    expect(inlinePem.text).toBe("[REDACTED: private key block]\n");

    const crBeforeBegin = redactFileContent({
      path: "src/cr.txt",
      content: `prefix\r${rsaBegin}\nBODY_SECRET\n${rsaEnd}\nafter\n`,
    });
    expect(crBeforeBegin.status).toBe("redacted");
    expect(crBeforeBegin.redactedLines).toBe(3);
    expect(crBeforeBegin.text).toBe(
      "[REDACTED: private key block]\n[REDACTED: private key block]\n[REDACTED: private key block]\nafter\n",
    );

    // Incomplete, mismatched, nested, reversed, invisible/surrogate-obfuscated unbalanced PEMs fail closed
    const badPemContents = [
      `${rsaBegin}\nMIIE_UNCLOSED\n`,
      `MIIE_BEFORE_END\n${rsaEnd}\n`,
      `${rsaBegin}\nBODY1\n${ecEnd}\nBODY2\n`,
      `${rsaBegin}\n${ecBegin}\n${ecEnd}\n${rsaEnd}\n`,
      `${rsaEnd}${rsaBegin}\n`,
      `${rsaBegin}inlineSecret${ecEnd}\n`,
      `-----BE\u200BGIN RSA PRIVATE KEY-----\nSECRET_ZWS\n`,
      `-----BE\uD800GIN RSA PRIVATE KEY-----\nSECRET_SURROGATE\n`,
    ];
    for (const badContent of badPemContents) {
      const res = redactFileContent({ path: "pem.txt", content: badContent });
      expect(res.status).toBe("withheld_incomplete_pem");
      expect(res.text).toBe(WITHHELD_PEM_NOTICE);
      expect(res.redactedLines).toBe(0);
    }
  });

  it("enforces plain-object, Proxy, accessor, size-bound, and numeric prototype hardening", () => {
    expect(
      redactFileContent(
        Object.assign(
          { path: "README.md", content: "hello\n" },
          { sha: "deadbeef", blob_url: "https://example.invalid", additions: 1 },
        ),
      ).status,
    ).toBe("redacted");

    let proxyTraps = 0;
    const proxied = new Proxy(
      { path: "README.md", content: "hello\n" },
      {
        get(t, p, r) {
          proxyTraps += 1;
          return Reflect.get(t, p, r);
        },
        ownKeys(t) {
          proxyTraps += 1;
          return Reflect.ownKeys(t);
        },
      },
    );
    expect(() => redactFileContent(proxied)).toThrow(/plain object/u);

    let getterCalls = 0;
    const withUnusedGetter = { path: "README.md", content: "" };
    Object.defineProperty(withUnusedGetter, "blob_url", {
      enumerable: true,
      get() {
        getterCalls += 1;
        return "https://example.invalid";
      },
    });
    expect(() => redactFileContent(withUnusedGetter)).toThrow(/accessor properties/u);
    expect(proxyTraps).toBe(0);
    expect(getterCalls).toBe(0);

    // S2: oversized secret/binary/NUL files return their withholding notices without throwing,
    // while oversized plain text that reaches the scanner throws.
    const oversizedSecret = redactFileContent({
      path: ".env",
      content: "a".repeat(MAX_FILE_CONTENT_BYTES + 1),
    });
    expect(oversizedSecret).toEqual({
      path: ".env",
      previousPath: null,
      status: "withheld_secret_file",
      text: WITHHELD_SECRET_FILE_NOTICE,
      redactedLines: 0,
    });

    const oversizedFlaggedBinary = redactFileContent({
      path: "assets/large.bin",
      content: "a".repeat(MAX_FILE_CONTENT_BYTES + 1),
      isBinary: true,
    });
    expect(oversizedFlaggedBinary).toEqual({
      path: "assets/large.bin",
      previousPath: null,
      status: "binary",
      text: BINARY_FILE_NOTICE,
      redactedLines: 0,
    });

    const oversizedNulBinary = redactFileContent({
      path: "notes/large.dat",
      content: `${"a".repeat(MAX_FILE_CONTENT_BYTES)}\0`,
    });
    expect(oversizedNulBinary).toEqual({
      path: "notes/large.dat",
      previousPath: null,
      status: "binary",
      text: BINARY_FILE_NOTICE,
      redactedLines: 0,
    });

    expect(() =>
      redactFileContent({
        path: "big.txt",
        content: "a".repeat(MAX_FILE_CONTENT_BYTES + 1),
      }),
    ).toThrow(/maximum byte limit/u);

    const targets: Array<[Record<PropertyKey, unknown>, string, PropertyDescriptor]> = [
      [
        Array.prototype as unknown as Record<PropertyKey, unknown>,
        "0",
        { configurable: true, enumerable: false, get: () => "poison", set: () => undefined },
      ],
      [
        Object.prototype as Record<PropertyKey, unknown>,
        "0",
        { configurable: true, enumerable: false, get: () => "poison", set: () => undefined },
      ],
      [
        Object.prototype as Record<PropertyKey, unknown>,
        "1",
        { configurable: true, enumerable: false, writable: true, value: "poison" },
      ],
    ];
    for (const [proto, slot, desc] of targets) {
      const had = Object.hasOwn(proto, slot);
      const prev = Object.getOwnPropertyDescriptor(proto, slot);
      try {
        Object.defineProperty(proto, slot, desc);
        expect(() =>
          redactFileContent({ path: "a.ts", content: "API_KEY=secret\n" }),
        ).toThrow(/prototype/u);
      } finally {
        if (had && prev) {
          Object.defineProperty(proto, slot, prev);
        } else {
          delete proto[slot];
        }
      }
    }

    // S3: inherited numeric property injected via altered Array.prototype prototype chain fails closed with 0 setter calls
    const origArrayProto = Object.getPrototypeOf(Array.prototype);
    let inheritedSetterCalls = 0;
    const injectedProto = Object.create(origArrayProto) as Record<PropertyKey, unknown>;
    Object.defineProperty(injectedProto, "0", {
      configurable: true,
      enumerable: false,
      get() {
        return "poison";
      },
      set() {
        inheritedSetterCalls += 1;
      },
    });
    try {
      Object.setPrototypeOf(Array.prototype, injectedProto);
      expect(() =>
        redactFileContent({ path: "a.ts", content: "API_KEY=secret\n" }),
      ).toThrow(/prototype/u);
    } finally {
      Object.setPrototypeOf(Array.prototype, origArrayProto);
    }
    expect(inheritedSetterCalls).toBe(0);
  });
});
