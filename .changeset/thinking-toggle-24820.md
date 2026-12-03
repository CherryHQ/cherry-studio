---
'cherry-studio': patch
---

Expose desktop thinking on/off toggle for fixed-reasoning models to match mobile parity (#24820). `deriveThinkingOptions` now surfaces `default`/`none` for capability-declared models without a tunable vocabulary, `resolveReasoningEffortForModel` preserves on/off across model switches, and the request resolver emits the endpoint `off` mode for fixed models where supported. Non-reasoning models remain hidden.
