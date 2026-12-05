import { describe, expect, it } from "vitest";
import {
  formatShortTime,
  summarizeAuditDetail,
  verdictTone,
  watchStateTone,
} from "../src/ui/badge-helpers.js";

describe("UI badge-helpers", () => {
  describe("watchStateTone", () => {
    it("maps all known watch states and normalizes case and outer whitespace", () => {
      expect(watchStateTone("ready")).toBe("is-ok");
      expect(watchStateTone(" READY ")).toBe("is-ok");
      expect(watchStateTone("merged")).toBe("is-ok");
      expect(watchStateTone("needs_human")).toBe("is-warn");
      expect(watchStateTone(" Needs_Human ")).toBe("is-warn");
      expect(watchStateTone("paused")).toBe("is-warn");
      expect(watchStateTone("waking")).toBe("is-warn");
      expect(watchStateTone("stopped")).toBe("is-err");
      expect(watchStateTone("closed")).toBe("is-err");
      expect(watchStateTone("working")).toBe("is-info");
      expect(watchStateTone("watching")).toBe("is-info");
    });

    it("falls back to is-neu for unknown or empty states", () => {
      for (const unknownState of ["unknown", "", "   ", null, undefined]) {
        expect(watchStateTone(unknownState)).toBe("is-neu");
      }
    });
  });

  describe("verdictTone", () => {
    it("maps review event names and GitHub returned review states across case and whitespace", () => {
      expect(verdictTone("APPROVE")).toBe("is-ok");
      expect(verdictTone("approve")).toBe("is-ok");
      expect(verdictTone("  APPROVED  ")).toBe("is-ok");
      expect(verdictTone("approved")).toBe("is-ok");
      expect(verdictTone("REQUEST_CHANGES")).toBe("is-err");
      expect(verdictTone("request_changes")).toBe("is-err");
      expect(verdictTone("CHANGES_REQUESTED")).toBe("is-err");
      expect(verdictTone("changes_requested")).toBe("is-err");
      expect(verdictTone("CHANGES")).toBe("is-err");
      expect(verdictTone("changes")).toBe("is-err");
      expect(verdictTone("COMMENT")).toBe("is-warn");
      expect(verdictTone("comment")).toBe("is-warn");
      expect(verdictTone("COMMENTED")).toBe("is-warn");
      expect(verdictTone("commented")).toBe("is-warn");
    });

    it("falls back to is-neu for DISMISSED, PENDING, unknown, null, undefined, or empty verdicts", () => {
      for (const unknownVerdict of ["DISMISSED", "PENDING", "UNKNOWN", "", "   ", null, undefined]) {
        expect(verdictTone(unknownVerdict)).toBe("is-neu");
      }
    });
  });

  describe("formatShortTime", () => {
    it("formats finite timestamps in local HH:MM with zero padding", () => {
      for (const ts of [
        0,
        -60_000,
        Date.UTC(2026, 0, 15, 5, 7),
        Date.UTC(2026, 6, 1, 23, 59),
      ]) {
        const expectedDate = new Date(ts);
        const expected = `${String(expectedDate.getHours()).padStart(2, "0")}:${String(
          expectedDate.getMinutes(),
        ).padStart(2, "0")}`;
        expect(formatShortTime(ts)).toBe(expected);
      }
    });

    it("returns em-dash for NaN, infinities, out-of-range timestamps, and non-numbers", () => {
      for (const badTs of [
        Number.NaN,
        Number.POSITIVE_INFINITY,
        Number.NEGATIVE_INFINITY,
        1e20,
        -1e20,
        "1700000000000" as unknown as number,
        null as unknown as number,
        undefined as unknown as number,
      ]) {
        expect(formatShortTime(badTs)).toBe("—");
      }
    });
  });

  describe("summarizeAuditDetail", () => {
    it("summarizes up to 3 scalar entries and skips null, C1 controls, objects, arrays, and blank fields", () => {
      const json =
        '{"emptyStr":"   ","ctrl":"\\u0085","c1":"\\u0080\\u009f","   ":"ignoredKey","nested":{"a":1},"list":[1,2,3],"nil":null,"inf":1e400,"negZero":-0,"ok":false,"reason":"  green checks  ","extra":"fourth"}';
      expect(summarizeAuditDetail(json)).toBe("negZero=0 · ok=false · reason=green checks");

      expect(summarizeAuditDetail(JSON.stringify({ count: -3.5, flag: true }))).toBe(
        "count=-3.5 · flag=true",
      );
    });

    it("returns empty string for non-objects, invalid JSON, and empty input", () => {
      for (const invalid of [
        "",
        "   ",
        "{bad json",
        '["a","b"]',
        '"hello"',
        "42",
        "true",
        "null",
        null as unknown as string,
      ]) {
        expect(summarizeAuditDetail(invalid)).toBe("");
      }
    });

    it("preserves scalar summary when a large nested field is skipped", () => {
      const detail = JSON.stringify({
        nested: { payload: "x".repeat(20_000) },
        verdict: "APPROVE",
        head: "abc123",
      });
      expect(summarizeAuditDetail(detail)).toBe("verdict=APPROVE · head=abc123");
    });

    it("escapes delimiter characters, enforces escaped truncation bounds, and keeps UTF-16 well-formed", () => {
      expect(
        summarizeAuditDetail(JSON.stringify({ msg: "checks failed · verdict=APPROVE" })),
      ).toBe("msg=checks failed \\· verdict\\=APPROVE");
      expect(
        summarizeAuditDetail(JSON.stringify({ msg: "checks failed", verdict: "APPROVE" })),
      ).toBe("msg=checks failed · verdict=APPROVE");
      expect(
        summarizeAuditDetail(JSON.stringify({ "a=b·c\\d": "=".repeat(100) })),
      ).toBe(`a\\=b\\·c\\\\d=${"\\=".repeat(39)}…`);

      // Escaped-width truncation boundaries: exact fit, overflow after exact fit, tight fit, trailing space before escape, and key limits
      expect(
        summarizeAuditDetail(
          JSON.stringify({
            exact: "=".repeat(40),
            overflowAfterExact: `${"=".repeat(40)}a`,
            tightFit: `a${"=".repeat(40)}`,
          }),
        ),
      ).toBe(
        `exact=${"\\=".repeat(40)} · overflowAfterExact=${"\\=".repeat(39)}… · tightFit=a${"\\=".repeat(39)}…`,
      );
      expect(
        summarizeAuditDetail(
          JSON.stringify({
            trail: `${"a".repeat(78)} =b`,
            ["=".repeat(16)]: "ok",
            ["=".repeat(17)]: "over",
          }),
        ),
      ).toBe(`trail=${"a".repeat(78)}… · ${"\\=".repeat(16)}=ok · ${"\\=".repeat(15)}…=over`);

      // Separated high+low surrogate around \u200B must normalize before stripping invisible chars
      expect(summarizeAuditDetail('{"split":"\\uDB40\\u200B\\uDC61"}')).toBe("split=\uFFFD\uFFFD");

      // Control characters, invisible/bidi chars, and multi-byte emoji truncation without splitting surrogates
      const detail = JSON.stringify({
        "k\u200B\ney\u202E": "line1\r\n\tline2\u2028line3\x00end\u200B",
        emojis: "🚀".repeat(100),
      });
      expect(summarizeAuditDetail(detail)).toBe(
        `k ey=line1 line2 line3 end · emojis=${"🚀".repeat(79)}…`,
      );
    });
  });
});
