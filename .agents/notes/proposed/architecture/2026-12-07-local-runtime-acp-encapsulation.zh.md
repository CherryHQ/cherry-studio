# Agent Note: 本地运行时 ACP 边界封装

Status: proposed

[English](2026-12-07-local-runtime-acp-encapsulation.md) | 中文

## Problem

ACP 协议细节已经从 `src/main/ai/runtime/acp/` 泄漏到共享层、Main 编排层、远程访问投影与 Renderer UI 组件中：

1. **按协议名硬分支与 Renderer 直连 harness 包**：[AgentChat](../../../../src/renderer/pages/agents/AgentChat.tsx)、[AgentComposer](../../../../src/renderer/components/composer/variants/AgentComposer.tsx)、[LocalAgentModelControl](../../../../src/renderer/components/composer/variants/agent/LocalAgentModelControl.tsx)、[LocalAgentDirectory](../../../../src/renderer/pages/code/components/LocalAgentDirectory.tsx) 与 [AgentSessionRuntimeService](../../../../src/main/ai/agentSession/AgentSessionRuntimeService.ts) 直接判断 `protocol === 'acp'`（或 `=== 'acp' || === 'cursor'`），而非读取声明式能力位；Renderer 还直接导入多个 `@cherrystudio/agent-runtime-*-acp` 包并硬编码 `presetId === 'antigravity-acp'`。
2. **权限策略与认证分流外泄**：[localAgent](../../../../src/shared/ai/localAgent.ts) 暴露了 `ACP_HOST_PERMISSION_MODE_ID`、`ACP_NATIVE_PLAN_VALUE`、`ACP_LAUNCH_BYPASS_VALUE` 等 ACP 哨兵常量，导致 [AgentSessionRuntimeService](../../../../src/main/ai/agentSession/AgentSessionRuntimeService.ts)、[permissionModeTool](../../../../src/renderer/components/composer/tools/definitions/permissionModeTool.tsx) 和 [localAgentLabels](../../../../src/renderer/utils/agent/localAgentLabels.ts) 耦合进 ACP 双控策略；[LocalAgentAuthService](../../../../src/main/services/LocalAgentAuthService.ts)、[localAgentCli](../../../../src/main/services/codeCli/localAgentCli.ts)、[ai IPC schema](../../../../src/shared/ipc/schemas/ai.ts) 与 [LocalAgentLogin](../../../../src/renderer/pages/code/components/LocalAgentLogin.tsx) 同样存在 `protocol === 'acp'`、`acpMethodId` 和 `'acp' | 'cli'` 双轨。
3. **线协议工具包装透传全链路**：[AcpConnection](../../../../src/main/ai/runtime/acp/AcpConnection.ts) 将未知 ACP 工具包装为 `toolName: "ACP: ..."` 与 `input: { localAcpTool }`，迫使 [messageProjection](../../../../src/shared/ai/messageProjection.ts)、[interactionProjection](../../../../src/main/services/remoteAccess/interactionProjection.ts)、[agentQueries](../../../../src/main/services/remoteAccess/agentQueries.ts) 及 8 个以上的 Renderer 工具卡片/布局/产物统计文件手动拆包 `localAcpTool` 并剥离 `'ACP: '` 前缀。
4. **持久化消息 part 直接使用协议名**：[uiParts](../../../../src/shared/data/types/uiParts.ts) 在持久化消息联合类型和 Renderer 分发中直接暴露 `data-acp-content` 与 `data-acp-session-message`。

缺少统一边界封装会导致每接入一种本地运行时或新能力都不断复制 `acp` 特判。本文档与 [桌面 Agent 的运行能力](2026-11-26-desktop-agent-runtime-capabilities.md)、[ACP v1.35 完整性](../../implemented/architecture/2026-12-05-acp-v1-completeness.md) 以及 [ACP 远程工具标题兼容](../../implemented/bug-fix/2026-12-04-acp-remote-tool-titles.md) 配套。

## Proposal

