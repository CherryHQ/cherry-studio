# Agent Note: 通过远程访问暴露智能体详情、增强模型元数据与运行时控制

Status: implemented

[English](2026-12-28-remote-agent-controls.md) | 中文

## 问题

远程访问此前仅暴露最小化的智能体列表项（`agentId`、`name`、`emoji`、`avatar`、`model`），在 `agent.models.list` 中剥离了模型能力、推理档位、服务等级与图标元数据，且缺少用于查询智能体详情、更新智能体级控制项、在已有会话中切换模型/推理档位/ACP 配置项以及为闲置本地会话预热控制项的远程 RPC。

## 决策

复用现有智能体授权而不新增 `connection.hello` 能力标志，并新增模块化协议子表 `packages/remote-protocol/src/agent/controls.ts`，提供 6 个幂等控制 RPC：`agent.agents.get`、`agent.agents.updateControls`、`agent.sessions.setModel`、`agent.sessions.setEffort`、`agent.sessions.setConfigOption` 与 `agent.sessions.prepareControls`。同时在 `.looseObject()` schema 上以可选字段增强 `agent.agents.list`、`agent.models.list`（`modelOptionSchema`）、`agent.sessions.create`（可选 `effort`）与 `sessionSchema.controls`，确保 v0/v1 对端向后兼容。

所有校验、持久化、忙碌状态保护与高风险确认门禁均归属主进程领域服务（`AgentSessionService.updateLocalModel` / `updateLocalModelTx` 与 `ensureTraceIdTx` 均保持 `updatedAt` 不变；`AgentSessionRuntimeService` 拥有 `setSessionModel`、仅限 ACP 的 `prepareLocalSessionControls`、`saveLocalSessionEffortOverride`、`setIdleLocalThoughtLevel`、`assertFullAccessConfirmation`、`setLocalConfigOption` 以及基于不可变快照的 `onLocalSessionUpdated`）。薄封装的 `remoteAccess` 处理器（`agentControlHandlers.ts`）将 `agent.sessions.setEffort` 覆盖至内置（`claude-code`、`pi-durable`）与本地（`claude`、`codex`、`cursor`、`acp`）会话，拒绝内置智能体将默认模型清空为 `null`，在缺少 `confirmedFullAccess` 或 `confirmedRisk` 时将领域层 `ConfirmationRequiredError` 映射为带 `{ confirmationRequired: true }` 的 `CONFLICT`，在异步 `await` 后复核授权，并通过完备映射表 `controlMappers.ts` 完成协议转换。此外，创建会话时的 `effort` 覆写保存在 `CacheService`（`local_agent.session_overrides` 防抖持久化缓存）而非 SQLite 中，因此幂等重试 `agent.sessions.create` 会在覆写缺失时安全补写，且不会覆盖后续用户修改。

显式保障传输隐私与字节预算：`agentLocalRuntimeSummarySchema` 采用严格白名单（绝不暴露 `env`、`args`、`executableOverride`、账号凭据或宿主路径），`instructions` 限制在 `AGENT_INSTRUCTIONS_MAX_BYTES`（16 KiB UTF-8）以内并在截断时设置 `instructionsTruncated`，资源列表（`mcps`、`skills`、`knowledgeBases`）各限 200 项，`agent.sessions.list` 省略 `controls`，`boundSessionControls` 将 `session.controls` 压缩至 6 KiB UTF-8 以内以保证 `session.updated` 事件批次低于 16 KiB 且不递增 `historyRevision`。

## 备选方案

- 在 `connection.hello` 中新增扁平的按功能拆分的控制版本号标志被否决，以避免握手标志蔓延（遵循 [远程任务 API](2026-11-12-remote-task-api.md) 的惯例），因为增量元数据由字段存在性驱动，且新方法在旧版宿主上可通过 JSON-RPC `METHOD_NOT_FOUND` 降级。
- 将控制项修改纳入 `commandId` 回执机制被否决，因为期望态配置编辑本身幂等，纳入回执会消耗每台设备 10,000 条命令回执的日志配额。
- 将风险确认门禁或模型切换逻辑放在 `remoteAccess` 处理器内被否决，因为这会在主进程领域归属之外重复业务规则。
- 在每条 `agent.sessions.list` 返回项中携带 `controls` 同样被否决，因为冗长的 ACP `configOptions` 会挤占 62 KiB 分页预算。

