# Agent Note: ACP v1.35 协议完整性与缺陷修复

Status: proposed

[English](2026-12-05-acp-v1-completeness.md) | 中文

## Problem

Cherry Studio 的 [ACP v1 运行时适配器](../../implemented/architecture/2026-11-09-agent-runtime-acp-v1.md)及其桌面宿主（`AcpConnection`、`AcpManagement`、共享 schema 与渲染组件）目前固定依赖 `@agentclientprotocol/sdk@2.4.0`。将稳定版 SDK 升级至 `2.12.1`（对应 ACP v1.35）会引入一批 ACP 栈尚未声明、协商、路由或渲染的协议能力与消息变体；同时，代码审查也暴露出现有实现存在未接入既有稳定能力与多项跨层正确性缺陷：

1. **SDK 版本滞后与既有稳定接口未接线**：`packages/agent-runtime-acp` 与 `packages/agent-runtime-pi-acp` 仍锁定 `2.4.0`。虽然稳定版 SDK `2.4.0` 已导出 `logout`、`elicitation/complete`、认证终端元数据、`additionalDirectories`、`compaction_summary_chunk` 与 `model_config` 等方法/类型，但升级至 `2.12.1` 后才在稳定默认入口新增提供 `systemPrompt`、`plan_update`/`plan_removed`、`subagent_update`/`session_message`/`session_message_chunk` 与 `ToolCallContent.session`（并通过通用字符串类别分支兼容 `speed`）。
2. **`Projection` 数据丢失与重复块垃圾**：`packages/agent-runtime-acp/src/projection.ts` 中的 `Projection` 使用浅对象展开（`{ ...prev, ...update }`）合并 `tool_call_update`，导致 `null`/`undefined` 字段覆盖既有值；在每次更新时重复发送冗余的 `tool-input-available` chunk；在 `filePart` 中丢弃 `resource` 与 `resource_link` 内容块；且需验证 `Projection` 在收到 `compaction_summary_chunk` 与 `compaction_update` 时保留相关元数据。
3. **`AcpConnection` 状态、文件系统、用量、会话信息与拒答缺陷**：`src/main/ai/runtime/acp/AcpConnection.ts` 仅在本地策略评估时使用 `session/request_permission` 的 `params.toolCall`，未将其合并回 `this.toolInputs` 与时间线；在已合入主干的工作区路径解析（`#26387`）与读取字节上限（`#26390`）之外，`fs/read_text_file` 仍缺少 `line <= 0` 校验，且 `fs/write_text_file` 写入前未创建父目录；在投影工具结果时于存在 `rawOutput` 时丢失 `content`/`diff`；在 `usage_update` 上输出静态 `revision: model` 且模型变更时不使旧读数失效；忽略 `session_info_update` 的 `title: null` 清除语义与 `updatedAt`；并在交互模式下将 `stopReason: 'refusal'` 在下游静默视为正常 `success` 轮次。
4. **缺少请求级取消信号透传**：`packages/agent-runtime-acp/src/client.ts` 未将 `AbortSignal` 传入 `agent.request(...)`，导致中止请求无法在底层发出出站 `$/cancel_request`。
5. **认证、elicitation、压缩与会话配置遗漏**：`initialize` 缺少可配置的 `authCapabilities`（且在 Cherry UI 尚未实现终端拉起时不应默认声明 `auth.terminal: true`），`logout()` 未暴露；`acpAuthMethods` 丢弃了 `AuthMethodTerminal` 的 `description`/`args`/`env`；未处理 `elicitation/complete`，且活跃对话期间禁止会话级 URL elicitation；`compaction_summary_chunk` 被直接丢弃；`systemPrompt` 与 `additionalDirectories` 缺少端到端校验、变量解析与透传；`speed` 与 `model_config` 类别未被识别；且 `readModels` 缺少当前激活模型推理档位附加行为的显式验证。
6. **计划与子智能体缺口**：未声明 `clientCapabilities.plan` 与 `clientCapabilities.subagents`；`AcpConnection` 仅维护单个 `planPart`/`planId` 并忽略 `plan_update`/`plan_removed`；`runtime.ts` 将子会话通知当作未归属会话报错丢弃；且 `AcpTool.tsx` 对 `ToolCallContent` `type: "session"` 回退渲染原始 JSON。

