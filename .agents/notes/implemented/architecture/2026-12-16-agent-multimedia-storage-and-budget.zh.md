# Agent Note: 统一的智能体多媒体存储、出站投影与长会话预算

Status: implemented

[English](2026-12-16-agent-multimedia-storage-and-budget.md) | 中文

## Problem

在生产环境诊断（`v2.2.6`）以及合入 [#27016](https://github.com/CherryHQ/cherry-studio/pull/27016)（[agent-image-history-budget](../../archived/bug-fix/2026-12-08-agent-image-history-budget.md)）后的 `main` 分支上，读取截图、文档、音频、视频或二进制资源的长耗时智能体会话仍会撞上稳定性与请求体积墙。还存在四个具体缺口，并与 [agent-image-byte-paths](../../implemented/architecture/2026-11-16-agent-image-byte-paths.md) 互补（该 Spec 的 P1 观察帧共享仍为 proposed，P3 重复校验缓存已落地在 `src/main/ai/messages/fileProcessor.ts`）：

1. **用户附件与智能体工具媒体的持久化路径割裂。** 用户上传走 `FileManager`（`file_entry` + `contentHash` + `agent_session_message_file_ref`），消息中仅保存轻量引用；相比之下，智能体工具结果里的图片、音频、视频与嵌入式 MCP `resource.blob` 载荷仍以内联 base64 写入 `agent_session_message` / `agent_session_tool_output` / `message`，导致 SQLite 行体积达数 MB、诊断包膨胀以及重复的 IPC/水合拷贝。`src/shared/data/types/file.ts` 中的 `agentSessionMessageRoles` 缺少 `'tool_output'`。
2. **出站压缩与裁剪阈值过高，每轮仍全量重传数 MB 历史图片。** 原 `src/main/features/apiGateway/utils/imageHistoryBudget.ts` 仅重编码超过 `bodyLimit / 8`（32 MiB 上游下为 4 MiB）的单张图片，且总量超过 `5/8`（20 MiB 裁至 12 MiB）才裁剪。在 50–86 步、含 10 张 200–550 KiB `read` 图片（合计约 2.82 MiB base64）的真实任务中两个阈值都不触发，每轮都在重复上传原始 PNG，拖慢视觉 prefill 并引发 31–100s 超时（HTTP 500 与 nginx 502）。
3. **缺少图片张数上限、非图片媒体计量、带源路径占位符、切模型门控、Chat 侧预算与拒单后恢复。**
   - 缺少按请求维度的图片张数上限，8/20 张限制的提供商/模型会永久拒单。
   - 内联 `application/pdf`、`video/*` 和 `audio/*` 载荷绕过了出站字节预算。
   - 省略占位符不包含本地原路径与 Chat 恢复提示；切到非视觉模型时仍可能重放历史图片；Chat 会话（`AiService`）缺少出站媒体预算；遇到上游 `413` 或坏图 `400` 会直接报错退出。
4. **HTTP/2 流中断未被传输层重试恢复。** `src/main/ai/runtime/aiSdk/failureFacts.ts` 中的 `recoverableModelTransportFailure` 正则 `/^net::(ERR_[A-Z_]+)$/` 排除了数字 `2` 且未映射 `ERR_HTTP2_*`，`src/shared/utils/errorCategory.ts` 也将 `net::ERR_HTTP2_PROTOCOL_ERROR` 归为 `unknown`，导致长多模态流中断后不触发自动重试。

## Decision

方案已按五层架构（`L0`–`L4`）交付，在出站阈值、图片张数上限与运行态归属上部分取代 [agent-image-history-budget](../../archived/bug-fix/2026-12-08-agent-image-history-budget.md)（保留其当前轮坐标不变量、步长取整前缀缓存稳定性与 `PI_TOOL_IMAGE_RESIZE` 入口约束），并与 [agent-image-byte-paths](../../implemented/architecture/2026-11-16-agent-image-byte-paths.md) 互补。核心压缩与预算逻辑留在纯模块 `src/main/ai/messages/outboundMediaBudget.ts`，`pi-durable` 通过原生扩展（`beforeRequest` + `afterTools` + 不可变 `ContextEdit`）消费，Chat（`AiService`）在发包前直接调用，`apiGateway`（`imageHistoryBudget.ts`）保持为服务外部 CLI（`claude-code`、`codex`、`acp`）的轻量无状态兜底。

### L0 — 传输层可靠性（`net::ERR_HTTP2_*` 恢复）

- `src/main/ai/runtime/aiSdk/failureFacts.ts` 中的 `recoverableModelTransportFailure` 改为匹配 `/^net::(ERR_[A-Z0-9_]+)$/`，将 `ERR_HTTP2_PROTOCOL_ERROR`、`ERR_HTTP2_PING_FAILED`、`ERR_HTTP2_SERVER_REFUSED_STREAM`、`ERR_INCOMPLETE_CHUNKED_ENCODING` 与 `ERR_EMPTY_RESPONSE` 归类为 `'interrupted'`。
- `src/shared/utils/errorCategory.ts` 中的 `classifyErrorCategory` 将 `err_http2_*` 分类为 `'stream'`，使 `customFetch` 将其包装为 `ProviderTransportError('stream', cause)` 并触发自动重试。

### L1 — 内容寻址的工具输出媒体持久化（`FileManager` + `tool_output` 引用）

- `src/shared/data/types/file.ts` 的 `agentSessionMessageRoles` 新增 `'tool_output'`，并附带基于 `origin/main` 生成的 SQLite 迁移 `migrations/sqlite-drizzle/0060_absent_boom_boom.sql` 更新 `asmfr_role_check`，完整保留 `agent_session_message_file_ref` 的既有数据、外键与索引。
- 纯契约与引用提取抽离至 `src/shared/ai/toolMediaRef.ts`（覆盖 `image_ref`、`audio_ref`、`video_ref`、`resource.blobRef`、`hasInlineToolMedia`、`collectToolOutputMediaRefIds`），确保 `src/main/data/` 层不反向依赖 `@main/ai/`。
- `src/main/ai/contextBuild/toolMediaStore.ts` 将内联 `image`、`audio`、`video` 与嵌入式 MCP `resource.blob` 外置到基于 `hashContent(bytes)` + `mimeToExt` 扩展名 + 精确字节数去重的 `FileManager` 条目（`origin: 'internal'`、`cleanupPolicy: 'delete_when_unreferenced'`，类型收窄为 `ToolOutputMediaEntry`）。
- 保持 `AgentSessionMessageBackend.persistAssistant` 同步提交契约不变；其经 `AgentSessionMessageWriter` 写入时，在需要外置内联或延迟工具媒体的情况下于落库后异步调度 `externalizePersistedAgentSessionToolMedia` → `AgentSessionMessageService.replaceToolOutputMedia`，在 `withWriteTx` 中原子替换 `agent_session_message_part` 或 `agent_session_tool_output` 并写入 `agent_session_message_file_ref`（`role: 'tool_output'`）。Chat 侧通过 `trimToolOutputs.ts` 与 `MessageService.ts` 在持久化前外置并写入 `chat_message_file_ref`（`role: 'tool_output'`）。
- 全链路读取透明兼容历史内联行与新引用：`toolResultImageResources.ts` 通过 `cherry-media://tool-result/...` 同时读取 `image_ref` 与内联图；`mcpToolResources.ts`、`scopedResources.ts`（`hydrateResourceBlobRef`）与 `mcp/utils.ts` 支持从 `resource.blobRef` 还原二进制内容供后续 `mcp_resource_read` 使用；删除消息或会话级联删掉引用且满 1 小时保护期后，由 `FileManager.runEntryCleanup()` 回收底层磁盘 blob。
- Agent 会话消息写入统一经过 `src/main/ai/agentSession/persistence/AgentSessionMessageWriter.ts`：同步 `*WithDeferredToolMedia` writer 保持 terminal 持久化时序并由自身调度外置，`ChildThreadProjection` 则在事务前准备 `PersistedMessageParts`，保证 durable archive 重投影不会把已外置行改回内联。`scripts/lint/tool-media-boundary.mjs` 禁止在 writer/service 之外调用原始消息写方法、伪造 `PersistedMessageParts` 断言，以及在 `src/main/data/` 之外用裸 SQL 访问消息表。
- L1 之前的历史内联行（以及由 durable child archive 路径重新投影的行）由一次性启动 Job（`agent-session.tool-media-backfill`，`src/main/ai/agentSession/tasks/toolMediaBackfillJobHandler.ts`）外置。`AgentSessionMessageService.listInlineToolMediaMessageBatch` 按 id 分页扫描消息，在 `dynamic-tool` 与旧式 `tool-*` part 或 `agent_session_tool_output` 中检测 image/audio/video/`resource.blob` 块；Job 复用 `externalizePersistedAgentSessionToolMedia`，通过 `app_state` 键 `agentSession:toolMediaBackfill` 的 `scanCursor` 断点续跑，仅对有界次数的失败消息重试，完成后写入裸 `{ version: 1 }` 标记。durable archive（`.durable/*.sqlite`）不改写，因为 `pi-durable` 自行回放其内联 base64。
- `src/main/ai/runtime/piDurable/gatewayModelBinding.ts` 将 `PI_TOOL_IMAGE_RESIZE.maxBytes` 收紧至 `1 MiB` 原始字节（约 `1.33 MiB` base64），同时保持 `@earendil-works/pi-durable` 不分叉。

### L2 — 共享双区出站压缩与确定性缓存

- `src/main/ai/messages/outboundMediaBudget.ts` 与 `src/main/utils/image.ts`（`reencodeImageSameDimensions`、`compactHistoricalImage`、`fitImageToWireBudget`）按 `resolveProtectedMessageIndex` 区分两个区域：
  - **当前轮：** 在仅使用默认规划预算的提供商（`declaredUpstreamBodyLimit === undefined`）上保持原始像素宽高不变，仅当图片超过 `currentTurnMaxBytes`（`min(1.5 MiB, bodyLimit / 8)`）时以质量 `80` 同尺寸重编码（不透明转 JPEG、含透明通道转 WebP）且仅在更小时替换；当提供商声明显式硬请求体上限（`declaredUpstreamBodyLimit`，例如 Radeon Cloud `5 MiB` -> `hardOutboundPayloadCapFor` 线载荷上限）且当前轮媒体超出硬上限时，执行两阶段注水分配（`allocateImageWireBudgets`）：带点击坐标的自动化观察截图（`PRESERVE_IMAGE_GEOMETRY_OPTION`）按 `80 -> 65 -> 50 -> 35` 同尺寸质量阶梯压缩（`fitOutboundImageSameDimensionsBase64`），普通可缩放图片按 `fitImageToWireBudget`（`2048 px` 质量 `75` 直至 `512 px` 质量 `45`）阶梯缩图，仍无法装入硬上限的负载按从旧到新顺序（单个超大不可压缩负载则立即）降级为 `formatRejectedMediaPlaceholder`。
  - **历史轮：** 对超出 `HISTORICAL_IMAGE_COMPACT_THRESHOLD`（线上 `256 KiB`）的图片按 `1568 px` 最长边缩小并按质量阶梯 `75 -> 60` 重编码（目标 `<= 384 KiB`），仅在更小时替换。
- 确定性变体（`cur-q80`、`hist-1568-384k` 以及按 64 KiB 分桶的 `fit-*` / `samedim-*`）以 `${sha256(base64)}_${profile}` 为键在 128 项内存 LRU（同时记忆派生变体哈希以防止二次有损重编码）与 `src/main/core/paths/pathRegistry.ts` 注册的可丢弃磁盘目录 `feature.ai.media_cache`（`Cache/AiMedia`）间确定性缓存，保障多轮重放 KV 缓存前缀一致。

### L3 — `pi-durable` 原生 `ContextEdit` 卸载、Chat 侧预算与无状态网关兜底

- `outboundMediaBudgetFor` 统一执行双水位（32 MiB 默认上游：`12 -> 6 MiB` 步长 `3 MiB`，Radeon 5 MiB：`3 -> 1.5 MiB` 步长 `768 KiB`；图片数默认 `20 -> 10` 步长 `5`，Mistral/Pixtral `8 -> 4` 步长 `2`），`inlineMediaWireBytes` 计入全部内联 `data:` 图片、PDF、视频与音频负载，且 `computeBudgetOmissionTargets` 将软预算历史淘汰上限对齐到可裁剪历史媒体的 `stepBytes` 整数倍（`PrunableMediaTotals`），避免较重的当前轮负载导致每轮反复挪动提示词缓存前缀。
- `declaredUpstreamBodyLimit` 通过 `radeon-cloud` 预设 id，或任一 `endpointConfigs` 的 base URL 位于主机 `developer.amd.com.cn` 的 `/radeon` 路径下来识别 Radeon 上游，因此手动添加、指向同一服务的提供商同样获得 `5 MiB` 预算、硬上限适配与 `withRequestBodyLimitGuard`。
- **Pi Durable（`src/main/ai/runtime/piDurable/durableMediaExtension.ts`）：** `createDurableMediaTasksExtension()` 在 `DurableBackend.ts` 注册一次 `cherry.image_offload` 任务；`createDurableMediaExtension()` 在 `durableDesktop.ts` 安装 `cherry.media` 扩展并在 `reconcile` 与子智能体路由解析时同步包含 `hardBodyLimit` 的策略。`afterTools` 按历史静态图片的压缩后出站字节数核算水位再调度 `cherry.image_offload` 追加不可变 `EntryRecord.edits`（`ContextEdit` `replace`，将最老历史图片原地替换为带 `sourcePath` 的确定性占位符）；`beforeRequest` 执行非视觉切模型降级（`!supportsImage`）、计入 `SystemMessage` 提示词分段与工具 Schema 字节开销，并执行双区压缩、观察截图几何保护硬上限拟合与从旧到新兜底淘汰。
- **Chat 与 AI SDK 执行层（`src/main/ai/AiService.ts`、`src/main/ai/messages/messageRules.ts`、`src/main/ai/runtime/aiSdk/Agent.ts`、`src/main/ai/utils/requestBodyLimitGuard.ts`）：** 当 `request.contextOwner !== 'caller'` 时，在 `streamText` 前执行 `compactOutboundMedia` + `pruneOutboundMedia`，在 `toModelMessages` 水合外置 `*_ref` 工具输出时按历史压缩后字节与 `hardBodyLimit` 核算预算，在工具循环 `prepareStep` 与 `Agent.generate`（`generateTextWithMode`）中执行 `fitModelMessagesToHardBodyLimit`，并为声明硬上限的上游包裹 `withRequestBodyLimitGuard`（若序列化请求体仍超限，在发包前本地直接抛出不可重试的 HTTP `413` `APICallError`）。
- **无状态网关兜底（`src/main/features/apiGateway/utils/imageHistoryBudget.ts` + `prepareGatewayMessage.ts`）：** 无状态委派给 `outboundMediaBudget.ts`（含 `hardBodyLimit` 与观察截图几何尺寸保护），为外部 CLI（`claude-code`、`codex`、`acp`）守住请求体红线，同时对已在上游完成预算的进程内 `pi-durable`（`agentContext`）调用跳过冗余软压缩（仅在仍突破硬上限时兜底介入）。

### L4 — 拒单后自适应重试恢复（`reactiveMediaRetry.ts`）

- `src/main/ai/runtime/aiSdk/retry/reactiveMediaRetry.ts` 接入 `createRetryableWrap.ts` 的 `requestRepairs`（单次调用最多触发 `MAX_REACTIVE_MEDIA_RETRIES = 2` 次，且绝不重放 Cherry Cloud 409 冲突）。
- 收到 HTTP `413` 或可识别的超限 `400` 时，淘汰一半历史内联媒体（若无历史媒体则淘汰体积最大的一个）为 `[media omitted ...]` 占位文本后重试，不改写持久化历史。
- 收到可识别的坏媒体 `400` 时，将最新的内联媒体块替换为 `[media omitted because the provider rejected this <modality> payload ...]` 后重试。

## Alternatives considered

- **在 `apiGateway` 内维护有状态卸载与预算：** 否决，网关位于 `pi-durable` 上下文计量和 UI 投影下游，难以提取 `sourcePath`、无法让 `contextUsage()`/摘要感知卸载结果，且覆盖不到 Chat 侧。
- **自建独立的 `Cache` 卸载集合替代 `pi-durable` `ContextEdit`：** 否决，`pi-durable` 原生通过 `EntryRecord.edits` 实现跨重启与 fork 的单调上下文替换且不改 UI 原文。
- **分叉 `@earendil-works/pi-durable` 或放大 `objectStream` 的 500/502 重试：** 否决，避免上游维护负担及掩盖大载荷拖慢 prefill 的根因。
- **在 `L4` 内加入跨调用内存状态表或 Files API 上传：** `L4` 保持纯无状态的 AI SDK 单次调用修复重试，以匹配 `requestRepairs` 语义；Files API 上传继续留给后续独立 Spec。
- **在阻塞式 SQL migration 或启动期同步流程中外部化历史内联媒体：** 否决，外置需要异步的 `FileManager` 内容寻址文件写入与逐消息失败隔离；migration 会在数 GB 卷上阻塞数据库打开且无法重试或断点续跑。该 Job 改在 `app_state` 中记录扫描游标与待重试失败项。
- **用按提供商可配置的请求体上限替代端点识别：** 暂缓，需要新增提供商设置项、设置界面以及存量数据的默认值；而目前已知的唯一限体积上游可直接由端点识别，无需用户操作。

## Consequences

- Agent 与 Chat 会话只保留轻量 `*_ref` / `resource.blobRef` 指针而不再在 SQLite 与诊断包里堆积数 MB base64；历史旧行仍可直接读取，并由一次性启动后台 Job 外置。
- 历史图片缩放到 `<= 1568 px` 会略微降低旧轮截图细微文字锐度，但通过约 5–8 倍的体积缩减与稳定 KV 前缀显著减少上游超时与拒单，原图路径也在占位文本与 `FileManager` 中保留至引用清空并度过 1 小时保护期。
- 提供商 Files API 直传（`#19706`）与跨轮自适应阈值学习仍保留为后续可扩展点。

## Verification

- Regression — `pnpm test:main`（19 个测试套件：`toolMediaStore`、`toolResultImageResources`、`mcpToolResources`、`outboundMediaBudget`、`multimediaPipeline.aimock.integration`、`utils` [mcp]、`mcpToolResourceRead`、`trimToolOutputs`、`AgentSessionMessageBackend`、`failureFacts`、`reactiveMediaRetry`、`createRetryableWrap`、`durableMediaExtension`、`anthropicAgent.integration`、`pathRegistry`、`image`、`AgentSessionMessageService`、`MessageService`、`applyMigrations.populated`）及 `AiService.test.ts`：在变基最新 `origin/main` 与 `0060_absent_boom_boom.sql` 后全部通过（666/666 + `AiService` 203/203）。
- Regression — `pnpm exec vitest run src/shared/utils/__tests__/errorCategory.test.ts`：350/350 测试通过，覆盖 `err_http2_*` 流分类且保持既有错误分类稳定。
- Regression — `pnpm test:main src/main/ai/messages/__tests__/multimediaPipeline.aimock.integration.test.ts`：基于 `@copilotkit/aimock` 的 3 个真实环回 HTTP 集成测试全部通过，端到端验证 `L2` 历史 JPEG 缩图（`1568x784`）、`L3` `cherry.image_offload` KV 前缀单调稳定性与非视觉切换降级/恢复、`L4` 真实 HTTP 413/400 重试及 Chat 出站裁剪。
- Regression — `pnpm test:main src/main/ai/contextBuild/__tests__/toolMediaStore.test.ts`：7/7 测试通过，基于 `setupTestDatabase()` 与真实 `FileManager` 验证 `image`/`audio`/`video`/`resource.blob` 去重外置、`resource.blobRef` MCP 回读、`agent_session_message_part` 与 `agent_session_tool_output` 保存后外置，以及删消息并过 1 小时窗口期后 `fm.runEntryCleanup()` 清理数据库与磁盘文件。
- Regression — `pnpm lint`、`pnpm db:migrations:check`、`pnpm docs:check` 与 `git diff --check` 全部 0 警告 0 错误通过。
- Regression — `vitest run --project main src/main/ai/agentSession/__tests__/toolMediaBackfillJobHandler.test.ts`：7/7 测试通过，覆盖 `dynamic-tool` 与旧式 `tool-*` part 的图片/音频外置、跳过非候选消息的分页游标、仅重试失败消息、有界重试后放弃、abort 与完成标记行为。
- Regression — `vitest run --project main` 运行 `AgentSessionRuntimeService.test.ts`、`toolMediaStore.test.ts` 与 `AgentSessionMessageService.test.ts`：296 + 27 + 160 测试通过；变更文件的 `tsrs --noEmit --fast -p tsconfig.node.json --composite false` 与 `oxlint --deny-warnings` 全部通过。
- Regression — `pnpm exec vitest run --project main src/main/ai/messages/__tests__/outboundMediaBudget.test.ts src/main/ai/runtime/piDurable/durableMediaExtension.test.ts src/main/ai/provider/__tests__/config.test.ts`：未设置 `presetProviderId`、base URL 位于 Radeon 上游（`/radeon/v1` 或 `/radeon/api/v1`）的自定义提供商获得 `5 MiB` 上限、`pi-durable` 硬上限与本地 413 拦截，无关及相似端点保持默认值。
