# Agent Note：自定义 Groq Chat Completions 供应商省略历史推理字段

Status: implemented

[English](2026-12-01-groq-compatible-reasoning-history.md) | 中文

## 问题

#22498 中，Groq 拒绝了包含 `reasoning_content: ""` 的助手历史消息。打过补丁的 OpenAI 兼容 SDK 会在每条助手消息中写入该字段。直连 Groq 的自定义配置使用这个 SDK，内置 Groq 预设使用专用适配器。

## 决策

使用通用 Chat Completions 适配器且配置的源为 `https://api.groq.com` 时，请求体转换会从助手消息中移除 `reasoning_content`。请求的其余内容保留，包括助手正文和工具调用。

## 备选方案

- 修改共享 SDK 补丁。其他供应商要求保留 `reasoning_content`，即使它的值为空。
- 在序列化前移除推理内容。SDK 仍会写入空的 `reasoning_content` 字段。

## 后果

配置为 Groq 官方源的自定义供应商重放助手历史时会省略这个被拒绝的字段。中转主机和其他适配器沿用各自的序列化行为。

## 验证

- 回归 — `pnpm exec vitest run --project main src/main/ai/provider/__tests__/config.test.ts` 捕获实际 SDK 生成的 JSON，验证直连 Groq 的请求保留助手正文，同时省略空值和非空的 `reasoning_content`。相似主机名的请求保留两种值。测试使用本地 fetch 替身。