本 Spec 在保持已实现的 [ACP v1 运行时适配器](../../implemented/architecture/2026-11-09-agent-runtime-acp-v1.md)记录不变的前提下，定义跨层完整修复设计，待全部验收通过后再迁移状态。

## Proposal

在保留现有运行时所有权边界的前提下，沿 Cherry Studio 的 ACP 栈（`@agentclientprotocol/sdk`、底层 client/host/controls、runtime/projection/desktopUpdates、主进程 `AcpConnection`/`AcpManagement`、`@shared/ai` schema 与渲染层组件）协同实施如下修复。

### (a) 将 SDK 从 2.4.0 升级至 2.12.1

- 将 `packages/agent-runtime-acp/package.json` 与 `packages/agent-runtime-pi-acp/package.json` 中的 `@agentclientprotocol/sdk` 从 `2.4.0` 升级至 `2.12.1`（并同步更新工作区锁文件）。
- 继续仅从 `@agentclientprotocol/sdk` 稳定入口导入；移除已被 `2.12.1` 覆盖的本地临时 schema 兼容层，直接采用 SDK 提供的 v1.35 schema 与常量。

### (b) Projection 非破坏性合并、去重与富内容保留

- **非破坏性合并 `tool_call_update`**：将 `packages/agent-runtime-acp/src/projection.ts` 中的 `{ ...this.tools.get(update.toolCallId), ...update }` 替换为保留既有字段的补丁合并辅助函数，跳过 `null` 与 `undefined` 属性，仅更新明确提供值的字段与 `sessionUpdate`。
- **避免重复发送 `tool-input-available`**：在 `Projection` 中按 `toolCallId` 记录最近一次发出的 `{ toolName, input }`。仅当首次见到该 `toolCallId` 或 `toolName`/`rawInput` 确实发生变化时才发出 `tool-input-available`，避免在仅更新状态或输出时重复发送相同的 `tool-input-available` chunk。
- **保留 `resource` 与 `resource_link` 内容块**：扩展 `Projection.contentEvent`（不再在 `filePart` 返回 `undefined` 时静默跳过），使 `resource` 与 `resource_link` 块除保留在 `AcpNativeMessage.chunks` 外，也能保留在投影后的 `RuntimeMessage.parts` 中（含源 URI、`name`、`title`、`description`、`mimeType` 及内联内容）。同时在工具完成投影结果中与 `rawOutput` 并存保留 `content`/`diff`。

### (c) AcpConnection 协议与宿主回调修复

- **将权限请求 `params.toolCall` 按接收顺序合并到已跟踪状态与时间线**：在 `AcpConnection.hostCallbacks().permission` 中，于收到请求时将 `params.toolCall`（忽略 `null`/`undefined` 字段）一次性非破坏性地合并到 `this.toolInputs.get(id)`，关联/解绑引用的终端，更新 `this.toolInputs`，并在审批返回时不回写覆盖审批期间到达的新通知；同时在提示轮次完成后为尚未终结的工具保留原始时间线槽位以接收晚到的终态完成更新。
- **文件系统 `line <= 0` 防护与写入前创建父目录**：
  - 在保留主干既有的基于 `cwd` 路径解析（`#26387`）与读取字节限制（`#26390`）的前提下，在 `readTextFile` 中遇到 `params.line != null && params.line <= 0` 时直接返回 `acpHostError.invalidRequest(...)`，避免算出负数切片偏移或错位 `limit`。
  - 在 `writeTextFile` 中调用 `fs.writeFile` 前先执行 `await fs.mkdir(path.dirname(targetPath), { recursive: true })`。
