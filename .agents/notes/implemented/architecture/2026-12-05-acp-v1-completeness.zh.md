# Agent Note: ACP v1.35 协议完整性与缺陷修复

Status: implemented

[English](2026-12-05-acp-v1-completeness.md) | 中文

## Problem

在本次改造前，Cherry Studio 的 [ACP v1 运行时适配器](2026-11-09-agent-runtime-acp-v1.md)及其桌面宿主（`AcpConnection`、`AcpManagement`、共享 schema 与渲染组件）固定依赖 `@agentclientprotocol/sdk@2.4.0`。将稳定版 SDK 升级至 `2.12.1`（对应 ACP v1.35）会引入一批 6 层 ACP 栈尚未声明、协商、路由或渲染的协议能力与消息变体；同时，代码审查也暴露出现有实现跨层存在多项正确性缺陷：

1. **SDK 版本滞后与未接线的稳定协议能力**：`packages/agent-runtime-acp` 与 `packages/agent-runtime-pi-acp` 锁定 `2.4.0`，缺少 v1.35 的认证终端与登出、`elicitation/complete`、`compaction_summary_chunk`、`systemPrompt`、`additionalDirectories`、`speed`（通用字符串类别分支）与 `model_config` 配置类别、`plan_update`/`plan_removed`、`subagent_update`/`session_message`/`session_message_chunk` 以及 `ToolCallContent.session` 类型与辅助定义。
2. **`Projection` 数据丢失与重复块垃圾**：`packages/agent-runtime-acp/src/projection.ts` 中的 `Projection` 使用浅对象展开（`{ ...prev, ...update }`）合并 `tool_call_update`，导致 `null`/`undefined` 字段覆盖既有值；在每次更新时重复发送冗余的 `tool-input-available` chunk；在 `filePart` 中丢弃 `resource` 与 `resource_link` 内容块；并在多次收到 `compaction_summary_chunk` 时覆盖既有元数据。
3. **`AcpConnection` 状态、文件系统、用量、会话信息与拒答缺陷**：`src/main/ai/runtime/acp/AcpConnection.ts` 仅在本地策略评估时使用 `session/request_permission` 的 `params.toolCall`，未将其合并回 `this.toolInputs` 与时间线；在既有 `main` 的 `cwd` 解析（`#26387`）与读取字节上限（`#26390`）之上缺少 `fs/read_text_file` `line <= 0` 校验以及 `fs/write_text_file` 写入前创建父目录；在投影工具结果时于存在 `rawOutput` 时丢失 `content`/`diff`；轮次结束后忽略迟到的工具终态完成事件；在 `usage_update` 上输出静态 `revision: model` 且模型切换时不使旧读数失效；忽略 `session_info_update` 的 `title: null` 清除语义与 `updatedAt`；并在交互模式下将 `stopReason: 'refusal'` 在下游静默视为正常 `success` 轮次。
4. **缺少请求级取消信号透传**：`packages/agent-runtime-acp/src/client.ts` 未将 `AbortSignal`（`{ cancellationSignal: signal }`）传入 `agent.request(...)`，导致中止请求无法在底层发出出站 `$/cancel_request`。
5. **认证、elicitation、压缩与会话配置遗漏**：`initialize` 缺少调用方可选的 `authCapabilities` 且未暴露 `logout()`；`acpAuthMethods` 丢弃了 `AuthMethodTerminal` 的 `description`/`args`/`env`；未处理 `elicitation/complete`，且活跃对话期间禁止会话级 URL elicitation；`systemPrompt` 与 `additionalDirectories` 缺少校验、模板变量解析与透传；`speed` 与 `model_config` 类别未被识别；且 `readModels` 的推理档位范围需要测试固定。
6. **计划与子智能体缺口**：未声明 `clientCapabilities.plan` 与 `clientCapabilities.subagents`；`AcpConnection` 仅维护单个 `planPart`/`planId` 并忽略 `plan_update`/`plan_removed`；`runtime.ts` 将子会话通知当作未归属会话报错丢弃；且 `AcpTool.tsx` 对 `ToolCallContent` `type: "session"` 回退渲染原始 JSON。

## Decision

在保留现有运行时所有权边界与[原有 ACP v1 架构说明](2026-11-09-agent-runtime-acp-v1.md)不变的前提下，沿 Cherry Studio 的 6 层 ACP 栈（`@agentclientprotocol/sdk`、底层 client/host/controls、runtime/projection/desktopUpdates、主进程 `AcpConnection`/`AcpManagement`、`@shared/ai` schema 与渲染层组件）协同实施以下修复：

