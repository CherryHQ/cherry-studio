# Agent Note: 远程定时任务变更与执行控制

Status: implemented

[English](2026-12-28-remote-task-mutations.md) | 中文

## 问题

[远程任务 API 与结果发现](2026-11-12-remote-task-api.md)交付了五项只读定时任务查询，并有意推迟了任务增删改与执行控制。已配对的远程客户端可以查看定时任务和运行历史，但无法创建、编辑、暂停、恢复、删除任务，也无法手动触发或取消运行。

将远程 RPC 直接接入既有桌面端服务还暴露出五项领域归属缺口：`AgentJobsService.runTask` 仅返回裸 `boolean` 而无权威 `runId`；`JobManager.cancel` 缺少任务或智能体归属校验；任务变更缺少强类型领域错误契约、事务内工作区校验与乐观并发令牌；`pauseTask` / `updateTask` / `resumeTask` 未与 `deleteTask` 的异步清理串行化，也未在获取按任务互斥锁后复检已撤销授权；且 `job_schedule.updatedAt` 仅在会话绑定触达时单调递增，未覆盖所有调度写入路径。

## 限界上下文与领域模型

两个限界上下文通过严格的传输层契约边界协作：

- **远程访问协议与命令准入（`@cherrystudio/remote-protocol/agent`、`RemoteCommandService`、`agentHandlerContext`、`agentTaskMutations`）**：在既有 `agent` 能力授权下定义七项增量 `commandMethod` RPC（`agent.tasks.create`、`agent.tasks.update`、`agent.tasks.delete`、`agent.tasks.pause`、`agent.tasks.resume`、`agent.tasks.run`、`agent.tasks.runs.cancel`）。每项变更携带调用方生成的 `commandId`；规范化命令标识（`encodeAgentCommand`）仅剥离 `commandId`，保留并发前提（`expectedUpdatedAt`）参与幂等摘要计算。持久化 `CommandReceipt`（`accepted | applied | rejected | interrupted`）存于 `remote_command` 表，并通过 `agent.commands.get` 对账。
- **智能体定时任务领域（`AgentJobsService`、`AgentTaskService`、`AgentTaskConversationService`、`JobScheduleService`、`AgentTaskRunService`、`AgentChannelService`、`JobManager`）**：将每项定时任务建模为 `job_schedule` 中由活跃且非医生智能体（`jobInputTemplate.agentId`）拥有的 `agent.task` 记录，关联 `agent_task_conversation` 中的可选粘性会话链接、`agent_channel_task` 中的桌面端渠道订阅、`job` 中的执行记录以及 `agent_task_run` 中的持久化运行审计记录。
- **核心领域概念与标识**：
  - `TaskId`（`job_schedule.id`）：不透明任务标识；按 `taskId` 执行的远程变更均在服务端解析 `agentId`，并拒绝客户端传入 `agentId`。
  - `RunId`（`job.id` / `agent_task_run.id`）：在与 `agent.tasks.run` 命令回执和排队审计行相同的 SQLite 写事务内分配的权威运行标识。
  - 并发令牌（`job_schedule.updatedAt`）：跨全部调度写入与粘性会话绑定/解绑触达共享的单调递增毫秒时间戳（`CASE WHEN updated_at >= now THEN updated_at + 1 ELSE now END`），对外投影为 ISO `updatedAt` 并通过 `expectedUpdatedAt` 校验。
  - `timeoutMinutes`：传输层 `0` 表示无超时（内部存为 `0` / IPC `null`），或 `[1..10080]` 分钟（7 天上限，防止 32 位 `setTimeout` 溢出）。
  - `AgentTaskDomainError`：封闭的 12 码领域错误联合类型（`AGENT_NOT_FOUND`、`AGENT_DISABLED`、`TASK_NOT_FOUND`、`WORKSPACE_NOT_FOUND`、`CONVERSATION_NOT_FOUND`、`RESERVED_PROMPT`、`TRIGGER_INVALID`、`NAME_CONFLICT`、`TASK_STATE_CONFLICT`、`RUN_NOT_FOUND`、`RUN_NOT_ACTIVE`、`STALE_REVISION`），在远程适配层穷尽映射为 `RemoteFailure['reason']`，并在桌面端 IPC（`ai.ts`）中转换 `TRIGGER_INVALID`。

## 归属与边界

