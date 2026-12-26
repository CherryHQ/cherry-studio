# Agent Note: 本地运行时 ACP 边界封装

Status: implemented

[English](2026-12-07-local-runtime-acp-encapsulation.md) | 中文

## Problem

在本次重构之前，ACP 协议细节从 `src/main/ai/runtime/acp/` 泄漏到了共享层、Main 编排层、远程访问投影与 Renderer UI 组件中：

1. **按协议名硬分支与 Renderer 直连 harness 包**：[AgentChat](../../../../src/renderer/pages/agents/AgentChat.tsx)、[AgentComposer](../../../../src/renderer/components/composer/variants/AgentComposer.tsx)、[LocalAgentModelControl](../../../../src/renderer/components/composer/variants/agent/LocalAgentModelControl.tsx)、[LocalAgentDirectory](../../../../src/renderer/pages/localAgents/components/LocalAgentDirectory.tsx) 与 [AgentSessionRuntimeService](../../../../src/main/ai/agentSession/AgentSessionRuntimeService.ts) 直接判断 `protocol === 'acp'`（或 `=== 'acp' || === 'cursor'`），而非读取声明式能力位；Renderer 还直接导入 `@cherrystudio/agent-runtime-*-acp` 包并硬编码 `presetId === 'antigravity-acp'`。
2. **权限策略与认证分流外泄**：[localAgent](../../../../src/shared/ai/localAgent.ts) 暴露了 `ACP_HOST_PERMISSION_MODE_ID`、`ACP_NATIVE_PLAN_VALUE`、`ACP_LAUNCH_BYPASS_VALUE` 等 ACP 哨兵常量，导致 [AgentSessionRuntimeService](../../../../src/main/ai/agentSession/AgentSessionRuntimeService.ts)、[permissionModeTool](../../../../src/renderer/components/composer/tools/definitions/permissionModeTool.tsx) 和 [localAgentLabels](../../../../src/renderer/utils/agent/localAgentLabels.ts) 耦合进 ACP 双控策略；[LocalAgentAuthService](../../../../src/main/services/localRuntime/LocalAgentAuthService.ts)、[localAgentCli](../../../../src/main/services/localRuntime/localAgentCli.ts)、[ai IPC schema](../../../../src/shared/ipc/schemas/ai.ts) 与 [LocalAgentLogin](../../../../src/renderer/pages/localAgents/components/LocalAgentLogin.tsx) 同样存在 `protocol === 'acp'`、`acpMethodId` 和 `'acp' | 'cli'` 双轨。
3. **线协议工具包装透传全链路**：[AcpConnection](../../../../src/main/ai/runtime/acp/AcpConnection.ts) 将未知 ACP 工具包装为 `toolName: "ACP: ..."` 与 `input: { localAcpTool }`，迫使 [messageProjection](../../../../src/shared/ai/messageProjection.ts)、[interactionProjection](../../../../src/main/services/remoteAccess/interactionProjection.ts)、[agentQueries](../../../../src/main/services/remoteAccess/agentQueries.ts) 及 Renderer 工具卡片/布局/产物统计文件手动拆包 `localAcpTool` 并剥离 `'ACP: '` 前缀。
4. **持久化消息 part 直接使用协议名**：[uiParts](../../../../src/shared/data/types/uiParts.ts) 在持久化消息联合类型和 Renderer 分发中直接暴露 `data-acp-content` 与 `data-acp-session-message`。

缺少统一边界封装会导致每接入一种本地运行时或新能力都复制 `acp` 特判。本文档与 [桌面 Agent 的运行能力](../../implemented/architecture/2026-11-26-desktop-agent-runtime-capabilities.md)、[ACP v1.35 完整性](2026-12-05-acp-v1-completeness.md) 以及 [ACP 远程工具标题兼容](../../archived/bug-fix/2026-12-04-acp-remote-tool-titles.md) 配套。

## Decision

ACP 协议细节已完整封装回 Main 的 ACP 运行时与适配器边界（`src/main/ai/runtime/acp/` 与 `packages/agent-runtime-acp`）及 preset 声明内，同时保持**零 SQLite 数据迁移**与**现有移动端 remote-access 线协议完全兼容**。本 Spec 规划的全部 4 条轨道已随 `#26669` 一并落地：

### 分层架构与依赖约束

