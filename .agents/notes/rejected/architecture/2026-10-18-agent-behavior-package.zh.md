# Agent Note: 与 harness 无关的智能体行为包

Status: rejected — 独立的 packages/agent-behavior 已在 #29029（d6164b0a41ab）中退役，行为迁入 Pi Durable，工具审批迁入 Main

[English](2026-10-18-agent-behavior-package.md) | 中文

[原生压缩提案](../../implemented/simplification/2026-11-12-native-agent-compaction.md)获批准后将部分取代本文中关于摘要生成和必须接受摘要的决定。

## Problem

Cherry 的智能体产品规则目前写成 Pi coding-agent 扩展。子智能体（前台与后台运行、续接、投递、名额、模型选择）、goal（状态、轮、停止、预算、进展、验证器、`/goal`）、`AskUserQuestion`、`todo_write`、offload、recall 和摘要接受规则都在 agent-runtime-pi 里；审批规则层在宿主 Pi 接入里；plan 模式只有设计。

Cherry 正在通过 [agent-runtime-pi-durable](../../../../packages/agent-runtime-pi-durable/README.md) 接入 Pi Durable，这个适配器由另一位维护者负责。Durable 是独立的执行系统，原语也不同：钩子不能提交，绑定在工具调用上的 handle 随调用结束失效，发给忙碌会话的输入按提交策略被拒绝、插入或排队，子会话的拥有者在创建时就固定。把每条规则再移植成第二套扩展，会留下两份逐渐分叉的副本，而且哪一份都离不开自己的 harness 才能测试。

这些规则需要一个归宿：不依赖任何 harness 就能测试，也经得起 harness 的变动。Durable 的 API 仍是实验性的，coding-agent 是否继续作为生产后端也还没定。范围内：子智能体（含计划中的 worktree 隔离）、goal、审批判定与 plan 模式、`AskUserQuestion` 与 `todo_write`、offload、recall 和摘要接受。范围外：存储与会话文件、AI SDK 模型桥、Durable 适配器本身、chat、沙箱、公共访问层的语义（契约、`ThreadFeed`、Lane 投影）、UI 和计费。

## Proposal

### 一个包：纯规则核心及其编排

新增 `@cherrystudio/agent-behavior`，位于 `packages/agent-behavior/`，由 PR-1 创建。完整 API 写在该包的 README 里；本文记录它背后的决定。

- 规则核心把事实映射为决策。它是同步的，没有 I/O、时钟和随机 id，也不访问运行环境，因此可以在 Durable 的一次提交里、读完之后写之前运行。
- 编排基于两组端口运行工具、作业、工具闸门和宿主入口。harness 侧端口由适配器实现：`agent-runtime-pi` 里的 coding-agent 适配器、`agent-runtime-pi-durable` 里的 Durable 适配器，以及随本包发布、作为常驻第二实现的内存 fake。宿主侧端口由 Cherry 实现。

```text
Cherry host -> adapters (coding-agent, Durable, fake) -> agent-behavior -> agent-runtime (types only)
inside agent-behavior: orchestration -> core, orchestration -> ports; core imports neither
```

- 依赖只有一个方向。本包不导入任何适配器、Pi 或宿主代码，适配器之间也互不依赖（[harness 边界](../../implemented/architecture/2026-10-17-agent-harness-boundaries.md) AC1）。
- 每个适配器在自己的包里同时实现公共的 `AgentRuntime` 访问和我们的 harness 端口。它翻译原生事实、执行决策给出的操作，从不重写规则。
- 与 `@cherrystudio/agent-runtime` 的关系是单向的。我们只导入类型：不透明 ID、`JsonValue` 和 `ContentPart`。`MessageItem` 和 `ToolCallItem` 是带 completeness、不带用量的观察协议，所以历史模型由我们定义。我们导出 `delegationStatus()`、`subagentViews()` 和 `turnOrigin()`；适配器投影子会话运行的 `Delegation` 状态、宿主展示的后台子会话和一个 turn 的来源时调用它们，而不是从原生状态自行推导。子会话的一次运行对应一个 `DelegationId`。
- 模型侧的子智能体操作使用本包的工具。托管子会话的公共 `input.submit` 接到 `entries.messageSubagent`，与工具共用输入接纳、同一子会话续接和结果投递规则，不直接启动原生子会话回合。宿主输入关联仍是适配器元数据，包括由结果作业投递该输入的情况。如果[子智能体控制](../../implemented/architecture/2026-10-18-agent-runtime-subagent-control.md)提议的 `spawn` 和 `cancel` 控制落地，由适配器接到我们的入口上，语义仍由本包定义。

