# Agent Note: 定时任务后台运行、报告投递与运行审计

Status: implemented

[English](2026-12-05-scheduled-task-background-runs.md) | 中文

列表与导航规则的调整见[定时任务会话的可见性](../../archived/feature/2026-12-21-scheduled-conversation-visibility.md).

## Problem

基线为 `327d21e959`（`origin/main`）：

1. **用户无法在智能体对话旁找到任务结果。** 未开启 `reuseSession` 时，每次触发都新建一个 `conversation` 会话（[runAgentTask.ts](../../../../src/main/ai/agents/runAgentTask.ts)）。为了让智能体列表可用，所有归属任务的会话都被 `taskId IS NULL` 排除在普通列表之外（[AgentSessionService.ts](../../../../src/main/data/services/AgentSessionService.ts) 的 `ordinaryConversationFilter`），复用任务唯一的那个对话也不例外。因此结果只能放在独立的[定时任务页面](../../implemented/feature/2026-10-31-scheduled-tasks-page.md)。Issue #25225、#24719、#25687 和 PR #19747 都源于这种割裂。
2. **复用的对话被运行过程填满。** 开启 `reuseSession` 时，每次触发都在对话里运行，每次运行的所有工具调用和中间输出都留在历史中。上下文随过程而不是结果增长，之后的每次运行都要为它付出 token。#25687 的报告者希望每次运行不带上之前的运行。
3. **用户聊天时，复用的对话会丢失运行。** 触发落到忙碌的复用会话时不会启动，并被记为 `Skipped (session busy)`（`startAgentSessionRun` 的 `requireIdle`）。
4. **运行不可审计。** 运行历史由 `job` 行派生，终态 GC 会在七天后删除它们（[JobManager.ts](../../../../src/main/core/job/JobManager.ts) 的 `GC_TERMINAL_TTL_MS`）。智能体任务使用 `skip-missed` 补跑策略（[AgentJobsService.ts](../../../../src/main/ai/agents/AgentJobsService.ts)），且 `agent.task` handler 没有实现 `onMissed`，所以 Cherry Studio 未运行期间错过的触发不留任何记录。熔断暂停只存在于调度元数据里。
5. **智能体读不到运行历史。** `cron` 工具只提供 `add`、`update`、`list` 和 `remove`（[cherryAutonomyTools.ts](../../../../src/main/ai/mcp/servers/cherryAutonomyTools.ts)），被问到任务为何没有运行时，智能体无处可查。
6. **心跳是一个隐藏的定时任务，结果无处可去。** 智能体的心跳是一个 `agent.task` 计划，由 `heartbeatSchedule.ts` 根据智能体的 `heartbeat_*` 设置生成，并以一个保留 prompt 识别。每次触发都从智能体数据目录读取 `heartbeat.md`，在隔离的后台会话中运行。这个计划没有频道收件人，而 `notify` 只在有收件人时挂载，所以心跳框定语要求使用的 `notify` 并不存在。用户唯一能看到的痕迹是一条以内部计划名为标题的任务结果通知，任务页还打不开它的目标。任务列表、远程 Task API、智能体统计和运行审计都各自为它开了例外。这个概念随 CherryClaw（#13359）从 OpenClaw 引入；在 OpenClaw 中，心跳在主会话中运行，并提醒最近使用的频道，而 OpenClaw 2026.11.13 已把它退役为普通的自动化任务。
7. **任务不能向用户已有的对话报告。** 使用已有会话的任务只能沿用第一次触发创建的对话。想更换只能关掉再打开该选项，而且仍然选不了目标（#21190，[会话选择器](../../rejected/feature/2026-11-13-scheduled-task-session-picker.md)）。

## Decision

### 范围

本笔记负责技术契约：运行在哪里执行、从什么上下文开始、如何以概要和报告结束、报告如何进入对话、重叠处理、工作区共享、进入列表的资格、运行审计，以及智能体的查询入口。本笔记还负责任务如何绑定用户选择的对话（#21190）、管理页和绑定的对话如何显示任务，以及下线智能体心跳。视觉设计和文案遵循 #27567 中的产品方向：两个选项是“使用已有会话”和“新建会话”，面向用户的文案不说“报告”，也不暴露 fork 和上下文来源等细节，移除的对话进入归档。

### 1. 每次触发都在后台会话中运行

- 任务的每次触发（包括补跑和立即运行）都在一个新的、归属该任务（`taskId`）的 `background` 会话中运行，由 [taskRunSession.ts](../../../../src/main/ai/agents/taskRunSession.ts) 打开。运行过程留在这个会话里，从不进入对话。
- 任务的会话选项决定运行从哪里开始、报告投递到哪里：

| 选项 | 存储 | 运行的起点 | 报告投递到 |
|---|---|---|---|
| 使用已有会话 | 开启 `reuseSession`；任务关联中标为绑定的对话（§6） | 绑定对话的一个 fork（§2） | 绑定的对话 |
| 新建会话 | 关闭 `reuseSession` | 空上下文 | 为这份报告新建的对话（§4） |

- 存储和开关保持不变。绑定的对话由用户选择，或由第一次运行创建（§10）。绑定的对话丢失时，下一次运行创建并绑定一个新对话。
- 频道订阅者收到的是接收方智能体的转述回复（§4），从不收到报告或运行的流式输出，因此频道消息要等转述轮回复后才发出。没有报告的运行不经转述发送任何内容。有频道的任务，其运行仍可以自己调用 `notify`，直接把消息发到这些频道。现有的 `[Task failed]` 通知不变。
- 运行从不等待用户确认。运行无人值守，每个工具调用都按无人值守规则决定（[runAgentTask.ts](../../../../src/main/ai/agents/runAgentTask.ts) 中的 `autoApproveHeadlessTools`）。
- 运行的提示词说明这次运行是怎样开始的（[scheduledTriggerFraming.ts](../../../../src/main/ai/agents/scheduledTriggerFraming.ts)）。手动运行和补跑会被告知现在不是计划时间，因此定在 7:30 的提醒不会在别的时间写成“现在是 7:30”。

### 2. 使用已有会话：fork 绑定的对话

- 运行在绑定对话当前分支上、最近一条带有效 fork 检查点的成功助手回复处 fork 该对话。它使用现有的 fork 操作（[AgentSessionForkOperations.ts](../../../../src/main/ai/agentSession/fork/AgentSessionForkOperations.ts)）以及 Claude Code 和 Pi Durable 的原生 fork。处于 pending、streaming 或仍在投递中的行会被排除。fork 的目标是运行的后台会话，而不是一个新对话。
- fork 只复制对话历史。运行在绑定对话的工作区中进行，对话有工作区环境时也使用同一个环境，从不使用副本（§6）。面向用户的 fork 会复制系统工作区，因为那个目录只属于一个会话；但运行写出的文件必须落在对话和用户工作的地方，而且每次触发都复制，开销会随工作区大小增长，占用磁盘和时间。
- **不 fork 的声明式降级。** 以下情况下，运行从空上下文开始、仍在同一工作区中进行，其报告仍投递到绑定的对话：
  - 智能体的 runtime 没有桌面端 fork，例如走 `LocalRuntimeDriver` 的本地 runtime（Codex、ACP 智能体等）（`runtime-unsupported`）；
  - 绑定的对话还没有可 fork 的回复（`no-forkable-reply`）；或
  - fork 准备失败（`fork-failed`）。

  审计行记录上下文来源和原因（§7），智能体通过 `cron runs` 读取它们（§8）。面向用户的界面不显示这些信息。因运行被取消而失败的 fork 不会打开降级会话。绑定对话里的转述轮仍拥有完整上下文，因此仍能把这份报告和之前的报告联系起来。