### (a) 将 SDK 从 2.4.0 升级至 2.12.1

- 在 `packages/agent-runtime-acp/package.json` 与 `packages/agent-runtime-pi-acp/package.json` 中将 `@agentclientprotocol/sdk` 从 `2.4.0` 升级至 `2.12.1`，并同步更新 `pnpm-lock.yaml`。
- 仅从 `@agentclientprotocol/sdk` 稳定入口导入，在 `desktopUpdates.ts` 中补全穷尽的 `SessionUpdate` 分支检查，并更新 `packages/agent-runtime-acp/README.md`。

### (b) Projection 非破坏性合并、去重与富内容保留

- **非破坏性合并 `tool_call_update`**：`packages/agent-runtime-acp/src/projection.ts` 中的 `Projection` 通过 `mergeDefinedFields` 替代浅对象展开，使 `null` 与 `undefined` 属性不再擦除既有字段。
- **工具 chunk 去重**：`Projection` 按 `toolCallId` 记录 `emittedToolInputs` 与 `emittedToolOutputs`，仅当工具名、入参或终态输出真正变化时发出 `tool-input-available` 与 `tool-output-*`。
- **保留 `resource`/`resource_link` 内容块与 `compaction_summary_chunk` 元数据**：`nonTextPart` 将 `resource` 与 `resource_link` 投影至 `RuntimeMessage.parts` 并携带 `providerMetadata.acp` 来源元数据，与 `rawOutput` 并存保留 `content`/`diff`，且 `Projection` 将 `compaction_summary_chunk` 文本累积保留在元数据中。

### (c) AcpConnection 协议与宿主回调修复

- **按接收顺序合并权限 `params.toolCall` 与迟到工具终态补全**：`AcpConnection` 在收到权限请求时按接收顺序对主会话一次性合并 `params.toolCall`（不覆盖审批期间的并发 `tool_call_update`），并在连接仍存活期间保留 `lateTools` 槽位以接收迟到的终态完成事件。
- **文件系统 `cwd` 解析、写入前创建父目录与 `line <= 0` 防护**：在既有 `main` 的 `cwd` 解析（`#26387`）与读取字节上限（`#26390`）之上，读写回调分别通过 `acpHostError.invalidRequest` 拒绝 `line <= 0` 并在写入前执行 `fs.mkdir(path.dirname(writePath), { recursive: true })`。
- **在存在 `rawOutput` 时保留 `content`/`diff`**：`AcpConnection.buildToolPart` 在两者并存时同时保留 `content`（`diff`/`content`/`terminal` 与 `diffPaths`）及 `rawOutput` 元数据。
- **`usage_update` 单调修订号并在模型变更时失效**：`AcpConnection` 记录 `contextUsageModel`，每当首次发现或切换激活模型与已记录模型不一致时发出 `status: 'unknown'` 使旧用量失效，直至收到新模型用量数据。
- **`session_info_update` 的 `title: null` 清除与 `updatedAt`**：`desktopUpdates.ts`、`AcpConnection`、`AgentSessionService` 与 `AgentSessionRuntimeService` 协同在收到 `title: null` 时清除自动生成的标题（保留手动标题）并在收到 `updatedAt` 时单调推进 `lastActivityAt`。
- **交互式 `refusal` stopReason 处理**：`AcpConnection` 在交互模式下保留已流式输出的内容，并通过多语言 `local_agent.refusal` 提示条向用户明确展示拒答通知。

### (d) client.ts 出站请求取消

- `packages/agent-runtime-acp/src/client.ts` 通过 `requestOptions(signal)`（`{ cancellationSignal: signal }`）将可选 `AbortSignal` 传入 `agent.request(...)`，实现与会话级 `interrupt` 分离的出站 `$/cancel_request` 取消能力。

### (e) 认证终端能力、元数据与登出

