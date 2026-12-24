---
description: 定义 Cherry Studio 核心领域术语唯一含义的规范通用语言词汇表
---

# 领域词汇表

[English](glossary.md) | 中文

本词汇表定义 Cherry Studio 代码库、参考文档与 Agent Notes 之间的规范通用语言。每个术语仅有唯一含义；当代码或文档 prose 与此处冲突时，应修正漂移而非新造同义词。

## 核心领域术语

| 术语 | 规范定义 | 归属参考文档 |
| --- | --- | --- |
| `Assistant` | 用户配置的聊天助手人格，包含系统提示词、默认模型与工具设置；与 `Agent`（智能体）严格区分。 | [聊天参考](./references/chat/README.md) |
| `Topic` | `Assistant` 内的单条对话话题，按 `topicId` 以树状结构存储消息。 | [聊天参考](./references/chat/README.md) |
| `Agent` | 具备独立会话、工作区、工具与 harness 运行时的自治编码智能体；与 `Assistant`（助手）严格区分。 | [AI 参考](./references/ai/README.md) |
| `Product Session` | Cherry Studio 面向用户的智能体会话记录（`ProductSessionId`），独立于底层 CLI/SDK harness 拥有 UI 历史、元数据与工作区绑定。 | [AI 参考](./references/ai/README.md) |
| `Harness Thread` | 由已注册驱动（`pi-durable`、`claude-code` 或 `local`）拥有的具体运行时执行线程（`HarnessContextId` / `NativeThreadId`），绑定到某个 `Product Session`。 | [AI 参考](./references/ai/README.md) |
| `Workspace` | 挂载给 `Agent` 的目录或 worktree，其文件与命令工具在此边界内执行。 | [AI 参考](./references/ai/README.md) |
| `Provider` | 模型提供商或中转配置（`ProviderService`），拥有凭据、主机元数据与端点配置。 | [提供商与模型参考](./references/provider-model/README.md) |
| `Endpoint` | 配置在 `Provider` 上的单一线协议端点（`Provider.endpointConfigs[ep]`），各自携带独立的 `Adapter Family`。 | [AI 参考](./references/ai/README.md) |
| `Adapter Family` | 按端点选择的 `@ai-sdk/*` 方言包标识（`adapterFamily`），绝不在请求期通过 `apiHost` 启发式猜测。 | [AI 参考](./references/ai/README.md) |
| `Local Model Bundle` | 由 `LocalModelService` 管理的已校验本地推理权重包（embedding、OCR、ASR 或 LLM）及共享原生运行时。 | [AI 参考](./references/ai/README.md) |
| `Unified Gateway` | Cherry Studio 的本地/局域网 HTTP 与进程内对象协议转换服务（`ApiGatewayService`），支持 OpenAI、Anthropic、Gemini、Cherry REST 与 MCP 协议。 | [统一网关参考](./references/api-gateway/README.md) |
| `Internal Gateway Listener` | 由 `ApiGatewayService` 为 Cherry 内部消费者（Claude Code、PDF 翻译）管理的临时回环监听端口，独立于用户的公开网关偏好设置。 | [统一网关参考](./references/api-gateway/README.md) |
| `Context` | 提供给大语言模型的结构化消息、工具与附件上下文（或改前由 `pnpm context` 提供给 Coding Agent 的有界上下文包）。 | [AI 参考](./references/ai/README.md) |
| `Knowledge Base` | 用户构建的文档集合，经入库、分块、向量化后用于检索。 | [知识库参考](./references/knowledge/README.md) |
| `DataApi` | 主进程拥有的 REST 风格 IPC 契约，用于 SQLite 业务数据读写（渲染进程通过 `useQuery` / `useMutation` 访问）。 | [数据系统](./references/data/README.md) |
| `IpcApi` | 命令/事件型 IPC 层（`src/main/ipc/`），用于不属于 CRUD 业务记录的主进程操作。 | [IpcApi 参考](./references/ipc/README.md) |
| `Preference` | 通过 `scripts/data-classify` 定义的用户可编辑持久化设置（`preferenceSchemas.ts`），与临时缓存和启动前配置区分。 | [数据系统](./references/data/README.md) |
| `Shared Cache` | 主进程权威的易失运行时状态，响应式镜像到渲染进程（`CacheService.setShared` / `useSharedCacheValue`），绝不作为用户偏好持久化。 | [数据系统](./references/data/README.md) |
| `BootConfig` | 在 `DbService` 与 `PreferenceService` 初始化之前读取的启动前配置。 | [数据系统](./references/data/README.md) |
| `Domain Invariant (INV-*)` | 声明在 `docs/dev/references/<domain>/README.md` 中的全局唯一契约，由 `@cherrystudio/docs-content-mapper` 在编译期校验唯一性与执行路径存在性。 | [文档索引](./README.md) |
| `Quirk (@quirk)` | 就近写在单点上游/OS/SDK 绕过代码上方的结构化 ≤ 6 行 JSDoc 块（`@quirk`、`@why`、`@revisit`），必须配套回归测试。 | [文档索引](./README.md) |
