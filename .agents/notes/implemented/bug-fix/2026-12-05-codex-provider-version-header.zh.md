# Agent Note: OpenAI Codex 提供商版本请求头

Status: implemented

[English](2026-12-05-codex-provider-version-header.md) | 中文

## Problem

OpenAI Codex 提供商此前未发送客户端 `version` 请求头。Issue #26537 报告 ChatGPT 后端拒绝了 `gpt-6.2-sol`。这条拒绝消息还让提供商用户看到了本地 Codex CLI 的升级指引。最初固定版本为 `0.172.0` 时，后端后来又以同样的消息拒绝了 `gpt-6.3-astra`。

## Decision

提供商在每个 Codex 请求中发送 `version` 请求头和 `originator: cherry-studio`。版本取 npm 上最新发布的 Codex CLI 版本；npm 没有更新的版本或无法访问时，使用内置的 `0.177.3`。它与生成本地智能体协议所用的 CLI 版本无关。[版本查询](../../../../src/main/ai/provider/codexClientVersion.ts)

同步模型时会先查询最新版本，因为新模型就是在这时出现的。其他请求从不等待查询：它们使用上次查到的版本，并在距上次查询超过一天时于后台重新查询。查询先访问 npm 官方源，再访问 npmmirror。

模型列表来自后端的 `/models`，请求时使用同一个版本，因此只包含该版本可用的模型。内置目录提供这些模型的元数据。后端标为隐藏的模型只有在目录中存在时才会列出，这样既保留 `gpt-5.6-sol` 等仍可用的旧模型，也排除内部模型。[模型列表](../../../../src/main/ai/provider/listModels.ts)

对于 `openai-codex`，这条拒绝消息显示模型访问问题的诊断，并引导用户打开提供商设置。没有提供商标识的原生 Codex 错误继续显示 CLI 指引，并在升级操作可用时提供该操作，设置入口仍指向本地智能体设置。[错误分类器](../../../../src/renderer/utils/errorClassifier.ts)

## Alternatives considered

- 读取已安装的 CLI 版本。这会让 OAuth 提供商依赖本地 CLI 安装。
- 从生成的协议元数据中提取固定版本。这会让提供商请求依赖本地智能体的协议生成流程。
- 仅为 GPT-6.2 设置请求头。这会将客户端兼容性标记与模型 ID 绑定。
- 在源码中固定版本。每当有模型提高最低版本，就需要发布新的应用版本，一周内已经发生两次。
- 发送远高于任何已发布版本的值，例如 `999.0.0`。`/models` 目前接受它，但并不存在这个版本，后端一旦校验，所有请求会同时失败。
- 列出内置目录。目录中有四个模型会被后端拒绝，而且目录更新可能加入当前声明的版本无法使用的模型。

## Consequences

提供商控制对外声明的版本，即使 SDK 请求头提供了不同的值也是如此。后端为每个模型设置最低版本，因此需要更高版本的模型会在该版本发布到 npm 后出现。新版本也可能让后端改变响应方式，而此时还没有人用这个提供商验证过它。在列表改用 `/models` 之前发布的应用仍然列出目录，这类模型会出现在其中，但对它的请求都会失败。列出模型需要已登录的账号。

## Verification

- Regression — [请求头测试](../../../../src/main/ai/provider/__tests__/codex.test.ts)检查兼容版本及现有请求标记。
- Regression — [模型列表测试](../../../../src/main/ai/provider/__tests__/listModels.codex.test.ts)检查会列出哪些后端模型，以及列表请求是否携带账号信息和与聊天请求相同的版本。
- Regression — [版本查询测试](../../../../src/main/ai/provider/__tests__/codexClientVersion.test.ts)检查镜像源、回退到上次查到的版本和内置版本，以及聊天请求既不等待查询，也不在一天内重复查询。
- Regression — [ErrorBlock 测试](../../../../src/renderer/components/chat/messages/blocks/__tests__/ErrorBlock.test.tsx)分别在有无提供商标识的情况下渲染同一条 HTTP 400 拒绝消息，并检查诊断、升级控件和设置入口的目的页面。

2026-12-12 用同一个 ChatGPT 账号实测，只改变 `version` 请求头：`gpt-6.3-astra` 在 `0.172.0`、`0.176.0`、`0.176.1` 和 `0.177.0` 下返回 HTTP 400，在 `0.177.1` 和 `0.177.3` 下正常回复。目录中其他 14 个模型在 `0.172.0` 和 `0.177.3` 下的结果相同：10 个正常回复，`gpt-5.3-codex-spark`、`gpt-5.4`、`gpt-5.4-mini` 和 `gpt-5.5` 返回 HTTP 400。使用 `0.177.3` 时，一个采用 `gpt-6.3-astra` 的 Pi 会话也完成了写入文件、运行 shell 命令和读回文件。

在同一个账号上，`/models` 在 `0.172.0` 和 `0.177.0` 下不返回 `gpt-6.3-astra`，在 `0.177.1` 和 `0.177.3` 下会返回。四个被拒绝的模型始终没有出现。

将内置版本改为 `0.172.0` 且从未查询过时，同步模型从 npm 查到 `0.177.3` 并列出 `gpt-6.3-astra`，随后对它的请求也成功了。
