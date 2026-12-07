# Agent Note: 本地运行时 ACP 边界封装

Status: proposed

[English](2026-12-07-local-runtime-acp-encapsulation.md) | 中文

## Problem

ACP 协议细节已经从 `src/main/ai/runtime/acp/` 泄漏到共享层、Main 编排层、远程访问投影与 Renderer UI 组件中：

1. **按协议名硬分支与 Renderer 直连 harness 包**：[AgentChat](../../../../src/renderer/pages/agents/AgentChat.tsx)、[AgentComposer](../../../../src/renderer/components/composer/variants/AgentComposer.tsx)、[LocalAgentModelControl](../../../../src/renderer/components/composer/variants/agent/LocalAgentModelControl.tsx)、[LocalAgentDirectory](../../../../src/renderer/pages/code/components/LocalAgentDirectory.tsx) 与 [AgentSessionRuntimeService](../../../../src/main/ai/agentSession/AgentSessionRuntimeService.ts) 直接判断 `protocol === 'acp'`（或 `=== 'acp' || === 'cursor'`），而非读取声明式能力位；Renderer 还直接导入多个 `@cherrystudio/agent-runtime-*-acp` 包并硬编码 `presetId === 'antigravity-acp'`。
2. **权限策略与认证分流外泄**：[localAgent](../../../../src/shared/ai/localAgent.ts) 暴露了 `ACP_HOST_PERMISSION_MODE_ID`、`ACP_NATIVE_PLAN_VALUE`、`ACP_LAUNCH_BYPASS_VALUE` 等 ACP 哨兵常量，导致 [AgentSessionRuntimeService](../../../../src/main/ai/agentSession/AgentSessionRuntimeService.ts)、[permissionModeTool](../../../../src/renderer/components/composer/tools/definitions/permissionModeTool.tsx) 和 [localAgentLabels](../../../../src/renderer/utils/agent/localAgentLabels.ts) 耦合进 ACP 双控策略；[LocalAgentAuthService](../../../../src/main/services/LocalAgentAuthService.ts)、[localAgentCli](../../../../src/main/services/codeCli/localAgentCli.ts)、[ai IPC schema](../../../../src/shared/ipc/schemas/ai.ts) 与 [LocalAgentLogin](../../../../src/renderer/pages/code/components/LocalAgentLogin.tsx) 同样存在 `protocol === 'acp'`、`acpMethodId` 和 `'acp' | 'cli'` 双轨。
3. **线协议工具包装透传全链路**：`AcpConnection` 将未知 ACP 工具包装为 `toolName: "ACP: ..."` 与 `input: { localAcpTool }`，迫使 [messageProjection](../../../../src/shared/ai/messageProjection.ts)、[interactionProjection](../../../../src/main/services/remoteAccess/interactionProjection.ts)、[agentQueries](../../../../src/main/services/remoteAccess/agentQueries.ts) 及 8 个以上的 Renderer 工具卡片/布局/产物统计文件手动拆包 `localAcpTool` 并剥离 `'ACP: '` 前缀。
4. **持久化消息 part 直接使用协议名**：[uiParts](../../../../src/shared/data/types/uiParts.ts) 在持久化消息联合类型和 Renderer 分发中直接暴露 `data-acp-content` 与 `data-acp-session-message`。

缺少统一边界封装会导致每接入一种本地运行时或新能力都不断复制 `acp` 特判。本文档与 [桌面 Agent 的运行能力](2026-11-26-desktop-agent-runtime-capabilities.md)、[ACP v1.35 完整性](../../implemented/architecture/2026-12-05-acp-v1-completeness.md) 以及 [ACP 远程工具标题兼容](../../implemented/bug-fix/2026-12-04-acp-remote-tool-titles.md) 配套。

## Proposal

在本 Spec 下将 ACP 彻底封装回 Main 的 ACP 运行时与适配器边界（`src/main/ai/runtime/acp/` 与 `packages/agent-runtime-acp`）及 preset 声明内，同时坚持**零 SQLite 数据迁移**并**保持现有移动端 remote-access 线协议兼容**。全量收口拆分为同一 Spec 栈下的 4 条递进轨道：

### 轨道 1：声明式 `LocalRuntimeCapabilities` 与 Renderer 去 harness 耦合

- 在 [localAgent](../../../../src/shared/ai/localAgent.ts) 中基于 preset 与运行时默认值导出协议无关的 `LocalRuntimeCapabilities`（`getLocalRuntimeCapabilities(presetId)`），显式表达 `requiresActiveSessionLease`、`supportsSessionRestoreCheck`、`supportsAudioInput`、`defersModelCatalogToSession`、`supportsProtocolAuth`、`supportsLogout`。
- 用能力位读取替换 `AgentChat`、`AgentComposer`、`LocalAgentModelControl`、`LocalAgentDirectory`、`AgentSessionRuntimeService` 及共享模型 helper 中的 `protocol === 'acp'` 判断。
- 将 slash-command 特性、仅会话模型提示和 CLI 模型地址解析等 harness 元数据收口进 preset/shared 描述表，消除 Renderer 展示层对 `@cherrystudio/agent-runtime-*-acp` 包的直接导入及 `presetId === 'antigravity-acp'` 特判。

