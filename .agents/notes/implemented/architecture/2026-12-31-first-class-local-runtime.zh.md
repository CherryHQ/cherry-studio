# Agent Note：将本地运行时提升为一等实体并统一本地智能体配置

状态：已实现

[English](2026-12-31-first-class-local-runtime.md) | 中文

## 问题

本地 CLI 运行时（`type = 'local'`）此前在单条 `agent` 行上混杂了两类截然不同的职责：

1. **运行时服务宿主（“Base 本地单例”）**：承载 CLI 安装关联、启动目标（`executable`、`args`、`env`）、加密凭据（`encrypted_env`）、登录态（`account`）、运行时启停与归档生命周期。
2. **对话智能体配置**：承载提示词、记忆、头像、技能、知识库、MCP 服务器、渠道、定时任务与 Cherry 内置工具。

由于 `agent_provider` 表自身缺少生命周期字段（`name`、`enabled`、`deleted_at`、运行时默认值），先前[基于内置会话 MCP 网关的自定义本地运行时智能体配置](../feature/2026-12-30-local-agent-custom-runtime.md)通过不可变 JSON 标志位（`configuration.local_profile: true`）将本地智能体强行拆分为两类：**Base 本地单例**（`local_profile !== true`）与**自定义本地配置**（`local_profile === true`）。

这种拆分引发了明显的产品体验与架构缺陷：

- **默认本地智能体的能力被硬阉割**：Base 本地单例在 `BuiltinDomainProvider` 与 `BuiltinToolsField` 中被硬过滤掉了 Cherry 内置工具（`workspace`、`schedules`、`gen-ui`），未关联知识库时仅剩浏览器控制（`1 / 1`），同时锁死了头像编辑并隐藏了 `AgentEditDialog` 中的模型覆盖与浏览器控制选项——尽管同一弹窗里技能、MCP、知识库、渠道与定时任务都可直接配置。
- **寄生的 Provider 生命周期**：`AgentProviderService.activeBaseProviderIds` 必须反查未软删且启用的 Base `agent` 行来推导运行时启停状态；设置页关闭运行时会直接归档一条 `agent` 行及其会话；修改启动配置需要轮换 `agent_provider` 并手工级联改写兄弟自定义配置；永久删除则被迫堆叠 Base 保护拦截与自定义 ACP 孤儿级联逻辑。
- **默认智能体与运行时/凭据强耦合**：删除或定制首次自动创建的本地智能体无法与底层运行时和登录态解耦。

## 限界上下文与领域模型

| 概念 | 标识与生命周期 |
| --- | --- |
| 本地运行时（`local_runtime`） | 一等托管本地 CLI/SDK 连接实体，拥有稳定 UUID `id`、`name`、可选 `preset_id`、`current_provider_id`（外键指向 `agent_provider`）、`enabled`、`default_model`、时间戳与可空 `deleted_at`。由「设置 → 本地智能体」直接管理。 |
| Provider 启动快照（`agent_provider`） | 不可变启动目标与凭据快照（`preset_id`、`executable`、`args`、`env`、`encrypted_env`、`account`），由 `local_runtime.current_provider_id` 与历史 `agent_session_context.local_provider_id` 引用。启动目标变化时轮换新行，无引用时自动回收。 |
| 智能体运行时绑定（`agent_provider_binding`） | 每个本地 `agent` 对应的 1:1 绑定行，将 `agent_id`（主键，级联删除）关联到 `runtime_id`（外键指向 `local_runtime`，`RESTRICT`），携带智能体级 `enabled` 与可空 `model` 覆盖。浏览器控制统一通过内置工具开关（`disabledTools` 中的 `mcp__browser`）与全局浏览器设置管理，不再单独维护浏览器策略字段。 |
| 本地智能体（`agent`，`type = 'local'`） | 完全平等的对话智能体配置，拥有 UUIDv4 `id`、数据目录、可自定义头像（未自定义时默认显示 `LocalAgentIcon`）、提示词、记忆、技能、知识库、MCP 服务器、渠道、定时任务与统一的 Cherry 内置工具。不再存在 `local_profile` 标志位。 |

## 所有权与边界

