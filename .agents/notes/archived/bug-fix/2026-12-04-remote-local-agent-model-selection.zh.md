# Agent Note: 远程新建桌面端本地智能体会话支持模型选择

Status: implemented

[English](2026-12-04-remote-local-agent-model-selection.md) | 中文

## Problem

远程接口 `agent.models.list` 原先仅查询 `user_model` 且将 `AGENT_RUNTIME_CAPABILITIES.local.isModelCompatible` 固定为 `false`，导致移动端在本地智能体下始终拿到空模型列表，只能跟随智能体默认配置。此外，`agent_session.model` 带有指向 `user_model(id)` 的外键约束，既无法存放本地智能体的原生模型 ID，也不能在不改动共享 `agent_provider_binding.model` 的前提下为单条会话隔离保存 Cherry Gateway 模型。

## Decision

- 保持远程通信协议不变。本地原生模型通过 `local-agent:<providerId>` 命名空间下发（`isGatewayRoutableModel` 会拒绝包含 `:` 的提供商 ID，从而保证互不冲突）；仅对具备启动绑定、独立网关端点配置或默认 profile 的 `deepseek-harness` 预设额外暴露可用的 Cherry Gateway 模型，仍保留其真实提供商 ID。并在 `agent.agents.list` 中同步透出 `PreferenceService` 内受管 `deepseek-harness` 的网关默认配置。
- 当 ACP 智能体仅返回 `current-only`、空列表或探测失败时，在 `agent.models.list` 中隐藏原生可选项以保留“跟随智能体模型”行为；探测结果在搜索和分页间保留 30 秒 TTL 缓存。
- 在 `agent.sessions.create` 时对原生模型绕过列表缓存重新探测（若绕过缓存探测失败则驱逐过期缓存项；对 Cherry Cloud 模型刷新权益状态），并在 SQLite 写事务内校验绑定仍启用且 `providerId` 与 `providerCatalogFingerprint` 未变化；过期或不兼容选择返回 `MODEL_UNAVAILABLE`，通过后将选择原子持久化到 `agent_session.local_model`，不改写 `agent_provider_binding.model`。
- 在交互式启动路径优先读取 `agent_session.local_model`，而在 `headless: true` 时统一回退到智能体默认绑定（覆盖启动参数、`{{model_name}}` 提示词变量解析、reconcile 与 `localContext` 准入，确保无界面投递一致）。通过 `LocalLaunchTarget.sessionModelOverride` 区分“跟随智能体”与“会话级覆盖”，从而保留 DeepSeek Harness 跟随直连模型的密钥轮换刷新能力，并让 ACP 恢复在 CLI 上报冲突的 `activeModel` 时仍恢复显式会话选择；会话级 DeepSeek Harness 网关 patch 会清理历史模型列表（`replaceRouteModels: true`、`includeCatalog: false`）且不开启 `modelSwitch`，同时由 `AcpConnection.selectModel` 校验 `authorizedGatewayModel`。
- 在 SQLite 写事务内清理失效的 `agent_session.local_model` 选择：当被引用的 Cherry 模型或提供商被删除/对账移除时（`ModelService`、`ProviderService`）通过 `clearSessionsUsingLocalModelsTx` 清空并通知相关会话；当 `AgentService.updateAgent` 修改 `presetId` 或 `executableOverride` 时清空对应会话的 `local_model`，在 `deepseek-harness` 失去托管网关能力时清空 `'cherry'` 选择，在 `args`/`env` 变更生成新 `providerId` 时清空 `'native'` 选择；同时拒绝在 `local` 会话上通过 `agentSessionService.update` 设置 `model`，并在将孤立会话改派给 `local` 智能体时清空 `model`。`RemoteAccessService` 在停止与销毁时清理本地模型探测缓存。

## Alternatives considered

- 将本地智能体模型写入 `user_model` 或移除 `agent_session.model` 的外键。由于原生模型列表属于随本地 CLI 与账号动态变化的运行时目录，而非固定提供商配置行，故放弃。
- 在会话启动时改写 `agent_provider_binding.model` 或全局 DeepSeek Harness 偏好设置。这会导致并发或后续会话互相覆盖模型选择，故放弃。

## Consequences

- 现有移动端无需协议升级或发版即可在新建桌面端本地智能体会话时选择原生模型或 Cherry Gateway 模型。
- 既有的 `agent_session` 记录默认保持 `local_model` 为空并继续跟随父智能体绑定；将会话改派给其他智能体时会清空 `local_model`。

## Verification

- Regression — `pnpm test:main src/main/services/remoteAccess/__tests__/agent.test.ts`：覆盖全部本地智能体预设的 Gateway 能力矩阵、Codex TOML 字面量过滤、ACP `current-only` 与空/失败探测抑制、`deepseek-harness` 合成路由过滤、TTL 缓存复用、建会话即时重验与 `bypassCache` 失败缓存驱逐、TOCTOU 指纹并发拒绝、幂等重放与默认配置隔离。
- Regression — `pnpm test:main src/main/ai/agentSession/__tests__/AgentSessionRuntimeService.workspace.test.ts src/main/data/services/__tests__/AgentSessionService.test.ts src/main/data/services/__tests__/ModelService.test.ts src/main/data/services/__tests__/ProviderService.delete.test.ts`：覆盖按会话解析 `localModel`、修改智能体默认模型后 `localBindingMatches` 稳定性、分叉保留、重绑定/改派清空、孤立会话 `model` 清理与模型/提供商删除清理。
- Regression — `pnpm test:main src/main/ai/runtime/__tests__/connections.test.ts src/main/ai/runtime/claudeCode/__tests__/LocalClaudeConnection.test.ts src/main/ai/runtime/cursor/__tests__/CursorConnection.test.ts src/main/services/deepSeekHarness/__tests__/DeepSeekHarnessService.test.ts`：覆盖 Codex、Claude Code、Cursor、ACP 及会话级 DeepSeek Harness（单模型网关覆盖与 `authorizedGatewayModel` 切换拒绝）在首轮与恢复路径下的模型下发。
- Regression — `pnpm db:migrations:check` 与 `pnpm test:main src/main/data/db/__tests__/agentSessionTreeConstraints.test.ts src/main/data/db/__tests__/applyMigrations.populated.test.ts`：验证 SQLite 迁移 `0051_slim_blade.sql` 及带历史数据的升级兼容性。