在本 Spec 下将 ACP 彻底封装回 Main 的 ACP 运行时与适配器边界（`src/main/ai/runtime/acp/` 与 `packages/agent-runtime-acp`）及 preset 声明内，同时坚持**零 SQLite 数据迁移**并**保持现有移动端 remote-access 线协议兼容**。全量收口拆分为同一 Spec 栈下的 4 条递进轨道：

### 目标分层架构与依赖约束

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

本 Spec 引入或重构的所有主要运行时能力、权限视图、认证、外部工具与持久化 part 契约必须同时满足两条结构不变量：

- **Schema/值优先派生（禁止并行手写接口）**：以 Zod schema（`LocalRuntimeCapabilitiesSchema`、`ExternalToolPresentationSchema`、`ExternalContentPartDataSchema`、`AgentSessionMessagePartDataSchema`）或单一数据源 `as const` 描述符为唯一权威定义，通过 `z.infer<typeof ...>`、`.pick(...)` / `.extend(...)`、`Pick<...>` / `Extract<...>`、`ReturnType<...>` 与 `satisfies` 派生 TypeScript 类型；严禁在 schema 旁再手写一套字段重复的 `interface` 或联合类型。
- **协议闭包的有限全集映射（`Record<LocalAgentProtocol, ...>`）**：将按协议区分的运行时能力表（`PROTOCOL_CAPABILITIES satisfies Record<LocalAgentProtocol, LocalRuntimeCapabilities>`）与运行时适配器表（`localRuntimeAdapters: Record<LocalAgentProtocol, ...>`）建模为覆盖 `LocalAgentProtocol` 的全集映射，消除散落的 `if (protocol === 'acp')` / `switch` 分支，确保未来新增协议在唯一注册点即触发编译期穷举检查。
- **可辨识封闭联合类型与穷举收口**：将 IPC 终端认证入参、能力位分支、`LocalAgentLogin` 流程分发（`'agent' | 'terminal' | 'cli'`）以及 `CherryDataPartTypes` 归一化收口为封闭的 `z.discriminatedUnion(...)` / 字面量联合，并在读取与分发边界统一加设 `satisfies never` 穷举校验。
- **派生历史兼容别名**：历史兼容导出（`type LocalAcpTool = ExternalToolPresentation`、`'acp-content'` / `'acp-session-message'` part 别名）必须直接派生自规范 schema/类型，禁止维护分叉的旧类型定义树。

### 轨道 1：声明式 `LocalRuntimeCapabilities` 与 Renderer 去 harness 耦合

在 [localAgent](../../../../src/shared/ai/localAgent.ts) 中通过 Zod 与覆盖全集的 `Record<LocalAgentProtocol, ...>` 注册表派生协议无关的 `LocalRuntimeCapabilities`（`getLocalRuntimeCapabilities(presetId)`），同时将 [localAgents](../../../../src/shared/data/presets/localAgents.ts) 与 [localAgentModel](../../../../src/shared/ai/localAgentModel.ts) 收口为浏览器安全的 `@cherrystudio/agent-runtime-*-acp/cli` 唯一共享门面（含派生的网关模型别名格式化 helper）：

```ts
export const LocalRuntimeCapabilitiesSchema = z.strictObject({
  requiresActiveSessionLease: z.boolean(),
  supportsSessionRestoreCheck: z.boolean(),
  supportsAudioInput: z.boolean(),
  defersModelCatalogToSession: z.boolean(),
  supportsProtocolAuth: z.boolean(),
  supportsLogout: z.boolean(),
  modelPicker: z
    .strictObject({
      hideWhenCurrentOnly: z.boolean().optional(),
      ignoreLiveModelsInCatalogPicker: z.boolean().optional()
    })
    .optional()
})
export type LocalRuntimeCapabilities = z.infer<typeof LocalRuntimeCapabilitiesSchema>

export const PROTOCOL_CAPABILITIES = { ... } satisfies Record<LocalAgentProtocol, LocalRuntimeCapabilities>
```

