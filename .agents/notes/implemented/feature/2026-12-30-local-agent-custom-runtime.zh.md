# Agent Note：基于内置会话 MCP 网关的自定义本地运行时智能体配置

状态：已实现

[English](2026-12-30-local-agent-custom-runtime.md) | 中文

> **部分替代**：[将本地运行时提升为一等实体并统一本地智能体配置](../architecture/2026-12-31-first-class-local-runtime.md) 已替代下述 Base 本地单例与自定义本地配置拆分（`configuration.local_profile`）、D1 Base 内置域限制以及 D3 Base 删除级联。本记录继续作为单一内置 `SessionMcpGateway`、D2 拆分签名、Claude `--plugin-dir` 技能挂载以及 `AgentGlobalSkillService` 本地技能默认关闭策略的权威归属。

## 问题

本地 CLI 运行时（Claude Code、Codex、ACP 适配器与 Cursor）此前只按预设建模为单个自动创建的单例。创建自定义智能体时用户只能选择内置运行时（`pi-durable`、`claude-code`），无法在本地 CLI 运行时之上叠加 Cherry 的系统提示词、记忆文件、回复语言、环境变量、知识库、技能、MCP 服务器、渠道和定时任务。

早先的实现栈（`#30674`，已由 `#31207` 回滚）暴露出四个必须从设计上根除的结构缺陷：

1. **权限绕过与命名冲突。** 以裸名（`files`、`workspace`、`web_search` 等）桥接内置 MCP 域会与用户配置的 MCP 服务器冲突，`AcpConnection` 中的宽松前缀匹配还会自动放行名称恰好以这些前缀开头的第三方或原生 `other` 工具调用。
2. **Base 单例默认能力与技能膨胀。** 未区分 Base 本地单例与自定义本地配置且默认向本地智能体开启全部全局技能，导致空白 Base 会话启动 7–8 个 `ELECTRON_RUN_AS_NODE` stdio shim 子进程、每次连接都执行 `claude --version`、丢失 ACP `without-mcp` 共享并撑爆模型上下文。
3. **`home-overlay` 池污染与并发回写丢失。** 为 Codex 与 10 个 ACP 预设开启 `LocalAgentOverlayService` 的 `home-overlay` 技能挂载，随机 UUID 主目录破坏了共享池与预热池，并在并发退出时存在 OAuth 令牌与 CLI 状态丢失风险。
4. **Base 智能体删除/清理级联不完整。** 永久删除与回收站过期清理忽略了兄弟 `local_profile` 行，留下无法恢复的 `enabled: false` 僵尸配置；软删除也未暂停兄弟活跃回合或通知运行时关闭活跃 CLI 连接。

## 限界上下文与领域模型

