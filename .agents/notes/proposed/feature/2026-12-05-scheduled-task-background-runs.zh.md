# Agent Note: 定时任务后台运行、报告投递与运行审计

Status: proposed

[English](2026-12-05-scheduled-task-background-runs.md) | 中文

## Problem

基线为 `327d21e959`（`origin/main`）：

1. **用户无法在智能体对话旁找到任务结果。** 未开启 `reuseSession` 时，每次触发都新建一个 `conversation` 会话（[runAgentTask.ts](../../../../src/main/ai/agents/runAgentTask.ts)）。为了让智能体列表可用，所有归属任务的会话都被 `taskId IS NULL` 排除在普通列表之外（[AgentSessionService.ts](../../../../src/main/data/services/AgentSessionService.ts) 的 `ordinaryConversationFilter`），复用任务唯一的那个对话也不例外。因此结果只能放在独立的[定时任务页面](2026-10-31-scheduled-tasks-page.md)。Issue #25225、#24719、#25687 和 PR #19747 都源于这种割裂。
2. **复用的对话被运行过程填满。** 开启 `reuseSession` 时，每次触发都在对话里运行，每次运行的所有工具调用和中间输出都留在历史中。上下文随过程而不是结果增长，之后的每次运行都要为它付出 token。#25687 的报告者希望每次运行不带上之前的运行。
3. **用户聊天时，复用的对话会丢失运行。** 触发落到忙碌的复用会话时不会启动，并被记为 `Skipped (session busy)`（`startAgentSessionRun` 的 `requireIdle`）。
4. **运行不可审计。** 运行历史由 `job` 行派生，终态 GC 会在七天后删除它们（[JobManager.ts](../../../../src/main/core/job/JobManager.ts) 的 `GC_TERMINAL_TTL_MS`）。智能体任务使用 `skip-missed` 补跑策略（[AgentJobsService.ts](../../../../src/main/ai/agents/AgentJobsService.ts)），且 `agent.task` handler 没有实现 `onMissed`，所以 Cherry Studio 未运行期间错过的触发不留任何记录。熔断暂停只存在于调度元数据里。
5. **智能体读不到运行历史。** `cron` 工具只提供 `add`、`update`、`list` 和 `remove`（[cherryAutonomyTools.ts](../../../../src/main/ai/mcp/servers/cherryAutonomyTools.ts)），被问到任务为何没有运行时，智能体无处可查。
6. **心跳是一个隐藏的定时任务，结果无处可去。** 智能体的心跳是一个 `agent.task` 计划，由 [heartbeatSchedule.ts](../../../../src/main/ai/agents/heartbeatSchedule.ts) 根据智能体的 `heartbeat_*` 设置生成，并以一个保留 prompt 识别。每次触发都从智能体数据目录读取 `heartbeat.md`，在隔离的后台会话中运行。这个计划没有频道收件人，而 `notify` 只在有收件人时挂载，所以心跳框定语要求使用的 `notify` 并不存在。用户唯一能看到的痕迹是一条以内部计划名为标题的任务结果通知，任务页还打不开它的目标。任务列表、远程 Task API、智能体统计和运行审计都各自为它开了例外。这个概念随 CherryClaw（#13359）从 OpenClaw 引入；在 OpenClaw 中，心跳在主会话中运行，并提醒最近使用的频道，而 OpenClaw 2026.11.13 已把它退役为普通的自动化任务。

## Proposal

### 范围

本 Spec 确定技术契约：运行在哪里执行、从什么上下文开始、如何以概要和报告结束、报告如何进入对话、重叠处理、工作区共享、进入列表的资格、运行审计，以及智能体的查询入口。呈现和策略遵循 #27567 中的产品方向：选项文案（「使用已有会话」和「新建会话」）、报告标记、侧边栏状态位、取代现有任务页的管理页、通知策略、用户如何切换选项、报告对话的清理，以及删除交互。本 Spec 只写明契约需要它们提供什么。本 Spec 同时下线智能体心跳（§9）。

### 1. 每次触发都在后台会话中运行