| 负责方 | 职责 |
| --- | --- |
| [agentProvider.ts](../../../../src/main/data/db/schemas/agentProvider.ts) 与 [0074_first_class_local_runtime.sql](../../../../migrations/sqlite-drizzle/0074_first_class_local_runtime.sql) | 定义 `local_runtime`，将 `agent_provider_binding` 迁移为引用 `runtime_id` 与可空 `model` 覆盖，将现有 Base/Custom 行回填至 `local_runtime`，并移除 `configuration.local_profile`。 |
| [AgentProviderService.ts](../../../../src/main/data/services/AgentProviderService.ts) 与 [localRuntimes.ts](../../../../src/main/data/api/handlers/localRuntimes.ts) | 权威 SQLite 数据所有者与 DataApi 只读投影（`/local-runtimes`、`/local-runtimes/:runtimeId`），负责 `local_runtime`、`agent_provider`、`agent_provider_binding` 的 CRUD、启动快照轮换（仅更新 `local_runtime.current_provider_id`，无需改写兄弟绑定）、投影解析，以及回收已软删运行时与无引用快照。 |
| [AgentService.ts](../../../../src/main/data/services/AgentService.ts) 与 [AgentLifecycleService.ts](../../../../src/main/ai/agents/AgentLifecycleService.ts) | 统一管理所有智能体，彻底移除 Base/Custom 分支与 Base 删除级联逻辑。 |
| [ai.ts](../../../../src/main/ipc/handlers/ai.ts) 与 [LocalAgentAuthService.ts](../../../../src/main/services/localRuntime/LocalAgentAuthService.ts) | 提供运行时生命周期命令（`ai.local_runtimes.*`）及支持 `runtimeId` 的检查/登录/模型/终端操作；首次启用某运行时且尚无活跃绑定智能体时自动创建 1 个默认本地智能体。 |
| [BuiltinDomainProvider.ts](../../../../src/main/ai/mcp/gateway/providers/BuiltinDomainProvider.ts) 与 [builtinTools.ts](../../../../src/renderer/components/resourceCatalog/dialogs/components/builtinTools.ts) | 向所有支持 `supportsSessionMcp` 的本地智能体开放完整的 Cherry 内置工具目录（`browser`、`computer-use`、`workspace`、`schedules`、`files`、`web-search`、`image-generation`、`gen-ui`、`extensions` CLI/技能管理，以及绑定/选中时的 `knowledge`），统一受 `disabledTools`、全局偏好与实时 CLI `permissionMode` 控制。 |
| [LocalAgentDirectory.tsx](../../../../src/renderer/pages/localAgents/components/LocalAgentDirectory.tsx) 与 [AgentEditDialog.tsx](../../../../src/renderer/components/resourceCatalog/dialogs/edit/AgentEditDialog.tsx) | 将运行时管理（`/local-runtimes`，关闭时不归档智能体）与平等的智能体编辑（完整内置工具含浏览器控制、头像选择器、模型覆盖）彻底解耦。 |

## 不变量

- **运行时生命周期一等化**：`local_runtime` 独占 `enabled`、`deleted_at`、`name`、`default_model` 与 `current_provider_id`。关闭运行时仅设置 `local_runtime.enabled = false`、停止活跃连接与 WebUI 并暂停绑定智能体的定时任务，不会软删任何 `agent` 行或归档会话。
- **稳定运行时 ID 与快照隔离**：修改启动配置轮换 `agent_provider` 时仅更新 `local_runtime.current_provider_id`。`local_runtime.id` 保持不变，无需重写兄弟 `agent_provider_binding` 行，同时 `agent_session_context.local_provider_id` 仍能准确识别启动目标切换并触发全新上下文交接。
- **本地智能体完全平等（无 `local_profile`）**：所有 `type = 'local'` 智能体拥有一致的数据结构、生命周期、头像定制能力（未设置自定义头像时通过 `usesLocalRuntimeDefaultAvatar` 回退到 `LocalAgentIcon`）、编辑控件与 Cherry 内置工具资格。删除或归档任一本地智能体均不影响其 `local_runtime`、凭据或兄弟智能体。
- **按黑名单开关内置工具并保持零网关短路**：所有支持 `supportsSessionMcp` 的本地智能体均可按需开关完整的 Cherry 内置工具目录（`browser`、`computer-use`、`workspace`、`schedules`、`files`、`web-search`、`image-generation`、`gen-ui`、`extensions` CLI/技能管理与 `knowledge`）。自动化（`browser` + `computer-use`）读取实时运行时 `permissionMode()` 而非静态 `agent.configuration.permission_mode`，在 `plan` 模式下保持浏览器只读并禁止桌面操控，同时支持实时 bypass 联动。全部关闭后 `hasPotentialTools()` 返回 `false`，空白会话依然不建网关并保持 ACP `without-mcp` 进程复用。
- **引用完整性与自动清理**：`agent_provider_binding.runtime_id` 采用 `ON DELETE RESTRICT`。删除自定义 ACP 运行时时，若无绑定智能体则立即硬删除；若存在绑定则软删并停用，待最后一个引用智能体被永久删除时由 `pruneUnreferencedTx` 自动清理该软删运行时与无引用 `agent_provider` 快照。

