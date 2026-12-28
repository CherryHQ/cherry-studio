---
description: Local pre-egress privacy redaction pipeline, three-layer detection (secret, rule, ONNX NER), streaming restoration, encrypted audit storage, and Settings UI ownership
sources:
  - src/main/ai/redaction
  - src/main/ai/mcp/servers/registerRedactionTools.ts
  - src/main/ai/mcp/servers/redactionServer.ts
  - src/main/ai/localModel/capabilities/redaction
  - src/main/ai/runtime/aiSdk/params/features/privacyRedaction.ts
  - src/main/data/services/RedactionAuditService.ts
  - src/main/data/services/redactionPreview.ts
  - src/main/data/services/redactionValueCrypto.ts
  - src/main/ai/localModel/runtime/utilityEntries/inferenceRedactionHandlers.ts
  - src/main/ai/contextBuild/resolveCompressionModel.ts
  - src/main/ai/tools/adapters/aiSdk/repair.ts
  - src/main/features/apiGateway/tokens/remoteAnthropicCount.ts
  - src/main/ai/runtime/aiSdk/retry/createRetryableWrap.ts
  - src/main/ipc/handlers/redaction.ts
  - src/shared/ipc/schemas/redaction.ts
  - src/renderer/pages/settings/ToolSettings/RedactionSettings
---

# Privacy Redaction

Cherry Studio includes an opt-in, local pre-egress privacy redaction subsystem designed around main-path high availability. Sensitive values are replaced with JSON-safe session-scoped placeholders (`[CS_<TYPE>_<N>]`) before outbound provider requests and restored locally in responses and tool calls without mutating persisted conversation history.

## High-availability invariants

- **Default off.** When disabled, `privacyRedactionFeature.applies()` skips the middleware and its audit writes.
- **Failure policy.** By default, detector failures, timeouts and circuit-breaker trips mark the audit as `degraded`. A request can still leave the device with unchecked text. The pipeline keeps completed matches where possible, including L1 and L2 results when L3 fails. In `fail-closed` mode, `RedactionBlockedError` stops the provider call and prevents retries and model fallback.
- **Audit writes.** The stream does not wait for SQLite persistence. Audit or live-event failures cannot interrupt the response. Clearing the log invalidates writes that were already queued.
- **Streaming restoration** holds possible placeholder prefixes across chunks. An open reader receives the pending tail on completion, transport error or abort. Cancelling a reader finalizes its audit. Tool deltas and a completed call with the same ID count once.
- **Protocol safety.** Each call masks readable messages, Responses `instructions`, tool arguments and results, including replay. The detector retains the surrounding field name when scanning credential values in JSON. Restored strings are escaped for JSON output. Binary parts, signed reasoning and opaque provider metadata stay intact. A signature can arrive after the reasoning text, so restoration waits from the first known token. If the pending suffix exceeds 8,192 UTF-16 units, the rest of that reasoning block passes through verbatim.
- **Session isolation.** `SessionMapperRegistry` reuses tokens by layer, category and value hash in a trusted agent session or conversation. It keeps up to 5,000 mappings per session and 200 sessions, evicting idle sessions on access after one hour. Each call reserves literal placeholders across its inputs and restores only its own hits. The session registry retains no originals.
- **Exemptions.** The local-model switch controls exemptions for local providers and loopback URLs. Users can also exempt specific providers or individual models.

## Other provider calls

Context compression and tool argument repair use the policy of their actual destination and the originating conversation. A protected repair call passes the arguments through redaction and omits the raw validation error, which can repeat those arguments. For a protected Anthropic destination, Unified Gateway estimates token usage locally so `count_tokens` does not send the prompt to a remote counter. Mini-app calls appear under chat with their app name or ID.

## Detection layers

Overlapping spans resolve deterministically by priority `secret > rule > local_model`, then longer span, then earlier offset.

| Layer | Module | Scope |
| --- | --- | --- |
| L1 `secret` | `src/main/ai/redaction/detectors/secretDetector.ts` | Vendor API keys, PEM private keys, JWT/Bearer tokens, credentialed connection strings, value-only env/config assignments |
| L2 `rule` | `src/main/ai/redaction/detectors/ruleDetector.ts` | Email, phone, ISO 7064 Mod 11-2 China 18-digit ID card, Luhn-checked bank card, IPv4 (excluding semver), and validated user literal/regex rules |
| L3 `local_model` | `src/main/ai/localModel/capabilities/redaction/` + `src/main/ai/redaction/filters/localModelPostFilter.ts` | Optional `astrlink-guard-int8` ONNX INT8 token-classification model (`QuantumNous/astrlink-guard`, Apache-2.0) |

Custom rules replace the whole match, including expressions with capture groups. Each pattern scans up to 5,000 matches per string. Enabled custom regular expressions share a 150 ms budget across the batch, including the wait for the first match. Literal terms still run after that deadline. A further match or exhausted budget triggers the configured failure policy.

False-positive filtering (`filters/falsePositiveFilter.ts`) suppresses exact whitelist matches, standalone `[CS_*]` placeholders, code line ranges, semver strings, and non-secret hex hashes. For L3 spans, `filters/localModelPostFilter.ts` adds per-category confidence thresholds and suppresses inline code tokens, camelCase/PascalCase/snake_case identifiers, file paths, and plain public URLs without credentials.

