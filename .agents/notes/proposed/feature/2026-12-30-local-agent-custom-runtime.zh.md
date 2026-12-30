# Agent Note: 基于内置 Session MCP 网关的自定义本地运行时 Agent Profile

Status: proposed

[English](2026-12-30-local-agent-custom-runtime.md) | 中文

## Problem

本地 CLI 运行时（Claude Code、Codex、各类 ACP Harness 和 Cursor）此前仅建模为每个预设自动创建的单例。创建自定义 Agent 时，用户被锁定在 Cherry 内置运行时（`pi-durable`、`claude-code`）上，无法在本地 CLI 运行时之上叠加 Cherry 能力——包括 System Prompt、记忆文件、回复语言、环境变量、知识库、Skills、MCP Server、Channels 和定时任务。

此前合入后由 `#31207` 回滚的实现栈（`#30674`）暴露了四个必须在设计阶段根治的结构性缺陷：

1. **权限审批绕过与名称冲突。** 将内置 MCP 域以无前缀裸名（`files`、`workspace`、`web_search` 等）注入会撞上用户本地 MCP 配置，且 `AcpConnection` 中的宽松前缀匹配会把任何以此类前缀开头的第三方或原生 `other` 工具调用静默自动放行。
2. **Base 单例默认能力与 Skill 膨胀。** 未区分 Base Local Singleton 与 Custom Local Profile，且让本地 Agent 默认全开所有全局 Skills，导致空白 Base 会话被迫派生 7–8 个 `ELECTRON_RUN_AS_NODE` stdio shim 子进程、每次连接都执行 `claude --version`、ACP `without-mcp` 共享失效，并挤占模型上下文窗口。
3. **`home-overlay` 击穿进程池并引发并发写回丢状态。** 为 Codex 与 10 个 ACP 预设开启 `LocalAgentOverlayService` 的 `home-overlay` Skill 挂载会注入随机 UUID 主目录，击穿共享进程池与预热池，并在多会话并发退出时面临丢弃 OAuth Token 或 CLI 状态的风险。
4. **Base Agent 删除/清理级联不完整。** 永久删除与过期清理忽略了兄弟 `local_profile` 行，产生不可恢复的 `enabled: false` 僵尸 Profile；软删除既未暂停兄弟在途 Turn，也未通知运行时关闭存活的 CLI 进程。

## Current behavior and evidence

在 `#31207` 回滚后的 `main`（`d77759eae2`）上：

- `AgentProviderService` 与 `agent_provider_binding` 已支持在不做数据库迁移的情况下由多个 Agent 以 N:1 方式绑定到同一个 `agent_provider` 行。
- `ApiGatewayService`（`src/main/features/apiGateway/ApiGatewayService.ts`）已托管仅监听回环地址的 `internalGateway`（`surface: 'internal'`，`127.0.0.1:0`，独立于 `feature.api_gateway.enabled`），自带内存态 `scopedCredentials` 鉴权及 `onStop()` 优雅停机。当前 `InternalCredentialScope` 仅授权模型代理请求（`POST` 且匹配 `body.model`）。
- `LocalAgentMcpBridgeService`（`src/main/ai/mcp/LocalAgentMcpBridgeService.ts`）为了本地 Agent 的浏览器与脱敏 Lease 单独维护了一套 `legacy: 'stateless'` 的原生 `node:http` 服务。
- `src/main/ai/runtime/acp/stdioHttpMcpShim.ts` 目前只将 stdin 的 `POST` 请求转发到 HTTP，未建立用于接收服务端推送（如 `notifications/tools/list_changed`）的 `GET` SSE 长连接。
- `src/main/ai/runtime/LocalRuntimeDriver.ts`、`LocalConnection.ts`、`AcpConnection.ts`、`CodexSessionHost.ts`、`LocalClaudeConnection.ts` 与 `CursorConnection.ts` 仅支持预设单例本地 Agent。
- 约束本设计的既有规范：[桌面端 Agent 运行时能力](../../implemented/architecture/2026-11-26-desktop-agent-runtime-capabilities.md)（AC43 绑定级模型与浏览器策略）、[Agent 运行时边界归属](../../implemented/simplification/2026-11-05-agent-runtime-boundary-ownership.md) 与 [本地 Agent 定时任务](../../implemented/feature/2026-11-24-local-agent-scheduled-tasks.md)。

