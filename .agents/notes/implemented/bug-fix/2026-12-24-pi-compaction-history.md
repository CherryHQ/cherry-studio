# Agent Note: Preserve saved replies across Pi Durable compaction

Status: implemented

English | [中文](2026-12-24-pi-compaction-history.zh.md)

## Problem

Pi Durable moves the head of its active context during compaction. The original entries remain in native storage. Comparing the two active views emitted `message.remove` for each source that left the view. Main persisted those retractions, leaving empty replies after restart. When the boundary fell between a tool call and the final text in one reply, only the tool disappeared.

## Decision

Pi places the current head marker first in its active view. When its `head` changes, the adapter publishes a snapshot of the new active view. Main keeps saved parts for absent sources. Within the same boundary, the adapter continues to send incremental changes, including explicit retractions.

## Alternatives considered

- Ignoring all removals would leave stale messages in the active view and suppress real retractions.
- Replaying native history to restore missing parts could resurrect replies the user deleted.

## Consequences

A boundary change costs one snapshot of the active context. Existing deletion records remain authoritative, so this prevents new losses and leaves previously emptied replies unchanged.

## Verification

- Regression — `packages/agent-runtime-pi-durable/tests/runtime.test.ts` compacts a reply after a tool result. The active view keeps only the final answer, the archive stays intact and observers receive no retractions. The previous implementation emitted four.
- Regression — `RootMessageProjection.test.ts` checks that absent sources survive a snapshot and explicitly removed sources stay removed after reopen.
- Regression — In Electron with a loopback model, two consecutive compactions split tool calls from final answers. The saved replies retained their tool and text parts after restart. A reply deleted between compactions stayed deleted.
