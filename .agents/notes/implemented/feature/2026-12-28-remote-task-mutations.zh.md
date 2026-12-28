# Agent Note: 远程定时任务变更与执行控制

Status: implemented

[English](2026-12-28-remote-task-mutations.md) | 中文

## 问题

[远程任务 API 与结果发现](2026-11-12-remote-task-api.md)交付了五项只读定时任务查询，并有意推迟了任务增删改与执行控制。已配对的远程客户端可以查看定时任务和运行记录，但无法创建、编辑、暂停、恢复、删除任务，也无法手动触发或取消运行。

直接接入既有桌面端服务还存在三项归属缺口：`AgentJobsService.runTask` 仅返回裸 `boolean` 而无权威 `runId`，`JobManager.cancel` 缺少任务或智能体归属校验，任务变更也缺少强类型领域错误契约、事务内工作区存在性校验和乐观并发保护。

## 决策

在既有智能体授权下新增七项定时任务变更与执行控制 RPC 作为向后兼容的 v1 扩展，不新增任何 `connection.hello` 能力标志（与[远程任务 API 与结果发现](2026-11-12-remote-task-api.md)保持一致），继续以 `packages/remote-protocol/src/agent/tasks.ts` 作为严格传输层 schema 的单一来源：

- 直接幂等 RPC：`agent.tasks.pause`、`agent.tasks.resume`（执行严格调度状态校验，拒绝 `completed` 和 `missed` 状态任务）以及 `agent.tasks.update`（局部更新，要求至少提供一个可变字段，支持可选 `expectedUpdatedAt` 乐观并发校验，并保留桌面端 `channelIds` 订阅且不暴露于传输层契约）。
- 持久化 `commandId` 命令 RPC：`agent.tasks.run`、`agent.tasks.runs.cancel`、`agent.tasks.create` 和 `agent.tasks.delete`（支持可选 `deleteConversations`）。规范化命令编码防止携带不同参数的 `commandId` 重用。

所有领域不变量由主进程归属服务（`AgentJobsService`、`AgentTaskService`、`AgentChannelService`）持有，`src/main/services/remoteAccess/agentTaskMutations.ts` 保持薄适配层，负责编译期穷尽映射、按 `taskId` 操作的服务端 `agentId` 解析以及 `await` 后的 `requireAgent()` 复检：

- 引入封闭的 12 码 `AgentTaskDomainError` 联合类型并穷尽映射至 `RemoteFailure['reason']`，同时补齐 `notDoctorAgent`、本地智能体启用状态校验以及事务内 `agentWorkspaceService.getRowByIdTx` 工作区校验。
- 新增事务化 `createTaskTx` + `afterTaskCreated` 与 `runTaskTx` + `afterTaskRunEnqueued`。`runTaskTx` 在写入命令回执的同一 SQLite 事务内完成作业入队与排队审计行记录（`agentTaskRunService.recordQueuedTx`），使返回的 `runId` 可立即通过 `agent.tasks.runs.get` 读取，避免与提交后微任务竞态。
- 新增串行化 `cancelTaskRun`，在取消前校验任务可见性、运行记录归属、作业类型/调度标识及活跃运行状态。
- 传输层 `timeoutMinutes` 用 `0` 表示无超时（映射至内部 `null`）或 `[1..10080]` 分钟（7 天上限，避免 32 位定时器溢出）。

## 备选方案

- 在 `connection.hello` 中新增扁平的按特性任务变更版本标志被否决，以与[远程任务 API 与结果发现](2026-11-12-remote-task-api.md)（"不新增 hello 标志"）保持一致并避免 `connection.hello` 标志膨胀；客户端在旧版主机上依赖 JSON-RPC `METHOD_NOT_FOUND`。
- 直接调用原有 `AgentJobsService.runTask` 并从 `listTaskRuns` 猜测最新运行记录被否决，因为并发的定时触发或手动触发会产生竞态并破坏 `commandId` 幂等性。
- 在远程契约中暴露桌面端 `channelIds` 被否决，因为渠道路由归桌面端所有且涉及独立配置范围。
- 将任务变更拆分为新的配对授权或升级协议至 v2 被否决，因为既有智能体授权与增量 RPC 方法即可保持完整的 v1 兼容性。

