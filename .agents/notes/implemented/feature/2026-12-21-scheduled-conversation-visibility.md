# Agent Note: Scheduled conversation visibility

Status: implemented

English | [中文](2026-12-21-scheduled-conversation-visibility.zh.md)

## Problem

Routine reports crowd the Work list. Opening one also takes the reader away from the run history.

## Decision

This changes the listing and navigation rules in [Background runs](../../implemented/feature/2026-12-05-scheduled-task-background-runs.md). Execution and retention stay unchanged. Work hides task-linked conversations by default, including manually bound ones. Users can combine source, status and workspace filters. Scheduled tasks opens the same conversation in its center pane and keeps the task list mounted.

## Alternatives considered

Separating automatic and manual bindings requires origin tracking. A single category makes all linked conversations discoverable through one control. Opening Work loses the run list context.

## Consequences

A previously visible bound conversation may disappear from Work. Enabling the scheduled source reveals it again. A long reply can push the report marker out of view.

## Verification

- AC1 — `AgentSessionVisibility.test.ts` and `sessionListHelpers.test.ts` cover execution visibility and combined filters. Electron showed the bound conversation after enabling its source.
- AC2 — `ScheduledTasksPage.test.tsx` covers inline opening and Back. Electron delivered a report and answered a follow-up in the same tab.
