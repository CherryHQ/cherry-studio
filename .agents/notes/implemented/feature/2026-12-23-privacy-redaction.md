# Agent Note: Local privacy redaction pipeline and settings console

Status: implemented

English | [中文](2026-12-23-privacy-redaction.zh.md)

## Problem

Users send source code, logs, credentials, and personal information to cloud LLM providers through Cherry Studio chat, built-in Agents, and Unified Gateway clients. Sensitive values can leave the device before the user notices, while existing redaction helpers in `@shared/utils/redaction` only sanitize logs, traces, and diagnostics. A local pre-egress masking and local restoration pipeline must protect sensitive values without putting the main chat, Agent, or tool-calling paths at risk.

## Decision

Cherry Studio ships an opt-in local privacy redaction subsystem anchored on main-path high availability first:

1. **High-availability invariants (P0).**
   - The feature is off by default. When disabled, `privacyRedactionFeature.applies()` skips middleware and audit writes.
   - Non-invasive middleware: persisted chat history and database message formats stay untouched.
   - With the default `fail-open` policy, failed or incomplete scans mark the audit as `degraded` and may forward unchecked text. Completed matches can still be applied. In `fail-closed` mode the request stops before transmission, including retries and fallback models.
   - The response stream does not wait for SQLite persistence. Clearing the log discards queued writes.
   - Text restoration buffers potential placeholder prefixes and flushes the tail to an open reader on end, error or abort. Known unsigned adapters restore reasoning immediately. For other adapters, a signature may arrive later. From the first known placeholder, the stream holds up to 8,192 UTF-16 units and preserves the remaining block verbatim if it exceeds that limit.
   - Protocol-safe placeholders (`[CS_<TYPE>_<N>]`): JSON-safe tokens replace only readable text and tool string values while preserving provider encrypted/signed blocks (`providerOptions`, `thoughtSignature`, `redacted_thinking`, `reasoning_details`).
   - The session registry stores hashes and token numbers by layer and category. It bounds each session to 5,000 mappings and keeps up to 200 sessions with a one-hour idle limit. Originals used for restoration belong to the individual provider call.
   - One-click pause: a persistent master switch in the page header disables interception immediately without deleting rules or whitelists.
   - Preference holds switches, policies and exemption IDs. Custom rules and whitelist entries live in separate SQLite tables. Settings reads them through DataApi. After a validated write, main invalidates its snapshot and notifies windows to refetch so preference updates never broadcast originals. Migration preserves order and rolls back on failure.

2. **Three detection layers.**
   - L1 `secret` (`src/main/ai/redaction/detectors/secretDetector.ts`): vendor and registry keys, PEM private keys, JWT, Bearer, Basic and cookie credentials, credentialed connection strings and secret values in English and Chinese configuration fields.
   - L2 `rule` (`src/main/ai/redaction/detectors/ruleDetector.ts`): contact details, identity documents, payment cards, business identifiers, network addresses and guarded custom literal and regex rules. Ambiguous accounts and device IDs need a matching field name and value shape. Validated IBANs and labeled identifiers bypass code range, version and hash heuristics while honoring the whitelist.
   - L3 `local_model`: optional local ONNX INT8 token-classification model `astrlink-guard-int8` (`QuantumNous/astrlink-guard@7216b6a3b897ef903d4b1ba367ae6fb95b0fa5e4`, Apache-2.0, 7 SHA-256-pinned files, ~39 MB) registered under `MODEL_TASK.REDACTION`, reusing `onnxruntime-node` in the dedicated `inference-redaction` utility process (`RedactionInferenceService`) with a 150 ms caller deadline, a 30 s cooldown after three consecutive inference failures and a separate host circuit reset on successful model removal, SentencePiece/WordPiece BIO decoding (`bioDecoder.ts`), and anti-false-positive post-processing (`filters/localModelPostFilter.ts`).

3. **Unified interception.**
   - `privacyRedactionFeature` runs in `buildAgentParams` (`INTERNAL_FEATURES`) to cover Cherry chat, built-in Agents, and Unified Gateway callers.
   - Outbound `transformParams` masks readable text, tool arguments and tool results. Compression and tool repair apply the destination model’s policy. Protected Anthropic token counts use a local estimate.
   - Inbound `wrapGenerate` and `wrapStream` restore text, unsigned reasoning within the buffer limit and tool arguments before execution. They record `restoredCount` and `unrestoredCount`.
   - The local-model exemption switch covers local providers and loopback addresses. Explicit exemptions target a provider or a model within that provider.

4. **Single-page UX.**
   - Management and observability live under **Settings › Tools › Redaction** (`/settings/redaction`, `src/renderer/pages/settings/ToolSettings/RedactionSettings/`). The main view opens directly to the overview canvas (KPI hero, sparkline, multi-strand SVG flow diagram, borderless source summary, and flat By Request / By Value / Live console with reveal and 1-click whitelist), with a **Rules & Config ›** link entering an in-page second-level configuration view (Back button, master switch, layer toggles, `astrlink-guard-int8` download/progress/cancel/remove controls, custom rules, whitelist, exemptions, failure mode, retention, and log clearing).

5. **Encrypted audit storage (Option B).**
   - SQLite tables `redaction_request_audit` and `redaction_value_hit` (migration `0072_redaction_audit.sql`) store `maskedPreview`, SHA-256 `valueHash`, and `safeStorage`-encrypted originals (`src/main/data/services/redactionValueCrypto.ts`), supporting 7-day or 30-day automatic cleanup and manual clearing.
   - When `safeStorage` is unavailable or Linux reports `basic_text`, storage degrades to `masked_only` (`encryptedOriginal = null`) without ever writing plaintext.

