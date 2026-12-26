# Agent Note: Collapse duplicate MCP configurations within an import

Status: implemented

English | [中文](2026-12-17-mcp-import-duplicates.zh.md)

## Problem

A protocol install and a manual install can produce identical configurations under different JSON keys. Counting earlier entries as installed made an empty library reject the entire backup, including unrelated servers (#28452).

## Decision

Import keeps the first occurrence of each comparable configuration using the same normalized key as the installed-server check. Within the write transaction, any match against installed rows rejects the whole batch with `CONFLICT`. The error lists each conflicting name once.

## Alternatives considered

Filtering only during export misses older files and configurations that become equivalent during import. Skipping installed matches would hide conflicts and allow partial writes.

## Consequences

Export keeps every eligible record. Import can restore fewer rows than the file contains. Distinct configurations that share a display name survive.

## Verification

- Regression — `McpServerService.test.ts` checks restoration of Kling and a control server, repeat imports, and atomic rejection when only the control is installed.
- Regression — `mcpTransfer.test.ts` checks that both exported Kling entries convert to identical manual configurations.
