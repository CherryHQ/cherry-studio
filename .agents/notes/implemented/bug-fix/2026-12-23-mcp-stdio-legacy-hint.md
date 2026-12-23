# Agent Note: Remember successful legacy stdio discovery

Status: implemented

English | [中文](2026-12-23-mcp-stdio-legacy-hint.zh.md)

## Problem

The MCP SDK probes a disposable stdio process before starting the session. For a legacy server, each reconnect pays for two launches even when its command and configuration have not changed.

## Decision

For direct stdio launches, keep up to 128 successful legacy discovery hints in the main process persist cache. Each server ID maps to a timestamp and a digest of the application version and runtime server key. The record excludes raw launch arguments, environment values and tool data. The SDK's legacy prior skips the probe and still runs `initialize`. URL, in-process, plugin and DXT connections and explicit version overrides keep their existing negotiation paths.

Recheck after 24 hours, on clock rollback, configuration or application version changes, and on explicit restart. Per-server teardown clears the hint. Shutdown preserves it. A rejected legacy handshake can retry once with automatic negotiation within the same deadline. Cancellation, timeout and launch failures do not trigger that retry.

## Alternatives considered

Always forcing legacy would hide new capabilities. Caching a modern discovery response would require a separate freshness policy for capabilities and instructions.

## Consequences

A server upgraded in place that still answers legacy requests may remain on the older protocol until restart or the next connection after expiry. Hits never extend the deadline.

## Verification

- Regression — The runtime test in `src/main/ai/mcp/__tests__/McpRuntimeService.test.ts` records real stdio launches and JSON-RPC methods across fresh runtime instances, a restart and a modern-only upgrade. The hint tests cover expiry, identity changes, cancellation and retry limits. The PR reports repeated-process measurements using the main persist store.
