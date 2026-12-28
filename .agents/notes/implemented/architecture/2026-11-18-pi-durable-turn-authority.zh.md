# Agent Note: 由 Pi Durable 拥有桌面端轮次生命周期

Status: implemented

[English](2026-11-18-pi-durable-turn-authority.md) | 中文

## 问题

Pi Durable 持久记录每条输入的生命周期，包括准入、放置、原生输入队列、结局（`completed`、`aborted`、`failed`，或带原因的 `unanswered`）、用户停止记录以及重新打开后的恢复。[运行时契约](../../implemented/architecture/2026-10-17-agent-runtime-contract.md)已经把终局结局视为由宿主消费的原生证据，[Durable 适配器](../../../../packages/agent-runtime-pi-durable/README.md)也没有实现第二套调度器或队列。

桌面宿主过去没有遵循这一职责划分。`pi-durable` 与 Claude Code、非 durable 的 Pi 走同一个 `AgentRuntimeConnection` 和每轮一条的流，而后两者的执行会随 Main 一起结束。对这些运行时来说，[AgentSessionRuntimeService](../../../../src/main/ai/agentSession/AgentSessionRuntimeService.ts) 里的内存状态机是一轮对话唯一的记录。对 `pi-durable` 来说，同一个状态机压在一个持久的权威之上，并在易失的内存里重新决定以下事项：

- **一轮如何结束。** [PiDurableRuntimeConnection](../../../../src/main/ai/runtime/piDurable/PiDurableRuntimeConnection.ts) 把 `completed` 以外的所有结局都报告为失败，除非本地的 `closing` 标志恰好已经置位。随后 `closeEntry` 让这个错误优先于已经落库的状态。
- **输入能否开始。** 本地 `sending` 标志置位期间，`send()` 会拒绝输入，宿主还另外维护了自己的队列。
- **执行何时停止。** Stop 会关闭连接；当这个连接是后端的最后一个使用者时，关闭会顺带关停后端。任何观察错误也会关闭连接。
- **恢复的工作属于哪一轮。** 重启后，恢复执行的输入会被当作一轮自主轮次。

来自一个 `pi-durable` 会话的证据：

- 所有 5 条状态为 `error` 的助手消息行，对应的输入在 Durable 里都记录为 `unanswered` / `aborted`。
- 其中 2 条消息行没有任何 parts，而 Durable 为它们保存了已提交的 entry。

一次本地实测中：

- Stop 在关停期间一直等待卡住的图片读取。
- 子会话归档的 flush 因 closed 被拒绝。
- 关闭在 20 秒后失败。

