# Agent Note: Treat a server disabled during startup as a cancellation

Status: implemented

English | [中文](2026-12-12-mcp-disabled-during-startup.zh.md)

## Problem

For a `2026-07-28` server whose `tools/list` omits `resultType`, the legacy fallback added in #26811 opens a second connection and re-lists the tools. Turning the server off while that candidate's legacy `initialize` is still in flight aborts the candidate connection, and the aborted attempt rethrows the original `InvalidResult` through `refresh_tools`. The settings page runs the enable chain as one operation, so the rejection surfaces as a startup failure the user has to dismiss. The prompts and resources queries that follow then reject with "MCP server is disabled" because the connection work was cancelled on purpose, and the user is shown an error for the state they had just chosen.

## Decision

Capability reads on a disabled server answer with an empty list. `listResources` and `listResourceTemplates` follow the rule `listPrompts` already used, and they check the server row before opening a connection. The tool refresh in `McpCatalogService` re-reads the server row after a failed listing: when the row is now inactive it clears the shared cache, marks the server disabled and resolves with an empty list. A failure on a server that is still active keeps the existing error path, cache backoff and thrown error.

## Alternatives considered

Suppressing the dialog in the settings page would only move the guess to the component. The state after the cancellation is the one the user chose, so the IPC contract should express it rather than have a stale promise decide whether to show an error. Keeping the "MCP server is disabled" rejection would make every capability query issued during a toggle-off an error, including the ones the settings page runs as part of the same enable chain.

## Consequences

Callers no longer have to treat a disabled server as a failure: its tools, prompts and resources read as empty. A server that is still enabled and whose tool list genuinely fails reports that failure and backs off exactly as before.

## Verification

- Regression — `src/main/ai/mcp/__tests__/McpCatalogService.test.ts`: a listing that fails after the row was deactivated resolves, writes an empty cache and reports `disabled` instead of `error`.
- Regression — `src/main/ai/mcp/__tests__/McpRuntimeService.test.ts`: `listResources`, `listResourceTemplates` and `listPrompts` on an inactive server resolve to `[]` without creating a connection.
