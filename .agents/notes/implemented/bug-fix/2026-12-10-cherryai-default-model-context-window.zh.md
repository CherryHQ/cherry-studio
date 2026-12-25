# Agent Note: 为 CherryAI 默认模型声明上下文窗口并解析其溢出错误

Status: implemented

[English](2026-12-10-cherryai-default-model-context-window.md) | 中文

## 问题

内置默认模型 `cherryai::qwen` 初始化时 `contextWindow` 为空。提供商注册表里没有它的条目，初始化逻辑也只补缺失的行。窗口为空时，这个模型的以下保护都不生效：

- 按窗口比例计算的上下文预算
- 循环内压缩及其溢出恢复中间件
- 持久压缩
- Claude Code 的 `CLAUDE_CODE_MAX_CONTEXT_TOKENS`

结果是，智能体会话可以涨到约 58.6 万 token，远超该端点 262,144 token 的上限，此后每一轮都被拒绝。

`/compact` 也救不回会话。端点报告溢出的措辞是 `The input (N tokens) is longer than the model's context length (M tokens)`，API 网关不认识这种写法，因此没有把错误改写成 Anthropic 的 `N tokens > M maximum`。Claude Code 需要这种形式来决定压缩多少，所以以 `native-failed` 失败（#27130）。

## 决策

- 把 Cherry Studio 已知的 CherryAI 端点上限 262,144 token 声明为 `CHERRYAI_DEFAULT_MODEL_CONTEXT_WINDOW`。
- 初始化默认模型时写入该窗口。初始化数据的哈希变化后，已有安装会重新执行初始化逻辑；只有当存储值为空时才回填窗口，用户自行设置的窗口会保留。
- 扩展网关的溢出数量解析，使其识别该端点的措辞。

## 考虑过的替代方案

- **为所有未声明窗口的模型提供通用默认窗口。** 这会改变用户自行添加、Cherry 不知道真实上限的模型的预算和压缩时机，影响面更大，对小型本地模型也会是错误的值（见 #22138）。
- **从服务端元数据读取窗口。** CherryAI 端点没有提供模型元数据接口，无从同步。
- **只修复网关措辞。** 会话溢出后 Claude Code 能够恢复，但主动压缩仍然关闭，每次溢出都要先失败一轮。

## 影响

窗口是客户端常量，CherryAI 端点更换模型或调整上限时必须同步修改。回填只替换空值，所以之后修改这个常量，不会影响已经存储了旧值的安装；那次修改需要单独的升级步骤。

## 验证

- Regression — `src/main/data/db/seeding/seeders/__tests__/cherryaiDefaultModelSeeder.test.ts`：全新初始化会写入窗口，已有行的空窗口会被回填，用户设置的窗口会保留。
- Regression — `src/main/features/apiGateway/__tests__/errors.http.test.ts`：CherryAI 的溢出措辞经 HTTP 和 SSE 两条路径到达 Claude Code 时都是 `Prompt is too long: 586107 tokens > 262144 maximum`。