```mermaid
flowchart TB
  Renderer["Renderer UI (AgentChat / Composer / LocalAgentLogin / Tools & Blocks)"]
  Shared["Shared Contracts (src/shared/ai/* & src/shared/data/presets/*)"]
  MainOrch["Main Orchestration & Services (AgentSessionRuntimeService / LocalAgentAuthService / localAgentCli)"]
  Remote["Remote Access Boundary (src/main/services/remoteAccess/*)"]
  Driver["LocalRuntimeDriver & LocalRuntimeAdapter (src/main/ai/runtime/)"]
  AcpDriver["ACP Driver & AcpConnection (src/main/ai/runtime/acp/)"]

  Renderer --> Shared
  Renderer -. "IPC: ai.local_agents.*" .-> MainOrch
  MainOrch --> Driver
  MainOrch --> Shared
  Remote --> Shared
  Driver --> AcpDriver
  AcpDriver --> Shared
```

| 目录模块 | 职责归属 | 禁止的依赖与符号 |
| --- | --- | --- |
| `src/shared/ai/` | 持有协议无关的 `LocalRuntimeCapabilities`、`ExternalToolPresentation`、持久化 part 归一化及只读历史别名 | 不得放 `AcpConnection` 或运行时专有的权限合成策略 |
| `src/shared/data/presets/` | 作为浏览器安全门面统一导入 CLI 声明，并提供能力位、斜杠命令与模型提示元数据 | 不得包含 Node 进程启动或 Main 专有策略 |
| `src/main/ai/runtime/` | 定义 `LocalRuntimeDriver`、`LocalRuntimeAdapter` 与 `AgentRuntimeConnection` 协议无关契约 | 不得在 `acp/` 之外出现 ACP 哨兵 ID 判断或 `localAcpTool` 构造 |
| `src/main/ai/runtime/acp/` | 唯一允许导入 `@cherrystudio/agent-runtime-acp*` 的模块，独占 `acpPermissionPolicy`、ACP 登录/登出及工具入口归一化 | 不得改动 SQLite 结构或绕过 `LocalConnection` |
| `src/main/ai/agentSession/` | 仅通过 `LocalRuntimeDriver` 与 `AgentRuntimeConnection` 编排会话生命周期和权限切换 | 不得导入 `src/main/ai/runtime/acp/*`、判断 `protocol === 'acp'` 或引用 `ACP_*` 常量 |
| `src/main/services/` | 通过 `LocalRuntimeDriver` 分派认证与终端启动（`LocalAgentAuthService`、`localAgentCli`） | 不得直接导入 `acpDriver` / `acpPresets` 或硬编码 `protocol !== 'acp'` |
| `src/main/services/remoteAccess/` | 将新 `ExternalToolPresentation` 与旧 `localAcpTool` 双格式投影为移动端兼容线协议 | 不得破坏现有配对移动端客户端依赖的兼容字段 |
| `src/renderer/` | 仅消费 `LocalRuntimeCapabilities`、`readExternalTool`、`readExternalContentPart`、`readAgentSessionMessagePart` | 不得导入 `@cherrystudio/agent-runtime-*-acp*`、判断 `protocol === 'acp'` 或读取 `ACP_*` 常量 |

### 类型派生与代数闭包约束

所有主要运行时能力、权限视图、认证、外部工具与持久化 part 契约均遵守 Schema/值优先派生与代数闭包：

- **Schema/值优先派生**：共享契约（`LocalRuntimeCapabilitiesSchema`、`LocalAgentSlashCommandUiSchema`、`LocalAgentTerminalLoginSchema`、`ExternalToolPresentationSchema`、`ExternalContentPartDataSchema`、`AgentSessionMessagePartDataSchema`）以 Zod schema 或单一 `as const` 描述符为唯一权威源，通过 `z.infer<typeof ...>`、`.shape`/`.pick`、`Pick`/`Extract`、`ReturnType` 与 `satisfies` 派生类型，避免并行手写接口。
- **协议闭包的有限全集映射（`Record<LocalAgentProtocol, ...>`）**：[localAgents](../../../../src/shared/data/presets/localAgents.ts) 中的 `PROTOCOL_CAPABILITIES` 与 [LocalRuntimeDriver](../../../../src/main/ai/runtime/LocalRuntimeDriver.ts) 中的同步/异步适配器表均为覆盖 `LocalAgentProtocol` 的全集映射。
- **可辨识封闭联合类型与穷举校验**：`LocalAgentTerminalLoginSchema`（`default` | `provider` | `terminal-method`）、`LocalAgentLogin` 流程分发（`'agent' | 'terminal' | 'cli'`）、`slashCommandsTool` 图标表（`Record<LocalAgentSlashCommandIcon, LucideIcon>`）以及 `readExternalContentPart` / `readAgentSessionMessagePart` 均以 `satisfies never` 执行穷举检查。
- **派生历史兼容别名**：`type LocalAcpTool = ExternalToolPresentation` 以及 [uiParts](../../../../src/shared/data/types/uiParts.ts) 中的 `'acp-content'` / `'acp-session-message'` 别名均直接派生自规范 schema/类型。