- `connectAcpClient.initialize()` 接收调用方传入的 `authCapabilities`；交互式 `AcpManagement` 与非无头 `AcpConnection` 握手声明 `auth.terminal: true`，通用/无头调用方则继续默认省略，直到其自身支持终端启动。
- `client.ts` 中的 `acpAuthMethods` 与 `src/shared/ai/localAgent.ts` 中的 `LocalAgentAuthMethodSchema` 区分标准 `AuthMethodTerminal`（保留 `description`、`args` 与 `env`）与旧版 `_meta['terminal-auth']`（标记 `legacy: true`）。
- 通过 `open_terminal`（`login: { acpMethodId }`）、`acpDriver.ts` / `AcpManagement.ts` 的 `resolveAcpTerminalAuth`、`localAgentCli.ts` 的 `openLocalAgentTerminal`、`CodeCliService.openTerminal` 的环境变量名合法性校验以及 `LocalAgentDirectory` / `LocalAgentLogin` 完成标准 `AuthMethodTerminal` 端到端接线（在已解析 ACP 启动参数后追加 `method.args` 并用 `method.env` 覆盖同名环境变量），同时保留 `cliLogin`、旧版 `_meta` 与 `preset.loginArgs` 兜底。
- `client.ts`、`host.ts`、`runtime.ts`、`AcpConnection.ts` 与 `AcpManagement.ts` 均受 `agentCapabilities?.auth?.logout` 门控暴露 `logout()`，并通过 `LocalAgentModelCatalog.logout`、`acpDriver.logoutLocalAcp`、`LocalAgentAuthService.logout`（同步清除持久化 `localAccount`）、IPC `ai.local_agents.logout` 与 `LocalAgentLogin` / `LocalAgentDirectory` 已登录菜单接入 UI。

### (f) Elicitation 与上下文压缩对齐

- **`elicitation/complete` 通知**：`client.ts` 注册 `methods.client.elicitation.complete` 并经 `runtime.ts` 与 `desktopUpdates.ts` 转发完成事件。
- **活跃聊天中的会话级 URL elicitation**：`client.ts`、`runtime.ts` 与 `AcpConnection.ts` 在宿主配置了 URL 确认回调且绑定请求 `AbortSignal` 时允许活跃交互会话的会话级 URL elicitation，明确拒绝未配置宿主或无头会话，并同步更新 `docs/dev/references/ai/local-agent-runtime.md`。
- **`compaction_summary_chunk` 与上游对齐**：完整保留 `main`（`#26309`）的桌面压缩处理（`desktopUpdates.ts`、`AcpConnection.ts`、`compaction.ts`、`AgentSessionRuntimeService.ts`），无重复分支，并在 `Projection` 中保留累积的 `compaction_summary_chunk` 元数据。

### (g) 启动参数、配置类别与 readModels

- **`systemPrompt` 与 `additionalDirectories` 端到端支持**：`runtime.ts`、`LocalRuntimeDriver.ts`（通过 `replacePromptVariables` 解析指令中的模板变量）、`acpDriver.ts`、`src/main/ai/runtime/types.ts` 与 `AcpConnection.ts` 对照会话能力校验并透传 `systemPrompt` 与 `additionalDirectories`，遇到服务端未宣告支持时显式报错拒绝而非静默丢弃。
- **识别 `speed` 与 `model_config` 配置类别**：`permissionMode.ts`、`client.ts`、`AcpConnection.ts` 与 `src/shared/ai/localAgent.ts` 正确识别与透传 `speed`（由 SDK `2.12.1` 稳定入口的通用 `string` 类别分支接收）与 `model_config` 配置项。
- **`readModels` 推理档位作用域**：`packages/agent-runtime-acp/src/host.ts` 中 `connectAcpManagementStdio` 的 `readModels` 仅将当前会话的 `thought_level` 推理档位选项挂载到当前激活模型，避免泄露到未选中的其他模型。

### (h) 计划与子智能体

- **多计划生命周期（`plan_update` 与 `plan_removed`）**：`client.ts` 声明 `clientCapabilities.plan: {}`；`Projection`、`desktopUpdates.ts`、`AcpConnection.ts`、`src/shared/ai/localAgent.ts`、`messagePartLayouts.ts`、`messagePartPresentation.ts` 与 `AgentPlanBlock.tsx` 在兼容旧版 `plan` 的同时管理按 `planId` 索引的 `items`/`markdown` 多计划及 `plan_removed` 删除状态。
- **子智能体与子会话路由**：`client.ts` 声明 `clientCapabilities.subagents: {}`；`Projection`、`desktopUpdates.ts`（收窄为 `Extract<SessionUpdate, { sessionUpdate: 'session_message' | 'session_message_chunk' }>` 并在 `ready` 后继续转发后台子智能体的 `subagentUpdate`）、`runtime.ts` 与 `AcpConnection.ts` 将 `subagent_update`、`session_message`/`session_message_chunk`（按 `senderMessageId`/`recipientMessageId` 去重双向镜像视图并驱动右侧面板 `prompt`/`summary`）以及子会话 `subagentUpdate`（思考、工具调用 `lastToolName`/`activeText`、`usage_update` 与文本/富媒体分片，支持在 `ToolCallContent.session` 建立 `parentToolCallId` 映射前有界缓冲）接入独立子流 `LocalSource`（`data-acp-session-message`、`data-acp-content`、`toolParentMetadata.ts`、`agentRightPaneProjection.ts` 与 `AcpSessionMessageBlock.tsx`）和根会话独立消息卡，同时 `AcpTool.tsx` 支持点击 `ToolCallContent` `type: "session"` 打开右侧子智能体流面板并在 `AgentSessionDetailsSections.tsx` 中展示子智能体摘要。

