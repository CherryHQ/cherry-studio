# Agent Note: Preserve the selected branch for shared search hits

Status: implemented

English | [中文](2026-12-21-search-shared-message-branch.zh.md)

## Problem

Global search uses the path-through endpoint before persisting the destination leaf. Resolving a shared ancestor to its newest descendant silently replaces a user-selected older branch, including after reloading.

## Decision

A path-through read returns the persisted active path when it contains the requested message. For a message outside that path, it keeps the existing newest-live-descendant rule. The query validates the topic and requested message first and remains read-only. Both the direct result action and preview message action use this endpoint. Navigation skips the active-node write when the returned leaf is already selected, avoiding an unnecessary timestamp update and data-change notifications.

## Alternatives considered

Checking a paginated renderer message list can miss an ancestor outside the loaded page.

## Consequences

Resolving in MessageService uses the complete scoped ancestor chain and adds one ID-only ancestor read before the existing fallback. It introduces no schema or migration. Explicit branch changes still use TopicService.

## Verification

- Regression — The SQLite MessageService regression selects an older leaf, locates a shared ancestor, persists the returned leaf and rereads the active branch. A separate case locates an exclusive message and checks explicit switching. GlobalSearchPanel tests exercise both entry points, while its existing exclusive-message cases retain their destination behavior. Tests do not establish a full Electron replay.
