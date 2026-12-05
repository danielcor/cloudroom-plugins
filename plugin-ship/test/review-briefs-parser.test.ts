import { describe, expect, it } from "vitest";
import {
  buildReviewBrief,
  buildSolLoopBrief,
  buildToolFreeBrief,
  parseReviewReply,
  type PriorReviewFinding,
} from "../src/review/briefs-parser.js";

const HEAD_SHA = "a".repeat(40);
const BASE_SHA = "b".repeat(40);
const SHA256_HEAD = "c".repeat(64);

function makePriorFinding(overrides: Partial<PriorReviewFinding> = {}): PriorReviewFinding {
  return {
    severity: "MAJOR",
    file: "src/a.ts",
    line: 10,
    claim: "Missing null check before dereference",
    ...overrides,
  };
}

describe("review brief builders and strict reply parser (PR 3A-1a)", () => {
  it("builds review, tool-free, and sol-loop briefs preserving trailing patch spaces, score bands, and valid prior lines", () => {
    const trailingSpaceDiff = "+ export const a = 1;\n+ trailing hard break  ";
    const triad = buildReviewBrief({
      repoSlug: "octocat/repo",
      baseSha: BASE_SHA,
      headSha: HEAD_SHA,
      intent: "Add feature",
      diffText: trailingSpaceDiff,
    });
    expect(triad).toContain(`Head: ${HEAD_SHA}`);
    expect(triad).toContain(`${trailingSpaceDiff}\nIf git rev-parse HEAD`);
    expect(triad).toContain("VERDICT: APPROVE or CHANGES (exact keyword only; APPROVE only with zero findings)");
    expect(triad).toContain("the highest-severity finding determines the band (0-4 if any BLOCKER, 5-7 if highest is MAJOR, 8-9 if only MINOR/NIT)");
    expect(triad).toContain('F1 [BLOCKER|MAJOR|MINOR|NIT] "<relative-file>"[:<line>]');

    expect(
      buildReviewBrief({
        repoSlug: "octocat/repo",
        baseSha: BASE_SHA,
        headSha: HEAD_SHA,
        intent: "Empty",
        diffText: "   \n\t  ",
      }),
    ).toContain("(empty diff)");

    const toolFree = buildToolFreeBrief(triad);
    expect(toolFree).toContain("Tool-free mode");
    expect(toolFree).toContain(triad);

    const solBrief = buildSolLoopBrief({
      repoSlug: "octocat/repo",
      baseSha: BASE_SHA,
      headSha: HEAD_SHA,
      intent: "Fix findings",
      diffText: trailingSpaceDiff,
      round: 2,
      priorFindings: [
        makePriorFinding({ file: "docs/Release Notes.md", line: 12, claim: "Null deref" }),
        makePriorFinding({ file: "src/b.ts", line: 0, claim: "Zero line omitted" }),
        makePriorFinding({ file: "src/c.ts", line: -3, claim: "Negative line omitted" }),
        makePriorFinding({ file: "src/d.ts", line: null, claim: "Null line omitted" }),
      ],
    });
    expect(solBrief).toContain("Prior findings ledger");
    expect(solBrief).toContain('[MAJOR] "docs/Release Notes.md":12 Null deref');
    expect(solBrief).toContain('[MAJOR] "src/b.ts" Zero line omitted');
    expect(solBrief).toContain('[MAJOR] "src/c.ts" Negative line omitted');
    expect(solBrief).toContain('[MAJOR] "src/d.ts" Null line omitted');
    expect(solBrief).toContain(`${trailingSpaceDiff}\nRead surrounding code`);
    expect(solBrief).toContain('S1 [blocker|should|nit] "<relative-file>"[:<line>]');
    expect(solBrief).toContain("the highest-severity finding determines the band (0-4 if any blocker, 5-7 if highest is should, 8-9 if only nit)");
  });

  it("enforces bare verdicts, ASCII tokens, isolated grammars, headers, score bands, and control/surrogate checks", () => {
    const validTriadApprove = [
      "```",
      `HEAD: ${HEAD_SHA}`,
      "CONTEXT: checkout",
      "VERDICT: APPROVE",
      "SCORE: 10/10",
      "```",
    ].join("\n");
    expect(
      parseReviewReply(validTriadApprove, {
        expectedHeadSha: HEAD_SHA,
        allowedContexts: ["checkout", "diff-only"],
      }),
    ).toEqual({
      ok: true,
      headSha: HEAD_SHA,
      context: "checkout",
      verdict: "APPROVE",
      score: 10,
      findings: [],
      error: null,
    });

    // Reject qualifiers on both APPROVE and CHANGES verdicts
    expect(
      parseReviewReply(
        `HEAD: ${HEAD_SHA}\nCONTEXT: checkout\nVERDICT: APPROVE (do not merge, pending fixes)\nSCORE: 10/10`,
        { expectedHeadSha: HEAD_SHA, allowedContexts: ["checkout"] },
      ).ok,
    ).toBe(false);
    expect(
      parseReviewReply(
        `HEAD: ${HEAD_SHA}\nCONTEXT: checkout\nVERDICT: CHANGES (minor)\nSCORE: 8/10\nF1 [NIT] "src/a.ts":1 Nit. Evidence: e. Fix: f`,
        { expectedHeadSha: HEAD_SHA, allowedContexts: ["checkout"] },
      ).ok,
    ).toBe(false);

    // Valid strict Sol approve & changes
    expect(
      parseReviewReply(
        `HEAD: ${HEAD_SHA}\nCONTEXT: diff-only\nVERDICT: APPROVE\nSCORE: 10/10`,
        { expectedHeadSha: HEAD_SHA, allowedContexts: ["diff-only"], allowSolFormat: true },
      ).ok,
    ).toBe(true);

    const strictSolReply = [
      `HEAD: ${SHA256_HEAD}`,
      "CONTEXT: diff-only",
      "VERDICT: CHANGES",
      "SCORE: 3/10",
      'S1 [blocker] "src/a.ts":42 Missing auth check. Fix: Require verifyAuth()',
    ].join("\n");
    const parsedStrictSol = parseReviewReply(strictSolReply, {
      expectedHeadSha: SHA256_HEAD,
      allowedContexts: ["diff-only"],
      allowSolFormat: true,
    });
    expect(parsedStrictSol.ok).toBe(true);
    expect(parsedStrictSol.context).toBe("diff-only");
    expect(parsedStrictSol.score).toBe(3);
    expect(parsedStrictSol.findings[0]?.severity).toBe("BLOCKER");

    // Unicode lookalikes ([ſhould], checKout) and unknown severities ([unknown]) must be rejected
    for (const badTokenReply of [
      `HEAD: ${HEAD_SHA}\nCONTEXT: diff-only\nVERDICT: CHANGES\nSCORE: 8/10\nS1 [\u017Fhould] "src/a.ts":1 Unicode long-s. Fix: f`,
      `HEAD: ${HEAD_SHA}\nCONTEXT: diff-only\nVERDICT: CHANGES\nSCORE: 6/10\nS1 [\u017Fhould] "src/a.ts":1 Unicode long-s. Fix: f`,
      `HEAD: ${HEAD_SHA}\nCONTEXT: diff-only\nVERDICT: CHANGES\nSCORE: 8/10\nS1 [unknown] "src/a.ts":1 Unknown sev. Fix: f`,
      `HEAD: ${HEAD_SHA}\nCONTEXT: chec\u212Aout\nVERDICT: APPROVE\nSCORE: 10/10`,
    ]) {
      expect(
        parseReviewReply(badTokenReply, {
          expectedHeadSha: HEAD_SHA,
          allowedContexts: ["checkout", "diff-only"],
          allowSolFormat: true,
        }).ok,
      ).toBe(false);
    }

    // Isolate Triad vs Sol grammars
    expect(
      parseReviewReply(
        `HEAD: ${HEAD_SHA}\nCONTEXT: checkout\nVERDICT: CHANGES\nSCORE: 3/10\nF1 [BLOCKER] "src/a.ts":1 Wrong grammar in Sol mode. Evidence: e. Fix: f`,
        { expectedHeadSha: HEAD_SHA, allowedContexts: ["checkout"], allowSolFormat: true },
      ).ok,
    ).toBe(false);
    expect(
      parseReviewReply(strictSolReply, {
        expectedHeadSha: SHA256_HEAD,
        allowedContexts: ["diff-only"],
      }).ok,
    ).toBe(false);

    // Missing required headers
    expect(
      parseReviewReply(`CONTEXT: diff-only\nVERDICT: APPROVE\nSCORE: 10/10`, {
        expectedHeadSha: HEAD_SHA,
        allowedContexts: ["diff-only"],
      }),
    ).toMatchObject({ ok: false, error: "missing HEAD header" });
    expect(
      parseReviewReply(`HEAD: ${HEAD_SHA}\nVERDICT: APPROVE\nSCORE: 10/10`, {
        expectedHeadSha: HEAD_SHA,
        allowedContexts: ["diff-only"],
        allowSolFormat: true,
      }),
    ).toMatchObject({ ok: false, error: "missing CONTEXT header" });
    expect(
      parseReviewReply(`HEAD: ${HEAD_SHA}\nCONTEXT: diff-only\nSCORE: 10/10`, {
        expectedHeadSha: HEAD_SHA,
        allowedContexts: ["diff-only"],
      }),
    ).toMatchObject({ ok: false, error: "missing VERDICT header" });
    expect(
      parseReviewReply(`HEAD: ${HEAD_SHA}\nCONTEXT: diff-only\nVERDICT: APPROVE`, {
        expectedHeadSha: HEAD_SHA,
        allowedContexts: ["diff-only"],
        allowSolFormat: true,
      }),
    ).toMatchObject({ ok: false, error: "missing SCORE header" });

    // Invisible, C1 controls, lone surrogates, nested code fences
    for (const badRaw of [
      `HEAD: ${HEAD_SHA}\u200B\nCONTEXT: checkout\nVERDICT: APPROVE\nSCORE: 10/10`,
      `HEAD: ${HEAD_SHA}\u0085\nCONTEXT: checkout\nVERDICT: APPROVE\nSCORE: 10/10`,
      `HEAD: ${HEAD_SHA}\uD800\nCONTEXT: checkout\nVERDICT: APPROVE\nSCORE: 10/10`,
      `\`\`\`\nHEAD: ${HEAD_SHA}\n\`\`\`\nCONTEXT: checkout\nVERDICT: APPROVE\nSCORE: 10/10`,
    ]) {
      expect(
        parseReviewReply(badRaw, { expectedHeadSha: HEAD_SHA, allowedContexts: ["checkout"] }).ok,
      ).toBe(false);
    }

    // S1: Accept CRLF line endings; reject tabs and bare CR controls
    expect(
      parseReviewReply(
        `HEAD: ${HEAD_SHA}\r\nCONTEXT: checkout\r\nVERDICT: APPROVE\r\nSCORE: 10/10\r\n`,
        { expectedHeadSha: HEAD_SHA, allowedContexts: ["checkout"] },
      ).ok,
    ).toBe(true);
    for (const badCtrl of [
      `HEAD: ${HEAD_SHA}\rCONTEXT: checkout\nVERDICT: APPROVE\nSCORE: 10/10`,
      `HEAD: ${HEAD_SHA}\nCONTEXT: checkout\r\nVERDICT: APPROVE\r\nSCORE: 10/10\r`,
      `HEAD:\t${HEAD_SHA}\nCONTEXT: checkout\nVERDICT: APPROVE\nSCORE: 10/10`,
      `HEAD: ${HEAD_SHA}\nCONTEXT: checkout\nVERDICT: CHANGES\nSCORE: 8/10\nF1 [NIT]\t"src/a.ts":1 Nit. Evidence: e. Fix: f`,
    ]) {
      expect(
        parseReviewReply(badCtrl, { expectedHeadSha: HEAD_SHA, allowedContexts: ["checkout"] }).ok,
      ).toBe(false);
    }

    // S2: Require exact uppercase APPROVE / CHANGES
    for (const lowerVerdict of [
      `HEAD: ${HEAD_SHA}\nCONTEXT: checkout\nVERDICT: approve\nSCORE: 10/10`,
      `HEAD: ${HEAD_SHA}\nCONTEXT: checkout\nVERDICT: Approve\nSCORE: 10/10`,
      `HEAD: ${HEAD_SHA}\nCONTEXT: checkout\nVERDICT: changes\nSCORE: 8/10\nF1 [NIT] "src/a.ts":1 Nit. Evidence: e. Fix: f`,
      `HEAD: ${HEAD_SHA}\nCONTEXT: checkout\nVERDICT: Changes\nSCORE: 8/10\nF1 [NIT] "src/a.ts":1 Nit. Evidence: e. Fix: f`,
    ]) {
      expect(
        parseReviewReply(lowerVerdict, { expectedHeadSha: HEAD_SHA, allowedContexts: ["checkout"] }).ok,
      ).toBe(false);
    }

    // S3: Highest-severity finding determines band when BLOCKER + MAJOR coexist
    expect(
      parseReviewReply(
        [
          `HEAD: ${HEAD_SHA}`,
          "CONTEXT: checkout",
          "VERDICT: CHANGES",
          "SCORE: 3/10",
          'F1 [MAJOR] "src/a.ts":1 Major. Evidence: e1. Fix: f1',
          'F2 [BLOCKER] "src/b.ts":2 Blocker. Evidence: e2. Fix: f2',
        ].join("\n"),
        { expectedHeadSha: HEAD_SHA, allowedContexts: ["checkout"] },
      ).ok,
    ).toBe(true);
    expect(
      parseReviewReply(
        [
          `HEAD: ${HEAD_SHA}`,
          "CONTEXT: checkout",
          "VERDICT: CHANGES",
          "SCORE: 6/10",
          'F1 [MAJOR] "src/a.ts":1 Major. Evidence: e1. Fix: f1',
          'F2 [BLOCKER] "src/b.ts":2 Blocker. Evidence: e2. Fix: f2',
        ].join("\n"),
        { expectedHeadSha: HEAD_SHA, allowedContexts: ["checkout"] },
      ).ok,
    ).toBe(false);

    // S4 & score bands: Duplicate/out-of-order headers, duplicate finding IDs, APPROVE/CHANGES score band boundaries
    for (const badSemantics of [
      `HEAD: ${HEAD_SHA}\nHEAD: ${HEAD_SHA}\nCONTEXT: checkout\nVERDICT: APPROVE\nSCORE: 10/10`,
      `VERDICT: APPROVE\nCONTEXT: checkout\nSCORE: 10/10\nHEAD: ${HEAD_SHA}`,
      `HEAD: ${HEAD_SHA}\nVERDICT: APPROVE\nCONTEXT: checkout\nSCORE: 10/10`,
      `HEAD: ${HEAD_SHA}\nCONTEXT: checkout\nSCORE: 10/10\nVERDICT: APPROVE`,
      `HEAD: ${HEAD_SHA}\nCONTEXT: checkout\nVERDICT: CHANGES\nF1 [NIT] "src/a.ts":1 Nit. Evidence: e. Fix: f\nSCORE: 8/10`,
      `HEAD: ${HEAD_SHA}\nCONTEXT: checkout\nVERDICT: APPROVE\nSCORE: 9/10`,
      `HEAD: ${HEAD_SHA}\nCONTEXT: checkout\nVERDICT: CHANGES\nSCORE: 8/10`,
      `HEAD: ${HEAD_SHA}\nCONTEXT: checkout\nVERDICT: CHANGES\nSCORE: 5/10\nF1 [BLOCKER] "src/a.ts":1 B. Evidence: e. Fix: f`,
      `HEAD: ${HEAD_SHA}\nCONTEXT: checkout\nVERDICT: CHANGES\nSCORE: 8/10\nF1 [MAJOR] "src/a.ts":1 M. Evidence: e. Fix: f`,
      `HEAD: ${HEAD_SHA}\nCONTEXT: checkout\nVERDICT: CHANGES\nSCORE: 10/10\nF1 [NIT] "src/a.ts":1 N. Evidence: e. Fix: f`,
      `HEAD: ${HEAD_SHA}\nCONTEXT: checkout\nVERDICT: CHANGES\nSCORE: 6/10\nF1 [MAJOR] "src/a.ts":1 One. Evidence: e1. Fix: f1\nF1 [MINOR] "src/b.ts":2 Dup. Evidence: e2. Fix: f2`,
    ]) {
      expect(
        parseReviewReply(badSemantics, { expectedHeadSha: HEAD_SHA, allowedContexts: ["checkout"] }).ok,
      ).toBe(false);
    }

    // S5: Enforce Triad 40-line cap after fence unwrapping and before blank-line filtering; Sol format allows >40
    const mkTriadFindings = (count: number) =>
      Array.from({ length: count }, (_, idx) => `F${idx + 1} [NIT] "src/a.ts":${idx + 1} Nit ${idx + 1}. Evidence: e. Fix: f`);
    const triad40 = [
      `HEAD: ${HEAD_SHA}`,
      "CONTEXT: checkout",
      "VERDICT: CHANGES",
      "SCORE: 8/10",
      ...mkTriadFindings(36),
    ].join("\n");
    expect(parseReviewReply(triad40, { expectedHeadSha: HEAD_SHA, allowedContexts: ["checkout"] }).ok).toBe(true);
    expect(
      parseReviewReply(`\`\`\`\n${triad40}\n\`\`\``, { expectedHeadSha: HEAD_SHA, allowedContexts: ["checkout"] }).ok,
    ).toBe(true);
    // S6: Allow single optional final newline on unfenced 40-line Triad reply
    expect(
      parseReviewReply(`${triad40}\n`, { expectedHeadSha: HEAD_SHA, allowedContexts: ["checkout"] }).ok,
    ).toBe(true);

    const triad41Findings = [
      `HEAD: ${HEAD_SHA}`,
      "CONTEXT: checkout",
      "VERDICT: CHANGES",
      "SCORE: 8/10",
      ...mkTriadFindings(37),
    ].join("\n");
    const triad41WithBlanks = [
      `HEAD: ${HEAD_SHA}`,
      "CONTEXT: checkout",
      "VERDICT: CHANGES",
      "SCORE: 8/10",
      ...Array.from({ length: 36 }, () => ""),
      'F1 [NIT] "src/a.ts":1 Nit. Evidence: e. Fix: f',
    ].join("\n");
    for (const overLimit of [
      triad41Findings,
      `\`\`\`\n${triad41Findings}\n\`\`\``,
      triad41WithBlanks,
      `\`\`\`\n${triad41WithBlanks}\n\`\`\``,
      `\n${triad40}`,
      `${triad40}\n\n`,
      `${triad40}\n   `,
      `${triad40}\n   \n`,
    ]) {
      expect(
        parseReviewReply(overLimit, { expectedHeadSha: HEAD_SHA, allowedContexts: ["checkout"] }).ok,
      ).toBe(false);
    }

    const sol41 = [
      `HEAD: ${HEAD_SHA}`,
      "CONTEXT: checkout",
      "VERDICT: CHANGES",
      "SCORE: 8/10",
      ...Array.from({ length: 37 }, (_, idx) => `S${idx + 1} [nit] "src/a.ts":${idx + 1} Nit ${idx + 1}. Fix: f`),
    ].join("\n");
    expect(
      parseReviewReply(sol41, { expectedHeadSha: HEAD_SHA, allowedContexts: ["checkout"], allowSolFormat: true }).ok,
    ).toBe(true);

    // S7: Large Sol finding list (>125k items) must not overflow call stack via Math.max(...spread)
    const sol130k = [
      `HEAD: ${HEAD_SHA}`,
      "CONTEXT: checkout",
      "VERDICT: CHANGES",
      "SCORE: 8/10",
      ...Array.from({ length: 130_000 }, (_, idx) => `S${idx + 1} [nit] "src/a.ts":1 Nit. Fix: f`),
    ].join("\n");
    const largeSolResult = parseReviewReply(sol130k, {
      expectedHeadSha: HEAD_SHA,
      allowedContexts: ["checkout"],
      allowSolFormat: true,
    });
    expect(largeSolResult.ok).toBe(true);
    expect(largeSolResult.verdict).toBe("CHANGES");
    expect(largeSolResult.score).toBe(8);
    expect(largeSolResult.findings).toHaveLength(130_000);
  });

  it("canonicalizes valid relative paths (preserving internal backslashes) and rejects canonical leading backslashes and path hazards (S11)", () => {
    const validQuoted = parseReviewReply(
      [
        `HEAD: ${SHA256_HEAD}`,
        "CONTEXT: checkout",
        "VERDICT: CHANGES",
        "SCORE: 3/10",
        'F1 [BLOCKER] "docs/Release Notes.md":26 Missing note. Evidence: empty. Fix: Document step',
        'F2 [MAJOR] "a:b.ts":5 Bare colon path accepted. Evidence: colon. Fix: Keep valid',
        'F3 [MAJOR] "./a:b.ts":6 Dotted colon path canonicalized. Evidence: colon. Fix: Keep valid',
        'F4 [MINOR] "src\\\\Reader.ts" Internal backslash kept. Evidence: e. Fix: f',
        'F5 [MINOR] "./src\\\\Reader.ts":9 Dotted internal backslash canonicalized. Evidence: e. Fix: f',
        'F6 [NIT] "src/./\\\\settings.ts":11 Subdir backslash preserved. Evidence: e. Fix: f',
      ].join("\n"),
      { expectedHeadSha: SHA256_HEAD, allowedContexts: ["checkout"] },
    );
    expect(validQuoted.ok).toBe(true);
    expect(validQuoted.findings.map((f) => [f.id, f.file, f.line])).toEqual([
      ["F1", "docs/Release Notes.md", 26],
      ["F2", "a:b.ts", 5],
      ["F3", "a:b.ts", 6],
      ["F4", "src\\Reader.ts", null],
      ["F5", "src\\Reader.ts", 9],
      ["F6", "src/\\settings.ts", 11],
    ]);

    // S11: Reject raw AND canonicalized leading backslashes plus traversal, drive paths, unquoted, bad lines, and F0/S0
    for (const badFinding of [
      'F1 [MAJOR] "\\\\settings.ts":10 Raw leading backslash. Evidence: x. Fix: y',
      'F1 [MAJOR] "./\\\\settings.ts":10 Canonical leading backslash ./\\. Evidence: x. Fix: y',
      'F1 [MAJOR] "././\\\\settings.ts":10 Canonical leading backslash ././\\. Evidence: x. Fix: y',
      'F1 [MAJOR] ".//\\\\settings.ts":10 Canonical leading backslash .//\\. Evidence: x. Fix: y',
      'F1 [MAJOR] "./\\\\":10 Bare canonical backslash. Evidence: x. Fix: y',
      "F1 [MAJOR] docs/Release Notes.md:26 Unquoted spaced path. Evidence: x. Fix: y",
      "F1 [MAJOR] src/a.ts:10 Unquoted simple path. Evidence: x. Fix: y",
      'F1 [MAJOR] "src/a.ts:10 Unterminated quote. Evidence: x. Fix: y',
      'F1 [MAJOR] "../secret.ts":10 Bad path. Evidence: x. Fix: y',
      'F1 [MAJOR] "/etc/passwd":10 Abs path. Evidence: x. Fix: y',
      'F1 [MAJOR] "C:/a.ts":5 Drive slash. Evidence: x. Fix: y',
      'F1 [MAJOR] "./C:/a.ts":5 Dotted drive slash. Evidence: x. Fix: y',
      'F1 [MAJOR] "C:\\\\a.ts":5 Drive backslash. Evidence: x. Fix: y',
      'F1 [MAJOR] "./C:\\\\a.ts":5 Dotted drive backslash. Evidence: x. Fix: y',
      'F1 [MAJOR] "./":10 Dot slash. Evidence: x. Fix: y',
      'F1 [MAJOR] "./.":10 Dot slash dot. Evidence: x. Fix: y',
      'F1 [MAJOR] "src/":10 Trailing slash. Evidence: x. Fix: y',
      'F1 [MAJOR] "a/.":10 Trailing dot segment. Evidence: x. Fix: y',
      'F1 [MAJOR] "src/\\u200Ba.ts":10 Escaped invisible. Evidence: x. Fix: y',
      'F1 [MAJOR] "src/\\na.ts":10 Escaped newline. Evidence: x. Fix: y',
      'F1 [MAJOR] "src/\\u0085a.ts":10 Escaped C1 control. Evidence: x. Fix: y',
      'F1 [MAJOR] "src/\\uD800a.ts":10 Escaped lone surrogate. Evidence: x. Fix: y',
      'F1 [MAJOR] "src/a.ts":0 Zero line. Evidence: x. Fix: y',
      'F1 [MAJOR] "src/a.ts":abc Non-numeric line. Evidence: x. Fix: y',
      'F0 [MAJOR] "src/a.ts":10 Zero finding id. Evidence: x. Fix: y',
    ]) {
      expect(
        parseReviewReply(`HEAD: ${HEAD_SHA}\nCONTEXT: diff-only\nVERDICT: CHANGES\nSCORE: 6/10\n${badFinding}`, {
          expectedHeadSha: HEAD_SHA,
          allowedContexts: ["diff-only"],
        }).ok,
      ).toBe(false);
    }

    expect(
      parseReviewReply(
        `HEAD: ${SHA256_HEAD}\nCONTEXT: diff-only\nVERDICT: CHANGES\nSCORE: 6/10\nS0 [should] "src/a.ts":10 Zero id. Fix: y`,
        {
          expectedHeadSha: SHA256_HEAD,
          allowedContexts: ["diff-only"],
          allowSolFormat: true,
        },
      ).ok,
    ).toBe(false);
  });
});