## L3 ONNX NER runtime

- **Bundle catalog:** `astrlink-guard-int8` is registered under `MODEL_TASK.REDACTION` in `@cherrystudio/provider-registry` with 7 SHA-256-pinned INT8 files (`~39 MB`) installed to `feature.redaction.models`, reusing the shared `onnxruntime-node` artifact.
- **Isolated process.** The `inference-redaction` utility process loads the offline tokenizer and runs ONNX on the CPU. The handler limits each input to 6,000 UTF-16 units and six overlapping windows of 510 content tokens, with 64 tokens of overlap. Oversized inputs, incomplete batches and invalid model outputs trigger the failure policy. The decoder aligns predictions back to the original text.
- **Latency & circuit breaker:** `detectEntities()` enforces a caller-side 150 ms deadline via `Promise.race` (separate from a `>= 3 s` hard kill abort signal so cold-start loads can finish warming up in the background). Three consecutive failures open the circuit breaker for 30 s.
- **Batching.** `privacyRedactionFeature` batches the readable prompt strings for each provider call. A disabled or uninstalled model skips L3. An error checking readiness triggers the failure policy. Uninstalling the model disables `layers.localModel` via `taskHooks.ts`.

## Audit storage and UI ownership

- **Encrypted audit (Option B):** `redaction_request_audit` and `redaction_value_hit` tables (migration `0068_redaction_audit.sql`) store `maskedPreview`, SHA-256 `valueHash`, and `safeStorage`-encrypted originals (`src/main/data/services/redactionValueCrypto.ts`). If `safeStorage` is unavailable or Linux reports `basic_text`, storage degrades to `masked_only` (`encryptedOriginal = null`) without writing plaintext.
- **Storage** inserts a request and its hits in one transaction. Batches stay within the SQLite parameter limit. The audit service generates previews before storage, limits connection previews to a scheme and a mask, and sanitizes legacy connection previews at startup. Ordinary list queries page in SQL. Searches that need an original examine candidates in batches.
- **Retention** applies to every list, summary, detail query and original lookup. An expired value cannot be revealed or added to the whitelist by hash. `RedactionRetentionService` deletes expired rows at startup, hourly and when the retention setting changes. The charts and lists cover the same 7 or 30 UTC dates, including today, within the rolling retention window.
- **Queries** without keywords use DataApi for `/redaction/overview`, `/redaction/requests`, `/redaction/requests/:id` and `/redaction/values`. Historical keyword searches wait for 300 ms of idle typing and use the managed-window IpcApi commands `redaction.search_requests` and `redaction.search_values`. This keeps keywords out of DataApi diagnostics and decryption out of ordinary list queries. Only masked results return to the window. Managed windows also use IpcApi for `redaction.update_settings`, `redaction.reveal_value`, `redaction.whitelist_by_hash` and `redaction.clear_logs`. Main broadcasts `redaction.live_event` and owns scheduled cleanup.
- **Overview.** **Settings › Tools › Redaction** (`/settings/redaction`) shows a 7- or 30-day trend, the flow from request sources to providers, and audit records grouped by request or sensitive value. Both lists show up to 50 rows per page. Changing the view, date range or filters returns to the first page. The trend, request groups and request details use UTC. Source summaries report counts even when a degraded scan finds zero matches. **Live** shows the 50 most recent incoming events.
- **Audit changes.** Main notifies the page when records change. The overview, active list and any open request detail refresh together. Selecting a different request hides the previous hits and their actions while the new detail loads. Request details pair masked values with the placeholders sent to the provider. When an original is available, users can reveal it or add it to the whitelist. Closing the dialog, leaving the value list, hiding the tab or minimizing the window masks any revealed original and discards pending reveal results. Returning from configuration starts a fresh overview query. If that query fails, the page offers a retry and withholds the previous totals.
- **Rules & Config.** The configuration button and settings search both open `/settings/redaction?panel=config`. Search also targets the matching settings group. Both views share the master switch. Configuration covers detection layers, local model download and removal, custom rules, the whitelist, exemptions, failure mode, and retention. Each edit updates the latest saved preferences. Failed saves keep the rule or whitelist draft available for retry. Clearing the audit log requires confirmation and also resets session placeholder mappings.

A model exemption applies to a full `providerId::modelId` pair. A model with the same name on another provider is still checked. Deleting a custom provider also removes its provider and model exemptions in the same transaction. If an older exemption refers to an entry missing from the catalog, the picker shows its saved ID so the user can remove it.

## Agent controls

Interactive desktop agents use the built-in App component. Pi can load the tools with `tool_search` and the query `redaction`. Compatible [ACP sessions](./local-agent-runtime.md) get a dedicated `cherry_redaction` server. Both paths work while Settings is closed.

- `redaction_status` reports switches, local model readiness, failure policy, retention and exception counts.
- `redaction_overview` returns numeric counters for 7 or 30 days, capped at the configured retention period. It includes the effective window.
- `redaction_update` requires [approval](./tool-approval.md#mcp-approval-contract) for each patch, including in Full Access. It merges the requested switches, failure policy and retention into the latest `feature.redaction.settings` preference. The local layer requires an installed model.

The tools omit audit samples, provider and model IDs, rule text and whitelist values. Users manage individual exceptions, install models, reveal values and clear history in Settings.
