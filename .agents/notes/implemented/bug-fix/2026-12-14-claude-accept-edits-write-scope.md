# Agent Note: Claude Code acceptEdits keeps SDK-escalated file writes on the approval path

Status: implemented

English | [中文](2026-12-14-claude-accept-edits-write-scope.zh.md)

## Problem

In `acceptEdits`, the Claude Code tool-policy snapshot resolved `Edit`, `MultiEdit`, `NotebookEdit`, and `Write` to `auto` by tool name alone. The SDK approves edits inside its working directories in that mode without calling `canUseTool`. It invokes the callback only for an edit it escalates: a path outside the working and additional directories, or a sensitive file such as `.git/config`, `.claude/settings.json`, or `.vscode/settings.json`. The callback turned every escalation into a silent write. The PreToolUse `workspace-escape` ask did not help, because `canUseTool` evaluated the guard table for shell tools only. A parked out-of-workspace write also settled as approved when the user switched to `acceptEdits`, and a subagent's escalated write passed as unattended background work.

The [Bash decision](2026-11-16-claude-accept-edits-bash-approval.md) fixed the same pattern for shell commands. Pi and ACP runtimes already gate `acceptEdits` edits on the allowed roots.

## Decision

A file-write callback that arrives while the session is in `acceptEdits` is an SDK escalation, so the mode's tool-name auto-approval does not apply to it on the first decision or on any re-evaluation of that approval. `canUseTool` now evaluates the guard table for file-write tools as well as shell tools, with the same skill roots the PreToolUse hook passes. A `workspace-escape` ask is an approval hold. It prompts interactive turns and subagents, denies when no responder is available, and only `bypassPermissions` lifts it.

An approval parked in another mode still settles on a switch to `acceptEdits` when its path is inside the session workspace, the agent data directory, or a skill root.

## Alternatives considered

- Removing the `acceptEdits` auto-approval for edit tools, as the Bash fix did, would stop parked in-workspace writes from settling on a mode switch, which [#25666](https://github.com/CherryHQ/cherry-studio/pull/25666) added.
- Checking only the allowed roots would keep sensitive in-workspace files silently writable, because the SDK's sensitive-file list is not reproduced in Cherry.

## Consequences

Out-of-workspace and sensitive-file writes in `acceptEdits` now prompt. A turn with no responder can no longer write outside the allowed roots without Full Access. A write parked in `default` mode to a sensitive file inside the workspace can still settle on a switch to `acceptEdits`, because a callback from `default` does not record whether the SDK would escalate it. Subagent and headless writes to sensitive in-workspace files keep the existing background-agent rule in every non-bypass mode.

## Verification

- Regression — `src/main/ai/runtime/claudeCode/__tests__/settingsBuilder.test.ts`: with the real policy snapshot in `acceptEdits`, a `Write` to `/outside/.zshrc` or `/workspace/project/.git/config` waits for approval, a subagent's out-of-workspace `Write` asks through a message, a parked `default` `Write` settles on the switch only inside the workspace, and an escalated `acceptEdits` `Write` stays pending on re-evaluation. All five fail on the tool-name auto-approval.
- Regression — a local probe drove the SDK 0.3.311 CLI in `acceptEdits` through the native fixture. A workspace `Write` ran without invoking `canUseTool`. An out-of-workspace `Write` invoked it with `Path is outside allowed working directories`, and `.git/config`, `.claude/settings.json`, and `.vscode/settings.json` writes invoked it as sensitive files.
