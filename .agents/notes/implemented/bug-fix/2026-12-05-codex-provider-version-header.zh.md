# Agent Note: OpenAI Codex 提供商版本请求头

Status: implemented

[English](2026-12-05-codex-provider-version-header.md) | 中文

## Problem

OpenAI Codex 提供商此前未发送客户端 `version` 请求头。Issue #26537 报告 ChatGPT 后端拒绝了 `gpt-6.2-sol`。这条拒绝消息还让提供商用户看到了本地 Codex CLI 的升级指引。最初固定版本为 `0.172.0` 时，后端后来又以同样的消息拒绝了 `gpt-6.3-astra`。

## Decision

提供商在每个 Codex 请求中发送 `version: 0.177.3` 和 `originator: cherry-studio`。固定版本是一个已发布的 Codex CLI 版本，满足目录中所有仍由后端提供的模型的最低版本要求。它与生成本地智能体协议所用的 CLI 版本无关。[请求头](../../../../src/main/ai/provider/codex.ts)

对于 `openai-codex`，这条拒绝消息显示模型访问问题的诊断，并引导用户打开提供商设置。没有提供商标识的原生 Codex 错误继续显示 CLI 指引，并在升级操作可用时提供该操作，设置入口仍指向本地智能体设置。[错误分类器](../../../../src/renderer/utils/errorClassifier.ts)

## Alternatives considered

- 读取已安装的 CLI 版本。这会让 OAuth 提供商依赖本地 CLI 安装。
- 从生成的协议元数据中提取固定版本。这会让提供商请求依赖本地智能体的协议生成流程。
- 仅为 GPT-6.2 设置请求头。这会将客户端兼容性标记与模型 ID 绑定。

## Consequences

提供商控制对外声明的版本，即使 SDK 请求头提供了不同的值也是如此。后端为每个模型设置最低版本，因此向提供商目录添加模型时，需要用 ChatGPT 账号检查固定版本是否够用。目录更新无需升级应用就会下发到已发布的版本，因此固定版本较旧的应用会列出新模型，但对它的请求都会失败。

## Verification

- Regression — [请求头测试](../../../../src/main/ai/provider/__tests__/codex.test.ts)检查兼容版本及现有请求标记。
- Regression — [ErrorBlock 测试](../../../../src/renderer/components/chat/messages/blocks/__tests__/ErrorBlock.test.tsx)分别在有无提供商标识的情况下渲染同一条 HTTP 400 拒绝消息，并检查诊断、升级控件和设置入口的目的页面。

2026-12-12 用同一个 ChatGPT 账号实测，只改变 `version` 请求头：`gpt-6.3-astra` 在 `0.172.0`、`0.176.0`、`0.176.1` 和 `0.177.0` 下返回 HTTP 400，在 `0.177.1` 和 `0.177.3` 下正常回复。目录中其他 14 个模型在 `0.172.0` 和 `0.177.3` 下的结果相同：10 个正常回复，`gpt-5.3-codex-spark`、`gpt-5.4`、`gpt-5.4-mini` 和 `gpt-5.5` 返回 HTTP 400。使用 `0.177.3` 时，一个采用 `gpt-6.3-astra` 的 Pi 会话也完成了写入文件、运行 shell 命令和读回文件。
