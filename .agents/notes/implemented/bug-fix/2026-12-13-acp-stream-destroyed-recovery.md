# Agent Note: Recover an ACP session from a destroyed stdio stream

Status: implemented

English | [中文](2026-12-13-acp-stream-destroyed-recovery.zh.md)

## Problem

Issue #27531 reports a Windows 11 conversation with a local ACP agent failing with `Internal error: Cannot call write after a stream was destroyed`, and failing the same way on every later attempt until the app restarted. The cause of the destroyed stream was not identified from the report. Three gaps in Cherry made the failure impossible to diagnose and impossible to recover from:

- The agent answers with a bare JSON-RPC `-32603` and no `data`. `formatAcpError` attached the peer's `stderr` only to the two exit messages (`ACP connection closed`, `Local agent process exited`), so the process stderr was dropped and the bare `RequestError` was returned.
- `acpError` formatted the failure without the preset. Model discovery (`AcpManagement.run`) and chat (`AcpConnection`) both called it, so the main-process log could not tell which ACP agent failed.
- A rejected request does not tear a connection down: `AcpConnection` is disposed only by an explicit close or when its connection loop reports a failure. With the process alive and its stdio broken, `reconcile` still answered `'current'`, `ensureConnection` reused the connection, and `refreshSessionCommands` awaited `getSupportedCommands()` without handling its rejection. The broken connection stayed current, and each later `setLocalSessionInteractive` prepared on it again.

## Decision

- `formatAcpError` falls back to `stderr` for a `RequestError` with code `-32603` when `error.data` yields no string detail, exactly like the two exit messages. `error.data.details` or `message` keep priority, blank `stderr` returns the original error object, other codes are unchanged, and redaction with the 4000-character tail stays in `acpError`.
- `acpError(error, stderr, presetId?)` writes one structured warning, `ACP operation failed` with `{ presetId, errorName, errorCode, hasStderr }`, from `acpError.ts` only. `AcpManagement.run`, `AcpConnection.start` and `AcpConnection.finish` pass `this.config.presetId` and log nothing themselves. No environment, token or raw stderr is recorded, and a successful turn (`finish(undefined, …)`) logs nothing.
- `refreshSessionCommands` catches a rejected `getSupportedCommands()`, closes the suspect connection through the existing `closeConnectionAsync(entry)`, the same path as the `failed` reconcile verdict, and rethrows the error. It does not close the connection when the entry is busy, autonomous, transitioning, or holds an admitted live turn, nor when the captured connection is no longer current or the entry is closing. Nothing is retried: the next open waits for the close barrier and spawns a new process, consistent with the [ACP v1 runtime note](../architecture/2026-11-09-agent-runtime-acp-v1.md).

## Alternatives considered

- Change `IpcApiService`, `IpcError` or the renderer message. The IPC layer already delivers the error unchanged; the loss happens before it.
- Match the destroyed-stream message and retry, add a state machine, or restart the OpenClaw gateway. A string match on one agent's wording, a new state and a speculative restart each cost more than a fail-closed eviction that covers the whole class, and the destroyed stream was never traced to the gateway.
- Log the preset at the call sites. `AcpManagement` and `AcpConnection` would both write, and model discovery does not pass through `ensureConnection`, so one log in `acpError.ts` covers both paths with a single write.
- Close unconditionally on the rejected read. `refreshSessionCommands` can run while a turn is streaming; closing then would interrupt that turn.
- Reproduce on a Windows 11 VM across every preset before merging. The reporter did not reproduce it and the QA request went unanswered, so a blind matrix run is expensive and uncertain. The diagnostics and the eviction merge first; single-point reproduction follows once `presetId` and `stderr` are available.

## Consequences

- A bare `-32603` now carries the agent's stderr, redacted and cut to its last 4000 characters. Errors that already carry details, and every other code, read exactly as before.
- Each failed ACP operation on a preset adds one warning line naming the preset, its error name and code, and whether stderr exists. Successful turns stay silent.
- On an idle session, a failed catalog read costs one process respawn on the next open, and the session prepares again instead of failing until restart. During a live turn the broken connection is kept and the error surfaces as before.
- The failed read is still not retried, and the root cause of the destroyed stream is still unknown. This note records diagnosis and recovery, not a claim about the external agent.

## Verification

- Regression — `pnpm test:agent-runtime-acp packages/agent-runtime-acp/tests/desktopWire.test.ts`: a bare `-32603` `RequestError` with stderr returns a `RequestError` that keeps the code and appends the stderr; empty or blank stderr returns the original error object; explicit `data.details` wins over stderr; `-32602` and `-32800` are returned untouched.
- Regression — `pnpm test:main src/main/ai/runtime/__tests__/connections.test.ts`: `acpError(new RequestError(-32603, …), 'boom sk-ant-…', 'claude-code')` keeps the code and the redacted stderr and logs `{ presetId: 'claude-code', errorName: 'RequestError', errorCode: -32603, hasStderr: true }` once; without `presetId`, and for the `undefined` error of a successful turn, nothing is logged.
- Regression — `pnpm test:main src/main/ai/agentSession/__tests__/AgentSessionRuntimeService.test.ts`: a connection whose `getSupportedCommands()` rejects while `reconcile` answers `'current'` is closed once, the error is rethrown, and the next `refreshSessionCommands` connects a replacement and returns its catalog; the same rejection during an admitted live turn leaves the connection open, and it still serves the refresh after the turn.