## Bounded context and domain model

- **Base Local Singleton**：自动创建的本地 Agent（`type === 'local'` 且 `configuration?.local_profile !== true`），拥有确定性 UUIDv5 ID（或自定义 ACP provider ID）、`LocalAgentIcon` 标识，并拥有 `agent_provider` 生命周期。
- **Custom Local Profile**：用户创建的本地 Agent（`type === 'local'` 且不可变的 `configuration.local_profile: true`），拥有独立 UUIDv4 ID、数据目录（`Data/Agents/<agentId>/memory`）、自定义头像，以及指向 Base 运行时 `agent_provider` 的 N:1 `agent_provider_binding`。
- **Internal Session MCP Gateway**：托管在 `ApiGatewayService (surface: 'internal')` 上的单一有状态 Streamable HTTP MCP 端点（`/v1/internal/mcp/:leaseId`），由内存态 `mcp-session` 作用域令牌鉴权，每个会话最多暴露一个名为 `cherry_studio`（ACP `unique-session-mcp` 共享模式下后缀为 `cherry_studio_<shortHex>`）的 MCP Server。
- **Capability Provider（`SessionMcpCapabilityProvider`）**：`SessionMcpGateway` 内的可组合能力模块。包含 5 个标准 Provider：`BuiltinDomainProvider`、`AutomationProvider`、`RedactionProvider`、`ExternalMcpProvider` 和 `SkillsProvider`。
- **Launch Profile Signature、Gateway Capability Signature 与 Skill Signature**：
  - `launchProfileSignature`：需要重启 CLI 进程的字段（`env_vars`、`instructions`、`SOUL.md`/`USER.md`、`language`、`memoryOverride`）。
  - `gatewayCapabilitySignature`：可通过 MCP 热刷新的字段（持久化的 `agent.knowledgeBaseIds`、活跃 `mcps`）。
  - `skillSignature`：启用的 Skill ID（`mcp-gateway` 运行时在 SSE 活跃时通过动态 `SkillsProvider` 与 `notifications/tools/list_changed` 热刷新；`native-plugin` 运行时如 Claude Code `--plugin-dir` 触发 `'rebuild'`）。`memory/FACT.md` 与 `disabledTools` 不属于任何重启签名。

## Ownership and boundaries

