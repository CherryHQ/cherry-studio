# Agent Note：恢复按会话覆盖模型温度、系统提示词与流式输出

Status: implemented

[English](2026-12-29-per-conversation-parameters.md) | 中文

## Problem

在 Cherry Studio 2.2.10–2.2.12 中，模型温度、提示词预设（系统提示词）与流式输出开关仅存在于助手级编辑对话框（`AssistantEditDialog`）。用户若只想在单个会话中临时调整温度、切换临时系统提示词角色或关闭流式输出（例如规避代理流式兼容问题），被迫修改共享的助手默认配置，从而影响同一助手下的其他会话。`+` 快捷面板里的「提示词」操作（`QuickPhrasesButton`）仅向输入框插入用户消息文本，并不配置系统提示词。

## Current behavior and evidence

本次变更之前，`topicTable`（`src/main/data/db/schemas/topic.ts`）、`TopicSchema`（`src/shared/data/types/topic.ts`）和 `TopicService` 均不含任何会话级参数字段。`PersistentChatContextProvider` 在四条调度分支中仅向 `buildStreamRequest` 传入 `assistantId`，`buildAgentParams` 仅从 `assistant.settings` 读取温度与 `streamOutput`，`assembleSystemPrompt`、`anthropicCache` 与 `AiService.routeTurn` 仅读取 `assistant.prompt`。`src/renderer/types/topic.ts` 虽残留未使用的 `prompt?: string`，但 `mapApiTopicToRendererTopic` 从未赋值。

## Bounded context and domain model

三个限界上下文协同实现会话级参数覆盖，且不修改共享的助手记录：

- **话题持久化（`src/shared/data/types/topic.ts`、`src/shared/data/api/schemas/topics.ts`、`src/main/data/db/schemas/topic.ts`、`TopicService`、`TemporaryChatService`）**：在新增的可空 JSON 列 `topic.settings` 中存储稀疏 `TopicSettings`（`enableTemperature`、`temperature`、`prompt`、`streamOutput`）。字段缺省表示继承助手设置；显式 `prompt: ""` 表示在当前会话清空系统提示词；显式 `enableTemperature: false` 表示关闭自定义温度（使用模型默认）。
- **主进程 AI 请求管线（`src/main/ai/types/requests.ts`、`PersistentChatContextProvider`、`TemporaryChatContextProvider`、`params/topicSettings.ts`、`buildAgentParams`、`capabilities`、`assembleSystemPrompt`、`features/simulateStreaming`、`features/anthropicCache`、`AiService.routeTurn`）**：仅在主进程内部的 `AiChatRequest` 上携带 `topicSettings`（不暴露到任何渲染层 IPC 输入 schema），并在构建请求时通过纯函数（`resolveEffectiveTopicSampling`、`resolveEffectiveSystemPrompt`）解析生效值。
- **渲染层聊天输入框（`src/renderer/types/topic.ts`、`useTopic.ts`、`ChatComposerStateContext`、`ChatContent`、`ConversationParametersPopover`、`ChatComposer`）**：在 `sendAccessory` 中紧邻 `ChatModelControl` 放置常驻的紧凑 Popover 按钮（不依赖 `chat.input.toolbar.pinned_tools`），仅通过 `PATCH /topics/:id` 提交稀疏覆盖，并支持从 Prompt 库（`GET /prompts`）将预设文本复制填入当前会话的 `settings.prompt`。

## Ownership and boundaries

- **`TopicService`** 是持久化 `topic.settings` 的权威写入方，在读写边界执行 `normalizeTopicSettings`，无活跃覆盖标志时写入数据库 `NULL`；在 `duplicate` 时复制 `settings`；切换 `assistantId` 时保留 `settings`；在 `reuseOrCreatePlaceholder` 中排除 `settings` 非空的空话题。
- **`TemporaryChatService`** 在 `createTopic` 与 `persist` 期间保存并提升规范化后的 `settings`，确保临时对话入库时不丢失覆盖（首期 UI 仅针对主窗口持久化聊天会话）。
- **主进程上下文提供者（`PersistentChatContextProvider`、`TemporaryChatContextProvider`）** 从服务层读取权威 `topic.settings`，并在全部调度分支（`submit-message`、`regenerate-message`、原地 `retryMessageId`、`continue-conversation` 与 `steer-continuation`）附加到 `AiStreamRequest`。回退链路（`buildFallbackModels`、`buildApiKeyFallbackModels`）原样转发 `args.request`，自动继承 `topicSettings`。
- **AI 参数解析（`buildAgentParams` 及辅助模块）** 负责执行 `topicSettings > assistant defaults > DEFAULT_ASSISTANT_SETTINGS` 合并，并在合并后应用全部既有模型/供应商安全门禁（`getTemperature`、`stripUnsupportedModelParams`）。
- **`ConversationParametersPopover`** 负责管理本地编辑草稿（`sliderValue`、`promptDraft`、`isPromptDirty`），通过 `onUpdateTopicSettings`（`PATCH /topics/:id`）提交写入，绝不调用 `updateAssistant` 或 `updateAssistantSettings`。

