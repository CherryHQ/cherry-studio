---
description: Local pre-egress privacy redaction pipeline, three-layer detection (secret, rule, ONNX NER), streaming restoration, encrypted audit storage, and Settings UI ownership
sources:
  - src/main/ai/redaction
  - src/main/ai/localModel/capabilities/redaction
  - src/main/ai/runtime/aiSdk/params/features/privacyRedaction.ts
  - src/main/data/services/RedactionAuditService.ts
  - src/renderer/pages/settings/ToolSettings/RedactionSettings
---

# Privacy Redaction

Cherry Studio includes an opt-in, local pre-egress privacy redaction subsystem designed around main-path high availability. Sensitive values are replaced with JSON-safe session-scoped placeholders (`[CS_<TYPE>_<N>]`) before outbound provider requests and restored locally in responses and tool calls without mutating persisted conversation history.

## High-availability invariants

- **Default off, zero overhead:** `privacyRedactionFeature.applies()` returns `false` when disabled globally, adding no middleware, storage writes, or latency.
- **Fail-open default:** Detector failures, timeouts, or circuit-breaker trips degrade gracefully by forwarding original text (or L1+L2 results when only L3 fails) and recording `status = 'degraded'`. Users may explicitly opt into `fail-closed`.
- **Non-blocking audit writes:** SQLite audit persistence (`RedactionAuditService`) and live event broadcasts (`redaction.live_event`) run asynchronously and never throw into AI streams.
- **Prefix-buffered streaming restoration:** Ordinary tokens pass through immediately; only potential `[CS_` placeholder prefixes buffer briefly, and buffers flush on `text-end`, `reasoning-end`, `tool-input-end`, `finish`, `error`, or stream flush.
- **Protocol safety:** Only readable text and tool-result strings are masked; binary parts and provider encrypted/signed blocks (`providerOptions`, `thoughtSignature`, `redacted_thinking`, `reasoning_details`) remain untouched.
- **Session isolation:** `SessionMapperRegistry` keeps placeholder mappings isolated per session (`topicId`, `conversation.id`, or `requestId`) inside a bounded LRU/TTL registry (200 sessions, 1 hour TTL).
- **Local provider exemptions:** Local providers (`ollama`, `lmstudio`, local LLM providers, loopback base URLs) and user-configured provider/model exemptions bypass interception automatically.

## Detection layers

Overlapping spans resolve deterministically by priority `secret > rule > local_model`, then longer span, then earlier offset.

| Layer | Module | Scope |
| --- | --- | --- |
| L1 `secret` | `src/main/ai/redaction/detectors/secretDetector.ts` | Vendor API keys, PEM private keys, JWT/Bearer tokens, credentialed connection strings, value-only env/config assignments |
| L2 `rule` | `src/main/ai/redaction/detectors/ruleDetector.ts` | Email, phone, ISO 7064 Mod 11-2 China 18-digit ID card, Luhn-checked bank card, IPv4 (excluding semver), and validated user literal/regex rules |
| L3 `local_model` | `src/main/ai/localModel/capabilities/redaction/` + `src/main/ai/redaction/filters/localModelPostFilter.ts` | Optional `astrlink-guard-int8` ONNX INT8 token-classification model (`QuantumNous/astrlink-guard`, Apache-2.0) |

False-positive filtering (`filters/falsePositiveFilter.ts`) suppresses exact whitelist matches, existing `[CS_*]` placeholders, code line ranges, semver strings, and non-secret hex hashes. For L3 spans, `filters/localModelPostFilter.ts` adds per-category confidence thresholds and suppresses inline code tokens, camelCase/PascalCase/snake_case identifiers, file paths, and plain public URLs without credentials.

## L3 ONNX NER runtime

- **Bundle catalog:** `astrlink-guard-int8` is registered under `MODEL_TASK.REDACTION` in `@cherrystudio/provider-registry` with 7 SHA-256-pinned INT8 files (`~39 MB`) installed to `feature.redaction.models`, reusing the shared `onnxruntime-node` artifact.
- **Isolated process:** `RedactionInferenceService` runs inference in the `inference-redaction` utility process (`electron.vite.entries.config.ts`) via `InferenceServiceBase`. Tokenizer loading uses `@huggingface/transformers` `AutoTokenizer.from_pretrained(modelDir)` offline, and `bioDecoder.ts` handles SentencePiece/WordPiece offset alignment, sliding-window chunking, and BIO decoding.
- **Latency & circuit breaker:** `detectEntities()` enforces a caller-side 150 ms deadline via `Promise.race` (separate from a `>= 3 s` hard kill abort signal so cold-start loads can finish warming up in the background). Three consecutive failures open the circuit breaker for 30 s.
- **Batching:** `privacyRedactionFeature` collects all readable prompt strings and calls `redactionService.detectLocalModelSpansBatch()` once per request. Uninstalling the model disables `layers.localModel` via `taskHooks.ts`.

## Audit storage and UI ownership

- **Encrypted audit (Option B):** `redaction_request_audit` and `redaction_value_hit` tables (migration `0072_redaction_audit.sql`) store `maskedPreview`, SHA-256 `valueHash`, and `safeStorage`-encrypted originals (`src/main/utils/redactionValueCrypto.ts`). If `safeStorage` is unavailable or Linux reports `basic_text`, storage degrades to `masked_only` (`encryptedOriginal = null`) without writing plaintext.
- **Retention & queries:** DataApi serves `/redaction/overview`, `/redaction/requests`, `/redaction/requests/:id`, and `/redaction/values`. IpcApi handles `redaction.reveal_value`, `redaction.whitelist_by_hash`, `redaction.clear_logs`, `redaction.cleanup_expired`, and `redaction.live_event`.
- **Single-page UI with sub-page config:** **Settings › Tools › Redaction** (`/settings/redaction`, `src/renderer/pages/settings/ToolSettings/RedactionSettings/`) opens directly to the **Overview** view (KPI hero, sparkline, multi-strand SVG flow diagram, borderless source breakdown, and flat By Request / By Value / Live audit console with reveal and 1-click whitelist). Clicking **Rules & Config ›** opens an in-page second-level view with a Back button and master toggle containing layer toggles, interactive `astrlink-guard-int8` model download/progress/cancel/remove controls, custom rules, whitelist, exemptions, failure mode, retention, and log clearing.