### 事实、决策与记录

- 事实：核心读取一个会话有序、全血缘的历史（包括被压缩折叠或被 reset 隐去的条目）、它的实时事实（是否空闲、有无排队的用户输入、运行结束、是否重开）、各子会话的事实（是否在跑、每次运行的用量，由子会话自己的条目求和），以及已经出现的键。每次调用的输入在决策之前从宿主端口取得：时钟、设置快照、模型候选、验证器判定，以及当前 goal 轮的调用窗口。人的审批答复从历史中该调用被拦下的结果读取，从不向宿主读取（[从历史读取审批答复](../../archived/bug-fix/2026-11-18-behavior-approval-history.md)）。
- 决策：每个决策都是 JSON 值，因此可以 memo；所有决策都返回同一种形状，即「一步」：事务操作（追加记录、静默追加输入、创建子会话、确保作业存在）、提交之后执行的带键副作用（开始、撤回或停止回合；给子会话发消息或停止它；发出观察事件），以及给模型的结果或工具的 details。
- 记录就是历史条目。goal 快照、子智能体运行记录、plan 状态和用户停止记录，都是与消息排在同一序列里的自定义 kind 条目；轮标记和通知是自定义 kind 的 input 条目。现有 `cherry.*` kind 的名称不变，当前会话无需迁移；`cherry.plan` 和 `cherry.turn-stop` 是新增的。适配器可以在同一次提交里把记录镜像成文档，供 UI 和钩子读取，但以条目为准。
- 每个新接纳的子 run 记录目标归属，也包括明确没有归属。宿主输入不继承此前调用方的目标；来源仅用于展示，不用于计费。缺少该字段的旧记录保留原有历史解释。
- 摘要保留真实报告的用量，以及请求发起时捕获的归属。压缩键使重放计费去重；复用已完成摘要不增加用量。纯文本摘要不虚构用量。
- 子会话的用量由它自己的条目求和；工具结果和通知不再携带用量，展示用的缓存除外。用户停止是宿主入口在 harness 停止回合之前写下的记录，因此停止后的抑制期能跨重启保留。

### 一步：事务里的纯决策，之后是带键的副作用

- `Ledger.transact(thread, decide)` 读取全部事实，同步调用核心，并在一次提交里执行它给出的操作；`decide` 抛错时什么都不写。必须与决策原子完成的事都是操作而不是副作用：名额预约、用户停止记录、抑制期检查及随后的静默追加，以及轮提交之后的复核。
- 副作用在提交之后按顺序执行，中间不做决策。之后的决策是新的一步，会重新读取事实；编排不保存模块或实例状态，没有计时器，只经端口等待。
- 键已经出现的操作会被去掉。副作用靠 harness 的请求 id、memo 或操作本身的幂等性去重。因此无论是重跑工具调用、重跑作业阶段，还是重放整段历史，每个副作用都至多发生一次。

### 从事实推出的键

- 不生成任何 id。每个 id 和键都是事实的纯函数：调用键（Durable 用工具任务的 taskId，coding-agent 用 `<sessionId>:<toolCallId>`）、`goal:call:<callKey>` 或宿主命令的 `goal:cmd:<requestKey>` 或宿主命令键、`subagent-spawn:<callKey>`、`subagent-msg:<child>:<n>`、`subagent-report:<runKey>`（spawn 或 message 的键，从不用子会话 id）、`idle-driver:<thread>:g<generation>`、对排好序的 `child:run` 列表取摘要得到的通知键，以及 memo 名 `cherry.approval:`、`cherry.ask:`、`cherry.verdict:` 和 `cherry.summary:`。子会话 id 由 harness 在创建时给出，并记录在同一次提交里。
- 轮键是 `goal-round:<goalId>:r<round>:v<revision>:a<armSeq>`，其中 `armSeq` 是这个 goal 被武装的次数，从记录里数出。重开时解除武装、再 `/goal resume`，这条路径不会 bump revision；没有 `armSeq`，resume 之后的轮会被去重成重开前那次已被撤回的提交。
- 在 Durable 上，会话忙时被拒绝的输入不留记录，所以它的键之后还能再用；被撤回或没被回答的提交会留下记录，重新预约就必须换键。上面各个键的组成部分保证了这一点。

