# Agent Note: ACP v1.35 协议完整性与缺陷修复

Status: implemented

[English](2026-12-05-acp-v1-completeness.md) | 中文

## Problem

在本次改造前，Cherry Studio 的 [ACP v1 运行时适配器](2026-11-09-agent-runtime-acp-v1.md)及其桌面宿主（`AcpConnection`、`AcpManagement`、共享 schema 与渲染组件）固定依赖 `@agentclientprotocol/sdk@2.4.0`。将稳定版 SDK 升级至 `2.12.1`（对应 ACP v1.35）会引入一批 6 层 ACP 栈尚未声明、协商、路由或渲染的协议能力与消息变体；同时，代码审查也暴露出现有实现跨层存在多项正确性缺陷：

1. **SDK 版本滞后**：`packages/agent-runtime-acp` 与 `packages/agent-runtime-pi-acp` 锁定 `2.4.0`，缺少 v1.35 的认证终端与登出、`elicitation/complete`、`compaction_summary_chunk`、`session/list` 与 `session/delete`、`systemPrompt`、`additionalDirectories`、`speed` 与 `model_config` 配置类别、`plan_update`/`plan_removed`、`subagent_update`/`session_message`/`session_message_chunk` 以及 `ToolCallContent.session` 类型与辅助定义。
2. **`Projection` 数据丢失与重复块垃圾**：`packages/agent-runtime-acp/src/projection.ts` 中的 `Projection` 使用浅对象展开（`{ ...prev, ...update }`）合并 `tool_call_update`，导致 `null`/`undefined` 字段覆盖既有值；在每次更新时重复发送冗余的 `tool-input-available` chunk；并在 `filePart` 中丢弃 `resource` 与 `resource_link` 内容块。
3. **`AcpConnection` 状态、文件系统、用量、会话信息与拒答缺陷**：`src/main/ai/runtime/acp/AcpConnection.ts` 仅在本地策略评估时使用 `session/request_permission` 的 `params.toolCall`，未将其合并回 `this.toolInputs` 与时间线；在交互模式 `fs/read_text_file` 中跳过基于 `cwd` 的路径解析、缺少 `line <= 0` 校验，且在 `fs/write_text_file` 中直接写入原始 `params.path` 而未解析 `cwd` 或创建父目录；在投影工具结果时于存在 `rawOutput` 时丢失 `content`/`diff`；在 `usage_update` 上输出静态 `revision: model` 且模型切换时不使旧读数失效；忽略 `session_info_update` 的 `title: null` 清除语义与 `updatedAt`；并在交互模式下将 `stopReason: 'refusal'` 在下游静默视为正常 `success` 轮次。
4. **缺少请求级取消信号透传**：`packages/agent-runtime-acp/src/client.ts` 未将 `AbortSignal` 传入 `agent.request(...)`，导致中止请求无法在底层发出出站 `$/cancel_request`。
5. **认证、elicitation、压缩与会话配置遗漏**：`initialize` 未声明 `clientCapabilities.auth.terminal` 且未暴露 `logout()`；`acpAuthMethods` 丢弃了 `AuthMethodTerminal` 的 `description`/`args`/`env`；未处理 `elicitation/complete`，且活跃对话期间禁止会话级 URL elicitation；`compaction_summary_chunk` 被直接丢弃；未暴露 `session/list` 与 `session/delete`；`systemPrompt` 与 `additionalDirectories` 缺少端到端校验与透传；`speed` 与 `model_config` 类别未被识别；且 `readModels` 的推理档位行为需要核对。
6. **计划与子智能体缺口**：未声明 `clientCapabilities.plan` 与 `clientCapabilities.subagents`；`AcpConnection` 仅维护单个 `planPart`/`planId` 并忽略 `plan_update`/`plan_removed`；`runtime.ts` 将子会话通知当作未归属会话报错丢弃；且 `AcpTool.tsx` 对 `ToolCallContent` `type: "session"` 回退渲染原始 JSON。

## Decision

在保留现有运行时所有权边界与[原有 ACP v1 架构说明](2026-11-09-agent-runtime-acp-v1.md)不变的前提下，沿 Cherry Studio 的 6 层 ACP 栈（`@agentclientprotocol/sdk`、底层 client/host/controls、runtime/projection/desktopUpdates、主进程 `AcpConnection`/`AcpManagement`、`@shared/ai` schema 与渲染层组件）协同实施以下修复：

### (a) 将 SDK 从 2.4.0 升级至 2.12.1

