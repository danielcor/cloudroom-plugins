# Tasks

- [x] Add a 257-line replacement regression reported as `+1/-1`; prove direct and loader paths fail closed without cache entries.
- [x] Treat an inconclusive minimum-edit calculation as unverified evidence and reject it in the shared validator.
- [x] Move per-file and cumulative content-byte validation ahead of line splitting and minimum-diff calculation.
- [x] Add focused regressions for early per-file and cumulative size rejection.
- [x] Verify valid modified text and `+0/-0` binary evidence remain accepted.
- [x] Run typecheck, focused approvals tests, `git diff --check`, and the full Ship suite once.
- [x] Commit the implementation and request a fresh Sol review of the exact head; do not push until zero-findings approval.