## 验证

- AC1 — `packages/remote-protocol/src/agent/tasks.ts`、`packages/remote-protocol/src/agent.ts` 与 `packages/remote-protocol/tests/tasks.test.ts` 在不改动 `connection.hello` 的前提下验证严格 schema（`timeoutMinutes` 为 `0` 或 `[1..10080]`、拒绝私有字段）及规范化命令标识编码。
- AC2 — `src/main/ai/agents/AgentJobsService.ts`、`src/main/services/remoteAccess/agentTaskMutations.ts`、`src/main/ai/agents/__tests__/AgentJobsService.test.ts` 与 `src/main/services/remoteAccess/__tests__/agentTaskMutations.test.ts` 验证 `runTaskTx` 原子入队与排队审计行写入，确保 `agent.tasks.run` 返回的权威 `runId` 可立即由 `agent.tasks.runs.get` 读取且满足 `commandId` 重放幂等性。
- AC3 — `src/main/ai/agents/AgentJobsService.ts`、`src/main/services/remoteAccess/agentTaskMutations.ts`、`src/main/ai/agents/__tests__/AgentJobsService.test.ts` 与 `src/main/services/remoteAccess/__tests__/agentTaskMutations.test.ts` 验证串行化 `cancelTaskRun` 归属校验、非任务作业拒绝以及 `agent.tasks.runs.cancel` 对非活跃运行的 `CONFLICT` 处理。
- AC4 — `src/main/ai/agents/AgentJobsService.ts`、`src/main/data/services/AgentTaskService.ts`、`src/main/data/services/AgentChannelService.ts`、`src/main/ipc/handlers/ai.ts`、`src/main/services/remoteAccess/agentTaskMutations.ts`、`src/main/ai/agents/__tests__/AgentJobsService.test.ts` 与 `src/main/services/remoteAccess/__tests__/agentTaskMutations.test.ts` 验证 `createTaskTx`/`afterTaskCreated`、`updateTask`（`expectedUpdatedAt` 冲突检测与桌面端 `channelIds` 保留）、严格 `pauseTask`/`resumeTask` 状态转换以及 `deleteTask` 在 `deleteConversations` 会话忙碌时的 `CONFLICT`。
- AC5 — `src/main/ai/agents/AgentJobsService.ts`、`src/main/data/services/AgentTaskService.ts`、`src/main/services/remoteAccess/agentTaskMutations.ts`、`src/main/services/remoteAccess/agentHandlers.ts`、`src/main/ai/agents/__tests__/AgentJobsService.test.ts` 与 `src/main/services/remoteAccess/__tests__/agentTaskMutations.test.ts` 验证 12 码 `AgentTaskDomainError` 映射、`notDoctorAgent` 与本地智能体启用状态守卫、事务内工作区校验、服务端 `agentId` 解析以及 `await` 后的 `requireAgent()` 强制校验。
- AC6 — `packages/remote-protocol/README.md`、`.changeset/remote-protocol-task-mutations.md`、`src/main/services/remoteAccess/__tests__/agentTaskQueries.test.ts` 与 `src/main/ipc/handlers/__tests__/ai.test.ts` 保持向后兼容的 v1 协议行为（不新增 `connection.hello` 标志，旧版主机返回 `METHOD_NOT_FOUND`）、只读任务查询、桌面端 IPC 错误映射及协议发布文档。

## 后果

远程客户端无法查看或修改任务的桌面端渠道订阅，未来若需渠道管理必须显式扩展协议契约。未携带 `expectedUpdatedAt` 的直接 `agent.tasks.update` 采用后写覆盖语义，需要冲突检测的客户端必须传入上次读取的 `updatedAt`。由于不新增 `connection.hello` 能力标志，旧版主机对这七项方法会返回 JSON-RPC `METHOD_NOT_FOUND`；移动端客户端应与 `@cherrystudio/remote-protocol` 次版本发布协调落地，并在旧版主机上妥善处理 `METHOD_NOT_FOUND`。