- 在 `packages/agent-runtime-acp/package.json` 与 `packages/agent-runtime-pi-acp/package.json` 中将 `@agentclientprotocol/sdk` 从 `2.4.0` 升级至 `2.12.1`，并同步更新 `pnpm-lock.yaml`。
- 仅从 `@agentclientprotocol/sdk` 稳定入口导入，在 `desktopUpdates.ts` 中补全穷尽的 `SessionUpdate` 分支检查，并更新 `packages/agent-runtime-acp/README.md`。

### (b) Projection 非破坏性合并、去重与富内容保留

- **非破坏性合并 `tool_call_update`**：`packages/agent-runtime-acp/src/projection.ts` 中的 `Projection` 通过 `mergeDefinedFields` 替代浅对象展开，使 `null` 与 `undefined` 属性不再擦除既有字段。
- **工具 chunk 去重**：`Projection` 按 `toolCallId` 记录 `emittedToolInputs` 与 `emittedToolOutputs`，仅当工具名、入参或终态输出真正变化时发出 `tool-input-available` 与 `tool-output-*`。
- **保留 `resource` 与 `resource_link` 内容块**：`nonTextPart` 将 `resource` 与 `resource_link` 投影至 `RuntimeMessage.parts`（保留 URI、标题、描述、MIME 类型及内联文本/二进制内容），同时与 `rawOutput` 并存保留 `content`/`diff`。

### (c) AcpConnection 协议与宿主回调修复

- **将权限请求 `params.toolCall` 合并到已跟踪状态与时间线**：`AcpConnection`（对主会话）通过 `mergeAcpTool` 与 `applyToolContentTerminals` 合并 `params.toolCall`、更新 `toolInputs` 并发布至实时时间线，同时不覆盖由工具流接管的完成结果。
- **文件系统 `cwd` 解析、写入前创建父目录与 `line <= 0` 防护**：交互模式与无头模式的 `readTextFile`/`writeTextFile` 统一按 `cwd` 解析路径，以 `acpHostError.invalidRequest` 拒绝 `line <= 0`，并在写入前执行 `fs.mkdir(path.dirname(writePath), { recursive: true })`。
- **在存在 `rawOutput` 时保留 `content`/`diff`**：`AcpConnection.publishTool` 在两者并存时同时保留 `content`（`diff`/`content`/`terminal` 与 `diffPaths`）及 `rawOutput` 元数据。
- **`usage_update` 单调修订号并在模型变更时失效**：`AcpConnection` 按模型修订版本号维护单调递增计数器，在切换模型后使旧用量失效直至收到新模型用量数据。
- **`session_info_update` 的 `title: null` 清除与 `updatedAt`**：`desktopUpdates.ts` 提供 `sessionInfo` 回调，`AcpConnection` 正确透传 `title: null` 清除与 `updatedAt`。
- **交互式 `refusal` stopReason 处理**：`AcpConnection` 在交互模式下保留已流式输出的内容，并通过多语言 `local_agent.refusal` 提示条向用户明确展示拒答通知。

### (d) client.ts 出站请求取消

- `packages/agent-runtime-acp/src/client.ts` 通过 `requestOptions(signal)`（`{ cancellationSignal: signal }`）将可选 `AbortSignal` 传入 `agent.request(...)`，实现与会话级 `interrupt` 分离的出站 `$/cancel_request` 取消能力。

### (e) 认证终端能力、元数据与登出

- `connectAcpClient.initialize()` 在桌面/管理宿主支持时声明 `clientCapabilities.auth.terminal`。
- `client.ts` 中的 `acpAuthMethods` 与 `src/shared/ai/localAgent.ts` 中的 `LocalAgentAuthMethodSchema` 一并保留 `AuthMethodTerminal` 的 `description`、`args` 与 `env` 字段。
- `client.ts`、`host.ts`、`runtime.ts`、`AcpConnection.ts` 与 `AcpManagement.ts` 均受 `agentCapabilities?.auth?.logout` 门控暴露 `logout()`。

### (f) Elicitation 与上下文压缩