| 当前泄漏位置 | 现有耦合方式 | 目标能力位 / 门面替代方案 |
| --- | --- | --- |
| [AgentChat](../../../../src/renderer/pages/agents/AgentChat.tsx) | 判断 `protocol === 'acp'`（`usesAcpLease`、`checkLocalRestore`） | `capabilities.requiresActiveSessionLease`、`capabilities.supportsSessionRestoreCheck` |
| [AgentComposer](../../../../src/renderer/components/composer/variants/AgentComposer.tsx) | 判断 `localProtocol === 'acp' \|\| localProtocol === 'cursor'` | `capabilities.supportsAudioInput` |
| [LocalAgentModelControl](../../../../src/renderer/components/composer/variants/agent/LocalAgentModelControl.tsx) | 直接导入 `qwenPreset` 并判断 `isAcp` | `capabilities.defersModelCatalogToSession`、`capabilities.modelPicker` 与 [localAgentModel](../../../../src/shared/ai/localAgentModel.ts) 门面 helper |
| [useLocalAgentModelSelection](../../../../src/renderer/hooks/agent/useLocalAgentModelSelection.ts) | 直接导入 `@cherrystudio/agent-runtime-deepseek-harness-acp/cli` 的 `dshModelAddress` | 委托给 [localAgentModel](../../../../src/shared/ai/localAgentModel.ts) 的共享门面 helper |
| [modelSupport](../../../../src/renderer/services/codeCliConfig/modelSupport.ts) | 直接导入 `antigravityCli`、`codeBuddyCli`、`gooseCli`、`poolsideCli` | 改为从 [codeCliTools](../../../../src/shared/data/presets/codeCliTools.ts) 读取声明的 `modelEndpoints` |
| [slashCommandsTool](../../../../src/renderer/components/composer/tools/definitions/slashCommandsTool.tsx) | 硬编码判断 `presetId === 'antigravity-acp'` | 改为读取 [localAgents](../../../../src/shared/data/presets/localAgents.ts) 声明的命令展示元数据 |
| [LocalAgentDirectory](../../../../src/renderer/pages/code/components/LocalAgentDirectory.tsx) | 按 `protocol === 'acp'` 控制登录按钮与能力展示 | `capabilities.supportsProtocolAuth` 与 `capabilities.supportsLogout` |

### 轨道 2：运行时自持权限策略与统一认证契约

扩展 [LocalRuntimeDriver](../../../../src/main/ai/runtime/LocalRuntimeDriver.ts)（`LocalRuntimeAdapter`）与 [runtime types](../../../../src/main/ai/runtime/types.ts)（`AgentRuntimeConnection`），使 Main 编排层与服务层不再承载任何协议专有权限或认证分支：

- **权限策略下沉**：将 `ACP_HOST_PERMISSION_MODE_ID`、`ACP_NATIVE_PLAN_VALUE`、`ACP_LAUNCH_PERMISSION_ID`、`ACP_LAUNCH_BYPASS_VALUE`、`getAcpHostPermissionModeSelection`、`getAcpLaunchBypassArgs`、`getAcpLaunchPermission` 与 `getAcpNativePlanModes` 从 [localAgent](../../../../src/shared/ai/localAgent.ts) 移入 ACP 私有模块 [acpPermissionPolicy](../../../../src/main/ai/runtime/acp/acpPermissionPolicy.ts)。
- **协议无关选项元数据**：在 `LocalAgentSelection` 上增加 `hostManaged?: true`，在选项上增加 `usesCanonicalLabel?: true` / `requiresReconnect?: true`，使 [permissionModeTool](../../../../src/renderer/components/composer/tools/definitions/permissionModeTool.tsx) 与 [localAgentLabels](../../../../src/renderer/utils/agent/localAgentLabels.ts) 不再匹配 ACP 字符串哨兵。
- **权限适配器接口（派生空闲视图）**：为 `LocalRuntimeAdapter` 增加返回 `Pick<Extract<LocalAgentSessionView, { info: null }>, 'permissionUnavailable' | 'idleMode' | 'idleHostPermission' | 'idleLaunchPermission'>` 的 `buildIdleSessionView?(config, context)`，并为 `AgentRuntimeConnection` 增加 `applyPermissionMode?(mode)`；[AgentSessionRuntimeService](../../../../src/main/ai/agentSession/AgentSessionRuntimeService.ts) 将空闲权限视图合成和运行中模式切换（含 ACP 原生 Plan 与宿主权限双控协调）全部委托给 driver / connection，不再另起平行的空闲视图接口。
- **统一认证 IPC 与封闭联合分派**：将 [ai IPC schema](../../../../src/shared/ipc/schemas/ai.ts) 与 [localAgentCli](../../../../src/main/services/codeCli/localAgentCli.ts) 中的 `login: { acpMethodId }` 替换为封闭可辨识联合（`z.discriminatedUnion('kind', ...)` / 派生 `terminalMethodId` 分支）；在 `LocalRuntimeAdapter` 上补充 `logout` 与复用 `LocalAgentConfiguration`、`LocalAgentAuthMethod`、`LocalAgentLaunchSettings` 派生的 `resolveTerminalAuth(config, methodId)`；移除 [LocalAgentAuthService](../../../../src/main/services/LocalAgentAuthService.ts) 与 `localAgentCli` 中的 `getLocalAgentProtocol(...) !== 'acp'` 及 `acpDriver` 直连；在 [LocalAgentLogin](../../../../src/renderer/pages/code/components/LocalAgentLogin.tsx) 中基于封闭联合 `'agent' | 'terminal' | 'cli'`（配合 `satisfies never`）统一分派认证流程。