## Invariants

- **助手不可变**：编辑、清空或重置会话参数仅通过 `PATCH /topics/:id` 写入 `topic.settings`，绝不修改绑定的 `assistant` 行或共享该助手的其他话题。
- **禁止空话题复用串味**：`TopicService.reuseOrCreatePlaceholder` 要求 `isNull(topicTable.settings)`，确保新建会话不会复用已被设置过参数的空话题。
- **三态语义与稀疏归一化**：`normalizeTopicSettings` 仅在 `enableTemperature !== undefined` 时保留 `temperature`；保留 `prompt: ""` 作为与 `prompt: undefined`（继承助手）区分的显式清空覆盖；无活跃覆盖标志的对象统一归一化为 `undefined`（数据库 `NULL`）。
- **调度分支一致性**：`PersistentChatContextProvider` 全部四条分支（`submit-message`、`regenerate-message`/重试、`continue-conversation`、`steer-continuation`）以完全一致的方式透传 `topic.settings`。
- **模型安全门禁保持权威**：会话级显式温度覆盖优先于 `model.customParameters.temperature`，但对于不支持自定义温度的模型（如 Gemini 3 与 Claude 固定采样模型），`getTemperature` 与 `stripUnsupportedModelParams` 仍会剥离温度参数。
- **无助手场景同样支持非流式**：`simulateStreamingFeature.applies` 同时检查 `scope.capabilities?.streamOutput === false` 与 `scope.request.topicSettings?.streamOutput === false`，并保持 `INTERNAL_FEATURES` 中 `reasoning-extraction < simulate-streaming` 的顺序不变量。
- **缓存挥发性检测准确**：`anthropicCache` 检查 `resolveEffectiveSystemPrompt(assistant, topicSettings)`，确保当助手提示词为静态但会话提示词包含挥发时间变量时仍跳过缓存断点。

## Lifecycle, failure, and recovery

- **创建、编辑与提交**：`Slider` 在 `onValueCommit` 时提交，`Textarea` 在失焦、点击应用或关闭 Popover 时提交（不在拖动帧或每次按键时写入），避免高频 SQLite 写事务与 SWR 抖动。
- **重置与会话切换**：单项重置仅剔除对应覆盖键（若结果为空对象则归一化为 `null`）；「恢复默认」发送 `{ settings: null }`。切换 `topicId` 会关闭 Popover、重置本地草稿，并在异步提交前校验 `topicIdRef.current !== expectedTopicId`，防止会话 A 的草稿误写到会话 B。
- **写入失败处理**：提交错误会记录日志并弹出 Toast 提示，不会修改助手状态。
- **回滚安全**：由于 `0070_add_topic_settings.sql` 是纯 additive 可空列迁移（`ALTER TABLE \`topic\` ADD \`settings\` text;`），只需在渲染层隐藏入口并在主进程停止读取 `topic.settings` 即可无数据风险回退，无需删列或重建表。

## Falsifiable assumptions and revisit conditions

- **假设 1**：将入口常驻置于 `ChatComposer` 的 `sendAccessory` 可保证新老用户均立即可见，不受已持久化的 `chat.input.toolbar.pinned_tools` 偏好影响。**重访条件**：若输入框宽度受限，需要将入口移至顶栏或溢出菜单。
- **假设 2**：提示词预设以纯文本拷贝填入 `topic.settings.prompt`，而非按 ID 动态绑定，方便用户在当前会话自由微调。**重访条件**：若用户明确要求编辑预设后自动同步更新已有会话。
- **假设 3**：切换会话绑定助手（`assistantId`）时保留既有 `topic.settings`，因为覆盖归属于当前会话。**重访条件**：若用户验证表明切换助手应清空会话级覆盖。
- **假设 4**：本次会话级范围严格限定于决策卡点名的三项（温度、系统提示词、流式输出）。**重访条件**：后续 Spec 将 `topP`、`maxTokens` 等其他采样参数纳入 `TopicSettings`。