- **Base 本地单例（Base Local Singleton）**：按预设或自定义 ACP 后端自动创建的本地智能体（`type === 'local'`、`configuration?.local_profile !== true`），预设运行时使用确定性 UUIDv5 ID，自定义 ACP 运行时使用独立 UUIDv4 智能体 ID 并通过 `agent_provider_binding` 关联其 `agent_provider`，保留 `LocalAgentIcon` 图标身份与所属 `agent_provider` 生命周期。
- **自定义本地配置（Custom Local Profile）**：用户创建的本地智能体（`type === 'local'`、不可变的 `configuration.local_profile: true`），拥有独立 UUIDv4 ID、数据目录（`Data/Agents/<agentId>/memory`）、自定义头像，以及指向 Base 运行时 `agent_provider` 的 N:1 `agent_provider_binding`。
- **内置会话 MCP 网关（Internal Session MCP Gateway）**：托管在 `ApiGatewayService (surface: 'internal')` 上的单一有状态 Streamable HTTP MCP 端点（`/v1/internal/mcp/:leaseId`），使用内存态 `mcp-session` 作用域令牌鉴权，每个会话最多暴露一个名为 `cherry_studio`（ACP `unique-session-mcp` 共享模式下带 `cherry_studio_<shortHex>` 后缀）的 MCP 服务器。
- **能力提供方（`SessionMcpCapabilityProvider`）**：`SessionMcpGateway` 内部的可组合能力模块，包含 6 个标准实现：`BuiltinDomainProvider`、`AutomationProvider`、`RedactionProvider`、`ExternalMcpProvider`、`RemoteMcpSkillsProvider`、`SkillsProvider`。
- **拆分签名**：
  - `launchProfileSignature`：需要重启 CLI 进程的字段（`env_vars`、`instructions`、`language`、`memoryOverride`）。
  - `gatewayCapabilitySignature`：支持在线 MCP 刷新的持久化知识库/MCP 字段（`agent.knowledgeBaseIds`、活跃 `mcps`）。
  - `skillSignature`：已启用 Skill ID（`mcp-gateway` 运行时在 `hasSkillBridge` 启用且存在活跃网关 SSE 订阅者时通过动态 `SkillsProvider` 与 `notifications/tools/list_changed` 热刷新，并通过持久化的 `injectedSkillsHash` 按回合注入 `<attached_skills>` 而非写入 `systemPrompt`；无 SSE 订阅者或 `native-plugin` 运行时如 Claude Code `--plugin-dir` 返回 `'rebuild'`）。`SOUL.md`、`USER.md`、`memory/FACT.md`、`disabledTools` 与临时回合级 KB 选择均不进入三类重启签名，但当临时回合级 KB 选择需要为无网关连接获取网关，或在无活跃 SSE 时首次暴露尚未声明的 `kb_*` 工具时，仍会返回 `'rebuild'`。

## 归属与边界

- **`src/main/features/apiGateway/`**：负责 `internal` 回环监听器、`InternalCredentialScope` 区分（`'model'` 与 `'mcp-session'`）、`authorizeCredentialScope` 隔离、仅在 `surface === 'internal'` 挂载 `/v1/internal/mcp/:leaseId`、`onInit()` 重开注册表及 `onStop()` 先关会话后停监听。
- **`src/main/ai/mcp/gateway/`**：负责 `InternalMcpGatewayRegistry`、`SessionMcpGateway`、`toolNameMapper`（44 字符线路预算 + SHA-256 截断 + 显示元数据）、统一 `tools/call` 审批门禁（复用 `src/main/ai/toolApproval/mcpApproval.ts`）以及 5 个标准 `SessionMcpCapabilityProvider`。
- **`src/shared/ai/tools/cherryToolIdentity.ts` 与 `src/main/utils/builtinToolAdapter.ts`**：负责 `unwrapCherryGatewayToolName` 及内置工具卡片规范化投影。
- **`src/main/data/services/` 与 `src/main/ai/agents/`**：负责 N:1 `agent_provider_binding` 不变式、`local_profile` 不可变性、`AgentGlobalSkillService` 默认启用策略（D1）、Base/Custom 删除/恢复/清理级联（D3）以及 `skill-mounts/<sessionHash>` 删除与孤儿清扫。
- **`packages/agent-runtime*`**：负责浏览器安全的预设声明（`skillMount`、`mcpToolDiscovery`、`supportsSessionMcp`、`supportsTurnEnvVars`、`isolateProjectConfigEnv`）、`RuntimeMcpEndpoint` / 严格 wire 名称匹配与反归一化、附带 Skill Prompt 拼接与 `/skill:*` 展开（`commands.ts`）、`FallbackSystemPromptTracker` 与 `SkillMountHost` / `CliSkillMountAdapter`（`./stdio`）、Claude `claudeSkillMountAdapter` 以及 `localClaudeOptions({ isolateProjectConfig, plugins })`。`.` 与 `./cli` 未新增任何 `node:*` 导入。
- **`src/main/ai/runtime/`**：负责 `LocalSessionCapabilityHost`、与预设无关的 `SkillMountHost` 原语（复用 `agentDataDirectory.ts` 的 `unlinkNestedSymlinks`）、四协议适配器（Claude Code、Codex、带 `includeRedaction: true` 的 ACP、Cursor）、`stdioHttpMcpShim.ts` SSE 升级、异步签名协调（D2）与启动去重。
- **`src/renderer/`**：负责 `ResourceCreateWizard` 运行时选择、`AgentEditDialog` 统一编辑（含 **运行时设置** 按钮与 AC43 独立 per-binding `model` / `browserControl` 控件）、`useResourceAutoConfigure` 元数据驱动技能过滤、D1 内置工具计数、自定义头像渲染与顶栏常驻运行时徽章。
- **无数据库迁移**：`migrations/` 保持不变。