- 任务的每次触发（包括补跑和立即运行）都在一个新的、归属该任务（`taskId`）的 `background` 会话中运行。运行过程留在这个会话里，从不进入对话。
- 任务的会话选项决定运行从哪里开始、报告投递到哪里：

| 选项 | 存储 | 运行的起点 | 报告投递到 |
|---|---|---|---|
| 使用已有会话 | 开启 `reuseSession`；通过 `taskId` 和 `isTaskReuseTarget` 绑定的对话 | 绑定对话的一个 fork（§2） | 绑定的对话 |
| 新建会话 | 关闭 `reuseSession` | 空上下文 | 为这份报告新建的对话（§4） |

- 存储和开关保持不变。绑定的对话丢失时，沿用现有的重新绑定行为和[会话选择器](2026-11-13-scheduled-task-session-picker.md)的规则。
- 频道订阅者收到的是接收方智能体的转述回复（§4），从不收到报告或运行的流式输出，因此频道消息要等转述轮回复后才发出。没有报告的运行不向频道发送任何内容。现有的 `[Task failed]` 通知不变。

### 2. 使用已有会话：fork 绑定的对话

- 运行在绑定对话当前分支上、最近一条带有效 fork 检查点的成功助手回复处 fork 该对话。它使用现有的 fork 操作（[AgentSessionForkOperations.ts](../../../../src/main/ai/agentSession/fork/AgentSessionForkOperations.ts)）以及 Claude Code 和 Pi Durable 的原生 fork。与现在一样，处于 pending、streaming 或仍在投递中的行会被排除。fork 的目标是运行的后台会话，而不是一个新对话。
- fork 只复制对话历史。运行在绑定对话的工作区中进行，对话有工作区环境时也使用同一个环境，从不使用副本（§6）。面向用户的 fork 会复制系统工作区，因为那个目录只属于一个会话；但运行写出的文件必须落在对话和用户工作的地方，而且每次触发都复制，开销会随工作区大小增长，占用磁盘和时间。
- **不 fork 的明确降级。** 以下情况下，运行从空上下文开始、仍在同一工作区中进行，其报告仍投递到绑定的对话：
  - 智能体的 runtime 没有桌面端 fork，例如走 `LocalRuntimeDriver` 的本地 runtime（Codex、ACP 智能体等）；
  - 绑定的对话还没有可 fork 的回复；或
  - fork 准备失败。

  降级是声明的，绝不静默。审计行记录上下文来源和原因（§7），任务表单对不能 fork 的 runtime 说明这一降级（#27567）。绑定对话里的转述轮仍拥有完整上下文，因此仍能把这份报告和之前的报告联系起来。

### 3. 运行以概要和可选的报告结束

- 运行以一个按同一份 JSON schema 校验的结果结束：必填的 `summary`，是写给用户的一句话；以及 `report`，是写给接收方智能体的文本，智能体判断没有值得报告的内容时为 null。Cherry 在运行的提示词后追加一段固定指令，说明这两个字段。
- 概要写给用户。它存入运行记录（§7）并显示在管理页上，从不进入对话。报告写给智能体，不需要人类可读；用户读的是转述回复（§4）。
- 每个 runtime 在回合结束时强制这份 schema：Claude Code 通过 Agent SDK 的 `outputFormat`，Codex 通过 `turn/start` 的 `outputSchema`（[protocol.ts](../../../../packages/agent-runtime-codex/src/protocol.ts)）。Pi Durable 是 Cherry 自己的 runtime，对最后一轮做同样的校验。在 Claude Code 上，用尽 SDK 结构化输出重试次数的回合算作没有有效结果的已完成运行，而不是失败。ACP 没有输出 schema，因此 ACP 智能体在最终回复里以 JSON 返回同一个对象，这只能依赖提示词。Cherry 工具则到不了本地 runtime。
- 完成了工作却没有给出有效结果的运行，把去掉首尾空白的最终回复保留为报告，因此格式不对的结果从不丢掉报告；这样的运行不记录概要。最终回复为空视为没有报告。
- 报告为 null 的已完成运行以 `completed` 结束、不产生报告，也不投递任何内容。
- 失败、取消、超时、跳过、合并和错过的运行不投递任何内容。它们带着原因出现在审计、管理页和现有的失败通知中，不进入对话上下文。