- **在存在 `rawOutput` 时保留 `content`/`diff`**：在 `AcpConnection.publishTool`、`Projection` 与 `LocalAcpTool` 中，当两者同时存在时同时保留 `content`（包括 `diff`、`content`、`terminal` 项及 `diffPaths`）与 `rawOutput`，使 `AcpTool.tsx` 能在展示 `rawOutput` 的同时继续渲染文件差异和富内容块。
- **`usage_update` 单调修订号并在模型变更或后置发现时失效**：将 `AcpConnection.liveEvents.usage` 中的静态 `revision: model` 替换为绑定已确认用量所属模型身份的单调递增修订计数；每次接纳新的 `usage_update` 时递增计数，并在模型发现或切换产生不同激活模型时使旧读数失效直至新模型收到新的用量更新。
- **`session_info_update` 的 `title: null` 清除与 `updatedAt`**：更新 `desktopUpdates.ts`（`AcpDesktopEvents`）、`AcpConnection.ts`、`AgentSessionService.ts` 与 `AgentSessionRuntimeService.ts`，使 `session_info_update` 既处理非空字符串标题，也通过受控清除流程响应 `title: null`（清除智能体生成的会话标题，而不是忽略 `null`），并将 `updatedAt` 推进至会话元数据。
- **交互式 `refusal` stopReason 处理**：保留无头模式下 `stopReason === 'refusal'` 以 `local_agent.scheduled_refusal` 报错的行为，并在 `AcpConnection.runPrompt` 中显式处理交互模式（`!this.headless`）的 `stopReason === 'refusal'`，在保留已流式输出的局部内容与 `content-filter` 语义的同时向上呈现明确的用户可见拒答提示，而不是静默按普通 `success` 轮次结束。

### (d) client.ts 出站请求取消

- 在 `packages/agent-runtime-acp/src/client.ts` 中为 `sendPrompt` 及各发起请求的方法（`initialize`、`create`、`load`、`resume`、`authenticate`、`setMode`、`setConfigOption`、`close`、`logout`）透传可选的 `signal?: AbortSignal` 参数至 `agent.request(method, params, { cancellationSignal: signal })`（SDK `2.12.1` `dist/core/jsonrpc.d.ts` 定义的取消选项），使中止出站请求时通过 SDK 发出 `$/cancel_request`，同时保持其与 `interrupt` 中的会话级 `session/cancel` 职责分离。

### (e) 认证终端能力、元数据与登出

- 在 `connectAcpClient.initialize()` 支持可选的 `authCapabilities`，仅当宿主真正实现了带 `args` 与 `env` 的交互式终端拉起时才声明 `clientCapabilities.auth.terminal`（在 Cherry UI 尚未支持终端登录前，管理端与默认桌面端握手不声明 `auth.terminal: true`）。
- 更新 `client.ts` 中的 `acpAuthMethods(response)` 与 `src/shared/ai/localAgent.ts` 中的 `LocalAgentAuthMethodSchema`，除 `id`、`name` 与 `type` 外一并保留 `AuthMethodTerminal` 的 `description`、`args` 与 `env` 字段。
- 根据 `agentCapabilities?.auth?.logout` 在 `client.ts`（`AcpAgent`）、`host.ts`（`AcpManagementAgent`）以及 `AcpRuntime` 上按能力门控暴露 `logout()`。

### (f) Elicitation 与上下文压缩

- **`elicitation/complete` 通知**：在 `client.ts` 注册 `methods.client.elicitation.complete` 通知处理，并通过 `runtime.ts` 与 `desktopUpdates.ts` 转发至 `AcpConnection`，以便服务端通知完成时正确结束/清理挂起的 URL elicitation 等待器。
- **活跃聊天中的会话级 URL elicitation**：放宽 `client.ts`、`runtime.ts` 与 `AcpConnection.ts` 对 `CreateElicitationRequest.isUrl(params)` 的限制，当 `sessionId` 指向活跃交互会话且宿主提供了 URL 确认回调时允许会话级 URL elicitation（绑定会话/请求的 `AbortSignal`）；若未配置回调或处于无头（`headless`）模式，则以 `RequestError.invalidParams` / `acpHostError.invalidRequest` 拒绝。
- **`compaction_summary_chunk` 对齐与复用**：上游主干（`#26309`）已在 `desktopUpdates.ts`、`AcpConnection.ts`、`compaction.ts` 与 `AgentSessionRuntimeService.ts` 中实现桌面端 `compaction_summary_chunk` 累积、upsert `completed`、并发摘要保留与空闲 `/compact` 锚点持久化；本栈完整保留该上游实现不做重复改写，并补充验证 `Projection`／回放路径保留 `compaction_summary_chunk` 与 `compaction_update` 元数据。

### (g) 启动参数、配置类别与 readModels