## Alternatives considered

- **Regex-only detection:** Misses unstructured names, addresses, and non-standard credentials in mixed Chinese/English prose and logs.
- **Local chat LLM for redaction:** Too slow for synchronous request interception, competes with user chat models for memory, and risks hallucinating edits into source text.
- **Separate Launchpad multi-page console:** Splits switches and audit logs across navigation areas; a single page under **Settings › Tools › Redaction** keeps debugging, pausing, and whitelisting in one place.
- **Masked-only audit storage:** Prevents users from inspecting suspected false positives, searching exact terms, or adding readable whitelist entries.
- **Fail-Closed by default:** Would block ordinary chat and Agent workflows on transient errors or timeouts.

## Consequences

- With redaction disabled, requests skip the redaction middleware. Stored conversation history keeps its original format.
- L3 uses a one-time download of about 39 MB and runs on the CPU in a utility process. A 150 ms timeout or oversized input leaves L1 and L2 active in `fail-open` mode.
- Uninstalling `astrlink-guard-int8` disables `layers.localModel` via `taskHooks.ts` so configuration stays consistent with installed assets.

## Verification

- AC1 — `pnpm test:main src/main/ai/redaction/__tests__/privacyRedactionFeature.test.ts`: verified `privacyRedactionFeature.applies()` returns `false` when disabled globally without mounting middleware or writing audit rows.
- AC2 — `pnpm test:main src/main/ai/redaction/__tests__/secretDetector.test.ts`: verified L1 detects vendor API keys, PEM private keys, JWT/Bearer tokens, credentialed connection strings, and value-only secret assignments. Also covers Basic, cookies, package registry tokens and Chinese credential fields.
- AC3 — `pnpm test:main src/main/ai/redaction/__tests__/ruleDetector.test.ts`: verified L2 email, phone, ISO 7064 Mod 11-2 ID card, Luhn bank card, IPv4 (excluding semver), and custom literal/regex validation rules. `engine.test.ts` and `redaction.aimock.integration.test.ts` cover grouped numbers, checksums, labeled identifiers, IPv6 and MAC, including outbound masking and local restoration.
- AC4 — `pnpm test:main src/main/ai/redaction/__tests__/engine.test.ts src/main/ai/redaction/__tests__/localModelPostFilter.test.ts`: verified whitelist entries, code line ranges, non-secret hex hashes, existing `[CS_*]` tokens, code identifiers, file paths, and plain public URLs are suppressed without double-masking.
- AC5 — `pnpm test:main src/main/ai/redaction/__tests__/sessionMapper.test.ts`: verified deterministic session-scoped placeholder reuse and isolated bounded LRU session maps.
- AC6 — `pnpm test:main src/main/ai/redaction/__tests__/streamRestorer.test.ts src/main/ai/redaction/__tests__/privacyRedactionFeature.test.ts`: verified split-chunk streaming restoration, tail delivery to open readers on error or abort, DeepSeek reasoning delivery before Chat stops, and restored/unrestored counts.
- AC7 — `pnpm test:main src/main/ai/redaction/__tests__/privacyRedactionFeature.test.ts`: verified tool-call JSON argument restoration preserves valid JSON while provider encrypted/signed blocks remain intact.
- AC8 — `pnpm test:main src/main/ai/redaction/__tests__/privacyRedactionFeature.test.ts`: verified detector exceptions and L3 timeouts degrade safely to original/L1+L2 text with `status = 'degraded'` in `fail-open` mode and throw `RedactionBlockedError` in `fail-closed` mode.
- AC9 — `pnpm test:main src/main/data/services/__tests__/RedactionAuditService.test.ts src/main/data/services/__tests__/redactionValueCrypto.test.ts src/main/data/services/__tests__/redactionPreview.test.ts` and `pnpm db:migrations:check`: verified SQLite migration `0072_redaction_audit.sql`, `safeStorage` encryption with `masked_only` fallback, default masked lists, and 7/30-day cleanup + manual clear.
- AC10 — `pnpm test:main src/main/ai/redaction/__tests__/privacyRedactionFeature.test.ts src/main/ipc/handlers/__tests__/redaction.test.ts src/main/data/services/__tests__/ProviderService.delete.test.ts` Local and loopback exemptions follow the local-model switch. Explicit exemptions apply to the selected provider or its fully qualified model ID. Deleting a custom provider revokes its exemptions in the same transaction.
- AC11 — `pnpm test:renderer src/renderer/pages/settings/ToolSettings/RedactionSettings/__tests__/RedactionSettings.test.tsx` The overview links to Rules & Config. Tests cover navigation, independent edits, failed saves, layer controls, download and removal states, rule validation, whitelist entries, exemptions and confirmation before clearing logs. RedactionEntryService and IPC tests cover migration, snapshot invalidation and preference isolation.
- AC12 — `pnpm test:main src/main/ai/localModel/installation/__tests__/modelBundles.test.ts src/main/ai/localModel/capabilities/__tests__/taskHooks.test.ts src/main/ai/localModel/capabilities/redaction/__tests__/bioDecoder.test.ts src/main/ai/localModel/capabilities/redaction/__tests__/RedactionInferenceService.test.ts src/main/ai/localModel/runtime/utilityEntries/__tests__/inferenceRedactionHandlers.test.ts` Tests cover the seven pinned files, installation hooks, token offsets, overlapping windows, invalid inference results, the 150 ms deadline and the 30 s circuit breaker after three consecutive failures.
