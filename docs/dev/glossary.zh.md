---
description: 定义 Cherry Studio 核心领域术语唯一含义的规范通用语言词汇表
---

# 领域词汇表

[English](glossary.md) | 中文

本词汇表定义 Cherry Studio 代码库、参考文档与 Agent Notes 之间的规范通用语言。每个术语仅有唯一含义；当代码或文档正文与此处冲突时，应修正漂移而非新造同义词。

UI 与文档多语言译名映射（与 `scripts/i18n-glossary.json` 保持同步）见[文档术语表](./i18n/terminology.md)。本词汇表负责**领域语义与边界**，`terminology.md` 负责**跨语种译名一致性**。

## 聊天与 AI 智能体域

| 术语 | 规范定义 | 归属参考文档 |
| --- | --- | --- |
| `Assistant` | **助手**：用户配置的聊天人格，包含系统提示词、默认模型与工具设置；与 `Agent`（智能体）严格区分。 | [聊天参考](./references/chat/README.md) |
| `Topic` | **话题**：`Assistant` 内的单条对话会话，按 `topicId` 以树状结构存储消息。 | [聊天参考](./references/chat/README.md) |
| `Agent` | **智能体**：具备独立会话、工作区、工具与 harness 运行时的自治编码智能体；与 `Assistant`（助手）严格区分。 | [AI 参考](./references/ai/README.md) |
| `Agent Session / Product Thread` | **智能体会话 / 产品线程**：Cherry Studio 面向用户的智能体对话树（`ProductSessionId`、`agent_session` / `agent_session_message`），独立于底层 harness 拥有不可变 UI 历史、当前分支、元数据与工作区绑定。 | [Agent Session 架构](./references/ai/agent-session-architecture.md) |
| `Harness Thread` | **Harness 线程**：由已注册驱动（`pi-durable`、`claude-code` 或 `local`）拥有的具体运行时执行线程（`HarnessContextId` / `NativeThreadId`、`agent_session_context`），绑定到某个 `Product Thread`。 | [Agent Session 架构](./references/ai/agent-session-architecture.md) |
| `Child Thread (Sub-Agent)` | **子线程（子智能体）**：委派执行的子智能体线程，其消息投影与生命周期均独立于父 turn。 | [AI 参考](./references/ai/README.md) |
| `Workspace` | **工作区**：挂载给 `Agent` 的目录或 worktree，其文件与命令工具在此边界内执行。 | [AI 参考](./references/ai/README.md) |
| `Local Agent Runtime` | **本地智能体运行时**：由本地启动的 CLI 智能体进程（`LocalRuntimeDriver`，支持 ACP、Codex、Cursor 或本地 Claude Code），可调用远端模型；与 `Local Model Bundle`（本地模型推理包）严格区分。 | [本地智能体运行时](./references/ai/local-agent-runtime.md) |
| `Tool Approval` | **工具审批**：由主进程唯一裁决的原生与 MCP 工具权限门控（`ToolApprovalRegistry`）；渲染进程仅通过 IPC 提交决策，绝不直接修改 `approved`/`denied` 工具块。 | [工具审批](./references/ai/tool-approval.md) |
| `Channel` | **外部渠道**：外部消息平台集成层（`ChannelManager` / `ChannelAdapter`），将外部会话接入 Cherry Studio 的 AI 管道。 | [AI 参考](./references/ai/README.md) |

## 模型、提供商与流式执行

| 术语 | 规范定义 | 归属参考文档 |
| --- | --- | --- |
| `Provider` | **提供商**：模型厂商或中转配置（`ProviderService`），拥有凭据、主机元数据与端点配置。 | [提供商与模型参考](./references/provider-model/README.md) |
| `Model` | **模型**：归属于某个 `Provider`（或作为 `Local Model Bundle` 安装）的可寻址推理模型，按助手、智能体或单次请求选择。 | [提供商与模型参考](./references/provider-model/README.md) |
| `Endpoint` | **端点**：配置在 `Provider` 上的单一线协议端点（`Provider.endpointConfigs[ep]`），各自携带独立的 `Adapter Family`。 | [AI 参考](./references/ai/README.md) |
| `Adapter Family` | **适配器族**：按端点选择的 `@ai-sdk/*` 方言包标识（`adapterFamily`），绝不在请求期通过 `apiHost` 启发式猜测。 | [AI 参考](./references/ai/README.md) |
| `Stream (AiStreamManager)` | **流式管道**：主进程拥有的活跃生成流，按 `topicId` 唯一寻址，多窗口/SSE/渠道订阅者地位平等，并由主进程负责终态持久化。 | [流管理器](./references/ai/stream-manager.md) |
| `Local Model Bundle` | **本地模型包**：由 `LocalModelService` 管理的已校验本地推理权重包（embedding、OCR、ASR 或 LLM）及共享原生运行时；与 `Local Agent Runtime`（本地 CLI 进程）严格区分。 | [本地模型](./references/ai/local-models.md) |
| `Context` | **上下文**：提供给大语言模型的结构化消息、工具与附件状态（或改前由 `pnpm context` 提供给 Coding Agent 的有界 `Context Pack`）。 | [AI 参考](./references/ai/README.md) |

