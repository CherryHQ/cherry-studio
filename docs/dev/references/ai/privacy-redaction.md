---
description: Local pre-egress privacy redaction pipeline, three-layer detection (secret, rule, ONNX NER), streaming restoration, encrypted audit storage, and Settings UI ownership
sources:
  - src/main/ai/redaction
  - src/main/ai/mcp/servers/registerRedactionTools.ts
  - src/main/ai/mcp/servers/redactionServer.ts
  - src/main/ai/localModel/capabilities/redaction
  - src/main/ai/runtime/aiSdk/params/features/privacyRedaction.ts
  - src/main/data/services/RedactionAuditService.ts
  - src/main/utils/redactionPreview.ts
  - src/renderer/pages/settings/ToolSettings/RedactionSettings
---

# Privacy Redaction

Cherry Studio includes an opt-in, local pre-egress privacy redaction subsystem designed around main-path high availability. Sensitive values are replaced with JSON-safe session-scoped placeholders (`[CS_<TYPE>_<N>]`) before outbound provider requests and restored locally in responses and tool calls without mutating persisted conversation history.

## High-availability invariants

- **Default off, zero overhead:** `privacyRedactionFeature.applies()` returns `false` when disabled globally, adding no middleware, storage writes, or latency.
- **Fail-open default:** Detector failures, timeouts, or circuit-breaker trips degrade gracefully by forwarding original text (or L1+L2 results when only L3 fails) and recording `status = 'degraded'`. Users may explicitly opt into `fail-closed`.
- **Non-blocking audit writes:** SQLite audit persistence (`RedactionAuditService`) and live event broadcasts (`redaction.live_event`) run asynchronously and never throw into AI streams.
- **Streaming restoration** buffers possible placeholder prefixes across chunks. Stream completion and transport errors flush the tail before the terminal event. Abort signals and reader cancellation also finalize the audit. Tool argument deltas and a final call with the same ID count once.
- **Protocol safety** covers readable messages, Responses `instructions`, tool arguments and tool results on every provider call, including replay. Binary parts, signed reasoning and opaque provider metadata stay intact. Restored string values are escaped for tool arguments and structured JSON output.
- **Session isolation** keeps token numbering stable within a topic or trusted agent session. `SessionMapperRegistry` bounds sessions by count (200) and idle time (one hour). The allocator reserves literal placeholders from all input fields first. Each call restores only its own hits, including when streams overlap or a user clears the chat context.
- **Local provider exemptions:** Local providers (`ollama`, `lmstudio`, local LLM providers, loopback base URLs) and user-configured provider/model exemptions bypass interception automatically.

## Detection layers

Overlapping spans resolve deterministically by priority `secret > rule > local_model`, then longer span, then earlier offset.

| Layer | Module | Scope |
| --- | --- | --- |
| L1 `secret` | `src/main/ai/redaction/detectors/secretDetector.ts` | Vendor API keys, PEM private keys, JWT/Bearer tokens, credentialed connection strings, value-only env/config assignments |
| L2 `rule` | `src/main/ai/redaction/detectors/ruleDetector.ts` | Email, phone, ISO 7064 Mod 11-2 China 18-digit ID card, Luhn-checked bank card, IPv4 (excluding semver), and validated user literal/regex rules |
| L3 `local_model` | `src/main/ai/localModel/capabilities/redaction/` + `src/main/ai/redaction/filters/localModelPostFilter.ts` | Optional `astrlink-guard-int8` ONNX INT8 token-classification model (`QuantumNous/astrlink-guard`, Apache-2.0) |

Custom rules replace the whole match, including expressions with capture groups. Each pattern scans up to 5,000 matches per string. A further match blocks the call in `fail-closed` mode. In `fail-open` mode the pipeline keeps the matches it has found and marks the audit as degraded. Unchecked text can still reach the provider.

False-positive filtering (`filters/falsePositiveFilter.ts`) suppresses exact whitelist matches, existing `[CS_*]` placeholders, code line ranges, semver strings, and non-secret hex hashes. For L3 spans, `filters/localModelPostFilter.ts` adds per-category confidence thresholds and suppresses inline code tokens, camelCase/PascalCase/snake_case identifiers, file paths, and plain public URLs without credentials.

## L3 ONNX NER runtime

