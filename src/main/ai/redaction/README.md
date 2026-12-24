# Privacy Redaction Engine

Local, fail-safe detection and restoration pipeline protecting sensitive values before requests leave the device.

## Layout

- `types.ts` — internal span and detector contracts.
- `detectors/secretDetector.ts` — L1 high-precision credential detection (API keys, PEM private keys, JWT/Bearer tokens, credentialed connection strings, value-only config assignments).
- `detectors/ruleDetector.ts` — L2 validated PII patterns (email, phone, China 18-digit ID card, Luhn-checked bank card, IPv4 excluding semver) and guarded custom literal/regex rules.
- `filters/falsePositiveFilter.ts` — whitelist suppression and code-context false-positive checks (line ranges, non-secret hex hashes, existing `[CS_*]` placeholders).
- `engine.ts` — deterministic overlap merging, safe display previews, and SHA-256 value hashing.

## Invariants

- All detectors are pure and never mutate input text or persisted messages.
- Placeholder tokens (`[CS_<TYPE>_<N>]`) are JSON-safe and idempotent under re-scanning.
- Priority on overlapping spans is `secret > rule > local_model`, then longer span, then earlier offset.
