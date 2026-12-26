# Agent Note: Reuse idle terminal Hosts through a short grace period

Status: implemented

English | [中文](2026-12-25-terminal-host-idle-reuse.zh.md)

## Problem

`TerminalService` retired a ready Host as soon as its last resource settled: `recycle()` immediately marked the Host `closing` and stopped its `terminal.host` utility process. Agent Bash tool calls each run one short-lived `kind: 'pipe'` execution through the same conversation runtime, so consecutive calls could not reuse the Host. Production logs showed roughly 32 Host process spawns and exits per minute, paying startup and teardown cost for every sequential shell command.

## Decision

Keep an idle ready Host warm for a 15-second grace period (`DEFAULT_HOST_IDLE_GRACE_MS`, injectable through `TerminalServiceOptions.hostIdleGraceMs`) before retiring it. `recycle()` schedules one unref'd timer per Host; repeated calls cancel and replace the previous timer. New work in the same conversation cancels pending retirement and reuses the ready Host: `ensureHost()` reuses it, `command()` and workspace admission mark it busy while in flight, and activity schedules a fresh grace period when it settles. Activity that arrives after the timer fired waits for confirmed retirement and starts a replacement generation.

Only an empty ready Host with no pending admissions, preparations, or resources schedules retirement. Explicit lifecycle operations keep immediate retirement: `closeConversation()` cancels any grace timer and retires an idle Host, `prepareReopenConversation()` retires immediately after draining output, Host loss and `onStop()` retire directly, and `retire()` clears the timer. Conversations still own separate Hosts.

## Alternatives considered

- Keep immediate retirement and optimize Host startup: avoids idle process memory but does not remove per-call spawn and teardown latency.
- Reuse one Host across conversations: breaks conversation ownership, admission fencing, and isolated workspace and context state.
- Keep idle Hosts alive indefinitely or until application shutdown: leaks utility processes for abandoned conversations.
- Batch or debounce commands in the Agent tools: changes tool semantics and does not help other `TerminalService` clients.

## Consequences

Consecutive commands within 15 seconds in one conversation reuse one utility process, reducing sequential spawn and teardown. Idle Hosts retain their utility process and VT runtime for up to the grace period after their last resource settles. Released resources keep returning unavailable semantic read results while their Host remains warm, and failed Ghostty runtime initialization is cleared so a later PTY launch retries. A busy or lost Host still blocks or replaces admission as before; a Host whose grace expires while new work is admitted is retired and replaced through the existing confirmed-exit path. Timer state is in-memory only.

## Verification

- Regression — `pnpm test:main src/main/services/terminal/__tests__/TerminalService.native.test.ts`: 51 passed; covers grace-period reuse, retirement after expiry, timer reset on new work, workspace admission in flight, expired-grace replacement, immediate close/reopen/loss/disposal, separate conversations, and unavailable semantic reads for released resources during grace.
- Regression — `pnpm test:main src/main/services/terminal/utilityEntries/__tests__/TerminalHost.native.test.ts src/main/services/terminal/utilityEntries/__tests__/TerminalHost.test.ts src/main/services/terminal/utilityEntries/__tests__/TerminalHost.search.test.ts`: 35 passed; covers PTY recovery after transient Ghostty initialization failure alongside Host lifecycle behavior.
- Regression — `pnpm test:main src/main/ai/runtime/terminal/__tests__/TerminalTools.native.test.ts src/main/ipc/handlers/__tests__/terminal.native.test.ts src/main/ai/agentSession/__tests__/ShellCompletionStateMachine.native.test.ts`: 34 passed; covers the Agent Bash and IPC consumers with the default grace period.
- Regression — `pnpm typecheck:node`: passed with Node 26.15.1.
- Regression — `pnpm exec oxlint --deny-warnings` and `pnpm exec oxfmt` on changed TypeScript files: 0 warnings and 0 errors.
