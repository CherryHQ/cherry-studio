# Agent Note: Local privacy redaction pipeline and settings console

Status: implemented

English | [中文](2026-12-23-privacy-redaction.zh.md)

## Problem

Users send source code, logs, credentials, and personal information to cloud LLM providers through Cherry Studio chat, built-in Agents, and Unified Gateway clients. Sensitive values can leave the device before the user notices, while existing redaction helpers in `@shared/utils/redaction` only sanitize logs, traces, and diagnostics. A local pre-egress masking and local restoration pipeline must protect sensitive values without putting the main chat, Agent, or tool-calling paths at risk.

## Decision

Cherry Studio ships an opt-in local privacy redaction subsystem anchored on main-path high availability first:

1. **High-availability invariants (P0).**
   - Default OFF with zero-overhead bypass: `privacyRedactionFeature.applies()` exits before touching prompts, streams, or storage when disabled.
   - Non-invasive middleware: persisted chat history and database message formats stay untouched.
   - Timeout and Fail-Open default: detector failures, timeouts, or circuit-breaker trips forward original content (or L1+L2 results when only L3 fails) and record `status = 'degraded'`. Users may explicitly opt into `fail-closed`.
   - Asynchronous non-blocking audit writes: SQLite writes (`RedactionAuditService`) and `redaction.live_event` broadcasts never throw into or stall AI streams.
   - Prefix-buffered streaming restoration: ordinary tokens pass through immediately; only potential `[CS_` placeholder prefixes buffer briefly, and buffers flush on end, error, or abort so zero characters are swallowed.
   - Protocol-safe placeholders (`[CS_<TYPE>_<N>]`): JSON-safe tokens replace only readable text and tool string values while preserving provider encrypted/signed blocks (`providerOptions`, `thoughtSignature`, `redacted_thinking`, `reasoning_details`).
   - Session-scoped mapping: `SessionMapperRegistry` isolates placeholder reuse per session (`topicId`, `conversation.id`, or `requestId`) inside a bounded LRU/TTL registry (200 sessions, 1 hour TTL).
   - One-click pause: a persistent master switch in the page header disables interception immediately without deleting rules or whitelists.

2. **Three detection layers.**
   - L1 `secret` (`src/main/ai/redaction/detectors/secretDetector.ts`): vendor API keys, PEM private key blocks, JWT/Bearer tokens, credentialed connection strings, and value-only env/config secret assignments.
   - L2 `rule` (`src/main/ai/redaction/detectors/ruleDetector.ts`): validated PII patterns (email, phone, China 18-digit ID card with ISO 7064 Mod 11-2 checksum, bank card with Luhn checksum, IPv4 excluding semver) plus guarded user-defined literal and regex rules, filtered by `filters/falsePositiveFilter.ts`.
   - L3 `local_model`: optional local ONNX INT8 token-classification model `astrlink-guard-int8` (`QuantumNous/astrlink-guard@7216b6a3b897ef903d4b1ba367ae6fb95b0fa5e4`, Apache-2.0, 7 SHA-256-pinned files, ~39 MB) registered under `MODEL_TASK.REDACTION`, reusing `onnxruntime-node` in the dedicated `inference-redaction` utility process (`RedactionInferenceService`) with a 150 ms caller deadline, a 3-failure / 30 s circuit breaker, SentencePiece/WordPiece BIO decoding (`bioDecoder.ts`), and anti-false-positive post-processing (`filters/localModelPostFilter.ts`).

3. **Unified interception.**
   - `privacyRedactionFeature` runs in `buildAgentParams` (`INTERNAL_FEATURES`) to cover Cherry chat, built-in Agents, and Unified Gateway callers.
   - Outbound `transformParams` masks readable text and tool-result strings, issuing one batched L3 NER call per request when enabled.
   - Inbound `wrapGenerate` and `wrapStream` restore text, reasoning, and tool-call arguments before local or MCP tool execution and record `restoredCount` and `unrestoredCount`.
   - Local providers/models (`ollama`, `lmstudio`, local LLM providers, loopback base URLs) and user-configured provider/model exemptions bypass interception.

4. **Single-page UX.**
   - Management and observability live under **Settings › Tools › Redaction** (`/settings/redaction`, `src/renderer/pages/settings/ToolSettings/RedactionSettings/`). The main view opens directly to the overview canvas (KPI hero, sparkline, multi-strand SVG flow diagram, borderless source summary, and flat By Request / By Value / Live console with reveal and 1-click whitelist), with a **Rules & Config ›** link entering an in-page second-level configuration view (Back button, master switch, layer toggles, `astrlink-guard-int8` download/progress/cancel/remove controls, custom rules, whitelist, exemptions, failure mode, retention, and log clearing).

5. **Encrypted audit storage (Option B).**
   - SQLite tables `redaction_request_audit` and `redaction_value_hit` (migration `0066_worried_kronos.sql`) store `maskedPreview`, SHA-256 `valueHash`, and `safeStorage`-encrypted originals (`src/main/utils/redactionValueCrypto.ts`), supporting 7-day or 30-day automatic cleanup and manual clearing.
   - When `safeStorage` is unavailable or Linux reports `basic_text`, storage degrades to `masked_only` (`encryptedOriginal = null`) without ever writing plaintext.

