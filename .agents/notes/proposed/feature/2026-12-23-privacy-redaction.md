# Agent Note: Local privacy redaction pipeline and settings console

Status: proposed

English | [中文](2026-12-23-privacy-redaction.zh.md)

## Problem

Users send source code, logs, credentials, and personal information to cloud LLM providers through Cherry Studio chat, built-in Agents, and Unified Gateway clients. Sensitive values can leave the device before the user notices, while existing redaction helpers in `@shared/utils/redaction` only sanitize logs, traces, and diagnostics. A local pre-egress masking and local restoration pipeline must protect sensitive values without putting the main chat, Agent, or tool-calling paths at risk.

## Proposal

Introduce a local, opt-in privacy redaction subsystem anchored on high availability first:

1. **High-availability invariants (P0).**
   - Default OFF with zero-overhead bypass: when disabled, the request feature exits before touching prompts, streams, or storage.
   - Non-invasive middleware: persisted chat history and database message formats stay untouched.
   - By default, incomplete scans record `degraded` and preserve completed matches. The optional `fail-closed` policy blocks the request as specified in AC8.
   - Asynchronous non-blocking audit writes: persistence and live event broadcasts never throw into or stall the AI pipeline.
   - Text streams buffer possible placeholder prefixes. Known unsigned adapters restore reasoning as it arrives. Where a signature may arrive later, hold at most 8,192 UTF-16 units from the first known placeholder, then preserve the remaining block verbatim on overflow.
   - Protocol-safe placeholders (`[CS_<TYPE>_<N>]`): JSON-safe tokens replace only readable text and tool string values, leaving provider encrypted/signed blocks (`providerOptions`, `thoughtSignature`, `redacted_thinking`, `reasoning_details`) untouched.
   - Session-scoped mapping: placeholder reuse stays isolated per session (`topicId` or `conversation.id` or `requestId`) inside a bounded LRU registry to prevent cross-session false-positive contamination while preserving multi-turn consistency and prompt cache stability.
   - One-click pause: a persistent master switch in the page header disables interception immediately without deleting rules or whitelists.
   - Preference holds switches, policies and exemption IDs. Custom rules and whitelist entries live in separate SQLite tables. Settings reads them through DataApi. After a validated write, main invalidates its snapshot and notifies windows to refetch so preference updates never broadcast originals. Migration preserves order and rolls back on failure.

2. **Three detection layers.**
   - L1 `secret`: vendor API keys, PEM private key blocks, JWT/Bearer tokens, credentialed connection strings, and value-only env/config secret assignments.
   - L2 `rule`: validated PII patterns (email, phone, China 18-digit ID card with ISO 7064 Mod 11-2 checksum, bank card with Luhn checksum, IPv4 excluding semver) plus user-defined literal terms and guarded regex rules, filtered by whitelist and code-context false-positive checks (line ranges, non-secret hex hashes, existing `[CS_*]` placeholders).
   - L3 `local_model` (Wave 3): optional local ONNX INT8 token-classification model (`QuantumNous/astrlink-guard`, ~35 MB) managed through `LocalModelService`, reusing the shared `onnxruntime-node` runtime in a dedicated `utilityProcess` with a 150 ms deadline and the failure policy in AC8.

3. **Unified interception.**
   - Register `privacyRedactionFeature` in `buildAgentParams` (`INTERNAL_FEATURES`) before cache-marker and text-flattening features so one pipeline covers Cherry chat, built-in Agents, and Unified Gateway callers.
   - Outbound `transformParams` masks readable text and tool-result strings.
   - Inbound `wrapGenerate` and `wrapStream` restore text, reasoning, and tool-call arguments before local or MCP tool execution, counting `restoredCount` and `unrestoredCount`.
   - Local providers/models (`ollama`, `lmstudio`, local LLM providers, loopback base URLs) are exempt by default, alongside user-configured provider and model exemptions.

4. **Single-page UX.**
   - Consolidate management and observability into a single page under **Settings › Tools › Redaction** (`/settings/redaction`).
   - Persistent top header shows the feature title, concise description, and master toggle / 1-click pause button.
   - **Overview & Logs** shows totals, trends, a flow diagram, sources and audit views by request, value or live event. **Rules & Config** opens a subpage with layer controls, local model management, custom rules, whitelist, exemptions, failure policy, retention and log clearing.

5. **Encrypted audit storage (Option B).**
   - Persist request audit summaries and value-hit rows in SQLite (`redaction_request_audit` and `redaction_value_hit`) with 7-day or 30-day automatic cleanup and manual clearing.
   - Store `maskedPreview` and a SHA-256 `valueHash` for aggregation. Store `encryptedOriginal` encrypted with Electron `safeStorage` so users can explicitly reveal originals, search by keyword, and add exact entries to the whitelist.
   - When `safeStorage` is unavailable or uses Linux `basic_text`, degrade gracefully to `masked_only` (`encryptedOriginal = null`) without ever writing plaintext or blocking redaction.

6. **Delivery roadmap (3 waves, 14 PRs).**

