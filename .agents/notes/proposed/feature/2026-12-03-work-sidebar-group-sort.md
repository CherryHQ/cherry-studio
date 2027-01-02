# Agent Note: Independent Work sidebar group sorting

Status: proposed

English | [中文](2026-12-03-work-sidebar-group-sort.zh.md)

## Problem

In [#25874](https://github.com/CherryHQ/cherry-studio/issues/25874), the Work sidebar's Sort by menu changes conversation order within groups. Agent and work directory headers still follow their manual order. Users with many projects want to find numbered or named groups without rearranging them by hand.

[Independent conversation list sorting](../../implemented/feature/2026-11-18-conversation-list-sort.md) owns conversation order. Group ordering is a separate choice.

## Proposal

In the Work sidebar, show separate **Sort groups** and **Sort conversations** controls when grouping by Agent or Work Directory. Groups offer Manually, Name ascending, and Name descending. Each grouping mode saves its own choice in Preference and defaults to Manually. Time grouping keeps its existing controls and bucket order.

Name sorting compares the visible group labels using the app's existing locale-aware name comparator with ascending group IDs for ties in either name direction. It includes empty groups and uses the resolved directory label, including path fallbacks. Apply the sort to Agent and directory groups within their existing sections. Pinned, Tasks, No Work Directory, and Unknown Agent placement follow the current section and fallback rules. Keep the group seeds and the ordering used by list actions consistent so empty groups and populated groups follow the same rule.

Automatic group sorting is a display order. It disables group dragging and preserves the saved Agent and work directory order keys. Switching back to Manually restores the saved order and existing drag behavior. Conversation sorting, eligible conversation-row dragging, and the right-hand panel keep their existing behavior.

## Alternatives considered

- Rename the current sort control only. This clarifies conversation sort scope but still requires users to order their groups by hand.
- Offer date sorting in the first version. The reporter considers dates optional, and the sort would require defining comparable timestamps for Agents and work directories.
- Share a group sort preference across both modes. Separate choices let users keep a curated Agent order while sorting work directories by name.

## Acceptance criteria

- AC1 — Agent and Work Directory grouping each expose Manually and both name directions, restore each saved choice after switching modes and reloading, and default to Manually on a profile with no choice (verification: Electron; owner: implementer)
- AC2 — Both grouping modes sort their visible labels using the current locale, including numeric prefixes, duplicate names, and empty groups. Pinned and Tasks sections retain their existing placement (verification: renderer; owner: implementer)
- AC3 — Switching from manual to automatic group sort disables group dragging without changing saved group order keys. Switching back restores the prior order after reload and allows eligible group drags (verification: renderer and Electron; owner: implementer)
- AC4 — Changing group sort preserves the conversation sort preference, order within each group, and eligible conversation-row drags. In particular, Name groups with Manual conversations still allow eligible row drags, and Manual groups with automatic conversation sort still allow eligible group drags. Time grouping and the right-hand panel retain their existing behavior (verification: renderer; owner: implementer)

## Risks

The rendered group order is derived from both group seeds and conversation rows. Applying name sorting to only one of them can make empty group order or list actions inconsistent. Renderer tests should cover both inputs in the same fixture.
