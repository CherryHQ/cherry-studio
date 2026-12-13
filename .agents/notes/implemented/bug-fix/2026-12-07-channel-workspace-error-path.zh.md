# Agent Note: 频道回复不包含工作区错误详情

Status: implemented

[English](2026-12-07-channel-workspace-error-path.md) | 中文

## 问题

如果频道轮次开始前发生 `AgentSessionWorkspaceError`，`ChannelMessageHandler` 会把 `error.message` 发到 IM 聊天里。这条消息原本是写给桌面端机主看的，带有工作区的绝对路径，因此远端聊天用户能看到本机文件系统信息。另外，`agentSessionWorkspace.ts` 中有三条、`ClaudeCodeRuntimeDriver.validateSession()` 中有一条这类错误没有走 i18n，桌面端会以英文显示。

## 决策

`AgentSessionWorkspaceError` 的消息仍然面向桌面端，保留机主修复工作区所需的路径。哪些内容能离开本机由频道层决定：频道轮次开始前发生的工作区错误会发送 `common.channel_workspace_unavailable`。这是一条不含路径的提示，告诉远端用户到 Cherry Studio 中检查工作区。完整消息仍会写入日志。`AgentSessionRunNotStartedError`（会话忙或不可用）的文本不含本机信息，所以仍原样转发。四条硬编码的工作区错误改用 `agent.session.workspace_status.*` 键。

## 考虑过的替代方案

- 从 `AgentSessionWorkspaceError` 中去掉路径，桌面端的派发错误和投递错误也会跟着丢失路径，而本机机主正需要它来修复工作区。
- 为每种工作区失败原因映射单独的频道消息，需要新增一套错误码契约；但这些失败远端用户都无法修复，只能由机主在桌面端处理。
- 使用通用的 `common.channel_message_processing_error` 会让用户稍后重试，但机主修复工作区之前，重试都没有用。

## 影响

远端聊天用户只能看到工作区不可用；具体原因显示在桌面端界面和日志中。本 note 不涉及轮次开始后的错误。`ChannelAdapterListener.onError` 仍会在脱敏密钥后转发运行时错误文本，其中可能包含路径。

## 验证

- Regression — `pnpm exec vitest run src/main/ai/channels/__tests__/ChannelMessageHandler.test.ts`：轮次准入和附件工作区校验两处抛出的工作区错误都带有 `/tmp/test-workspace`，频道收到的都是 `common.channel_workspace_unavailable`，且任何 `sendMessage` 调用都不包含该路径。
- Regression — `pnpm exec vitest run src/main/ai/agentSession/__tests__/relocateSystemWorkspaces.test.ts src/main/ai/runtime/claudeCode/__tests__/ClaudeCodeRuntimeDriver.test.ts src/main/i18n/__tests__/index.test.ts`：改用本地化后的工作区错误保持原有英文措辞和行为。