| Wave | PRs | Scope |
| --- | --- | --- |
| Wave 1 | PR #1–#7 | Spec, shared contracts & prefs, L1/L2 engine, session mapper & streaming restorer, audit DB & DataApi, RequestFeature & IPC, Settings shell & Rules/Config tab |
| Wave 2 | PR #8–#10 | Overview & Logs tab: KPI/timeline/sources, flow diagram & interactive demo, By Request / By Value / Live views & 1-click whitelist |
| Wave 3 | PR #11–#14 | Local ONNX model catalog & download UI, utility-process NER inference with timeout circuit breaker, L3 integration & anti-false-positive filters, docs & Spec completion |

## Alternatives considered

- **Regex-only detection:** Misses unstructured names, addresses, and non-standard credentials in mixed Chinese/English prose and logs.
- **Local chat LLM for redaction:** Too slow for synchronous request interception, competes with user chat models for memory, and risks hallucinating edits into source text. A dedicated ~35 MB ONNX NER model keeps latency bounded and leaves surrounding text untouched.
- **Separate Launchpad multi-page console:** Splits switches and audit logs across navigation areas; a single page under **Settings › Tools › Redaction** keeps debugging, pausing, and whitelisting in one place.
- **Masked-only audit storage:** Prevents users from inspecting suspected false positives, searching exact terms, or adding readable whitelist entries. Option B keeps displays masked by default while encrypting originals at rest with graceful `masked_only` fallback.
- **Fail-Closed by default:** Would block ordinary chat and Agent workflows on any transient error or timeout; Fail-Open default protects availability while preserving `fail-closed` as an explicit opt-in.

## Acceptance criteria

- AC1 — When redaction is disabled, `privacyRedactionFeature.applies()` returns `false` and adds no middleware, storage writes, or latency overhead. (verification: main integration tests)
- AC2 — L1 detects supported API keys, PEM private keys, JWT/Bearer tokens, credentialed connection strings, and value-only secret assignments without altering key names. (verification: main unit tests)
- AC3 — L2 validates emails, phones, checksummed China ID cards, Luhn-checked bank cards, IPv4 addresses (excluding semver), and user custom literal/regex rules while rejecting invalid regex safely. (verification: main unit tests)
- AC4 — Whitelist entries, code line ranges, non-secret hex hashes, and existing `[CS_*]` placeholders are never falsely redacted or double-masked. (verification: main unit tests)
- AC5 — Identical sensitive values reuse the same session-scoped placeholder within one session, while separate sessions maintain isolated placeholder maps within bounded memory. (verification: main unit tests)
- AC6 — Streaming restoration reconstructs placeholders split across arbitrary chunks without stalling ordinary tokens, flushes pending text to an open reader on end, error or abort, and reports restored/unrestored counts accurately. (verification: main unit and integration tests)
- AC7 — Tool-call arguments are restored before local or MCP tool execution without corrupting JSON syntax, while provider encrypted/signed blocks remain untouched. (verification: main integration tests)
- AC8 — If a detector fails or times out, `fail-open` records `degraded` and applies completed matches, forwarding the original text only where detection produced no match. This includes retaining L1/L2 matches when L3 times out. In `fail-closed` mode, any such failure blocks transmission. (verification: main integration tests)
- AC9 — Audit rows persist asynchronously via SQLite migrations, enforce `safeStorage` encryption with graceful `masked_only` fallback, never leak plaintext in logs or default list responses, and support 7/30-day cleanup and manual clear. (verification: DB migration and service tests)
- AC10 — Local providers/models are exempt by default, and explicit provider/model exemptions bypass interception while enabled. (verification: main integration tests)
- AC11 — **Settings › Tools › Redaction** exposes the master switch, overview and configuration views, layer toggles, custom rule validation, whitelist management, exemptions, failure mode, retention, and log clearing. Existing rules and whitelist entries retain their IDs and order after migration. Edits take effect on the next scan without rewriting preferences. (verification: renderer, database and IPC tests, and Electron)
- AC12 — Wave 2 overview/flow/live views and Wave 3 local ONNX NER inference (`QuantumNous/astrlink-guard` with 150 ms timeout governed by AC8) complete the full product experience. (verification: renderer, utility-process, and Electron tests in Waves 2–3)

## Risks

- **False positives in code and logs:** Numeric ranges or identifiers may resemble phone/account numbers. Mitigate with strict checksum validation, conservative defaults, session-scoped mappings, and one-click whitelisting.
- **Placeholder corruption or truncation:** An upstream model may alter a placeholder token or split it across SSE chunks. Mitigate with capped prefix buffering, forced flush on termination, and `unrestoredCount` visibility.
- **Tool-call JSON breakage:** Unescaped quotes or newlines inside restored secret values can corrupt JSON strings. Mitigate by restoring string values inside parsed objects or properly JSON-escaping restored text.
- **Unavailable OS keyring:** Some Linux desktops expose only `basic_text` storage. Mitigate by degrading Option B storage to `masked_only` without throwing or persisting plaintext.
- **Prompt cache churn:** Unstable placeholder numbering across turns invalidates provider prompt caches. Mitigate by reusing deterministic session-scoped mappings.
