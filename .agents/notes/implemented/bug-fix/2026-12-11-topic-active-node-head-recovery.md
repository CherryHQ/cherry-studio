# Agent Note: Recover stale classic topic heads within the selected branch

Status: implemented

English | [中文](2026-12-11-topic-active-node-head-recovery.zh.md)

## Problem

After an upgrade, a classic assistant topic showed messages only through an older node. Every non-root message and its `parent_id` chain remained intact, and `topic.active_node_id` still pointed to that older node. Repointing the stored head manually restored the full history. [Issue #27184](https://github.com/CherryHQ/cherry-studio/issues/27184)

A stored head can point to a stale interior node or to an ID with no matching live message in the topic. The shipped `0043_agent_session_head_recovery.sql` migration covered only `agent_session`. Classic topic reads trusted the stored head, leaving later messages below a stale interior node invisible.

## Decision

1. Append `migrations/sqlite-drizzle/0053_topic_head_recovery.sql` for the classic `topic` table. For a stale interior head, look for a content endpoint only in its own live subtree. Preserve valid leaves, including deliberately selected leaves on older branches, and leave stored `NULL` heads as `NULL`. For an unresolved non-null head, try the live subtree under the virtual root and clear the head to `NULL` if no endpoint is reachable.
2. Use the read-only `MessageService.resolveEffectiveActiveNodeIdTx` in the default paths of `getBranchMessages` and `getTree`. An explicit `options.nodeId` selects the requested endpoint and returns the stored head in the response metadata. Default reads compute an effective head without persisting it. `MessageService.create` and `TopicService.setActiveNode` continue to update the stored head on writes.

## Alternatives considered

- Renumber or rewrite the shipped `0043` migration. Databases that already ran it need a new migration for the classic topic repair.
- Always jump to the newest leaf in the topic. This could silently override the user's selected branch.
- Persist the recovered head on read. This would make a GET write to the database.

## Consequences

After migration, users with a stale interior head can see the full history of the affected branch again. Deliberately selected older-branch leaves remain selected. The migration preserves stored `NULL` heads. Default reads with a stored `NULL` head can display history reachable from the virtual root, while root-only topics still return an empty history.

## Verification

- Regression — `src/main/data/db/__tests__/topicHeadRecoveryMigration.test.ts` covers migration of stale heads, preservation of selected leaves and stored `NULL` heads, and read-only runtime recovery.
- Regression — `src/main/data/services/__tests__/MessageService.test.ts` covers default recovery within the selected branch and an explicit path whose endpoint differs from the stored head returned in metadata.
