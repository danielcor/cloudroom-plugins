import { describe, expect, it } from "vitest";
import {
  ACTION_SEVERITY,
  APPROVAL_CLASSIFIER_ERROR_CODES,
  combineApprovalRuleResults,
  MAX_APPROVAL_RULES,
  MAX_RULE_SEATS,
  strictestAction,
  type EvaluatedApprovalRuleInput,
  type EvaluatedClassifierInput,
} from "../src/approvals/combiner.js";
import type { ApprovalAction } from "../src/approvals/parser.js";

function makeRule(
  overrides: Partial<EvaluatedApprovalRuleInput> & { ruleId: string },
): EvaluatedApprovalRuleInput {
  return {
    action: "approve",
    seats: 0,
    deterministicMatched: true,
    classifier: { kind: "none" },
    ...overrides,
  };
}

describe("strictestAction", () => {
  it("orders request_changes > comment > approve across all 9 pairs", () => {
    const cases: Array<[ApprovalAction, ApprovalAction, ApprovalAction]> = [
      ["approve", "approve", "approve"],
      ["approve", "comment", "comment"],
      ["approve", "request_changes", "request_changes"],
      ["comment", "approve", "comment"],
      ["comment", "comment", "comment"],
      ["comment", "request_changes", "request_changes"],
      ["request_changes", "approve", "request_changes"],
      ["request_changes", "comment", "request_changes"],
      ["request_changes", "request_changes", "request_changes"],
    ];
    for (const [a, b, expected] of cases) {
      expect(strictestAction(a, b)).toBe(expected);
    }
    expect(ACTION_SEVERITY).toEqual({ approve: 1, comment: 2, request_changes: 3 });
    expect(Object.isFrozen(ACTION_SEVERITY)).toBe(true);
    expect(Object.isFrozen(APPROVAL_CLASSIFIER_ERROR_CODES)).toBe(true);
  });

  it("rejects invalid or prototype-shadowing actions without echoing raw control characters", () => {
    const badActions = [
      "APPROVE",
      " approve",
      "approve ",
      "toString",
      "constructor",
      "__proto__",
      "",
      "bad\x1b[31m\n\x07",
      null,
      undefined,
      123,
    ];
    for (const bad of badActions) {
      let msg1 = "";
      try {
        strictestAction(bad as ApprovalAction, "approve");
      } catch (err) {
        msg1 = err instanceof Error ? err.message : String(err);
      }
      expect(msg1).toMatch(/approval action/i);
      expect(msg1).not.toMatch(/[\x00-\x1f\x7f]/);

      let msg2 = "";
      try {
        strictestAction("approve", bad as ApprovalAction);
      } catch (err) {
        msg2 = err instanceof Error ? err.message : String(err);
      }
      expect(msg2).toMatch(/approval action/i);
      expect(msg2).not.toMatch(/[\x00-\x1f\x7f]/);
    }
  });
});