## 不变式

- **独占网关命名空间**：每个会话最多注入一个 Cherry MCP 服务器（`cherry_studio` 或 `cherry_studio_<shortHex>`），无活跃能力时不注入任何 MCP 服务器。
- **严格作用域隔离**：`/v1/internal/mcp/:leaseId` 不会出现在 `surface === 'public'` 或 OpenAPI 文档中；模型令牌与无作用域内部密钥返回 `403`；`mcp-session` 令牌仅能访问其精确匹配的 `leaseId` 路径上的 `POST`/`GET`/`DELETE`。
- **零裸前缀审批绕过**：ACP 自动委派（`isCherryGatewayWireTool`）仅在 `capabilityHost.hasGateway` 为真、工具类型为 `other`，且归一化工具名严格匹配当前会话 `gatewayWireServerName` 的 `mcp__<wire>__`、`mcp_<wire>.` 或 `<wire>:` 前缀时生效。
- **单门禁审批**：Codex 从活跃网关租约读取 `approvedTools`，使每次工具调用仅经过 Cherry 的 `approveLocalLeasedMcpTool` 门禁一次，并在平铺模式下 SSE 热刷新引入启动时未放行的新工具时触发 `'rebuild'`。
- **按需元工具、Codemode 与双向问询**：`SessionMcpGateway` 为核心工具标注 `_meta['anthropic/alwaysLoad']` 与 `_meta['antigravity/alwaysLoad']`，并通过 `resolveGatewayCapabilityTier` 依据各运行时预设声明的 `mcpToolDiscovery` 能力决定暴露层级（声明 `nativeCodemode: true` 如 OpenCode 时为 `'flat'`，避免 Code Mode 套娃；声明 `nativeToolSearch: true` 如 Claude Code 与 Qwen Code 且未禁用时为 `'native-ts'`；其余运行时为 `'on-demand'`）；在 `on-demand` 运行时且工具数超过 10 时自动折叠为 `tool_search`（基于 `@earendil-works/pi-codemode` Okapi BM25 与 TypeScript 紧凑签名）、`tool_invoke` 与 `codemode`（QuickJS WASM 沙箱，内置发现全局函数、按会话隔离的 `store()`/`load()` 与可暂停的 `GatewayCallWaitTimer`），`tool_invoke` 与 `codemode` 嵌套调用均重入同一审批门禁；同时转发带 `[<serverName>] ` 防伪前缀的双向 `elicitation/create`（等待用户输入期间暂停 `GatewayCallWaitTimer`）及现代 `input_required` 续传。
- **线路工具名预算**：网关暴露的 `wireName` 默认不超过 44 字符（`mcp__cherry_studio__` + 44 ≤ 64），在 ACP `unique-session-mcp` 后缀更长时自动收紧预算（确保 `mcp__<wireServerName>__<wireName>` ≤ 64），通过确定性无冲突 SHA-256 截断与 O(1) 反向查询保留原始显示元数据。
- **Base 单例克制（D1）**：空白 Base 本地单例默认获得 0 个内置域（仅在绑定/选中时挂载 `knowledge`）与 0 个默认全局技能；自定义本地配置默认仅获得不与原生 CLI 重叠的 Cherry 域（`workspace` 记忆/Cherry 子集、`schedules`、非 headless 的 `gen-ui`）及显式启用的能力。
- **不可变配置标记**：`configuration.local_profile: true` 创建后不可切换，且自定义配置写入不能修改共享的 `agent_provider` 启动配置或凭据。
- **无不可恢复僵尸配置（D3）**：当仍存在活跃自定义配置时，拒绝用户手动永久删除 Base 本地智能体；`purgeExpiredTx` 级联清理不可重建的自定义 ACP 孤儿配置。
- **池完整性**：Codex 与 ACP 不存在任何技能 `home-overlay`，共享池与预热池隔离不变式得到保留。

