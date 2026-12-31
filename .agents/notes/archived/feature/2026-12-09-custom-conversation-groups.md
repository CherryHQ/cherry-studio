# Agent Note: Custom groups for chat topics and agent sessions

Status: implemented

English | [中文](2026-12-09-custom-conversation-groups.zh.md)

## Problem

Users could not organize Chat topics or Agent sessions into custom groups that stay visible across every grouping mode (`time`, `assistant`, `workdir`, `agent`, and right panel) with cross-group drag-and-drop.

## Decision

Add nullable `group_id` foreign keys referencing `` `group`(id) ON DELETE SET NULL `` to `topic` and `agent_session` via Drizzle migration `migrations/sqlite-drizzle/0052_silky_nighthawk.sql`. Extend `GroupService`, `TopicService`, and `AgentSessionService` with `entityType: 'topic' | 'session'` custom group lifecycle management, scoped `orderKey` ordering, and cross-group item moves.

Surface custom groups across every Topic and Session view using iconless `'bucket'` headers aligned flush-left with regular list rows. Support creating, renaming, and deleting custom groups, moving items via context menus, and dragging items across custom groups, from system groups into custom groups, and reordering custom group headers.

## Alternatives considered

- Showing custom groups only in a dedicated "Custom" display mode — rejected because users want custom groups available alongside `time`, `assistant`, `workdir`, and `agent` views without switching modes.
- Adding a `Layers` icon and leading-slot indentation on custom group headers and rows — rejected in favor of matching built-in `'bucket'` headers (such as Pinned and Today) without extra visual clutter.
- Storing custom group membership only in client local storage — rejected because custom groups and foreign-key cleanup on deletion must persist reliably in SQLite.

## Consequences

- Deleting a custom group resets member `group_id` values to `NULL` via `ON DELETE SET NULL` and invalidates affected topic or session caches.
- Pinned items stay in Pinned independent of custom group membership.
- Empty custom groups remain visible in left panels as drop targets, while right panels still collapse to the empty state when the filtered assistant or agent has zero items.
- Custom group collapse state uses each view's existing persistence cache key.

## Verification

- Regression — `topics.test.ts` (shared schema): custom `groupId` field validation and update schemas for topics.
- Regression — `GroupService.test.ts`: `topic` and `session` custom group CRUD, duplicate/empty validation, scoped `orderKey` reordering, and deletion cleanup.
- Regression — `TopicService.test.ts`: moving topics into/out of custom groups, cross-group moves, and `groupId` persistence.
- Regression — `AgentSessionService.test.ts`: session `groupId` assignment, cross-group moves, and persistence across fetches.
- Regression — `agentSessions.test.ts`: `/agent-sessions` DataApi handlers accepting and persisting custom `groupId` updates and moves.
- Regression — `topics.test.ts` (main handler): `/topics` DataApi handlers accepting and persisting custom `groupId` updates and moves.
- Regression — `Topics.test.tsx`: custom groups rendered across time, assistant, and right-panel views, header actions, context-menu moves, and drag-and-drop.
- Regression — `Sessions.test.tsx`: custom groups rendered across time, workdir, agent, and right-panel views, header actions, context-menu moves, and drag-and-drop.
- Regression — `topicsHelpers.test.ts` and `sessionListHelpers.test.ts`: group classification, ordering ranks, and custom group header/item helpers.
- Regression — `useGroups.test.ts` and `useConversationListSorting.test.ts`: `useGroups` reactivity, stable empty fallbacks, and sorting within custom groups.
- Regression — Electron CDP UI capture (`topics-custom-group-dnd-v2.gif` and five v2 stills): verified iconless `'bucket'` custom group headers, flush-left item alignment across all views, and cross-group drag-and-drop.
