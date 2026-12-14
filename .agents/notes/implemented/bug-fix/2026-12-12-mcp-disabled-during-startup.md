# Agent Note: Treat a server disabled during startup as a cancellation

Status: implemented

English | [中文](2026-12-12-mcp-disabled-during-startup.zh.md)

**Related** — [#27392](https://github.com/CherryHQ/cherry-studio/pull/27392) defines startup cancellation. [#27621](https://github.com/CherryHQ/cherry-studio/issues/27621) covers resource reads already in flight.

## Problem

When a `2026-07-28` server omits `resultType` from `tools/list`, the legacy fallback from #26811 opens a second connection to list tools again. Disabling the server during the candidate's legacy `initialize` aborts that connection. The fallback can then propagate the original `InvalidResult` through `refresh_tools`. Subsequent prompt and resource queries can also fail with "MCP server is disabled".

A resource or resource template request can already be in flight when the user disables the server. Closing the transport already aborts the request. Unless the main process recognizes the rejection as cancellation, settings reports a startup failure for the user's own action.

## Decision

The main process expresses cancellation through IPC by returning `[]` for capability reads on a disabled server. Like `listPrompts`, `listResources` and `listResourceTemplates` check the server row on entry and skip connection setup if it is inactive.

If either resource read fails, `isServerDisabled` re-reads the row to catch a disable after the entry check. Only a confirmed inactive row yields `[]`. Otherwise the service logs and rethrows the original error.

After a failed tool listing, `McpCatalogService` re-reads the row. If inactive, it clears the shared cache, reports `disabled` and returns `[]`. An active server retains the existing error reporting, cache backoff and rethrow behavior.

In settings, `toggleSeqRef` tracks the latest toggle. Once a newer toggle supersedes an attempt, settings discards its late capability results, version and form updates, and startup error dialog.

## Alternatives considered

Suppressing dialogs based on error type in settings would hide genuine failures. The same `ConnectionClosed` error can occur while the server is enabled. The sequence check only determines whether the result still belongs to the latest toggle. The main process decides cancellation from the server row.

Keeping the "MCP server is disabled" rejection would turn every capability query during shutdown into an error, including those in the same enable operation.

## Consequences

Callers see empty lists for a disabled server's tools, prompts, resources and resource templates. A late result cannot restore a cleared version. A genuine failure of the current enable attempt still reaches the user.

## Verification

- Regression — `src/main/ai/mcp/__tests__/McpCatalogService.test.ts`: a listing that fails after the row was deactivated resolves, writes an empty cache and reports `disabled` instead of `error`.
- Regression — `src/main/ai/mcp/__tests__/McpRuntimeService.test.ts`: `listResources`, `listResourceTemplates` and `listPrompts` on an inactive server resolve to `[]` without creating a connection.
- Regression — `src/main/ai/mcp/__tests__/McpRuntimeService.test.ts`: disabling the server while both resource reads are in flight makes each resolve to `[]`. With the server still enabled, both rethrow the original `ConnectionClosed` error.
- Regression — `src/renderer/pages/settings/McpSettings/__tests__/McpSettings.test.tsx`: after disable, neither late resolution nor late rejection of the previous enable attempt opens a dialog. Late success leaves the version cleared. A genuine failure of the current attempt shows `settings.mcp.startError`.