### 声明式 `LocalRuntimeCapabilities` 与 Renderer 去 harness 耦合

- 在 [localAgents](../../../../src/shared/data/presets/localAgents.ts) 与 [localAgent](../../../../src/shared/ai/localAgent.ts) 中定义并导出 `LocalRuntimeCapabilitiesSchema`、`PROTOCOL_CAPABILITIES` 与 `LocalAgentSlashCommandUiSchema`（`getLocalRuntimeCapabilities(presetId)`、`supportsPresetSubscriptionUsage`）。
- 将 `qwenModelId` 移入 `@cherrystudio/agent-runtime-qwen-acp/cli`，并将浏览器安全模型门面（`LOCAL_CLI_MODEL_ENDPOINTS`、`formatLocalAgentGatewayModelAlias`、`extractLocalAgentGatewayModelAddress`）收口于 [localAgentModel](../../../../src/shared/ai/localAgentModel.ts) 与 [codeCliTools](../../../../src/shared/data/presets/codeCliTools.ts)。
- [AgentChat](../../../../src/renderer/pages/agents/AgentChat.tsx)、[AgentComposer](../../../../src/renderer/components/composer/variants/AgentComposer.tsx)、[LocalAgentModelControl](../../../../src/renderer/components/composer/variants/agent/LocalAgentModelControl.tsx)、[useLocalAgentModelSelection](../../../../src/renderer/hooks/agent/useLocalAgentModelSelection.ts)、[modelSupport](../../../../src/renderer/services/cliConfig/modelSupport.ts)、[slashCommandsTool](../../../../src/renderer/components/composer/tools/definitions/slashCommandsTool.tsx) 与 [LocalAgentDirectory](../../../../src/renderer/pages/localAgents/components/LocalAgentDirectory.tsx) 改为读取声明式能力位、共享门面函数与 preset 声明的斜杠命令展示元数据。

### 运行时自持权限策略与统一认证契约

- ACP 权限哨兵常量与策略函数（`ACP_HOST_PERMISSION_MODE_ID`、`ACP_NATIVE_PLAN_VALUE`、`ACP_LAUNCH_PERMISSION_ID`、`ACP_LAUNCH_BYPASS_VALUE`、`getAcpHostPermissionModeSelection`、`getAcpLaunchBypassArgs`、`getAcpLaunchPermission`、`getAcpNativePlanModes`、`buildAcpIdleSessionView`）全部收口于 [acpPermissionPolicy](../../../../src/main/ai/runtime/acp/acpPermissionPolicy.ts)。
- `LocalAgentSelection` 新增协议无关标记（`hostManaged?: true`、`usesCanonicalLabel?: true`、`requiresReconnect?: true`），解除 [permissionModeTool](../../../../src/renderer/components/composer/tools/definitions/permissionModeTool.tsx) 与 [localAgentLabels](../../../../src/renderer/utils/agent/localAgentLabels.ts) 对 ACP 哨兵值的耦合。
- [LocalRuntimeDriver](../../../../src/main/ai/runtime/LocalRuntimeDriver.ts) 提供 `buildLocalIdleSessionView`、`logoutLocalAgent`、`resolveLocalRuntimeTerminalAuth`、`resolveLocalRuntimeCliPolicy` 与 `prepareLocalRuntimeCliLogin`；[AgentRuntimeConnection](../../../../src/main/ai/runtime/types.ts) 增加 `applyPermissionMode?(mode)` 并由 [AcpConnection](../../../../src/main/ai/runtime/acp/AcpConnection.ts) 实现；[AgentSessionRuntimeService](../../../../src/main/ai/agentSession/AgentSessionRuntimeService.ts)、[LocalAgentAuthService](../../../../src/main/services/localRuntime/LocalAgentAuthService.ts) 与 [localAgentCli](../../../../src/main/services/localRuntime/localAgentCli.ts) 统一通过驱动与连接契约委托执行。
- [ai IPC schema](../../../../src/shared/ipc/schemas/ai.ts) 与 [LocalAgentLogin](../../../../src/renderer/pages/localAgents/components/LocalAgentLogin.tsx) 采用 `LocalAgentTerminalLoginSchema`（`kind: 'default' | 'provider' | 'terminal-method'`）和 `onTerminalMethodLogin`，消除了 `acpMethodId` 与 `'acp' | 'cli'` 分流。

### 外部工具展示与持久化 Part 契约