- **传输层 Schema 权威**：`packages/remote-protocol/src/agent/tasks.ts` 持有严格输入校验、私有字段拒绝（`channelIds`、按 `taskId` 方法中的客户端 `agentId`、`external` 触发器）以及 `commandMethod` 声明，不新增任何 `connection.hello` 能力标志。
- **远程适配层边界（`src/main/services/remoteAccess/agentTaskMutations.ts`）**：仅作薄转换与鉴权层。负责 DTO 转换、对 `AgentTaskDomainError` / `AgentSessionArchiveBusyError` / `DataApiError` 的穷尽错误映射，在入口处、获取 `taskLocks` 后变更/准入前以及每次 `await` 后强制调用 `ctx.access.requireAgent()`，不直接读写 SQLite 表。
- **命令与串行化权威（`AgentJobsService`）**：桌面端 IPC、MCP 自治工具与远程访问的唯一任务变更命令归属服务。持有按任务非重入互斥锁 `taskLocks`（`KeyedMutex`）、事务原语（`createTaskTx` + `afterTaskCreated`、`updateTaskTx` + `afterTaskUpdated`、`runTaskNow`）及串行化控制方法（`pauseTask`、`deleteTask`、`cancelTaskRun`、`withTaskLock`）。
- **调度时间戳权威（`JobScheduleService`）**：持有 `job_schedule` 持久化及唯一的 `monotonicUpdatedAt(now)` SQL 表达式，供全部非静默写入方（`updateTx`、`setEnabledTx`、非静默 `setMetadataTx`、`markFiredTx`、`setNextRunTx`、`setLastRunTx`、`touchUpdatedAtTx`）共用；同时 `setMetadataTx(..., { silent: true })` 显式自赋值 `updatedAt: jobScheduleTable.updatedAt`，抑制 Drizzle `$onUpdate(() => Date.now())` 导致的时间戳回退。
- **关系与投影权威**：`AgentTaskConversationService` 持有 `agent_task_conversation` 链接并在绑定/解绑时触达 `job_schedule.updatedAt`；`AgentChannelService` 持有桌面端渠道订阅（对远程客户端不可见且在远程更新时原样保留）；`AgentTaskService` 持有读侧可见性（`notDoctorAgent`、未入回收站智能体校验、事务内 `getTaskByIdTx` / `getTaskOwnerStateTx`）。

## 不变量

- **持久化至多一次命令标识**：全部任务变更均要求 `commandId`。完全一致的重试直接返回已持久化回执，不再重复执行领域副作用或提交后定时器同步；同一 `commandId` 携带不同参数（含不同的 `expectedUpdatedAt`）必然返回 `IDEMPOTENCY_CONFLICT`。
- **纯 SQLite 变更的单事务回执与状态提交**：`agent.tasks.create`、`agent.tasks.update` 与 `agent.tasks.run` 经由 `ctx.applyCommand` 在同一 SQLite 写事务内完成准入、领域表写入与 `CommandReceipt` 结算；提交后定时器同步与读模型通知严格在提交后且仅当 `applied === true` 时执行。
- **权威 `runId` 立即可读**：`agent.tasks.run` 在命令回执所在的同一事务内完成 `agent.task` 作业入队与 `agent_task_run` 的 `queued` 审计行写入，使紧随其后的 `agent.tasks.runs.get` 不会与 `JobManager.enqueueTx` 的提交后微任务产生竞态，同时入队成员通知仍仅由 `JobManager` 提交后观察器发布一次。
- **按任务互斥串行化**：`deleteTask`、`pauseTask`、`runTaskNow`、`runTask`、`cancelTaskRun` 以及远程 `agent.tasks.update` / `agent.tasks.resume` 均按 `taskId` 串行于 `AgentJobsService.taskLocks`，防止运行、编辑、暂停或恢复穿插进入 `deleteTask` 的异步会话关闭与作业取消窗口。
- **获锁后授权复检**：所有等待 `taskLocks` 的远程变更在获取锁之后、准入或写入状态之前均再次校验 `ctx.access.requireAgent()`，确保已撤销授权无法在锁释放后入队作业或修改任务。
- **单调递增乐观并发令牌**：对 `job_schedule` 的每次非静默写入及 `AgentTaskConversationService` 的每次绑定/解绑，在当前值大于等于 `Date.now()` 时均至少推进 `+1 ms`；同毫秒内的多次编辑或会话归档/恢复解绑绝不会与先前颁发的 `expectedUpdatedAt` 令牌碰撞或回退。
- **绑定会话的工作区一致性**：只要任务绑定了会话（`reuseSessionId`），该会话的工作区即对 `jobInputTemplate.workspace` 具有权威性——包括 `updateTask` 同时重传已绑定 `reuseSessionId` 与不同 `workspace` 字段的场景。
- **归属可见性与按执行边界收窄的本地智能体守卫**：隐藏的医生智能体与已入回收站/不存在的智能体对外均不可区分（`NOT_FOUND`）。已禁用的本地智能体禁止执行产生类操作（`create`、`resume`、`run` → `TARGET_UNAVAILABLE`），且不会被 `deleteTask` 失败回滚重新启用，而编辑与暂停既有已暂停任务仍被允许且不会启动定时器。
- **严格的运行取消归属校验**：`cancelTaskRun` 在调用 `JobManager.cancel` 前校验任务可见、存在归属该 `taskId` 的非 `missed` 运行记录、底层 `job` 满足 `type === 'agent.task'` 且 `scheduleId === taskId`，以及运行和作业均处于活跃（非终态）状态。
- **桌面端渠道隔离**：远程 `agent.tasks.create` 与 `agent.tasks.update` 均不传递 `channelIds`（`undefined`），使桌面端渠道订阅在远程契约下不可见且完整保留。