## 验证

- AC1 — `packages/remote-protocol/src/agent/controls.ts`、`packages/remote-protocol/src/agent/methods.ts`、`packages/remote-protocol/src/agent/resources.ts`、`packages/remote-protocol/src/agent.ts` 与 `packages/remote-protocol/tests/controls.test.ts` 验证了全部 6 个查询型控制 RPC schema、`agent.sessions.create` 的可选 `effort` 以及 v0/v1 协议兼容性，且不引入新的 `connection.hello` 能力标志。
- AC2 — `src/main/services/remoteAccess/agentControlHandlers.ts`、`src/main/services/remoteAccess/controlMappers.ts` 与 `src/main/services/remoteAccess/__tests__/agentControls.test.ts` 验证了 `agent.agents.get` 脱敏凭据与宿主路径、执行 `agentLocalRuntimeSummarySchema` 白名单，并将指令限制在 16 KiB UTF-8 内且标记 `instructionsTruncated`。
- AC3 — `src/main/services/remoteAccess/agentQueries.ts`、`src/main/services/remoteAccess/controlMappers.ts`、`src/main/services/remoteAccess/__tests__/agentControls.test.ts` 与 `src/main/services/remoteAccess/__tests__/agent.test.ts` 验证了 `agent.agents.list` 与 `agent.models.list` 的增强元数据（`agentType`、`presetId`、`modelDefaultKind`、`permissionMode`、`source`、`iconModelId`、`providerIconHint`、`effort`、`serviceTier`、`capabilities`）。
- AC4 — `src/main/ai/agentSession/AgentSessionRuntimeService.ts`、`src/main/services/remoteAccess/agentControlHandlers.ts`、`src/main/services/remoteAccess/sessionSyncBridge.ts` 与 `src/main/services/remoteAccess/__tests__/agentControls.test.ts` 验证了 `agent.agents.updateControls` 的参数校验、`confirmedFullAccess` 确认门禁、拒绝不支持模式以及不递增 `historyRevision` 的 `session.updated` 广播。
- AC5 — `src/main/data/services/AgentSessionService.ts`、`src/main/ai/agentSession/AgentSessionRuntimeService.ts`、`src/main/services/remoteAccess/agentControlHandlers.ts`、`src/main/services/remoteAccess/agentHandlers.ts`、`src/main/data/services/__tests__/AgentSessionService.test.ts`、`src/main/ai/agentSession/__tests__/AgentSessionRuntimeService.test.ts` 与 `src/main/services/remoteAccess/__tests__/agentControls.test.ts` 验证了 `agent.sessions.setModel`、`setEffort`、`setConfigOption`（含 `confirmedRisk`）、无窗口 `prepareControls`、`agent.sessions.create` 的 `effort`、忙碌会话 `CONFLICT` 保护、`updatedAt` 保持不变以及异步撤销后的 `GRANT_REVOKED` 校验。
- AC6 — `src/main/services/remoteAccess/agentQueries.ts`、`src/main/services/remoteAccess/controlMappers.ts`、`src/main/services/remoteAccess/agentJournal.ts`、`src/main/services/remoteAccess/__tests__/agentControls.test.ts` 与 `packages/remote-protocol/tests/controls.test.ts` 验证了 `agent.sessions.list` 省略 `controls`、`boundSessionControls` 将 `session.controls` 约束在 6 KiB UTF-8 以内（满足 16 KiB 事件批次预算）以及 `@cherrystudio/remote-protocol-v0` 消费方持续兼容事件与检查点解析。

## 后果

不新增 `connection.hello` 能力标志；客户端依据增量响应字段存在性识别扩展元数据，对旧版宿主调用新控制 RPC 时需处理 JSON-RPC `METHOD_NOT_FOUND`，并应通过 `agent.sessions.get`（或订阅流）而非 `agent.sessions.list` 获取 `session.controls`。由于载荷超过 6 KiB UTF-8 时 `boundSessionControls` 会裁剪尾部 `configOptions`，客户端需要妥善处理 `configOptionsTruncated`。移动端 UI 接入依赖于发布 `@cherrystudio/remote-protocol` 的 minor 版本。