- **`src/main/features/apiGateway/`**：负责 `internal` 回环监听、`InternalCredentialScope` 判别联合（`'model'` 与 `'mcp-session'`）、`authorizeCredentialScope` 隔离、仅在 `surface === 'internal'` 下挂载 `/v1/internal/mcp/:leaseId`，以及在 `ApiGateway.stop()` / `ApiGatewayService.onStop()` 中关闭所有网关会话。
- **`src/main/ai/mcp/gateway/`**：负责 `InternalMcpGatewayRegistry`、`SessionMcpGateway`、`toolNameMapper`（44 字符 wire 预算、SHA-256 截断与展示元数据）、统一 `tools/call` 审批门控（复用 `src/main/ai/toolApproval/mcpApproval.ts`）以及 5 个标准 `SessionMcpCapabilityProvider` 实现。不与 `McpSessionStore` 或外部 `McpServer` 代理路由耦合。
- **`src/shared/ai/tools/cherryToolIdentity.ts` 与 `src/main/utils/builtinToolAdapter.ts`**：负责 `unwrapCherryGatewayToolName` 及内置工具卡片规范化投影。
- **`src/main/data/services/` 与 `src/main/ai/agents/`**：负责 N:1 `agent_provider_binding` 不变量、`local_profile` 不可变性、`AgentGlobalSkillService` 默认启用策略（D1）、Base/Custom 删除/恢复/清理级联（D3）与 `skill-mounts/<sessionHash>` 孤儿巡检清理。
- **`packages/agent-runtime*`**：负责浏览器安全的预设声明（`CliSkillMountCapability`、`supportsSessionMcp`、`supportsTurnEnvVars`、`isolateProjectConfigEnv`）、统一 `RuntimeMcpEndpoint` / wire 名称反归一化与严格 `isRuntimeMcpWireTool`、附带 Skill Prompt 拼接与 `/skill:*` 展开（`commands.ts`）、`FallbackSystemPromptTracker` 与 `SkillMountHost` / `CliSkillMountAdapter` 契约（`./stdio`）、Claude `native-plugin` 适配器（`claudeSkillMountAdapter`）以及 `localClaudeOptions({ isolateProjectConfig, plugins })`。`.` 与 `./cli` 严禁引入任何 `node:*` 导入。
- **`src/main/ai/runtime/`**：负责 `LocalSessionCapabilityHost`、与预设无关的 `SkillMountHost` 原语（路径 containment、会话级快照创建/GC、Windows symlink 回退 `mcp-gateway`）、四协议适配器（Claude Code、Codex、ACP、Cursor）、`stdioHttpMcpShim.ts` SSE 升级、异步签名协调（D2）及启动去重。`src/main/ai/runtime/localAgentSkillMount.ts` 禁止包含 preset ID 映射表或 CLI 私有环境变量硬编码。
- **`src/renderer/`**：负责 `ResourceCreateWizard` 运行时选择、统一 `AgentEditDialog`（含 Base 运行时设置直达入口与 AC43 绑定级模型/`browserControl`）、`useResourceAutoConfigure` 基于元数据的 Skill 过滤、自定义头像渲染与顶栏常驻运行时徽章。
- **无数据库迁移**：不改动 `migrations/`。

## Invariants

- **唯一网关命名空间**：每个会话最多注入一个 Cherry MCP Server（`cherry_studio` 或 `cherry_studio_<shortHex>`）；无任何活跃能力时注入 0 个。
- **严格作用域隔离**：`/v1/internal/mcp/:leaseId` 在 `surface === 'public'` 和公开 OpenAPI 文档中不可达；模型令牌与无作用域内部密钥返回 `403`；`mcp-session` 令牌仅可对其精确 `leaseId` 路径发起 `POST`/`GET`/`DELETE`。
- **零裸前缀审批绕过**：ACP 自动委托仅当 `gatewayLease` 存在、工具类别为 `other` 且归一化工具名严格匹配本会话唯一 `gatewayWireServerName` 时生效。
- **单点审批**：Codex 接收从当前网关 Lease 获取的 `approvedTools`，使每次工具调用仅经由 Cherry 的 `approveLocalLeasedMcpTool` 门控审批一次。
- **工具名长度预算**：网关暴露的 `wireName` 默认不超过 44 字符（`mcp__cherry_studio__` + 44 ≤ 64），在 ACP `unique-session-mcp` 后缀更长时动态收紧预算（确保 `mcp__<wireServerName>__<wireName>` ≤ 64），超长时确定性无冲突 SHA-256 截断，并经由 O(1) 反查保留展示元数据。
- **Base 单例克制默认（D1）**：空白 Base Local Singleton 获得 0 个默认内置域和 0 个默认全局 Skill。Custom Local Profile 默认仅暴露无重叠的 Cherry 专属域（`workspace` 记忆/Cherry 子集、`schedules`、`gen-ui`）及显式启用的能力。
- **不可变 Profile 标记**：`configuration.local_profile: true` 创建后不可变更，自定义 Profile 写入不可修改共享 `agent_provider` 启动配置或凭据。
- **零不可恢复僵尸 Profile（D3）**：存在活跃 Custom Local Profile 时拒绝手动永久删除 Base Local Agent；`purgeExpiredTx` 清理不可重建的自定义 ACP 孤儿 Profile。
- **进程池完整性**：`CodexSessionHost` 将 `skillOverlayLease` 视为独占分支，`AcpConnection` 的 `canClaimWarm` 拒绝 `skillOverlayLease`；不使用 Codex 或 ACP 的 Skill `home-overlay`。

