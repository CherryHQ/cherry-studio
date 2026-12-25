# Agent Note: Remove historical and fixed terminal admission caps

Status: implemented

English | [中文](2026-12-25-terminal-admission-capacity.zh.md)

## Problem

`TerminalService` kept permanent replay records for every terminal start and keyed mutation. `bindingCount` never decreased, `conversation.bindings` and `conversation.mutations` never evicted settled keys, and `start()` and `mutate()` refused new work once those historical counts reached 4,096 globally or 1,024 per conversation. A long-lived app could therefore reject every shell tool with `Shell admission rejected: capacity_exceeded` even when no task or terminal was active, and only restarting recovered it. Separately, fixed caps of four active pipes or PTYs per conversation, sixteen active pipes globally, and eight live Hosts rejected legitimate parallel terminal work.

## Decision

Historical replay bindings and mutation receipts stay in memory for duplicate-launch and duplicate-mutation fencing, but they no longer gate admission. Live Terminal Hosts, active pipes, and active PTYs are not capped. Idle Hosts continue to recycle after their resources settle, and stale Hosts retire when new work arrives. The per-kind four-resource check in `TerminalHost` is removed as well. Only transient backpressure remains: pending admissions are limited to eight per conversation and thirty-two globally, and mutation queues remain bounded by the existing pending checks.

## Alternatives considered

- Keep the historical caps and delete settled bindings: eviction removes replay identity fencing and could allow a duplicated side effect after a lost acknowledgement.
- Keep the caps and raise their thresholds: a long-running app would still eventually refuse shell admission until restart.
- Keep eight Hosts and evict the least-recently-used one: this silently terminates terminals and commands in another conversation; arbitrary active limits were not a measured capacity contract.

## Consequences

Replay maps and retained execution metadata can grow for the lifetime of the app process; completed output captures remain bounded by the existing 64 KiB suffix budget, so retained metadata is small. Duplicate `start()` and keyed `mutate()` calls keep their existing identity-fencing behavior. A very large number of simultaneously live conversations creates one utility Host per conversation, so OS process pressure is the natural backstop instead of admission refusal. User-visible shell failures for historical counts and fixed active limits are removed.

## Verification

- Regression — `pnpm test:main src/main/services/terminal/__tests__/TerminalService.native.test.ts`: 43 passed; proves more than four active pipes per conversation and more than eight live Hosts are admitted, while unconfirmed cleanup and explicit retry still reclaim usage.
- Regression — `pnpm test:main src/main/services/terminal/utilityEntries/__tests__/TerminalHost.test.ts src/main/services/terminal/utilityEntries/__tests__/TerminalHost.native.test.ts src/main/ai/runtime/terminal/__tests__/TerminalTools.native.test.ts`: 42 passed; covers real Host execution, stop/seal paths, and native terminal tool adapters after removing the Host-side per-kind cap.
- Regression — `pnpm typecheck:node`: passed with Node 26.15.1.
- Regression — `pnpm exec oxlint --deny-warnings` and `pnpm exec oxfmt --write` on the three changed TypeScript files: 0 warnings and 0 errors.
