# Agent Note: OpenAI Codex 提供商版本请求头

Status: implemented

[English](2026-12-05-codex-provider-version-header.md) | 中文

## Problem

OpenAI Codex 提供商此前未发送客户端 `version` 请求头。Issue #26537 报告 ChatGPT 后端拒绝了 `gpt-6.2-sol`。这条拒绝消息还让提供商用户看到了本地 Codex CLI 的升级指引。

## Decision

提供商在每个 Codex 请求中发送 `version: 0.172.0` 和 `originator: cherry-studio`。固定版本取自仓库中由 Codex CLI 0.172.0 生成的协议文件。[请求头](../../../../src/main/ai/provider/codex.ts) · [生成的协议](../../../../packages/agent-runtime-codex/src/protocol.ts)

对于 `openai-codex`，这条拒绝消息显示模型访问问题的诊断，并引导用户打开提供商设置。没有提供商标识的原生 Codex 错误继续显示 CLI 指引，并在升级操作可用时提供该操作，设置入口仍指向本地智能体设置。[错误分类器](../../../../src/renderer/utils/errorClassifier.ts)

## Alternatives considered

- 读取已安装的 CLI 版本。这会让 OAuth 提供商依赖本地 CLI 安装。
- 从生成的协议元数据中提取固定版本。这会让提供商请求依赖本地智能体的协议生成流程。
- 仅为 GPT-6.2 设置请求头。这会将客户端兼容性标记与模型 ID 绑定。

## Consequences

提供商控制对外声明的版本，即使 SDK 请求头提供了不同的值也是如此。后端兼容性发生变化时，可能需要更新固定版本并重新用账号验证。

## Verification

- Regression — [请求头测试](../../../../src/main/ai/provider/__tests__/codex.test.ts)检查兼容版本及现有请求标记。
- Regression — [ErrorBlock 测试](../../../../src/renderer/components/chat/messages/blocks/__tests__/ErrorBlock.test.tsx)分别在有无提供商标识的情况下渲染同一条 HTTP 400 拒绝消息，并检查诊断、升级控件和设置入口的目的页面。

要在聊天和 Pi 中验证 GPT-6.2 的访问情况和一个此前可用的模型，需要在变更前后使用同一个有资格访问 GPT-6.2 的 ChatGPT 账号。