### 4. 报告投递与转述轮

- 报告通过 [AgentSessionDeliveryService.ts](../../../../src/main/ai/agentSession/AgentSessionDeliveryService.ts) 作为持久的会话投递进入目标对话。发送方是运行会话。接收方是绑定的对话（`accept`，`replyPolicy: 'none'`）或一个新对话（`acceptWithNewSession`）。已接受的投递在重启后仍然存在，并在接收方空闲时派发，与现在的跨会话投递一致。
- 派发会唤醒接收方智能体执行一轮转述：它把报告当作发给自己的投递消息读取，并回复用户。用户读的是这条回复，而不是报告。投递消息和转述回复都进入对话的原生历史，因此用户的下一条消息和下一次 fork 都能看到这份报告。绑定的对话积累的是报告和转述，而不是运行过程。
- 投递信封新增一个带类型的定时运行判别字段，携带任务 id 和运行 id，与现有的委托判别字段并列。渲染层把这类投递显示为一行标记，写明任务和触发时间并链接到运行记录，从不显示报告原文。标记读取的是信封快照，因此运行会话被删除后仍可阅读；已完成运行的会话在投递后立即删除（§7）。
- 新建会话：只有存在报告时才创建对话。对话以任务名和触发时间命名，作为该智能体的普通对话出现在列表中。它共享运行的工作区（§6）。它的 `taskId` 为空，由审计行把它和那次运行关联起来。
- 转述轮失败时，投递消息及其错误留在对话中，与其他失败的投递一致，审计记录 `relay-failed`。
- 投递未被接受的报告（目标对话已被删除，或投递写入因备份、回收站清除或生命周期操作而暂停）记为 `undelivered`。运行会话保存着它唯一的副本，并按 7 天保留期处理。

### 5. 开始时间与重叠

- 运行在触发时间开始，只受现有的 `agent:<agentId>` 并发上限限制。被该上限挡住的运行记为 `queued`。
- 使用已有会话的运行不与之前的报告串行。运行 fork 的是它开始时绑定对话的样子（§2）。如果上一份报告还在等对话空闲，这次 fork 就不包含它；绑定对话里的转述轮仍能看到两份报告。
- 同一任务有运行正在进行时，该任务的新运行从不开始。这样的运行记为 `coalesced`，且不开始。现在没有任何机制阻止同一任务的两次运行同时进行。
- 忙碌的绑定对话从不推迟或跳过运行。运行在自己的会话中开始，只有投递等待对话空闲。
- `skipped` 只保留给拥有者被禁用这一不该运行的情况。

### 6. 共享工作区与进入列表的资格

- 现在一个系统工作区只属于一个会话：`createSystemWorkspaceForSessionTx` 为该会话创建它，路径中包含会话 id，归档会话时会打包它，删除会话时会删除它。这就是面向用户的 fork 要复制它的原因。
- 系统工作区改为可按引用共享。一个会话可以引用另一个会话的系统工作区而不拥有它：运行会话引用绑定对话的工作区（§2），报告对话引用其运行会话的工作区（§4）。只有在没有任何存活会话引用时，归档和永久删除才会打包或删除系统工作区；最后一个引用释放时的行为与现在相同。与其他写入者一样，运行不会在正被归档转换的工作区中启动。用户工作区本来就是共享的，不受影响。
- 面向用户的 fork 继续复制，因为 fork 出来的对话是一个独立分支，它的文件不应在源对话之下被改动。
- 工作区环境本来就按引用共享：会话行带有 `environmentId`，面向用户的 fork 沿用源会话的环境，只有没有任何会话行引用时环境才会被释放（[AgentWorkspaceEnvironmentService.ts](../../../../src/main/data/services/AgentWorkspaceEnvironmentService.ts) 中的 `listUnreferenced`）。运行会话沿用绑定对话的 `environmentId`，报告对话沿用其运行会话的 `environmentId`，因此环境这边不需要改动。
- 使用已有会话的任务，其绑定对话与普通智能体对话一同出现在列表、搜索和最近对话恢复中：`ordinaryConversationFilter` 放行复用目标。报告对话是没有 `taskId` 的普通对话。任务不再复用该对话时，解绑会同时清空它的 `taskId` 和 `isTaskReuseTarget`，它因此仍是普通对话。运行会话是 `background`，从不出现在列表中。历史上的逐次运行对话保留其 `taskId`，仍不出现在普通列表和最近对话恢复中；搜索本就覆盖所有对话，仍能找到它们。
- 用户在这两种对话中发送的消息都是普通的对话活动，不会改变任务的提示词或调度。