## Alternatives considered

- **继续锁定 SDK 2.4.0，仅导入 `/unstable` 或手工复制 ACP v1.35 类型**：不采用，因为 SDK `2.12.1` 已在稳定默认入口提供了所需 schema、请求方法与 `AbortSignal` 取消支持，避免与上游参数校验产生分叉。
- **仅修补 `AcpConnection` 而不修复 `Projection` 与 `client.ts`**：不采用，否则 `createAcpRuntime` 的回放／归档消费者仍会丢失 `resource`/`resource_link` 块、破坏局部 `tool_call_update` 合并、重复输出 `tool-input-available` 并丢弃子会话流量。
- **将多个 `plan_update` 折叠进同一个全局 `planPart` 槽位**：不采用，因为 ACP v1.35 通过 `planId` 区分并发或独立的多个计划，并支持 `plan_removed` 与 `markdown` 内容。
- **实现无宿主调用方的 ACP `session/list` 与 `session/delete` 封装**：不采用，Cherry Studio 已在 SQLite（`AgentSessionService`）中持久化管理会话列表与删除，且无宿主调用或清理路由消费 ACP 远端会话列表/删除。

## Consequences

- ACP 客户端与 Cherry Studio 桌面运行时全链路遵循基于 `@agentclientprotocol/sdk@2.12.1` 的稳定 ACP v1.35 协议与严格类型穷尽检查。
- 多计划状态（`items` 与 `markdown`）、子智能体子会话路由、会话级 URL elicitation、压缩摘要分片累积、请求级取消、提示词模板变量解析、安全文件路径解析以及标准 `AuthMethodTerminal` 终端登录协商与启动在运行时与 UI 层统一落地，且 `@cherrystudio/agent-runtime-acp` 保持无 Electron 依赖、默认不声明无用的 `session/list`/`session/delete`。
- 仍处于上游草案阶段的能力（`session/fork`、`session/archive`、`session/status`、`auth/status`、`providers/*`、`proxy/*`）继续留在稳定 v1.35 边界之外。

## Verification