- **`systemPrompt` 与 `additionalDirectories` 端到端支持**：在 `NewSessionRequest`、`LoadSessionRequest`、`ResumeSessionRequest`、`runtime.ts`（`validateConfiguration`）、`LocalRuntimeDriver.ts`（复用共享模板变量解析器先解析如 `{{date}}` 等提示词变量）以及 `AcpConnection` 中端到端支持 `systemPrompt` 与 `additionalDirectories`。当智能体未在 `sessionCapabilities` 中声明对应支持（或仅支持 append 却请求 `override`）时明确拒绝，而不是静默丢弃用户配置。
- **识别 `speed` 与 `model_config` 配置类别**：在 `permissionMode.ts`、`client.ts`、`AcpConnection.readConfigOptions` 以及 `src/shared/ai/localAgent.ts` 的 `LocalAgentConfigOption` 中识别 `speed` 与 `model_config` 类别。需说明：SDK `2.12.1` 仅在 `/unstable` 类型声明中显式列出 `speed` 字面量，其稳定默认入口通过通用 `string` 类别分支接收 `"speed"` 值。
- **`readModels` 推理档位作用域**：确认 `packages/agent-runtime-acp/src/host.ts` 中 `connectAcpManagementStdio` 的 `readModels` 仅将提取的会话级 `thought_level` 推理档位选项挂载到提供该选项的当前激活模型，不向未选中的其他目录模型泄漏未经验证的档位。

### (h) 计划与子智能体

- **多计划生命周期（`plan_update` 与 `plan_removed`）**：
  - 在 `connectAcpClient.initialize()` 中声明 `clientCapabilities.plan: {}`。
  - 在 `Projection`、`desktopUpdates.ts`、`AcpConnection`、`LocalAgentPlanSchema` / `CherryDataPartTypes['agent-plan']` 及渲染层（`AgentPlanBlock.tsx`、`MessagePartsRenderer.tsx`、`messagePartLayouts.ts`）中，在兼容旧版 `plan` 的同时支持按 `planId` 索引的 `plan_update`（包含结构化 `items` 与可选 `markdown`）以及 `plan_removed`。
  - 将 `AcpConnection` 中单一的 `planId`/`planPart` 字段替换为按 `planId` 索引的映射，使多个计划可独立更新、保留 `markdown` 并在收到 `plan_removed` 时干净移除或收尾。
- **子智能体与子会话路由**：
  - 在 `connectAcpClient.initialize()` 中声明 `clientCapabilities.subagents: {}`。
  - 在 `Projection`、`desktopUpdates.ts`、`AcpConnection` 与 `runtime.ts` 中处理 `subagent_update`、`session_message` 与 `session_message_chunk`（保持基于 SDK `2.12.1` `SessionUpdate` 的穷尽分支检查）。
  - 在 `runtime.ts` 中将属于子智能体会话（通过 `subagent_update` 或父工具关联注册的子 `sessionId`）的通知路由到所属父会话／子投影并触发 `subagent.upsert`，不再报错为未归属会话并丢弃子会话流量。
  - 扩展 `AcpConnection` 工具内容转发与 `AcpTool.tsx` 的 `ContentSchema` 以支持 `ToolCallContent` `{ type: 'session', ... }`，在工具卡片中直接渲染关联的子会话视图。

## Alternatives considered

- **继续锁定 SDK 2.4.0，仅导入 `/unstable` 或手工复制 ACP v1.35 类型**：不采用，因为 SDK `2.12.1` 已在稳定默认入口提供 `systemPrompt`、`plan_update`/`plan_removed`、`subagent_update`/`session_message*` 与 `cancellationSignal` 等契约，并通过通用字符串类别分支兼容 `speed`。
- **仅修补 `AcpConnection` 而不修复 `Projection` 与 `client.ts`**：不采用，否则 `createAcpRuntime` 的回放／归档消费者仍会丢失 `resource`/`resource_link` 块、破坏局部 `tool_call_update` 合并、重复输出 `tool-input-available` 并丢弃子会话流量。
- **将多个 `plan_update` 折叠进同一个全局 `planPart` 槽位**：不采用，因为 ACP v1.35 通过 `planId` 区分并发或独立的多个计划，并支持 `plan_removed` 与 `markdown` 内容。
- **在缺乏调用方时实现 ACP `session/list` 与 `session/delete`**：不采用，因为 Cherry Studio 已在本地 SQLite（`AgentSessionService`）维护会话列表与恢复令牌，当前桌面端与永久删除回收路径并不消费 ACP `session/list` 或 `session/delete`。

## Acceptance criteria