### 3. 运行以概要和可选的报告结束

- 运行以一个按同一份 JSON schema 校验的结果结束（[taskRunResult.ts](../../../../src/main/ai/agents/taskRunResult.ts)）：必填的 `summary`，是写给用户、说明运行结果的一句话；以及 `report`，是写给接收方智能体的文本，智能体判断没有需要用户关注的内容时为 null。Cherry 在运行的提示词后追加一段固定指令，说明这两个字段。
- 概要存入运行记录（§7）并显示在管理页上，从不进入对话。报告写给智能体；用户读的是转述回复（§4）。
- 每个 runtime 在回合结束时强制这份 schema：Claude Code 通过 Agent SDK 的 `outputFormat`，Codex 在提示词回合上通过 `turn/start` 的 `outputSchema`（[protocol.ts](../../../../packages/agent-runtime-codex/src/protocol.ts)），Pi Durable 通过根会话上的 `cherry.task-result` yield hook，并要求一次更正。在 Claude Code 上，用尽 SDK 结构化输出重试次数的回合以没有有效结果的运行结束，而不是失败。ACP 没有输出 schema，因此 ACP 智能体在最终回复里以 JSON 返回同一个对象，这只能依赖提示词。
- 完成了工作却没有给出有效结果的运行，把去掉首尾空白的最终回复保留为报告，因此格式不对的结果从不丢掉报告；这样的运行不记录概要。最终回复为空视为没有报告。
- 报告为 null 的已完成运行以 `completed` 结束、不产生报告，也不投递任何内容。
- 失败、取消、超时、跳过、合并和错过的运行不投递任何内容。它们带着原因出现在审计和管理页中，不进入对话上下文。失败、取消和超时的运行还会发出现有的失败通知；跳过、合并和错过的运行不发通知。

### 4. 报告投递与转述轮

- 报告通过 [AgentSessionDeliveryService.ts](../../../../src/main/ai/agentSession/AgentSessionDeliveryService.ts) 作为持久的会话投递进入目标对话。发送方是运行会话。接收方是绑定的对话（`accept`，`replyPolicy: 'none'`）或一个新对话（`acceptWithNewSession`）。已接受的投递在重启后仍然存在，并在接收方空闲时派发，与跨会话投递一致。
- 派发会唤醒接收方智能体执行一轮转述。投递带有一段由宿主写入的说明（[agentUserContent.ts](../../../../src/main/ai/runtime/agentUserContent.ts)），让智能体成为向用户报告的一方：用户看不到报告，所以智能体用自己的话直接告诉用户报告的内容，先说用户最关心的部分；除非用户问起，不提任务运行了、这是第几次、怎样开始的，或者它重复了之前的内容。投递消息和转述回复都进入对话的原生历史，因此用户的下一条消息和下一次 fork 都能看到这份报告。绑定的对话积累的是报告和转述，而不是运行过程。本地 runtime（Codex、ACP）收到同样的信封。
- 投递信封带有一个带类型的 `scheduledRun` 判别字段（`taskId`、`runId`、`firedAt`），与委托判别字段并列。渲染层在每种消息样式下都把这类投递显示为一行标记：“定时任务”加任务名，转述失败时带失败徽标，并链接到管理页上的那次运行。它从不显示报告原文。全局搜索不收录报告，搜索的对话预览把报告显示为标记。标记读取的是信封快照，因此运行会话被删除后仍可阅读；已完成运行的会话在投递后立即删除（§7）。
- 新建会话：只有存在报告时才创建对话。对话以任务名和触发时间命名，作为该智能体的普通对话出现在列表中。它共享运行的工作区和环境（§6）。它的 `taskId` 为空，由审计行把它和那次运行关联起来，报告被接受时它也关联到任务（§6）。
- 审计关联在接受投递的事务中写入（`report: 'pending'`、接收的对话和消息），并随投递的终态写入一同结算：转述轮成功或被中断（例如用户点了停止）时为 `relayed`，因为报告已经送到对话里；转述失败、无法开始，或其对话或智能体被删除时为 `relay-failed`。转述失败时，投递消息及其错误留在对话中，与其他失败的投递一致。
- 投递未被接受的报告（目标对话已被删除，或投递写入因备份、回收站清除或生命周期操作而暂停）记为 `undelivered`。运行仍然算完成。运行会话保存着它唯一的副本，并按 7 天保留期处理。

### 5. 开始时间与重叠

- 运行在触发时间开始，除非 job 系统把它挡住：现有的 `agent:<agentId>` 并发上限、同时运行 50 个 job 的全局上限，或者所有后台 job 被暂停（例如备份期间）。被挡住的运行记为 `queued`。
- 使用已有会话的运行不与之前的报告串行。运行 fork 的是它开始时绑定对话的样子（§2）。如果上一份报告还在等对话空闲，这次 fork 就不包含它；绑定对话里的转述轮仍能看到两份报告。
- 同一任务有运行正在进行时，该任务的新运行不会开始。这由审计的开始写入决定，这样的运行记为 `coalesced`，且不开始。该写入失败时，运行照常开始，审计失败不会让一次触发丢失。
- 忙碌的绑定对话从不推迟或跳过运行。运行在自己的会话中开始，只有投递等待对话空闲。复用会话的 `session-busy` 跳过和溢出时释放都已去掉。
- `skipped` 只保留给拥有者被禁用这一不该运行的情况。

### 6. 共享工作区与进入列表的资格