### 轨道 3：协议无关的 `ExternalToolPresentation` 与兼容边界

新建共享契约模块 `src/shared/ai/externalTool.ts`（将工具展示与解析逻辑从 [localAgent](../../../../src/shared/ai/localAgent.ts) 剥离出来），让所有上下游消费者只面向单一 schema 派生的协议无关模型：

- **schema 派生的 `ExternalToolPresentation`（`input.externalTool`）**：以 `ExternalToolPresentationSchema` 作为唯一源定义（`ExternalToolPresentation = z.infer<typeof ExternalToolPresentationSchema>`），子结构通过 `.shape` / `.pick` 派生，并将 `type LocalAcpTool = ExternalToolPresentation` 仅作派生别名保留；字段统一涵盖 `turnEnded`、`title`、`name`、`kind`、`status`、`locations`、`content`、`rawInput`、`rawOutput`、`resultField`、`diffPaths`、`terminals` 与 `terminalDetails`。
- **ACP 入口归一化**：[AcpConnection](../../../../src/main/ai/runtime/acp/AcpConnection.ts) 继续在入口处将 `AskUserQuestion` 等已知语义工具直接转为规范工具 part；通用 ACP 工具及宿主托管工具（`Write`、`Terminal`、`Open URL`）则输出不带 `'ACP: '` 前缀的干净 `toolName` 与 `input: { externalTool }`。
- **单一读取兼容适配边界**：提供 `readExternalTool(toolName, input)` 同时透明解析新结构 `input.externalTool`、历史 SQLite 持久化的 `input.localAcpTool` 以及旧宿主工具 `'ACP: Terminal'` / `'ACP: Write'` 形状，实现零迁移无缝读取；[messageProjection](../../../../src/shared/ai/messageProjection.ts) 调用 `patchExternalToolTerminalDelta(part, delta)` 按原载荷键位（`externalTool` 或 `localAcpTool`）增量更新终端输出。
- **Renderer 与远程访问改造**：将通用组件 `AcpTool.tsx` 泛化命名为 `ExternalTool.tsx`（`getExternalToolDisclosure`），让 `chooseTool.tsx`、`toolResponse.ts`、`ToolBlockGroup.tsx`、`AgentToolCallCard.tsx`、`PermissionRequestComposer.tsx`、`ReportArtifacts.tsx` 与 `agentRightPaneProjection.ts` 统一只读 `readExternalTool`；同时更新 [interactionProjection](../../../../src/main/services/remoteAccess/interactionProjection.ts)、[agentQueries](../../../../src/main/services/remoteAccess/agentQueries.ts) 与 `agentJournal.ts`，通过 `readExternalTool` 读取并继续按 [ACP 远程工具标题兼容](../../implemented/bug-fix/2026-12-04-acp-remote-tool-titles.md) 输出移动端兼容线协议。

