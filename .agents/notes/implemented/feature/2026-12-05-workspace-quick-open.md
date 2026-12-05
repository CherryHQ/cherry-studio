# Agent Note: Quick Open for workspace files

Status: implemented

English | [中文](2026-12-05-workspace-quick-open.zh.md)

## Problem

Selecting a nested file for preview required navigating the workspace tree. [Issue #26298](https://github.com/CherryHQ/cherry-studio/issues/26298) requested a rebindable Quick Open command. Its default binding also belongs to Print in Notes.

## Decision

In a ready Agent conversation with a workspace, `agent.workspace.quick_open` opens a keyboard picker. It searches relative paths with the existing directory search and opens the selected file through the Files pane's selection action. The command and Print use mutually exclusive workspace contexts, so both can default to Ctrl/Cmd+P. Ctrl/Cmd+O continues to open the workspace externally.

## Alternatives considered

A global file picker would require choosing a workspace and would compete with Print. Building a separate file index would add invalidation work already handled by searching the current directory.

## Consequences

Opening the picker lists root files. Typing searches recursively after a short debounce and returns up to 50 ranked matches. Changing the query or workspace discards obsolete results. The picker uses the same file visibility rules as the existing directory search.

## Verification

- AC1 — rebindable shortcut. The keyboard tests exercise Ctrl/Cmd+P, a custom binding, and Print outside an active workspace.
- AC3 — in-place preview. In an isolated Windows Electron session, typing `utils` and pressing Enter opened `src/utils/format.ts` in the same conversation.
- AC2 — the keyboard regression checks that an out-of-workspace result is omitted.
- AC4 — nested workspaces. A subsequence query found a file 13 directories deep in a 5,003-file workspace in 248–274 ms, including debounce and renderer observation (median 261 ms across five runs).
