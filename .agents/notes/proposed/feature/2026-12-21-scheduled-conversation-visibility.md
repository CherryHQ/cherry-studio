# Agent Note: Scheduled conversation visibility

Status: proposed

English | [中文](2026-12-21-scheduled-conversation-visibility.zh.md)

## Problem

Routine reports crowd the Work list. Opening one also takes the reader away from the run history.

## Proposal

This changes the listing and navigation rules in [Background runs](../../implemented/feature/2026-12-05-scheduled-task-background-runs.md). Execution and retention stay unchanged. Work hides task-linked conversations by default, including manually bound ones. Users can combine source, status and workspace filters. Scheduled tasks opens the same conversation in its center pane and keeps the task list mounted.

## Alternatives considered

Separating automatic and manual bindings requires origin tracking. A single category makes all linked conversations discoverable through one control. Opening Work loses the run list context.

## Acceptance criteria

- AC1 — Users can reveal scheduled conversations and combine filters while background runs stay hidden (verification: unit, renderer and Electron)
- AC2 — Readers can open a report in Scheduled tasks, ask a follow-up and return to the list without switching tabs (verification: renderer and Electron)

## Risks

A previously visible bound conversation may disappear from Work. Enabling the scheduled source reveals it again. A long reply can push the report marker out of view.