## Lifecycle, failure, and recovery

- **按需启动与空网关优化**：会话无任何活跃 Cherry 能力时，`issueSessionMcpGateway` 直接返回 `undefined`，不拉起内部 HTTP 监听也不签发令牌。
- **取消与释放**：Lease 签发和工具执行均透传 `AbortSignal`。`dispose()` 撤销作用域令牌、清理 Provider 订阅并关闭活跃传输与 SSE 流。
- **停机顺序**：`ApiGatewayService.onStop()` 与 `ApiGateway.stop()` 在关闭 HTTP 监听前先关闭所有内置 MCP 网关会话与 SSE 流，防止应用退出挂起。
- **热更新与降级（D2）**：`disabledTools` 在 `tools/call` 实时拦截；`memory/FACT.md` 修改不触碰 `launchProfileSignature`。`gatewayCapabilitySignature` 变化时，若网关存在活跃 `GET` SSE 订阅者且运行时支持动态刷新，则推送 `notifications/tools/list_changed`；`skillSignature` 变化时在 `mcp-gateway` 运行时通过动态 `SkillsProvider` 与 `configureSkills` 热刷新，在 `native-plugin` 运行时（Claude `--plugin-dir`）或无活跃 SSE 订阅者时保守返回 `'rebuild'`。
- **Shim SSE 生命周期**：`stdioHttpMcpShim.ts` 在 `initialize` 返回 `mcp-session-id` 后建立 `GET` SSE 流并将通知转发到 stdout，stdin 打开期间遇瞬断自动退避重连，stdin EOF/退出时中止流并尽力发送 `DELETE`。
- **Base Agent 软删、恢复与过期清理（D3）**：软删除暂停兄弟活跃 Turn（`target-agent-deleted`）并对每个兄弟触发 `_onAgentUpdated` 以关闭存活 CLI 连接；恢复时补发 `_onAgentUpdated`。存在活跃 Custom Profile 时手动永久删除抛出 `DataApiErrorFactory.invalidOperation`。`purgeExpiredTx` 清理不可重建自定义 ACP Base 的孤儿 Profile，预设 Base 保留重建重连语义。
- **Claude 每会话 Skill 快照**：`skill-mounts/<sessionHash>` 目录在会话删除时清理，并由 `agentOrphanSweep.ts` 兜底巡检。

## Falsifiable assumptions and revisit conditions

- **假设**：保持 `GET` SSE 长连接的本地 CLI 会在收到 `notifications/tools/list_changed` 后刷新工具目录。*重访条件*：若某受支持 CLI 打开了 SSE 却忽略 `list_changed`，为该预设显式增加能力标志以回退到 `'rebuild'`。
- **假设**：44 字符预算足以保留可读的 `<domain>__<tool>` 与 `ext_<slug>__<tool>` 名称，同时使 `mcp__cherry_studio__<wireName>` 在 OpenAI/Anthropic/Gemini API 的 64 字符限制内。*重访条件*：若 ACP `unique-session-mcp` 后缀导致组合名超过 64 字符，则相应收紧 `wireName` 上限。
- **假设**：在 `feature.api_gateway.enabled = false` 时复用 `ApiGatewayService` 的内部回环监听在 macOS、Windows（沿用现有 `internal-gateway-eacces-bind` 重试）和 Linux 上均可靠工作。*重访条件*：若平台防火墙或回环策略拦截内部 MCP 连接，则重新评估传输机制。

## Alternatives considered

