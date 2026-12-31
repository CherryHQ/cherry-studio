# Agent Note: Isolate oversized L3 redaction inputs and warm up the NER worker

Status: implemented

English | [中文](2026-12-30-redaction-l3-batch-resilience.zh.md)

## Problem

The [privacy redaction contract](../feature/2026-12-23-privacy-redaction.md) sends readable `system`, `instructions`, `user`, `assistant`, and `tool` strings in a single L3 ONNX NER batch. Agents with long system prompts (for example over 20,000 characters) hit `MAX_INPUT_CHARS = 6,000` or the six-window token cap. Because the worker threw on the first oversized item, the whole batch failed, short user text lost L3 detection, and input-budget rejections incremented the 3-failure / 30 s circuit breaker. In addition, the 60 s idle timeout and lack of startup warmup caused repeated cold-start `model_timeout` failures under the 150 ms caller deadline, and placing system prompts ahead of user messages could starve user text.

## Decision

Export `REDACTION_MAX_INPUT_CHARS = 6_000` in the shared protocol, add optional `budgetMs` on requests, and return `skippedIndices` and `timedOut` on results. Pre-filter entries above `REDACTION_MAX_INPUT_CHARS` before IPC in `RedactionService`, and skip oversized character or token-window items per slot inside `inferenceRedactionHandlers.ts` instead of throwing. Keep genuine model, alignment, and logits failures throwing so hardware fallback and the host circuit breaker still catch broken workers.

Order eligible batch items by priority (`user` newest-first, then `assistant`/`tool`, then `system`/`instructions`) in `privacyRedaction.ts`. Pass a cooperative worker `budgetMs` smaller than the caller timeout so the worker stops between items or windows and returns completed entities alongside `timedOut: true` and remaining non-empty indices in `skippedIndices`. Do not count skipped items or cooperative partial results as circuit-breaker failures.

Preserve the existing failure contract: L1 and L2 still scan every string, `fail-open` records `degraded` (`model_failed` or `model_timeout`) while keeping completed L3 matches, and `fail-closed` throws `RedactionBlockedError`. Extend `redactionInferenceProcess.idleTimeoutMs` to 10 minutes and run deduplicated background `warmup()` (`texts: []`) from `RedactionInferenceService.onReady()` and on `feature.redaction.settings` changes without counting warmup errors toward the circuit breaker.

## Alternatives considered

Raising `MAX_INPUT_CHARS` or allowing unbounded sliding windows on CPU would exceed the 150 ms latency budget on 20k+ character prompts. Silently dropping oversized inputs without reporting degradation would mask partial L3 coverage in `fail-open` mode and violate `fail-closed` guarantees. Skipping `system` prompts across all layers would break the [request-isolation contract](2026-12-25-redaction-request-isolation.md) that requires L1/L2 scanning on system instructions.

## Consequences

Requests containing oversized system prompts still record `degraded` in `fail-open` mode and block in `fail-closed` mode, while short user messages in the same request receive L3 detection and no longer trigger the 30 s circuit breaker. Keeping the ~39 MB worker process warm for 10 minutes trades modest idle memory for eliminating repeated cold-start timeouts between turns.

## Verification

- Regression — `inferenceRedactionHandlers.test.ts` covers mixed oversized char/token batches, cooperative `budgetMs` partial returns, empty-batch warmup, and continued rejection of malformed model outputs.
- Regression — `inferenceProcess.test.ts` verifies the 10-minute redaction worker idle lifetime.
- Regression — `RedactionInferenceService.test.ts` verifies cooperative `budgetMs`, no circuit-breaker increment on partial results, deduplicated warmup, and `onReady()` / preference-toggle warmup triggers.
- Regression — `privacyRedactionFeature.test.ts` reproduces an oversized 22k-char system prompt alongside short user text, checks scan priority ordering with partial timeout results, validates malformed `skippedIndices` / `timedOut` payloads, and confirms `fail-closed` blocking and log redaction.
- Regression — `engine.test.ts` confirms L1/L2 scanning and overlap rules remain intact.
- Regression — Real `astrlink-guard-int8` ONNX CPU check on a synthetic 21,927-char system prompt plus short Chinese user text measured 213.7 ms cold warmup, 12.3 ms direct handler call (`skippedIndices: [0]`, person entity score 0.996), and 1.7–6.5 ms across four consecutive runs with zero circuit-breaker trips.
- Regression — Live Electron dev run on macOS confirmed `[inference.redaction#1]` auto-spawned and became ready in 51 ms during `onReady()`, and four consecutive long-system-prompt agent requests logged `skippedCount: 1` without `model_timeout` or circuit-breaker trips.