describe("combineApprovalRuleResults - fallback and rule combination", () => {
  it("falls back to defaultAction with expected seats when rules are empty or none match", () => {
    const approveRes = combineApprovalRuleResults({ defaultAction: "approve", rules: [] });
    expect(approveRes).toEqual({
      verdict: "approve",
      requiredSeats: 0,
      usedFallbackDefault: true,
      failClosedTriggered: false,
      matchedRuleIds: [],
      erroredRuleIds: [],
      classifierErrors: [],
      ruleOutcomes: [],
    });

    const commentRes = combineApprovalRuleResults({
      defaultAction: "comment",
      rules: [
        makeRule({ ruleId: "det-miss", deterministicMatched: false, classifier: { kind: "none" } }),
        makeRule({ ruleId: "skip-cls", deterministicMatched: false, classifier: { kind: "skipped" } }),
        makeRule({ ruleId: "fail-cls", deterministicMatched: true, classifier: { kind: "failed" } }),
      ],
    });
    expect(commentRes.verdict).toBe("comment");
    expect(commentRes.requiredSeats).toBe(1);
    expect(commentRes.usedFallbackDefault).toBe(true);
    expect(commentRes.failClosedTriggered).toBe(false);
    expect(commentRes.matchedRuleIds).toEqual([]);
    expect(commentRes.erroredRuleIds).toEqual([]);
    expect(commentRes.classifierErrors).toEqual([]);
    expect(commentRes.ruleOutcomes.map((o) => o.matched)).toEqual([false, false, false]);

    const reqChangesRes = combineApprovalRuleResults({
      defaultAction: "request_changes",
      rules: [makeRule({ ruleId: "miss", deterministicMatched: false })],
    });
    expect(reqChangesRes.verdict).toBe("request_changes");
    expect(reqChangesRes.requiredSeats).toBe(1);
    expect(reqChangesRes.usedFallbackDefault).toBe(true);
    expect(reqChangesRes.failClosedTriggered).toBe(false);
  });

  it("overrides stricter defaultAction when an approve rule matches and respects seats >= 0", () => {
    const zeroSeats = combineApprovalRuleResults({
      defaultAction: "request_changes",
      rules: [
        makeRule({
          ruleId: "docs-safe",
          action: "approve",
          seats: 0,
          deterministicMatched: true,
          classifier: { kind: "passed" },
        }),
      ],
    });
    expect(zeroSeats.verdict).toBe("approve");
    expect(zeroSeats.requiredSeats).toBe(0);
    expect(zeroSeats.usedFallbackDefault).toBe(false);
    expect(zeroSeats.failClosedTriggered).toBe(false);
    expect(zeroSeats.matchedRuleIds).toEqual(["docs-safe"]);

    const twoSeats = combineApprovalRuleResults({
      defaultAction: "comment",
      rules: [makeRule({ ruleId: "peer-ok", action: "approve", seats: 2 })],
    });
    expect(twoSeats.verdict).toBe("approve");
    expect(twoSeats.requiredSeats).toBe(2);
    expect(twoSeats.usedFallbackDefault).toBe(false);
  });

  it("combines multiple matched rules by strictest verdict, max seats, and minimum 1 seat for non-approve", () => {
    const approveHighSeatsPlusComment = combineApprovalRuleResults({
      defaultAction: "approve",
      rules: [
        makeRule({ ruleId: "r-approve-4", action: "approve", seats: 4 }),
        makeRule({ ruleId: "r-comment-1", action: "comment", seats: 1 }),
        makeRule({ ruleId: "r-unmatched", action: "request_changes", seats: 9, deterministicMatched: false }),
      ],
    });
    expect(approveHighSeatsPlusComment.verdict).toBe("comment");
    expect(approveHighSeatsPlusComment.requiredSeats).toBe(4);
    expect(approveHighSeatsPlusComment.matchedRuleIds).toEqual(["r-approve-4", "r-comment-1"]);

    const commentZeroSeats = combineApprovalRuleResults({
      defaultAction: "approve",
      rules: [makeRule({ ruleId: "note-only", action: "comment", seats: 0 })],
    });
    expect(commentZeroSeats.verdict).toBe("comment");
    expect(commentZeroSeats.requiredSeats).toBe(1);

    const requestChangesZeroSeats = combineApprovalRuleResults({
      defaultAction: "approve",
      rules: [makeRule({ ruleId: "hard-stop", action: "request_changes", seats: 0 })],
    });
    expect(requestChangesZeroSeats.verdict).toBe("request_changes");
    expect(requestChangesZeroSeats.requiredSeats).toBe(1);

    const mixedAll = combineApprovalRuleResults({
      defaultAction: "approve",
      rules: [
        makeRule({ ruleId: "a", action: "approve", seats: 5 }),
        makeRule({ ruleId: "b", action: "request_changes", seats: 1, classifier: { kind: "passed" } }),
        makeRule({ ruleId: "c", action: "comment", seats: 3 }),
      ],
    });
    expect(mixedAll.verdict).toBe("request_changes");
    expect(mixedAll.requiredSeats).toBe(5);
    expect(mixedAll.matchedRuleIds).toEqual(["a", "b", "c"]);
  });

  it("preserves declaration order across ruleOutcomes, matchedRuleIds, erroredRuleIds, and duplicate error codes", () => {
    const res = combineApprovalRuleResults({
      defaultAction: "approve",
      rules: [
        makeRule({ ruleId: "z-err-1", classifier: { kind: "error", errorCode: "timeout" } }),
        makeRule({ ruleId: "a-match-1", action: "approve", seats: 0 }),
        makeRule({ ruleId: "m-err-2", classifier: { kind: "error", errorCode: "timeout" } }),
        makeRule({ ruleId: "b-match-2", action: "approve", seats: 0, classifier: { kind: "passed" } }),
      ],
    });
    expect(res.ruleOutcomes.map((o) => o.ruleId)).toEqual(["z-err-1", "a-match-1", "m-err-2", "b-match-2"]);
    expect(res.matchedRuleIds).toEqual(["a-match-1", "b-match-2"]);
    expect(res.erroredRuleIds).toEqual(["z-err-1", "m-err-2"]);
    expect(res.classifierErrors).toEqual(["timeout", "timeout"]);
  });
});

