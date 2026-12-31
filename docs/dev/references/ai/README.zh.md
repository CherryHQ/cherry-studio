---
description: AI 领域契约 — 归属权、Agent 运行时与本地模型边界、编译期不变量、反模式与导航
sources:
  - src/main/ai
  - src/renderer/services/aiTransport
---

# AI 参考

[English](README.md) | 中文

本文是 Cherry Studio AI 管道的领域契约，涵盖主进程提供商调用、AI SDK 聊天执行、已注册智能体会话运行时、本地模型包以及渲染进程传输层。

## 归属权与防腐边界

- **流式执行与持久化（`@ref src/main/ai/streamManager/AiStreamManager.ts#AiStreamManager`）**：拥有按 `topicId` 索引的活跃流、平等的多窗口/SSE/渠道订阅者，以及由 `PersistenceListener` 负责的终态持久化，确保渲染进程断连绝不丢失回复。
- **智能体会话与 Harness 归属（`@ref src/main/ai/agentSession/threadOwnership.ts#ProductSessionId`、`@ref src/main/ai/agentSession/threadOwnership.ts#HarnessContextId`）**：产品会话（Product Thread）拥有 UI 历史、元数据与工作区绑定；已注册运行时驱动拥有具体执行线程（`pi-durable`、`claude-code`、`local`）。
- **工具审批（`src/main/ai/toolApproval/`）**：主进程是审批决策的唯一权威；渲染进程通过 IPC 提交决策并回读权威状态。
- **提供商与端点解析（`src/main/ai/provider/`）**：预设注册表提供商拥有主机事实；`Provider.endpointConfigs[ep].adapterFamily` 拥有 SDK 方言选择；用户提供商记录拥有连接增量覆盖；助手拥有单次请求模型选择。
- **本地模型（`@ref src/main/ai/localModel/LocalModelService.ts#LocalModelService`）**：拥有本地 embedding、OCR、脱敏、ASR、TTS 与 LLM 模型包目录、经校验的获取/安装流程，以及独立工具进程推理生命周期。
- **同声传译（[`src/main/ai/interpretation/`](../../../../src/main/ai/interpretation/README.md)）**：`InterpretationSessionService` 拥有唯一的传译会话、会话字幕以及引擎边界；`VoiceSessionService` 拥有音频预留，使传译不与听写和朗读同时进行。

## 领域模型

已发布的桌面端智能体会话运行时封闭为三种已注册驱动类型（`@ref src/main/ai/agentSession/threadOwnership.ts#LiveRuntimeKind`）：

```ts type-equiv from="src/main/ai/agentSession/threadOwnership.ts#LiveRuntimeKind"
type ShippedRuntimeKind = 'pi-durable' | 'claude-code' | 'local'
```

- **线程标识**：品牌类型 `ProductSessionId`、`ProductMessageId`、`HarnessContextId`、`DurableStoreId` 与 `NativeThreadId` 在切换（handoff）与分叉（fork）边界上严格隔离产品记录与底层原生驱动线程。
- **统一消息投影**：AI SDK 的 `chunks`（`pipeStreamLoop`）与原生驱动的 `messages`（`pipeMessageStream`）均输出同一套 `CherryUIMessage` 模型到根投影与独立子线程投影。
- **本地模型包**：带版本号的权重文件与共享原生运行时（llama.cpp / ONNX / sherpa-onnx / MLX），在注册就绪前必须通过摘要校验。

## 不变量

- `INV-AI-01` — 根聊天流按 `topicId` 寻址且每个话题至多一个活跃流；所有订阅者地位平等、无 owner window，子线程投影独立于父 turn。（执行保障：`src/main/ai/streamManager/__tests__/AiStreamManager.test.ts`、`src/main/ai/agentSession/__tests__/ChildThreadProjection.test.ts`）
- `INV-AI-02` — 主进程拥有流式持久化权；关闭或崩溃任意渲染窗口既不会中止活跃流，也不会丢失终态消息落库。（执行保障：`src/main/ai/streamManager/__tests__/AiStreamManager.dispatch.test.ts`）
- `INV-AI-03` — 工具审批由主进程唯一裁决；渲染进程绝不直接修改 `approved`/`denied` 工具块，所有 MCP 与原生工具门控均服从统一审批模型。（执行保障：`src/main/ai/toolApproval/__tests__/ToolApprovalRegistry.test.ts`、`src/main/ai/toolApproval/__tests__/nativeDecision.test.ts`）
- `INV-AI-04` — SDK 方言选择按端点读取 `provider.endpointConfigs[ep].adapterFamily`，绝不在请求期通过 `apiHost` 或提供商 ID 启发式推断方言。（执行保障：`src/main/ai/provider/__tests__/endpoint.test.ts`）
- `INV-AI-05` — 产品会话 ID 与 Harness 线程 ID 在提交、切换与分叉边界上保持严格品牌类型隔离。（执行保障：`src/main/ai/agentSession/__tests__/threadOwnership.test.ts`）
- `INV-AI-06` — Linux 环境下构建 Claude Code 运行环境时，若 `DBUS_SESSION_BUS_ADDRESS` 为空必须快速失败并给出可操作指引，而不是启动注定失败的 `zypak` 子进程。（执行保障：`src/main/ai/runtime/claudeCode/__tests__/settingsBuilder.test.ts`）
- `INV-AI-07` — 本地模型安装与目录升级在标记模型就绪前必须校验精确的包/解码器路径与摘要，防止不兼容权重绕过仅按文件大小的检查。（执行保障：`src/main/ai/localModel/installation/__tests__/funasrUpgrade.test.ts`、`src/main/ai/localModel/installation/__tests__/BundleInstaller.test.ts`）