- **重新合入多 Lease 无状态 `LocalAgentMcpBridgeService`（`#30670`）。** 已拒绝：它维护了第二套使用 `legacy: 'stateless'` 的 HTTP 服务（每次请求重建 `McpServer`，无法推送 `tools/list_changed`），以无前缀裸名注入 8–15 个端点导致撞名并派生 7–15 个 stdio shim 子进程，同时引入了 ACP 裸前缀审批绕过。
- **继续为 Codex 与 10 个 ACP 预设使用 `LocalAgentOverlayService` 的 `home-overlay` 挂载 Skills（`#30692`）。** 已拒绝：随机 UUID `$CLI_HOME` 会击穿共享与预热进程池，并发退出时按最后写入胜出回写会丢失 OAuth Token 或 CLI 状态；网关 `SkillsProvider` 无需遮蔽或修改用户 CLI 主目录即可提供统一能力。
- **让 Base Local Singleton 默认全开全局 Skills 并注入 7–8 个内置 MCP 域。** 已拒绝：这会导致空白 Base 会话变慢、噪音多、上下文膨胀，并与 CLI 原生文件/搜索/Shell 工具重复。
- **在 `src/main/ai/runtime/localAgentSkillMount.ts` 中硬编码 14 个 CLI 的 Skill 挂载环境变量与 preset ID 分支。** 已拒绝：各 harness 的挂载与隔离细节应归属于 `packages/agent-runtime*`（与 `launchBinding` 同构）；Main 层只实现与预设无关的 `SkillMountHost` 原语。
- **在每次写 `memory/FACT.md` 或切换 `disabledTools` 时强制重启，或假设所有 CLI 都支持 `tools/list_changed`。** 已拒绝：写记忆和实时禁用工具不需要冷重启，而盲目将能力变更从 `reconcile()` 移除会让无 SSE 或静态工具列表的 CLI 长期停留在过期目录。
- **为自定义本地 Profile 新增数据库表或迁移。** 已拒绝：`agent_provider_binding` 已支持 N:1 绑定，复用可避免迁移风险。
- **用户手动永久删除 Base Agent 时静默级联删除活跃 Custom Profile，或在 `purgeExpiredTx` 后将自定义 ACP Profile 留作不可恢复的僵尸。** 已拒绝：手动删除时意外丢数据有损信任，而不可恢复的 `enabled: false` 行会永久污染活跃列表。

## Proposal

在本 Spec 之上分 5 个实现层交付重整后的方案：

1. **内置 Session MCP 网关底座（`feat/internal-session-mcp-gateway`）**：扩展 `InternalCredentialScope` 与 `authorizeCredentialScope`，仅在 `surface === 'internal'` 下挂载 `/v1/internal/mcp/:leaseId`，实现 `InternalMcpGatewayRegistry`、`SessionMcpGateway`、`toolNameMapper` 与 5 个标准 Provider，在 `cherryToolIdentity.ts` 和 `builtinToolAdapter.ts` 中加入 `unwrapCherryGatewayToolName`，并升级 `stdioHttpMcpShim.ts` 支持 `GET` SSE 转发与 `DELETE` 清理。
2. **数据模型、D1 默认 Skill 策略与 D3 生命周期级联（`feat/local-agent-profile-data-v2`）**：复用 N:1 `agent_provider_binding` 与不可变 `configuration.local_profile: true`，统一本地创建/更新字段校验，`AgentGlobalSkillService` 对本地 Agent 默认返回 `false`，补齐软删暂停 Turn 与 `_onAgentUpdated` 级联、恢复通知、永久删除活跃 Profile 拦截与 `purgeExpiredTx` 自定义 ACP 孤儿清理。
3. **包级运行时契约、四协议接线与旧桥接下线（`feat/local-agent-protocol-wiring-v2`）**：将浏览器安全的 `CliSkillMountCapability` / `supportsSessionMcp` / `supportsTurnEnvVars` / `isolateProjectConfigEnv`、`RuntimeMcpEndpoint` / wire 名称反归一化、附带 Skill Prompt 拼接与 `/skill:*` 展开、`FallbackSystemPromptTracker`、`SkillMountHost` / `CliSkillMountAdapter`、Claude `native-plugin` 适配器与 `localClaudeOptions({ isolateProjectConfig, plugins })` 归位至 `packages/agent-runtime*`；保持 `localAgentSkillMount.ts` 完全 preset-blind；引入 `LocalSessionCapabilityHost`，将 Claude Code、Codex、ACP（传入 `includeRedaction: true`）、Cursor 全部接入单一 `cherry_studio` 网关，删除 `matchesInjectedLeaseToolName`，填充 Codex `approvedTools`，补上防御性 `skillOverlayLease` 进程池判断，拆分 `launchProfileSignature` / `gatewayCapabilitySignature` / `skillSignature` 并改为异步文件 stat，去重 `getRawShellEnv()` 与 `warmAgentMcpToolCatalogs()`，空白 Base Claude 跳过 `claude --version`，接入 `skill-mounts/<sessionHash>` 的会话删除（含回收站会话）与孤儿巡检清理，并下线 `LocalAgentMcpBridgeService`。
4. **UI 对齐、AC43 与身份区分（`feat/local-agent-ui-v2`）**：在 `ResourceCreateWizard` 中支持选择本地运行时、基于元数据的 Skill 过滤（移除硬编码文件夹名过滤）、`Auto create` 门控与 18 语言翻译；统一 `AgentEditDialog`，在顶部只读运行时徽章中提供直达 **Agent Services 运行时设置** 的入口、准确的 D1 内置工具计数、AC43 绑定级 `model` 与 `browserControl` 控件以及永久删除拦截的清晰错误提示；Base 单例保留 `LocalAgentIcon`，Custom Profile 渲染自定义头像，侧边栏展开时顶栏常驻本地运行时预设徽章。
5. **参考文档与 Spec 转态（`docs/local-agent-custom-runtime-v2`）**：更新 `docs/dev/references/ai/local-agent-runtime.md`（及其他受影响文档），按需刷新文档索引，并将本三件套迁入 `implemented/` 且附上完整实测证据。

