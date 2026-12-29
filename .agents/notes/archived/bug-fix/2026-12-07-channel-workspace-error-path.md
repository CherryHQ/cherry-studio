# Agent Note: Channel replies omit workspace error details

Status: implemented

English | [中文](2026-12-07-channel-workspace-error-path.zh.md)

## Problem

When an `AgentSessionWorkspaceError` occurs before a channel turn starts, `ChannelMessageHandler` sends `error.message` to the IM chat. That message is written for the desktop owner and includes the absolute workspace path, so remote chat users can see local filesystem details. Three of these errors in `agentSessionWorkspace.ts` and one in `ClaudeCodeRuntimeDriver.validateSession()` also bypass i18n, so the desktop shows them in English.

## Decision

`AgentSessionWorkspaceError` messages remain desktop-facing and keep the path the owner needs to repair the workspace. The channel layer decides what leaves the machine: a workspace error that occurs before a channel turn starts sends `common.channel_workspace_unavailable`, a path-free notice that tells the remote user to check the workspace in Cherry Studio. The full message is still logged. `AgentSessionRunNotStartedError` (busy or unavailable) is still forwarded unchanged because its text contains no local details. The four hardcoded workspace errors now use `agent.session.workspace_status.*` keys.

## Alternatives considered

- Removing the path from `AgentSessionWorkspaceError` would also remove it from the desktop dispatch and delivery errors, where the local owner needs it to fix the workspace.
- Mapping each workspace failure reason to its own channel message would add an error-code contract, but the remote user cannot fix any of these failures. The owner must fix them on the desktop.
- Using the generic `common.channel_message_processing_error` would tell the user to retry later, even though retrying cannot help until the owner fixes the workspace.

## Consequences

Remote chat users only see that the workspace is unavailable; the specific reason appears in the desktop UI and logs. This note does not cover errors that occur after a turn starts. `ChannelAdapterListener.onError` still forwards runtime error text after secret redaction, and that text may contain paths.

## Verification

- Regression — `pnpm exec vitest run src/main/ai/channels/__tests__/ChannelMessageHandler.test.ts`: workspace errors raised by turn admission and by attachment workspace validation, both containing `/tmp/test-workspace`, produce `common.channel_workspace_unavailable`, and no `sendMessage` call contains the path.
- Regression — `pnpm exec vitest run src/main/ai/agentSession/__tests__/relocateSystemWorkspaces.test.ts src/main/ai/runtime/claudeCode/__tests__/ClaudeCodeRuntimeDriver.test.ts src/main/i18n/__tests__/index.test.ts`: the localized workspace errors keep their existing English wording and behavior.
