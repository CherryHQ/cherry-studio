# Agent Note: Normal-chat context hard ceiling

Status: implemented

English | [中文](2026-12-06-normal-chat-context-hard-ceiling.zh.md)

## Problem

Normal chat assembled a prompt of 72213 tokens against a custom model window of 72192 and sent it as-is; the provider rejected it with `request (…) exceeds the available context size (…)`. The 80%-of-input-room trigger only starts LLM summarization, so a disabled compressor, a failed or no-op summarization, or a missing keep boundary left the over-window prompt untouched.

## Decision

The about-to-send prompt honors a hard ceiling of `max(trigger, 90% input room)`. When the estimate still exceeds it and LLM summarization cannot run or cannot find a boundary, turn-start durable history and the in-loop `prepareStep` hook fall back to a non-LLM sliding window that drops oldest turns until the estimate fits. The window snaps only to `user` rows, preserves leading `system` messages and tool-call atomicity, keeps the current question, and never advances the durable compaction boundary; single-message overflow is served as-is so the provider 400 still classifies as `context_length` with a clear/compact action. The fallback verifies the full candidate (prefix plus suffix) before sending, so it never forwards an over-budget newest turn alone, and the in-loop guard stays active after a summarizer failure. Windowed allow-lists preserve the full-path `read_file` handles, so surviving same-named attachments keep their handles. Disabled context management still opts out.

## Alternatives considered

- Reserving headroom inside `resolveInputRoom` when no `max_tokens` is declared: would move every trigger earlier for all users, a larger behavior change than the emergency guard needs.
- Ceiling at 100% of input room: minimal but leaves no margin for estimator error or completion headroom.
- Registering overflow-recovery middleware without a compressor: left unchanged; the pre-send fallback plus existing `context_length` classification already covers that path.

## Consequences

Over-window prompts are windowed before send except for single-message overflow, which keeps its classification path. The stored history and compaction boundary stay unchanged on fallback; only the served view shrinks. A 100% threshold is respected because the ceiling never sits below the trigger.

## Verification

- Regression — `pnpm vitest run src/main/ai/contextBuild/__tests__/resolveInputRoom.test.ts`: 9 passed, including 72213-vs-72192 ceiling case.
- Regression — `pnpm vitest run src/main/ai/runtime/aiSdk/params/features/__tests__/inLoopCompaction.test.ts`: 38 passed, including no-op/failure windowing and single-message passthrough.
- Regression — `pnpm vitest run src/main/ai/streamManager/context/__tests__/PersistentChatContextProvider.compaction.test.ts src/main/ai/streamManager/context/__tests__/PersistentChatContextProvider.overflow.test.ts`: 34 passed, including the exact 72192/72213 custom-model shape with stored history unchanged.
- Regression — `pnpm vitest run src/main/features/apiGateway/__tests__/errors.http.test.ts`: 1200 passed, pinning `exceeds the available context size` as overflow.
