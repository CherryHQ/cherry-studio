# Agent Note: 说明智能体配置审批受阻的原因

Status: implemented

[English](2026-12-02-agent-config-approval-blocked-reason.md) | 中文

## 问题

智能体配置预览无法生成时，「拒绝」仍可用，而「允许」仍显示 `Enter` 快捷键标记，却无法触发批准。[Issue #26153](https://github.com/CherryHQ/cherry-studio/issues/26153) 报告了 Windows 11 上 v2.2.5 的这一现象。主进程将所有预览失败统一返回为 `{ ok: false }`，卡片通过 `useSWRImmutable` 缓存结果且从不重试，预览校验还依赖调用方显式传入 `requiresAgentConfigPreview` 属性。

## 决策

保留审批卡片，按共享预览 schema 中定义的六个 `AgentConfigPreviewFailureCode` 值对预览失败分类。[`src/shared/ai/agentConfigToolOutput.ts`](../../../../src/shared/ai/agentConfigToolOutput.ts)

这些错误代码分别为 `approval_unavailable`、`protected_builtin_agent`、`no_changes`、`forbidden_permission_mode`、`invalid_request` 和 `preview_failed`。

在每张卡片内通过本地 effect 请求预览，并在可恢复的失败发生时提供「重试」。预览不可用时，禁用「允许」，用 `aria-describedby` 关联本地化的加载状态或受阻原因，并隐藏 `Enter` 快捷键标记。移除 `requiresAgentConfigPreview`，使智能体聊天、划词和委派中的配置请求在识别后都经过预览校验。

## 考虑过的替代方案

- 在 Pi 和 Claude Code 的运行时预检中拒绝请求，会将运行时的审批判断与依赖数据库的变更规划耦合，而已持久化的卡片和 IPC 失败仍需由卡片处理。
- 自动批准或跳过预览校验，会放宽审批前必须有可用预览的要求。

## 影响

批准仍须有可用预览。预览受阻时，「拒绝」仍可用，并继续受常规的提交状态限制。`preview_failed` 是唯一可重试的错误代码。卡片以同样的方式呈现 IPC 失败，点击「重试」只会再次请求预览，不会提交审批决定。即使审批 ID 相同，卡片重新挂载时也会重新获取预览，避免复用过期的缓存结果。

## 验证

- Regression — `agentConfigTools.integration.test.ts` 通过 50 项测试，`PermissionRequestComposer.test.tsx` 通过 57 项，`AgentChatSettingsPanel.test.tsx` 通过 20 项。这些测试覆盖预览失败分类和渲染进程的审批校验。
- Regression — 保留新增测试，仅将产品源码还原到 `d8130a12` 后，审批输入组件测试有 14 项失败、43 项通过，主进程集成测试有 3 项失败、47 项通过。

`pnpm typecheck:node`、`pnpm typecheck:web` 和 `pnpm i18n:check` 均通过。未能复现 Windows 11 上报告的原始问题。