- 系统工作区可按引用共享。一个会话可以引用另一个会话的系统工作区而不拥有它：运行会话引用绑定对话的工作区（§2），报告对话引用其运行会话的工作区（§4）。只有在没有任何存活会话引用时，归档和永久删除才会打包或删除系统工作区；最后一个引用会释放它，被多个会话共享的工作区只打包、恢复和上报一次。与其他写入者一样，运行不会在正被归档转换的工作区中启动。用户工作区本来就是共享的，不受影响。
- 面向用户的 fork 继续复制，因为 fork 出来的对话是一个独立分支，它的文件不应在源对话之下被改动。
- 工作区环境本来就按引用共享：会话行带有 `environmentId`，只有没有任何会话行引用时环境才会被释放（[AgentWorkspaceEnvironmentService.ts](../../../../src/main/data/services/AgentWorkspaceEnvironmentService.ts) 中的 `listUnreferenced`）。运行会话沿用绑定对话的 `environmentId`，报告对话沿用其运行会话的 `environmentId`。
- 对话通过 `agent_task_conversation`（`taskId`、`sessionId`、`isBound`、`hasDelivered`）与任务相关联，由 `AgentTaskConversationService`（[AgentTaskConversationService.ts](../../../../src/main/data/services/AgentTaskConversationService.ts)）负责。绑定对话设置 `isBound`，将报告接收进对话设置 `hasDelivered`。换绑、解绑、关闭“使用已有会话”、更换任务的工作区、归档对话和把它转给其他智能体都会清除 `isBound`，但仅在 `hasDelivered` 为真时保留关联（从未投递过的绑定会直接删除），从而保证未实际产生输出的曾用绑定不会残留在远程按 `taskId` 发现或“同时删除相关会话”中。部分唯一索引让一个任务最多绑定一个对话，一个对话可以被多个任务绑定，`CHECK` 约束保证 `isBound = 1 OR hasDelivered = 1`。两个外键都级联删除，所以删除任务或对话会移除其关联。一条 `CHECK` 约束让 `agent_session.taskId` 只出现在 `background` 会话上，用来标记任务的运行会话。
- 列表只按会话类型区分对话（[AgentSessionService.ts](../../../../src/main/data/services/AgentSessionService.ts) 中的 `conversationFilter`）。所有对话，包括绑定对话、报告对话和旧版本的逐次运行对话，都与智能体的对话一同列出，并纳入最近会话恢复、搜索和智能体统计。运行会话是 `background`，从不出现在列表中。
- 用户在这两种对话中发送的消息都是普通的对话活动，不会改变任务的提示词或调度。

### 7. 运行审计：`agent_task_run` 表

由智能体任务领域拥有的一张业务表，记录任务的每次运行，不受 `job` GC 影响。迁移 `0058_agent_task_run` 创建这张表。

| 列 | 含义 |
|---|---|
| `id` | 运行标识 |
| `taskId` | `job_schedule.id`，`ON DELETE CASCADE` |
| `agentId` | 拥有者智能体，用于按智能体查询 |
| `jobId` | 对 job 行的软引用（无外键，job 行会被回收）；存在时等于 `id` |
| `trigger` | `schedule`、`catch-up`、`manual` 或 `missed` |
| `status` | `queued`、`running`、`completed`、`failed`、`cancelled`、`interrupted`、`skipped`、`missed` 或 `coalesced` |
| `reasonCode`、`reason` | 跳过、失败、合并或错过的说明 |
| `missedCount`、`lastFireAt` | 来自 `JobMissEvent`，用于错过的行 |
| `scheduledAt`、`startedAt`、`finishedAt` | 计划时间与实际时间 |
| `runSessionId` | 运行的后台会话，`ON DELETE SET NULL` |
| `contextSource`、`contextReason` | `fork` 或 `fresh`，以及使用已有会话的运行为何从空上下文开始 |
| `report` | `none`、`pending`、`relayed`、`relay-failed` 或 `undelivered` |
| `reportSessionId`、`reportMessageId` | 承载报告的对话和投递消息，`ON DELETE SET NULL` |
| `summary` | 写给用户的一句话概要（§3）；运行未完成或没有给出有效结果时为空。从升级前回填的运行保留其 job 存下的回复摘录 |

- 写入点：[AgentTaskRunService.ts](../../../../src/main/data/services/AgentTaskRunService.ts) 在入队、开始、结束和转述时按 `jobId` upsert。`onMissed` 在每次启动补跑检测时写一行 `missed`，带上 `missedCount`（实际错过的触发时间个数，上限 10,000）和 `lastFireAt`，且不执行任何运行。启动时，一次对账把 job 行和审计行联查，修复丢失了终态写入的行，并回填升级前的运行。
- 保留期：审计行保留 180 天。对已完成的运行，`agentTaskJobHandler.onSettled` 调用 `AgentJobsService.releaseRunSession`，在话题的终态派发结束后，以受跟踪的后台工作永久删除其会话。报告不是 `undelivered` 的已完成运行，其会话都可以释放。投递位于接收方对话中，只以软引用记录发送方（[agentSessionMessage.ts](../../../../src/main/data/db/schemas/agentSessionMessage.ts) 的 `deliverySenderSessionId`），因此删除后照常转述。其他已结束运行的会话（包括失败、超时、中断、取消和未送达的报告）从 `coalesce(finishedAt, scheduledAt)` 起保留 7 天（`RETAINED_RUN_SESSION_MS`），以便排查失败。审计行保留并清空 `runSessionId`。保留期清理只删除由 `runSessionId` 关联、未进入回收站的 `background` 会话，因此从不删除绑定对话或报告对话，也从不删除仍被其他会话引用的工作区（§6）。与回收站清除一样，删除运行会话会释放不再被其他会话使用的工作区环境。崩溃后重放的运行会删除被它替换的运行会话。
- 每日运行的 `agent.task-run-retention` 任务（[agentTaskRunRetentionJobHandler.ts](../../../../src/main/ai/agents/agentTaskRunRetentionJobHandler.ts)）在 03:30 执行，启动后会补跑一次，且只注册一次。它逐个删除因会话忙碌或崩溃而遗留的运行会话，以及超过 7 天的会话，每批 50 个，因此一个忙碌的会话不会挡住其余会话。之后，它按每批 500 行清除计划时间早于 180 天、且运行会话已不存在的审计行。
- 删除任务时，先清除它的运行会话，中止并等待仍在其中运行的工作结束，再删除计划，审计行随之级联删除。删除对话框提供“同时删除 N 个相关会话”，默认不勾选，只在数量大于零时显示。相关会话是该任务关联的、所属智能体的存活对话（§6）：它绑定过的对话和它投递过报告的对话。勾选时，它们像任何对话归档一样随任务移入归档，所以仍在回复的对话会让删除失败，任务保留。不勾选时，它们保持打开并留在列表中，其关联随任务删除。绑定的对话可能是用户原有的对话（§10），因此删除任务本身从不关闭它。
- 读模型读取审计表：桌面端任务日志、远程 Task API 的运行列表（`agentTaskQueries.ts`）和运行通知（`agentTaskNotification.ts`）。远程映射保持已发布的 schema：跳过或合并的运行映射为结果为 skipped 的已完成运行，中断的运行映射为失败，错过的触发因为从未运行而不列出。已完成的远程运行，其结果指向接收其报告的对话；没有报告机制之前的运行则指向其运行会话。已取消运行的 `finishedAt` 是请求停止的时间，与桌面端的显示一致，因为任务调度的恢复可能要到下次启动才结算该任务记录。

### 8. 智能体查询入口