## 统一网关与远程访问

| 术语 | 规范定义 | 归属参考文档 |
| --- | --- | --- |
| `Unified Gateway` | **统一网关**：Cherry Studio 的本地/局域网 HTTP 与进程内对象协议转换服务（`ApiGatewayService`），支持 OpenAI、Anthropic、Gemini、Cherry REST 与 MCP 协议。 | [统一网关参考](./references/api-gateway/README.md) |
| `Internal Gateway Listener` | **内部网关监听端口**：由 `ApiGatewayService` 为 Cherry 内部消费者（Claude Code、PDF 翻译）管理的临时回环监听端口，独立于用户的公开网关偏好设置。 | [统一网关参考](./references/api-gateway/README.md) |
| `Remote Access (Paired Device)` | **远程访问（已配对设备）**：通过 Noise 加密 WebSocket 接入、具备分域授权（`configuration`、`agent`）的客户端，绝不可回退充当普通 `/v1` 或 `/v1beta` HTTP 路由凭据。 | [统一网关参考](./references/api-gateway/README.md) |

## 记忆、知识库与扩展体系

| 术语 | 规范定义 | 归属参考文档 |
| --- | --- | --- |
| `Knowledge Base` | **知识库**：用户构建的文档集合，经入库、分块、向量化后用于检索。 | [知识库参考](./references/knowledge/README.md) |
| `Agent File Memory` | **智能体文件记忆**：基于文件的智能体记忆机制（`SOUL.md` / `USER.md` / `FACT.md` / `JOURNAL.jsonl`），与 `Knowledge Base` 和 `@cherry/memory` MCP 服务三分（v1 Global Memory 已在 v2 移除）。 | [记忆参考](./references/memory/README.md) |
| `MCP` | **MCP 服务**：通过 `McpRuntimeService` 接入的内置或外部 Model Context Protocol 服务器，提供工具、资源与提示词。 | [AI 参考](./references/ai/README.md) |
| `MCP Skill` | **远端 MCP 技能**：通过 MCP（`io.modelcontextprotocol/skills`）按需发现和读取的远端技能包，每次读取均独立校验，不写入本地技能目录也不授予额外执行策略。 | [MCP Skills 客户端](./references/ai/mcp-skills-client.md) |
| `Plugin` | **插件**：内置或安装的宿主扩展，与宿主共享 `peerDependencies`（`react`、`@cherrystudio/plugin-sdk`、`@cherrystudio/ui`）并在宿主运行时内渲染；与 `Mini App` 严格区分。 | [插件参考](./references/plugin/README.md) |
| `Mini App` | **小应用**：以 `.miniapp` 压缩包分发、通过 `cherry-miniapp://<appId>/` 在不透明源沙箱 `<webview>` 中运行、通过 manifest 授权 `window.cherry` 能力的静态 Web 应用；与 `Plugin` 严格区分。 | [Mini App 参考](./references/mini-app/README.md) |
| `Capability` | **能力声明**：经声明并强制执行的特性边界，包括智能体运行时的实测能力描述符（`RuntimeCapabilities`）或 `Mini App` 在 manifest 中声明的 `window.cherry.*` 权限。 | [Mini App 参考](./references/mini-app/README.md) |

## 数据层与 IPC 系统

| 术语 | 规范定义 | 归属参考文档 |
| --- | --- | --- |
| `DataApi` | **业务数据 API**：主进程拥有的 REST 风格 IPC 契约，用于 SQLite 业务数据读写（渲染进程通过 `useQuery` / `useMutation` 访问）。 | [数据系统](./references/data/README.md) |
| `IpcApi` | **命令 IPC**：命令/事件型 IPC 层（`src/main/ipc/`），用于不属于 CRUD 业务记录的主进程操作。 | [IpcApi 参考](./references/ipc/README.md) |
| `Preference` | **用户偏好**：通过 `scripts/data-classify` 定义的用户可编辑持久化设置（`preferenceSchemas.ts`），与临时缓存和启动前配置区分。 | [数据系统](./references/data/README.md) |
| `Cache` | **缓存**：用于可再生、可丢失临时数据的三层运行时/持久化缓存（`CacheService`），丢失不影响用户数据。 | [数据系统](./references/data/README.md) |
| `Shared Cache` | **共享缓存**：主进程权威的易失运行时状态，响应式镜像到渲染进程（`CacheService.setShared` / `useSharedCacheValue`），绝不作为用户偏好持久化。 | [数据系统](./references/data/README.md) |
| `BootConfig` | **启动前配置**：在 `DbService` 与 `PreferenceService` 初始化之前同步读取的文件配置（`boot-config.json`）。 | [数据系统](./references/data/README.md) |
| `app_state` | **内部状态表**：主进程 SQLite 表，存储归属方私有的完成/对账标记（如迁移状态、seeder 记录），防止已完成的内部任务在重启后重复执行。 | [数据系统](./references/data/README.md) |