## Compatibility and migration

- **无数据库迁移**：完全复用现有 SQLite 表结构（`agents`、`agent_provider`、`agent_provider_binding`、`agent_skill`、`agent_session_context`）。
- **现有 Base Local Singleton**：保留原有确定性 ID、绑定与原生 CLI 行为。在 D1 下，从未显式启用全局 Cherry Skill 的存量 Base Local Agent 不再静默继承全部全局 Skill；`agent_skill` 中显式启用的 Skill 保持启用。
- **既有 `disabledTools` 与历史消息**：`unwrapCherryGatewayToolName` 保持规范化的 `mcp__<domain>__<tool>` 匹配，兼容已保存的 `disabledTools` 与历史工具卡片。
- **公开 API 网关兼容性**：`feature.api_gateway.enabled = false` 仍是默认值且不影响内置 Session MCP 网关工作；外部 API Key 与公开路由行为保持不变。

## Acceptance criteria

- AC1 — Custom local-runtime Agents persist with bidirectionally immutable `configuration.local_profile: true`, independent UUIDv4 identities, `memory`-provisioned directories, omitted synthetic `permission_mode`, N:1 `agent_provider_binding` inheritance, and unified local capability validation, while rejecting provider launch/credential mutations on custom-profile writes. (verification: unit)
- AC2 — Base Local Agent lifecycle cascades soft delete (pausing sibling live turns and emitting `_onAgentUpdated` to close live CLI connections) and restore (re-emitting `_onAgentUpdated`), rejects user-initiated permanent delete while active Custom Profiles exist with `invalidOperation`, and cleans up orphaned non-recreatable custom ACP profiles during `purgeExpiredTx` while retaining preset Base reconnect semantics. (verification: unit)
- AC3 — `ApiGatewayService (surface: 'internal')` serves `/v1/internal/mcp/:leaseId` strictly for matching `mcp-session` scoped tokens (even with `feature.api_gateway.enabled = false`), rejects model tokens, unscoped keys, and mismatched lease IDs with `403`, never exposes the route on `surface: 'public'` or OpenAPI docs, and closes all active SSE streams cleanly on stop. (verification: unit)
- AC4 — `SessionMcpGateway` aggregates the 5 capability providers under one `cherry_studio` server (returning `undefined` when empty), applies the 44-character SHA-256 truncation map with O(1) dispatch and display metadata lookup, enforces unified `tools/call` approval (Plan, headless, live `disabledTools`, manual approval), and `unwrapCherryGatewayToolName` projects `cherry_studio` and `cherry_studio_<shortHex>` names to canonical built-in UI cards. (verification: unit)
- AC5 — `AgentGlobalSkillService` and `BuiltinDomainProvider` enforce the D1 matrix: blank Base Local Singletons receive 0 default builtin domains and 0 default global skills, while Custom Local Profiles receive only restrained non-overlapping Cherry domains (`workspace` memory/Cherry subset, `schedules`, `gen-ui`) plus explicitly enabled KB/external MCP/skills/browser/redaction capabilities. (verification: unit)
- AC6 — `stdioHttpMcpShim.ts` opens a `GET` SSE stream after `initialize`, forwards `notifications/tools/list_changed` to stdout, and sends best-effort `DELETE` on stdin EOF/exit. (verification: unit)
- AC7 — `LocalSessionCapabilityHost` wires Claude Code, Codex, ACP, and Cursor to the single `cherry_studio` gateway and retires `LocalAgentMcpBridgeService`: ACP deletes `matchesInjectedLeaseToolName` and never auto-allows `files_delete`/`workspace:exec`/`web_search_query` in Ask/Plan mode, blank Base ACP injects 0 MCPs/shims and hits warm/sharing pools, blank Base Claude skips `claude --version`, Codex passes gateway `approvedTools` and treats `skillOverlayLease` as exclusive, ACP `canClaimWarm` rejects `skillOverlayLease`, no Codex/ACP skill `home-overlay` exists, and `skill-mounts/<sessionHash>` is cleaned on session delete and orphan sweep. (verification: unit and Electron)
- AC8 — `reconcile()` uses async file stat, excludes `memory/FACT.md`, `disabledTools`, and ephemeral turn-level `selectedKnowledgeBaseIds` from restart signatures (zero rebuild), pushes `tools/list_changed` without restart when `gatewayCapabilitySignature` (or `skillSignature` on `mcp-gateway` runtimes) changes on an active SSE subscriber, and falls back to `'rebuild'` on `native-plugin` skill changes or missing SSE subscribers; `LocalRuntimeDriver.prepareConnection` deduplicates `getRawShellEnv()` and `warmAgentMcpToolCatalogs()`. (verification: unit and Electron)
- AC9 — The creation wizard supports selecting Local Runtimes with metadata-driven skill filtering (no hardcoded skill folder exclusions), `Auto create` gating, 18-locale translations, and runtime-switch cleanup; `AgentEditDialog` displays a read-only runtime badge with a direct **Agent Services Runtime Settings** link, accurate D1 builtin tool counts, AC43 per-binding independent `model` and `browserControl` controls, and clear error feedback on blocked Base permanent delete. (verification: renderer and Electron)
- AC10 — Base Local Singletons retain `LocalAgentIcon`, Custom Local Profiles render their configured avatars across the app and remote access, and the conversation top bar persistently displays the active Agent selector and local runtime preset badge even when the Agent sidebar is open. (verification: unit, renderer, and Electron)

## Risks

- 部分本地 CLI（或旧版 Codex / ACP adapter）可能不会打开 `GET` SSE 流或响应 `notifications/tools/list_changed`。通过在网关侧追踪活跃 SSE 订阅者，确保 D2 在不支持动态刷新时保守回退为 `'rebuild'`。
- 为满足上游 64 字符上限而截断超过 44 字符的外部 MCP 工具名会隐藏 wire 名称的尾部；会话映射表保留原始 server/tool 展示元数据，确保 UI 卡片与审批弹窗保持可读。
- 外部 MCP 工具执行与内置工具渲染依赖于 `unwrapCherryGatewayToolName` 在 `getAutomationReplToolKind`、`isMetaToolName` 和 `stripCherryBuiltinPrefixes` 之前的准确调用顺序。
- 仅为 Claude Code 保留 `--plugin-dir` 快照挂载引入了一个窄范围的每会话目录路径（`skill-mounts/<sessionHash>`），通过接入会话删除和孤儿巡检清理加以缓解。
