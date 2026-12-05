import { describe, expect, it } from "vitest";
import {
  evaluateSolLoopStopTriggers,
  type StopTriggerCurrentFinding,
  type StopTriggerPriorFinding,
} from "../src/review/stop-triggers.js";

function makeCurrent(overrides: Partial<StopTriggerCurrentFinding> = {}): StopTriggerCurrentFinding {
  return {
    severity: "MAJOR",
    file: "src/a.ts",
    line: 10,
    claim: "Unchecked JSON parse",
    ...overrides,
  };
}

function makePrior(overrides: Partial<StopTriggerPriorFinding> = {}): StopTriggerPriorFinding {
  return {
    id: "F1",
    file: "src/a.ts",
    line: 10,
    claim: "Unchecked JSON parse",
    ...overrides,
  };
}

function nullProtoRecord(entries: Record<string, number> = {}): Record<string, number> {
  return Object.assign(Object.create(null) as Record<string, number>, entries);
}

describe("Sol-loop stop-and-split trigger evaluator (PR 3A-1c)", () => {
  it("handles Round 1 initialization, 0-finding reset, and explicit/omitted fixedFiles cleanly", () => {
    const r1 = evaluateSolLoopStopTriggers({
      round: 1,
      maxRounds: 4,
      currentFindings: [makeCurrent({ file: "src/a.ts" }), makeCurrent({ file: "src/b.ts" })],
      previousRoundFindings: null,
      fixedFiles: ["src/a.ts"],
      priorSameAreaChurnByFile: { "src/a.ts": 2 },
    });
    expect(Object.getPrototypeOf(r1.nextSameAreaChurnByFile)).toBeNull();
    expect(r1).toEqual({
      stop: false,
      trigger: null,
      reason: null,
      nextSameAreaChurnByFile: nullProtoRecord(),
    });

    const filteredSeed = evaluateSolLoopStopTriggers({
      round: 2,
      maxRounds: 4,
      currentFindings: [makeCurrent({ file: "src/z.ts", line: 99, claim: "Fresh area finding" })],
      previousRoundFindings: [makePrior({ id: "F1" }), makePrior({ id: "F2", file: "src/b.ts" })],
      fixedFiles: ["src/b.ts"],
      priorSameAreaChurnByFile: {
        "src/a.ts": 0.9,
        "src/b.ts": 1.9,
        "src/c.ts": -0.5,
        "src/d.ts": Number.NaN,
      },
    });
    expect(filteredSeed).toEqual({
      stop: false,
      trigger: null,
      reason: null,
      nextSameAreaChurnByFile: nullProtoRecord({ "src/b.ts": 1 }),
    });

    for (const fixedFilesOpt of [[] as string[], undefined]) {
      const noFixedRes = evaluateSolLoopStopTriggers({
        round: 2,
        maxRounds: 5,
        currentFindings: [makeCurrent({ file: "src/a.ts", line: 85, claim: "Newly discovered defect" })],
        previousRoundFindings: [makePrior({ id: "F1" }), makePrior({ id: "F2", file: "src/b.ts" })],
        ...(fixedFilesOpt !== undefined ? { fixedFiles: fixedFilesOpt } : {}),
        priorSameAreaChurnByFile: { "src/a.ts": 1 },
      });
      expect(noFixedRes).toEqual({
        stop: false,
        trigger: null,
        reason: null,
        nextSameAreaChurnByFile: nullProtoRecord({ "src/a.ts": 1 }),
      });
    }

    const zeroReset = evaluateSolLoopStopTriggers({
      round: 3,
      maxRounds: 4,
      currentFindings: [],
      previousRoundFindings: [makePrior({ id: "F1" }), makePrior({ id: "F2" })],
      priorSameAreaChurnByFile: { "src/a.ts": 1 },
    });
    expect(Object.getPrototypeOf(zeroReset.nextSameAreaChurnByFile)).toBeNull();
    expect(zeroReset).toEqual({
      stop: false,
      trigger: null,
      reason: null,
      nextSameAreaChurnByFile: nullProtoRecord(),
    });
  });

  it("honors unique confirmedPriorFindingId across file moves while falling back to same-file matching when IDs are not unique (S13)", () => {
    // S13: Defect F2 moved from src/a.ts to extracted helper src/helper.ts (fixed) with rephrased claim
    const movedSurvivor = evaluateSolLoopStopTriggers({
      round: 2,
      maxRounds: 5,
      currentFindings: [
        makeCurrent({
          file: "src/helper.ts",
          line: 14,
          claim: "Moved helper lacks null check",
          confirmedPriorFindingId: "F2",
        }),
      ],
      previousRoundFindings: [
        makePrior({ id: "F1", file: "src/a.ts", line: 10, claim: "Old fixed issue" }),
        makePrior({ id: "F2", file: "src/a.ts", line: 30, claim: "Missing null guard" }),
      ],
      fixedFiles: ["./src/helper.ts"],
      priorSameAreaChurnByFile: { "src/helper.ts": 1 },
    });
    expect(movedSurvivor).toEqual({
      stop: false,
      trigger: null,
      reason: null,
      nextSameAreaChurnByFile: nullProtoRecord({ "src/helper.ts": 1 }),
    });

    // Ambiguous duplicate prior ID "F2" must NOT match across file moves -> counts churn on fixedFiles
    const dupPriorId = evaluateSolLoopStopTriggers({
      round: 2,
      maxRounds: 5,
      currentFindings: [
        makeCurrent({
          file: "src/helper.ts",
          line: 14,
          claim: "Moved helper lacks null check",
          confirmedPriorFindingId: "F2",
        }),
      ],
      previousRoundFindings: [
        makePrior({ id: "F2", file: "src/a.ts", claim: "First F2" }),
        makePrior({ id: "F2", file: "src/c.ts", claim: "Second F2" }),
      ],
      fixedFiles: ["src/helper.ts"],
      priorSameAreaChurnByFile: { "src/helper.ts": 1 },
    });
    expect(dupPriorId.trigger).toBe("same_area_churn");
    expect(dupPriorId.nextSameAreaChurnByFile).toEqual(nullProtoRecord({ "src/helper.ts": 2 }));

    // Ambiguous duplicate confirmedPriorFindingId across two current findings must NOT blindly exempt across file moves
    const dupCurrentConfirmed = evaluateSolLoopStopTriggers({
      round: 2,
      maxRounds: 5,
      currentFindings: [
        makeCurrent({
          file: "src/helper.ts",
          line: 14,
          claim: "New defect A",
          confirmedPriorFindingId: "F2",
        }),
        makeCurrent({
          file: "src/other.ts",
          line: 22,
          claim: "New defect B",
          confirmedPriorFindingId: "F2",
        }),
      ],
      previousRoundFindings: [
        makePrior({ id: "F1", file: "src/a.ts", claim: "Old A" }),
        makePrior({ id: "F2", file: "src/b.ts", claim: "Old B" }),
        makePrior({ id: "F3", file: "src/c.ts", claim: "Old C" }),
      ],
      fixedFiles: ["src/helper.ts"],
      priorSameAreaChurnByFile: { "src/helper.ts": 1 },
    });
    expect(dupCurrentConfirmed.trigger).toBe("same_area_churn");
    expect(dupCurrentConfirmed.nextSameAreaChurnByFile).toEqual(nullProtoRecord({ "src/helper.ts": 2 }));

    // Fallback matches same-file exact claim across line shifts and NaN/null lines, while staying case- and path-sensitive
    const lineShiftAndNaN = evaluateSolLoopStopTriggers({
      round: 2,
      maxRounds: 5,
      currentFindings: [
        makeCurrent({ file: "./src/a.ts", line: 45, claim: "Unchecked JSON parse." }),
      ],
      previousRoundFindings: [
        makePrior({ id: undefined, file: "src/a.ts", line: Number.NaN, claim: "Unchecked JSON parse" }),
        makePrior({ id: "F2", file: "src/b.ts", line: 20, claim: "Resolved bug" }),
      ],
      fixedFiles: ["src/a.ts"],
      priorSameAreaChurnByFile: { "src/a.ts": 1 },
    });
    expect(lineShiftAndNaN.stop).toBe(false);
    expect(lineShiftAndNaN.nextSameAreaChurnByFile).toEqual(nullProtoRecord({ "src/a.ts": 1 }));
  });

  it("tracks per-file churn in null-prototype maps (safe for constructor/__proto__, case-sensitive claims, and ZWJ paths)", () => {
    const caseAndZwjChurn = evaluateSolLoopStopTriggers({
      round: 2,
      maxRounds: 5,
      currentFindings: [
        makeCurrent({ file: "src/cache.ts", line: 12, claim: "Missing check for cachekey" }),
        makeCurrent({ file: "src/a\u200Db.ts", line: 5, claim: "Missing guard" }),
      ],
      previousRoundFindings: [
        makePrior({ id: "F1", file: "src/cache.ts", line: 10, claim: "Missing check for cacheKey" }),
        makePrior({ id: "F2", file: "src/ab.ts", line: 5, claim: "Missing guard" }),
        makePrior({ id: "F3", file: "src/c.ts", line: 10, claim: "Other resolved" }),
      ],
      fixedFiles: ["src/cache.ts", "src/a\u200Db.ts"],
      priorSameAreaChurnByFile: {},
    });
    expect(caseAndZwjChurn.stop).toBe(false);
    expect(caseAndZwjChurn.nextSameAreaChurnByFile).toEqual(
      nullProtoRecord({ "src/cache.ts": 1, "src/a\u200Db.ts": 1 }),
    );

    // constructor and __proto__ filenames do not collide with Object.prototype methods
    const specialR2 = evaluateSolLoopStopTriggers({
      round: 2,
      maxRounds: 5,
      currentFindings: [
        makeCurrent({ file: "constructor", line: 5, claim: "New constructor bug" }),
        makeCurrent({ file: "__proto__", line: 5, claim: "New proto bug" }),
      ],
      previousRoundFindings: [
        makePrior({ id: "F1", file: "constructor", line: 1, claim: "Old constructor bug" }),
        makePrior({ id: "F2", file: "__proto__", line: 1, claim: "Old proto bug" }),
        makePrior({ id: "F3", file: "src/c.ts", line: 1, claim: "Old other" }),
      ],
      fixedFiles: ["constructor", "__proto__"],
      priorSameAreaChurnByFile: {},
    });
    expect(Object.getPrototypeOf(specialR2.nextSameAreaChurnByFile)).toBeNull();
    expect(specialR2.nextSameAreaChurnByFile["constructor"]).toBe(1);
    expect(specialR2.nextSameAreaChurnByFile["__proto__"]).toBe(1);

    const specialR3 = evaluateSolLoopStopTriggers({
      round: 3,
      maxRounds: 5,
      currentFindings: [makeCurrent({ file: "constructor", line: 9, claim: "Another constructor bug" })],
      previousRoundFindings: [
        makePrior({ id: "F1", file: "constructor", line: 5, claim: "New constructor bug" }),
        makePrior({ id: "F2", file: "__proto__", line: 5, claim: "New proto bug" }),
      ],
      fixedFiles: ["constructor"],
      priorSameAreaChurnByFile: specialR2.nextSameAreaChurnByFile,
    });
    expect(specialR3.trigger).toBe("same_area_churn");
    expect(specialR3.nextSameAreaChurnByFile["constructor"]).toBe(2);
    expect(specialR3.nextSameAreaChurnByFile["__proto__"]).toBe(1);
  });

  it("accumulates unrelated per-file streaks and applies trigger precedence (round3_blocker > no_progress > same_area_churn > cap_reached)", () => {
    const r2A = evaluateSolLoopStopTriggers({
      round: 2,
      maxRounds: 5,
      currentFindings: [
        makeCurrent({ file: "src/a.ts", line: 80, claim: "New bug A1" }),
        makeCurrent({ file: "src/c.ts", line: 10, claim: "Survivor C" }),
      ],
      previousRoundFindings: [
        makePrior({ id: "F1", file: "src/a.ts", line: 10, claim: "Old A" }),
        makePrior({ id: "F2", file: "src/b.ts", line: 20, claim: "Old B" }),
        makePrior({ id: "F3", file: "src/c.ts", line: 10, claim: "Survivor C" }),
      ],
      fixedFiles: ["src/a.ts"],
    });
    expect(r2A.stop).toBe(false);
    expect(r2A.nextSameAreaChurnByFile).toEqual(nullProtoRecord({ "src/a.ts": 1 }));

    const r3B = evaluateSolLoopStopTriggers({
      round: 3,
      maxRounds: 5,
      currentFindings: [makeCurrent({ file: "src/b.ts", line: 90, claim: "New bug B1" })],
      previousRoundFindings: [
        makePrior({ id: "F1", file: "src/a.ts", line: 80, claim: "New bug A1" }),
        makePrior({ id: "F2", file: "src/c.ts", line: 10, claim: "Survivor C" }),
      ],
      fixedFiles: ["src/b.ts"],
      priorSameAreaChurnByFile: r2A.nextSameAreaChurnByFile,
    });
    expect(r3B.stop).toBe(false);
    expect(r3B.nextSameAreaChurnByFile).toEqual(nullProtoRecord({ "src/a.ts": 1, "src/b.ts": 1 }));

    // Precedence: round3_blocker beats no_progress, same_area_churn, and cap_reached
    expect(
      evaluateSolLoopStopTriggers({
        round: 3,
        maxRounds: 3,
        currentFindings: [makeCurrent({ severity: "BLOCKER", file: "src/a.ts", claim: "Blocker" })],
        previousRoundFindings: [makePrior({ file: "src/a.ts", claim: "Different prior" })],
        fixedFiles: ["src/a.ts"],
        priorSameAreaChurnByFile: { "src/a.ts": 1 },
      }).trigger,
    ).toBe("round3_blocker");

    // no_progress beats same_area_churn and cap_reached when no BLOCKER
    expect(
      evaluateSolLoopStopTriggers({
        round: 4,
        maxRounds: 4,
        currentFindings: [makeCurrent({ severity: "MAJOR", file: "src/a.ts", claim: "Still failing" })],
        previousRoundFindings: [makePrior({ file: "src/b.ts", claim: "Old bug" })],
        fixedFiles: ["src/a.ts"],
        priorSameAreaChurnByFile: { "src/a.ts": 1 },
      }).trigger,
    ).toBe("no_progress");

    // same_area_churn beats cap_reached when findings dropped and no BLOCKER
    expect(
      evaluateSolLoopStopTriggers({
        round: 4,
        maxRounds: 4,
        currentFindings: [makeCurrent({ severity: "MINOR", file: "src/a.ts", claim: "New bug A2" })],
        previousRoundFindings: [makePrior({ id: "F1", file: "src/a.ts" }), makePrior({ id: "F2", file: "src/b.ts" })],
        fixedFiles: ["src/a.ts"],
        priorSameAreaChurnByFile: { "src/a.ts": 1 },
      }).trigger,
    ).toBe("same_area_churn");

    // cap_reached fires when round >= maxRounds and no higher trigger fired
    expect(
      evaluateSolLoopStopTriggers({
        round: 4,
        maxRounds: 4,
        currentFindings: [makeCurrent({ severity: "MINOR", file: "src/b.ts", claim: "Clean survivor" })],
        previousRoundFindings: [
          makePrior({ id: "F1", file: "src/b.ts", claim: "Clean survivor" }),
          makePrior({ id: "F2", file: "src/c.ts", claim: "Fixed bug" }),
        ],
      }).trigger,
    ).toBe("cap_reached");
  });
});