- AC1 — `@agentclientprotocol/sdk` 在 ACP 相关包中升级至 `2.12.1`；构建、类型检查与现有 v1 测试全部通过。(verification: unit)
- AC2 — `Projection` 在合并 `tool_call_update` 时不因 `null`/`undefined` 擦除既有字段，避免冗余重复发送 `tool-input-available`，并保留携带源元数据的 `resource`/`resource_link` 内容块。(verification: unit)
- AC3 — `AcpConnection` 按接收顺序合并 `session/request_permission` 中的 `params.toolCall` 至已跟踪工具状态、保持轮次结束后晚到工具完成的槽位可更新、在主干 `cwd` 解析（`#26387`）与读取上限（`#26390`）之上于 `fs/read_text_file` 拒绝 `line <= 0` 并在 `fs/write_text_file` 创建父目录、与 `rawOutput` 并存保留 `content`/`diff`、依据当前激活模型身份使旧 `usage_update` 失效，并将 `session_info_update` 的 `title: null` 与 `updatedAt` 透传至会话状态。(verification: unit)
- AC4 — `client.ts` 将 `AbortSignal`（`{ cancellationSignal: signal }`）透传至 `agent.request(...)`，使被中止的请求发出出站 `$/cancel_request`。(verification: unit)
- AC5 — `initialize` 仅在支持交互式终端拉起的宿主显式传入时声明 `clientCapabilities.auth.terminal`（默认管理端与桌面端握手不声明），`acpAuthMethods` 保留 `AuthMethodTerminal` 的 `description`/`args`/`env`，且在声明 `agentCapabilities.auth.logout` 时暴露 `logout()`。(verification: unit)
- AC6 — 处理 `elicitation/complete` 通知，并在宿主提供确认回调时于活跃聊天会话中支持会话级 URL elicitation。(verification: unit)
- AC7 — 在保留上游主干桌面压缩实现（`#26309`）且不回退的前提下，验证 `Projection` 在回放路径中保留 `compaction_summary_chunk` 与 `compaction_update` 元数据。(verification: unit)
- AC8 — 在能力声明时端到端支持 `systemPrompt`（含共享提示词模板变量解析）与 `additionalDirectories`，未声明支持时显式报错拒绝。(verification: unit)
- AC9 — 识别 `speed`（经 SDK `2.12.1` 通用字符串类别分支）与 `model_config` 配置类别，并确保 `readModels` 仅向当前激活模型附加会话 `thought_level` 推理档位选项，不泄漏至未选中模型。(verification: unit)
- AC10 — 声明 `clientCapabilities.plan: {}`；`plan_update`（按 `planId` 索引的 `items` 与 `markdown`）与 `plan_removed` 在 runtime、`AcpConnection` 与渲染层中干净管理多计划生命周期。(verification: unit, renderer)
- AC11 — 声明 `clientCapabilities.subagents: {}`；`subagent_update`、`session_message`、`session_message_chunk` 与 `runtime.ts` 中的子会话路由正常工作而不丢弃子流量，且 `AcpTool.tsx` 渲染 `ToolCallContent` `type: "session"`。(verification: unit, renderer)
- AC12 — 文档门禁与基于 `acp-v1/spec` 的迁移校验（`pnpm docs:check` 与直接迁移检验）通过。(verification: docs gate)

## Risks

- **SDK 2.12.1 类型收紧**：从 `2.4.0` 升级至 `2.12.1` 会扩展 `SessionUpdate`、`ToolCallContent`、`ConfigOption` 与 `AuthMethod` 联合类型；下游各 harness 包（`agent-runtime-*-acp`）及穷尽 switch 在 AC1 阶段可能需要同步调整。
- **子智能体下的临时初始化路由**：在初始化阶段或与父轮次并发期间产生更新的子会话不能污染父级临时缓冲，也不能触发虚假的未归属会话错误。
- **交互式拒答与 URL elicitation 体验**：呈现交互式 `refusal` 错误或会话内 URL 确认弹窗时，必须保留已流式输出的局部内容并遵守轮次／会话取消信号，同时不破坏无头（`headless`）模式的安全拒绝保证。
- **相对路径的 `cwd` 解析与能力校验**：将 `fs/read_text_file` 与 `fs/write_text_file` 的所有路径统一基于 `cwd` 解析、拒绝 `line <= 0`、并在未声明支持时显式拒绝 `systemPrompt`/`additionalDirectories`，会在边界违例时快速失败而非静默忽略。