describe("combineApprovalRuleResults - fail-closed classifier errors", () => {
  it("prevents auto-approve on fallback or matched approve when any classifier errors", () => {
    const fallbackWithErr = combineApprovalRuleResults({
      defaultAction: "approve",
      rules: [
        makeRule({
          ruleId: "cls-err",
          action: "approve",
          seats: 0,
          classifier: { kind: "error", errorCode: "timeout" },
        }),
      ],
    });
    expect(fallbackWithErr.verdict).toBe("comment");
    expect(fallbackWithErr.requiredSeats).toBe(1);
    expect(fallbackWithErr.usedFallbackDefault).toBe(true);
    expect(fallbackWithErr.failClosedTriggered).toBe(true);

    const matchedApproveWithErr = combineApprovalRuleResults({
      defaultAction: "approve",
      rules: [
        makeRule({ ruleId: "fast-approve", action: "approve", seats: 0 }),
        makeRule({
          ruleId: "cls-err",
          action: "approve",
          seats: 0,
          classifier: { kind: "error", errorCode: "execution_failed" },
        }),
      ],
    });
    expect(matchedApproveWithErr.verdict).toBe("comment");
    expect(matchedApproveWithErr.requiredSeats).toBe(1);
    expect(matchedApproveWithErr.usedFallbackDefault).toBe(false);
    expect(matchedApproveWithErr.failClosedTriggered).toBe(true);
  });

  it("preserves stricter actions and higher seat counts declared on errored rules", () => {
    const errReqChanges = combineApprovalRuleResults({
      defaultAction: "approve",
      rules: [
        makeRule({ ruleId: "safe-ok", action: "approve", seats: 0 }),
        makeRule({
          ruleId: "security-check",
          action: "request_changes",
          seats: 3,
          classifier: { kind: "error", errorCode: "missing_definition" },
        }),
      ],
    });
    expect(errReqChanges.verdict).toBe("request_changes");
    expect(errReqChanges.requiredSeats).toBe(3);
    expect(errReqChanges.failClosedTriggered).toBe(true);

    const errCommentSeats4 = combineApprovalRuleResults({
      defaultAction: "approve",
      rules: [
        makeRule({ ruleId: "safe-ok", action: "approve", seats: 0 }),
        makeRule({
          ruleId: "deep-check",
          action: "comment",
          seats: 4,
          classifier: { kind: "error", errorCode: "invalid_outcome" },
        }),
      ],
    });
    expect(errCommentSeats4.verdict).toBe("comment");
    expect(errCommentSeats4.requiredSeats).toBe(4);
    expect(errCommentSeats4.failClosedTriggered).toBe(true);

    const errApproveSeats2 = combineApprovalRuleResults({
      defaultAction: "approve",
      rules: [
        makeRule({ ruleId: "safe-ok", action: "approve", seats: 0 }),
        makeRule({
          ruleId: "two-seat-cls",
          action: "approve",
          seats: 2,
          classifier: { kind: "error", errorCode: "empty_output" },
        }),
      ],
    });
    expect(errApproveSeats2.verdict).toBe("comment");
    expect(errApproveSeats2.requiredSeats).toBe(2);
    expect(errApproveSeats2.failClosedTriggered).toBe(true);
  });

  it("takes strictest action and max seats from different errored rules in either order", () => {
    const fastApprove = makeRule({ ruleId: "fast-approve", action: "approve", seats: 0 });
    const errReq = makeRule({
      ruleId: "err-req",
      action: "request_changes",
      seats: 1,
      classifier: { kind: "error", errorCode: "timeout" },
    });
    const errComment = makeRule({
      ruleId: "err-comment",
      action: "comment",
      seats: 8,
      classifier: { kind: "error", errorCode: "execution_failed" },
    });

    const forward = combineApprovalRuleResults({
      defaultAction: "approve",
      rules: [fastApprove, errReq, errComment],
    });
    expect(forward.verdict).toBe("request_changes");
    expect(forward.requiredSeats).toBe(8);
    expect(forward.usedFallbackDefault).toBe(false);
    expect(forward.failClosedTriggered).toBe(true);
    expect(forward.matchedRuleIds).toEqual(["fast-approve"]);
    expect(forward.erroredRuleIds).toEqual(["err-req", "err-comment"]);
    expect(forward.classifierErrors).toEqual(["timeout", "execution_failed"]);

    const reversed = combineApprovalRuleResults({
      defaultAction: "approve",
      rules: [fastApprove, errComment, errReq],
    });
    expect(reversed.verdict).toBe("request_changes");
    expect(reversed.requiredSeats).toBe(8);
    expect(reversed.usedFallbackDefault).toBe(false);
    expect(reversed.failClosedTriggered).toBe(true);
    expect(reversed.matchedRuleIds).toEqual(["fast-approve"]);
    expect(reversed.erroredRuleIds).toEqual(["err-comment", "err-req"]);
    expect(reversed.classifierErrors).toEqual(["execution_failed", "timeout"]);
  });

  it("does not downgrade stricter defaultAction when an approve classifier errors", () => {
    const res = combineApprovalRuleResults({
      defaultAction: "request_changes",
      rules: [
        makeRule({
          ruleId: "safe-cls",
          action: "approve",
          seats: 0,
          classifier: { kind: "error", errorCode: "budget_exceeded" },
        }),
      ],
    });
    expect(res.verdict).toBe("request_changes");
    expect(res.requiredSeats).toBe(1);
    expect(res.usedFallbackDefault).toBe(true);
    expect(res.failClosedTriggered).toBe(true);
  });

  it("accepts all allowlisted classifier error codes", () => {
    expect(APPROVAL_CLASSIFIER_ERROR_CODES).toEqual([
      "budget_exceeded",
      "timeout",
      "empty_output",
      "missing_verdict",
      "invalid_outcome",
      "missing_definition",
      "execution_failed",
      "classifier_error",
    ]);
    for (const errorCode of APPROVAL_CLASSIFIER_ERROR_CODES) {
      const res = combineApprovalRuleResults({
        defaultAction: "approve",
        rules: [
          makeRule({
            ruleId: `err-${errorCode.replace(/_/g, "-")}`,
            classifier: { kind: "error", errorCode },
          }),
        ],
      });
      expect(res.classifierErrors).toEqual([errorCode]);
      expect(res.verdict).toBe("comment");
      expect(res.failClosedTriggered).toBe(true);
    }
  });
});

