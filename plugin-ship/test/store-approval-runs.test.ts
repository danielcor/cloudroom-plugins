import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { MIGRATIONS } from "../src/db.js";
import {
  ApprovalRunStore,
  type CachedClassifierEntry,
  type InsertApprovalRunInput,
} from "../src/store/approval-runs.js";

const SHA1_A = "a".repeat(40);
const SHA1_B = "b".repeat(40);
const SHA256_A = "c".repeat(64);
const SHA256_B = "d".repeat(64);
const CLS_SHA_A = "1".repeat(40);
const CLS_SHA_B = "2".repeat(64);
const CLS_SHA_HEX = "ab".repeat(20);

const CORRUPT_VERDICT_JSON = JSON.stringify({
  verdict: "request_changes",
  requiredSeats: 1,
  matchedRuleIds: [],
  classifierErrors: ["Corrupt approval_runs record."],
});

const openDbs: Database.Database[] = [];

afterEach(() => {
  for (const db of openDbs.splice(0)) {
    db.close();
  }
});

function createDb(encoding?: "UTF-8" | "UTF-16le" | "UTF-16be"): Database.Database {
  const db = new Database(":memory:");
  openDbs.push(db);
  if (encoding) {
    db.pragma(`encoding = "${encoding}"`);
  }
  for (const sql of MIGRATIONS) {
    db.exec(sql);
  }
  return db;
}

function makeCacheEntry(overrides: Partial<CachedClassifierEntry> = {}): CachedClassifierEntry {
  return {
    name: "docs-only",
    classifierSha: CLS_SHA_A,
    outcome: "yes",
    passed: true,
    reason: "Only markdown documentation changed.",
    evaluatedAt: 1000,
    ...overrides,
  };
}

function makeRunInput(overrides: Partial<InsertApprovalRunInput> = {}): InsertApprovalRunInput {
  return {
    id: "apr_1",
    repo: "acme/demo",
    prNumber: 7,
    headSha: SHA1_A,
    policySha: SHA256_A,
    mode: "enforce",
    verdictJson: JSON.stringify({
      verdict: "approve",
      requiredSeats: 0,
      matchedRuleIds: ["docs-only"],
      classifierErrors: [],
    }),
    classifierCacheJson: "{}",
    statusPosted: true,
    reviewPosted: true,
    createdAt: 1000,
    ...overrides,
  };
}