- `src/shared/ai/externalTool.ts` 定义 `ExternalToolPresentationSchema`、`readExternalTool(toolName, input)`、`patchExternalToolTerminalDelta(part, delta)`、schema 派生的 `extractExternalToolAskUserQuestion` 以及 `type LocalAcpTool = ExternalToolPresentation`。[AcpConnection](../../../../src/main/ai/runtime/acp/AcpConnection.ts) 在入口继续归一化 `AskUserQuestion` 等已知语义工具，并输出不带 `'ACP: '` 前缀的工具名与 `input.externalTool`。
- `src/shared/ai/externalPart.ts` 定义 `ExternalContentPartDataSchema`（`'data-external-content'`）与 `AgentSessionMessagePartDataSchema`（`'data-agent-session-message'`），并提供 `coalesceExternalContentBlocks` 及穷举归一化函数 `readExternalContentPart` 与 `readAgentSessionMessagePart`，同时兼容历史只读别名 `'data-acp-content'` 与 `'data-acp-session-message'`。
- Renderer 组件（`ExternalTool.tsx`、`ExternalContentBlock.tsx`、`AgentSessionMessageBlock.tsx`、`MessagePartsRenderer.tsx`、`messagePartLayouts.ts`、`messagePartPresentation.ts`、`toolParentMetadata.ts`、`chooseTool.tsx`、`toolResponse.ts`、`ToolBlockGroup.tsx`、`AgentToolCallCard.tsx`、`PermissionRequestComposer.tsx`、`ReportArtifacts.tsx`、`agentRightPaneProjection.ts`）与 [messageProjection](../../../../src/shared/ai/messageProjection.ts) 全部通过共享适配边界读取。其中子智能体右侧面板（`buildAgentToolFlowProjection`）会将父子双向 `data-agent-session-message` / `data-acp-session-message` 统一投影为与 Claude Code / Pi Durable 一致的标准 `role: 'user'` / `role: 'assistant'` `<MessageList>` 对话流，仅对独立或同级会话间消息保留 `AgentSessionMessageBlock` 展示。
- 远程访问层（[agentQueries](../../../../src/main/services/remoteAccess/agentQueries.ts)、[interactionProjection](../../../../src/main/services/remoteAccess/interactionProjection.ts) 与 [agentJournal](../../../../src/main/services/remoteAccess/agentJournal.ts) 共享的 `formatRemoteExternalToolName`）对新旧持久化记录均输出移动端兼容的 `ACP: <caption>` 与审批载荷。

| 流程 / 产物类型 | 历史已落盘格式 | 新写入持久化格式 | 共享归一化适配层 | 移动端 Remote Access 线协议 |
| --- | --- | --- | --- | --- |
| 通用外部工具 | `ACP: <name>` + `input.localAcpTool` | `<name>` + `input.externalTool` | `readExternalTool` 与 `patchExternalToolTerminalDelta` | 保持 `ACP: <caption>` 与 `localAcpTool` 兼容视图 |
| 交互式提问工具 | `AskUserQuestion` 或旧 `ACP:` | 入口直接生成 `AskUserQuestion` | `getCanonicalToolName` | `question` 交互表单 schema |
| 非文本富内容 part | `data-acp-content` | `data-external-content` | `readExternalContentPart` | 兼容 part 投影 |
| 子会话消息 part | `data-acp-session-message` | `data-agent-session-message` | `readAgentSessionMessagePart` | 兼容 part 投影 |

## Alternatives considered

- **通过 SQLite 迁移改写历史消息 JSON**：不采用，在存量库上批量改写历史 part 会引入升级风险和不可逆改动，也会破坏降级兼容性，不如在读取边界维护极薄的兼容映射稳妥。
- **同步修改移动端 remote-access 线协议**：不采用，现有配对移动端客户端依赖当前的兼容字段与长度限制，在 `src/main/services/remoteAccess/` 内做双格式投影可避免强制同步升级移动端。
- **仅做能力位与权限/认证（保留 `localAcpTool` 与 `data-acp-*`）**：不采用，一次性端到端封装可彻底清除持久化 part、投影层和 Renderer 工具卡片路由中的 `acp` 协议字面量。

## Consequences

- ACP 协议细节（`@cherrystudio/agent-runtime-acp*`、权限哨兵常量、`localAcpTool` 构造及按协议区分的认证/CLI 分支）被完全收口在 Main 的 ACP 运行时与共享 preset 目录内。
- 存量 SQLite 中包含 `ACP: ...`、`input.localAcpTool`、`data-acp-content` 与 `data-acp-session-message` 的历史消息在零迁移前提下可继续渲染，已配对的移动端客户端也保持现有线协议兼容。
- 后续若演进外部工具或外部内容 schema，必须同步保持 `externalTool.ts`、`externalPart.ts`、`uiParts.ts` 与 `remoteAccess/*` 读取兼容边界对齐。