### 空闲驱动

- 每个会话至多一个 `idle-driver` 作业，重启时放弃；它的键带一个代数，从 driver 的退出记录数出，driver 的最后一次决策在同一次提交里写下这条退出记录，所以与正在退出的 driver 撞上的 ensure 会建出下一个作业，而不是被去重掉。每次后台运行有一个 `subagent-report` 作业，重启时续跑；它给子会话发消息、等待答复，并记录这次运行的结束。
- 驱动每次醒来先等会话空闲，然后只做一个决策 `decideAtIdle`，顺序是：有排队的用户输入就等待；预算已越过时，先停掉 goal 名下仍在跑的后台子智能体；待送的结果在用户停止后的抑制期内静默追加，否则开一个通知回合，排在任何 goal 轮之前；接着 goal 等待（没有 active 且已武装的 goal、处在 plan 模式、有后台子智能体在跑）、开始一轮或停止；都不需要时作业退出。
- 在 Durable 上，轮和通知以 `whenBusy: 'reject'` 提交，所以用户输入在接纳时优先。提交之后再走一步：goal 已变的轮被撤回，已经开始的则被停止。该作业在 Durable 上是后台任务；前台的驱动会在 `waitForIdle` 里等它自己。

### 端口

| 组 | 端口 | 实现方 |
| --- | --- | --- |
| harness 侧，出站 | `Ledger`、`Turns`、`Helpers`、`Waits`、`Memory`、`Clock` | coding-agent 适配器、Durable 适配器、fake |
| harness 侧，入站 | `Tools`、`ToolGate`、`ContextFilter`、`RequestMeter`、`Lifecycle`、`Jobs` | coding-agent 适配器、Durable 适配器、fake |
| 宿主侧 | `Approvals`、`Questions`、`Models`、`Verifier`、`OutputStore`、`Summarizer`、`Observation`、`Settings`；`Workspaces` 随 worktree PR 加入 | Cherry 宿主；fake 里是脚本化实现 |

端口实例绑定在一次工具调用、一个作业或一次宿主入口上，随之失效，与 Durable 绑定调用的 handle 同形。在 Durable 上，`ContextFilter` 与其他入站端口一样都要提供（包会无条件注册它的处理器），只是从不被查询，因为提交只有被接纳后才进入历史；请求上限由模型桥执行，这条需求交给模型桥的负责人。

### 所有权

- 本包由 MyPrototypeWhat 负责：规则核心、端口、编排、fake 和契约用例。`agent-runtime-pi` README 里现有的规则契约迁到本包的 README，公共层的 notes 改为链接到它，不再定义 goal 或子智能体的语义。
- 适配器实现 harness 侧端口；coding-agent 适配器只剩接线。Durable 适配器的负责人对照契约用例和一份需求清单实现 harness 侧端口，清单在 PR-1 稳定后交接：在一次提交里先做全血缘读取再写入、记录写成仅展示的条目、带请求 id 且忙时拒绝的输入、两种子会话所有权形状、续跑的 report 作业与放弃的 driver 作业、带前缀的 memo、恢复之前的停止（harness 恢复所有被打断的运行，由包的 `onOpen` 处理器用 `abortTask` 和 `abortSubmission` 在不开启调度的情况下结束规则点名的那些）、把压缩键交给包的入站压缩方法、以任务 id 作为调用键，以及由 `delegationStatus()` 得出的 `Delegation.status`。
- 适配器从不重写规则。产品常量和停止码只能从本包的输出得到。