## 生命周期、故障与恢复

- **创建（`agent.tasks.create`）**：经严格 Zod schema 校验 → 在 `ctx.applyCommand` 内执行 `createTaskTx`（校验活跃非医生智能体、保留心跳提示词、已注册用户工作区存在性、绑定会话归属、触发器合法性与名称唯一性）→ 领域错误时回滚事务并写入持久化 `rejected` 回执 → 提交后执行 `afterTaskCreated`（广播读模型通知并调用 `syncJobScheduleTimerById`）。若进程在 SQLite 提交与 `afterTaskCreated` 之间崩溃，启动调度恢复会为已提交行重新装载定时器。
- **更新（`agent.tasks.update`）**：获取 `taskLocks(taskId)` → 复检 `requireAgent()` → 在 `ctx.applyCommand` 内执行 `updateTaskTx`（在事务内比对 `expectedUpdatedAt`，保留无关元数据与桌面端 `channelIds`，提供未来触发器时清除 `missed` 标记，保持绑定会话工作区一致，并与 `agent.tasks.create` 一致仅在持久化回执中结算 `{ taskId }`，避免在提交后定时器重装前冻结易变的 `nextRunAt` / `updatedAt`）→ 提交后在释放锁前调用 `afterTaskUpdated`，确保紧随其后的 `agent.tasks.get` 返回定时器重装后的权威详情。
- **暂停 / 恢复（`agent.tasks.pause` / `agent.tasks.resume`）**：串行于 `taskLocks(taskId)`，强制 `strictState: true`（以 `CONFLICT` 拒绝 `completed` 与 `missed` 状态任务），恢复时清除熔断暂停标记，并对已暂停/已启用任务保持幂等而不重置定时间隔相位。因使用 `ctx.command`，若在 DB 写入与回执结算之间异常崩溃，启动时 `remoteCommandService.interruptPending()` 会将其修复为 `interrupted`，客户端通过 `agent.tasks.get` 与 `agent.commands.get` 对账。
- **手动运行（`agent.tasks.run`）**：进入 `runTaskNow`（`taskLocks(taskId)`）→ 复检 `requireAgent()` → 在 `ctx.applyCommand` 内以设备/授权/命令维度的 `idempotencyKey`（`missed` 一次性任务使用 `agent-task-missed:<taskId>:<at>`）执行 `runTaskTx`，原子完成作业入队、更新 `lastRun` / `markFired`（过期 `once`）及写入 `queued` 审计行。提交后微任务负责派发并发布单次入队成员通知；微任务前崩溃留下的 `pending` 作业由启动恢复接管。
- **取消运行（`agent.tasks.runs.cancel`）**：经 `cancelTaskRun` 获取 `taskLocks(taskId)` → 复检 `requireAgent()` → 校验任务/运行/作业归属与活跃状态 → 等待 `JobManager.cancel` 并将结果映射为 `'cancelled' | 'timed_out'`（`'not-cancellable'` 映射为 `CONFLICT`）。
- **删除（`agent.tasks.delete`）**：经 `deleteTask` 获取 `taskLocks(taskId)` → 复检 `requireAgent()` → 暂停调度 → 委托 `AgentLifecycleService.deleteTaskWithSessions`（在 `onAdmitted` 中取消活跃作业、清理运行会话并按需归档关联会话）。若关联会话正忙（`AgentSessionArchiveBusyError`），删除以 `CONFLICT` 回滚，且仅当归属智能体仍为 `'active'` 时恢复 `enabled`（若本地智能体在删除挂起期间被禁用，则保持暂停并写入 `agentTrash.resumeOnRestore = true`）。