## Verification

- AC1 — `pnpm exec vitest run --project shared src/shared/ai/__tests__/acpBoundary.test.ts` 与 `pnpm test:renderer AgentComposer LocalAgentModelControl slashCommandsTool LocalAgentDirectory`：验证声明式 `LocalRuntimeCapabilities` / `LocalAgentSlashCommandUi`，并静态禁止 Renderer 出现 `protocol === 'acp'`、`@cherrystudio/agent-runtime-*-acp*` 导入或 `antigravity` 硬编码特判。
- AC2 — `pnpm test:main acpPermissionPolicy AgentSessionRuntimeService connections`：验证 `acpPermissionPolicy` 独占 `ACP_HOST_PERMISSION_MODE_ID` / `ACP_LAUNCH_BYPASS_VALUE`，且 `AgentSessionRuntimeService` 通过 `buildLocalIdleSessionView` 与 `applyPermissionMode` 委托权限处理。
- AC3 — `pnpm test:main LocalAgentAuthService launchBinding launch` 与 `pnpm test:renderer LocalAgentLogin LocalAgentDirectory`：验证通过 `LocalRuntimeDriver` 进行协议无关的 `logout` / `terminal-method` 分派并消除 `acpMethodId`（`launch.test.ts:806` 的 ZCode 本机安装检查因环境存在 `/Applications/ZCode.app` 而失败，与本次改动无关）。
- AC4 — `pnpm test:main connections` 与 `pnpm exec vitest run --project shared src/shared/ai/__tests__/localAcpAskUserQuestion.test.ts`：验证 `AcpConnection` 输出无 `ACP: ` 前缀的工具名与 `input.externalTool`，并在入口将 `AskUserQuestion` 归一化为规范工具 part。
- AC5 — `pnpm test:renderer MessageProjectionService ExternalTool ReportArtifacts AgentExecutionTimeline chooseTool toolResponse ToolBlockGroup agentRightPaneProjection PermissionRequestComposer`：验证 `patchExternalToolTerminalDelta`、`ExternalTool`、diff/产物提取及右侧栏投影同时兼容 `input.externalTool` 与历史 `input.localAcpTool` / `ACP:`。
- AC6 — `pnpm test:main interactionProjection remote`：验证 Remote Access 历史、实时 journal 与交互审批投影对新 `externalTool` 和旧 `localAcpTool` 记录均输出兼容移动端的 `ACP: <caption>` 载荷。
- AC7 — `pnpm test:renderer ExternalContentBlock AgentSessionMessageBlock messagePartLayouts MessagePartsRenderer agentRightPaneProjection`：验证 `data-external-content`、`data-agent-session-message` 与历史别名 `data-acp-content`、`data-acp-session-message` 在零 SQLite 迁移下同效渲染，且父子子智能体消息统一投影为标准 `user`/`assistant` 对话流（`agentRightPaneProjection.test.ts` 与 `AgentSessionMessageBlock.test.tsx` 共 `68/68` 通过）。
- AC8 — 使用隔离配置文件（`CS_DEV_PROFILE_ROOT=.context/cherry-electron-dev/profile-ac8` 与 `profile-ac8-subagent`，CDP 端口 `9242`/`9244`）运行桌面 Electron 实机验证及确定性模拟 peer `mock-acp-peer.mjs`：验证自定义 ACP 注册、`LocalAgentLogin` 终端与代理认证 UI（`authenticate`）、Composer 权限切换持久化为 `acceptEdits`、新格式（`Tool` + `input.externalTool`、`data-external-content`、`data-agent-session-message`）与注入的历史旧格式（`ACP: LegacySearch` + `input.localAcpTool`、`data-acp-content`、`data-acp-session-message`）同窗口渲染、子智能体右侧面板统一 `user`/`assistant` 对话流渲染以及显式 ACP `logout` RPC，全程零控制台或页面错误。
- AC9 — `pnpm typecheck:node && pnpm typecheck:web && pnpm lint`（`oxlint --deny-warnings`）、`pnpm --filter @cherrystudio/agent-runtime-qwen-acp typecheck` 与 `acpBoundary.test.ts`：验证主契约类型全部经由 Zod `z.infer`、`Pick`/`Extract`、封闭 `Record<LocalAgentProtocol, ...>` 映射及 `satisfies never` 穷举校验派生并通过检查。
