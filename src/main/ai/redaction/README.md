# Privacy Redaction Engine

Local, fail-safe detection and restoration pipeline protecting sensitive values before requests leave the device.

## Layout

- `types.ts` — internal span and detector contracts.
- `detectors/secretDetector.ts` — L1 credentials, including vendor keys, PEM private keys, JWT, Bearer, Basic, cookie values, connection strings and English or Chinese configuration fields.
- `detectors/ruleDetector.ts` — L2 contact details, identity and payment numbers, network addresses and guarded custom literal/regex rules.
- `detectors/identifierDetector.ts` — label-specific L2 matches for text and decoded string fields in tool data.
- `detectors/checksums.ts` — Luhn, IBAN and unified social credit code checks.
- `filters/falsePositiveFilter.ts` — whitelist suppression and code-context false-positive checks (line ranges, non-secret hex hashes, existing `[CS_*]` placeholders).
- `filters/localModelPostFilter.ts` — L3 confidence thresholds and code/path/public-URL suppression for local NER predictions.
- `engine.ts` — deterministic overlap merging and SHA-256 value hashing.
- `RedactionRetentionService.ts` — audit cleanup on startup, on retention changes and hourly.
- `sessionMapper.ts` — bounded session registry of fingerprints and placeholder numbers. Each provider call keeps its own originals.
- `streamRestorer.ts` — prefix-buffered streaming and JSON tool-call restoration with forced flush on termination.
- `placeholders.ts` — placeholder formatting and matching shared by the main-process detectors and restorers.
- `RedactionService.ts` — settings lookup, local/explicit exemptions, synchronous L1/L2 execution, batched async L3 dispatch with `fail-open`/`fail-closed` fallback, and audit/live-event helpers.

The audit service owns display previews and encryption in [redactionPreview.ts](../../data/services/redactionPreview.ts) and [redactionValueCrypto.ts](../../data/services/redactionValueCrypto.ts).

## L3 Local Model Runtime

Optional L3 NER uses the `astrlink-guard-int8` bundle (`QuantumNous/astrlink-guard`, Apache-2.0) managed through `LocalModelService` and executed in a dedicated `utilityProcess` by `RedactionInferenceService` (`src/main/ai/localModel/capabilities/redaction/RedactionInferenceService.ts`) with a 10-minute idle lifetime and background warmup when enabled. It prioritizes recent `user` text before `assistant`/`tool` and `system`/`instructions`, skips inputs past 6,000 characters or 6 windows per item without tripping the circuit breaker, enforces a cooperative worker budget inside the 150 ms caller latency deadline, and applies a 3-failure / 30 s circuit breaker while degrading to L1+L2 in `fail-open` mode.

## Invariants

- Detection leaves input text and persisted messages unchanged.
- Placeholder tokens (`[CS_<TYPE>_<N>]`) are JSON-safe and idempotent under re-scanning.
- Priority on overlapping spans is `secret > rule > local_model`, then longer span, then earlier offset.
