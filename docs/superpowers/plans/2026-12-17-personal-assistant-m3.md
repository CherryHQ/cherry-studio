# Cherry Studio Personal Assistant M3 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 用户在 PA 建立可编辑计划，固定会话按时完成工作，按保存的用户条件决定是否通知。中断后能辨认错过的时点，继续已受理事项。

**Architecture:** 复用 AgentJobsService、JobManager、`agent.task` 和 `agent_task_run`。Job 将受管实例交给 M1 的会话准入，M2 保留项目范围与责任。执行智能体自行判断业务条件，Main 保护来源、运行身份、权限和交付。

**Tech Stack:** Electron、TypeScript、Drizzle SQLite、Croner、Pi Durable、React、Vitest、Playwright。

**Spec:** [个人助理与按需项目协调](../../../.agents/notes/proposed/feature/2026-12-09-local-project-coordinator.zh.md) · [English](../../../.agents/notes/proposed/feature/2026-12-09-local-project-coordinator.md) · [总路线图](2026-12-17-personal-assistant-roadmap.md)

## 当前验收口径

以[PA 工程原则](2026-12-16-personal-assistant-technical-design.md#pa-engineering-principles)与[M3 边界](2026-12-16-personal-assistant-technical-design.md#pa-agent-owned-comparison)为准。下文是原分阶段计划。计划修订、授权、首次只读、真实回执和防重约束仍然有效。逐文件读取证明、工程维护比较起点及强制指定工具的步骤已撤销。由执行者在现有会话和工具中选取比较依据。

## 方案 B 的验收补充

以[总管 cron 契约](2026-12-16-personal-assistant-technical-design.md#定时计划运行和提醒)为准。验证全局总管通过同一工具管理并查询计划、项目总管仅查询、工作挂载的结果回到报告总管、普通会话继续使用原生 cron。核验同一会话接单前后工具声明及已提交前缀不变。另测跨项目、多输入、Fork、重启防重和条件监控，保持执行侧的观察与投递能力。

## Global Constraints

- 依赖 [M1](2026-12-17-personal-assistant-m1.md) 和 [M2](2026-12-17-personal-assistant-m2.md)。沿用两层的访问、原生输入、文件、发布及恢复契约。独立 Projects 页面留给 M4。
- 评审基准 `25140ae4165a` 已有会话复用。按 [0ee5fb3949 的定时任务](https://github.com/CherryHQ/cherry-studio/blob/0ee5fb39490cc656a638ffd8f96f22c59055009d/docs/dev/references/job-and-scheduler/scheduled-tasks-page.md) 实施，先同步已有运行审计、分叉和报告能力。文中这些路径属于新基准，禁止在旧检出重造一套。
- 先核对目标分支工具版本、[开发指南](../../dev/contrib/development.md)、[测试](../../dev/references/testing/README.md)、[调度](../../dev/references/job-and-scheduler/README.md)、[迁移](../../../migrations/README.md)和目录 README。运行 `pnpm install`、`pnpm check --plan`。用 `setupTestDatabase()` 加生产迁移及已有数据。同步 `withWriteTx` 外执行模型、文件与网络操作，提交后通知。
- 下文以仓库根为起点，取各节 1 号步骤首句作为测试名。每节断言取自该节夹具。保存红灯、修复和通过证据。各次提交前按任务文件及生成物逐项 `git add --`，执行 `git diff --cached --check`，提交后核对 `git cat-file commit HEAD` 的签名头。计划入口到任务 7 才向用户开放。

## Review Focus

1. 普通任务会分叉或补建会话。失效的受管绑定应阻塞，多个计划可向同一 PA 汇报。任务 1、3。
2. 计时器、空闲补查和重启竞争。入队失败游标不动，清理 Job 后仍能防重。任务 2。
3. 初始化迟到或压缩后读源失败。展示实际观察时间，缺证据不报无变化。任务 4。
4. 交付中断后原件已改。重试只交付旧报告，外发结果未知时不重发。任务 5。
5. 暂停时既有在途工作又有未领工作。保留两者，过期单次任务不得被重启计时器触发。任务 6、7。

---

## 文件归属和依赖

| 任务 | 所有者 | 对下游提供 |
| --- | --- | --- |
| 1 → 2 | AgentJobsService、JobManager、AgentTaskRunService | 已核验计划、唯一实例 |
| 3 → 4 | M1 会话准入、M2 项目、原执行智能体 | 受理、观察与证据 |
| 5 → 6 | 原运行审计、公开发布和恢复 | 真实结算、原出口、可恢复记录 |
| 7 | PA 页面和现有任务表单 | 可编辑卡、项目查询和桌面证据 |

### Task 1 — 分开管理者、执行目标、知情方式和交付方式

**Files**

- 新建 `src/shared/data/api/schemas/paSchedules.ts`。修改 `src/main/data/api/handlers/jobs.ts`、`src/main/services/remoteAccess/agentTaskQueries.ts`、`src/main/ai/agents/AgentJobsService.ts`、`src/main/data/services/AgentTaskService.ts`、`src/main/data/services/AgentSessionService.ts`。
- 扩展 `src/main/ai/agents/__tests__/AgentJobsService.test.ts`。

**Interfaces**

- `AgentJobsService.savePlan(origin: TrustedTurn, input: PlanInput): PlanCardData`。`PlanInput` 采用评审稿的 `owner`（global/project/work 对应的范围引用）、`execution`（remind/work/coordinate）、`target?`（已有目标引用）、`awareness`（lookup/next_turn/wake）、`delivery`（always/conditional/silent）、`condition?`（整理后的用户通知条件）、`instruction, attachments?, timezone, trigger, observeOnCreate?`。创建请求只负责新建和幂等重放。编辑通过 `applyPaPlanChange` 提交 `id, expectedRevision, patch`，支持指令、时间、时区、交付方式及条件。复用 `Trigger`。引用由 Main 验证。
- `PlanCardData` 含 `id, revision, owner, workspaceId?, execution, target?, sources, timezone, trigger, awareness, delivery, instruction, nextRun, initialCheckFinishedAt?, state, blocker?`，目标与来源只含获准显示的引用与名称。

- [ ] **1.1** 三种归属分别建计划。两份工作向同一 PA 汇报，再试重复占用执行目标、失效绑定、同键改目标和越权项目。

```ts
expect(cards.map(c => c.owner)).toEqual(['global', 'project', 'work'])
expect(new Set(reportDestinations)).toEqual(new Set([pa.mainSessionId]))
expect(replay.id).toBe(first.id)
expect([conflictingBind, staleEdit, changedIntent, foreignProject].every(r => r.rejected)).toBe(true)
expect(replacementSessions).toHaveLength(0)
```

- [ ] **1.2** 运行 `pnpm test:main src/main/ai/agents/__tests__/AgentJobsService.test.ts`，记录普通创建路径不能保存独立目标和汇报关系。
- [ ] **1.3** 复用 `registerJobScheduleTx`、`updateJobScheduleTx` 与 metadata 合并。保存总管整理的 `instruction`、`condition` 和四项选择，保留用户的阈值、例外、约束及明确要求的措辞，分开配置修订和现有 `reuseRevision`。由 M1 主机校验真实交互来源和文件引用，用 M2 `resolveProject(workspaceId)` 校验范围。变更时校验现行计划引用及预期修订，授权判断不依赖原文匹配。`target` 绑定来自当前计划，默认只向本地入口汇报，外部收件人沿用独立授权。固定执行者沿用已有唯一复用约束，普通会话保留原归属，主会话不占复用位。存在依赖或明确期限时要求 wake。 `sources` 是 `attachments` 的授权展示值。多条计划可汇报到同一入口，不能把汇报目标标成任务专用会话。
- [ ] **1.4** 过滤普通任务、Job 和远程查询的内部记录，普通命令不能改写受管配置。复跑 1.2 与 `pnpm test:main src/main/data/services/__tests__/AgentTaskService.integration.test.ts`，要求普通任务行为及受管隔离均通过。
- [ ] **1.5** 提交 `git commit -S --signoff -m "feat(pa-schedules): bind managed task policies"`。

### Task 2 — 原子登记原定时点

**Files**

- 修改 `src/main/core/job/types.ts`、`src/main/core/job/JobManager.ts`、`src/main/data/services/JobScheduleService.ts`、`src/main/data/db/schemas/agentTaskRun.ts`、`src/main/data/services/AgentTaskRunService.ts`、`src/main/ai/agents/agentTaskJobHandler.ts`。
- 新建 `src/main/ai/agents/paScheduleRuns.ts` 和 `src/main/ai/agents/__tests__/paScheduleRuns.test.ts`。

**Interfaces**

- `registerRunTx(tx: DbOrTx, planId: string, revision: number, fire: PlanFire): string | null` 返回原 runId 或过期时返回 null。`PlanFire` 为 `{ kind: 'schedule', scheduledForUtc: number }` 或 `{ kind: 'initialize' | 'manual', operationId: string }`，UTC 时间用毫秒。

- [ ] **2.1** 让三处入口竞争上海周五 09:00。模拟审计写失败、Job 回收、旧游标及重复手动请求。

```ts
expect(afterRollback.nextRun).toBe(before.nextRun)
expect(afterRollback.jobs).toHaveLength(0)
expect(run.scheduledAt).toBe(Date.parse('2026-12-18T01:00:00Z'))
expect(new Set([timerId, idleId, replayAfterGc])).toEqual(new Set([run.id]))
expect(manualReplay).toBe(manualId)
expect(manualId).not.toBe(run.id)
```

- [ ] **2.2** 运行 `pnpm test:main src/main/ai/agents/__tests__/paScheduleRuns.test.ts`，证明现有回调入队失败仍可能在 finally 推进游标，事后审计也无法回滚 Job。
- [ ] **2.3** 扩展已有运行记录，增加可空的受管修订、显式操作键、工作和交付引用。初始化按 manual 登记并保留 initialize 标识。为受管自然时点建 `(taskId, revision, scheduledAt)` 唯一索引，显式请求按任务与操作键唯一。保证唯一索引分别限定自然与显式执行，旧任务不能被新约束误伤。以 `pnpm db:migrations:generate` 追加迁移，验证旧任务无冲突。
- [ ] **2.4** 用可选的 `JobHandler.tryRegisterFire(schedule: JobScheduleSnapshot, now: number): boolean` 接管受管时点，普通返回 false。计时器在普通 try/finally 前分流，目标领取前仅补查该目标。`now` 只作到期判断，不能覆盖持久游标给出的原定时点。事务内先查重，重读版本、授权、启用状态和旧游标，用 `enqueueTx` 返回的作业 ID 同步写 `agent_task_run`，绕开普通的尽力审计，重入按同一 ID 取原记录，按原定时点条件推进游标。任一失败全部回滚。显式执行不推进游标。提交后才允许分发。
- [ ] **2.5** 复跑 2.2 和 `pnpm test:main src/main/core/job/__tests__/JobManager.schedule.test.ts src/main/core/job/__tests__/JobManager.integration.test.ts`，断言普通回调不变，重复登记只返回一条运行。
- [ ] **2.6** 提交 `git commit -S --signoff -m "feat(pa-schedules): register scheduled runs atomically"`。

### Task 3 — 保留积压并接入 P2

**Files**

- 修改任务 2 的 handler、运行服务、`paScheduleRuns.ts`，扩展 `src/main/ai/agentSession/CoordinatorService.ts`、`src/main/ai/agentSession/AgentSessionDeliveryService.ts` 和 `src/main/ai/agentSession/AgentSessionRuntimeService.ts`。 直接执行还要核对 `src/main/ai/streamManager/api/startAgentSessionRun.ts`、`src/main/ai/agents/taskRunSession.ts` 和 `src/main/ai/agents/runAgentTask.ts`。
- 新建 `src/main/ai/agents/__tests__/paScheduleAdmission.test.ts`。

**Interfaces**

- `handoffRun(runId: string): Promise<void>` 把已登记的运行交给 M1 调度器。到期只持有受信的计划、运行和范围引用，不能伪造用户或 `TrustedTurn`。固定工作直接向原会话提交宿主输入，用 `startAgentSessionRun` 的 `requireIdle`、`beforePersist` 和 `onPersist` 绑定实际回合。真实跨会话派工才用 Delivery，不能把同一输入双投。项目决策先解析 M2 的 `ensureProjectCoordinator`。若指定全局决策，只有在获得真实回合后才可按 M2 `coordinateProject` 递归。该委派的来源正文仅附绑定计划的指令。除纯提醒外，由模型生成的真实工具调用才获得受信的回合权限，模型不得伪造到期来源。

- [ ] **3.1** 固定 P2 首次就绪为 0 秒，等待参数 P1 为 5 秒、P2 为 30 秒。独立比较 P1 在 1、28、25 秒到达和 P0 在 31 秒到达。模拟终态写入期间重复唤醒、重启和剩三个名额时四项并发。

```ts
expect(firstClaims).toEqual(['P1', 'P2', 'P2', 'P0'])
expect(recovered.readyAt).toBe(original.readyAt)
expect(peakLoopsPerTarget).toBe(1)
expect(acceptedAfterReplay).toHaveLength(3)
expect(runsWhileBusy.map(r => r.status)).toEqual(['queued', 'queued'])
```

- [ ] **3.2** 运行 `pnpm test:main src/main/ai/agents/__tests__/paScheduleAdmission.test.ts`，证明普通任务重叠时被合并跳过，或走 `taskRunSession.ts` 分叉。
- [ ] **3.3** 受管 Job 在普通 `recordRunStarted` 前交接，持久化受理后释放 Job。按同计划串行保留各时点，实际领取才记 running。两个会话入口在 M1 锁内复查，忙时保留既有待领项，禁止让 `openTaskRunSession` 自动分叉或失效补建。重验分支、复用修订、环境、范围和预算，全局跨项目需逐项目核验，禁止项目互派与执行会话横向派工。工作和回执均保留 schedule 来源。固定提醒直接进入获准发布，固定分析进入原会话。`lookup` 仅可查，`next_turn` 追加相关 SR，`wake` 立即重查负责人队列，状态随下次相关输入提供。仅为知情不启动模型，确需决策时由计划指定 `coordinate`。
- [ ] **3.4** 复跑 3.2 与 `pnpm test:main src/main/ai/agentSession/__tests__/coordinatorScheduler.test.ts src/main/ai/agentSession/__tests__/AgentSessionRuntimeService.test.ts`，验证独项立即领取、同分按原序、Follow-up 不插队，已接纳输入不重排。记录后台最长等待。
- [ ] **3.5** 提交 `git commit -S --signoff -m "feat(pa-schedules): admit scheduled work through the session owner"`。

### Task 4 — 变化监控只读初始化

**Files**

- 扩展任务 1 的 `AgentJobsService.ts`、任务 2 的 `paScheduleRuns.ts`、`src/main/ai/agentSession/paAccess.ts`、`src/main/ai/runtime/agentMcpServers.ts`、`src/main/ai/toolApproval/readonlyEventPolicy.ts`、`src/main/ai/mcp/servers/cherryAutonomyTools.ts`。
- 新建 `src/main/ai/agents/__tests__/paScheduleObservation.test.ts`。

**Interfaces**

- 绑定来源按需用 `schedule_read_source` 读取。正常运行通过 `schedule_request_delivery` 请求通知或说明未变化、无法判断。用户要求静默时不提供通知工具。只读初始化仅开放获准材料的读取，不要求指定观察记录。

- [ ] **4.1** 由总管选择是否首次检查。分别验证首次只读、初始化失败、已有 Git 依据但无历史运行、未发生变化、读取失败、暂停与撤权。

```ts
expect(initializations).toEqual([monitor.id])
expect([writes, reports, outbound, cursorAdvances]).toEqual([0, 0, 0, 0])
expect(failed.initialCheckFinishedAt).toBeUndefined()
expect(completed.initialCheckFinishedAt).toBe(initialRun.finishedAt)
```

- [ ] **4.2** 运行 `pnpm test:main src/main/ai/agents/__tests__/paScheduleObservation.test.ts`，普通立即运行会执行完整任务，无法满足只读约束。
- [ ] **4.3** 总管按需请求首次只读检查。不能外发、写业务文件或推进正式游标。后续执行者自行决定取证和比较方法。
- [ ] **4.4** 复核只读限制、来源失效、授权变化和首次执行失败。普通运行无需专属观察证明，验证无旧观察记录的合法通知。
- [ ] **4.5** 提交 `git commit -S --signoff -m "feat(pa-schedules): initialize change monitoring read only"`。

### Task 5 — 按执行结果结算和交付

**Files**

- 扩展任务 2 的 handler、运行服务和 `paScheduleRuns.ts`、任务 4 的工具入口、`src/main/ai/agentSession/coordinatorPublication.ts`、`src/main/ai/agentSession/AgentSessionDeliveryService.ts` 与 `src/main/ai/agents/agentTaskNotification.ts`。对照 `src/main/ai/agents/runAgentTask.ts`、`src/main/ai/agents/taskRunResult.ts`。
- 新建 `src/main/ai/agents/__tests__/paScheduleDelivery.test.ts`。

**Interfaces**

- `requestPlanDelivery(origin: TrustedTurn, input: UserMessage): Promise<void>` 暂存本轮请求。`settleRunTx(tx: DbOrTx, runId: string, outcome: AgentTaskRunOutcome, resultRef?: string): boolean` 只允许原工作终态一次生效。沿用 M1 发布凭据和原文件关系。

- [ ] **5.1** 周一 A，周五 A+B，次周读取失败，再下周 A+B+C，最后一次无新增。对比“新增才通知”和“新增才写”。另用同一计划连续三次真实失败，验证交接成功不重置失败计数。用本地接收端模拟未发、已提交、结果未知及重复回执。

```ts
expect(notifications).toEqual(['B', 'C'])
expect([weeklyReports.length, conditionalReports.length]).toEqual([3, 2])
expect(retriedBytes).toEqual(originalReportBytes)
expect([unknownResends, extraModelChecks, silentSends]).toEqual([0, 0, 0])
expect(approvalRequiredWithoutResponder.executions).toBe(0)
expect(afterTwoFailures.paused).toBe(false)
expect(afterThirdFailure.paused).toBe(true)
```

- [ ] **5.2** 运行 `pnpm test:main src/main/ai/agents/__tests__/paScheduleDelivery.test.ts`，先证明默认报告转发或 Job 完成通知早于实际结算。
- [ ] **5.3** 受管执行绕开普通 `deliverReport`、`notifyTaskError`、默认 Job 通知和直发渠道。普通 `summary/report` 及解析失败回退保持原行为。由实际执行者依据已保存的计划指令和通知条件判断，不加规则解析、统一结果格式或复判模型。静默时隐藏通知工具，条件任务只可请求绑定出口。未请求、无法检查、明确无变化分别呈现。
- [ ] **5.4** 受管 `onSettled` 只刷新交接状态。实际终态重验修订、授权、原调用审批及出口，原子提交实际执行结果和合法待发引用。并发终局只取一个，暂停时保留待发结果。本地发布复用 M1 的授权与防重写入。自动报告与 PA 发布只保留一个实际发送出口，禁用本次运行的普通渠道中继。缺审批只提示一次并等待。已知失败重试同一报告，未知查证，不再执行。按实际连续三次失败复用 `writeCircuitBreakerPaused`，成功空结果重置，取消、暂停和移交不计。
- [ ] **5.5** 复跑 5.2 和 `pnpm test:main src/main/ai/agents/__tests__/runAgentTask.test.ts src/main/ai/agents/__tests__/agentTaskJobHandler.test.ts`，普通任务仍按原路径通知，连续三次实际失败才暂停，私密标记不外泄。
- [ ] **5.6** 提交 `git commit -S --signoff -m "feat(pa-schedules): settle delivery from actual execution"`。

<a id="pa-recovery-checks"></a>

### Task 6 — 暂停、恢复与移除

**Files**

- 扩展任务 1–3 的计划、运行和计时入口、`src/main/ai/agentSession/coordinatorProjects.ts`、`src/main/ai/agents/agentTaskRunRetentionJobHandler.ts` 与 `src/main/ai/agents/AgentLifecycleService.ts`。
- 新建 `src/main/ai/agents/__tests__/paScheduleRecovery.test.ts`。

**Interfaces**

- 按[计划恢复目标](2026-12-16-personal-assistant-technical-design.md#pa-plan-recovery)复用现有恢复入口。先核对原生接纳，再恢复投递、未结委派及待发布结果。按计划 ID 修复排期，按运行 ID 核对交接，按会话 ID 推进已受理投递。

**交付边界。** JobManager 通用的计时器注册失败恢复单独面向 main 提交。PA 侧只接入受管触发、交接核对、计划修订与生命周期。先分别复现计划已提交但计时器未能安装，以及触发登记事务回滚。已生成 Job 的失败沿用现有重试和防重规则。

**移除 PA 周期遍历的回归验收**

- [x] 用模拟时钟验证没有 PA 计划、只有普通任务、已有健康计划三种情况。跨过多个分钟边界，不执行全量计划复核，不为正常计划额外唤醒队列。
- [x] 通过真实计时器入口注入登记回滚、交接失败与结算回调遗漏。没有新消息或重启仍可恢复。测试不得主动调用旧的全量恢复函数代替生产触发。
- [x] 覆盖系统唤醒、备份解除、暂停与恢复、修订与移除、积压跨批次、原工作区重新可用、重复回调和应用重启。普通 Delivery 重试保持有效，已受理事项不丢失，过期操作不重放。
- [x] [回滚用例](../../../src/main/ai/agents/__tests__/paSchedulePolicy.test.ts#L358-L379)逐次核对漏跑记录和下一次计时器。无执行会话的纯提醒也能恢复。覆盖 2050 个错过时点，以及仅改指令时旧版本仍在排队的情况。
- [x] 同时覆盖已交接和未交接两侧。故意丢弃回调后，通过真实 Delivery 周期推动结算。核实回执丢失不会重新执行，未交接失败不会遗留排队记录，单项故障不阻止其他会话。

[计时入口与查表故障](../../../src/main/ai/agents/__tests__/paSchedulePolicy.test.ts#L155-L270)覆盖启动、唤醒、回调稍迟和读表重试期间的新计划。交接故障与[工作区恢复](../../../src/main/ai/agentSession/__tests__/AgentSessionDeliveryService.test.ts#L906-L1010)在服务测试中注入。系统休眠和磁盘重新挂载采用模拟事件。应用重启由 Electron 场景实际执行。通用计时器依赖见 [#29693](https://github.com/CherryHQ/cherry-studio/pull/29693)。

- [ ] **6.1** 按 Spec 的 Asia/Shanghai 时钟，12 月 11 日周五日检后暂停项目。回放在途回执两次，12 月 14 日 08:55 重启，09:00 前恢复。另测归档、暂停单项计划和删除计划。隐藏 PA 入口不影响已保存计划。

```ts
expect([settlements, startsBeforeResume]).toEqual([1, 0])
expect([missedDaily, missedSaturdayNoon]).toEqual([2, 1])
expect([resumedClaims, mondayStarts, expiredStarts, staleDispatches]).toEqual([1, 1, 0, 0])
expect(afterRemoval.sessionIds).toEqual(beforeRemoval.sessionIds)
```

- [ ] **6.2** 运行 `pnpm test:main src/main/ai/agents/__tests__/paScheduleRecovery.test.ts`，证明普通恢复可能立即触发过去的 once，或将已移交 Job 当作工作完成。
- [ ] **6.3** 暂停前保留旧游标，暂停期间阻止新领取与启动，含全局进入项目的工作。对因项目暂停而错过的时点保留原因，用户已禁用的计划不得自动入队。到期登记、领取和启动均重验当前授权，重复结算不重复发布。`detectAndDispatchOverdue` 跳过受管触发。`armSchedule` 按当前行调用一次受管恢复，按旧游标记录 missed，不补跑。恢复只接续仍有效的已受理工作，过期规划不可再派工。
- [ ] **6.4** `reconcileWithJobsTx` 不以 Job 终态或遗失推断受管执行。固定会话通过受管目标和结果引用定位，不写入待清理的 `runSessionId`。主线的 7 日运行会话与 180 日审计清理保护未结引用、工作结果和防重凭据。移除时从活动集合移出、停用触发并解除绑定，保留原会话与获准历史，避免 `deleteTaskWithSessions` 与级联删除。受管任务输入只有引用，普通处理器拒绝将其降级执行。普通桌面资料库可用，仍按来源、权限和绑定校验。仅按可核实的自然运行或漏跑记录判断已耗尽的一次性计划。单有 lastRun 且 nextRun 为空时不能推断已完成，不自动重放。
- [ ] **6.5** 用已有普通任务、会话和待执行作业的旧库验证向前升级。模拟旧调度器只推进触发时间，验证新版不误报完成或自动补发，并覆盖手动执行、初始化、时区编辑和真正的时点变更。复跑 6.2 和 `pnpm test:main src/main/core/job/__tests__/JobManager.pause.test.ts`，验证跨清理期原文件可开、未知外发未重试，普通暂停恢复不变。
- [ ] **6.6** 提交 `git commit -S --signoff -m "fix(pa-schedules): recover accepted work without replaying missed runs"`。

### Task 7 — 计划卡及桌面验收

**Files**

- 新建 `src/main/data/api/handlers/paSchedules.ts`，注册到 `src/main/data/api/handlers/apiHandlers.ts`、`src/shared/data/api/schemas/apiSchemas.ts`。扩展任务 1 的共享定义、`src/shared/ipc/schemas/ai.ts`、`src/main/ipc/handlers/ai.ts` 及任务 4 的工具入口。
- 新建 `src/renderer/pages/personalAssistant/PlanCard.tsx`、`src/renderer/pages/personalAssistant/__tests__/PlanCard.test.tsx` 及 `tests/e2e/smoke/personalAssistantSchedules.test.ts`。修改 `src/renderer/pages/personalAssistant/PersonalAssistantPage.tsx`、`src/renderer/i18n/locales/en-us.json` 和各语言文件。

**Interfaces**

- `GET /pa/schedules` 返回 `PlanCardData[]`，可按获准的 `workspaceId` 过滤。`PlanCard({ plan }: { plan: PlanCardData })` 复用 `src/renderer/components/ScheduledTask/scheduleForm.ts`。`ai.pa.schedule.change` 携带 `id, expectedRevision, action, patch?`，动作为 edit、pause、resume、run 或 remove。Main 从窗口会话核权，与真实模型工具共用校验后写入逻辑。 受信用户操作直接使用已校验的 IPC 来源，不构造虚假模型回合。

- [ ] **7.1** 从 PA 建周报监控，编辑指令和时区并重开，确认后续执行采用已修改的指令。另建一份同目标汇报计划。周报在执行时追问进度，关闭窗口后再开，按任务 5、6 重演重启与通知。

```ts
expect(createDialogs).toHaveLength(0)
expect(reopened.timezone).toBe('Asia/Shanghai')
expect(progressAt).toBeLessThan(reportCompletedAt)
expect(JSON.stringify([progress, search, remote, notifications])).not.toContain(secret)
expect(openedReports).toEqual(['B', 'C'])
```

- [ ] **7.2** 运行 `pnpm test:renderer src/renderer/pages/personalAssistant/__tests__/PlanCard.test.tsx`，再 `pnpm build` 和 `pnpm test:e2e tests/e2e/smoke/personalAssistantSchedules.test.ts`，先确认缺少已保存的卡片与编辑入口。
- [ ] **7.3** 遵守 [DESIGN.md](../../../DESIGN.md)，用现有 UI 与 i18next 呈现实际来源、时区、目标、通知方式、下次时间、首次成功时间、积压、错过及阻塞。允许无额外确认建计划。运行 `pnpm i18n:sync`，翻译后 `pnpm i18n:check`。
- [ ] **7.4** 复跑 7.2，通过后以真实模型、受控来源及本地渠道复核 A/B/C，用实际事件计量误报、漏报、前台延迟、后台最长等待和额外推理。区分资源充足与共享额度耗尽。核实当前层父提交为 `BASE`，运行 `pnpm change:scope --base "$BASE"`、`pnpm docs:affected --base "$BASE"`、`pnpm check --base "$BASE" --plan`。检查候选文档、配对更新及局部格式和 lint。
- [ ] **7.5** 提交 `git commit -S --signoff -m "feat(pa-schedules): expose editable plans and verify desktop recovery"`。

## AC 覆盖与交接

任务 1–3 核对 AC2、AC3、AC6、AC7、AC17、AC22 的定时路径，任务 4–7 核对 AC9、AC10、AC14、AC15、AC16、AC19、AC25 的观察、恢复、权限和公开交付。M4A 复用任务 7 的项目过滤与卡片。真实模型、受控渠道、已有库升级及桌面重启缺少证据时，保留对应验收缺口。错误外发、误删会话、重复启动或越权读取均阻止开放。