### 7. 运行审计：`agent_task_run` 表

由智能体任务领域拥有的一张新业务表，记录任务的每次运行，不受 `job` GC 影响。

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
| `summary` | 写给用户的一句话概要（§3）；运行未完成或没有给出有效结果时为空 |

- 写入点：在入队、开始、结束和转述时按 `jobId` upsert。`onMissed` 在每次启动补跑检测时写一行 `missed`，带上 `missedCount`（错过的触发时间个数）和 `lastFireAt`，且不执行任何运行。启动时，一次对账会用尚存的 job 行修复丢失了终态写入的行。
- 保留期：审计行保留 180 天。已完成运行的会话在报告被接受投递、或运行以无报告结束后，立即通过现有的永久删除会话路径删除。投递位于接收方对话中，只以软引用记录发送方（[agentSessionMessage.ts](../../../../src/main/data/db/schemas/agentSessionMessage.ts) 的 `deliverySenderSessionId`），因此删除后仍然存在。未完成运行的会话（包括失败、超时、中断和取消）保留 7 天，以便从运行记录排查失败，之后以同样方式删除。报告为 `undelivered` 的已完成运行，其会话同样处理。审计行保留并清空 `runSessionId`。删除运行会话从不删除仍被其他会话引用的工作区（§6），保留期清理也从不删除绑定对话或报告对话。与回收站清除一样，删除运行会话会释放不再被其他会话使用的工作区环境，因为没有人会被询问。崩溃后重放的运行会删除被它替换的运行会话。由 `AgentJobsService` 拥有的周期清理以有界批次执行 7 天和 180 天的限制，并删除因崩溃而没能立即删除的已完成运行会话。这些数值是常量，#27567 可以调整。
- 删除任务会删除其审计行，并永久删除其运行会话，仍在其中运行的工作会被中止。报告对话属于用户，予以保留。绑定的对话沿用现在的归档行为，直到 #27567 另作决定；任务不再复用的对话已不属于该任务（§6），予以保留。
- 读模型的消费方改为读审计表：桌面端任务日志端点、远程 Task API 的运行列表（`agentTaskQueries.ts`）和运行通知（`agentTaskNotification.ts`）。新增状态不得破坏现有远程客户端；远程映射要保持已发布 schema 的兼容。跳过或合并的运行映射为结果为 skipped 的已完成运行，中断的运行映射为失败。已完成运行的结果指向接收其报告的对话。错过的触发从未运行，因此在协议能描述它之前，远程运行列表不包含它。

### 8. 智能体查询入口

- `cron` 工具新增 `runs` 动作。给定任务 id、可选的状态过滤和分页游标，它返回调用方智能体的审计行，包括错过、跳过、失败和合并的运行，以及它们的原因、概要、上下文来源、报告状态和会话 id。
- `list` 包含每个已暂停任务的暂停原因：用户暂停、熔断、拥有者被归档或禁用，或者一次性任务的时间在其智能体归档期间已过。
- 智能体可以通过 `session_read` 读取自己仍保留的运行会话，即失败运行的会话。如果对话读取器目前排除了 `background` 会话，则仅在这种情况下解除排除。
- 这些工具只存在于挂载了 Cherry 工具的 runtime 中，即内置的 Claude Code 和 Pi Durable runtime。本地 runtime 不接收 Cherry 工具：CLI 拥有自己的 MCP 配置（[本地智能体 runtime](../../../../docs/dev/references/ai/local-agent-runtime.md)），而[本地智能体委托](2026-11-09-local-agent-delegation.md) Spec 把本地智能体定位为目标而非调用方。本地智能体拥有的任务，其运行历史可在 UI 中查看。

