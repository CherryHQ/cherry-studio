# Agent Note: 本地智能体定时任务

Status: implemented

[English](2026-11-24-local-agent-scheduled-tasks.md) | 中文

## Problem

定时任务选择器和创建服务会拒绝所有本地智能体。运行时已把无人值守标记传给 driver，本地连接还未处理该标记。

## 决策

在现有调度器和执行记录中支持已配置的本地智能体。Codex 使用只读沙箱并关闭原生集成。Claude SDK 只暴露读取工具，关闭环境设置和 MCP。宿主传递已配置的服务地址、模型和凭据。ACP 宿主将读文件限制在工作目录，拒绝写文件、终端、审批和询问请求。交互执行和无人值守执行切换时重建连接。复用已有数据库字段。

本地智能体的启用状态与活跃任务的暂停在同一事务内更新。保留手动暂停的任务，智能体恢复可用后沿用现有的错过运行处理规则。ACP 达到输出或请求上限时，运行记为失败，部分回复留在对话中。会话忙碌时记为已跳过，无运行结果通知。已有定时通知通过去重键找回对应的运行。

## Alternatives considered

单独调用 CLI 会重复实现会话、取消和结果处理。继承交互权限会让已保存的会话设置扩大重复任务的执行范围。

## 验证

- AC1 — `src/main/ai/agents/AgentJobsService.ts`、`src/main/ai/agents/__tests__/AgentJobsService.test.ts`、`src/main/data/services/AgentTaskService.ts` 和 `src/main/data/services/__tests__/AgentTaskService.test.ts` 允许已启用的本地智能体创建定时任务并拒绝已禁用的智能体。
- AC2 — `packages/agent-runtime-codex/src/session.ts`、`packages/agent-runtime-codex/tests/session.test.ts`、`src/main/ai/runtime/LocalConnection.ts`、`src/main/ai/runtime/acp/AcpConnection.ts`、`packages/agent-runtime-acp/tests/runtime.test.ts`、`src/main/ai/runtime/claudeCode/LocalClaudeConnection.ts` 和 `src/main/ai/runtime/claudeCode/__tests__/LocalClaudeConnection.test.ts` 实施无人值守只读执行并直接拒绝需要交互的审批/询问请求。
- AC3 — `src/main/ai/agents/AgentJobsService.ts`、`src/main/ai/agents/__tests__/AgentJobsService.test.ts` 和 `src/main/data/services/__tests__/AgentTaskService.integration.test.ts` 在执行记录中持久化定时回复、取消与执行异常。

## 后果

任务触发时需要可用且已认证的本地 CLI。ACP 智能体可以在自己的进程内使用工具，这些工具遵循 CLI 原生权限配置。