- `cron` 工具有 `runs` 动作。给定任务 id、可选的状态列表和游标，它按计划时间从新到旧返回调用方智能体最多 20 条审计行，包括错过、跳过、失败和合并的运行，以及它们的原因、概要、上下文来源和原因、报告状态和会话 id。智能体不拥有的任务会被拒绝，任务属于其他智能体期间写入的行不会返回。游标是 `scheduledAt:id` 形式的键集游标。
- `list` 为每个已暂停的任务带上 `pauseReason`：`user`、`circuit-breaker`、`owner-unavailable`（拥有者被归档或禁用），或 `missed`（一次性任务的时间在其智能体归档期间已过）。
- `pause` 和 `resume` 让任务停止触发和重新开始，与任务卡片使用同一组命令，保留提示词、计划和绑定的对话。`resume` 拒绝已完成的一次性任务和已错过的任务。两者都会改动任务，因此约束 `add`、`update` 和 `remove` 的轮次规则同样适用。
- 智能体通过 `session_read` 读取自己仍保留的运行会话，该工具可以解析 `background` 会话。
- 这些工具只存在于挂载了 Cherry 工具的 runtime 中，即内置的 Claude Code 和 Pi Durable runtime。本地 runtime 不接收 Cherry 工具：CLI 拥有自己的 MCP 配置（[本地智能体 runtime](../../../../docs/dev/references/ai/local-agent-runtime.md)），而[本地智能体委托](../../implemented/feature/2026-11-09-local-agent-delegation.md) Spec 把本地智能体定位为目标而非调用方。本地智能体拥有的任务，其运行历史可在 UI 中查看。

### 9. 心跳已下线

- 心跳不再是一个概念。智能体的 `heartbeat_*` 设置、心跳页和创建步骤、`config` 工具的 `heartbeat` 字段、`ai.agent.heartbeat.*` 命令、`/agents/:agentId/heartbeat` 接口、计划同步与修复、保留名称、runtime 的 `heartbeat` 能力标记，以及心跳框定语都已删除。保留 prompt 仍是保留字：任务命令拒绝它，仍带着它的 job 以 `retired-heartbeat` 跳过，不会发给模型。周期检查就是普通的定时任务。
- `AgentJobsService.onInit` 在 JobManager 启动恢复之前等待 `convertHeartbeatSchedules()`（[heartbeatConversion.ts](../../../../src/main/ai/agents/heartbeatConversion.ts)）完成。它就地转换每个 prompt 去掉首尾空白后等于心跳保留 prompt 的 `agent.task` 计划，使其 id、job 历史、审计行和暂停状态得以保留。SQL 迁移做不到这一点，因为 `heartbeat.md` 位于智能体数据目录中。
  - 清单有内容（`heartbeat.md` 去掉 HTML 注释和空行后不为空）的心跳，转换为以该清单为 prompt 的任务。它按应用语言命名为“<智能体名> 的心跳”（`agent.task.converted_heartbeat_name`），去掉计划名称保留的开头 `__`，名称已被占用时改为唯一名称；保留原有间隔和超时，使用“使用已有会话”选项，在系统工作区中运行，不订阅频道。开启的心跳保持开启；暂停的心跳（包括熔断暂停或拥有者被归档）保持暂停并保留原因。
  - 清单为空、缺失、无法读取或只有保留 prompt，或其智能体行已不存在的心跳没有可转换的内容，其计划直接删除。
  - 带保留 prompt 的活动 job 会被取消。转换后的计划不再带保留 prompt，所以之后的启动不会再找到要转换的计划。
  - 从迁移 v1 数据的 v2.2.2 起，每次启动都会根据智能体的心跳设置同步这些计划，所以这些计划就是需要转换的全部，包括来自 v1 的心跳。
- `heartbeat.md` 留在磁盘上，不再被读取。已存储的 `heartbeat_*` 键被忽略。
- “使用已有会话”选项正符合心跳的本意：运行从对话的上下文开始，报告进入同一个对话，而不是每次各建一个。与任何未选择对话就创建的“使用已有会话”任务一样，第一次运行时创建绑定对话。

### 10. 绑定用户选择的对话

- 在“使用已有会话”选项下，任务表单列出该智能体仍存在的对话，包括其他任务绑定的对话，默认由第一次运行创建对话。这实现了 #21190 的[会话选择器](../../rejected/feature/2026-11-13-scheduled-task-session-picker.md)。
- 任务命令接受 `reuseSessionId`。所选对话必须是该任务所属智能体仍存在的对话；否则命令失败。是否有其他任务绑定它不影响结果。绑定在一个写事务中把任务的绑定标记从当前对话移到所选对话，原对话保留关联，任务改用该对话的工作区。传 `null` 解除绑定，下一次运行会创建对话；更新时不带 `reuseSessionId` 则保持绑定不变。关闭“使用已有会话”或更换任务的工作区也会解除绑定，该对话保留关联。
- `cron` 工具也能绑定对话。`add` 默认绑定调用方所在的对话，除非 `reuse_session` 为 false；`update` 带 `reuse_session: true` 时绑定调用方所在的对话；两个动作都可以用 `session_id` 指定同一智能体的另一个对话。其他任务绑定的对话同样会被绑定。调用方会话不能绑定时（例如运行会话），工具结果会说明任务的结果去往哪里，智能体就不会承诺把结果发到当前对话。
- 绑定丢失从不会让触发失败（§1）。任务照常报告，新对话出现在智能体的列表里。
- 从对话列表或历史记录归档或永久删除单个绑定的对话时，会列出绑定它的每个任务，并询问是否同时删除，默认不勾选。任务在对话之后删除，效果与在管理页删除相同；恢复对话时只恢复对话本身。批量删除、删除工作目录分组和删除智能体时不会询问。
- 归档对话或把它转给其他智能体会解除绑定，但保留关联。撤销归档或从归档恢复对话时，不恢复它的绑定。任务保留的话，由用户在任务表单中重新绑定该对话。

### 11. 管理页与绑定的对话

- 定时任务页面是一个管理页。它的侧栏列出“添加任务”、带未读数的“最近运行”，以及按状态分组的任务，每个任务行末尾显示状态（依次为进行中的运行、未读、失败）。“最近运行”先列出即将到来的触发，再按天分组、从新到旧列出所有任务的运行，可筛选为“全部”、“已完成”（所有已完成的运行，不论是否发了消息）或“失败和错过”。任务视图显示它的操作、所属智能体、根据审计统计的最近 7 天运行结果（一条错过记录只计其落在这 7 天内的触发），以及它的运行。运行列表只占一个 Tab 停靠点，方向键、Home 和 End 在行间移动。
- 页面不嵌入对话。报告已送达的运行，在其对话未归档时，在“工作”里打开该对话并定位到报告标记。旧版本中在对话里执行的运行打开那个对话。保留了后台运行会话的运行打开运行过程弹窗，显示本次运行自己的回复和工具调用（不含 fork 复制进来的历史），并说明只有未成功完成的运行记录保留运行过程，以及还有几天会被保留期清理。
- 已转述的报告在其任务结果通知未读时即为未读。读过或清除该通知，或打开接收该报告的对话，都会把它标为已读。除此之外不存储其他未读状态。通知中心的「系统」类别关闭时投递的报告不产生通知，永远不会未读；通知 30 天后过期，报告随之变为已读。
- 绑定的对话显示其任务的状态。它在列表中的那一行以进行中的运行、“已暂停”、“已结束”或下一次运行时间结尾；该行自身的待审批、正在回复或出错状态优先显示，未读的行保留任务状态并显示未读点。对话顶栏可打开该任务。输入框上方提示进行中的运行及其已运行的时长，排队中的运行显示为即将运行；任务暂停或错过时提供管理任务的入口。
- 运行从不等待用户（§1），因此两处界面都没有 #27567 草图中的“待确认”状态。

