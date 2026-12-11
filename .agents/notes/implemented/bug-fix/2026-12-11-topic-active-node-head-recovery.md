# Agent Note: Recover invalid classic topic heads

Status: implemented

English | [中文](2026-12-11-topic-active-node-head-recovery.zh.md)

## Problem

After an upgrade, a classic assistant topic showed messages only through an older node. The message rows and their parent chains were intact. Manually changing the active node restored the full history. [Issue #27184](https://github.com/CherryHQ/cherry-studio/issues/27184)

Classic topic reads trusted the stored head even when it failed to resolve to a live non-root message in the same topic. A live internal head can also represent a deliberate selection. ChatGPT and Anthropic imports can fall back to a surviving ancestor when filtering out `current_node`, and `PUT /active-node` can select an internal node directly.

## Decision

1. `migrations/sqlite-drizzle/0053_topic_head_recovery.sql` repairs four classes of non-null classic topic heads: missing, soft-deleted, in another topic, or pointing to a virtual root. It updates only the head of each affected live topic. Recovery picks the newest reachable endpoint from the topic's live virtual root, preferring content endpoints over blank reservations and breaking timestamp ties by descending ID. With no reachable endpoint, it clears the invalid head to `NULL`.
2. `MessageService.resolveEffectiveActiveNodeIdTx` applies the same recovery rule on default `getBranchMessages` and `getTree` reads without writing to the database. An explicit `options.nodeId` ends the path at the requested node and returns the stored head in the response metadata.
3. Both layers preserve all valid heads, including imported and explicitly selected internal heads, streaming anchors, and selected blank reservations. Stored `NULL` heads preserve the `origin/main` behavior of `delete(..., 'clear')`: the default branch is empty, and the tree still shows surviving nodes with no active selection.

## Alternatives considered

- Reuse the shipped `0043_agent_session_head_recovery.sql` rules. Both repairs respect resolvable internal heads. Classic topic recovery also preserves stored `NULL`, treats the virtual root as invalid, clears invalid heads with no reachable endpoint, and gives content endpoints priority over blank reservations.
- Advance a live internal head to a descendant. The schema gives imported and explicitly selected internal heads the same representation as a stale internal head, so advancing would override valid selections.
- Persist the recovered head on read. This would make a GET write to the database.

## Consequences

An invalid non-null head is repaired on upgrade, and later invalid heads can be recovered for display on default reads. If the original #27184 case has a live older internal head, it stays selected and the original case remains open. Users can manually select the continuation on the branch canvas for short trees. The canvas limits off-path depth via `TREE_OFF_PATH_DEPTH_LIMIT`. Fixing the write side requires reproducing the specific write path that left the old head selected.

## Verification

- Regression — `src/main/data/db/__tests__/topicHeadRecoveryMigration.test.ts` covers a populated 0052 upgrade and replay, preserves imported internal heads and stored `NULL`, compares all topic and message rows, and checks indexed recovery on a 20,000-message history.
- Regression — `src/main/data/services/__tests__/MessageService.test.ts` covers internal selection and continuation, explicit clear, four invalid head types with read-only recovery, reservation ordering, and exact explicit paths with stored-head metadata.