### 轨道 4：协议无关的持久化富内容与子会话消息 Part

在 [uiParts](../../../../src/shared/data/types/uiParts.ts) 旁新增 `src/shared/ai/externalPart.ts`，让持久化的非文本富内容与子会话跨会话消息不再编码 `"acp"` 协议名：

- **规范派生 part schema**：在 `src/shared/ai/externalPart.ts` 定义 `ExternalContentPartDataSchema` 与 `AgentSessionMessagePartDataSchema`，通过 `z.infer` 派生 `ExternalContentPartData` 与 `AgentSessionMessagePartData`，并在 [uiParts](../../../../src/shared/data/types/uiParts.ts) 的 `CherryDataPartTypes` 中接入 `'external-content'` 与 `'agent-session-message'`，将 [AcpConnection](../../../../src/main/ai/runtime/acp/AcpConnection.ts) 的新消息写入切换至这两个规范类型。
- **封闭只读历史兼容别名**：保留 `'acp-content'` 与 `'acp-session-message'` 在 `CherryDataPartTypes` 中仅作为规范 schema 的派生只读别名，在布局/元数据/右侧栏统一读取边界通过带 `satisfies never` 穷举校验的 `readExternalContentPart(part)` 与 `readAgentSessionMessagePart(part)` 归一化；将 `AcpContentBlock.tsx` 与 `AcpSessionMessageBlock.tsx` 泛化为 `ExternalContentBlock.tsx` 与 `AgentSessionMessageBlock.tsx`。

| 流程 / 产物类型 | 历史已落盘格式 | 新写入持久化格式 | 共享归一化适配层 | 移动端 Remote Access 线协议 |
| --- | --- | --- | --- | --- |
| 通用外部工具 | `ACP: <name>` + `input.localAcpTool` | `<name>` + `input.externalTool` | `readExternalTool` 与 `patchExternalToolTerminalDelta` | 保持 `ACP: <caption>` 与 `localAcpTool` 兼容视图 |
| 交互式提问工具 | `AskUserQuestion` 或旧 `ACP:` | 入口直接生成 `AskUserQuestion` | `getCanonicalToolName` | `question` 交互表单 schema |
| 非文本富内容 part | `data-acp-content` | `data-external-content` | `readExternalContentPart` | 兼容 part 投影 |
| 子会话消息 part | `data-acp-session-message` | `data-agent-session-message` | `readAgentSessionMessagePart` | 兼容 part 投影 |

### 栈式实施规划与边界守卫

| 层级 | 分支与 PR | 涵盖范围与 AC | 验证门禁 |
| --- | --- | --- | --- |
| 第 0 层（Spec） | `acp-encapsulation/spec`（本 Spec PR） | 架构设计、模块归属与接口契约（`AC1–AC9`，`proposed`） | `pnpm docs:check`、`pnpm docs:check-notes`、`pnpm docs:check-pairing` |
| 第 1 层 | `acp-encapsulation/capabilities` | 轨道 1（`AC1`、`AC9`）：`LocalRuntimeCapabilities` + Renderer 去 harness | 定向单测/渲染测试、`typecheck`、`oxlint`、静态导入边界守卫 |
| 第 2 层 | `acp-encapsulation/permission-auth` | 轨道 2（`AC2`、`AC3`、`AC9`）：运行时自持权限策略与统一认证契约 | Main/Renderer 权限与认证单测、`typecheck`、`oxlint` |
| 第 3 层 | `acp-encapsulation/tool-presentation` | 轨道 3（`AC4–AC6`、`AC9`）：`ExternalToolPresentation` + 远程访问双格式兼容 | 投影/远程访问/渲染工具单测 + 历史记录回放用例 |
| 第 4 层（终层） | `acp-encapsulation/message-parts` | 轨道 4（`AC7–AC9`）+ 生命周期流转 `proposed → implemented` | 完整单测/渲染/Electron 实机回归（`AC8`）、`pnpm agent-notes:check-transition` |