## Alternatives considered

- **Regex-only detection:** Misses unstructured names, addresses, and non-standard credentials in mixed Chinese/English prose and logs.
- **Local chat LLM for redaction:** Too slow for synchronous request interception, competes with user chat models for memory, and risks hallucinating edits into source text.
- **Separate Launchpad multi-page console:** Splits switches and audit logs across navigation areas; a single page under **Settings › Tools › Redaction** keeps debugging, pausing, and whitelisting in one place.
- **Masked-only audit storage:** Prevents users from inspecting suspected false positives, searching exact terms, or adding readable whitelist entries.
- **Fail-Closed by default:** Would block ordinary chat and Agent workflows on transient errors or timeouts.

## Consequences

- Default users see zero runtime overhead and no change to persisted chat history or existing providers.
- Users who enable L3 download ~39 MB once (reusing `onnxruntime-node`) and run NER inference off the main thread; cold starts or transient hangs degrade silently to L1+L2 after 150 ms in `fail-open` mode.
- Uninstalling `astrlink-guard-int8` disables `layers.localModel` via `taskHooks.ts` so configuration stays consistent with installed assets.
- All 12 acceptance criteria are covered across the 14-PR stack (Waves 1–3).

## Verification

- AC1 — `pnpm test:main src/main/ai/redaction/__tests__/privacyRedactionFeature.test.ts`: verified `privacyRedactionFeature.applies()` returns `false` when disabled globally without mounting middleware or writing audit rows.
- AC2 — `pnpm test:main src/main/ai/redaction/__tests__/secretDetector.test.ts`: verified L1 detects vendor API keys, PEM private keys, JWT/Bearer tokens, credentialed connection strings, and value-only secret assignments.
- AC3 — `pnpm test:main src/main/ai/redaction/__tests__/ruleDetector.test.ts`: verified L2 email, phone, ISO 7064 Mod 11-2 ID card, Luhn bank card, IPv4 (excluding semver), and custom literal/regex validation rules.
- AC4 — `pnpm test:main src/main/ai/redaction/__tests__/engine.test.ts src/main/ai/redaction/__tests__/localModelPostFilter.test.ts`: verified whitelist entries, code line ranges, non-secret hex hashes, existing `[CS_*]` tokens, code identifiers, file paths, and plain public URLs are suppressed without double-masking.
- AC5 — `pnpm test:main src/main/ai/redaction/__tests__/sessionMapper.test.ts`: verified deterministic session-scoped placeholder reuse and isolated bounded LRU session maps.
- AC6 — `pnpm test:main src/main/ai/redaction/__tests__/streamRestorer.test.ts src/main/ai/redaction/__tests__/privacyRedactionFeature.test.ts`: verified split-chunk streaming restoration, forced flush on termination, and restored/unrestored counts.
- AC7 — `pnpm test:main src/main/ai/redaction/__tests__/privacyRedactionFeature.test.ts`: verified tool-call JSON argument restoration preserves valid JSON while provider encrypted/signed blocks remain intact.
- AC8 — `pnpm test:main src/main/ai/redaction/__tests__/privacyRedactionFeature.test.ts`: verified detector exceptions and L3 timeouts degrade safely to original/L1+L2 text with `status = 'degraded'` in `fail-open` mode and throw `RedactionBlockedError` in `fail-closed` mode.
- AC9 — `pnpm test:main src/main/data/services/__tests__/RedactionAuditService.test.ts src/main/ai/redaction/__tests__/valueCrypto.test.ts` and `pnpm db:migrations:check`: verified SQLite migration `0066_worried_kronos.sql`, `safeStorage` encryption with `masked_only` fallback, default masked lists, and 7/30-day cleanup + manual clear.
- AC10 — `pnpm test:main src/main/ai/redaction/__tests__/privacyRedactionFeature.test.ts`: verified local providers, loopback URLs, and explicit provider/model exemptions bypass interception.
- AC11 — `pnpm test:renderer src/renderer/pages/settings/ToolSettings/RedactionSettings/__tests__/RedactionSettings.test.tsx` and Electron CDP verification on `/settings/redaction`: verified master switch, two in-page tabs, layer toggles, `astrlink-guard-int8` download/cancel/remove UI, custom rule validation, whitelist, exemptions, failure mode, retention, and log clearing.
- AC12 — `pnpm --filter @cherrystudio/provider-registry test && pnpm build:utility-process && pnpm test:main src/main/ai/localModel/installation/__tests__/modelBundles.test.ts src/main/ai/localModel/capabilities/__tests__/taskHooks.test.ts src/main/ai/localModel/capabilities/redaction/__tests__/bioDecoder.test.ts src/main/ai/localModel/capabilities/redaction/__tests__/RedactionInferenceService.test.ts src/main/ai/localModel/runtime/utilityEntries/__tests__/inferenceRedactionHandlers.test.ts`: verified Wave 2 overview/flow/audit UI tests (7/7), `astrlink-guard-int8` catalog pinning, isolated utility-process build (`inference-redaction.js`), BIO decoding, 150 ms timeout, and 3-failure / 30 s circuit breaker.
