# Agent Note: Harden context handoff budgeting, compaction checkpoints, and legacy seed self-healing

Status: implemented

English | [中文](2026-12-29-handoff-history-budgeting-and-repair.zh.md)

## Problem

Cross-agent and fresh-context handoff in `readSessionHistory` used a fixed 100,000-character budget regardless of the target model's context window or CJK token density, serialized parts via a denylist that leaked `providerMetadata`, `thinkingSignature`, and UI noise, left oversized tool inputs and reasoning untruncated, re-emitted raw historical `FileUIPart` blocks (including inline base64), eagerly hydrated all deferred tool outputs before trimming, dropped an entire newest turn when it exceeded remaining budget, crashed when a failed tool part omitted `errorText` (#27516), and ignored completed compaction checkpoint summaries. Independently, existing Pi Durable sessions that already persisted an oversized `cherry.reference-context` entry (>50% of the model window) could neither submit turns nor find a `/compact` cut point (#27052, #27058).

## Decision

1. **Dynamic token budgeting with remote + BPE counting**: `readSessionHistory` budgets handoff text in tokens against `min(maxTokens = 16_000, 25% contextWindow)` (and native context headroom below the 80% compaction threshold in delta mode). When the candidate history is trimmed or exceeds 50% of budget, `src/main/ai/tokens/remoteTextCount.ts` queries authoritative provider token-count endpoints (Anthropic `/v1/messages/count_tokens`, Gemini `:countTokens`, OpenAI Responses `/v1/responses/input_tokens`, 5s timeout) and falls back to the built-in local `o200k_base` BPE tokenizer (`loadGptO200kTokenizer()`).
2. **Strict part whitelist, path-only attachments, lazy hydration, and head/omit-middle/tail truncation**: `serializeHistoryRow` whitelists only model-relevant parts (`text`, truncated `reasoning`, path-only `file` metadata, `scheduled-run-report`, and tool calls with head/tail-truncated `input` and `output` plus guarded `errorText`). Historical attachments are referenced by file path in text rather than re-emitted as raw `FileUIPart` blocks. Deferred tool outputs are hydrated lazily from the tail, and oversized payloads, single turns, and multi-turn slices consistently retain head and tail while omitting the middle so the newest turn is never dropped.
3. **Compaction checkpoint reuse**: When the active slice after `data-clear` (or `afterMessageId` in delta mode) contains a completed non-`in-loop` `data-compaction-anchor` with a non-empty `summary`, `readSessionHistory` folds pre-compaction rows into `[Compacted conversation summary]` and serializes only post-anchor parts (preserving the triggering user row on turn-start auto-compaction). Anchors without a summary fall back to ordinary budgeting so earlier context is never discarded.
4. **Pi Durable legacy self-healing**: `repairOversizedReferenceContext` in `packages/agent-runtime-pi-durable/src/runtime.ts` inspects active entries after the latest compaction boundary on `compact()` and root `submitTurn()`. Only when active usage exceeds 50% of the model window does it submit an append-only `ContextEdit` (`cherry.reference-context-repair`, `action: 'replace'`) trimming oversized `cherry.reference-context` entries to head+tail, leaving healthy prefixes and KV caches untouched.

## Alternatives considered

Keeping a fixed character limit or simple `chars / 4` heuristic underestimates CJK and structured JSON payloads on small windows (16K–32K) while over-truncating on large windows. Re-emitting raw historical `FileUIPart` blocks inflates wire payloads and risks duplicate base64 decoding across runtimes; path-only references let agents inspect files on demand. Rewriting Pi Durable history unconditionally or truncating healthy reference entries would invalidate provider KV caches on every turn, whereas threshold-gated append-only `ContextEdit` preserves healthy prefixes while unlocking stuck sessions.

## Consequences

New handoffs stay safely within target model windows across 16K–1M models, avoid `#27516` crashes, reuse existing compaction summaries when available, and preserve native KV prefix caches across cross-agent round-trips (`syncDelta` remains append-only). Legacy oversized Pi Durable sessions recover automatically on their next turn or `/compact`. Historical images are passed as file paths/metadata rather than raw inline image bytes, so a target agent must read the referenced file if pixel inspection is required.

## Verification

- Regression — `src/main/ai/tokens/__tests__/remoteTextCount.test.ts`: remote token counting for Anthropic, Gemini, and OpenAI Responses plus local `o200k_base` BPE fallback on errors and unsupported endpoints.
- Regression — `src/main/ai/agentSession/__tests__/sessionHistory.test.ts`: dynamic window and delta headroom budgeting, strict part whitelist, `#27516` missing `errorText` guard, path-only historical attachments, lazy hydration, single-turn and multi-turn head+tail middle omission, and compaction checkpoint reuse/fallback.
- Regression — `packages/agent-runtime-pi-durable/tests/runtime.test.ts`: append-only `ContextEdit` self-healing of oversized legacy `cherry.reference-context` entries on `compact()` and `submitTurn()` while leaving healthy prefixes untouched.
- Regression — `src/main/ai/agentSession/__tests__/handoffAudit.aimock.integration.test.ts`: 13 real-harness integration audit scenarios across Pi Durable, real Claude Code CLI, and Local ACP against `@copilotkit/aimock` verifying token budgets, wire bytes, KV prefix cache hit rates, `#27052` self-heal, and compaction checkpoints.