- **`elicitation/complete` 通知**：`client.ts` 注册 `methods.client.elicitation.complete` 并经 `runtime.ts` 与 `desktopUpdates.ts` 转发完成事件。
- **活跃聊天中的会话级 URL elicitation**：`client.ts`、`runtime.ts` 与 `AcpConnection.ts` 在宿主配置了 URL 确认回调且绑定请求 `AbortSignal` 时允许活跃交互会话的会话级 URL elicitation，并明确拒绝未配置宿主或无头会话。
- **`compaction_summary_chunk` 累积与转发**：`desktopUpdates.ts`、`AcpConnection.ts` 与 `src/shared/ai/compaction.ts` 按 `compactionId` 累积自动与手动 `compact()` 流程中的 `compaction_summary_chunk` 文本并填入 `CompactionAnchorData.summary`。

### (g) 会话生命周期、启动参数、配置类别与 readModels

- **协商式 `session/list` 与 `session/delete`**：`client.ts` 与 `runtime.ts` 受 `agentCapabilities?.sessionCapabilities?.list` 与 `.delete` 门控暴露 `listSessions` 与 `deleteSession`。
- **`systemPrompt` 与 `additionalDirectories` 端到端支持**：`runtime.ts`、`client.ts`、`LocalRuntimeDriver.ts`、`acpDriver.ts`、`src/main/ai/runtime/types.ts` 与 `AcpConnection.ts` 对照会话能力校验并透传 `systemPrompt` 与 `additionalDirectories`。
- **识别 `speed` 与 `model_config` 配置类别**：`permissionMode.ts`、`client.ts`、`AcpConnection.ts` 与 `src/shared/ai/localAgent.ts` 正确识别与透传 `speed` 与 `model_config` 配置项。
- **`readModels` 推理档位作用域**：`packages/agent-runtime-acp/src/host.ts` 中 `connectAcpManagementStdio` 的 `readModels` 仅将当前会话的 `thought_level` 推理档位选项挂载到当前激活模型，避免泄露到未选中的其他模型。

### (h) 计划与子智能体

- **多计划生命周期（`plan_update` 与 `plan_removed`）**：`client.ts` 声明 `clientCapabilities.plan: {}`；`Projection`、`desktopUpdates.ts`、`AcpConnection.ts`、`src/shared/ai/localAgent.ts`、`messagePartLayouts.ts`、`messagePartPresentation.ts` 与 `AgentPlanBlock.tsx` 在兼容旧版 `plan` 的同时管理按 `planId` 索引的 `items`/`markdown` 多计划及 `plan_removed` 删除状态。
- **子智能体与子会话路由**：`client.ts` 声明 `clientCapabilities.subagents: {}`；`Projection`、`desktopUpdates.ts`（收窄为 `Extract<SessionUpdate, { sessionUpdate: 'session_message' | 'session_message_chunk' }>`）、`runtime.ts` 与 `AcpConnection.ts` 处理 `subagent_update`、`session_message`、`session_message_chunk` 及子会话回调/通知路由，不再丢弃子流量或触发未归属会话错误，且 `AcpTool.tsx` 正常渲染 `ToolCallContent` `type: "session"`。

## Alternatives considered

- **继续锁定 SDK 2.4.0，仅导入 `/unstable` 或手工复制 ACP v1.35 类型**：不采用，因为 SDK `2.12.1` 已在稳定默认入口提供了所需 schema、请求方法与 `AbortSignal` 取消支持，避免与上游参数校验产生分叉。
- **仅修补 `AcpConnection` 而不修复 `Projection` 与 `client.ts`**：不采用，否则 `createAcpRuntime` 的回放／归档消费者仍会丢失 `resource`/`resource_link` 块、破坏局部 `tool_call_update` 合并、重复输出 `tool-input-available` 并丢弃子会话流量。
- **将多个 `plan_update` 折叠进同一个全局 `planPart` 槽位**：不采用，因为 ACP v1.35 通过 `planId` 区分并发或独立的多个计划，并支持 `plan_removed` 与 `markdown` 内容。

## Consequences

- ACP 客户端与 Cherry Studio 桌面运行时全链路遵循基于 `@agentclientprotocol/sdk@2.12.1` 的稳定 ACP v1.35 协议与严格类型穷尽检查。
- 多计划状态（`items` 与 `markdown`）、子智能体子会话路由、会话级 URL elicitation、压缩摘要分片累积、请求级取消与安全文件路径解析在运行时与 UI 层统一落地，且 `@cherrystudio/agent-runtime-acp` 保持无 Electron 依赖。
- 仍处于上游草案阶段的能力（`session/fork`、`session/archive`、`session/status`、`auth/status`、`providers/*`、`proxy/*`）继续留在稳定 v1.35 边界之外。

## Verification