- AC1 — 在 `packages/agent-runtime-acp` 与 `packages/agent-runtime-pi-acp` 升级 `@agentclientprotocol/sdk` 至 `2.12.1`；通过 `pnpm --filter @cherrystudio/agent-runtime-acp build && typecheck`、`pnpm --filter @cherrystudio/agent-runtime-qwen-acp build && typecheck`、`agent-runtime-acp` Vitest（`runtime.test.ts`、`lifecycle.test.ts`、`desktopWire.test.ts`：3 文件 66/66 通过）、`agent-runtime-pi-acp`（`bridge.test.ts`：1 文件 7/7 通过）以及 `connections.test.ts`。
- AC2 — 通过 `pnpm test:agent-runtime-acp`（3 文件 66/66 通过）验证 `Projection` 非破坏性合并 `tool_call_update`、chunk 去重与携带 `providerMetadata.acp` 来源元数据的 `resource`/`resource_link` 投影。
- AC3 — 通过 `pnpm test:main`（`connections.test.ts`、`AgentSessionRuntimeService.projection.test.ts` 与 `LocalAgent.test.ts`：3 文件 315/315 通过）与 `pnpm i18n:check`（138,070 条翻译通过）验证 `AcpConnection` 按接收顺序合并权限 `toolCall`、迟到工具终态补全、`line <= 0` 校验与写前创建父目录（基于 `#26387`/`#26390`）、`content`/`diff` 与 `rawOutput` 并存、`contextUsageModel` 失效、`session_info_update` 清除数据库标题与推进 `lastActivityAt` 及交互式 `refusal` 提示。
- AC4 — 通过 `packages/agent-runtime-acp/tests/desktopWire.test.ts`（3 文件 66/66 通过）验证 `client.ts` 将 `{ cancellationSignal: signal }` 传入 `agent.request(...)` 并在中止时发出出站 `$/cancel_request`。
- AC5 — 通过 `desktopWire.test.ts`（3 文件 67/67 通过）、`connections.test.ts`、`LocalAgentAuthService.test.ts`、`CodeCliService.test.ts`、`launch.test.ts`、`LocalAgentLogin.test.tsx` 与 `LocalAgentDirectory.test.tsx` 验证交互式 `auth.terminal: true` 协商（与无头模式省略）、标准与旧版 `AuthMethodTerminal` 元数据区分、`openLocalAgentTerminal` 的 `acpMethodId` 与环境变量名安全校验、`LocalAgentLogin`/`LocalAgentDirectory` 终端登录与登出 UI 及受 `agentCapabilities.auth.logout` 门控的 `logout()` / `LocalAgentAuthService.logout`。
- AC6 — 通过 `runtime.test.ts`、`desktopWire.test.ts`、`connections.test.ts` 与 `pnpm docs:check` 验证 `elicitation/complete` 通知处理、活跃聊天中的会话级 URL elicitation 与无头拒绝，以及 `docs/dev/references/ai/local-agent-runtime.md` 文档同步。
- AC7 — 通过 `runtime.test.ts`、`desktopWire.test.ts`（3 文件 66/66 通过）、`connections.test.ts` 与 `CompactionAnchorBlock.test.tsx`（6/6 通过，属于 5 个渲染测试文件 88/88 通过）验证 `Projection` 对 `compaction_summary_chunk` 元数据的累积保留以及与 `#26309` 桌面压缩逻辑的无回归协同。
- AC8 — 通过 `LocalAgent.test.ts`（`replacePromptVariables` 解析模板变量）、`connections.test.ts`（3 文件 315/315 通过，验证对未宣告 `systemPrompt`/`additionalDirectories` 的显式拒绝）与 `runtime.test.ts`（66/66）完成验证。
- AC9 — 通过 `runtime.test.ts`、`desktopWire.test.ts`、`connections.test.ts`、`pnpm run typecheck:node` 与 `pnpm run typecheck:web`（均退出 0）验证 `speed`（由 SDK `2.12.1` 通用字符串类别分支接收）与 `model_config` 类别及 `readModels` 当前激活模型的 `thought_level` 推理档位挂载。
- AC10 — 通过 `runtime.test.ts`（66/66）、`connections.test.ts`（315/315）、`AgentPlanBlock.test.tsx`（2/2）与 `messagePartLayouts.test.ts`（33/33）验证 `clientCapabilities.plan: {}`、`plan_update`（`items` 与 `markdown`）与 `plan_removed`。
- AC11 — 通过 `agent-runtime-acp`（`runtime.test.ts`、`lifecycle.test.ts`、`desktopWire.test.ts`：3 文件 66/66 通过）、`pnpm test:main`（`connections.test.ts`、`AgentSessionRuntimeService.projection.test.ts`、`LocalAgent.test.ts`：3 文件 317/317 通过）、`pnpm test:renderer`（`AcpSessionMessageBlock.test.tsx`、`AgentPlanBlock.test.tsx`、`messagePartLayouts.test.ts`、`AcpTool.test.tsx`、`agentRightPaneProjection.test.ts`、`AgentSessionDetailsSections.test.tsx`：6 文件 120/120 通过）与 `oxlint --deny-warnings`（20 个改动文件 0 警告 0 错误）验证 `clientCapabilities.subagents: {}`、`subagent_update`、后台 `subagentUpdate` 子流路由、`session_message`/`session_message_chunk` 双向合并与右侧面板摘要，以及可点击打开子智能体流的 `AcpTool.tsx` 卡片。
- AC12 — 通过 `pnpm docs:check-pairing --write`、`pnpm docs:check`（全部 7 项通过）、`git diff --check` 与针对 `architecture/2026-12-05-acp-v1-completeness.md` 的 `checkAgentNoteTransition`（`errors: []`，完整匹配 `AC1`–`AC12`）验证文档与迁移规则；全仓库命令 `pnpm agent-notes:check-transition --base acp-v1/spec` 当前因基线 `main` 既有的 `architecture/2026-11-13-command-approval-policy.md` 重复条目而报错（未改动该无关文件）。