## 可证伪假设与复审条件

- **假设 1**：桌面端渠道订阅仍由桌面端配置，P0 移动端任务编排暂不需要管理渠道。*复审条件*：移动端需要查看或指派任务通知渠道，届时需显式扩展远程渠道引用契约并评审授权范围。
- **假设 2**：客户端可通过旧版主机返回的 JSON-RPC `METHOD_NOT_FOUND` 识别缺失的变更能力，无需按特性新增 `connection.hello` 标志。*复审条件*：客户端需要在发起变更前预先隐藏 UI 且无法依据协议版本或统一能力协商机制判断。
- **假设 3**：`agent.tasks.pause`、`agent.tasks.resume`、`agent.tasks.delete` 与 `agent.tasks.runs.cancel` 涉及外部异步清理或定时器装载错误分类，适合 `ctx.command`（崩溃后置为 `interrupted`），而 `create`、`update`、`run` 需要单事务 `ctx.applyCommand` 原子性。*复审条件*：崩溃恢复观测显示 pause/resume 频繁出现 `interrupted` 回执，促使将这两项也改造为事务内更新 + 提交后定时器同步。
- **假设 4**：`agent.tasks.update` 省略 `expectedUpdatedAt` 时采用后写覆盖语义，可满足非读-改-写调用方的需求。*复审条件*：线上出现无条件远程更新频繁覆盖桌面端并发编辑，需将 `expectedUpdatedAt` 改为必填字段。

## 备选方案

- **在 `connection.hello` 中新增按特性任务变更版本标志**：被否决，以与[远程任务 API 与结果发现](2026-11-12-remote-task-api.md)（"不新增 hello 标志"）保持一致并避免能力标志膨胀；客户端在旧版主机上依赖 JSON-RPC `METHOD_NOT_FOUND`。
- **将 `pause`、`resume`、`update` 暴露为无回执的直接 RPC**：被否决，因为 `remote-agent-access.md` 要求每项业务变更均携带 `commandId`，且响应丢失后携带 `expectedUpdatedAt` 重放 `update` 需要持久化命令回执。
- **保留 `agent.tasks.update` 在无锁非原子 `ctx.command` 上**：被否决，因为在 `updateTask` 提交与回执结算间崩溃会在 `updatedAt` 已推进的情况下留下误报 `interrupted` 回执，且无锁更新/恢复会与 `deleteTask` 的异步清理竞态。
- **直接调用 `AgentJobsService.runTask` 并从 `listTaskRuns` 猜测最新运行记录**：被否决，因为并发的定时触发或手动触发会产生竞态并破坏 `commandId` 幂等性。
- **仅在 `JobScheduleService.touchUpdatedAtTx` 中做单调时间戳推进**：被否决，因为同毫秒内其他写入方（`updateTx`、`setEnabledTx`、非静默 `setMetadataTx`、`markFiredTx`、`setNextRunTx`、`setLastRunTx`）写入原始 `Date.now()` 会使 `updatedAt` 回退。
- **在远程契约中暴露桌面端 `channelIds` 或拆分新授权/升级协议 v2**：被否决，因为渠道路由归桌面端所有，而在既有 `agent` 授权下增量扩展 v1 方法即可保持完整向后兼容。

## 决策

在既有 `agent` 授权下以向后兼容的 v1 增量 `commandMethod` 方式交付全部七项定时任务变更与执行控制 RPC（`agent.tasks.create`、`agent.tasks.update`、`agent.tasks.delete`、`agent.tasks.pause`、`agent.tasks.resume`、`agent.tasks.run`、`agent.tasks.runs.cancel`），保持 `packages/remote-protocol/src/agent/tasks.ts` 为严格传输层契约并在主进程归属服务中收敛全部领域不变量：

- 保持 `agentTaskMutations.ts` 为薄适配层，负责编译期穷尽 `AgentTaskDomainError` 映射、服务端 `agentId` 解析、所有按 `taskId` 变更的 `taskLocks` 串行化以及获锁后与 `await` 后的 `requireAgent()` 复检。
- 通过 `ctx.applyCommand` 使 `agent.tasks.create`、`agent.tasks.update` 与 `agent.tasks.run` 与其持久化命令回执在同一 SQLite 事务内原子提交（`createTaskTx` + `afterTaskCreated`、`updateTaskTx` + `afterTaskUpdated`、`runTaskNow` + `recordQueuedTx`）。
- 在 `JobScheduleService` 中集中使用 `monotonicUpdatedAt(now)` 覆盖全部非静默 `job_schedule.updatedAt` 写入方，确保乐观并发令牌（`expectedUpdatedAt`）在同毫秒内永不回退。
- 在 `updateTaskTx` 中保持绑定会话对任务工作区的权威性，在 `deleteTask` 失败回滚中防范已禁用/已删除本地智能体被误重启，并跨远程变更隐式保留桌面端 `channelIds` 订阅。