| 读取接口 | 返回内容 |
|---|---|
| `GET /agent-task-runs` | 跨任务或单个任务的审计行，从新到旧分页，每行带任务名、智能体、报告状态、接收报告的对话和消息，以及未读标记 |
| `GET /agent-task-runs/attention` | 每个任务的未读报告数，以及排队或进行中的运行及其开始时间 |
| `GET /agent-task-runs/:runId/process` | 运行记录所指后台运行会话中的回复和工具调用（不含 fork 复制进来的历史，从旧到新），以及保留期何时清理它。会话接口不提供后台会话 |
| `GET /agent-task-conversations` | 绑定了对话的任务 |
| `GET /agent-tasks/:taskId` | 任务及其最近 7 天的运行结果 |
| `GET /agent-tasks/:taskId/related-conversations` | 删除对话框可以随任务一起归档的会话数量 |

### 12. 升级

- 任务不需要迁移选项：开启 `reuseSession` 的任务使用已有会话，并把原有对话作为绑定对话；未开启的任务使用新建会话。心跳按 §9 转换。
- 迁移 `0058_agent_task_run` 创建 `agent_task_run`，`0059_agent_session_workspace_index` 为 §6 的引用检查给会话工作区加索引。`0061_agent_task_conversation` 创建 `agent_task_conversation`，把每个带 `taskId` 的对话关联到该任务（原为复用目标的标为 `isBound = 1`，逐次运行对话标为 `hasDelivered = 1`），并把运行记录中作为报告接收方或直接运行目标的对话标为 `hasDelivered = 1`，随后清空对话的 `taskId`，并删除 `isTaskReuseTarget`。启动对账会用 GC 后尚存的 job 行回填审计行，并把每次运行存下的回复摘录作为概要；更早的历史无法恢复。
- 旧版本中每次运行新建的对话仍可阅读，关联到其任务但不绑定，并出现在普通列表中。
- 携带旧 payload 的排队 job 按新规则运行。
- 发布说明要写明的行为变化：
  - 运行过程不再出现在对话里；对话里每份报告只显示一行标记，以及智能体对它的回复。
  - IM 频道收到的是智能体的回复，而不是运行的输出。
  - 本地 runtime 上使用已有会话的任务，每次运行都不带对话上下文。
  - 新建会话的任务只在智能体作报告时才创建对话。
  - 智能体心跳已移除。有清单的心跳变成名为“<智能体名> 的心跳”的定时任务，持续使用一个对话；清单为空的心跳被删除。
  - 智能体通过 `cron` 工具设置周期检查；`config` 工具不再接受 `heartbeat`。

### 与现有笔记和工作的关系

- 满足 #25687 决策（2026-11-28，单一对话、隔离上下文）的两半：每个结果都到达同一个对话，且没有任何运行带上之前运行的过程。PR #26640 以另一种机制实现该决策；最终采用哪一种需要在 #25687 上定下来。
- 部分取代[定时任务页面](../../implemented/feature/2026-10-31-scheduled-tasks-page.md)：其“任务对话不出现在普通智能体列表中”的规则不再适用，因为列表只按类型区分对话，其心跳排除规则随心跳一同终止，该页面成为不嵌入对话的管理页（§11）。
- 部分取代[远程 Task API](../../implemented/feature/2026-11-12-remote-task-api.md)：运行列表读取运行审计，已完成运行指向其报告对话，已取消运行的 `finishedAt` 是请求停止的时间，心跳排除规则随心跳一同终止。
- 跟随 OpenClaw：它在 2026.11.13 中把心跳退役为普通的自动化任务。Cherry 的心跳随 CherryClaw（#13359）源自这一设计。
- 实现[会话选择器](../../rejected/feature/2026-11-13-scheduled-task-session-picker.md)（§10）并部分取代它：绑定丢失时由下一次运行替换，而不是让触发失败（其 AC3）；其上下文增长警告（其 AC5）随之去掉，因为运行不再把过程写进对话；一个对话也可以被多个任务绑定（其 AC2）。
- 建立在[智能体历史操作边界](../../implemented/architecture/2026-11-08-agent-history-operation-boundaries.md)的 fork 边界之上，并新增一种共享而非复制源工作区的 fork 目标。
- 使 PR #19747（为逐次运行会话分组）的现有形态失去意义。
- 运行会话是没有对话成员身份的纯执行会话，与 #20635 的方向一致。

### 归属

| 位置 | 职责 |
|---|---|
| `src/main/ai/agents/runAgentTask.ts`、`taskRunSession.ts`、`taskRunResult.ts`、`scheduledTriggerFraming.ts` | 每次触发都在后台会话中运行；fork 或声明式降级；运行结果及其兜底；报告投递；触发方式的框定 |
| `src/main/ai/agents/agentTaskJobHandler.ts` | 审计 upsert；`onMissed`；开始时的合并；运行结束时释放已完成运行的会话 |
| `src/main/ai/runtime/claudeCode/`、`packages/agent-runtime-codex/`、`src/main/ai/runtime/piDurable/` | 为运行结果提供回合结束时的输出 schema |
| `src/main/ai/agentSession/fork/AgentSessionForkOperations.ts`、`src/main/data/services/AgentSessionForkService.ts` | fork 到引用源工作区的、归属任务的后台会话 |
| `src/main/ai/agentSession/AgentSessionDeliveryService.ts`、`src/main/data/services/AgentSessionMessageService.ts`、`src/main/ai/runtime/agentUserContent.ts` | 定时运行信封与转述说明；向任务订阅的频道流式输出的转述轮；审计关联与转述结果 |
| `src/main/data/services/AgentSessionService.ts`、`src/main/ai/agents/AgentLifecycleService.ts` | 共享的系统工作区引用；感知引用的归档与清除；列表只按会话类型筛选；绑定事实；删除任务时是否一并删除相关会话 |
| `src/main/data/db/schemas/`、`migrations/sqlite-drizzle/` | `agent_task_run` 和 `agent_task_conversation` 表及其迁移；会话工作区索引 |
| `src/main/data/services/AgentTaskConversationService.ts` | 任务对话关联与绑定标记 |
| `src/main/data/services/AgentTaskService.ts` | 基于审计的运行读模型；最近运行结果；暂停原因；绑定了对话的任务；相关会话；运行过程 |
| `src/main/data/services/AgentTaskRunService.ts` | 审计写入；可释放与已过期运行的查询；智能体的运行分页；跨任务运行与关注项的读取；保留期常量 |
| `src/main/ai/mcp/servers/cherryAutonomyTools.ts` | `cron` 的 `runs`、`pause`、`resume` 动作与暂停原因；`add` 和 `update` 的绑定 |
| `src/main/ai/agents/AgentJobsService.ts` | `releaseRunSession` 和 `discardRunSession`；注册每日保留期任务；绑定所选对话；初始化时转换心跳 |
| `src/main/ai/agents/agentTaskRunRetentionJobHandler.ts` | 以有界批次执行保留期清理 |
| `src/main/ai/agents/heartbeatConversion.ts` | 启动时把心跳计划转换为任务 |
| `src/main/data/services/NotificationRecordService.ts` | 打开对话时把其中报告的任务结果通知标为已读 |
| `src/main/services/remoteAccess/agentTaskQueries.ts`、`src/main/ai/agents/agentTaskNotification.ts` | 从审计表读取运行 |
| `src/main/data/api/handlers/agents.ts`、`src/shared/data/api/schemas/agents.ts`、`src/shared/data/api/schemas/agentTaskRuns.ts`、`src/shared/ipc/schemas/ai.ts` | 管理页读取接口；任务命令的 `reuseSessionId` 和 `deleteConversations` |
| `src/renderer/components/ScheduledTask/TaskFormDialog.tsx` | 两个会话选项与对话选择 |
| `src/renderer/components/ScheduledTask/TaskDeleteConfirmDialog.tsx` | 删除任务时是否一并删除相关会话 |
| `src/renderer/components/ScheduledTask/BoundConversationDelete.tsx`、`src/renderer/components/chat/DeleteConversationOwnerConfirmDialog.tsx`、`src/renderer/pages/agents/components/sessions/Sessions.tsx`、`src/renderer/components/history/AgentHistoryRecords.tsx` | 删除对话时询问是否同时删除绑定的任务 |
| `src/renderer/pages/agents/ScheduledTasksPage.tsx`、`src/renderer/pages/agents/components/ScheduledTask*.tsx`、`src/renderer/hooks/agent/useTaskRuns.ts` | 管理页、运行过程弹窗，以及绑定对话的提示 |
| `src/renderer/pages/agents/components/sessions/SessionItem.tsx`、`src/renderer/pages/agents/AgentChat.tsx`、`src/renderer/components/chat/messages/frame/MessageFrame.tsx` | 对话行和顶栏中的任务状态；报告标记 |

