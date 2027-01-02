# Agent Note: 从 Gemini GenerateContent 请求中移除 store

Status: implemented

[English](2026-12-04-gemini-native-store.md) | 中文

## 问题

助手保存的 `store` 参数可能通过自定义请求体参数透传进入 Gemini 原生请求。Google 会在生成前拒绝该字段。[Issue #25567](https://github.com/CherryHQ/cherry-studio/issues/25567) 记录了这类拒绝。原始请求中该参数的来源尚未确认。

## 决策

当实际生效的端点为 GenerateContent 时，在包装 SDK fetch 之前过滤顶层 `store` 参数。[GenerateContent 请求规范](https://ai.google.dev/api/generate-content) 没有这个字段。助手已保存的设置和 OpenAI Responses 现有的存储策略仍然有效。

## 考虑过的替代方案

等到服务端拒绝后再清理参数，需要先发送一条端点无法解析的请求。已知的无效字段可在发送之前过滤。

## 影响

Gemini 原生自定义字段仍可透传。已有设置无需迁移。

## 验证

- 回归 — `buildAgentParams.test.ts` 使用拦截的 fetch 捕获真实 Google SDK 发出的请求。修复前原生请求包含 `store: false`，修复后省略该字段，并保留配置的 Gemini 安全设置。