- AC1 — 在 `packages/agent-runtime-acp` 与 `packages/agent-runtime-pi-acp` 升级 `@agentclientprotocol/sdk` 至 `2.12.1`；通过 `pnpm --filter @cherrystudio/agent-runtime-acp build && typecheck`、`agent-runtime-acp` Vitest（`runtime.test.ts`、`lifecycle.test.ts`、`desktopWire.test.ts`：SDK 层 50/50，累计 66/66）、`agent-runtime-pi-acp`（`bridge.test.ts`：6/6）以及 `connections.test.ts`（SDK 层 229/229）。
- AC2 — 通过 `pnpm test:agent-runtime-acp`（`runtime.test.ts`、`lifecycle.test.ts`、`desktopWire.test.ts`：3 文件 66/66 通过）验证 `Projection` 非破坏性合并 `tool_call_update`、chunk 去重与 `resource`/`resource_link` 投影。
- AC3 — 通过 `pnpm test:main`（`connections.test.ts` 与 `AgentSessionRuntimeService.projection.test.ts`：2 文件 293/293 通过）与 `pnpm i18n:check`（136774 条翻译通过）验证 `AcpConnection` 权限 `toolCall` 合并、`cwd` 解析/`line <= 0`/`mkdir`、`content`/`diff` 与 `rawOutput` 并存、模型变更使 `usageRevision` 失效、`session_info_update` 与交互式 `refusal` 提示。
- AC4 — 通过 `packages/agent-runtime-acp/tests/desktopWire.test.ts`（3 文件 66/66 通过）验证 `client.ts` 将 `AbortSignal` 传入 `agent.request(...)` 并在中止时发出出站 `$/cancel_request`。
- AC5 — 通过 `runtime.test.ts`（66/66）与 `connections.test.ts`（293/293）验证 `clientCapabilities.auth.terminal`、`AuthMethodTerminal` 元数据保留及受 `agentCapabilities.auth.logout` 门控的 `logout()`。
- AC6 — 通过 `runtime.test.ts` 与 `desktopWire.test.ts`（3 文件 66/66 通过）验证 `elicitation/complete` 通知处理及活跃聊天中的会话级 URL elicitation。
- AC7 — 通过 `desktopWire.test.ts`、`connections.test.ts` 与 `CompactionAnchorBlock.test.tsx`（5/5 通过，属于 5 个渲染测试文件 87/87 通过）验证自动与手动 `compact()` 流程中的 `compaction_summary_chunk` 累积与转发。
- AC8 — 通过 `runtime.test.ts` 与 `desktopWire.test.ts`（3 文件 66/66 通过）验证受 `sessionCapabilities.list` 与 `sessionCapabilities.delete` 门控的 `session/list` 与 `session/delete`。
- AC9 — 通过 `runtime.test.ts`、`desktopWire.test.ts`、`connections.test.ts`、`pnpm run typecheck:node` 与 `pnpm run typecheck:web`（均退出 0）验证 `systemPrompt`/`additionalDirectories` 协商、`speed`/`model_config` 类别及 `readModels` 当前激活模型的 `thought_level` 推理档位挂载。
- AC10 — 通过 `runtime.test.ts`（66/66）、`connections.test.ts`（293/293）、`AgentPlanBlock.test.tsx`（2/2）与 `messagePartLayouts.test.ts` 验证 `clientCapabilities.plan: {}`、`plan_update`（`items` 与 `markdown`）与 `plan_removed`。
- AC11 — 通过 `runtime.test.ts`（66/66）、`connections.test.ts`（293/293）、`AcpTool.test.tsx`（8/8）、`ReportArtifacts.test.tsx`（39/39，渲染测试 5 文件 87/87 通过）、`oxlint --deny-warnings`（0 警告 0 错误）与 `eslint` 验证 `clientCapabilities.subagents: {}`、`subagent_update`/`session_message`/`session_message_chunk`、子会话路由及 `AcpTool.tsx` 会话卡片渲染。
- AC12 — 通过 `pnpm docs:check-pairing --write`、`pnpm docs:check`（全部 7 项通过，1125 个文件 / 385 对）、`git diff --check` 与针对 `architecture/2026-12-05-acp-v1-completeness.md` 的 `checkAgentNoteTransition`（`errors: []`，完整匹配 `AC1`–`AC12`）验证文档与迁移规则；全仓库命令 `pnpm agent-notes:check-transition --base acp-v1/spec` 当前因基线 `main` 既有的 `architecture/2026-11-13-command-approval-policy.md` 重复条目而报错（未改动该无关文件）。
