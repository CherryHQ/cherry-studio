# Agent Note: Pi Durable context compaction settings

Status: implemented

English | [中文](2026-12-07-pi-durable-context-compaction.zh.md)

## Problem

Pi Durable used its fixed reserve to decide when to compact. Its desktop host did not pass the global Context Management switches or threshold.

## Decision

Read the global policy on each native preparation and passive measurement. The percentage caps the blocking threshold for each conversation's model window. The fixed reserve still determines the summary output budget. Cap the background lead and retained history only for percentage-driven threshold compaction so small windows can produce an eligible cut.

Keep the scheduled reuse pre-send check. It awaits compaction before admitting the task's input and reports failures through the scheduled run.

## Alternatives considered

- Encode the percentage as a larger reserve. This also increases the maximum output for a summary.

## Consequences

Either global switch can turn off native threshold and overflow compaction. Explicit compaction and scheduled reuse can still summarize. Compaction summaries stay in native context and out of projected messages. The committed context total carries the provider's reported precision when its usage covers the full reading.

## Verification

- Regression — Issue #25399: native threshold compaction ignored the global threshold percentage (always using the fixed reserve) and allowed a late background summary at the active cut to overwrite a committed blocking summary (`packages/agent-runtime-pi-durable/tests/nativeThresholdCompaction.test.ts`).
- Regression — Provider-reported context totals were labelled estimated, and native summary entries were projected as user messages (`packages/agent-runtime-pi-durable/tests/{contextUsage,projection}.test.ts`, `src/main/ai/agentSession/__tests__/RootMessageProjection.test.ts`).
- Regression — The desktop host passed no global compaction settings to pi-durable, so neither fresh nor warm connections respected Context Management switches or threshold updates; live preference reads now apply both switches and threshold changes on a warm connection without rebuilding it (`src/main/ai/runtime/piDurable/PiDurableRuntimeConnection.native.test.ts`).
