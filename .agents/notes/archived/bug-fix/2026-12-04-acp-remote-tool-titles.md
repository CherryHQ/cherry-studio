# Agent Note: ACP tool titles in remote Agent sessions

Status: implemented

English | [中文](2026-12-04-acp-remote-tool-titles.zh.md)

## Problem

The desktop ACP adapter stored a tool call's display title in its tool name. ACP titles can contain an entire command. A title that exceeded the remote protocol's 256 UTF-16 code-unit limit caused the entire history page to fail validation and could reset the live journal.

## Decision

Store the native ACP tool name as the desktop identity and use a fixed fallback when ACP omits the name. Keep the original title in the call metadata and read it for desktop tool groups and approvals. Existing remote clients use the wire tool name as a caption, so the remote projection sends a bounded caption and keeps the full title in the tool input. Bound tool names at the remote projection for saved, projected and chunk-based tool parts.

## Alternatives considered

- Raising the wire limit would still leave existing clients with the previous schema and would let one display label consume the response budget.
- Rewriting saved tool parts would add a database migration where projection can already handle both storage formats.

## Consequences

Existing sessions can be read with the same remote protocol. The original tool title, input and output remain available for inspection.

## Verification

- Regression — `remote.test.ts` and `agent.test.ts` cover long-title history and live events, including the Unicode boundary and recovery of the complete input.
- Regression — `connections.test.ts`, `interactionProjection.test.ts` and `ToolBlockGroup.test.tsx` cover tool identity, approval titles and the desktop title fallback for older records.