### 负责人已定的事项

负责人于 2026-10-18 定下以下各项，并于 2026-10-22 修订了续接决定：

- `background` 选择首轮运行的等待与取消边界，默认前台；把正在运行的前台 run 转到后台仍不在范围内。前台 run 归发起调用的工具所有，由该工具等待答复；中止父回合会停下该 run。这种所有权随子 run 结束而结束，不能取消后续续接。前台 run 不占后台名额。活跃子智能体的 `interrupt()` 按当前 run 路由：后台 run 是用户停止，前台 run 是停止父回合。
- 普通续接保留子智能体 id、原生 Thread 和历史，递增 run 编号。`message_subagent` 在后台启动下一轮，并将该轮结果送达一次，绝不隐式 fork。只有显式 fork 才创建新的子智能体和上下文。`parentToolCallId` 记录来源，不是别名：消息和停止操作只定位点名的子智能体。这取代此前针对 Durable 的 fork 加旧 id 转发方案。Durable 能向同一会话继续提交输入，但其不可变的原生所有权不能让已结束的前台子智能体在下一轮独立运行；表中第 2 行仍是适配器限制，必须解决，或在记录和启动该续接之前拒绝。
- 重开永远不续跑被打断的后台子智能体，也不续跑武装中 goal 的轮：harness 恢复所有被打断的运行，由包的 `onOpen` 处理器在任何恢复工作之前停掉它们；适配器从不判断哪些运行属于某个 goal。
- 后台子智能体的用量在发生时就计入 goal 预算，而不是送达时计一次；仍保留一轮 wrap-up。
- goal 轮由每个会话一个的空闲驱动推进，轮条目是自定义 kind，不用 `onYield`。
- 规则在工具和作业里运行，不在钩子里；钩子只问核心是否拦下调用、改写参数或替换结果。
- 规则契约放在本包的 README 里，公共层的 notes 链接过去。
- 包名是 `@cherrystudio/agent-behavior`。它不用 `agent-runtime-*` 前缀，因为它不实现 `AgentRuntime`。

实现 PR-1 期间记下的决定（2026-10-19 至 2026-10-20）：

- `Waits.untilDone(thread, key)` 取代等待 run 结束：driver 等的是自己提交的键，遗留输入不会让它空转。
- 发给运行中 child 的消息在下一个输入边界 steer；如果当前运行先正常结束，消息保留同一 child id 和历史，在后续 run 继续处理。接纳结果返回实际接收输入的 run。跨越结束边界和重放时，请求 key 保持不变。显式取消仍会撤回尚未消费的输入。
- fork 一律新建会话；占位结果只补给 fork 子代理自己的未答调用；任何 run 开始前，未答调用先补「被打断」结果。
- 闸门的 `before` 收到中止信号；被中止的问人不留 memo。
- 每次压缩前先问 `onCompacting`；拒绝则不压缩；适配器拒绝绕过它的压缩。
- 每个会话一个空闲驱动，负责人已确认；fork 出的子代理不自驱。
- YAGNI 审计找出的死字段已删除（`callWindow`、`GateFacts.lineage`、`LiveFacts.reopened`、工具结果的 `blocked`、`turn-stop.by`）。

负责人于 2026-10-27 移除仅限指定 run 的输入约束。`Helpers.message` 只指定 child 和请求 key，不再接受目标 run 参数。迟到消息如果启动另一轮，编排层记录实际 run，并用已接纳的输入 key 创建结果任务，让父会话收到结果且不会重复发送输入。Durable 使用原生 `whenBusy: 'steer'` 即可；条件提交补丁及适配器接口撤回，严格打开存储补丁保留。负责人同时批准补充原生 run 元数据：已消费的 submission 和 assistant 条目携带首个 generation task id，并跨 generation 交接保持稳定。它用于使用量、结果和定向停止，不让普通消息过期，也不恢复条件接纳。

### 受 harness 限制的能力

下表各行是 harness 之间仅有的预期行为差异。标注「推断」的项由 Durable 源码推出，它的例子和测试都没有覆盖。