function insertRawRow(
  db: Database.Database,
  cols: {
    id: unknown;
    repo: unknown;
    prNumber: unknown;
    headSha: unknown;
    policySha: unknown;
    mode: unknown;
    verdictJson: unknown;
    classifierCacheJson: unknown;
    statusPosted: unknown;
    reviewPosted: unknown;
    createdAt: unknown;
  },
): void {
  db.prepare(
    `INSERT INTO approval_runs (
      id, repo, pr_number, head_sha, policy_sha, mode, verdict_json,
      classifier_cache_json, status_posted, review_posted, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    cols.id,
    cols.repo,
    cols.prNumber,
    cols.headSha,
    cols.policySha,
    cols.mode,
    cols.verdictJson,
    cols.classifierCacheJson,
    cols.statusPosted,
    cols.reviewPosted,
    cols.createdAt,
  );
}

function encodeDbText(value: string, encoding: "UTF-8" | "UTF-16le" | "UTF-16be"): Buffer {
  if (encoding === "UTF-8") return Buffer.from(value, "utf8");
  const le = Buffer.from(value, "utf16le");
  return encoding === "UTF-16be" ? le.swap16() : le;
}

describe("ApprovalRunStore", () => {
  it("inserts, fetches, and normalizes 40/64-hex SHAs, repo slugs, and minimal or optional inputs", () => {
    const db = createDb();
    const store = new ApprovalRunStore(db);

    const cacheEntry = makeCacheEntry({ classifierSha: CLS_SHA_HEX });
    const minimalInserted = store.insertApprovalRun({
      id: "apr_min",
      repo: "  ACME/Demo.Repo  ",
      prNumber: 42,
      headSha: SHA1_A.toUpperCase(),
      policySha: SHA256_A.toUpperCase(),
      mode: "observe",
      verdictJson: JSON.stringify({ verdict: "approve" }),
      createdAt: 100,
    });

    expect(minimalInserted).toEqual({
      id: "apr_min",
      repo: "acme/demo.repo",
      prNumber: 42,
      headSha: SHA1_A,
      policySha: SHA256_A,
      mode: "observe",
      verdictJson: JSON.stringify({ verdict: "approve" }),
      classifierCacheJson: "{}",
      statusPosted: false,
      reviewPosted: false,
      createdAt: 100,
    });
    expect(store.getApprovalRun("apr_min")).toEqual(minimalInserted);
    expect(store.getApprovalRun("missing_id")).toBeNull();

    const upperHexKey = CLS_SHA_HEX.toUpperCase();
    const cacheJson = JSON.stringify({
      [upperHexKey]: makeCacheEntry({ classifierSha: upperHexKey }),
    });
    const canonicalCacheJson = JSON.stringify({ [upperHexKey]: cacheEntry });
    const fullInserted = store.insertApprovalRun(
      makeRunInput({
        id: "apr_full",
        repo: "OWNER/K",
        prNumber: 9,
        headSha: SHA256_B,
        policySha: SHA1_B,
        mode: "off",
        classifierCacheJson: cacheJson,
        statusPosted: 1,
        reviewPosted: 0,
        createdAt: 200,
      }),
    );

    expect(fullInserted).toEqual({
      id: "apr_full",
      repo: "owner/k",
      prNumber: 9,
      headSha: SHA256_B,
      policySha: SHA1_B,
      mode: "off",
      verdictJson: makeRunInput().verdictJson,
      classifierCacheJson: canonicalCacheJson,
      statusPosted: true,
      reviewPosted: false,
      createdAt: 200,
    });
    expect(store.getApprovalRun("apr_full")).toEqual(fullInserted);
    expect(JSON.parse(fullInserted.classifierCacheJson)[upperHexKey]).toEqual(cacheEntry);
    expect(store.getCachedClassifierResult("owner/k", 9, SHA256_B, upperHexKey)).toEqual(
      cacheEntry,
    );
    expect(store.getCachedClassifierResult("owner/k", 9, SHA256_B, CLS_SHA_HEX)).toEqual(
      cacheEntry,
    );

    // Default createdAt when omitted
    const defaulted = store.insertApprovalRun({
      id: "apr_default_ts",
      repo: "acme/demo",
      prNumber: 1,
      headSha: SHA1_A,
      policySha: SHA1_B,
      mode: "enforce",
      verdictJson: JSON.stringify({ verdict: "comment", classifierErrors: ["timeout"] }),
    });
    expect(Number.isSafeInteger(defaulted.createdAt)).toBe(true);
    expect(defaulted.createdAt).toBeGreaterThan(0);
  });

  it("filters listApprovalRuns, reads mixed-case legacy rows, clamps limits, and breaks ties by rowid DESC", () => {
    const db = createDb();
    const store = new ApprovalRunStore(db);

    // Legacy direct row with uppercase ASCII repo/head/policy SHAs
    insertRawRow(db, {
      id: "apr_legacy",
      repo: "ACME/Demo",
      prNumber: 7,
      headSha: SHA1_A.toUpperCase(),
      policySha: SHA256_A.toUpperCase(),
      mode: "enforce",
      verdictJson: JSON.stringify({ verdict: "comment", requiredSeats: 1 }),
      classifierCacheJson: "{}",
      statusPosted: 1,
      reviewPosted: 0,
      createdAt: 1000,
    });

    store.insertApprovalRun(makeRunInput({ id: "apr_tie_1", createdAt: 1000 }));
    store.insertApprovalRun(makeRunInput({ id: "apr_tie_2", createdAt: 1000 }));
    store.insertApprovalRun(
      makeRunInput({
        id: "apr_other_sha",
        repo: "acme/demo",
        prNumber: 7,
        headSha: SHA1_B,
        createdAt: 2000,
      }),
    );
    store.insertApprovalRun(
      makeRunInput({
        id: "apr_other_repo",
        repo: "owner/k",
        prNumber: 7,
        headSha: SHA1_A,
        createdAt: 3000,
      }),
    );

    expect(store.listApprovalRuns({ repo: "Acme/Demo" }).map((r) => r.id)).toEqual([
      "apr_other_sha",
      "apr_tie_2",
      "apr_tie_1",
      "apr_legacy",
    ]);
    expect(
      store.listApprovalRuns({ repo: "Acme/Demo", prNumber: 7, headSha: SHA1_A }).map((r) => r.id),
    ).toEqual(["apr_tie_2", "apr_tie_1", "apr_legacy"]);
    expect(store.listApprovalRuns({ prNumber: 7, headSha: SHA1_A }).map((r) => r.id)).toEqual([
      "apr_other_repo",
      "apr_tie_2",
      "apr_tie_1",
      "apr_legacy",
    ]);
    expect(store.listApprovalRuns({ repo: "OWNER/K" }).map((r) => r.id)).toEqual([
      "apr_other_repo",
    ]);

    // Legacy row was normalized cleanly on decode
    const legacy = store.getApprovalRun("apr_legacy");
    expect(legacy?.repo).toBe("acme/demo");
    expect(legacy?.headSha).toBe(SHA1_A);
    expect(legacy?.policySha).toBe(SHA256_A);

    // getLatestApprovalRun with and without headSha
    expect(store.getLatestApprovalRun("acme/demo", 7)?.id).toBe("apr_other_sha");
    expect(store.getLatestApprovalRun("acme/demo", 7, SHA1_A)?.id).toBe("apr_tie_2");
    expect(store.getLatestApprovalRun("acme/demo", 7, SHA256_A)).toBeNull();
  });

  it("enforces default limit 50, max limit 200, and lower bound 1 across 205 rows", () => {
    const db = createDb();
    const store = new ApprovalRunStore(db);

    for (let i = 1; i <= 205; i += 1) {
      store.insertApprovalRun(
        makeRunInput({
          id: `apr_${i}`,
          createdAt: i,
        }),
      );
    }

    const defaultRows = store.listApprovalRuns();
    expect(defaultRows).toHaveLength(50);
    expect(defaultRows[0].id).toBe("apr_205");
    expect(defaultRows[49].id).toBe("apr_156");

    const cappedRows = store.listApprovalRuns({ limit: 500 });
    expect(cappedRows).toHaveLength(200);
    expect(cappedRows[0].id).toBe("apr_205");
    expect(cappedRows[199].id).toBe("apr_6");

    expect(store.listApprovalRuns({ limit: 0 })).toHaveLength(1);
    expect(store.listApprovalRuns({ limit: -10 })).toHaveLength(1);
    expect(() => store.listApprovalRuns({ limit: Number.NaN })).toThrow();
    expect(() => store.listApprovalRuns({ limit: 1.5 })).toThrow();
  });

  it("rejects Kelvin-sign repo filters while matching ASCII OWNER/K", () => {
    const db = createDb();
    const store = new ApprovalRunStore(db);
    store.insertApprovalRun(makeRunInput({ id: "apr_k", repo: "OWNER/k" }));

    expect(store.listApprovalRuns({ repo: "owner/k" }).map((r) => r.id)).toEqual(["apr_k"]);
    expect(() => store.insertApprovalRun(makeRunInput({ id: "apr_kelvin", repo: "owner/\u212A" }))).toThrow();
    expect(() => store.listApprovalRuns({ repo: "owner/\u212A" })).toThrow();
    expect(() => store.getLatestApprovalRun("owner/\u212A", 7)).toThrow();
    expect(() => store.getCachedClassifierResult("owner/\u212A", 7, SHA1_A, CLS_SHA_A)).toThrow();
  });

  it("rejects invalid writes including bad fields, approve+classifierErrors, reserved JSON keys, and duplicate/BLOB IDs", () => {
    const db = createDb();
    const store = new ApprovalRunStore(db);
    store.insertApprovalRun(makeRunInput({ id: "apr_dup" }));

    // Existing orphan BLOB primary key with same bytes blocks insertApprovalRun reuse
    insertRawRow(db, {
      id: Buffer.from("apr_blob_pk", "utf8"),
      repo: "acme/demo",
      prNumber: 7,
      headSha: SHA1_A,
      policySha: SHA256_A,
      mode: "enforce",
      verdictJson: JSON.stringify({ verdict: "approve" }),
      classifierCacheJson: "{}",
      statusPosted: 1,
      reviewPosted: 1,
      createdAt: 1000,
    });

    const invalidCases: Array<[string, () => unknown]> = [
      ["non-object run", () => store.insertApprovalRun(null as never)],
      ["empty id", () => store.insertApprovalRun(makeRunInput({ id: "" }))],
      ["padded id", () => store.insertApprovalRun(makeRunInput({ id: " apr_x " }))],
      ["whitespace in id", () => store.insertApprovalRun(makeRunInput({ id: "apr x" }))],
      ["control in id", () => store.insertApprovalRun(makeRunInput({ id: "apr\n1" }))],
      ["lone surrogate in id", () => store.insertApprovalRun(makeRunInput({ id: "apr_\ud800" }))],
      ["oversized id", () => store.insertApprovalRun(makeRunInput({ id: "x".repeat(257) }))],
      ["duplicate id", () => store.insertApprovalRun(makeRunInput({ id: "apr_dup" }))],
      ["BLOB pk id collision", () => store.insertApprovalRun(makeRunInput({ id: "apr_blob_pk" }))],
      ["invalid repo", () => store.insertApprovalRun(makeRunInput({ id: "apr_bad_repo", repo: "not-a-repo" }))],
      ["zero prNumber", () => store.insertApprovalRun(makeRunInput({ id: "apr_pr0", prNumber: 0 }))],
      ["float prNumber", () => store.insertApprovalRun(makeRunInput({ id: "apr_prf", prNumber: 1.5 }))],
      ["short headSha", () => store.insertApprovalRun(makeRunInput({ id: "apr_h1", headSha: "deadbeef" }))],
      ["non-hex headSha", () => store.insertApprovalRun(makeRunInput({ id: "apr_h2", headSha: "g".repeat(40) }))],
      ["bad length policySha", () => store.insertApprovalRun(makeRunInput({ id: "apr_p1", policySha: "a".repeat(41) }))],
      ["invalid mode", () => store.insertApprovalRun(makeRunInput({ id: "apr_m", mode: "strict" as never }))],
      ["malformed verdictJson", () => store.insertApprovalRun(makeRunInput({ id: "apr_vj1", verdictJson: "{bad" }))],
      [
        "verdict approve with classifierErrors",
        () =>
          store.insertApprovalRun(
            makeRunInput({
              id: "apr_vj2",
              verdictJson: JSON.stringify({ verdict: "approve", classifierErrors: ["timeout"] }),
            }),
          ),
      ],
      [
        "verdictJson reserved __proto__ key",
        () =>
          store.insertApprovalRun(
            makeRunInput({
              id: "apr_vj3",
              verdictJson: '{"verdict":"approve","__proto__":{"x":1}}',
            }),
          ),
      ],
      [
        "verdictJson unknown key",
        () =>
          store.insertApprovalRun(
            makeRunInput({
              id: "apr_vj4",
              verdictJson: JSON.stringify({ verdict: "approve", extra: true }),
            }),
          ),
      ],
      [
        "verdictJson negative seats",
        () =>
          store.insertApprovalRun(
            makeRunInput({
              id: "apr_vj5",
              verdictJson: JSON.stringify({ verdict: "comment", requiredSeats: -1 }),
            }),
          ),
      ],
      [
        "classifierCacheJson invalid JSON",
        () => store.insertApprovalRun(makeRunInput({ id: "apr_cc1", classifierCacheJson: "[]" })),
      ],
      [
        "classifierCacheJson reserved key",
        () =>
          store.insertApprovalRun(
            makeRunInput({
              id: "apr_cc2",
              classifierCacheJson: `{"__proto__":${JSON.stringify(makeCacheEntry())}}`,
            }),
          ),
      ],
      [
        "classifierCacheJson OID key mismatch",
        () =>
          store.insertApprovalRun(
            makeRunInput({
              id: "apr_cc3",
              classifierCacheJson: JSON.stringify({
                [CLS_SHA_B]: makeCacheEntry({ classifierSha: CLS_SHA_A }),
              }),
            }),
          ),
      ],
      [
        "classifierCacheJson duplicate classifierSha",
        () =>
          store.insertApprovalRun(
            makeRunInput({
              id: "apr_cc4",
              classifierCacheJson: JSON.stringify({
                first: makeCacheEntry({ classifierSha: CLS_SHA_A }),
                second: makeCacheEntry({ classifierSha: CLS_SHA_A }),
              }),
            }),
          ),
      ],
      [
        "classifierCacheJson ANSI control in reason",
        () =>
          store.insertApprovalRun(
            makeRunInput({
              id: "apr_cc5",
              classifierCacheJson: JSON.stringify({
                [CLS_SHA_A]: makeCacheEntry({ reason: "bad\u001b[31m" }),
              }),
            }),
          ),
      ],
      [
        "classifierCacheJson extra entry key",
        () =>
          store.insertApprovalRun(
            makeRunInput({
              id: "apr_cc6",
              classifierCacheJson: JSON.stringify({
                [CLS_SHA_A]: { ...makeCacheEntry(), extra: 1 },
              }),
            }),
          ),
      ],
      ["invalid statusPosted", () => store.insertApprovalRun(makeRunInput({ id: "apr_sp", statusPosted: 2 as never }))],
      ["invalid reviewPosted", () => store.insertApprovalRun(makeRunInput({ id: "apr_rp", reviewPosted: "1" as never }))],
      ["negative createdAt", () => store.insertApprovalRun(makeRunInput({ id: "apr_ts1", createdAt: -1 }))],
      ["float createdAt", () => store.insertApprovalRun(makeRunInput({ id: "apr_ts2", createdAt: 1.5 }))],
    ];

    for (const [label, fn] of invalidCases) {
      expect(fn, label).toThrow();
    }
  });

  it("fails closed on corrupt rows, BLOBs, NUL bytes, and invalid UTF-8 while preserving valid \\uFFFD and BOM", () => {
    const db = createDb();
    const store = new ApprovalRunStore(db);

    // Valid baseline row (older) for (acme/demo, pr 7)
    store.insertApprovalRun(
      makeRunInput({
        id: "apr_older_valid",
        createdAt: 1000,
      }),
    );

    // Newer corrupt row must win on getLatestApprovalRun and fail closed (not masked by older approve)
    insertRawRow(db, {
      id: "apr_corrupt_verdict",
      repo: "acme/demo",
      prNumber: 7,
      headSha: SHA1_A,
      policySha: SHA256_A,
      mode: "off",
      verdictJson: '{"verdict":"approve","classifierErrors":["boom"]}',
      classifierCacheJson: JSON.stringify({ [CLS_SHA_A]: makeCacheEntry() }),
      statusPosted: 1,
      reviewPosted: 1,
      createdAt: 2000,
    });

    const latestFailClosed = store.getLatestApprovalRun("acme/demo", 7);
    expect(latestFailClosed).toEqual({
      id: "apr_corrupt_verdict",
      repo: "acme/demo",
      prNumber: 7,
      headSha: SHA1_A,
      policySha: SHA256_A,
      mode: "enforce",
      verdictJson: CORRUPT_VERDICT_JSON,
      classifierCacheJson: "{}",
      statusPosted: false,
      reviewPosted: false,
      createdAt: 2000,
    });

    // BLOB repo and BLOB head_sha still surface and fail closed instead of hiding behind older rows
    insertRawRow(db, {
      id: "apr_blob_repo",
      repo: Buffer.from("acme/demo", "utf8"),
      prNumber: 8,
      headSha: Buffer.from(SHA1_A, "utf8"),
      policySha: SHA256_A,
      mode: "off",
      verdictJson: JSON.stringify({ verdict: "approve" }),
      classifierCacheJson: "{}",
      statusPosted: 1,
      reviewPosted: 1,
      createdAt: 3000,
    });
    const expectedBlobCorruptRow = {
      id: "apr_blob_repo",
      repo: "",
      headSha: "",
      mode: "enforce",
      verdictJson: CORRUPT_VERDICT_JSON,
      statusPosted: false,
      reviewPosted: false,
    };
    expect(store.listApprovalRuns({ repo: "acme/demo", prNumber: 8 })).toMatchObject([
      expectedBlobCorruptRow,
    ]);
    expect(store.listApprovalRuns({ prNumber: 8, headSha: SHA1_A })).toMatchObject([
      expectedBlobCorruptRow,
    ]);
    expect(store.getApprovalRun("apr_blob_repo")).toMatchObject(expectedBlobCorruptRow);

    // BLOB primary key is detected by getApprovalRun and fails closed
    insertRawRow(db, {
      id: Buffer.from("apr_blob_id", "utf8"),
      repo: "acme/demo",
      prNumber: 9,
      headSha: SHA1_A,
      policySha: SHA256_A,
      mode: "off",
      verdictJson: JSON.stringify({ verdict: "approve" }),
      classifierCacheJson: "{}",
      statusPosted: 1,
      reviewPosted: 1,
      createdAt: 4000,
    });
    expect(store.getApprovalRun("apr_blob_id")).toMatchObject({
      id: "",
      mode: "enforce",
      verdictJson: CORRUPT_VERDICT_JSON,
      classifierCacheJson: "{}",
      statusPosted: false,
      reviewPosted: false,
    });

    // Corrupt raw UTF-8 byte 0xff in TEXT verdict_json fails closed rather than silently decoding U+FFFD
    const prefixHex = Buffer.from('{"verdict":"request_changes","classifierErrors":["bad', "utf8").toString(
      "hex",
    );
    const suffixHex = Buffer.from('"]}', "utf8").toString("hex");
    db.prepare(
      `INSERT INTO approval_runs (
        id, repo, pr_number, head_sha, policy_sha, mode, verdict_json,
        classifier_cache_json, status_posted, review_posted, created_at
      ) VALUES ('apr_bad_utf8', 'acme/demo', 10, ?, ?, 'observe', CAST(X'${prefixHex}ff${suffixHex}' AS TEXT), '{}', 1, 1, 5000)`,
    ).run(SHA1_A, SHA256_A);
    expect(store.getApprovalRun("apr_bad_utf8")).toMatchObject({
      id: "apr_bad_utf8",
      mode: "enforce",
      verdictJson: CORRUPT_VERDICT_JSON,
      statusPosted: false,
      reviewPosted: false,
    });

    // Embedded NUL in TEXT column fails closed
    db.prepare(
      `INSERT INTO approval_runs (
        id, repo, pr_number, head_sha, policy_sha, mode, verdict_json,
        classifier_cache_json, status_posted, review_posted, created_at
      ) VALUES ('apr_nul_text', 'acme/demo', 11, ?, ?, 'observe', '{"verdict":"approve"}', ('{}' || CHAR(0)), 1, 1, 6000)`,
    ).run(SHA1_A, SHA256_A);
    expect(store.getApprovalRun("apr_nul_text")).toMatchObject({
      id: "apr_nul_text",
      mode: "enforce",
      verdictJson: CORRUPT_VERDICT_JSON,
      classifierCacheJson: "{}",
    });

    // Valid UTF-8 \uFFFD and \uFEFF BOM round-trip without false corruption
    const validUnicodeCache = JSON.stringify({
      [CLS_SHA_A]: makeCacheEntry({
        reason: "\uFEFFIntentional replacement char \uFFFD in note.\nLine 2",
      }),
    });
    const insertedUnicode = store.insertApprovalRun(
      makeRunInput({
        id: "apr_valid_utf8",
        prNumber: 12,
        classifierCacheJson: validUnicodeCache,
        createdAt: 7000,
      }),
    );
    expect(store.getApprovalRun("apr_valid_utf8")).toEqual(insertedUnicode);
    expect(store.getCachedClassifierResult("acme/demo", 12, SHA1_A, CLS_SHA_A)?.reason).toBe(
      "\uFEFFIntentional replacement char \uFFFD in note.\nLine 2",
    );
  });

  it.each(["UTF-16le", "UTF-16be"] as const)(
    "supports valid %s SQLite databases and fails closed on corrupt surrogate bytes",
    (encoding) => {
      const db = createDb(encoding);
      const store = new ApprovalRunStore(db);

      const cacheJson = JSON.stringify({
        [CLS_SHA_A]: makeCacheEntry({
          reason: "\uFEFFVerified in UTF-16 👍 \uFFFD",
        }),
      });
      const inserted = store.insertApprovalRun(
        makeRunInput({
          id: "apr_utf16_ok",
          repo: "acme/utf16",
          prNumber: 5,
          classifierCacheJson: cacheJson,
          createdAt: 100,
        }),
      );
      expect(store.getApprovalRun("apr_utf16_ok")).toEqual(inserted);
      expect(store.getCachedClassifierResult("acme/utf16", 5, SHA1_A, CLS_SHA_A)?.reason).toBe(
        "\uFEFFVerified in UTF-16 👍 \uFFFD",
      );

      // Inject unpaired UTF-16 high surrogate bytes (LE: 0x00 0xD8, BE: 0xD8 0x00)
      const surrogateHex = encoding === "UTF-16le" ? "00d8" : "d800";
      const prefixHex = Buffer.from(
        '{"verdict":"comment","classifierErrors":["',
        encoding === "UTF-16le" ? "utf16le" : "utf8",
      );
      const prefixUtf16 =
        encoding === "UTF-16be"
          ? Buffer.from('{"verdict":"comment","classifierErrors":["', "utf16le").swap16().toString("hex")
          : prefixHex.toString("hex");
      const suffixUtf16 =
        encoding === "UTF-16be"
          ? Buffer.from('"]}', "utf16le").swap16().toString("hex")
          : Buffer.from('"]}', "utf16le").toString("hex");

      db.prepare(
        `INSERT INTO approval_runs (
          id, repo, pr_number, head_sha, policy_sha, mode, verdict_json,
          classifier_cache_json, status_posted, review_posted, created_at
        ) VALUES ('apr_utf16_bad', 'acme/utf16', 6, ?, ?, 'off', CAST(X'${prefixUtf16}${surrogateHex}${suffixUtf16}' AS TEXT), '{}', 1, 1, 200)`,
      ).run(SHA1_A, SHA256_A);

      expect(store.getApprovalRun("apr_utf16_bad")).toMatchObject({
        id: "apr_utf16_bad",
        mode: "enforce",
        verdictJson: CORRUPT_VERDICT_JSON,
        statusPosted: false,
        reviewPosted: false,
      });

      // S1 in UTF-16: native-encoding BLOB repo/headSha shadows older approve and fails closed, while UTF-8 BLOB does not cross-match
      store.insertApprovalRun(
        makeRunInput({
          id: "apr_utf16_older_approve",
          repo: "acme/utf16-blob",
          prNumber: 77,
          headSha: SHA1_A,
          createdAt: 1000,
        }),
      );
      insertRawRow(db, {
        id: "apr_utf16_utf8_blob",
        repo: Buffer.from("acme/utf16-blob", "utf8"),
        prNumber: 77,
        headSha: Buffer.from(SHA1_A, "utf8"),
        policySha: SHA256_A,
        mode: "off",
        verdictJson: JSON.stringify({ verdict: "approve" }),
        classifierCacheJson: "{}",
        statusPosted: 1,
        reviewPosted: 1,
        createdAt: 1500,
      });
      expect(store.getLatestApprovalRun("acme/utf16-blob", 77, SHA1_A)?.id).toBe(
        "apr_utf16_older_approve",
      );

      insertRawRow(db, {
        id: "apr_utf16_native_blob",
        repo: encodeDbText("ACME/Utf16-Blob", encoding),
        prNumber: 77,
        headSha: encodeDbText(SHA1_A.toUpperCase(), encoding),
        policySha: SHA256_A,
        mode: "off",
        verdictJson: JSON.stringify({ verdict: "approve" }),
        classifierCacheJson: "{}",
        statusPosted: 1,
        reviewPosted: 1,
        createdAt: 2000,
      });
      expect(store.getLatestApprovalRun("acme/utf16-blob", 77, SHA1_A)).toMatchObject({
        id: "apr_utf16_native_blob",
        repo: "",
        headSha: "",
        mode: "enforce",
        verdictJson: CORRUPT_VERDICT_JSON,
        statusPosted: false,
        reviewPosted: false,
      });
    },
  );

  it("returns newest valid cached classifier result and skips corrupt rows", () => {
    const db = createDb();
    const store = new ApprovalRunStore(db);

    const oldEntry = makeCacheEntry({ outcome: "no", passed: false, reason: "stale", evaluatedAt: 100 });
    const newEntry = makeCacheEntry({
      classifierSha: CLS_SHA_A.toUpperCase(),
      outcome: "yes",
      passed: true,
      reason: "fresh hit",
      evaluatedAt: 200,
    });

    // Older valid run with old entry
    store.insertApprovalRun(
      makeRunInput({
        id: "apr_cache_1",
        classifierCacheJson: JSON.stringify({ [CLS_SHA_A]: oldEntry }),
        createdAt: 1000,
      }),
    );

    // Newer valid run with updated cache entry (mixed-case key/sha legacy-safe)
    store.insertApprovalRun(
      makeRunInput({
        id: "apr_cache_2",
        classifierCacheJson: JSON.stringify({ "alias-key": newEntry }),
        createdAt: 2000,
      }),
    );

    // Even newer run with empty cache still lets lookup find apr_cache_2
    store.insertApprovalRun(
      makeRunInput({
        id: "apr_cache_3_empty",
        classifierCacheJson: "{}",
        createdAt: 3000,
      }),
    );

    // Newest row is corrupt -> must be skipped, never serving its poisoned cache
    insertRawRow(db, {
      id: "apr_cache_4_corrupt",
      repo: "acme/demo",
      prNumber: 7,
      headSha: SHA1_A,
      policySha: SHA256_A,
      mode: "invalid_mode",
      verdictJson: JSON.stringify({ verdict: "approve" }),
      classifierCacheJson: JSON.stringify({
        [CLS_SHA_A]: makeCacheEntry({ reason: "poisoned from corrupt row", evaluatedAt: 9999 }),
      }),
      statusPosted: 1,
      reviewPosted: 1,
      createdAt: 4000,
    });

    expect(store.getCachedClassifierResult("Acme/Demo", 7, SHA1_A.toUpperCase(), CLS_SHA_A)).toEqual({
      ...newEntry,
      classifierSha: CLS_SHA_A,
    });

    // Different headSha or unknown classifierSha returns null
    expect(store.getCachedClassifierResult("acme/demo", 7, SHA1_B, CLS_SHA_A)).toBeNull();
    expect(store.getCachedClassifierResult("acme/demo", 7, SHA1_A, CLS_SHA_B)).toBeNull();

    // Corrupt-only PR returns null instead of serving untrusted cache
    insertRawRow(db, {
      id: "apr_cache_only_corrupt",
      repo: "acme/demo",
      prNumber: 99,
      headSha: SHA1_A,
      policySha: SHA256_A,
      mode: "enforce",
      verdictJson: "{not-json",
      classifierCacheJson: JSON.stringify({ [CLS_SHA_A]: makeCacheEntry() }),
      statusPosted: 0,
      reviewPosted: 0,
      createdAt: 5000,
    });
    expect(store.getCachedClassifierResult("acme/demo", 99, SHA1_A, CLS_SHA_A)).toBeNull();

    // Invalid query args fail closed by throwing
    expect(() => store.getCachedClassifierResult("acme/demo", 0, SHA1_A, CLS_SHA_A)).toThrow();
    expect(() => store.getCachedClassifierResult("acme/demo", 7, "bad-sha", CLS_SHA_A)).toThrow();
    expect(() => store.getCachedClassifierResult("acme/demo", 7, SHA1_A, "bad-sha")).toThrow();
  });

  it("fails closed in getLatestApprovalRun when newer row stores repo or headSha as BLOB (S1)", () => {
    const db = createDb();
    const store = new ApprovalRunStore(db);

    store.insertApprovalRun(makeRunInput({ id: "apr_s1_repo_ok", prNumber: 7, createdAt: 1000 }));
    insertRawRow(db, {
      id: "apr_s1_repo_blob",
      repo: Buffer.from("ACME/Demo", "utf8"),
      prNumber: 7,
      headSha: SHA1_A,
      policySha: SHA256_A,
      mode: "off",
      verdictJson: JSON.stringify({ verdict: "approve" }),
      classifierCacheJson: "{}",
      statusPosted: 1,
      reviewPosted: 1,
      createdAt: 2000,
    });
    expect(store.getLatestApprovalRun("acme/demo", 7)).toMatchObject({
      id: "apr_s1_repo_blob",
      repo: "",
      mode: "enforce",
      verdictJson: CORRUPT_VERDICT_JSON,
      statusPosted: false,
      reviewPosted: false,
    });

    store.insertApprovalRun(makeRunInput({ id: "apr_s1_sha_ok", prNumber: 8, createdAt: 1000 }));
    insertRawRow(db, {
      id: "apr_s1_sha_blob",
      repo: "acme/demo",
      prNumber: 8,
      headSha: Buffer.from(SHA1_A.toUpperCase(), "utf8"),
      policySha: SHA256_A,
      mode: "off",
      verdictJson: JSON.stringify({ verdict: "approve" }),
      classifierCacheJson: "{}",
      statusPosted: 1,
      reviewPosted: 1,
      createdAt: 2000,
    });
    expect(store.getLatestApprovalRun("acme/demo", 8, SHA1_A)).toMatchObject({
      id: "apr_s1_sha_blob",
      headSha: "",
      mode: "enforce",
      verdictJson: CORRUPT_VERDICT_JSON,
      statusPosted: false,
      reviewPosted: false,
    });
  });

  it("rejects duplicate JSON keys, stores canonical reserialized JSON, and fails closed on corrupt duplicate-key rows (S2)", () => {
    const db = createDb();
    const store = new ApprovalRunStore(db);

    const dupVerdictLiteral =
      '{"verdict":"approve","verdict":"request_changes","classifierErrors":["timeout"]}';
    const dupVerdictEscaped = '{"verdict":"approve","\\u0076erdict":"request_changes"}';
    const dupCacheTop = `{"alias":${JSON.stringify(makeCacheEntry())},"alias":${JSON.stringify(
      makeCacheEntry({ classifierSha: CLS_SHA_B }),
    )}}`;
    const dupCacheNested =
      `{"${CLS_SHA_A}":{"name":"docs-only","classifierSha":"${CLS_SHA_A}",` +
      `"outcome":"yes","passed":false,"passed":true,"reason":"ok","evaluatedAt":1}}`;

    expect(() =>
      store.insertApprovalRun(makeRunInput({ id: "apr_dup_v1", verdictJson: dupVerdictLiteral })),
    ).toThrow();
    expect(() =>
      store.insertApprovalRun(makeRunInput({ id: "apr_dup_v2", verdictJson: dupVerdictEscaped })),
    ).toThrow();
    expect(() =>
      store.insertApprovalRun(makeRunInput({ id: "apr_dup_c1", classifierCacheJson: dupCacheTop })),
    ).toThrow();
    expect(() =>
      store.insertApprovalRun(
        makeRunInput({ id: "apr_dup_c2", classifierCacheJson: dupCacheNested }),
      ),
    ).toThrow();

    // Whitespace-padded valid JSON is canonicalized on insert while preserving validated cache keys (S2/S5)
    const upperHexKey = CLS_SHA_HEX.toUpperCase();
    const expectedCanonicalCache = JSON.stringify({
      [upperHexKey]: makeCacheEntry({ classifierSha: CLS_SHA_HEX }),
    });
    const spacedVerdict = '{\n  "verdict": "approve",\n  "requiredSeats": -0\n}';
    const inserted = store.insertApprovalRun(
      makeRunInput({
        id: "apr_canonical_json",
        verdictJson: spacedVerdict,
        classifierCacheJson: `{\n  "${upperHexKey}": ${JSON.stringify(makeCacheEntry({ classifierSha: upperHexKey }))}\n}`,
      }),
    );
    expect(inserted.verdictJson).toBe('{"verdict":"approve","requiredSeats":0}');
    expect(inserted.classifierCacheJson).toBe(expectedCanonicalCache);
    expect(JSON.parse(inserted.classifierCacheJson)[upperHexKey]).toEqual(
      makeCacheEntry({ classifierSha: CLS_SHA_HEX }),
    );
    const dbRaw = db
      .prepare(
        "SELECT verdict_json, json_extract(verdict_json, '$.verdict') AS sql_verdict, classifier_cache_json FROM approval_runs WHERE id = ?",
      )
      .get("apr_canonical_json") as {
      verdict_json: string;
      sql_verdict: string;
      classifier_cache_json: string;
    };
    expect(dbRaw.verdict_json).toBe('{"verdict":"approve","requiredSeats":0}');
    expect(dbRaw.sql_verdict).toBe("approve");
    expect(dbRaw.classifier_cache_json).toBe(expectedCanonicalCache);

    // Externally injected duplicate-key rows fail closed on read and are skipped for cache lookups
    insertRawRow(db, {
      id: "apr_raw_dup_verdict",
      repo: "acme/s2",
      prNumber: 1,
      headSha: SHA1_A,
      policySha: SHA256_A,
      mode: "off",
      verdictJson: dupVerdictLiteral,
      classifierCacheJson: JSON.stringify({ [CLS_SHA_A]: makeCacheEntry() }),
      statusPosted: 1,
      reviewPosted: 1,
      createdAt: 1000,
    });
    expect(store.getApprovalRun("apr_raw_dup_verdict")).toMatchObject({
      mode: "enforce",
      verdictJson: CORRUPT_VERDICT_JSON,
      classifierCacheJson: "{}",
      statusPosted: false,
      reviewPosted: false,
    });
    expect(store.getCachedClassifierResult("acme/s2", 1, SHA1_A, CLS_SHA_A)).toBeNull();

    insertRawRow(db, {
      id: "apr_raw_dup_cache",
      repo: "acme/s2",
      prNumber: 2,
      headSha: SHA1_A,
      policySha: SHA256_A,
      mode: "enforce",
      verdictJson: '{"verdict":"approve"}',
      classifierCacheJson: dupCacheNested,
      statusPosted: 1,
      reviewPosted: 1,
      createdAt: 1000,
    });
    expect(store.getApprovalRun("apr_raw_dup_cache")).toMatchObject({
      mode: "enforce",
      verdictJson: CORRUPT_VERDICT_JSON,
      classifierCacheJson: "{}",
      statusPosted: false,
      reviewPosted: false,
    });
    expect(store.getCachedClassifierResult("acme/s2", 2, SHA1_A, CLS_SHA_A)).toBeNull();
  });

  it("finds older cached classifier entries behind more than 20 empty-cache runs and prefers newest hit (S3)", () => {
    const db = createDb();
    const store = new ApprovalRunStore(db);

    const oldestHit = makeCacheEntry({ reason: "run-1 hit", evaluatedAt: 10 });
    store.insertApprovalRun(
      makeRunInput({
        id: "apr_s3_1",
        repo: "acme/s3",
        prNumber: 5,
        classifierCacheJson: JSON.stringify({ [CLS_SHA_A]: oldestHit }),
        createdAt: 1,
      }),
    );

    for (let i = 2; i <= 26; i += 1) {
      store.insertApprovalRun(
        makeRunInput({
          id: `apr_s3_${i}`,
          repo: "acme/s3",
          prNumber: 5,
          classifierCacheJson: "{}",
          createdAt: i,
        }),
      );
    }

    expect(store.getCachedClassifierResult("acme/s3", 5, SHA1_A, CLS_SHA_A)).toEqual(oldestHit);

    const middleHit = makeCacheEntry({ reason: "run-15 hit", evaluatedAt: 150 });
    store.insertApprovalRun(
      makeRunInput({
        id: "apr_s3_15b",
        repo: "acme/s3",
        prNumber: 5,
        classifierCacheJson: JSON.stringify({ [CLS_SHA_A]: middleHit }),
        createdAt: 15,
      }),
    );
    expect(store.getCachedClassifierResult("acme/s3", 5, SHA1_A, CLS_SHA_A)).toEqual(middleHit);
  });

  it("compares BLOB IDs only in database encoding so UTF-8 'AB' BLOB does not collide with TEXT 'AB' in UTF-16le (S4)", () => {
    const db = createDb("UTF-16le");
    const store = new ApprovalRunStore(db);

    // 0x41 0x42 ("AB" in UTF-8) decodes as UTF-16LE code unit U+4241 ("䉁") in a UTF-16le database
    insertRawRow(db, {
      id: Buffer.from("AB", "utf8"),
      repo: "acme/other",
      prNumber: 99,
      headSha: SHA1_A,
      policySha: SHA256_A,
      mode: "off",
      verdictJson: JSON.stringify({ verdict: "approve" }),
      classifierCacheJson: "{}",
      statusPosted: 1,
      reviewPosted: 1,
      createdAt: 1000,
    });

    const abInserted = store.insertApprovalRun(
      makeRunInput({
        id: "AB",
        repo: "acme/ab",
        prNumber: 1,
        createdAt: 2000,
      }),
    );
    expect(store.getApprovalRun("AB")).toEqual(abInserted);

    expect(store.getApprovalRun("䉁")).toMatchObject({
      id: "",
      repo: "acme/other",
      prNumber: 99,
      mode: "enforce",
      verdictJson: CORRUPT_VERDICT_JSON,
      statusPosted: false,
      reviewPosted: false,
    });
    expect(() => store.insertApprovalRun(makeRunInput({ id: "䉁" }))).toThrow();
  });

  it("scopes classifier cache lookups by optional 64-hex comparisonKey and treats legacy entries as misses when provided", () => {
    const db = createDb();
    const store = new ApprovalRunStore(db);
    const compKeyA = "a".repeat(64);
    const compKeyB = "B".repeat(64);
    const compKeyOther = "c".repeat(64);

    const legacyEntry = makeCacheEntry({ reason: "legacy 6-key entry", evaluatedAt: 100 });
    store.insertApprovalRun(
      makeRunInput({
        id: "apr_comp_legacy",
        repo: "acme/comp",
        prNumber: 12,
        classifierCacheJson: JSON.stringify({ [CLS_SHA_A]: legacyEntry }),
        createdAt: 100,
      }),
    );

    // Legacy 6-key rows remain valid (not corrupt): returned without comparisonKey, skipped with it.
    expect(store.getApprovalRun("apr_comp_legacy")?.verdictJson).not.toBe(CORRUPT_VERDICT_JSON);
    expect(store.getCachedClassifierResult("acme/comp", 12, SHA1_A, CLS_SHA_A)).toEqual(legacyEntry);
    expect(store.getCachedClassifierResult("acme/comp", 12, SHA1_A, CLS_SHA_A, compKeyA)).toBeNull();

    const compAEntry = makeCacheEntry({
      comparisonKey: compKeyA,
      reason: "comparison A entry",
      evaluatedAt: 200,
    });
    store.insertApprovalRun(
      makeRunInput({
        id: "apr_comp_a",
        repo: "acme/comp",
        prNumber: 12,
        classifierCacheJson: JSON.stringify({ [CLS_SHA_A]: compAEntry }),
        createdAt: 200,
      }),
    );

    const compBEntry = makeCacheEntry({
      comparisonKey: compKeyB.toLowerCase(),
      reason: "comparison B entry",
      evaluatedAt: 300,
    });
    store.insertApprovalRun(
      makeRunInput({
        id: "apr_comp_b",
        repo: "acme/comp",
        prNumber: 12,
        classifierCacheJson: JSON.stringify({
          [CLS_SHA_A]: { ...compBEntry, comparisonKey: compKeyB },
        }),
        createdAt: 300,
      }),
    );

    // Newest row matches compKeyB (case-insensitive query); compKeyA falls back to older matching row.
    expect(store.getCachedClassifierResult("acme/comp", 12, SHA1_A, CLS_SHA_A, compKeyB)).toEqual(
      compBEntry,
    );
    expect(store.getCachedClassifierResult("acme/comp", 12, SHA1_A, CLS_SHA_A, compKeyA)).toEqual(
      compAEntry,
    );
    expect(
      store.getCachedClassifierResult("acme/comp", 12, SHA1_A, CLS_SHA_A, compKeyOther),
    ).toBeNull();

    for (const badComp of ["short", "g".repeat(64), 123, null]) {
      expect(() =>
        store.insertApprovalRun(
          makeRunInput({
            id: `apr_bad_comp_${String(badComp)}`,
            classifierCacheJson: JSON.stringify({
              [CLS_SHA_A]: { ...makeCacheEntry(), comparisonKey: badComp },
            }),
          }),
        ),
      ).toThrow(/classifierCacheJson/);
      expect(() =>
        store.getCachedClassifierResult(
          "acme/comp",
          12,
          SHA1_A,
          CLS_SHA_A,
          badComp as unknown as string,
        ),
      ).toThrow(/comparisonKey/);
    }
  });

  it("enforces deterministic error contracts at the persistence boundary", () => {
    const db = createDb();
    const store = new ApprovalRunStore(db);
    const valid = store.insertApprovalRun(
      makeRunInput({
        id: "apr_det_valid",
        verdictJson: `{
          "deterministicErrors": ["deterministic_error", "invalid_path", "glob_budget_exceeded"],
          "classifierErrors": [], "matchedRuleIds": ["path-guard"],
          "requiredSeats": 2, "verdict": "request_changes"
        }`,
      }),
    );
    const canonical =
      '{"verdict":"request_changes","requiredSeats":2,"matchedRuleIds":["path-guard"],"classifierErrors":[],"deterministicErrors":["deterministic_error","invalid_path","glob_budget_exceeded"]}';
    expect(valid.verdictJson).toBe(canonical);
    expect(store.getApprovalRun("apr_det_valid")?.verdictJson).toBe(canonical);
    expect(
      db.prepare("SELECT verdict_json FROM approval_runs WHERE id = ?").get("apr_det_valid"),
    ).toEqual({ verdict_json: canonical });

    const invalidVerdicts = [
      { verdict: "approve", deterministicErrors: ["glob_budget_exceeded"] },
      { verdict: "comment", deterministicErrors: ["arbitrary leaked text"] },
      { verdict: "comment", deterministicErrors: [" invalid_path "] },
      { verdict: "comment", deterministicErrors: ["INVALID_PATH"] },
    ];
    for (const [index, verdict] of invalidVerdicts.entries()) {
      expect(() =>
        store.insertApprovalRun(
          makeRunInput({ id: `apr_det_invalid_${index}`, verdictJson: JSON.stringify(verdict) }),
        ),
      ).toThrow(/Invalid approval run verdictJson/u);
    }
  });

  it("enforces shared rule IDs and fail-closed errored-rule persistence", () => {
    const store = new ApprovalRunStore(createDb());
    const valid = store.insertApprovalRun(
      makeRunInput({
        id: "apr_errored_rule_valid",
        verdictJson:
          '{"erroredRuleIds":["path-guard"],"verdict":"request_changes","matchedRuleIds":["path-guard"]}',
      }),
    );
    expect(valid.verdictJson).toBe(
      '{"verdict":"request_changes","matchedRuleIds":["path-guard"],"erroredRuleIds":["path-guard"]}',
    );

    const invalidVerdicts = [
      { verdict: "approve", deterministicErrors: [], erroredRuleIds: ["r1"] },
      { verdict: "comment", erroredRuleIds: ["not valid"] },
      { verdict: "comment", erroredRuleIds: ["constructor"] },
      { verdict: "comment", erroredRuleIds: ["ghp_0123456789abcdef0123456789abcdef0123"] },
      { verdict: "comment", matchedRuleIds: ["not valid"] },
      { verdict: "comment", matchedRuleIds: ["ghp_0123456789abcdef0123456789abcdef0123"] },
    ];
    for (const [index, verdict] of invalidVerdicts.entries()) {
      expect(() =>
        store.insertApprovalRun(
          makeRunInput({ id: `apr_rule_invalid_${index}`, verdictJson: JSON.stringify(verdict) }),
        ),
      ).toThrow(/Invalid approval run verdictJson/u);
    }
  });
});
