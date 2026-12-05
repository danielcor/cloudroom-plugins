import { describe, expect, it } from "vitest";
import { mergeSeatFindings, type MergeFindingInput, type MergeSeatOutcomeInput } from "../src/review/merge.js";

function makeInputFinding(overrides: Partial<MergeFindingInput> = {}): MergeFindingInput {
  return {
    id: "F1",
    severity: "MAJOR",
    file: "src/a.ts",
    line: 10,
    claim: "Missing bounds check",
    evidence: "arr[i]",
    fix: "Check index bounds",
    ...overrides,
  };
}

function makeSeat(
  seatName: string,
  findings: readonly MergeFindingInput[],
  ok = true,
): MergeSeatOutcomeInput {
  return { seatName, ok, findings };
}

describe("deterministic cross-seat review finding merger (PR 3A-1b)", () => {
  it("merges independently of seat/finding order, skips failed seats, and handles empty and invalid/null lines safely", () => {
    expect(mergeSeatFindings([])).toEqual([]);
    expect(mergeSeatFindings([makeSeat("gpt", [makeInputFinding()], false)])).toEqual([]);

    const seatGpt = makeSeat("gpt", [
      makeInputFinding({ id: "F1", severity: "MINOR", file: "./src/z.ts", line: null, claim: "Null line note", evidence: "ev-gpt-null", fix: "fix-gpt-null" }),
      makeInputFinding({ id: "F2", severity: "MAJOR", file: "src/a.ts", line: 10, claim: "Missing bounds check.", evidence: "ev-a10-gpt", fix: "fix-a10-gpt" }),
      makeInputFinding({ id: "F3", severity: "NIT", file: "src/n.ts", line: Number.NaN, claim: "Bad line", evidence: "ev-nan", fix: "fix-nan" }),
    ]);
    const seatClaude = makeSeat("claude", [
      makeInputFinding({ id: "F1", severity: "NIT", file: "src/z.ts", line: null, claim: "Null line note", evidence: "ev-cl-null", fix: "fix-cl-null" }),
      makeInputFinding({ id: "F2", severity: "BLOCKER", file: "src/a.ts", line: 12, claim: "Missing bounds check", evidence: "ev-a12-cl", fix: "fix-a12-cl" }),
      makeInputFinding({ id: "F3", severity: "NIT", file: "src/n.ts", line: 0, claim: "Bad line", evidence: "ev-zero", fix: "fix-zero" }),
    ]);
    const seatGemini = makeSeat("gemini", [
      makeInputFinding({ id: "F1", severity: "NIT", file: "src/n.ts", line: -5, claim: "Bad line", evidence: "ev-neg", fix: "fix-neg" }),
    ], false);

    const forward = mergeSeatFindings([seatGpt, seatClaude, seatGemini]);
    const reversed = mergeSeatFindings([
      seatGemini,
      makeSeat("claude", [...seatClaude.findings].reverse()),
      makeSeat("gpt", [...seatGpt.findings].reverse()),
    ]);
    expect(forward).toEqual(reversed);
    expect(forward).toEqual([
      {
        id: "F1",
        severity: "BLOCKER",
        file: "src/a.ts",
        line: 12,
        claim: "Missing bounds check",
        evidence: "ev-a12-cl",
        fix: "fix-a12-cl",
        raisers: ["claude", "gpt"],
        shared: true,
        status: "open",
      },
      {
        id: "F2",
        severity: "MINOR",
        file: "src/z.ts",
        line: null,
        claim: "Null line note",
        evidence: "ev-gpt-null",
        fix: "fix-gpt-null",
        raisers: ["claude", "gpt"],
        shared: true,
        status: "open",
      },
      {
        id: "F3",
        severity: "NIT",
        file: "src/n.ts",
        line: null,
        claim: "Bad line",
        evidence: "ev-zero",
        fix: "fix-zero",
        raisers: ["claude", "gpt"],
        shared: true,
        status: "open",
      },
    ]);
  });

  it("prioritizes exact-line consensus over nearby offsets and keeps duplicate same-seat exact-line findings separate", () => {
    // Exact line match {A, C}@10 beats nearby {A, B} (10 vs 11), then {A, C}@10 + B@11 unambiguously merges to {A, B, C}
    const exactPlusNearby = mergeSeatFindings([
      makeSeat("seatA", [makeInputFinding({ line: 10, evidence: "evA", fix: "fixA" })]),
      makeSeat("seatB", [makeInputFinding({ line: 11, evidence: "evB", fix: "fixB" })]),
      makeSeat("seatC", [makeInputFinding({ line: 10, evidence: "evC", fix: "fixC" })]),
    ]);
    expect(exactPlusNearby).toEqual([
      expect.objectContaining({
        id: "F1",
        line: 10,
        raisers: ["seatA", "seatB", "seatC"],
        shared: true,
      }),
    ]);

    // When seatA reports two findings at the exact same line with same claim, ALL seats in that exact-line bucket stay separate
    const exactDuplicate = mergeSeatFindings([
      makeSeat("seatA", [
        makeInputFinding({ id: "F1", line: 10, evidence: "evA1", fix: "fixA1" }),
        makeInputFinding({ id: "F2", line: 10, evidence: "evA2", fix: "fixA2" }),
      ]),
      makeSeat("seatB", [makeInputFinding({ id: "F1", line: 10, evidence: "evB", fix: "fixB" })]),
      makeSeat("seatC", [makeInputFinding({ id: "F1", line: 10, evidence: "evC", fix: "fixC" })]),
    ]);
    expect(exactDuplicate).toHaveLength(4);
    expect(exactDuplicate.every((f) => !f.shared && f.raisers.length === 1)).toBe(true);
    expect(exactDuplicate.map((f) => f.evidence)).toEqual(["evA1", "evA2", "evB", "evC"]);

    // S1 & S3 transitive check: A1@10, A2@10, B@10, C@10, D@9 -> D@9 merges with B@10 and inherits
    // ambiguousBucketLines = {10}, keeping C@10 separate so B and C never recombine
    const exactDupTransitive = mergeSeatFindings([
      makeSeat("seatA", [
        makeInputFinding({ id: "F1", line: 10, evidence: "evA1", fix: "fixA1" }),
        makeInputFinding({ id: "F2", line: 10, evidence: "evA2", fix: "fixA2" }),
      ]),
      makeSeat("seatB", [makeInputFinding({ id: "F1", line: 10, evidence: "evB", fix: "fixB" })]),
      makeSeat("seatC", [makeInputFinding({ id: "F1", line: 10, evidence: "evC", fix: "fixC" })]),
      makeSeat("seatD", [makeInputFinding({ id: "F1", line: 9, evidence: "evD", fix: "fixD" })]),
    ]);
    expect(
      exactDupTransitive.some((f) => f.raisers.length === 2 && f.raisers.includes("seatB") && f.raisers.includes("seatD")),
    ).toBe(true);
    expect(exactDupTransitive.some((f) => f.raisers.length === 1 && f.raisers[0] === "seatC")).toBe(true);
    expect(exactDupTransitive.some((f) => f.raisers.includes("seatB") && f.raisers.includes("seatC"))).toBe(false);
  });

  it("keeps ambiguous nearby multi-candidate findings separate (S10) while still merging unambiguous nearby consensus", () => {
    // S10 core case: A@10, B@12 (diff evidence/fix), A@14 -> ALL THREE stay separate; A@10 evidence/fix preserved
    const s10Core = mergeSeatFindings([
      makeSeat("seatA", [
        makeInputFinding({ id: "F1", line: 10, evidence: "ev-first-guard", fix: "fix-first-guard" }),
        makeInputFinding({ id: "F2", line: 14, evidence: "ev-second-guard", fix: "fix-second-guard" }),
      ]),
      makeSeat("seatB", [
        makeInputFinding({ id: "F1", line: 12, evidence: "ev-middle-seatB", fix: "fix-middle-seatB" }),
      ]),
    ]);
    expect(s10Core).toHaveLength(3);
    expect(s10Core.map((f) => [f.line, f.raisers, f.evidence, f.fix])).toEqual([
      [10, ["seatA"], "ev-first-guard", "fix-first-guard"],
      [12, ["seatB"], "ev-middle-seatB", "fix-middle-seatB"],
      [14, ["seatA"], "ev-second-guard", "fix-second-guard"],
    ]);

    // Asymmetric distances within <= 5: A@10, B@11, A@15 -> ALL THREE stay separate
    const asymmetric = mergeSeatFindings([
      makeSeat("seatA", [
        makeInputFinding({ id: "F1", line: 10, evidence: "ev10", fix: "fix10" }),
        makeInputFinding({ id: "F2", line: 15, evidence: "ev15", fix: "fix15" }),
      ]),
      makeSeat("seatB", [
        makeInputFinding({ id: "F1", line: 11, evidence: "ev11", fix: "fix11" }),
      ]),
    ]);
    expect(asymmetric).toHaveLength(3);
    expect(asymmetric.every((f) => !f.shared)).toBe(true);

    // 4-cluster graph trap: A@10, B@12, A@14, C@18 -> B@12 still sees A@10 and A@14 as ambiguous even if A@14+C@18 merge
    const fourClusterTrap = mergeSeatFindings([
      makeSeat("seatA", [
        makeInputFinding({ id: "F1", line: 10, evidence: "evA10", fix: "fixA10" }),
        makeInputFinding({ id: "F2", line: 14, evidence: "evA14", fix: "fixA14" }),
      ]),
      makeSeat("seatB", [makeInputFinding({ id: "F1", line: 12, evidence: "evB12", fix: "fixB12" })]),
      makeSeat("seatC", [makeInputFinding({ id: "F1", line: 18, evidence: "evC18", fix: "fixC18" })]),
    ]);
    expect(fourClusterTrap.map((f) => [f.line, f.raisers])).toEqual([
      [10, ["seatA"]],
      [12, ["seatB"]],
      [14, ["seatA", "seatC"]],
    ]);

    // Far unrelated duplicate on same seat (line 50) does NOT block nearby match between A@10 and B@12
    const withFarSameSeat = mergeSeatFindings([
      makeSeat("seatA", [
        makeInputFinding({ id: "F1", line: 10, evidence: "evA10", fix: "fixA10" }),
        makeInputFinding({ id: "F2", line: 50, evidence: "evA50", fix: "fixA50" }),
      ]),
      makeSeat("seatB", [makeInputFinding({ id: "F1", line: 12, evidence: "evB12", fix: "fixB12" })]),
    ]);
    expect(withFarSameSeat.map((f) => [f.line, f.raisers, f.shared])).toEqual([
      [10, ["seatA", "seatB"], true],
      [50, ["seatA"], false],
    ]);

    // Unambiguous 3-seat nearby consensus within span <= 5 merges into one shared finding
    const triadNearby = mergeSeatFindings([
      makeSeat("gpt", [makeInputFinding({ line: 10, severity: "MINOR", evidence: "evGpt", fix: "fixGpt" })]),
      makeSeat("claude", [makeInputFinding({ line: 11, severity: "MAJOR", evidence: "evClaude", fix: "fixClaude" })]),
      makeSeat("gemini", [makeInputFinding({ line: 12, severity: "MINOR", evidence: "evGemini", fix: "fixGemini" })]),
    ]);
    expect(triadNearby).toEqual([
      {
        id: "F1",
        severity: "MAJOR",
        file: "src/a.ts",
        line: 11,
        claim: "Missing bounds check",
        evidence: "evClaude",
        fix: "fixClaude",
        raisers: ["claude", "gemini", "gpt"],
        shared: true,
        status: "open",
      },
    ]);
  });

  it("preserves case, literal backslashes, and invisible characters in repository paths and case in claims, while canonicalizing ./ prefixes (S2)", () => {
    const merged = mergeSeatFindings([
      makeSeat("seatA", [
        makeInputFinding({ id: "F1", file: "./src/Reader.ts", line: 10, claim: "Bad check." }),
        makeInputFinding({ id: "F2", file: "src\\Reader.ts", line: 10, claim: "Bad check" }),
        makeInputFinding({ id: "F3", file: "src/a\u200Db.ts", line: 10, claim: "Bad check" }),
      ]),
      makeSeat("seatB", [
        makeInputFinding({ id: "F1", file: "src/Reader.ts", line: 10, claim: "Bad check" }),
        makeInputFinding({ id: "F2", file: "src/reader.ts", line: 10, claim: "Bad check" }),
        makeInputFinding({ id: "F3", file: "src/Reader.ts", line: 10, claim: "BAD CHECK" }),
        makeInputFinding({ id: "F4", file: "src/ab.ts", line: 10, claim: "Bad check" }),
      ]),
      makeSeat("seatC", [
        makeInputFinding({ id: "F1", file: "./src/a\u200Db.ts", line: 10, claim: "Bad check" }),
      ]),
    ]);

    expect(merged.map((f) => [f.id, f.file, f.claim, f.raisers, f.shared])).toEqual([
      ["F1", "src/Reader.ts", "BAD CHECK", ["seatB"], false],
      ["F2", "src/Reader.ts", "Bad check.", ["seatA", "seatB"], true],
      ["F3", "src/ab.ts", "Bad check", ["seatB"], false],
      ["F4", "src/a\u200Db.ts", "Bad check", ["seatA", "seatC"], true],
      ["F5", "src/reader.ts", "Bad check", ["seatB"], false],
      ["F6", "src\\Reader.ts", "Bad check", ["seatA"], false],
    ]);
  });
});
