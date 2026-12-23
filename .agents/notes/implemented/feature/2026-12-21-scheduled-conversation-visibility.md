# Agent Note: Scheduled conversation visibility

Status: implemented

English | [中文](2026-12-21-scheduled-conversation-visibility.zh.md)

## Problem

Routine reports crowd the Work list. Opening one also takes the reader away from the run history.

## Decision

This changes the listing and navigation rules in [Background runs](../../implemented/feature/2026-12-05-scheduled-task-background-runs.md). Execution and retention stay unchanged. Work hides conversations that only received a task's reports by default. A conversation a task currently binds stays listed under its own source. Users can combine source, status and workspace filters. Scheduled tasks opens the same conversation in its center pane and keeps the task list mounted.

## Alternatives considered

Hiding bound conversations too was the first version. Asking an Agent to create a task binds the current conversation, so the conversation in use vanished from Work. Separating automatic and manual bindings requires origin tracking; the binding flag needs no new data. Opening Work loses the run list context.

## Consequences

A conversation that received reports and is then unbound disappears from Work, even if the user started it. Enabling the scheduled source reveals it again. A long reply can push the report marker out of view.

## Verification

- AC1 — `AgentSessionVisibility.test.ts` and `sessionListHelpers.test.ts` cover execution visibility, binding changes and combined filters.
- AC2 — `ScheduledTasksPage.test.tsx` covers inline opening and Back. Electron delivered a report and answered a follow-up in the same tab.