## 后果

- 远程客户端无法查看或修改任务的桌面端渠道订阅，未来若需渠道管理必须显式扩展协议契约。
- 省略 `expectedUpdatedAt` 的 `agent.tasks.update` 采用后写覆盖语义，需要冲突检测的客户端必须传入上次观察到的 `updatedAt`。
- 由于不新增 `connection.hello` 能力标志，旧版桌面端主机对这七项方法会返回 JSON-RPC `METHOD_NOT_FOUND`；移动端客户端需与 `@cherrystudio/remote-protocol` 次版本发布协调落地并妥善处理 `METHOD_NOT_FOUND`。
- 同毫秒内的多次调度写入会将 `job_schedule.updatedAt` 相对墙钟向前推进 `+1 ms` 直至时钟追平，以保证并发校验令牌严格单调递增。

## 验证

- AC1 — `packages/remote-protocol/tests/tasks.test.ts`（`pnpm --filter @cherrystudio/remote-protocol test && pnpm --filter @cherrystudio/remote-protocol build && pnpm --filter @cherrystudio/remote-protocol typecheck`）在不改动 `connection.hello` 的前提下验证全部七项任务变更的严格 `commandMethod` schema（`timeoutMinutes` 为 `0` 或 `[1..10080]`、拒绝私有字段）及规范化命令标识编码（含 `expectedUpdatedAt`）。
- AC2 — `src/main/ai/agents/__tests__/AgentJobsService.test.ts` 与 `src/main/services/remoteAccess/__tests__/agentTaskMutations.test.ts` 验证 `runTaskNow` 对抗并发 `deleteTask` 异步清理的串行化、原子入队与 `queued` 审计行写入及单次提交后入队成员通知、`agent.tasks.runs.get` 立即可读性以及 `commandId` 重放 / `IDEMPOTENCY_CONFLICT` 幂等性。
- AC3 — `src/main/ai/agents/__tests__/AgentJobsService.test.ts` 与 `src/main/services/remoteAccess/__tests__/agentTaskMutations.test.ts` 验证串行化 `cancelTaskRun` 的任务/运行/作业归属校验、非 `agent.task` 作业拒绝以及 `agent.tasks.runs.cancel` 对终态运行的 `CONFLICT` 处理。
- AC4 — `src/main/data/services/__tests__/JobScheduleService.test.ts`、`src/main/ai/agents/__tests__/AgentJobsService.test.ts` 与 `src/main/services/remoteAccess/__tests__/agentTaskMutations.test.ts` 验证 `touchUpdatedAtTx` 及全部同级写入方在同毫秒内的集中式单调 `job_schedule.updatedAt`、原子 `createTaskTx` / `updateTaskTx` 命令回执、跨会话归档/恢复解绑的 `expectedUpdatedAt` 冲突检测、`updateTask` 的绑定会话工作区一致性、桌面端 `channelIds` 保留、严格 `pauseTask` / `resumeTask` 状态转换、`pauseTask` / `update` / `resume` 相对 `deleteTask` 的串行化、本地智能体中途禁用时 `deleteTask` 回滚安全性以及 `deleteConversations` 忙碌 `CONFLICT`。
- AC5 — `src/main/ai/agents/__tests__/AgentJobsService.test.ts` 与 `src/main/services/remoteAccess/__tests__/agentTaskMutations.test.ts` 验证 12 码 `AgentTaskDomainError` 映射、`notDoctorAgent` 守卫、按执行边界收窄的本地智能体启用校验、事务内工作区校验、服务端 `agentId` 解析以及获锁后与 `await` 后的零副作用 `GRANT_REVOKED` 强制校验。
- AC6 — `packages/remote-protocol/README.md`、`.changeset/remote-protocol-task-mutations.md`、`src/main/services/remoteAccess/__tests__/agentTaskQueries.test.ts` 与 `src/main/ipc/handlers/__tests__/ai.test.ts` 验证向后兼容的 v1 协议行为、只读任务查询、桌面端 IPC 的 `AgentTaskDomainError('TRIGGER_INVALID')` 映射、changeset 合规及文档门禁。