| # | 设计的能力 | Durable 1.3.0 为什么做不到 | 降级 | 上游 | 升级能否解除 |
| --- | --- | --- | --- | --- | --- |
| 1 | 把运行中的前台子智能体转到后台 | 会话的拥有者和任务的 background 标志都不可变。 | 转移活跃 run 仍不属于本包契约。结束该 run 后开始新一轮是另一种操作。 | 没找到 | 能，如果上游能把会话改挂到后台边界下 |
| 2 | 保持 id，在后台独立续接已结束的前台子智能体 | 支持向同一会话输入，但工具任务仍拥有该子会话；后续工作仍受这条所有权链的中止和空闲遍历约束。 | Pi 和 fake 解除首轮的取消关联，原地续接。Durable behavior 适配器在写入 run 记录和 report 作业之前拒绝这次续接事务；不能隐式 fork 或转发 id。契约套件明确声明前台续接用例不可用。 | 需要经过验证的原生所有权方案，不能让公共规则强制所有 harness fork | 能，如果上游可以将下一轮的执行所有权与会话身份分离 |
| 3 | 在历史里认出 goal 续轮（`onYield`） | `onYield` 只能返回 `{ continue: UserInput }`，续轮写成普通的 `pi.user` 条目。 | 用空闲驱动作业加自定义 kind 的轮条目，代价是多一个后台任务和一次提交。 | 可以提：让 `continue` 支持 `entry: { kind, data }` | 能 |
| 4 | 在钩子里读历史、写记录 | `HookApi` 只提供 id、模型、memo 和文档读取；钩子不能提交。 | 规则在工具和作业里运行；钩子只问核心拦不拦。 | 可以提：在 `HookApi` 里加只读的条目扫描 | 能，第 5 行随之解除 |
| 5 | 重复调用的计数窗口跨重启保持连续 | 同第 4 行：`beforeTool` 看不到之前的调用。 | 通过延迟绑定的 Harness 引用，用宿主级的 `Conversation.entries()` 构造窗口（推断）；拿不到时用进程内窗口，重启后清零，最多多放过两次相同的调用。 | 同第 4 行 | 能 |
| 6 | 用户停止后绝不自动唤醒 | admission 没有先检查某个文档的入口，`admitSubmission` 不导出，Durable 自己的后台例子也会为 Esc 之后才到的报告开一个回合。 | 抑制期内的结果静默追加，检查和追加在同一次提交里（推断）。如果驱动已决定唤醒、提交尚未被接纳时用户按了停止，这一次通知仍会开一个回合。 | 可以提：条件提交或 admission 谓词 | 能 |
| 7 | 会话忙时，从任务里写一条进模型上下文、但不开回合的条目 | 任务的 handle 只收 input；会话忙时只有 Harness 能写模型上下文。 | 只在空闲且 inbox 为空时 raw 追加（推断）；忙时等到空闲再落下，不唤醒。 | 可以提：`ConversationHandle` 支持 `write` | 能 |
| 8 | 子智能体每次运行的请求上限 | 没有原语；`beforeRequest` 抛出的错误会被跳过。 | 原生模型包装器按实际消费输入的 run 计数，第 201 次请求以不可重试的 `quota exceeded` 错误失败；适配器报告 `limit_reached`。 | 可以提：请求预算，或允许 `beforeRequest` 拒绝 | 能 |
| 9 | 交互的身份、有效期与迟到的回答；崩溃后不重复提问 | 没有交互原语；`beforeTool` 在 intent 之前等待，崩溃后会重跑。 | `cherry.approval:` memo 记下每个答复；用户答复之前崩溃，就再问一次。 | 可以提：交互原语 | 部分能：memo 消除了「答过还问」；等待中崩溃仍会再问一次 |
| 10 | 在 harness 内拦下 `/goal` | 没有输入钩子；Durable spec 自己的 `/plan` 也由宿主路由。 | 宿主把 `/goal` 交给 goal 命令入口；被当成普通输入提交的 `/goal`，模型会当文本读到。 | 不需要，上游有意如此设计 | 不适用 |
| 11 | 把尚未接纳的 goal 轮对模型隐藏（`ContextFilter`） | 没有上下文钩子；Durable 的提交只有被接纳后才进入历史，未接纳的轮根本到不了模型 | Durable 提供 `ContextFilter` 但从不查询它的处理器（已声明差异）；coding-agent 适配器会查询它 | 不需要 | 不适用 |