### 轨道 2：运行时自持权限策略与统一认证契约

- **权限策略**：从 `AgentSessionRuntimeService`、`permissionModeTool` 与 `localAgentLabels` 中移除 `ACP_HOST_PERMISSION_MODE_ID` 和 `ACP_LAUNCH_BYPASS_VALUE` 分支。
  - 在 `LocalAgentSelection` 上使用协议无关字段（如 `hostManaged?: true` 与选项级 `requiresReconnect?: true`）替代字符串哨兵常量。
  - 将空闲态权限合成与运行中权限切换下沉到 `LocalRuntimeAdapter`（`getIdleSessionView`）和 `AgentRuntimeConnection`（`applyPermissionMode`），ACP 原生 Plan 与宿主权限双控协调完全私有化在 [AcpConnection](../../../../src/main/ai/runtime/acp/AcpConnection.ts) 内部。
- **认证流程**：将登录与登出统一到 `LocalRuntimeAdapter`：
  - 将 `src/shared/ipc/schemas/ai.ts` 与 `openLocalAgentTerminal` 中的 `login: { acpMethodId }` 替换为协议无关的 `login: { terminalMethodId }`。
  - `LocalAgentAuthService` 与 `localAgentCli` 通过 `localRuntimeAdapters` 派发 `logout` 与 `resolveTerminalAuth`，消除 `getLocalAgentProtocol(...) !== 'acp'` 守卫。
  - `LocalAgentLogin` 基于认证方法本身的能力渲染流程，移除平行的 `'acp' | 'cli'` 分支。

### 轨道 3：协议无关的 `ExternalToolPresentation`（零 SQL 迁移与移动端线协议兼容）

- 在 [localAgent](../../../../src/shared/ai/localAgent.ts) 中定义协议无关的 `ExternalToolPresentationSchema`（`input.externalTool`），统一承载 `title`、`name`、`kind`、`status`、`diffPaths`、`locations`、`terminals`、`terminalDetails`、`rawInput`、`resultField`、`turnEnded`。
- `AcpConnection` 对新工具调用不再拼接 `'ACP: '` 前缀，通用外部工具输出干净 `toolName` 与 `input: { externalTool }`；已知语义工具（如 `AskUserQuestion`）继续在入口处归一化为规范工具 part。
- 在共享读取边界提供单一兼容适配函数（`readExternalTool(toolName, input)`），同时透明解析新结构 `input.externalTool` 与历史 SQLite 中已落盘的 `input.localAcpTool` / `'ACP: ...'` 记录，实现零迁移无缝兼容。
- 统一改造 [messageProjection](../../../../src/shared/ai/messageProjection.ts) 终端增量 patch、Renderer 工具路由/卡片/权限预览/产物提取（`chooseTool`、`toolResponse`、`ToolBlockGroup`、`AgentToolCallCard`、`AcpTool`、`PermissionRequestComposer`、`ReportArtifacts`）以及右侧栏投影（按需重命名通用组件）。
- [interactionProjection](../../../../src/main/services/remoteAccess/interactionProjection.ts)、[agentQueries](../../../../src/main/services/remoteAccess/agentQueries.ts) 与 `agentJournal.ts` 同时将 `externalTool` 和旧 `localAcpTool` 投影为 [ACP 远程工具标题兼容](../../implemented/bug-fix/2026-12-04-acp-remote-tool-titles.md) 定义的移动端兼容线协议格式。

### 轨道 4：协议无关的持久化富内容与子会话消息 Part

- 在 [uiParts](../../../../src/shared/data/types/uiParts.ts) 的 `CherryDataPartTypes` 中新增协议无关的 `data-external-content` 与 `data-agent-session-message`，并切换 `AcpConnection` 的新消息写入。
- 保留 `data-acp-content` 与 `data-acp-session-message` 仅作为只读历史兼容别名，在共享展示/布局归一化边界（`messagePartPresentation`、`messagePartLayouts`、`toolParentMetadata`、`MessagePartsRenderer`、`agentRightPaneProjection`）统一兼容，确保旧库历史会话无需 SQLite 迁移即可原样渲染。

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

## Risks

- 共享 schema 与远程访问投影里的历史别名若与新 `ExternalToolPresentation` 及 `data-external-content` / `data-agent-session-message` 脱节会引发静默回归，需要在统一适配函数处并行覆盖新旧双格式单测。
- 从 Renderer 移除 `@cherrystudio/agent-runtime-*-acp` 直接导入时，需确保只将浏览器安全的轻量 preset 元数据迁移到 `src/shared/`，避免将 Node 专用依赖打入 Web 构建包。
- 去掉新工具 `toolName` 的 `'ACP: '` 前缀后，Renderer 工具路由必须保证规范语义工具（如 `AskUserQuestion`）优先按规范名命中，普通外部工具依据 `externalTool` / 历史标记精确识别。
