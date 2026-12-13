# Agent Note: Legacy fallback after an invalid MCP tool list

Status: implemented

English | [中文](2026-12-08-mcp-tools-list-legacy-fallback.zh.md)

## Problem

For the `2026-07-28` protocol revision, `@modelcontextprotocol/client@2.4.0` requires `resultType`, `ttlMs`, and `cacheScope` in a `tools/list` result. When a partially compliant server omits these fields, the SDK rejects the entire result with `InvalidResult`, leaving all of the server's tools unavailable.

The SDK can still negotiate a modern connection. The `server/discover` probe's `classifyResult` bypasses the `resultType` check in `decodeResult`. `DiscoverResultSchema` uses `.catch()` to default `ttlMs` to `0` and `cacheScope` to `"private"`. Discovery can therefore succeed for a server whose tool list fails validation. `McpCatalogService` can fail again when a later cache warm runs after the 30-second backoff. The incident logged more than 120 `mcp.tools.list` failures in one hour.

## Decision

Keep strict validation for the `2026-07-28` revision. For tool listing, attempt one fallback per `serverKey` only when `connection.listTools()` on the current modern connection to an external server throws `SdkErrorCode.InvalidResult`. Built-in in-process servers never enter this fallback. `createExternalMcpConnection` accepts a `versionMode` option that defaults to `'auto'`. The fallback passes `'legacy'`, selecting `versionNegotiation: { mode: 'legacy' }` and sending `initialize` directly.

Concurrent callers share the fallback connection attempt. The runtime publishes the candidate only if it advertises `serverCapabilities.tools`, its `listTools()` succeeds (a valid empty list qualifies), and the original connection is still current. On success the candidate becomes a legacy sidecar that serves every tools path, while the modern connection stays current for prompts, resources, resource templates, subscriptions, skills, capabilities and instructions. On failure the runtime closes the candidate if one exists, keeps the original connection if it is still current, and rethrows the exact original error object. Cancellation or replacement prevents a late candidate from publishing.

The runtime records the attempt in memory by `serverKey`. A missing entry permits an attempt, and the entry is recorded before the candidate is created, so repeated list failures do not trigger another fallback. The sidecar connection, its event generation, the pending attempt and the attempted entry form one teardown unit: stopping, restarting or removing the server, a failed health probe on the modern connection, changing its connection configuration, cancelling an authorization, and shutting down the runtime clear all of them together.

While a sidecar exists the modern connection's `toolsChanged` pushes are dropped, so the sidecar is the only source of the tools catalog. No path merges the two connections' tool lists.

## Alternatives considered

- Relaxing modern validation or patching the SDK would accept results that violate SEP-2322 and SEP-2549, and a patch to the built SDK would be tied to a chunk hash.
- Rewriting responses in the transport would require the application to decode and re-encode protocol messages.
- Persisting a per-server legacy toggle would require database, UI, and localization changes, expose protocol revisions to users, and could pin a server to the old revision indefinitely.
- Changing only the 30-second backoff would reduce repeat failures while leaving the tools unavailable.

## Consequences

Compliant modern servers incur zero extra requests. Partially compliant modern-only servers that reject `initialize` still fail tool listing with the original diagnostic. A server that needs the fallback keeps two sessions open: one modern session for prompts and resources and one legacy session for tools. The sidecar is not probed, so a legacy session that dies on its own leaves tools failing until the server is stopped or restarted, or until the modern health probe fails and tears down the whole unit. The attempted entry lives only in memory, so a manual server restart, a connection configuration change, or an app restart allows a fresh attempt.

## Verification

- Regression — `lists and calls tools over HTTP (malformed modern list: true)` and `lists and calls tools over HTTP (malformed modern list: false)`: Both cases list and call tools. The malformed result triggers one legacy handshake and the valid result triggers none.
- Regression — `initializes directly when legacy mode is requested`: Explicit legacy mode sends `initialize` followed by `tools/list`.
- Regression — `keeps the existing path for inMemory`, `keeps the existing path for list error`, and `keeps the existing path for health error`: The in-process connection, a list timeout, and an `InvalidResult` from a health check do not trigger fallback.
- Regression — `preserves the original error and connection after legacy failure: handshake`, `preserves the original error and connection after legacy failure: list`, and `preserves the original error and connection after legacy failure: no tools capability`: Each failure preserves the original error object and connection. The next list failure starts no new attempt.
- Regression — `coalesces legacy handshakes and publishes the candidate only after validating a legal empty catalog`: Concurrent callers share one handshake. The original connection stays current during validation, a valid empty list permits the sidecar, and the modern connection keeps instructions and is never closed.
- Regression — `keeps modern prompts and resources usable while serving tools from legacy fallback over HTTP`: After the fallback, tools list and call over `legacy:tools/*` while prompts and resources list and resolve over `modern:prompts/*` and `modern:resources/*`.
- Regression — `keeps a single modern connection when the modern tools/list result is valid`: A valid modern result opens no legacy session at all.
- Regression — `tears down both connections and re-establishes dual fallback after stop and restart`: Stop and restart close both connections once, clear the sidecar, the pending attempt and the attempted entry, and allow a fresh fallback.
- Regression — `forwards toolsChanged only from the legacy sidecar while suppressing the main connection`: While a sidecar exists, only its `toolsChanged` reaches subscribers; its prompts, resources and resource-update events are dropped.
- Regression — `cancels an in-flight legacy fallback authorization via cancelAuthorization`: Cancelling authorization aborts the fallback's own controller.
- Regression — `discards a late legacy list after stop`, `discards a late legacy list after remove`, `discards a late legacy list after configuration change`, `discards a late legacy list after restart`, and `discards a late legacy list after runtime stop`: Late list results cannot publish the candidate after cleanup.
- Regression — `preserves the original ConnectionClosed when stopped during tools/list`, `preserves the original InvalidResult when stopped during tools/list`, and `serves prompts on the modern connection and stops both connections on stop`: Stopping preserves the original list errors, keeps prompts on the modern connection, and closes both connections.
- Regression — `does not start another legacy fallback while stopping an in-flight fallback`: A second list failure during stop preserves the original error and sends no second legacy handshake. A later connection starts in `'auto'` and can fall back again.
- Regression — `forgets a failed fallback after a configuration change with no live connection`: A failed health probe clears the attempted entry together with the connection, so a later list failure may attempt the fallback again.
- Regression — `pnpm vitest run src/main/ai/mcp/connections/__tests__/ExternalMcpConnection.test.ts src/main/ai/mcp/__tests__/McpRuntimeService.test.ts`: 113 tests passed across 2 files.
- Regression — `pnpm vitest run src/main/ai/mcp/connections/__tests__/McpCatalogWire.test.ts src/main/ai/mcp/__tests__/failureFacts.test.ts`: 24 tests passed across 2 files.
