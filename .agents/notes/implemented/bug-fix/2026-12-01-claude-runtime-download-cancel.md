# Agent Note: Cancellable Claude runtime download with fail-fast tasks

Status: implemented

English | [中文](2026-12-01-claude-runtime-download-cancel.zh.md)

## Problem

Once the Claude Code runtime download started, it could not be cancelled from the UI, and a failed or stalled download left agent tasks waiting on the shared install promise with no way out (#23417).

## Decision

`ClaudeCodeBinaryService.cancel()` aborts the in-flight download/install through the existing `AbortController`. An abort settles the install as sticky `error: 'cancelled'` (never auto-restarts; explicit `ensure(true)` retry only), cleans staging, and unblocks waiters: `ensureExecutable()` throws `runtime_unavailable` so tasks fail with a clear error instead of staying queued. The renderer shows a Cancel button during `downloading`/`installing` in `ClaudeCodeDownloadStatus` (both composer slots) and a "Download cancelled." message with Retry on the cancelled state.

## Alternatives considered

- Optimistically publish `cancelled` on click. A download that finishes in the same instant would then report cancelled despite an installed runtime; settlement-driven state avoids the race.
- Reuse `missing` for the cancelled state. `missing` is transient and offers no Retry action, which would leave Send blocked with no path forward.
- Report aborts as `network`. A user-requested cancel is not a connectivity failure and must not be retried implicitly.

## Consequences

A new `ai.claude_code.binary.cancel` IPC route and a `'cancelled'` error kind exist on `ClaudeCodeBinaryStatus`. Shutdown aborts now also report `cancelled` instead of `network`; the shutdown test only asserts the `error` phase. Cancel during `installing` aborts before the final rename, so a verified binary is never discarded.

## Verification

- Regression — `ClaudeCodeBinaryService.test.ts`: cancel is a no-op without an in-flight download; cancelling a streamed download publishes `error/cancelled`, cleans `.download-*`, rejects `ensureExecutable()` waiters, stays sticky, and explicit retry repairs it.
- Regression — `ClaudeCodeDownloadStatus.test.tsx`: the Cancel button calls `ai.claude_code.binary.cancel` during download; the cancelled state keeps Send blocked, hides Cancel, and offers Retry.
- `pnpm vitest run` on the touched suites, full `pnpm typecheck`, `oxfmt`, and `oxlint` are clean.
