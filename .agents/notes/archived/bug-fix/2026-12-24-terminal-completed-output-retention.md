# Agent Note: Bound completed terminal capture retention

Status: implemented

English | [中文](2026-12-24-terminal-completed-output-retention.zh.md)

## Problem

`TerminalService` allocated a 64 KiB `TerminalCapture` ring for every execution and retained it after completion. Executions stay registered in `conversation.executions` for terminal tab/task history and replay receipts, and conversations containing any binding or execution are never removed by `closeConversation()`. With no output budget, a long-running session accumulated 3,228 retained captures (~202 MiB) in the main process.

## Decision

Release completed capture rings under an explicit retention budget while keeping resource state and replay protection intact. Main retains at most 64 completed execution suffixes per conversation and 512 application-wide (4 MiB / 32 MiB at 64 KiB each). Once an execution reaches `cleanup: 'confirmed'` with `state.outputCursor` equal to the captured cursor, Main assigns it a completion order and evicts the oldest unprotected completed captures whenever either budget is exceeded.

Running or unconfirmed executions, executions with an active `wait()`, and executions referenced by an open view remain resident. `TerminalCapture.release()` drops the backing `Uint8Array` and source tags while preserving the byte cursor; `read()` and `readSourceRun()` then return an empty result with `truncated: true` for cursors before the end. Execution state and replay bindings remain registered, so `listForView()`, task/tab lookup, and duplicate `start()` receipts keep their existing contracts.

## Alternatives considered

- Delete completed executions immediately: breaks retained terminal history and duplicate-launch receipts.
- Evict replay bindings or receipts: removes identity fencing and allows duplicate side effects.
- Rely only on the 4,096 binding cap: holds up to ~256 MiB and ends in admission refusal instead of reclaiming memory.
- Shrink the 64 KiB suffix itself: changes the documented retained-output suffix and read granularity.

## Consequences

Reopening an old completed terminal may show an empty, truncated output view instead of a capture that has been evicted. Resource metadata, list projections, and replay receipts remain available. Captures protected by active waits, open views, or unconfirmed cleanup can temporarily exceed the nominal budget, bounded by those owners. The limits are injectable through `TerminalServiceOptions` for tests and documented in the terminal module README.

## Verification

- Regression — `TerminalCapture.test.ts`: releasing a capture drops its ring while preserving the cursor and bounded truncated reads.
- Regression — `TerminalService.native.test.ts`: with a two-output budget, three completed executions evict the oldest capture while retaining its confirmed resource state and replay receipt.
- Regression — `TerminalService.native.test.ts`: the global budget evicts across conversations, and an open view keeps its capture while another completed capture is evicted.
- Regression — `TerminalService.native.test.ts`: the existing 33-execution task/tab history test still passes with the bounded retention.