## Alternatives considered

| 备选方案 | 未选择的原因 |
|---|---|
| 每次触发都在绑定对话里运行（之前的复用） | 运行过程填满对话和之后每次运行的上下文，且忙碌的对话会挡住触发 |
| 所有 runtime 都在后台从空上下文运行 | 丢掉了选择使用已有会话的用户想要的对话上下文；只保留为声明式降级 |
| 不跑转述轮，直接插入报告，并在下一轮前拼接待处理的报告 | 需要第二条上下文注入路径，并为 fork、编辑和压缩做特殊处理；投递路径已经存在 |
| 让运行直接写给用户，把文本渲染进对话而不唤醒智能体 | 每份报告省一轮，但没有第二条注入路径时，这段文本进不了智能体的原生历史，智能体无法就它继续讨论或在它的基础上工作 |
| 像面向用户的 fork 一样每次 fork 都复制系统工作区 | 开销随工作区大小在每次触发时增长，副本在其运行会话被删除前不断堆积，且运行写出的文件永远到不了对话的工作区 |
| 把失败投递进对话 | 让失败的运行进入模型上下文；管理页和通知已经能呈现它们 |
| 用 Cherry 工具结束运行并提交概要和报告 | 本地 runtime 接收不到 Cherry 工具，而原生输出 schema 还能覆盖 Codex |
| 只靠提示词要求概要和不报告的判断 | 格式随模型漂移；schema 由 runtime 校验。只在没有输出 schema 的 ACP 上保留 |
| 用报告或转述回复的开头当概要 | 报告是写给智能体的，而没有报告的运行没有转述 |
| 在对话里显示报告原文 | 报告是写给智能体的；用户读的是转述回复（#27567） |
| 保留逐次运行对话，并在智能体列表中分组（#19747） | 对话数量随每次触发增长，且每个都包含完整过程 |
| 让使用已有会话的运行串行，使每次 fork 都能看到上一份报告 | 为了一个少见情况（转述被拖过下一次触发）让运行排在用户聊天之后，还需要不占并发槽位的等待；转述轮本来就能看到每份报告 |
| 接受报告前等待暂停的投递写入恢复 | 只有在运行结束到报告被接受之间恰好开始暂停，报告才会遇到它；报告仍可在运行会话中阅读 7 天 |
| 已完成运行的会话保留 30 天 | 报告送达后运行过程就不再需要，保留它们要占磁盘和 fork 的记录副本；失败运行保留各自的会话以便排查 |
| 把运行历史留在 `job` 行里并延长 TTL | `job` 是所有 job 类型共用的执行状态机；错过的触发没有 job 行；保留策略属于业务拥有者 |
| 保留心跳，把其结果走报告投递 | 保留第二种定时任务，带着配置驱动的同步、保留 prompt，以及每个任务读取方里的例外，而它做不到任何任务做不到的事 |
| 直接删除心跳计划，不做转换 | 写过检查清单的用户会在应用内毫无提示地失去定期运行；转换后任务照常运行，不需要的用户自行暂停或删除 |
| 把心跳转换为“新建会话”任务 | 高频检查会为每份报告新建一个对话，且其运行失去对话上下文 |
| 转换后的任务继续读取 `heartbeat.md` | 为一个用途引入基于文件的 prompt；清单移入任务表单本来就能编辑的 prompt |
| 像 OpenClaw 的 `skipIfScratchEmpty` 那样，清单为空就跳过运行 | 转换出的 prompt 从不为空，而任务也不读取可能变空的文件 |
| 让运行等待用户确认，显示为“待确认”（#27567） | 定时运行本应在无人看着时完成，而无人值守规则已经决定每个调用；等待中的运行会一直占着并发槽位，直到用户回来 |
| 在任务表单和运行过程弹窗中告诉用户哪些运行不能 fork | 暴露了用户无法据此行动的实现细节；审计已为智能体和排查记录它 |
| 删除绑定的对话时总是保留任务，或总是一起删除 | 哪种默认都会让一部分用户失望；只有绑定的对话才会多问这一次 |
| 像以前一样，删除任务时一并归档绑定的对话 | 绑定的对话可能是用户原有、仍在使用的对话；除非用户要求，删除任务不应把它带走 |
| 一个对话只对应一个任务，沿用 `agent_session.taskId` 记录 | 换绑或归档会丢掉“这个对话收到过该任务报告”的记录，以后只能从消息里重建；关联表能保留它，也让多个任务向同一对话报告 |
| 对话脱离任务时清空其 `taskId`，让按任务关系筛选的列表继续列出它 | 为了迁就列表筛选而删掉正确的关联；按会话类型区分即可列出所有对话，且不丢失任何关联 |
| 恢复已归档的对话时一并恢复绑定 | 归档时需要记住绑定关系，而任务在此期间可能已绑定其他对话；在任务表单里重新绑定只需一步 |
| 像会话选择器提议的那样，绑定的对话不在时让触发失败 | 在用户重新绑定之前报告会中断；新的绑定对话让报告继续送达，并出现在智能体的列表里 |
| 像之前的页面那样在管理页里嵌入任务的对话 | 同一个对话会有两个归处；报告和转述属于“工作”，与智能体的其他对话放在一起（#27567） |
| 在运行上存储未读状态 | 任务结果通知已经带有已读状态，由通知和对话负责清除；再加一个标记会与它不一致 |
| 通过会话接口提供运行过程 | 会话接口有意排除后台会话；按运行限定的读取只暴露运行记录所指的会话 |
| 通过 skills 和 API 网关的 MCP 代理把任务数据暴露给本地 CLI | 让外部 CLI 依赖 Cherry 的任务领域，需要手动配置网关，且没有调用方身份 |