## 生命周期、故障与恢复

- **按需启动与空能力优化**：会话没有活跃 Cherry 能力时，`issueSessionMcpGateway` 返回 `undefined`，不启动内部 HTTP 监听也不签发凭据。
- **中止与销毁**：租约签发与工具执行均遵循 `AbortSignal`；`dispose()` 吊销作用域凭据、清理订阅并关闭传输与 SSE 流。
- **关闭顺序**：`ApiGatewayService.onStop()` 与 `ApiGateway.stop()` 会先关闭所有内部 MCP 网关会话与 SSE 流，再停止 HTTP 监听器，避免应用退出挂起。
- **热更新与回退（D2）**：`disabledTools` 在 `tools/call` 实时拦截；`SOUL.md`、`USER.md`、`memory/FACT.md` 与临时回合级 KB 选择不进入重启签名。临时回合级 KB 选择在已存在网关且 `kb_*` 工具已声明或可通过活跃 SSE 热刷新时原地更新租约，但在需要获取缺失网关或无活跃 SSE 时首次暴露 `kb_*` 工具时返回 `'rebuild'`。`gatewayCapabilitySignature` 变更时，若 `capabilityHost.hasGateway && capabilityHost.canHotReloadTools()`（存在活跃 `GET` SSE 或现代 `POST subscriptions/listen` 订阅者），推送 `notifications/tools/list_changed`，否则保守回退 `'rebuild'`。`skillSignature` 变更在 `mcp-gateway` 运行时上仅当 `hasSkillBridge` 已成立且存在活跃网关 SSE 订阅者时动态刷新；首次挂载技能（`0 -> >=1`）、无 SSE 订阅者或 `native-plugin` 运行时（Claude `--plugin-dir`）均触发 `'rebuild'`。
- **Shim SSE 生命周期**：`stdioHttpMcpShim.ts` 在 `initialize` 返回 `mcp-session-id` 后建立 `GET` SSE 流，将通知转发至 stdout，在 stdin 保持打开期间遇瞬时断线退避重连，并在 stdin EOF/退出时中止并尽力发送 `DELETE`。
- **Base 智能体软删除、恢复与清理（D3）**：软删除会暂停兄弟活跃回合（`target-agent-deleted`）并对每个兄弟触发 `_onAgentUpdated` 以关闭活跃 CLI 连接；恢复时重新触发 `_onAgentUpdated`。手动永久删除在存在活跃自定义配置时抛出 `DataApiErrorFactory.invalidOperation`。`purgeExpiredTx` 清理不可重建的自定义 ACP Base 的孤儿配置，同时保留预设 Base 重建后重连语义。
- **Claude 会话级技能挂载**：`AgentLifecycleService.ts` 在永久删除会话时删除 `skill-mounts/<sessionHash>`，`agentOrphanSweep.ts` 负责清扫孤儿目录。

## 可证伪假设与重访条件

- **假设**：保持 `GET` SSE 流打开的本地 CLI 会在收到 `notifications/tools/list_changed` 后刷新工具目录。*若出现反例*（某 CLI 打开 SSE 却忽略 `list_changed`），则为该预设增加显式能力标记以触发 `'rebuild'`。
- **假设**：44 字符足以保留可读的 `<domain>__<tool>` 与 `ext_<slug>__<tool>` 名称，同时确保 `mcp__cherry_studio__<wireName>` ≤ 64 字符。*若出现反例*（ACP `unique-session-mcp` 后缀经常使组合名超过 64 字符），则收紧 `wireName` 上限。
- **假设**：即使 `feature.api_gateway.enabled = false`，复用 `ApiGatewayService` 的内部回环监听器在 macOS、Windows（沿用现有 `internal-gateway-eacces-bind` 重试）与 Linux 上均可靠。*若出现反例*（平台防火墙/回环策略拦截），再评估替代传输。

