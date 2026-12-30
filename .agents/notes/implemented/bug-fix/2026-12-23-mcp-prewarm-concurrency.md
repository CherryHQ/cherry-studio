# Agent Note: Keep MCP prewarm slots busy

Status: implemented

English | [中文](2026-12-23-mcp-prewarm-concurrency.zh.md)

## Problem

In [#29671](https://github.com/CherryHQ/cherry-studio/issues/29671), a Windows user with 56 active servers reported a three-minute wait for the last catalog. The catalog service waited for all three servers in a batch. A slow process could hold back two idle slots.

## Decision

`McpCatalogService` starts up to three workers by default. Each claims the next active server before awaiting its tool list. A completed or failed request frees its own slot. Workers check for shutdown before taking another server.

Set `CHERRY_MCP_PREWARM_CONCURRENCY` before starting Cherry Studio to tune this limit. Positive safe integers above 16 are capped at 16. Missing, invalid, fractional and non-positive values use 3.

## Alternatives considered

A wider fixed batch still waits for its slowest member. Starting every server at once risks a burst of local processes and remote requests.

## Consequences

The default peak stays at three. Users with spare capacity can choose a larger limit at the cost of higher peak load. A stop prevents new work and lets requests already in flight settle. The limit applies only to background catalog prewarming.

## Verification

- Regression — `src/main/ai/mcp/__tests__/McpCatalogService.test.ts` holds two servers open and checks that a fourth server populates the shared cache after a failure. It also checks overrides, invalid settings, the cap and shutdown while all slots are occupied.
