# Tasks

- [ ] Add a 257-line replacement regression reported as `+1/-1`; prove direct and loader paths fail closed without cache entries.
- [ ] Treat an inconclusive minimum-edit calculation as unverified evidence and reject it in the shared validator.
- [ ] Move per-file and cumulative content-byte validation ahead of line splitting and minimum-diff calculation.
- [ ] Add focused regressions for early per-file and cumulative size rejection.
- [ ] Verify valid modified text and `+0/-0` binary evidence remain accepted.
- [ ] Run typecheck, focused approvals tests, `git diff --check`, and the full Ship suite once.
- [ ] Commit the implementation and request a fresh Sol review of the exact head; do not push until zero-findings approval.