## 生命周期、故障与恢复

- **首次启用运行时**：启用预设或自定义 ACP `local_runtime` 时创建/启用该行；若当前无活跃智能体绑定到此运行时，则自动创建 1 个以运行时命名的默认本地智能体，保持开箱即用体验。重新启用已存在绑定智能体的运行时时直接恢复可用，不重复创建。
- **修改启动配置**：在 `withWriteTx` 中更新 `local_runtime` 的 `executableOverride`、`args`、`env` 或 `encryptedEnv` 时，新建 `agent_provider` 快照（保留仍被 `agent_session_context` 引用的历史快照）、更新 `local_runtime.current_provider_id`、清理绑定智能体不兼容的 `agent_session.local_model` 覆盖、失效 ACP 能力缓存与预热连接，并清理无引用快照。
- **登录与登出**：在 `expected` 前置条件保护下原地更新 `local_runtime.current_provider_id` 对应的 `account` 与 `encryptedEnv`，使绑定到该运行时的所有智能体即时共享最新登录态。
- **停用运行时与删除自定义 ACP**：停用时设置 `local_runtime.enabled = false`、停止托管 WebUI 与活跃连接，并将绑定智能体的定时任务置为 `'disabled'`。删除仍有绑定智能体的自定义 ACP 运行时仅将其标记 `deleted_at` 并停用（不连带删除用户智能体）；待引用智能体后续被永久清理时由 `pruneUnreferencedTx` 自动回收。
- **迁移恢复**：`0074_first_class_local_runtime.sql` 创建 `local_runtime` 表，按去重后的 `agent_provider_binding.provider_id` 回填运行时（保留自定义 ACP 原 Base ID 以兼容快捷方式与排序），将历史 `browser_control` 限制（`'disabled'`、`'readonly'` 及自定义 ACP 默认关闭）保守迁移至 `agent.disabled_tools`（`mcp__browser`），重建 `agent_provider_binding` 指向 `runtime_id` 并使 `model` 可空，清除 `configuration.local_profile`，且完全不改动既有 `agent_provider` 与 `agent_session_context` 行。

## 可证伪假设与重访条件

- **假设**：迁移时将原自定义 ACP Base 的 `agent.id` 复用为 `local_runtime.id` 不会与其他迁移后的运行时 ID 冲突。*若出现反例*（例如损坏数据库中某条 `agent.id` 与另一组的 `provider_id` 相同），则在迁移 SQL 中改为确定性无冲突 ID 派生。
- **假设**：自动创建的默认本地智能体通过单一进程内 `SessionMcpGateway` 暴露统一的 Cherry 内置工具目录（`workspace`、`schedules`、`gen-ui`）不会导致冷启动或上下文回退，因为网关在工具数超过 10 时会自动折叠为 `tool_search`/`tool_invoke` 且不产生 stdio shim 子进程。*若在特定 CLI 上出现反例*，可在自动创建该 CLI 默认智能体时预填 `disabledTools`，同时保持 UI 中所有开关可见且可自由切换。

## 备选方案