## Alternatives considered

- **通过 SQLite 迁移改写历史消息 JSON**：在存量库上批量改写历史 part 会引入升级风险和不可逆改动，也会破坏降级兼容性，不如在读取边界维护极薄的兼容映射稳妥。
- **同步修改移动端 remote-access 线协议**：现有配对移动端客户端依赖当前的兼容字段与长度限制，在 `src/main/services/remoteAccess/` 内做双格式投影可避免强制同步升级移动端。
- **仅做能力位与权限/认证（保留 `localAcpTool` 与 `data-acp-*`）**：本 Spec 按一次性端到端封装目标立项，同时仍可通过 `gh-stack` 分层 PR 稳步交付。

## Acceptance criteria

- AC1 — 本地运行时 UI 与编排组件读取声明式 LocalRuntimeCapabilities，不再按 `protocol === 'acp'` 分支，Renderer 展示组件也不再直接导入 ACP harness 包。(verification: unit)
- AC2 — AgentSessionRuntimeService 将空闲态权限视图合成与运行中权限模式切换委托给 LocalRuntimeAdapter 和 AgentRuntimeConnection，且编排层与 Composer 工具不再引用 ACP_HOST_PERMISSION_MODE_ID 或 ACP_LAUNCH_BYPASS_VALUE。(verification: unit)
- AC3 — LocalAgentAuthService、openLocalAgentTerminal、IPC `ai.local_agents.open_terminal` 与 LocalAgentLogin 通过协议无关的运行时适配器契约分派登出与终端认证，消除 `protocol === 'acp'` 守卫及 acpMethodId 线字段。(verification: unit)
- AC4 — 新 ACP 工具调用输出协议无关的 ExternalToolPresentation 载荷且不再带 `ACP: ` toolName 前缀，同时 AskUserQuestion 等已知语义工具继续在入口归一化为规范工具 part。(verification: unit)
- AC5 — `messageProjection.ts` 实时终端增量 patch、Renderer 工具卡片、权限弹窗预览、产物提取与右侧栏投影在零 SQLite 迁移下对新 ExternalToolPresentation 与历史落盘 `localAcpTool` / `ACP: ` part 表现一致。(verification: renderer)
- AC6 — Remote access 历史查询、实时 journal 与交互投影对新 ExternalToolPresentation 与旧 `localAcpTool` 记录均保持现有移动端配对接口线协议兼容。(verification: unit)
- AC7 — 新 ACP 非文本内容与子会话跨会话消息持久化为 `data-external-content` 与 `data-agent-session-message`，历史 `data-acp-content` 与 `data-acp-session-message` 记录在零迁移下于主对话和子会话流中正常渲染。(verification: renderer)
- AC8 — 桌面端 Electron 验证确认 ACP 实时权限切换、终端登录/登出、工具渲染（含历史持久化消息）及子会话消息无行为或视觉回归。(verification: Electron)
- AC9 — 主要运行时能力位、权限视图、认证、外部工具与持久化 part 类型均从权威 Zod schema、`Pick`/`Extract`/`ReturnType` 组合或封闭的 `Record<LocalAgentProtocol, ...>` / 可辨识联合定义派生并配合穷举校验，不得另行手写平行接口。(verification: unit)

## Risks

- 共享 schema 与远程访问投影里的历史别名若与新 `ExternalToolPresentation` 及 `data-external-content` / `data-agent-session-message` 脱节会引发静默回归，需要在统一适配函数处并行覆盖新旧双格式单测。
- 从 Renderer 移除 `@cherrystudio/agent-runtime-*-acp` 直接导入时，需确保只将浏览器安全的轻量 preset 元数据迁移到 `src/shared/`，避免将 Node 专用依赖打入 Web 构建包。
- 去掉新工具 `toolName` 的 `'ACP: '` 前缀后，Renderer 工具路由必须保证规范语义工具（如 `AskUserQuestion`）优先按规范名命中，普通外部工具依据 `externalTool` / 历史标记精确识别。
