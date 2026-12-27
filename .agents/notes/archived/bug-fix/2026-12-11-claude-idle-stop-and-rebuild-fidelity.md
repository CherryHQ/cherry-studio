# Agent Note: Preserve idle Claude connections and rebuild history

Status: implemented

English | [中文](2026-12-11-claude-idle-stop-and-rebuild-fidelity.zh.md)

## Problem

User Stop could retire an idle Claude owner and trigger expensive archive replay. Process exit also precedes stderr drainage, so a missing terminal reason in that window cannot establish that the owner is safe to reuse. During rebuild, replay could erase stored reasoning timing and rewrite unchanged replies because non-MCP tools carried an explicit `title: undefined` that JSON storage had omitted.

## Decision

Keep the connection warm on user Stop only when Main has no pending work and the connection's synchronous probe confirms idleness. Publish the native exit code or signal as soon as the child exits so the probe rejects the dead owner while final diagnostics wait for stderr. On rebuild, preserve recorded reasoning timing only when replay supplies an otherwise identical reasoning part without timing, and omit undefined tool titles from decoration.

## Alternatives considered

- Track native activity separately in Main. That duplicates connection state and can miss a native exit before terminal observations arrive.
- Skip archived replies during replay. That would suppress legitimate corrections, including MCP catalog renames.

## Consequences

Idle Stop can reuse the warm owner for the next send. Busy, exited, and uncertain connections follow the interrupt and close path. Rebuild still applies catalog changes while preserving historical part identities, reasoning timing, and metadata for tools whose MCP server is absent.

## Verification

- Regression — `ClaudeCodeProcessManager.test.ts` and `desktopRuntime.integration.test.ts` cover exit codes 0 and 1 before stderr drains, Stop retirement and continued use of a warm idle owner, and a catalog rebuild that preserves timing and fallback metadata while replacing exactly one reply. Reinstating unconditional tool titles causes two replacement writes in the default rebuild fixture.