### 9. 下线心跳

- 心跳不再是一个概念。删除智能体的 `heartbeat_*` 设置、心跳页和创建步骤、`config` 工具的 `heartbeat` 字段、`ai.agent.heartbeat.*` 命令、`/agents/:agentId/heartbeat` 接口、计划同步与修复、保留 prompt 和名称、runtime 的 `heartbeat` 能力标记，以及心跳框定语。周期检查就是普通的定时任务。
- 启动时，主进程就地转换每个带心跳保留 prompt 的 `agent.task` 计划，使其 id、job 历史、审计行和暂停状态得以保留。SQL 迁移做不到这一点，因为 `heartbeat.md` 位于智能体数据目录中。
  - 清单有内容（`heartbeat.md` 去掉注释和空行后不为空）的心跳，转换为以该清单为 prompt 的任务。它按应用语言命名为「心跳 · <智能体名>」，名称已被占用时改为唯一名称；保留原有间隔和超时，使用「使用已有会话」选项，在系统工作区中运行，不订阅频道。开启的心跳保持开启；暂停的心跳（包括熔断暂停或拥有者被归档）保持暂停并保留原因。
  - 清单为空、缺失或无法读取的心跳从未调用过模型，其计划直接删除。
  - 转换后的计划不再带保留 prompt，所以之后的启动不会再找到要转换的计划。
  - 从迁移 v1 数据的 v2.2.2 起，每次启动都会根据智能体的心跳设置同步这些计划，所以这些计划就是需要转换的全部，包括来自 v1 的心跳。
- `heartbeat.md` 留在磁盘上，不再被读取。已存储的 `heartbeat_*` 键被忽略。
- 「使用已有会话」选项正符合心跳的本意：运行从对话的上下文开始，报告进入同一个对话，而不是每次各建一个。与任何未选择对话就创建的「使用已有会话」任务一样，第一次运行时创建绑定对话。

### 10. 升级

- 任务不需要迁移选项：开启 `reuseSession` 的任务使用已有会话，未开启的任务使用新建会话。心跳按 §9 转换。
- 一个追加的迁移创建 `agent_task_run`。启动对账会用 GC 后尚存的 job 行回填审计行；更早的历史无法恢复。
- 历史上的逐次运行对话保留其 `taskId`，仍可阅读，且仍不出现在普通列表中。
- 发布说明必须写明的行为变化：
  - 运行过程不再出现在对话里；对话里每份报告只显示一行标记，以及智能体对它的回复。
  - IM 频道收到的是智能体的回复，而不是运行的输出。
  - 本地 runtime 上使用已有会话的任务，每次运行都不带对话上下文。
  - 新建会话的任务只在智能体作报告时才创建对话。
  - 智能体心跳已移除。有清单的心跳变成名为「心跳 · <智能体名>」的定时任务，持续使用一个对话；清单为空的心跳被删除。
  - 智能体通过 `cron` 工具设置周期检查；`config` 工具不再接受 `heartbeat`。
- 携带旧 payload 的排队 job 按新规则运行。

### 与现有笔记和工作的关系

- 满足 #25687 决策（2026-11-28，单一对话、隔离上下文）的两半：每个结果都到达同一个对话，且没有任何运行带上之前运行的过程。PR #26640 以另一种机制实现该决策；最终采用哪一种需要在 #25687 上定下来。
- 部分取代[定时任务页面](2026-10-31-scheduled-tasks-page.md)：其“任务对话不出现在普通智能体列表中”的规则不再适用于绑定对话和报告对话，其心跳排除规则随心跳一同终止。#27567 把该页面改为管理页。
- 部分取代[远程 Task API](2026-11-12-remote-task-api.md)：运行列表读取运行审计，已完成运行指向其报告对话，心跳排除规则随心跳一同终止。
- 跟随 OpenClaw：它在 2026.11.13 中把心跳退役为普通的自动化任务。Cherry 的心跳随 CherryClaw（#13359）源自这一设计。
- 与[会话选择器](2026-11-13-scheduled-task-session-picker.md)保持兼容：选择器仍是选择绑定对话的方式。
- 建立在[智能体历史操作边界](../architecture/2026-11-08-agent-history-operation-boundaries.md)的 fork 边界之上，并新增一种共享而非复制源工作区的 fork 目标。
- 使 PR #19747（为逐次运行会话分组）的现有形态失去意义。
- 运行会话是没有对话成员身份的纯执行会话，与 #20635 的方向一致。