## 桌面运行时与基础设施

| 术语 | 规范定义 | 归属参考文档 |
| --- | --- | --- |
| `Lifecycle Service` | **生命周期服务**：因持有长生命周期资源或持久副作用而注册在 IoC 容器（`@Injectable` + `application.get()`）中的主进程服务，具备分阶段 `onInit`/`onStop`。 | [生命周期参考](./references/lifecycle/README.md) |
| `Direct-import Singleton` | **直接导出单例**：不持有长生命周期资源与持久副作用的无状态或方法级主进程服务，直接导出实例（`export const x = new X()`）。 | [生命周期参考](./references/lifecycle/README.md) |
| `Utility Process` | **独立工具进程**：由 `UtilityProcessManager` 管理的 Electron Node 子进程，用于崩溃与原生库隔离（**不是**安全沙箱，绝不运行不可信代码）。 | [Utility Process 参考](./references/utility-process/README.md) |
| `ProcessManager` | **外部进程管理器**：位于 `src/main/services/process/` 的业务生命周期服务，跟踪应用直启的外部长驻子进程（`ChildProcessHandle`）以保障有界退出；与 `Utility Process` 和 `BinaryManager` 区分。 | [进程管理器](./references/process-manager/README.md) |
| `BinaryManager` | **二进制管理器**：通过 `mise` 获取并管理单文件第三方 CLI 可执行文件的生命周期服务，提供快照与自定义定义；不含本地模型包与 `LocalAgentInstallService`。 | [BinaryManager 参考](./references/binary-manager/README.md) |
| `WindowManager` | **窗口管理器**：管理 Electron `BrowserWindow` 创建、池化复用（`default` / `singleton` / `pooled`）、位置尺寸持久化与 `windowOptions`/`behavior`/`quirks` 三层配置的生命周期服务（仅暴露正交原语，不抽象统一 `pin` 概念）。 | [WindowManager 参考](./references/window-manager/README.md) |
| `Command` | **命令**：在 `COMMAND_DEFINITIONS` 中注册的稳定跨入口动作（`CommandId`），统一分发给快捷键、菜单与 `CommandFocusScope` 处理器。 | [命令系统](./references/command/README.md) |
| `Job & Scheduler` | **后台任务与调度器**：双服务后台编排：`JobManager` 负责基于 DB 的持久化任务执行与锁；`SchedulerService` 负责 cron、定时与一次性触发。 | [任务与调度器](./references/job-and-scheduler/README.md) |
| `Managed File (FileManager)` | **托管文件**：由应用托管、支持原子写入、监听作用域与自动清理策略的持久化文件条目，区别于用户外部路径引用。 | [文件参考](./references/file/README.md) |

## 文档与上下文工程

| 术语 | 规范定义 | 归属参考文档 |
| --- | --- | --- |
| `Domain Invariant (INV-*)` | **领域不变量**：声明在 `docs/dev/references/<domain>/README.md` 中的全局唯一契约，由 `@cherrystudio/docs-content-mapper` 在编译期校验唯一性与执行路径存在性。 | [文档索引](./README.md) |
| `Quirk (@quirk)` | **源码怪癖注释**：就近写在单点上游/OS/SDK 绕过代码上方的结构化 ≤ 6 行 JSDoc 块（`@quirk`、`@why`、`@revisit`），必须配套回归测试。 | [文档索引](./README.md) |
| `Agent Note` | **工程决策笔记**：位于 `.agents/notes/` 下按生命周期流转的决策记录（`proposed` / `implemented` / `rejected` / `archived`），记录「为何这样决定」；现行已发布行为由 `docs/dev/references/` 承载。 | [Agent Notes](../../.agents/notes/README.md) |
| `Context Pack` | **改前上下文包**：由 `pnpm context` 输出的确定性 ≤ 1,500 token 摘要，按优先级汇总归属域不变量、墓碑、目标与 1-hop `@quirk`、词汇表术语与防御指南指针。 | [文档索引](./README.md) |