## 备选方案

- **重新合入多租约无状态 `LocalAgentMcpBridgeService`（`#30670`）。** 已否决：它维护了第二个 `legacy: 'stateless'` HTTP 服务器（无法发送 `tools/list_changed`），注入 8–15 个裸名端点容易与用户 MCP 配置冲突并启动 7–15 个 stdio shim 子进程，同时导致了 ACP 裸前缀审批绕过。
- **为 Codex 与 10 个 ACP 预设保留 `LocalAgentOverlayService` `home-overlay` 技能挂载（`#30692`）。** 已否决：随机 UUID `$CLI_HOME` 会破坏共享与预热进程池，并发退出可能通过后写覆盖丢弃 OAuth 令牌或 CLI 状态；网关 `SkillsProvider` 能在不改动用户 CLI 主目录的前提下提供一致访问。
- **向 Base 本地单例默认开启全部全局技能与 7–8 个 Cherry 内置 MCP 域。** 已否决：空白 Base 会话会变慢、噪声大并浪费上下文，同时重复原生 CLI 工具。
- **为自定义本地配置新增数据库表或迁移。** 已否决：`agent_provider_binding` 已原生支持 N:1 绑定，无需承担迁移风险。
- **手动永久删除 Base 智能体时静默连带删除活跃自定义配置，或在 `purgeExpiredTx` 后留下不可恢复的自定义 ACP 僵尸配置。** 已否决：前者会造成意外数据丢失，后者会永久污染活跃列表。

## 决策

在 Spec 分支之上以零数据库迁移的 5 层栈实现自定义本地运行时智能体配置：

1. **内置会话 MCP 网关（`feat/internal-session-mcp-gateway`）**：扩展 `InternalCredentialScope` 与 `authorizeCredentialScope`，仅在 `surface === 'internal'` 挂载 `/v1/internal/mcp/:leaseId`，实现 `InternalMcpGatewayRegistry`、`SessionMcpGateway`、`toolNameMapper` 与 5 个标准提供方，在 `cherryToolIdentity.ts` 与 `builtinToolAdapter.ts` 添加 `unwrapCherryGatewayToolName`，并升级 `stdioHttpMcpShim.ts` 支持 `GET` SSE 转发与尽力 `DELETE` 清理。
2. **数据模型、D1 技能默认策略与 D3 级联（`feat/local-agent-profile-data-v2`）**：复用 N:1 `agent_provider_binding` 与不可变 `configuration.local_profile: true`，统一本地创建/更新校验，令 `AgentGlobalSkillService` 对本地智能体默认返回 `false`，并补齐软删除暂停+通知、恢复通知、手动永久删除保护与 `purgeExpiredTx` 自定义 ACP 孤儿清理。
3. **四协议接线与旧桥接退场（`feat/local-agent-protocol-wiring-v2`）**：引入 `LocalSessionCapabilityHost`，将 Claude Code、Codex、ACP、Cursor 全部接入单一 `cherry_studio` 网关并透传 `isHostBrowserControlReadOnly`，用严格 `isCherryGatewayWireTool` 取代 `isInjectedAcpAutomationTool`，向 Codex 传入 `approvedTools`，在工具投影前还原 `unique-session-mcp` 前缀，持久化回退 `<agent_instructions>` 哈希到 `agent_session_context`，拆分异步 `launchProfileSignature` / `gatewayCapabilitySignature`（移除 `launchProfileSignature` 中的 `needsGateway`），在四协议的 `send` 与 `steer` 中统一展开技能提示词，在永久删除会话与孤儿清扫时清理 `skill-mounts/<sessionHash>`，并彻底删除 `LocalAgentMcpBridgeService` 及其关联文件。
4. **UI 对齐、AC43 与身份区分（`feat/local-agent-ui-v2`）**：在 `ResourceCreateWizard` 中支持本地运行时选择、元数据驱动技能过滤（`filterWizardSkillsForAgent`）、`Auto create` 门控、本地智能体不锁死内置技能（`lockBuiltin={false}`）与 18 语种翻译；统一 `AgentEditDialog`，提供只读运行时徽章、直达 **运行时设置** 按钮、D1 内置工具计数（`isCustomProfile`）及 AC43 独立 per-binding `model` 与 `browserControl` 控件；Base 单例保留 `LocalAgentIcon`，自定义配置渲染各自头像，顶栏常驻显示当前运行时预设徽章。
5. **参考文档与 Spec 状态流转（`docs/local-agent-custom-runtime-v2`）**：更新 `docs/dev/references/ai/local-agent-runtime.md` 并将本三件套迁入 `implemented/`。