### 归属

| 位置 | 变更 |
|---|---|
| `src/main/ai/agents/runAgentTask.ts` | 每次触发都在后台会话中运行；fork 或声明的降级；运行结果及其兜底 |
| `src/main/ai/agents/agentTaskJobHandler.ts` | 审计 upsert；`onMissed`；开始时的合并；运行结束时释放已完成运行的会话 |
| `src/main/ai/runtime/claudeCode/`、`packages/agent-runtime-codex/`、`src/main/ai/runtime/piDurable/` | 为运行结果提供回合结束时的输出 schema |
| `src/main/ai/agentSession/fork/AgentSessionForkOperations.ts`、`src/main/data/services/AgentSessionForkService.ts` | fork 到引用源工作区的、归属任务的后台会话 |
| `src/main/ai/agentSession/AgentSessionDeliveryService.ts`、`src/main/data/services/AgentSessionMessageService.ts` | 定时运行信封判别字段；向任务订阅的频道流式输出的转述轮；引用运行工作区的报告对话 |
| `src/main/data/services/AgentSessionService.ts`、`src/main/ai/agents/AgentLifecycleService.ts` | 共享的系统工作区引用；感知引用的归档与清除；`ordinaryConversationFilter` 放行复用目标 |
| `src/main/data/db/schemas/`、`migrations/sqlite-drizzle/` | `agent_task_run` 表与追加的迁移 |
| `src/main/data/services/AgentTaskService.ts` | 基于审计的运行读模型；删除；暂停原因 |
| `src/main/data/services/AgentTaskRunService.ts` | 审计写入；可释放与已过期运行的查询；智能体的运行分页 |
| `src/main/ai/mcp/servers/cherryAutonomyTools.ts` | `cron` 的 `runs` 动作与暂停原因 |
| `src/main/ai/agents/AgentJobsService.ts` | `releaseRunSession`；注册每日保留期任务 |
| `src/main/ai/agents/agentTaskRunRetentionJobHandler.ts` | 以有界批次执行保留期清理 |
| `src/main/services/remoteAccess/agentTaskQueries.ts`、`src/main/ai/agents/agentTaskNotification.ts` | 从审计表读取运行 |
| `src/main/ai/agents/heartbeatConversion.ts` | 启动时把心跳计划转换为任务 |
| `src/main/ai/agents/heartbeat*.ts`、`src/shared/ai/agentHeartbeat.ts`、`agentConfigToolSchemas.ts`、`agentRuntimeCapabilities.ts`、心跳的 IPC 和 DataApi schema、智能体创建与编辑对话框 | 移除心跳 |

## Alternatives considered

| 备选方案 | 未选择的原因 |
|---|---|
| 每次触发都在绑定对话里运行（现在的复用） | 运行过程填满对话和之后每次运行的上下文，且忙碌的对话会挡住触发 |
| 所有 runtime 都在后台从空上下文运行 | 丢掉了选择使用已有会话的用户想要的对话上下文；只保留为声明的降级 |
| 不跑转述轮，直接插入报告，并在下一轮前拼接待处理的报告 | 需要第二条上下文注入路径，并为 fork、编辑和压缩做特殊处理；投递路径已经存在 |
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
| 把心跳转换为「新建会话」任务 | 高频检查会为每份报告新建一个对话，且其运行失去对话上下文 |
| 转换后的任务继续读取 `heartbeat.md` | 为一个用途引入基于文件的 prompt；清单移入任务表单本来就能编辑的 prompt |
| 像 OpenClaw 的 `skipIfScratchEmpty` 那样，清单为空就跳过运行 | 转换出的 prompt 从不为空，而任务也不读取可能变空的文件 |
| 通过 skills 和 API 网关的 MCP 代理把任务数据暴露给本地 CLI | 让外部 CLI 依赖 Cherry 的任务领域，需要手动配置网关，且没有调用方身份 |

