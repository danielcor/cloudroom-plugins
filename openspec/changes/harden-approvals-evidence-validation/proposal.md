# Harden approvals evidence validation

## Why

PR 5B-4b2 still permits incomplete classifier evidence to influence approval when a modified-file diff exceeds the bounded Myers cutoff. The validator also allocates full line arrays before enforcing existing content-size limits, creating avoidable memory pressure.

## What Changes

- Fail closed when reported line counts fall below the minimum or trimmed delete-all/insert-all upper-bound edit calculation.
- Enforce per-file and cumulative content-byte limits before splitting content into lines.
- Add regressions above the diff cutoff for both preloaded and loader-supplied evidence.
- Preserve valid text and `+0/-0` binary approvals and all existing fail-closed behavior.

## Impact

- Affected code: `plugin-ship/src/approvals/evaluator.ts`, `plugin-ship/src/approvals/classifier-protocol.ts`.
- Affected tests: `plugin-ship/test/approvals-evaluator.test.ts`, classifier protocol tests if needed.
- No public approval-decision schema changes.
- No new dependencies.
