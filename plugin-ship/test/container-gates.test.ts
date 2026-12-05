import { describe, expect, it } from "vitest";
import {
  evaluateEffectiveGateStatus,
  formatGateReceipt,
  type ParsedGateReceipt,
} from "../src/gates/container-gates.js";

const SHA1 = "a1b2c3d4".repeat(5);
const SHA256 = "f0e1d2c3".repeat(8);

function makeReceipt(overrides: Partial<ParsedGateReceipt> = {}): ParsedGateReceipt {
  return {
    repo: "danielcor/cloudroom-plugins",
    base: "main",
    commit: SHA1,
    gate: "vitest",
    result: "PASS",
    passedCount: 42,
    failedCount: 0,
    skippedCount: 0,
    wall: "12s",
    host: "cloudroom-sandbox",
    bootstrap: "ok",
    notRun: "none",
    sourceAuthor: "danielcor",
    sourceKind: "issue_comment",
    ...overrides,
  };
}

describe("container-gates (receipt formatter & evaluator)", () => {
  describe("formatGateReceipt", () => {
    it("formats canonical SHA-1 (normalized lowercase) and SHA-256 receipts with and without counts", () => {
      const sha1Formatted = formatGateReceipt({
        repo: " danielcor/cloudroom-plugins ",
        base: "main",
        commit: SHA1.toUpperCase(),
        gate: "unit + integration",
        result: "PASS",
        passedCount: 15,
        failedCount: 0,
        skippedCount: 2,
        wall: "8.4s",
        host: "sandbox-1",
        bootstrap: "clean",
      });
      expect(sha1Formatted).toBe(
        [
          "Gate receipt",
          "  repo:      danielcor/cloudroom-plugins",
          "  base:      main",
          `  commit:    ${SHA1}`,
          "  gate:      unit + integration",
          "  result:    PASS passed=15 failed=0 skipped=2",
          "  wall:      8.4s",
          "  host:      sandbox-1",
          "  bootstrap: clean",
          "  not run:   none",
        ].join("\n"),
      );

      const sha256PlainPass = formatGateReceipt({
        repo: "acme/bot",
        base: "dev",
        commit: SHA256,
        gate: "smoke",
        result: "PASS",
        wall: "2s",
        host: "box",
        bootstrap: "prewarmed",
        notRun: "e2e",
      });
      expect(sha256PlainPass).toContain(`  commit:    ${SHA256}\n`);
      expect(sha256PlainPass).toContain("  result:    PASS\n");
      expect(sha256PlainPass).toContain("  not run:   e2e");

      const failZeroCount = formatGateReceipt({
        repo: "acme/bot",
        base: "dev",
        commit: SHA1,
        gate: "smoke",
        result: "FAIL",
        failedCount: 0,
        wall: "2s",
        host: "box",
        bootstrap: "failed",
        notRun: "",
      });
      expect(failZeroCount).toContain("  result:    FAIL failed=0\n");
      expect(failZeroCount).toContain("  not run:   none");

      const failPositive = formatGateReceipt({
        repo: "acme/bot",
        base: "dev",
        commit: SHA1,
        gate: "smoke",
        result: "FAIL",
        passedCount: 4,
        failedCount: 2,
        wall: "3s",
        host: "box",
        bootstrap: "ok",
      });
      expect(failPositive).toContain("  result:    FAIL passed=4 failed=2\n");
    });

    it("rejects malformed SHAs, contradictory PASS counts, bad counts, and unsafe single-line markup/control characters", () => {
      const baseInput = {
        repo: "acme/bot",
        base: "main",
        commit: SHA1,
        gate: "ci",
        result: "PASS" as const,
        wall: "5s",
        host: "sandbox",
        bootstrap: "ok",
      };

      expect(() => formatGateReceipt({ ...baseInput, commit: "abc123" })).toThrow(/commit/iu);
      expect(() => formatGateReceipt({ ...baseInput, result: "UNKNOWN" as "PASS" })).toThrow(/result/iu);
      expect(() => formatGateReceipt({ ...baseInput, passedCount: -1 })).toThrow(/passedCount/iu);
      expect(() => formatGateReceipt({ ...baseInput, failedCount: 1.5 })).toThrow(/failedCount/iu);
      expect(() => formatGateReceipt({ ...baseInput, skippedCount: Number.NaN })).toThrow(/skippedCount/iu);

      // Contradictory PASS count combinations
      expect(() => formatGateReceipt({ ...baseInput, failedCount: 1 })).toThrow(/PASS counts/iu);
      expect(() =>
        formatGateReceipt({ ...baseInput, passedCount: 0, failedCount: 0, skippedCount: 5 }),
      ).toThrow(/PASS counts/iu);
      expect(() =>
        formatGateReceipt({ ...baseInput, passedCount: 0, failedCount: 0, skippedCount: 0 }),
      ).toThrow(/PASS counts/iu);
      expect(() => formatGateReceipt({ ...baseInput, skippedCount: 3 })).toThrow(/PASS counts/iu);

      // Unsafe/blank text fields
      expect(() => formatGateReceipt({ ...baseInput, repo: "   " })).toThrow(/non-empty/iu);
      expect(() => formatGateReceipt({ ...baseInput, repo: "acme/bot base:dev" })).toThrow(/base:/iu);
      expect(() => formatGateReceipt({ ...baseInput, gate: "ci\nFAIL" })).toThrow(/control/iu);
      expect(() => formatGateReceipt({ ...baseInput, wall: "5s\u0085" })).toThrow(/control/iu);
      expect(() => formatGateReceipt({ ...baseInput, host: "host\u200Bname" })).toThrow(/invisible/iu);
      expect(() => formatGateReceipt({ ...baseInput, host: "host\u202E" })).toThrow(/invisible/iu);
      expect(() => formatGateReceipt({ ...baseInput, bootstrap: "ok\uD800" })).toThrow(/surrogate/iu);
      expect(() => formatGateReceipt({ ...baseInput, gate: "ci<!--hidden" })).toThrow(/HTML comment/iu);
      expect(() => formatGateReceipt({ ...baseInput, notRun: "<blockquote>x" })).toThrow(/blockquote/iu);
      expect(() => formatGateReceipt({ ...baseInput, notRun: "</Blockquote>" })).toThrow(/blockquote/iu);
    });
  });

  describe("evaluateEffectiveGateStatus", () => {
    it("uses github_checks when all check runs pass and retains a valid receipt or clears an invalid one", () => {
      const checks = [
        { status: " COMPLETED ", conclusion: " SUCCESS " },
        { status: "completed", conclusion: "neutral" },
        { status: "completed", conclusion: "skipped" },
      ];
      const valid = makeReceipt();
      expect(evaluateEffectiveGateStatus(checks, valid)).toEqual({
        ciGreen: true,
        gateSatisfied: true,
        gateSource: "github_checks",
        failingChecks: 0,
        pendingChecks: 0,
        totalChecks: 3,
        receipt: valid,
      });

      const badReceipt = makeReceipt({ result: "FAIL", failedCount: 1 });
      expect(evaluateEffectiveGateStatus(checks, badReceipt)).toEqual({
        ciGreen: true,
        gateSatisfied: true,
        gateSource: "github_checks",
        failingChecks: 0,
        pendingChecks: 0,
        totalChecks: 3,
        receipt: null,
      });
    });

    it("never lets a valid sandbox receipt override failing or pending GitHub checks", () => {
      const valid = makeReceipt({ commit: SHA256 });

      for (const conclusion of ["failure", "timed_out", "cancelled", "action_required"]) {
        expect(
          evaluateEffectiveGateStatus([{ status: "completed", conclusion }], valid),
        ).toEqual({
          ciGreen: false,
          gateSatisfied: false,
          gateSource: "none",
          failingChecks: 1,
          pendingChecks: 0,
          totalChecks: 1,
          receipt: null,
        });
      }

      for (const pendingCheck of [
        { status: "in_progress", conclusion: null },
        { status: "queued", conclusion: "success" },
        { status: "completed", conclusion: null },
        { status: "completed", conclusion: "   " },
      ]) {
        expect(evaluateEffectiveGateStatus([pendingCheck], valid)).toEqual({
          ciGreen: false,
          gateSatisfied: false,
          gateSource: "none",
          failingChecks: 0,
          pendingChecks: 1,
          totalChecks: 1,
          receipt: null,
        });
      }
    });

    it("accepts valid sandbox receipts when GitHub checks are absent and rejects invalid or non-execution receipts", () => {
      const sha1Receipt = makeReceipt({ passedCount: 12, failedCount: null, skippedCount: null });
      expect(evaluateEffectiveGateStatus([], sha1Receipt)).toEqual({
        ciGreen: true,
        gateSatisfied: true,
        gateSource: "sandbox_receipt",
        failingChecks: 0,
        pendingChecks: 0,
        totalChecks: 0,
        receipt: sha1Receipt,
      });

      const sha256Plain = makeReceipt({
        commit: SHA256,
        passedCount: null,
        failedCount: null,
        skippedCount: null,
      });
      expect(evaluateEffectiveGateStatus([], sha256Plain)).toEqual({
        ciGreen: true,
        gateSatisfied: true,
        gateSource: "sandbox_receipt",
        failingChecks: 0,
        pendingChecks: 0,
        totalChecks: 0,
        receipt: sha256Plain,
      });

      for (const invalidReceipt of [
        null,
        makeReceipt({ result: "FAIL", failedCount: 0 }),
        makeReceipt({ commit: "short" }),
        makeReceipt({ commit: SHA1.toUpperCase() }),
        makeReceipt({ failedCount: 1 }),
        makeReceipt({ passedCount: 0, failedCount: 0, skippedCount: 5 }),
        makeReceipt({ passedCount: 0, failedCount: 0, skippedCount: 0 }),
        makeReceipt({ passedCount: null, failedCount: 0, skippedCount: 2 }),
        makeReceipt({ passedCount: -1 }),
        makeReceipt({ skippedCount: 1.5 }),
      ]) {
        expect(evaluateEffectiveGateStatus([], invalidReceipt)).toEqual({
          ciGreen: false,
          gateSatisfied: false,
          gateSource: "none",
          failingChecks: 0,
          pendingChecks: 0,
          totalChecks: 0,
          receipt: null,
        });
      }
    });
  });
});