## Acceptance criteria

- AC1 — 任务的每次触发（包括补跑和立即运行）都在新的、归属任务的后台会话中运行，不向任何对话写入运行过程。(verification: unit; owner: implementation author)
- AC2 — Claude Code 或 Pi Durable 上使用已有会话的运行，从绑定对话最近一条可 fork 回复处的 fork 开始，并在绑定对话的工作区和工作区环境中进行；不产生工作区副本。(verification: unit + Electron; owner: implementation author)
- AC3 — 在没有 fork 的 runtime 上、没有可 fork 的回复时，或 fork 准备失败后，使用已有会话的运行从空上下文开始、在同一工作区中进行，记录 `fresh` 及其原因，且仍把报告投递到绑定的对话。(verification: unit + Electron with a local Agent; owner: implementation author)
- AC4 — 报告作为带定时运行判别字段的持久会话投递送达，在空闲的接收方中恰好启动一轮转述，等待期间可跨越重启，对用户的下一轮和在其转述之后开始的每次 fork 可见，并显示为链接到运行记录的一行标记、不显示原文。(verification: unit + Electron; owner: implementation author)
- AC5 — 报告为 null 或最终回复为空的已完成运行，以及所有失败、取消、超时、跳过、合并或错过的运行，都不投递任何内容，也不创建对话。(verification: unit; owner: implementation author)
- AC6 — 每个给出有效结果的已完成运行都把概要存入其审计行；Claude Code、Codex 和 Pi Durable 的运行在回合结束时强制结果 schema；没有有效结果的运行（包括用尽结构化输出重试次数的 Claude Code 回合）把最终回复保留为报告且不存概要；概要文本从不进入对话。(verification: unit; owner: implementation author)
- AC7 — 有报告的新建会话运行恰好创建一个该智能体的普通对话，其第一条消息是该投递，位于运行的工作区中，并由其审计行关联。(verification: unit + renderer; owner: implementation author)
- AC8 — 运行在触发时间开始，只受智能体的并发上限限制；同一任务有运行正在进行时将要开始的运行记为合并且不开始；使用已有会话的运行 fork 的是它开始时绑定对话的样子；忙碌的绑定对话只会推迟投递。(verification: unit + Electron; owner: implementation author)
- AC9 — 归档或永久删除会话从不打包或删除仍被其他存活会话引用的系统工作区，最后一个引用释放时的行为与现在相同。(verification: unit with setupTestDatabase; owner: implementation author)
- AC10 — 绑定对话和报告对话出现在普通智能体列表、最近对话恢复和搜索中；运行会话三者都不出现，历史上的逐次运行对话不出现在列表和最近对话恢复中。(verification: unit with setupTestDatabase; owner: implementation author)
- AC11 — 每次入队的任务运行恰好有一条审计行，其终态与 job 一致；因崩溃丢失的终态写入会在下次启动时用尚存的 job 行修复。(verification: unit with setupTestDatabase; owner: implementation author)
- AC12 — 启动补跑会为每个逾期的任务记录一条 missed 审计行，带上错过的触发时间个数，且不执行运行。(verification: unit; owner: implementation author)
- AC13 — 审计行比 job GC 存活更久并保留 180 天；已完成运行的会话在报告被接受投递或以无报告结束后被永久删除，未完成运行、或报告为 undelivered 的运行，其会话在 7 天后被永久删除，其审计行保留且运行会话链接被清空；保留期清理从不删除绑定对话或报告对话；运行会话删除后报告标记仍可阅读。(verification: unit + renderer; owner: implementation author)
- AC14 — cron 工具的 runs 动作只返回调用方智能体的审计行，包含原因、概要、上下文来源和报告状态，且智能体可以读取自己仍保留的运行会话。(verification: unit; owner: implementation author)
- AC15 — 桌面端运行日志、远程 Task API 运行列表和运行通知都读取审计表，已完成的远程运行指向其报告对话，现有远程客户端仍能解析响应，频道订阅者收到的是转述回复，从不收到报告或运行的流式输出。(verification: unit + renderer; owner: implementation author)
- AC16 — 升级已有数据的数据库后，每个复用任务的对话都成为其绑定对话，历史上的逐次运行对话保持可读且不变，携带旧 payload 的排队 job 按新规则运行。(verification: migration test; owner: implementation author)
- AC17 — 删除任务后不留下任何审计行和运行会话，且保留其报告对话。(verification: unit; owner: implementation author)
- AC18 — 启动时每个心跳计划都就地变成普通任务，以其清单为 prompt、使用「使用已有会话」选项，并保留间隔、超时和暂停状态；清单为空时则被删除；第二次启动不做任何改动。(verification: unit with setupTestDatabase; owner: implementation author)
- AC19 — 不再留有任何心跳设置、页面、创建步骤、命令、接口、`config` 工具字段、runtime 能力标记或保留 prompt，原保留 prompt 成为普通的任务 prompt。(verification: unit + renderer; owner: implementation author)
- AC20 — 投递未被接受的报告（目标对话已被删除，或投递写入暂停）记为 `undelivered`，其运行会话保留 7 天。(verification: unit; owner: implementation author)