- **Bundle catalog:** `astrlink-guard-int8` is registered under `MODEL_TASK.REDACTION` in `@cherrystudio/provider-registry` with 7 SHA-256-pinned INT8 files (`~39 MB`) installed to `feature.redaction.models`, reusing the shared `onnxruntime-node` artifact.
- **Isolated process:** `RedactionInferenceService` runs inference in the `inference-redaction` utility process (`electron.vite.entries.config.ts`) via `InferenceServiceBase`. Tokenizer loading uses `@huggingface/transformers` `AutoTokenizer.from_pretrained(modelDir)` offline, and `bioDecoder.ts` handles SentencePiece/WordPiece offset alignment, sliding-window chunking, and BIO decoding.
- **Latency & circuit breaker:** `detectEntities()` enforces a caller-side 150 ms deadline via `Promise.race` (separate from a `>= 3 s` hard kill abort signal so cold-start loads can finish warming up in the background). Three consecutive failures open the circuit breaker for 30 s.
- **Batching:** `privacyRedactionFeature` collects all readable prompt strings and calls `redactionService.detectLocalModelSpansBatch()` once per request. Uninstalling the model disables `layers.localModel` via `taskHooks.ts`.

## Audit storage and UI ownership

- **Encrypted audit (Option B):** `redaction_request_audit` and `redaction_value_hit` tables (migration `0068_redaction_audit.sql`) store `maskedPreview`, SHA-256 `valueHash`, and `safeStorage`-encrypted originals (`src/main/utils/redactionValueCrypto.ts`). If `safeStorage` is unavailable or Linux reports `basic_text`, storage degrades to `masked_only` (`encryptedOriginal = null`) without writing plaintext.
- **Audit writes** insert the request and its hits in one transaction. Small batches keep each insert within SQLite's parameter limit. Connection previews retain only the scheme and a mask. Startup cleanup removes the details from legacy previews.
- **Retention** applies to every list, summary, detail query and original lookup. An expired value cannot be revealed or added to the whitelist by hash. `RedactionRetentionService` deletes expired rows at startup, hourly and when the retention setting changes. The charts and lists cover the same 7 or 30 UTC dates, including today, within the rolling retention window.
- **Queries** use DataApi for `/redaction/overview`, `/redaction/requests`, `/redaction/requests/:id`, and `/redaction/values`. IpcApi handles `redaction.update_settings`, `redaction.reveal_value`, `redaction.whitelist_by_hash`, `redaction.clear_logs`, `redaction.cleanup_expired`, and `redaction.live_event`.
- **Overview.** **Settings › Tools › Redaction** (`/settings/redaction`) shows a 7- or 30-day trend, the flow from request sources to providers, and audit records grouped by request or sensitive value. **Live** shows incoming events. Request details pair masked values with the placeholders sent to the provider. When an original is available, users can reveal it or add it to the whitelist. Closing the detail dialog or leaving the value list hides revealed originals.
- **Rules & Config.** The configuration button and settings search both open `/settings/redaction?panel=config`. Search also targets the matching settings group. Both views share the master switch. Configuration covers detection layers, local model download and removal, custom rules, the whitelist, exemptions, failure mode, and retention. Each edit updates the latest saved preferences. Failed saves keep the rule or whitelist draft available for retry. Clearing the audit log requires confirmation and also resets session placeholder mappings.

A model exemption applies to a full `providerId::modelId` pair. A model with the same name on another provider is still checked. Deleting a custom provider also removes its provider and model exemptions in the same transaction. If an older exemption refers to an entry missing from the catalog, the picker shows its saved ID so the user can remove it.

## Agent controls

Interactive desktop agents use the built-in App component. Pi can load the tools with `tool_search` and the query `redaction`. Compatible [ACP sessions](./local-agent-runtime.md) get a dedicated `cherry_redaction` server. Both paths work while Settings is closed.

- `redaction_status` reports switches, local model readiness, failure policy, retention and exception counts.
- `redaction_overview` returns numeric counters for 7 or 30 days, capped at the configured retention period. It includes the effective window.
- `redaction_update` requires [approval](./tool-approval.md#mcp-approval-contract) for each patch, including in Full Access. It merges the requested switches, failure policy and retention into the latest `feature.redaction.settings` preference. The local layer requires an installed model.

The tools omit audit samples, provider and model IDs, rule text and whitelist values. Users manage individual exceptions, install models, reveal values and clear history in Settings.