## Alternatives considered

- 直接把规则写成 Durable 扩展：不采用，因为这会在 coding-agent 扩展旁边再留一份副本，把规则绑在实验性 API 上，而且只能通过 harness 测试；Durable 的钩子也不能读条目或提交。
- 不含编排的薄纯策略包（候选名 `agent-policy`）：负责人认为太薄而否决，因为每个适配器都要重写编排（事务、键、作业、等待），重新造出按 harness 分开的副本。在 Cherry 里这个名字也容易被读成审批与权限策略。
- 把规则放进公共访问包：不采用，因为 `@cherrystudio/agent-runtime` 承载与 harness 无关的访问契约、不透明 ID 和 `ThreadFeed`，没有执行循环和产品实体；把 goal 和子智能体语义放进去，会让访问层定义产品行为。
- 只保留后台子智能体：2026-10-18 早些时候采用，同日撤回。每次委派都会变成异步，失去「调用把子智能体的答复作为工具结果返回」这条路径；前台子智能体用原生所有权，父回合停止时它原生地停下，不必由编排模拟前台，也不依赖 Durable 上一个例子和测试都没覆盖的守卫任务组合。
- 续接时隐式 fork 并转发旧 id：于 2026-10-22 废止，原因是普通追问应保留同一个子智能体及其原生上下文。Durable 的所有权限制应在适配器边界解决或明确报告，不能改变各 harness 的子智能体身份语义。
- 用 `onYield` 推进 goal 轮：不采用，因为续轮写成普通的用户条目，历史里认不出轮，无法用于接纳、去重和回合来源判定。

## Rejection rationale

提交 `d6164b0a41ab`（PR #29029，`refactor(pi-durable): retire agent-behavior and move tool approval into Main`）已将独立的 `packages/agent-behavior`（`@cherrystudio/agent-behavior`）包退役：仅为了单一生产适配器而维护带有 fake-harness 适配器钩子和第二套策略接口的独立包，会增加间接层并带来 fake 与生产适配器分叉的风险。

纯行为规则、编排、原生绑定、恢复逻辑以及共享契约／fake 测试夹具已直接迁入 [Pi Durable behavior](../../../../packages/agent-runtime-pi-durable/src/behavior/README.md)（`packages/agent-runtime-pi-durable/src/behavior/`），而工具审批策略与实时上下文授权检查迁入了 Main（`src/main/ai/toolApproval/`）。更早的部分取代也已落在[从历史读取审批答复](../../archived/bug-fix/2026-11-18-behavior-approval-history.md)与[以折叠方式派生 Durable behavior 事实与观测](../../implemented/architecture/2026-11-18-durable-facts-fold.md)。

本文以 `rejected` 状态保留，用于记录受 harness 限制的能力分析与设计历史，避免后续维护者在没有多个活跃生产适配器需要共享的情况下重新拆出独立的跨 harness 行为包。

## Related notes

- [goal 文档](../../implemented/feature/2026-10-11-agent-runtime-goal.md)和[后台子智能体文档](../../implemented/feature/2026-10-14-agent-runtime-background-subagent.md)在 PR-3 系列更新它们之前，继续负责 Pi 专用行为。本文推翻了其中两项决定：把运行中的前台子智能体转到后台，以及后台用量在送达时计一次。
- [Harness 边界](../../implemented/architecture/2026-10-17-agent-harness-boundaries.md)、[Runtime 契约](../../implemented/architecture/2026-10-17-agent-runtime-contract.md)和[子智能体控制](../../implemented/architecture/2026-10-18-agent-runtime-subagent-control.md)负责本包所依托的公共访问层。
- 现有的规则契约现位于 [Pi Durable behavior](../../../../packages/agent-runtime-pi-durable/src/behavior/README.md)；独立的 `packages/agent-behavior/` 包已于提交 `d6164b0a41ab`（#29029）中退役。