## Risks

- **转述开销。** 每份报告都要在接收对话中跑一轮转述。那里的上下文只有报告和用户的聊天，而不是运行过程，因此保持精简；但高频任务每份报告都会多一轮。
- **共享工作区的干扰。** 运行和用户在绑定对话中的回合可能同时修改同一批文件，而现在在对话内运行时从不会这样。这一点可以接受；#27567 可以对会改文件的任务给出提醒。
- **共享所有权。** 感知引用的归档和清除会涉及每一条会话删除路径。漏掉一条，就会打包或删除另一个会话正在使用的目录；AC9 覆盖每一条路径。
- **降级的上下文缺口。** 本地 runtime 上使用已有会话的运行看不到对话，只有转述轮能看到。依赖之前对话内容的任务提示词需要自己写明所需信息。
- **fork 开销。** 每次 fork 都要准备原生历史产物（Claude Code worker 或 Pi Durable 同存储 fork），高频任务会频繁 fork。已完成的运行在投递后随会话立即删除它们；失败的运行保留 7 天。
- **ACP 上的 schema 遵循度。** ACP 智能体只凭提示词以 JSON 返回结果。格式不对的结果会把回复保留为报告，因此不会丢内容，但这次运行没有概要。在所有 runtime 上，智能体仍可能报告琐碎的结果。
- **fork 不含上一份报告。** 上一份报告还在等绑定对话空闲时开始的运行，fork 里没有它。转述轮仍能看到两份报告。
- **无报告运行的工作区。** 没有报告的新建会话运行结束后，没有任何对话引用它的系统工作区，因此工作区随会话一并删除。需要保留的成果应放在用户工作区或写进报告。
- **报告对话增长。** 高频的新建会话任务每份报告都会创建一个对话。清理属于 #27567（#24719）。
- **本地压缩缺口。** 本地 Codex 和 ACP 对话中的无人值守转述轮无法由 Cherry 压缩，依赖原生压缩或溢出兜底；不过报告让上下文增长的速度远低于原来的运行过程。
- **睡眠期间的错过。** 应用运行但系统睡眠期间错过的触发不在启动补跑的覆盖范围内。在本 Spec 能声明覆盖它们之前，需要先测量 Croner 在唤醒时的行为。
- **清理 IO。** 现在每个已完成的运行都会删除自己的会话，这会触及原生 transcript 文件。删除必须远离交互路径，周期清理必须保持批量。
- **远程兼容性。** 新的审计状态必须映射到已发布的远程 schema 上，不破坏现有客户端。
- **转换后心跳的频率。** 转换后的心跳触发频率不变，但现在像任何任务一样 fork、转述和通知，所以一个经常有报告的 30 分钟检查会给同一个对话增加转述轮。通知数量归 #26595 处理。
- **空的绑定对话。** 转换后心跳的第一次运行会创建绑定对话，即使从未收到报告，它也会留在智能体列表中。