- **保留 Base/Custom 拆分，仅在 Base 上放开内置工具**：已否决。这无法根治底层数据模型问题——登录态与运行时生命周期仍寄生在特权 `agent` 行上，停用运行时仍会归档智能体及对话，Base/Custom 分支继续散落在各服务与 UI 中。
- **不新增 `local_runtime` 表，直接给 `agent_provider` 增加 `name`、`enabled`、`deleted_at`、`superseded_by`**：已否决。`agent_provider` 在每次启动配置变更时都会轮换主键以供 `agent_session_context.local_provider_id` 识别切换，将稳定运行时标识与历史启动快照混在同一张表会破坏稳定 URL/快捷方式，并增加唯一性与查询过滤复杂度。
- **原地修改 `agent_provider` 并在 `agent_session_context` 上增加启动版本号列**：已否决。该方案需要重建高频大表 `agent_session_context` 并重写线程所有权切换逻辑；保留 `agent_provider` 作为启动快照可令 `agent_session_context` 零改动。

## 决策

部分替代[基于内置会话 MCP 网关的自定义本地运行时智能体配置](../feature/2026-12-30-local-agent-custom-runtime.md)——具体替换其 Base 本地单例与自定义本地配置拆分、`configuration.local_profile`、D1 Base 内置域限制与 D3 Base 删除级联，同时保留其单一 `SessionMcpGateway`、D2 拆分签名与 `AgentGlobalSkillService` 本地技能默认关闭策略：

1. 通过 `migrations/sqlite-drizzle/0074_first_class_local_runtime.sql` 新增 `local_runtime` 表，将 `agent_provider_binding` 从 `provider_id` 迁移为 `runtime_id`（`model` 覆盖可空），并清除 `configuration.local_profile`。
2. 暴露只读 `/local-runtimes` 与 `/local-runtimes/:runtimeId` DataApi 端点以及 `ai.local_runtimes.*` IpcApi 生命周期命令（`create`、`update`、`delete`、`select_model`），并为 `ai.local_agents.*` 操作增加 `runtimeId` 支持。
3. 重构 `AgentProviderService`、`AgentService`、`AgentLifecycleService`、`AiUsageRecordService`、`RedactionAuditService`、`BuiltinDomainProvider` 与 `AcpConnection`，彻底消除 Base/Custom 分支。
4. 重构 `LocalAgentDirectory`、`AgentEditDialog`、`BuiltinToolsField`、`ResourceCreateWizard` 及头像/侧边栏展示面，通过 `/local-runtimes` 管理运行时，并对所有本地智能体提供完全一致的能力与编辑体验。

## 兼容性与迁移

- 已发布迁移文件保持不变；追加迁移 `0074_first_class_local_runtime.sql` 创建 `local_runtime`，从既有 `agent_provider_binding` + `agent` + `agent_provider` 回填预设与自定义 ACP 运行时，重建 `agent_provider_binding` 指向 `runtime_id`，并移除 `configuration.local_profile`。
- 既有 `agent` 行（包括原 Base 单例与原自定义本地配置）连同全部会话、消息、定时任务、渠道、技能、知识库与 MCP 绑定均原样保留。
- 既有 `agent_provider` 中的加密凭据（`encrypted_env`）、`account` 记录及 `agent_session_context.local_provider_id` 引用无需重新加密或迁移会话。
- 既有 `/settings/local-agents?id=<presetId|customId>` 路由与侧边栏快捷方式通过 `presetId`、`runtimeId` 以及 `agentId -> agent.localRuntime.runtimeId` 回退查找保持无缝兼容。

## 后果

- 所有本地智能体（包括自动创建的预设智能体如 Google Antigravity）均暴露统一的 Cherry 内置工具目录（未关联知识库 `11` 项——含浏览器控制、电脑操控、Workspace、Schedules、Files、Web Search、Image Generation、Gen UI——关联知识库 `13` 项、OpenClaw `0 / 0`，并在网关侧提供 `extensions` CLI/技能管理）、可编辑头像（未自定义时默认显示 `LocalAgentIcon`）与智能体级模型覆盖。
- 运行时凭据、登录态、启动配置与启停状态清晰归属 `local_runtime` + `agent_provider` 快照；停用运行时不会归档智能体或会话，删除任一智能体也不会干扰其运行时或兄弟智能体。
- `AgentProviderService`、`AgentService`、`BuiltinDomainProvider`、`AcpConnection` 与渲染层 UI 彻底移除了 `local_profile` / Base-Custom 分支与 Base 删除级联复杂度。
- 支持 `supportsSessionMcp` 的自动创建本地智能体默认挂载 `SessionMcpGateway`，若用户关闭内置 Cherry 工具仍会零网关短路并恢复 ACP `without-mcp` 进程复用。