## Consequences

- **转述开销。** 每份报告都要在接收对话中跑一轮转述。那里的上下文只有报告和用户的聊天，而不是运行过程，因此保持精简；但高频任务每份报告都会多一轮。
- **共享工作区的干扰。** 运行和用户在绑定对话中的回合可能同时修改同一批文件，而在对话内运行时从不会这样。这一点可以接受；#27567 可以对会改文件的任务给出提醒。
- **共享所有权。** 感知引用的归档和清除会涉及每一条会话删除路径。漏掉一条，就会打包或删除另一个会话正在使用的目录；AC9 的测试覆盖每一条路径。
- **降级的上下文缺口。** 本地 runtime 上使用已有会话的运行看不到对话，只有转述轮能看到。依赖之前对话内容的任务提示词需要自己写明所需信息。
- **fork 开销。** 每次 fork 都要准备原生历史产物（Claude Code worker 或 Pi Durable 同存储 fork），高频任务会频繁 fork。已完成的运行在投递后随会话立即删除它们；失败的运行保留 7 天。
- **ACP 上的 schema 遵循度。** ACP 智能体只凭提示词以 JSON 返回结果。格式不对的结果会把回复保留为报告，因此不会丢内容，但这次运行没有概要。在所有 runtime 上，智能体仍可能报告琐碎的结果。
- **fork 不含上一份报告。** 上一份报告还在等绑定对话空闲时开始的运行，fork 里没有它。转述轮仍能看到两份报告。
- **无报告运行的工作区。** 没有报告的新建会话运行结束后，没有任何对话引用它的系统工作区，因此工作区随会话一并删除。需要保留的成果应放在用户工作区或写进报告。
- **报告对话增长。** 高频的新建会话任务每份报告都会创建一个对话。删除任务时可以把它们一并归档；其他清理属于 #27567（#24719）。
- **本地压缩缺口。** 本地 Codex 和 ACP 对话中的无人值守转述轮无法由 Cherry 压缩，依赖原生压缩或溢出兜底；不过报告让上下文增长的速度远低于原来的运行过程。
- **睡眠期间的错过。** 应用运行但系统睡眠期间错过的触发不在启动补跑的覆盖范围内；这种情况由 #27552 负责。
- **清理 IO。** 每个已完成的运行都会删除自己的会话，这会触及原生 transcript 文件。删除在派发结束后以受跟踪的后台工作执行，周期清理按批进行。
- **远程客户端。** 远程客户端收到的是消息片段而不是信封，因此在远程协议能描述定时运行投递之前，移动端会把报告显示为一条用户消息。
- **重启后的频道。** 重启后恢复的转述轮不会重新挂上频道监听，因此那次转述回复不会发到任务的频道。
- **保留期文案。** 运行过程弹窗说只有未成功完成的运行记录保留运行过程，但报告未送达的已完成运行同样保留。弹窗里的天数对每个保留的运行都是准确的。
- **转换后心跳的频率。** 转换后的心跳触发频率不变，但现在像任何任务一样 fork、转述和通知，所以一个经常有报告的 30 分钟检查会给同一个对话增加转述轮。通知数量归 #26595 处理。
- **空的绑定对话。** 转换后心跳的第一次运行会创建绑定对话，即使从未收到报告，它也会留在智能体列表中。

## Verification

