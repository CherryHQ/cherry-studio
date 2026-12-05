# Agent Note: Claude manual compaction has a completion deadline

Status: implemented

English | [中文](2026-12-04-claude-manual-compaction-timeout.zh.md)

## Problem

Manual `/compact` in the [Claude Code runtime owner](../../../../packages/agent-runtime-claude-code/src/owner.ts) could wait indefinitely when the completion receipt never arrived. The receipt requires a successful result matched by the singular `result.user_message_uuid` and a manual `compact_boundary`. With no timeout, the session could stay `compacting` and the next message would never dispatch. A close failure during standalone recovery in [AgentSessionRuntimeService](../../../../src/main/ai/agentSession/AgentSessionRuntimeService.ts) could also leave compaction occupancy held.

## Decision

The owner installs one 300 000 ms deadline for each manual compaction operation. If the deadline expires without a confirmed receipt, the operation settles as `unknown` with `runtimeError('compact','compaction-timeout')`. The existing success rule stays unchanged. Once the receipt is confirmed, an optional archive-summary read runs outside the event reader. If the read is still pending at the deadline, the operation settles as confirmed without a summary. The read cannot block processing of the next reply.

The 300 000 ms limit is a provisional product deadline without a measured production bound. There is no preference or environment override, automatic retry, progress-based extension, or second watchdog.

Standalone recovery attempts a strict close after an unconfirmed outcome. If the close fails, it releases compaction occupancy, records the outcome as `unknown` in shared cache, and returns restart guidance. Admission stays closed until the previous process is confirmed to have exited. An unconfirmed outcome writes no compaction marker to the timeline.

## Alternatives considered

- Treat `command_lifecycle.completed` as another terminal signal. The pinned SDK 0.3.311 does not establish that standalone `/compact` emits this frame, so accepting it could persist a false success.
- Match membership in plural `user_message_uuids`. The singular identity already covers the completion contract, so broader matching would rely on an unproven signal.
- Clear the queue and force dispatch after a failed close. The previous process may still be running because its exit is unconfirmed.

## Consequences

Manual compaction can end with a visible warning. Once close succeeds, the user can continue or retry `/compact`. A confirmed compaction without a readable archive summary is still recorded as successful. A failed close preserves queued messages and keeps the session closed to new work pending restart.

The tests include neither a live Electron or Windows replay nor a captured frame sequence from the original incident. The 300 000 ms deadline remains unvalidated in production.

## Verification

- Regression — `pnpm test:agent-runtime-claude-code packages/agent-runtime-claude-code/tests/owner.test.ts`: catches missing or mismatched receipts leaving compaction pending and a pending archive read blocking the next reply or downgrading confirmed success.
- Regression — `pnpm test:main src/main/ai/runtime/claudeCode/__tests__/desktopRuntime.integration.test.ts`: checks that only confirmed compaction writes a timeline marker, queued delivery resumes once after confirmed close, and a failed close preserves the queue, blocks new work, and returns restart guidance.
- Regression — `pnpm test:main src/main/ai/agentSession/__tests__/AgentSessionRuntimeService.test.ts`: covers the existing shared compaction state, occupancy, completion, and connection-error behavior.