## 验证

- AC1 — `pnpm db:migrations:check` 与 `pnpm test:main src/main/data/db/__tests__/firstClassLocalRuntimeMigration.test.ts src/main/data/db/__tests__/applyMigrations.test.ts src/main/data/db/__tests__/applyMigrations.populated.test.ts`：验证 `0074_first_class_local_runtime.sql` 能将预设 Base、已归档 Base、自定义 ACP Base、自定义本地配置及活跃 `agent_session_context` 行无损迁移至 `local_runtime` + `agent_provider_binding(runtime_id)`，外键检查为空且清除 `configuration.local_profile`。
- AC2 — `pnpm test:main src/main/ai/mcp/gateway/__tests__/providers.test.ts src/main/ai/mcp/servers/__tests__/automationRepl.test.ts src/main/ai/agents/builtin/__tests__/builtinAgentCapabilities.test.ts src/main/ai/runtime/acp/__tests__/AcpConnection.customProfile.test.ts` 与 `pnpm test:renderer src/renderer/components/resourceCatalog/dialogs/components/__tests__/BuiltinToolsField.test.tsx src/renderer/components/resourceCatalog/dialogs/edit/__tests__/EditDialogs.test.tsx`：验证所有本地智能体统一暴露完整 Cherry 内置域（`browser`、`computer-use`、`workspace`、`schedules`、`files`、`web-search`、`image-generation`、`gen-ui`、`extensions` CLI/技能管理，关联/选中知识库时含 `knowledge`）及实时 `permissionMode()` 自动化门控，无 Base/Custom 分支。
- AC3 — `pnpm test:main src/main/data/services/__tests__/LocalAgent.test.ts src/main/data/services/__tests__/AgentService.customLocal.test.ts src/main/ipc/handlers/__tests__/ai.test.ts`：验证停用 `local_runtime` 仅设置 `enabled: false`、从可选列表隐藏绑定智能体并暂停其定时任务，不归档任何智能体或会话；重新启用后直接恢复且不重复创建智能体。
- AC4 — `pnpm test:main src/main/data/services/__tests__/LocalAgent.test.ts src/main/data/services/__tests__/AgentService.customLocal.test.ts src/main/ai/agentSession/__tests__/threadOwnershipCutover.test.ts`：验证更新启动配置将 `local_runtime.current_provider_id` 轮换到新 `agent_provider` 快照且保持 `local_runtime.id` 不变，保留历史 `agent_session_context.local_provider_id` 用于切换交接，并立即对所有绑定智能体生效。
- AC5 — `pnpm test:main src/main/data/services/__tests__/LocalAgent.test.ts src/main/data/services/__tests__/AgentService.customLocal.test.ts`：验证删除/归档任一本地智能体不影响 `local_runtime`、凭据与兄弟智能体，删除自定义 ACP 运行时无绑定时立即硬删除、有绑定时软删停用并在最后引用智能体永久删除后自动回收。
- AC6 — `pnpm test:renderer src/renderer/pages/localAgents/components/__tests__/LocalAgentDirectory.test.tsx src/renderer/components/resourceCatalog/dialogs/create/__tests__/ResourceCreateWizard.test.tsx src/renderer/components/resourceCatalog/dialogs/create/steps/__tests__/BasicInfoStep.test.tsx src/renderer/components/resourceCatalog/dialogs/edit/__tests__/EditDialogs.test.tsx src/renderer/components/chat/resourceList/base/__tests__/resourceEntityIcon.test.tsx`：验证 `/local-runtimes` 目录管理、`ai.local_runtimes.*` 命令、向导运行时选择及平等的本地智能体编辑体验与默认 `LocalAgentIcon` 回退。