## Alternatives considered

- 放入 `ComposerToolbarShortcuts`（`pinned_tools`）被否决：老用户已有持久化的 `chat.input.toolbar.pinned_tools` 列表，不会自动看到新增工具。
- 仅放入顶栏右区被否决：距离模型与速度控件较远，且在窄屏或收起顶栏时可达性较差。
- 仅保存在渲染层内存中被否决：重启或刷新窗口会导致用户配置的会话参数静默丢失。
- 将会话提示词追加到 `assistant.prompt` 之后被否决：用户需要在不改助手的前提下实现完整角色覆盖和显式置空（`""`）。
- 保留 `model.customParameters.temperature` 高于会话温度覆盖的优先级被否决：用户在当前会话显式调整温度时必须真实生效（模型协议门禁除外）。

## Decision

通过 append-only 迁移 `0070_add_topic_settings.sql` 在 `topic` 表新增单一可空 JSON 列 `settings`（`TopicSettings`），在 `TopicService` 实现稀疏归一化与空话题复用隔离（并兼容 `TemporaryChatService`），经由主进程全部聊天调度分支将 `topicSettings` 传入 `buildAgentParams` / `capabilities` / `assembleSystemPrompt` / `simulateStreaming` / `anthropicCache` / `AiService.routeTurn`，并在 `ChatComposer` 的 `sendAccessory` 中常驻提供 `ConversationParametersPopover` 及全部 18 种语言的 i18n 文案。

## Compatibility and migration

迁移 `migrations/sqlite-drizzle/0070_add_topic_settings.sql` 仅执行一条原地元数据语句：`ALTER TABLE \`topic\` ADD \`settings\` text;`（无 `DEFAULT`、无 `NOT NULL`、不触发重建表）。既有话题保持 `NULL`（领域层 `undefined`），行为与此前完全一致。

## Consequences

用户现在可以按会话单独调整模型温度、系统提示词（支持一键导入预设或显式清空）以及流式输出开关，无需改动共享的助手默认配置。普通 Chat Topic 获得可持久化的稀疏覆盖层，后续如需扩展其他字段无需再次变更表结构；Agent Session、`AssistantEditDialog` 与 `QuickPhrasesButton` 保持原有契约不变。

## Verification

- AC1 — `pnpm db:migrations:check`、`src/main/data/services/__tests__/TopicService.test.ts` 与 `src/main/data/services/__tests__/TemporaryChatService.integration.test.ts`：验证 additive 迁移完整性、持久化/归一化/清空/重置语义、`reuseOrCreatePlaceholder` 隔离、`duplicate` 复制、切换 `assistantId` 保留、临时对话 `persist()` 保留以及助手行未被修改。
- AC2 — `src/main/ai/runtime/aiSdk/params/__tests__/buildAgentParams.test.ts`、`assembleSystemPrompt.test.ts`、`capabilities.test.ts` 与 `features/__tests__/anthropicCache.test.ts`：验证会话温度覆盖助手默认值与 `customParameters.temperature`、Gemini 3 安全门禁剥离、双向 `streamOutput` 覆盖（含无助手场景与 `simulate-streaming` 插件顺序）、系统提示词覆盖与 `""` 清空，以及 Anthropic 缓存挥发变量检测。
- AC3 — `src/main/ai/streamManager/context/__tests__/PersistentChatContextProvider.test.ts` 与 `TemporaryChatContextProvider.test.ts`：验证 `topicSettings` 在 `submit-message`、`regenerate-message`、原地重试、`continue-conversation` 与 `steer-continuation` 全部分支正确透传且同助手多会话不串味。
- AC4 — `src/renderer/components/composer/variants/chat/__tests__/ConversationParametersPopover.test.tsx`、`src/renderer/components/composer/variants/__tests__/ChatComposer.test.tsx` 与 `src/renderer/components/resourceCatalog/dialogs/edit/__tests__/EditDialogs.test.tsx`：验证 UI 写入仅走 `PATCH /topics/:id` 不修改助手、预设拷贝导入、显式清空与重置区分、会话切换隔离、不支持温度模型禁用提示，以及 `AssistantEditDialog` 无回归。