- AC1 — `taskRunSession.test.ts`（真实数据库）为新建会话、fork 和空上下文三种运行打开带 `taskId` 的 `background` 运行会话；`runAgentTask.test.ts` 的运行会话用例组和重写后的 `runAgentTask.visibility.test.ts` 确认没有运行过程写入对话；把运行建成 `conversation` 会让它们变红。
- AC2 — `publication.test.ts` 把最近一条可 fork 的回复 fork 到归属任务的后台会话，与源会话共享工作区且不复制；`taskRunSession.test.ts` 保留绑定的工作区、环境和模型。Electron：对绑定了所选对话的任务执行“立即运行”，审计记录 `context_source = fork`。
- AC3 — `taskRunSession.test.ts` 覆盖 `runtime-unsupported`、`no-forkable-reply` 和 `fork-failed`，每种都在绑定的工作区和环境中从空上下文开始，报告目标仍是绑定的对话；因取消而失败的 fork 不打开降级会话；`runAgentTask.test.ts` 的 `delivers the report of an existing-session run to the bound conversation` 投递到这个目标。未在 Electron 中用本地智能体验证。
- AC4 — `AgentSessionMessageService.scheduledRun.test.ts`（真实数据库）写入信封和审计关联，并结算每种转述结果；`agentUserContent.test.ts` 和 `localContent.test.ts` 为内置和本地 runtime 框定报告；`MessageGroup.test.tsx` 在每种消息样式下都只渲染标记、不显示报告原文；同一个定时运行测试让报告及其 fork 副本不进入全局搜索，`GlobalSearchMessagePreviewPanel.test.tsx` 把报告预览为标记。Electron：三个任务投递了报告，转述回复直接说出内容；在“工作”里打开运行会闪烁定位到它的标记。跨重启的存活依赖现有的持久投递路径，未针对定时运行重新验证。
- AC5 — `runAgentTask.test.ts` 对报告为 null、回复为空或失败的运行不投递任何内容、不创建对话；`agentTaskJobHandler.test.ts` 对被合并的运行不启动任何内容。
- AC6 — `taskRunResult.test.ts`、`AgentTaskRunService.test.ts`（只有已完成运行才存概要）、`agentSessionWarmup.test.ts`、Codex 的 `session.test.ts` 和 `CodexSessionHost.test.ts`、`PiDurableRuntimeConnection.native.test.ts`（真实 Durable 环境），以及 Claude Code 用例 `finishes the turn when Claude runs out of structured-output retries`；17 处故障注入各自让一个测试变红。
- AC7 — `AgentSessionMessageService.scheduledRun.test.ts` 恰好创建一个普通对话，其第一条消息是该投递，并由审计行关联；`runAgentTask.test.ts` 让它使用运行的工作区和环境。
- AC8 — `AgentTaskRunService.test.ts` 在同一任务有运行进行中时合并新的开始，但不跨任务、也不对重启的 job 合并；`runAgentTask.test.ts` 和 `taskRunSession.test.ts` fork 的是开始时绑定对话的样子，且从不等待它。Electron：在使用另一个对话时，运行按计划和通过“立即运行”启动；忙碌的绑定对话未做实机验证。
- AC9 — `AgentSharedSystemWorkspace.test.ts`（真实数据库）、`AgentLifecycleService.workspace.test.ts` 的共享工作区用例组（真实数据库和文件）和 `agentArchiveWorkspaceJobHandler.test.ts`；回收站、清除、周期清理、恢复和归档路径上的 10 处故障注入各自让一个测试变红。
- AC10 — `AgentSessionService.test.ts` 不论任务关联如何都列出智能体的所有对话，覆盖普通列表、最近会话恢复、`isOrdinaryConversation` 和统计，并让运行会话保持在外；`AgentSessionVisibility.test.ts` 在 DataApi 分页、最近会话恢复和读取中把关联任务的对话当作普通对话；`conversationListSort.test.ts` 和 `taskRunSession.test.ts` 让运行会话保持在外；搜索只按类型过滤（§6）。
- AC11 — `AgentTaskRunService.test.ts` 和 `agentTaskJobHandler.test.ts` 在入队、开始和结束时为每个 job 写一行；对账修复丢失的终态写入，并在 33,000 个 job 下不超过 SQLite 的变量上限。
- AC12 — `catchUp.test.ts` 计算实际错过的触发时间个数，`agentTaskJobHandler.test.ts` 由 `onMissed` 写一行 missed 且不运行。
- AC13 — `AgentTaskRunService.test.ts` 的保留期用例组（可释放性、过期、审计清除）、`AgentJobsService.test.ts` 的运行保留用例组（真实生命周期、JobManager 和数据库：立即释放、周期清理、51 个会话的清理和环境释放）、`runAgentTask.test.ts` 的 `discards the session a replayed run replaces`，以及 `AgentSessionMessageService.scheduledRun.test.ts` 中发送方删除后照常转述；`MessageGroup.test.tsx` 只凭信封渲染标记。
- AC14 — `cherryCron.integration.test.ts`（真实数据库和 AgentJobsService）只返回拥有者的行及原因和暂停原因，并拒绝其他智能体；`cherryAutonomyTools.test.ts` 检查投影、过滤和游标；`readConversation.test.ts` 读取后台运行会话。
- AC15 — `AgentTaskService.integration.test.ts`、`agentTaskQueries.test.ts` 和 `agentTaskJobHandler.test.ts` 从审计读取日志、远程运行和通知，把新状态映射到已发布的 schema，并让已完成的远程运行指向其报告对话；`AgentSessionDeliveryService.test.ts` 只把转述流式发送到任务的频道。
- AC16 — `agentTaskConversationMigration.test.ts` 在 `0061_agent_task_conversation` 之前播种数据库，检查任务绑定过、运行过或投递过报告的每个对话都变成关联并带正确的 `isBound` / `hasDelivered` 标记，对话失去 `taskId` 而运行会话保留，且满足 `CHECK(is_bound = 1 OR has_delivered = 1)`。`runAgentTask.upgrade.test.ts` 在 `0058_agent_task_run` 之前播种数据库，迁移并对账后，复用任务的对话保持绑定并出现在列表中，逐次运行对话作为其任务的关联出现在列表中，消息保持不变，旧 payload 的 job 以后台运行执行，请求 fork 绑定的对话并把报告交给投递（运行时 fork 和投递为 mock）。
- AC17 — `AgentJobsService.test.ts` 和 `AgentLifecycleService.workspace.test.ts` 删除审计行、对话关联和运行会话（中止忙碌的会话），让任务的对话保持打开并留在列表中，并且只在用户要求时归档相关会话，其中有对话仍在回复时拒绝删除，归档另一任务的绑定对话时刷新那个任务；`ai.test.ts` 把这一拒绝传给渲染进程；`TaskDeleteConfirmDialog.test.tsx` 显示数量并传递用户的选择。
- AC18 — `heartbeatConversion.test.ts` 和 `AgentLifecycleService.recovery.test.ts` 中的初始化顺序测试；12 处故障注入全部让测试变红。
- AC19 — 心跳的代码、接口、命令、能力标记、表单字段、页面和创建卡片都已删除；`pnpm typecheck` 通过，`i18n:unused:check` 报告没有未使用的键。保留 prompt 仍是保留字：`AgentJobsService.test.ts` 在创建和更新时拒绝它，`runAgentTask.test.ts` 跳过带着它的 job，且不打开会话。
- AC20 — `runAgentTask.test.ts` 的 `completes a run whose report could not be accepted and records the report as undelivered`、`AgentSessionMessageService.scheduledRun.test.ts` 的对话已删除用例，以及保留期用例组中从未被接受的用例（会话被保留）。
- AC21 — `AgentJobsService.test.ts` 在创建和更新时绑定所选对话（包括其他任务绑定的对话）并采用其工作区，拒绝后台会话或其他智能体的对话，传 `null` 时解除绑定；`cherryCron.integration.test.ts` 在 `add` 和 `update` 时绑定调用方所在的对话，也绑定智能体用 `session_id` 指定的对话，即使已有其他任务绑定它，但不绑定其他智能体的对话。Electron：选择器列出了智能体的对话。
- AC22 — `AgentTaskRunService.test.ts` 在每种筛选下从新到旧列出所有任务的运行，并统计最近 7 天的结果，一条错过记录只计窗口内的触发；`ScheduledTasksPage.test.tsx` 和 `ScheduledTasksPage.endStates.test.tsx` 把报告打开到其消息、把保留的运行打开到运行过程弹窗；`AgentTaskService.integration.test.ts` 从旧到新读取运行过程并返回 `clearsAt`，fork 的运行从继承的历史之后开始列出步骤，旧版本的运行改为打开其对话。Electron：“最近运行”、筛选、超时运行的运行过程弹窗，以及在“工作”里打开报告。
- AC23 — `AgentTaskRunService.test.ts` 在接收对话被打开或通知过期之前把已送达的报告标为未读，`NotificationService.test.ts` 随通知把它标为已读，并在「系统」类别关闭时不记录通知。Electron：打开对话后未读数从 4 降到 1。
- AC24 — `ScheduledTaskConversation.test.tsx`（进行中、排队、暂停和错过的提示，顶栏，行尾；多个任务时该行的优先顺序、顶栏的任务列表和每个进行中任务各一条提示）和 `SessionItem.test.tsx`（状态优先级和未读点）。Electron：行尾状态、顶栏按钮和提示，包括可以点击的“管理任务”按钮。
- AC25 — `runAgentTask.test.ts` 以 `headless` 和 `autoApproveHeadlessTools` 启动每次运行，`ScheduledTasksPage.endStates.test.tsx` 的运行行和任务状态没有待审批状态。
- AC26 — `BoundConversationDelete.test.tsx`、`DeleteConversationOwnerConfirmDialog.test.tsx`、`Sessions.test.tsx` 和 `HistoryRecordsView.agent.test.tsx` 只对绑定的对话询问、列出每个绑定的任务、默认不勾选，并在对话之后删除所有绑定的任务。Electron：绑定对话的归档和永久删除对话框都显示了这个选项。
- AC27 — `AgentSessionService.test.ts` 让多个任务绑定同一对话，任务解绑、对话移入归档或转给其他智能体后仅保留已投递过输出的关联（从未投递过的绑定会在解绑时移除），归档的对话恢复后不绑定并仅保留已投递关联，且在 SQLite 中保证每个任务最多绑定一个对话；`AgentLifecycleService.workspace.test.ts` 验证从未收过报告的解绑对话不会随任务删除被归档；`AgentSessionMessageService.scheduledRun.test.ts` 把新建会话报告的对话关联到任务，在向已绑定对话投递报告时设置 `hasDelivered`，任务已删除时不建关联，并接受投递到其他任务也绑定的对话的报告；`agentTaskQueries.test.ts` 在 job 清理和解绑之后分页列出任务的对话。