## 已废弃与反模式

- **已退役内置 `'pi'` 运行时**：已从生产代码与 `LiveRuntimeKind` 移除；请使用 `'pi-durable'`、`'claude-code'` 或 `'local'`。
- **禁止无品牌会话/线程 ID**：绝不传递裸字符串或混用 `ProductSessionId` 与 `HarnessContextId`；见[智能体线程边界指南](../../guidelines/agent-thread-boundaries.md)。
- **禁止 `apiHost` 适配器启发式**：务必在 `endpointConfigs` 中为每个端点显式声明 `adapterFamily`。
- **禁止绕过写入器直接写智能体会话消息**：必须通过 `AgentSessionMessageWriter` 写入（由 `tool-media/*` Oxlint 规则强制执行）。

## 文档地图

### 核心架构与运行时

| 文档 | 覆盖内容 |
| --- | --- |
| [代码布局、轮次流程与 MCP 兼容性](./code-layout-and-mcp.md) | 完整 `src/main/ai/` 目录树、8 步聊天轮次流程与 MCP SDK v2 兼容说明 |
| [核心架构](./core-architecture.md) | `ai.stream.open` → 上下文提供器 → `AiStreamManager` → 运行时 → 广播 / 持久化 |
| [流管理器](./stream-manager.md) | 活跃流注册表、监听器、断线重连、中止、干预与持久化后端 |
| [Agent Session 架构](./agent-session-architecture.md) | 产品线程与 Harness 线程归属、SQLite 模式、状态迁移、handoff 与自动 GC |
| [Agent Session 运行时](./agent-session-runtime.md) | 宿主/驱动分层、追问准入、恢复持久化、Claude Code 与 Pi Durable 驱动 |
| [Agent Runtime 包](./agent-runtime-packages.md) | 独立 `@cherrystudio/agent-runtime*` SDK 契约与能力声明 |
| [本地智能体运行时](./local-agent-runtime.md) | 已安装 CLI 发现、ACP/原生连接与模型归属 |
| [Agent Session 分叉](./agent-session-fork.md) | 原生分叉行为、检查点、工作区处理与恢复 |
| [智能体生命周期](./agent-lifecycle.md) | 归档、恢复、彻底清除、工作区变更、定时任务与备份静默 |
| [新增智能体运行时](./adding-a-runtime.md) | 新增能力描述符与驱动包的实施检查清单 |
| [本地模型](./local-models.md) | 本地对话、embedding、OCR、脱敏、ASR 与 TTS 目录、磁盘注册表与校验获取 |
| [智能体线程边界指南](../../guidelines/agent-thread-boundaries.md) | 品牌 ID、`HandoffState` 与 `LiveRuntimeKind` 的编译期 `ts bad` 反例 |

### 子系统、远程访问与渲染进程传输

| 文档 | 覆盖内容 |
| --- | --- |
| [Agent 循环](./agent-loop.md) | `Agent.stream()` 单轮循环、hook 组合与中止语义 |
| [参数管道](./params-pipeline.md) | `buildAgentParams` 与 `RequestFeature[]` 组合 |
| [隐私脱敏](./privacy-redaction.md) | 请求发送前在本地检测敏感信息、流式还原、加密审计与设置界面 |
| [适配器族](./adapter-family.md) / [提供商解析](./provider-resolution.md) / [提供商状态归属](./provider-state-ownership.md) | 端点方言、变体后缀、自定义扩展与提供商事实归属 |
| [工具注册表](./tool-registry.md) / [工具审批](./tool-approval.md) / [MCP Skills 客户端](./mcp-skills-client.md) | 统一工具集、主进程权威审批与远端技能发现 |
| [智能体提示词层级](./agent-prompt-layers.md) / [聊天附件](./chat-attachments.md) / [文本翻译](./translation.md) | 提示词优先级、原生/提取附件与 `translate.open` 流 |
| [模型重试与回退](./model-retry.md) / [可观测性](./observability.md) / [AI 用量记录](./ai-usage-records.md) / [生图参数](./image-generation-parameters.md) | 重试策略、OTel 追踪、用量归因与生图参数 |
| [远程智能体 API](./remote-agent-access.md) / [时序图](./remote-agent-sequences.md) / [实现设计](./remote-agent-implementation.md) / [测试规范](./remote-agent-testing.md) | 远程 WebSocket 智能体契约、时序与弱网测试 |
| [浏览器自动化设计](./browser-use-design.md) / [实现](./browser-use-implementation.md) | 浏览器自动化归属与 MCP 会话引擎 |
| [IPC 传输](./ipc-transport.md) / [执行浮层](./execution-overlay.md) | 渲染进程流式传输、浮层与根库交接 |
| [服务生命周期](../lifecycle/README.md) / [数据层](../data/README.md) / [窗口管理](../window-manager/README.md) | 跨领域生命周期、存储与托管窗口契约 |