跟踪 issue 是 [#24748](https://github.com/CherryHQ/cherry-studio/issues/24748)；已报告的症状见 [#24732](https://github.com/CherryHQ/cherry-studio/issues/24732) 和 [#24469](https://github.com/CherryHQ/cherry-studio/issues/24469)。

## 决策

### 权责划分

| 事实 | `pi-durable` 的所有者 | 宿主的角色 |
| --- | --- | --- |
| 输入准入、放置与队列 | Durable submission | 以原生忙碌策略提交；为展示镜像放置结果 |
| 轮次结局 | Durable 输入结局 | 只映射一次为产品状态 |
| Stop | Durable 用户停止记录 | 发起请求；不靠关闭连接来实现 |
| 执行生命周期 | Durable 后端 owner | 只在原生关闭、显式退役或应用退出时释放 |
| 回复内容 | Durable 已提交的 entry | 投影为可重建的产品消息行 |
| 向 Renderer 的流式投递 | 宿主内存 | 持有流控制器、缓冲区和连接句柄 |

对 `pi-durable`，内存状态机只保留易失的投递状态。Claude Code 和非 durable 的 Pi 仍以该状态机为权威。

### 结局

提供商报错时，前台工作可能结束，同时 Durable 将后续消息保留在原生队列中。宿主在已结算的回复上显示错误，并以原提交 ID 保留排队中的后续消息。

连接随原生轮次的结束边界一起转发其输入结局，两者共同保留在观察队列溢出的恢复中。Main 汇总关联到同一条回复的输入结局，其中包括跨原生轮次的 steer。结算前，Main 从输入绑定的 Durable 上下文回读缺失的终局。回读后仍缺少终局时，回复不会按成功结算。

- `completed` → `success`
- `aborted` → `paused`
- `failed` → `error`，携带原生错误
- `unanswered` → `error`，携带其原因；`output-truncated` 保留输出上限分类

这个映射不取决于宿主是否正在关闭。对没有存活轮次来结算的回复，Main 使用同一映射：被停止的回复，以及重新打开时重建的回复。回复一旦以终局状态落库，之后任何宿主清理路径都不会再为它写入另一个终局状态。

### Stop

Stop 调用连接的 `interrupt()`。有 follow-up 在等待时，Durable 将根会话的停止记录、inbox 的暂停状态和当前 Run 的中止标记一并提交。接着停止前台作用域，正在运行的后台子任务通过子任务停止操作停止。[Follow-up 队列契约](../feature/2026-11-26-pi-durable-queue.md)规定哪些输入继续等待以及恢复方式。连接和后端保持打开；Stop 之后发送的输入会等待 `stop-confirmed`，然后复用同一个访问。未被确认的停止在 20 秒后回退为关闭；这个时限包含原生中断本身。

如果 Durable 在停止生效前已经完成或失败了这条输入，Main 用该结局替换 paused 回复。Main 从结局事件取得它；若事件在 Stop 登记之前就已到达，则从 Durable 的输入记录读取。如果某个后台运行在输入结束后接续了这条回复，Main 保持它为 paused，因为 Stop 结束的是那个运行。投递只会收到被停止回复的一个终局事件，且在 Main 确定其状态之后。

### 连接故障

观察出现缺口后，Durable 会发送恢复快照，连接继续应用它。子会话投影写入失败时，从新的原生快照重新挂载该子会话。后端错误钩子只承载诊断信息：它只记录日志，既不结束轮次，也不关闭任何根会话。配置重建仍会等待连接空闲。

### 准入

轮次运行期间发送的消息会提交给 Durable 并立即持久化：

- 忙碌时按 Enter 发送原生 follow-up（`whenBusy: 'follow-up'`）。运行时能力 `nativeFollowUp` 让输入框立即提交。后续消息面板展示原生队列。
- steer 快捷键发送 steer（`whenBusy: 'steer'`），由 Durable 在下一次模型调用前放置。

原生工作运行期间，连接接受这些发送；只有在压缩期间才拒绝输入。Durable 放置排队输入时，Main 为它打开回复，因此每条排队输入都有自己的回复。前一条回复仍在启动时到达的放置会等待它，而不是并入它；放入运行中轮次的 steer 仍共享该轮次的接续。当一次原生提交结束前一轮并放置下一条输入时，Main 根据前一轮的输入结局结算其回复，并将下一轮的输出交给新回复。Main 自己的队列只保存被 Durable 拒绝的输入、提交在到达 Durable 之前就失败的输入，以及在没有原生工作运行时到达的输入。

### 恢复

产品消息行是 Durable 记录的投影。重新打开时：

- 恢复执行的输入，通过原始用户消息上的原生输入 ID 挂回该消息，其输出继续写入 Main 打开回复时为这条消息关联的回复。排队消息先于其回复保存，行的顺序无法说明哪条回复回答哪条消息，因此关联保存在用户行上（`reply_id`）。
- 从未完成终局落库的回复，从 Durable 已提交的 entry 获取 parts，从 Durable 结局获取状态。

只有仍处于 pending 的回复会被重建；已经以终局状态落库的行保持原状。

启动恢复在没有 Durable 结局时，不会把 `pi-durable` 的回复标记为 `error`；已被准入的投递轮次保持 pending，留给运行时恢复。恢复出的 Session 无法连接时，没有运行时能恢复该轮次，Main 将其以 error 结束。

Main 先接管恢复执行的输入及其回复，再扫描待投递消息。即使另一个 Session 也有消息等待投递，Durable 已接收的用户后续输入仍会在放置时打开自己的回复。恢复快照按原生任务和生成尝试的标识匹配保存的预览，只保留一份中断时的输出。

Durable 持久记录在跑的请求是否可以与用户交互。退出应用时，Main 先关闭原生运行时，再清理审批注册表。恢复交互请求后，可以在原轮次重新注册待处理的审批或提问。没有记录交互能力的请求继续以无交互模式运行。

### 交付

该决策以 Spec 优先的栈交付：

1. 结局映射（AC1）：[#24760](https://github.com/CherryHQ/cherry-studio/pull/24760)。
2. Stop 不关闭连接，子会话故障后重新同步（AC2、AC3）：[#24766](https://github.com/CherryHQ/cherry-studio/pull/24766)。
3. 恢复与重建（AC5、AC6）：[#24774](https://github.com/CherryHQ/cherry-studio/pull/24774)。
4. 原生准入（AC4）：[#24777](https://github.com/CherryHQ/cherry-studio/pull/24777)。
5. AC1 与 AC3 的剩余路径、Electron 验收以及本次转换（AC7）。

## 已考虑的替代方案

- **修正标志的时序。** 在 interrupt 之前置位 `closing`，并让 `closeEntry` 不再覆盖已结算的状态。这能修复 #24732，但仍保留两个权威：每新增一个标志都可能重现同类 bug，重启后这一轮依然丢失。
- **为所有运行时持久化宿主轮次表。** 一条包含状态、失败原因和原生引用的逐轮记录，对 Claude Code 和 Pi 也有帮助。但对 `pi-durable`，Durable 的 submission 已经就是这份记录，再存一份会重新引入双写。该表仍可作为非 durable 运行时的候选方案。
- **Stop 时仍然关闭，但在关停前 flush。** 这能消除归档丢失，但消除不了未完成任务导致的卡住，也消除不了每次 Stop 之后的历史重新加载。
- **Stop 时让后台子任务继续运行。** 这与 Durable 原生的中止作用域一致，也能让委派的工作完成，但改变了 Stop 对用户的效果。每个后台任务仍可单独停止。可作为产品决策再议。

## 影响

- 轮次运行期间发给 `pi-durable` 的消息在运行前就已保存，崩溃后仍然保留，并有自己的回复。后续消息面板展示 Pi Durable 正在等待的输入。Claude Code 和 Pi 继续使用各自的本地队列。
- 在第一条排队消息得到回答之前排入多条消息时，消息记录会先列出这些消息，再列出它们的回复：每条回复都保存在分支末尾，位于分支中已有消息之后。
- 智能体会话的用户行新增可为空的 `reply_id` 列，由追加的迁移添加；迁移之前保存的行回退到其直接的助手子行。
- 被 Stop 撤回的消息留在消息记录中，并标记为未发送。“重新发送”会发送一份新副本，并保留已标记的行。
- Stop 后后端及其历史保持加载，下一条消息不会重新打开后端。Stop 后后端保持常驻，与此前空闲时一样。
- 重新打开会按 Durable 的记录，重建仍处于 pending 的回复的状态和 parts。本次改动之前以终局状态存储的行（包括错误的 `error` 行）不会被改写；没有 Durable 结局的行保持不变。
- 原生 `submit` 和 `interrupt` 可能恢复整个共享 Harness，而 Stop 不再与关停配对。
- 停止后台子任务仍是宿主规则。如果 Durable 提供带作用域的停止，宿主应改用它。
- 应用根会话观察批次时抛出的异常仍会让本轮失败并关闭访问；这条路径没有重新同步。
- 在模型请求或审批仍在等待时，Electron 应用在退出 30 秒后仍未退出，本次改动前后都是如此。本决策不涉及应用退出。
- 没有自动化测试覆盖非 Cherry 发起的中止，真实模型提供商也未验证；Electron 验收使用本地模拟提供商。

## 验证

- AC1 — `PiDurableRuntimeConnection.test.ts` › "reports a stop that Durable records before close as a paused turn, not a failure"、"reports output truncation before the desktop completion boundary" 与 "keeps the turn and the access when the Durable backend reports a diagnostic"；`AgentSessionRuntimeService.projection.test.ts` › "keeps a stopped reply paused when the runtime reports the abort before closing"、"replaces a paused reply with the Durable outcome reported before/after Stop registers"（一个终局事件）、"keeps a reply paused when Stop ends its background continuation"、"keeps the output-limit classification for a truncated Durable outcome on reopen"、"saves a truncated answer as an output-limit error after its follow-up was placed" 与 "settles an unfinished reply from its Durable $outcome outcome on reopen"；`PiDurableRuntimeConnection.test.ts` › "reports a truncated answer on its own input and completes the follow-up on its own outcome"。
- AC2 — `PiDurableRuntimeConnection.test.ts` › "keeps the access open after Stop, ends running background children and answers the next message"；`AgentSessionRuntimeService.projection.test.ts` › "keeps a retained connection open on Stop and starts later input only after native confirmation" 与 "ends a retained Stop whose native interrupt never returns"；Electron 的 Stop 场景会回答下一条消息。
- AC3 — 基于真实运行时的 `PiDurableRuntimeConnection.test.ts`："resynchronizes a failed child projection without closing the root access" 注入一次子会话写入故障，"resynchronizes the root projection after an observation overflow without ending the turn" 通过阻塞消费者产生 Durable 的溢出缺口，"keeps the turn and the access when the Durable backend reports a diagnostic" 在轮次中途触发后端错误钩子。
- AC4 — `PiDurableRuntimeConnection.test.ts` 中的原生 follow-up 测试（排在前一条回答之后放置、原生工作运行时发送、Stop 后暂停队列、抛出异常的提交、重新打开后回答）；`agentSessionRuntimeState.test.ts` 的放置转换；`AgentSessionRuntimeService.projection.test.ts` › "gives a Durable input $label its own reply when placed"、"gives a Durable placement its own reply when it arrives before the previous one opens" 与 "marks a queued Durable input that Stop withdrew as not sent"；`AgentComposer.test.tsx` 的忙碌时 Enter 与 "resends or restores a message that Stop withdrew before sending"；`MessageGroup.test.tsx` › "marks a withdrawn user message as not sent and offers to resend or edit it"；Electron 的排队 follow-up 与杀进程场景。
- AC5 — `PiDurableRuntimeConnection.test.ts` › "names the placed input that reopening resumes"；`AgentSessionRuntimeService.projection.test.ts` › "continues a resumed Durable input in its original reply"、"continues a resumed input in its linked reply when an earlier reply sits below it" 与 "links each steered input to the reply opened for it"；在 Electron 杀进程场景中，被中断的输入在其原始回复中完成。
- AC6 — `AgentSessionRuntimeService.projection.test.ts` › "settles an unfinished reply from its Durable $outcome outcome on reopen"；`recoverSessionDeliveries.test.ts` › "leaves an admitted Durable delivery turn for the runtime to resume" 与 "ends a recovered Durable delivery turn whose session cannot connect"；Electron 杀进程场景结束时没有 error 消息行。
- AC7 — `tests/e2e/smoke/piDurableTurnAuthority.test.ts` 使用本地模拟提供商：排队 follow-up、steer、Stop 后发送新消息，以及在一轮中途对 Main 执行 SIGKILL，每种情况都落库 Durable 结局，没有 error 消息行或 error part；Stop 与杀进程场景会在子任务面板中显示子会话记录。在栈的基线上，排队、Stop 与杀进程场景会失败。
- Regression — `PiDurableRuntimeConnection.test.ts` 验证提供商报错会结算当前回复，重新打开后 follow-up 仍在队列中。Electron 的失败场景验证已提交的正文和提供商错误保存在失败的回复上，输入框退出运行状态，队列中仍显示该输入。
- Regression — `AgentSessionRuntimeService.projection.test.ts` 验证 steer 成功接续时，Main 仍将早先的截断错误结算到同一条桌面回复，并保留两段正文。
- Regression — `PiDurableRuntimeConnection.test.ts` 在模型报错后让阻塞的观察队列溢出，验证 Main 持久化原始错误，同时 follow-up 继续排队。
