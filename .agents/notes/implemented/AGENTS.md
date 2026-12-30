# AGENTS.md — Implemented Agent Notes

Implemented notes describe shipped reality in the present tense. Keep paths, symbols, defaults, ownership, failure behavior, and verification current in the same change that alters them.

An Agent Note preserves rationale; it is not authority over a better or corrected implementation. Factual realization may be updated in place. Reversing the decision or rationale requires a new note and cross-link instead of rewriting history.

When a final implementation layer completes a proposed Spec, move both language files and the sidecar together, rewrite `Proposal` as `Decision`, replace acceptance/risk planning with `Consequences`, and map each `AC` to actual evidence under `Verification`.

Every `implemented/architecture/` and `implemented/feature/` note dated `2026-12-29` or later must use the Domain-First (DDD) section order (`Bounded context and domain model`, `Ownership and boundaries`, `Invariants`, `Lifecycle, failure, and recovery`, and `Falsifiable assumptions and revisit conditions` before `Alternatives considered` and `Decision`); do not collapse it to the legacy 5-section format.

Validate the move with `pnpm agent-notes:check-transition --base <verified-spec-ref>`. This check confirms the declared transition and complete AC mapping; it does not decide that a layer is final.