## 后果

- Base 本地单例保持精简：默认 0 个内置域、0 个默认全局技能、无多余 MCP shim 子进程。
- 自定义本地配置共享所属 Base 运行时的安装与认证凭据，同时拥有独立的身份、记忆、工具、技能、知识库/MCP 绑定以及独立的 `model` / `browserControl` 覆盖。
- 全部本地会话 MCP 能力均经过单一鉴权回环端点 `cherry_studio`，具备统一审批、实时 `disabledTools` 拦截与 SSE `tools/list_changed` 热刷新（无 SSE 订阅者时保守回退 `'rebuild'`）。
- 现有未显式开启全局 Cherry 技能的 Base 本地智能体在 D1 下不再静默继承全部全局技能；`agent_skill` 中显式启用的行保持有效。
- `LocalAgentMcpBridgeService`、`localAgentBrowserBridge` 与 `localAgentMcpLease` 已被彻底移除。

## 验证

- AC1 — `AgentService.customLocal.test.ts`、`AgentService.test.ts`、`LocalAgent.test.ts`、`agentDataDirectory.test.ts`、`createAgent.test.ts`（基于生产迁移的真实 SQLite）验证了 `local_profile: true` 不可变性、N:1 绑定、`memory` 目录初始化、统一校验及拒绝篡改共享 provider。
- AC2 — `AgentService.customLocal.test.ts` 验证了 D3 软删除暂停回合 + `_onAgentUpdated` 级联、恢复通知、手动永久删除 `invalidOperation` 拦截以及 `purgeExpiredTx` 自定义 ACP 孤儿清理（同时保留预设 Base 重建重连语义）。
- AC3 — `internalMcpGateway.test.ts`、`ApiGatewayService.test.ts`、`auth.test.ts`、`serverShutdown.test.ts` 验证了 `surface === 'internal'` 隔离、错误作用域/令牌返回 `403`、独立于 `feature.api_gateway.enabled` 及关机时先关 SSE 再停监听。
- AC4 — `toolNameMapper.test.ts`、`SessionMcpGateway.test.ts`、`providers.test.ts`、`cherryToolIdentity.test.ts`、`builtinToolAdapter.test.ts`、`mcp-contract-boundary.test.ts` 验证了单一 `cherry_studio` 聚合、44 字符 SHA-256 截断、统一 `tools/call` 审批门禁与工具卡片规范化还原。
- AC5 — `providers.test.ts`（`BuiltinDomainProvider`）与 `AgentService.customLocal.test.ts`（`AgentGlobalSkillService`）验证了 D1 下 Base 单例 0 域/0 默认技能克制与自定义本地配置的克制 Cherry 默认域。
- AC6 — `stdioHttpMcpShim.test.ts` 验证了 `initialize` 后打开 `GET` SSE 流、转发 `notifications/tools/list_changed`、断线退避重连及 stdin EOF 时尽力发送 `DELETE`。
- AC7 — `connections.test.ts`、`AcpConnection.customProfile.test.ts`、`CodexSessionHost.test.ts`、`codexSubagent.test.ts`、`ClaudeConnection.test.ts`、`LocalClaudeConnection.test.ts`、`CursorConnection.test.ts`、`localAgentSkillMount.test.ts`、`packages/agent-runtime/tests/customRuntimeContracts.test.ts`、`packages/agent-runtime-claude-code/tests/skillMount.test.ts` 与 `packages/agent-runtime-codex/tests/session.test.ts` 验证了四协议单一 `cherry_studio` 接线（ACP 含 `includeRedaction: true`）、包级 `SkillMountAdapter` / `localClaudeOptions` / `RuntimeMcpEndpoint` / `FallbackSystemPromptTracker` 契约、P0-1 严格 `isCherryGatewayWireTool`、`normalizeGatewayWireToolName`、回退系统提示词哈希持久化、Codex `approvedTools`、仅 Claude 使用 `--plugin-dir` 技能挂载及 `skill-mounts/<sessionHash>` 删除（含回收站会话）与清扫。
- AC8 — `localProfileSignature.test.ts` 验证了排除 `SOUL.md`、`USER.md`、`memory/FACT.md`、`disabledTools` 与临时回合级 KB 选择、带活跃浏览器控制网关的 Base 智能体不误重建、`mcp-gateway` 运行时 SSE 活跃时 `skillSignature` 动态刷新、Claude `native-plugin` 在 `skillSignature` 变更时重建与无 SSE 订阅者时回退 `'rebuild'`。
- AC9 — `BuiltinToolsField.test.tsx`、`ResourceCreateWizard.test.tsx`、`BasicInfoStep.test.tsx`、`CapabilityStep.test.tsx`、`EditDialogs.test.tsx`、`ResourceEditDialogHost.test.tsx`、`useResourceAutoConfigure.test.ts` 以及 `pnpm i18n:check`（18 语种 172,061 条翻译）验证了向导运行时选择、元数据驱动技能过滤、本地不锁死内置技能、D1 工具计数、**运行时设置** 按钮及 AC43 独立 `model` / `browserControl` 控件。
- AC10 — `localAgentAvatars.test.ts`、`resourceEntityIcon.test.tsx`、`AgentChatWorkspaceIdentity.test.tsx` 与 `LocalAgentDirectory.test.tsx` 验证了 Base 保留 `LocalAgentIcon`、自定义配置渲染专属头像、自定义 ACP 归属解析及顶栏常驻运行时预设徽章。
- 实机 Electron 验证（macOS `CherryStudioDev`）— 覆盖全部 6 个验证区域（真实 OpenCode 与 Claude Code 运行时）：Base `OpenCode`（0 MCP、0 KB、0 默认技能）；创建向导运行时切换、D1 默认（0/13 技能开启）、自动创建、编辑弹窗 **运行时设置** 跳转及 AC43 独立 `model`/`browserControl` 覆盖；OpenCode 通过单一 `cherry_studio` 网关调用定时任务、ACP 专属 `redaction_status`、已挂载 `find-skills`、工作区记忆与 `@cherry/fetch`（日志 token 泄露数为 0）；D2 零重启（`opencode acp` PID 保持不变，`ACP handshake completed` 计数为 `1`）下的 `disabledTools` 实时拦截（`"The mcp__app__redaction_status tool is disabled for this agent."`）、`FACT.md` 读取及中途挂载技能（`find-skills`、`office-transform`）的 SSE `tools/list_changed` 热刷新；D3 软删除级联（`enabled: true -> false`）、活跃及已软删 Base 的手动永久删除拦截、恢复（`enabled: false -> true`）、Claude `--plugin-dir` 磁盘 `skill-mounts/<sessionHash>` 挂载及垃圾箱永久删除清理（F4）；以及 `feature.api_gateway.enabled = false` 时经内部回环监听器 14 秒完成网关工具调用。
