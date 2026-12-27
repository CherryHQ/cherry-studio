# Agent Note: 在 API 网关中保留 Claude Code 运行时提醒的位置

Status: implemented

[English](2026-11-30-claude-code-steer-placement.md) | 中文

## 问题

Claude Code 即使没有声明中途系统消息 beta，也可能把插队或运行时更新作为中途系统消息发送。将这条提醒合并到初始化指令会改变缓存前缀，也会模糊提醒到达的时机。Open Responses 适配器也可能在序列化时进行这种合并。

## 决策

对于经过认证且未声明该 beta 的 Claude Code 会话请求，网关走兼容兜底时，将首条助手消息之后的文本系统消息作为用户内容保留。每条提醒保留原文，并标明来源为 Claude Code 运行时。初始化指令沿用已有序列化方式。支持中途指令的适配器保留原生角色。Open Responses 适配器走兼容路径。

原生 Responses 请求遇到明确拒绝 developer 角色的 HTTP 400 时，经过认证的 Claude Code 请求可以在输出开始前使用同一模型和凭据重试一次。初始化文本放入 `instructions`，中途文本提醒采用兼容格式。

## 考虑过的替代方案

严格的端点可能拒绝原样转发的中途系统消息，或把它合并到初始化指令中。根据文案分类会漏掉运行时更新和新版 SDK 的措辞。

## 影响

在支持工具调用的端点上，并行工具调用的结果保持配对，并排在提醒之前。新增文本提醒会保留此前的请求前缀。兜底格式采用用户角色的指令优先级。

## 验证

- Regression — `src/main/features/apiGateway/__tests__/anthropicAgent.integration.test.ts`: 验证 Chat Completions 和 Responses 发出的请求前缀保持一致，并检查提醒角色和工具结果顺序。
- Regression — `src/main/features/apiGateway/utils/__tests__/inlineSystemMessages.test.ts`: 检查各兜底端点的提醒位置，以及 Open Responses 对 Claude Code beta 的降级协商。
- Regression — `OpenRouter /v1/responses with openai/gpt-5-nano`: 用兼容格式回放，加入插队和 MCP 通知后继续命中已预热的前缀。
- Regression — `src/main/features/apiGateway/__tests__/anthropicAgent.integration.test.ts`: 覆盖同路由单次请求修复，以及重复拒绝、无关错误和外部请求的失败行为。
