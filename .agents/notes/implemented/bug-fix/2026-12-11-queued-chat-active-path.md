# Agent Note: Append queued chat follow-ups to the active path

Status: implemented

English | [中文](2026-12-11-queued-chat-active-path.zh.md)

## Problem

[Issue #27067](https://github.com/CherryHQ/cherry-studio/issues/27067) reports two queued follow-ups becoming sibling branches. Each item captured the same composer parent before the first follow-up was dispatched.

## Decision

Resolve the parent of a queued active-path submission from the topic's persisted active node under the dispatch lock. Continue to use captured parents for direct submissions and explicitly reserved branches.

## Alternatives considered

Resolving the parent in the queue could race another dispatch before the queue acquires the lock. Changing the meaning of an absent IPC parent would also affect direct first-turn submissions.

## Consequences

The second queued follow-up can use the first reply as context. If the user switches the active branch before a queued active-path submission dispatches, it follows that active branch.

## Verification

- Regression — The SQLite test reproduced two user rows pointing at the same old parent on the baseline. The fixed path attaches the second row to the first assistant reply and includes both exchanges in the second prompt.
- Regression — The queue and persistent-dispatch suites cover the queued steer and explicitly reserved branch paths.