describe("combineApprovalRuleResults - strict validation and adversarial hardening", () => {
  it("enforces deterministicMatched/classifier cross-field invariants", () => {
    for (const badKind of [
      { kind: "passed" },
      { kind: "failed" },
      { kind: "error", errorCode: "timeout" },
    ] satisfies EvaluatedClassifierInput[]) {
      expect(() =>
        combineApprovalRuleResults({
          defaultAction: "approve",
          rules: [makeRule({ ruleId: "bad-false", deterministicMatched: false, classifier: badKind })],
        }),
      ).toThrow(/deterministicMatched is false/i);
    }

    expect(() =>
      combineApprovalRuleResults({
        defaultAction: "approve",
        rules: [makeRule({ ruleId: "bad-true", deterministicMatched: true, classifier: { kind: "skipped" } })],
      }),
    ).toThrow(/cannot be "skipped"/i);
  });

  it("rejects duplicate, malformed, or reserved ruleId values", () => {
    expect(() =>
      combineApprovalRuleResults({
        defaultAction: "approve",
        rules: [makeRule({ ruleId: "dup-rule" }), makeRule({ ruleId: "dup-rule" })],
      }),
    ).toThrow(/Duplicate ruleId "dup-rule"/);

    const invalidIds = [
      "",
      "Upper",
      "a b",
      "a/b",
      "-leading",
      "_leading",
      "a".repeat(65),
      "__proto__",
      "constructor",
      "prototype",
      "bad\x1b[31mid\n",
      123 as unknown as string,
    ];
    for (const badId of invalidIds) {
      let msg = "";
      try {
        combineApprovalRuleResults({
          defaultAction: "approve",
          rules: [makeRule({ ruleId: badId })],
        });
      } catch (err) {
        msg = err instanceof Error ? err.message : String(err);
      }
      expect(msg).toMatch(/ruleId/);
      expect(msg).not.toMatch(/[\x00-\x1f\x7f]/);
    }
  });

  it("validates seats bounds, rejects invalid numbers, and normalizes -0 to +0", () => {
    for (const badSeats of [-1, MAX_RULE_SEATS + 1, 1.5, NaN, Infinity, -Infinity, "1", null]) {
      expect(() =>
        combineApprovalRuleResults({
          defaultAction: "approve",
          rules: [makeRule({ ruleId: "r1", seats: badSeats as number })],
        }),
      ).toThrow(/seats/i);
    }

    const negZeroRes = combineApprovalRuleResults({
      defaultAction: "approve",
      rules: [makeRule({ ruleId: "r-neg-zero", action: "approve", seats: -0 })],
    });
    expect(Object.is(negZeroRes.requiredSeats, 0)).toBe(true);
    expect(Object.is(negZeroRes.ruleOutcomes[0]!.seats, 0)).toBe(true);
  });

  it("enforces MAX_APPROVAL_RULES limit (100 succeeds, 101 fails)", () => {
    const okRules = Array.from({ length: MAX_APPROVAL_RULES }, (_, i) =>
      makeRule({ ruleId: `rule-${i}` }),
    );
    const okRes = combineApprovalRuleResults({ defaultAction: "approve", rules: okRules });
    expect(okRes.ruleOutcomes).toHaveLength(MAX_APPROVAL_RULES);

    const tooMany = [...okRules, makeRule({ ruleId: "rule-overflow" })];
    expect(() =>
      combineApprovalRuleResults({ defaultAction: "approve", rules: tooMany }),
    ).toThrow(/exceeds maximum/i);
  });

  it("rejects unknown, missing, or malformed properties and accepts valid null-prototype objects", () => {
    const nullProtoClassifier = Object.assign(Object.create(null), { kind: "passed" });
    const nullProtoRule = Object.assign(Object.create(null), {
      ruleId: "null-proto-rule",
      action: "approve",
      seats: 1,
      deterministicMatched: true,
      classifier: nullProtoClassifier,
    });
    const nullProtoInput = Object.assign(Object.create(null), {
      defaultAction: "comment",
      rules: [nullProtoRule],
    });
    const okNullProto = combineApprovalRuleResults(nullProtoInput);
    expect(okNullProto.verdict).toBe("approve");
    expect(okNullProto.requiredSeats).toBe(1);

    const badPayloads: unknown[] = [
      null,
      "not-an-object",
      [],
      { defaultAction: "approve" },
      { rules: [] },
      { defaultAction: "approve", rules: [], extraKey: 1 },
      {
        defaultAction: "approve",
        rules: [{ ruleId: "r1", action: "approve", seats: 0, deterministicMatched: true, classifier: { kind: "none" }, extra: 1 }],
      },
      {
        defaultAction: "approve",
        rules: [{ ruleId: "r1", action: "approve", seats: 0, deterministicMatched: true }],
      },
      {
        defaultAction: "approve",
        rules: [makeRule({ ruleId: "r1", classifier: { kind: "passed", errorCode: "timeout" } as unknown as EvaluatedClassifierInput })],
      },
      {
        defaultAction: "approve",
        rules: [makeRule({ ruleId: "r1", classifier: { kind: "error", errorCode: "timeout", extra: true } as unknown as EvaluatedClassifierInput })],
      },
      {
        defaultAction: "approve",
        rules: [makeRule({ ruleId: "r1", classifier: { kind: "error" } as unknown as EvaluatedClassifierInput })],
      },
      {
        defaultAction: "approve",
        rules: [makeRule({ ruleId: "r1", classifier: { kind: "error", errorCode: "not_in_allowlist" as never } })],
      },
      {
        defaultAction: "approve",
        rules: [makeRule({ ruleId: "r1", classifier: { kind: "unknown_kind" as never } })],
      },
    ];

    for (const payload of badPayloads) {
      expect(() => combineApprovalRuleResults(payload as never)).toThrow();
    }
  });

  it("rejects proxies, custom prototypes, getters, non-enumerable props, symbols, and non-dense arrays without invoking getters", () => {
    let getterCalled = 0;

    // 1. Proxies at every nesting level (including revoked Proxy)
    const baseRule = makeRule({ ruleId: "r1" });
    const ruleProxy = new Proxy(baseRule, {});
    const arrayProxy = new Proxy([baseRule], {});
    const inputProxy = new Proxy({ defaultAction: "approve" as const, rules: [] }, {});
    const classifierProxy = new Proxy({ kind: "none" as const }, {});
    const revocable = Proxy.revocable({ defaultAction: "approve" as const, rules: [] }, {});
    revocable.revoke();

    for (const proxied of [
      inputProxy,
      revocable.proxy,
      { defaultAction: "approve", rules: arrayProxy },
      { defaultAction: "approve", rules: [ruleProxy] },
      { defaultAction: "approve", rules: [makeRule({ ruleId: "r1", classifier: classifierProxy })] },
    ]) {
      expect(() => combineApprovalRuleResults(proxied as never)).toThrow();
    }

    // 2. Custom prototype objects & Array subclasses
    class CustomRule {
      ruleId = "r1";
      action = "approve" as const;
      seats = 0;
      deterministicMatched = true;
      classifier = { kind: "none" as const };
    }
    class SubArray<T> extends Array<T> {}
    const subRules = new SubArray<EvaluatedApprovalRuleInput>();
    subRules.push(baseRule);

    expect(() =>
      combineApprovalRuleResults({ defaultAction: "approve", rules: [new CustomRule() as never] }),
    ).toThrow(/prototype/i);
    expect(() =>
      combineApprovalRuleResults({
        defaultAction: "approve",
        rules: [makeRule({ ruleId: "r1", classifier: Object.create({ kind: "none" }) })],
      }),
    ).toThrow(/prototype/i);
    expect(() =>
      combineApprovalRuleResults({ defaultAction: "approve", rules: subRules }),
    ).toThrow(/Array\.prototype/);

    // 3. Accessors/getters (must NOT be evaluated)
    const objWithGetter = { defaultAction: "approve" as const, rules: [] };
    Object.defineProperty(objWithGetter, "rules", {
      enumerable: true,
      get() {
        getterCalled += 1;
        return [];
      },
    });
    expect(() => combineApprovalRuleResults(objWithGetter)).toThrow(/accessor/i);

    const clsWithGetter = {};
    Object.defineProperty(clsWithGetter, "kind", {
      enumerable: true,
      get() {
        getterCalled += 1;
        return "none";
      },
    });
    expect(() =>
      combineApprovalRuleResults({
        defaultAction: "approve",
        rules: [makeRule({ ruleId: "r1", classifier: clsWithGetter as never })],
      }),
    ).toThrow(/kind/i);

    const arrWithGetter = [baseRule];
    Object.defineProperty(arrWithGetter, 0, {
      enumerable: true,
      get() {
        getterCalled += 1;
        return baseRule;
      },
    });
    expect(() =>
      combineApprovalRuleResults({ defaultAction: "approve", rules: arrWithGetter }),
    ).toThrow(/data element/i);
    expect(getterCalled).toBe(0);

    // 4. Non-enumerable and symbol properties
    const nonEnumRule = makeRule({ ruleId: "r1" });
    Object.defineProperty(nonEnumRule, "seats", { value: 0, enumerable: false });
    expect(() =>
      combineApprovalRuleResults({ defaultAction: "approve", rules: [nonEnumRule] }),
    ).toThrow(/non-enumerable/i);

    const symRule = { ...baseRule, [Symbol("secret")]: true };
    expect(() =>
      combineApprovalRuleResults({ defaultAction: "approve", rules: [symRule] }),
    ).toThrow(/symbol/i);

    const symArr = [baseRule];
    Object.defineProperty(symArr, Symbol("tag"), { value: 1 });
    expect(() =>
      combineApprovalRuleResults({ defaultAction: "approve", rules: symArr }),
    ).toThrow(/symbol/i);

    // 5. Sparse arrays & expando array properties
    // eslint-disable-next-line no-sparse-arrays
    const sparse = [, baseRule] as unknown as EvaluatedApprovalRuleInput[];
    expect(() =>
      combineApprovalRuleResults({ defaultAction: "approve", rules: sparse }),
    ).toThrow(/dense array/i);

    const expandoArr = [baseRule] as EvaluatedApprovalRuleInput[] & { extra?: number };
    expandoArr.extra = 1;
    expect(() =>
      combineApprovalRuleResults({ defaultAction: "approve", rules: expandoArr }),
    ).toThrow(/dense array|unexpected/i);

    const sneakySparseExpando = new Array(2) as unknown[];
    sneakySparseExpando[1] = baseRule;
    Object.defineProperty(sneakySparseExpando, "00", { value: baseRule, enumerable: true });
    expect(() =>
      combineApprovalRuleResults({ defaultAction: "approve", rules: sneakySparseExpando as never }),
    ).toThrow(/unexpected non-index|dense array/i);
  });

  it("never echoes raw untrusted control or ANSI escape sequences in thrown error messages", () => {
    const evilText = "bad\x1b[31m\r\n\x07value";
    const maliciousCases: unknown[] = [
      { defaultAction: evilText, rules: [] },
      { defaultAction: "approve", rules: [], [evilText]: 1 },
      {
        defaultAction: "approve",
        rules: [{ ruleId: "r1", action: evilText, seats: 0, deterministicMatched: true, classifier: { kind: "none" } }],
      },
      {
        defaultAction: "approve",
        rules: [{ ruleId: "r1", action: "approve", seats: 0, deterministicMatched: true, classifier: { kind: evilText } }],
      },
      {
        defaultAction: "approve",
        rules: [{ ruleId: "r1", action: "approve", seats: 0, deterministicMatched: true, classifier: { kind: "error", errorCode: evilText } }],
      },
    ];

    for (const c of maliciousCases) {
      let msg = "";
      try {
        combineApprovalRuleResults(c as never);
      } catch (err) {
        msg = err instanceof Error ? err.message : String(err);
      }
      expect(msg.length).toBeGreaterThan(0);
      expect(msg).not.toMatch(/[\x00-\x1f\x7f]/);
    }
  });

  it("returns deeply frozen outputs immune to subsequent caller input mutation", () => {
    const classifier = { kind: "error" as const, errorCode: "timeout" as const };
    const rules: EvaluatedApprovalRuleInput[] = [
      makeRule({ ruleId: "ok-rule", action: "approve", seats: 0 }),
      { ruleId: "err-rule", action: "request_changes", seats: 3, deterministicMatched: true, classifier },
    ];
    const input = { defaultAction: "approve" as const, rules };
    const result = combineApprovalRuleResults(input);

    // Mutate caller structures post-call
    (input as { defaultAction: ApprovalAction }).defaultAction = "comment";
    rules.push(makeRule({ ruleId: "late-rule", action: "approve", seats: 9 }));
    (classifier as { errorCode: string }).errorCode = "budget_exceeded";

    expect(result.verdict).toBe("request_changes");
    expect(result.requiredSeats).toBe(3);
    expect(result.matchedRuleIds).toEqual(["ok-rule"]);
    expect(result.erroredRuleIds).toEqual(["err-rule"]);
    expect(result.classifierErrors).toEqual(["timeout"]);
    expect(result.ruleOutcomes).toHaveLength(2);

    expect(Object.isFrozen(result)).toBe(true);
    expect(Object.isFrozen(result.matchedRuleIds)).toBe(true);
    expect(Object.isFrozen(result.erroredRuleIds)).toBe(true);
    expect(Object.isFrozen(result.classifierErrors)).toBe(true);
    expect(Object.isFrozen(result.ruleOutcomes)).toBe(true);
    for (const outcome of result.ruleOutcomes) {
      expect(Object.isFrozen(outcome)).toBe(true);
    }
  });

  it("rejects accessor descriptors even when Object.prototype.value is polluted without invoking getters", () => {
    const proto = Object.prototype as Record<string, unknown>;
    const hadValue = Object.hasOwn(proto, "value");
    const prevValueDesc = Object.getOwnPropertyDescriptor(proto, "value");
    let getterCalls = 0;

    // Construct accessor-bearing inputs cleanly before polluting Object.prototype.value.
    const ruleWithGetter = {
      ruleId: "strict-rule",
      action: "request_changes" as const,
      seats: 3,
      deterministicMatched: true,
      classifier: { kind: "none" as const },
    };
    Object.defineProperty(ruleWithGetter, "deterministicMatched", {
      enumerable: true,
      get() {
        getterCalls += 1;
        return true;
      },
    });

    const rulesWithElementGetter: unknown[] = [makeRule({ ruleId: "errored", action: "approve", seats: 0 })];
    Object.defineProperty(rulesWithElementGetter, 0, {
      enumerable: true,
      get() {
        getterCalls += 1;
        return makeRule({
          ruleId: "errored",
          classifier: { kind: "error", errorCode: "timeout" },
        });
      },
    });

    const clsWithKindGetter = {};
    Object.defineProperty(clsWithKindGetter, "kind", {
      enumerable: true,
      get() {
        getterCalls += 1;
        return "error";
      },
    });

    const captureError = (fn: () => unknown): unknown => {
      try {
        fn();
        return null;
      } catch (err) {
        return err;
      }
    };

    let err1: unknown = null;
    let err2: unknown = null;
    let err3: unknown = null;

    try {
      // 1. Polluted Object.prototype.value must not mask a getter on deterministicMatched.
      Object.defineProperty(proto, "value", {
        value: false,
        configurable: true,
        writable: true,
        enumerable: false,
      });
      err1 = captureError(() =>
        combineApprovalRuleResults({
          defaultAction: "approve",
          rules: [makeRule({ ruleId: "fast-approve", action: "approve", seats: 0 }), ruleWithGetter],
        }),
      );

      // 2. Polluted Object.prototype.value must not replace an accessor element in rules[].
      Object.defineProperty(proto, "value", {
        value: makeRule({ ruleId: "benign-fake", action: "approve", seats: 0 }),
        configurable: true,
        writable: true,
        enumerable: false,
      });
      err2 = captureError(() =>
        combineApprovalRuleResults({
          defaultAction: "approve",
          rules: rulesWithElementGetter as EvaluatedApprovalRuleInput[],
        }),
      );

      // 3. Polluted Object.prototype.value must not mask an accessor on classifier.kind.
      Object.defineProperty(proto, "value", {
        value: "none",
        configurable: true,
        writable: true,
        enumerable: false,
      });
      err3 = captureError(() =>
        combineApprovalRuleResults({
          defaultAction: "approve",
          rules: [makeRule({ ruleId: "cls-getter", classifier: clsWithKindGetter as never })],
        }),
      );
    } finally {
      if (hadValue && prevValueDesc) {
        Object.defineProperty(proto, "value", prevValueDesc);
      } else {
        delete proto.value;
      }
    }

    expect(err1).toBeInstanceOf(Error);
    expect((err1 as Error).message).toMatch(/accessor/i);
    expect(err2).toBeInstanceOf(Error);
    expect((err2 as Error).message).toMatch(/data element/i);
    expect(err3).toBeInstanceOf(Error);
    expect((err3 as Error).message).toMatch(/kind/i);
    expect(getterCalls).toBe(0);
  });

  it("handles valid input safely when Object.prototype.get or Object.prototype.set is polluted", () => {
    const proto = Object.prototype as Record<string, unknown>;
    const hadGet = Object.hasOwn(proto, "get");
    const prevGetDesc = Object.getOwnPropertyDescriptor(proto, "get");
    const hadSet = Object.hasOwn(proto, "set");
    const prevSetDesc = Object.getOwnPropertyDescriptor(proto, "set");

    let withGetPolluted: ReturnType<typeof combineApprovalRuleResults>;
    let withSetPolluted: ReturnType<typeof combineApprovalRuleResults>;

    try {
      Object.defineProperty(proto, "get", {
        value: () => "polluted-get",
        configurable: true,
        writable: true,
        enumerable: false,
      });
      withGetPolluted = combineApprovalRuleResults({
        defaultAction: "comment",
        rules: [
          makeRule({
            ruleId: "ok-under-get",
            action: "approve",
            seats: 2,
            classifier: { kind: "passed" },
          }),
        ],
      });

      delete proto.get;
      Object.defineProperty(proto, "set", {
        value: () => {
          throw new Error("polluted set called");
        },
        configurable: true,
        writable: true,
        enumerable: false,
      });
      withSetPolluted = combineApprovalRuleResults({
        defaultAction: "approve",
        rules: [
          makeRule({
            ruleId: "err-under-set",
            action: "request_changes",
            seats: 4,
            classifier: { kind: "error", errorCode: "timeout" },
          }),
        ],
      });
    } finally {
      if (hadGet && prevGetDesc) {
        Object.defineProperty(proto, "get", prevGetDesc);
      } else {
        delete proto.get;
      }
      if (hadSet && prevSetDesc) {
        Object.defineProperty(proto, "set", prevSetDesc);
      } else {
        delete proto.set;
      }
    }

    expect(withGetPolluted.verdict).toBe("approve");
    expect(withGetPolluted.requiredSeats).toBe(2);
    expect(withSetPolluted.verdict).toBe("request_changes");
    expect(withSetPolluted.requiredSeats).toBe(4);
    expect(withSetPolluted.failClosedTriggered).toBe(true);
  });
});
