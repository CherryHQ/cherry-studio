# Agent Note: 后台 Bash 完成后让 Pi Durable 继续工作

Status: implemented

[English](2026-12-22-pi-durable-bash-wakeup.md) | 中文

## 问题

用户要求智能体压缩视频并检查画质。Bash 返回运行中回执，智能体汇报进度后结束本轮。过去即使转码成功，用户也得再发一条消息才能触发画质检查。如果一直等到命令退出，开发服务器也会让这一轮一直无法结束。

## 决策

仅对符合条件的桌面端 Pi Durable 根线程任务，本决策替代[共享终端契约](../../implemented/architecture/2026-11-14-shared-agent-terminal.md#background-execution-and-retention)和 [Bash 前台等待 AC6](../../implemented/feature/2026-12-22-pi-durable-bash-wait.md#completion) 中禁止任务完成时自动启动模型轮次的规则。只有会话层可以接纳这次续跑。共享终端 AC16 仍然适用，单独停止智能体、重连或管理任务均不会触发新轮次。保留两种计时规则、进程归属和清理行为。新一轮模型执行[续写已有回复](../../archived/bug-fix/2026-11-09-agent-background-reply-continuity.md)，由模型判断还有哪些工作要做。

### 唤醒条件与归属

启动时，将桌面端 Pi Durable 托管的 Bash 绑定到会话、原生根线程、分支、原回复、工具调用和执行记录。显式后台启动、自动或手动转后台都要等到返回运行中回执后才能自动续跑。如果进程恰好在发布回执时退出，须核对最终状态。同步返回结果无需通知。后续修改任务控制配置不追溯改变已有任务的唤醒资格。每次后续调用都按当前工具权限检查。

成功退出、非零退出和到达执行期限均可触发续跑。用户停止任务、接管任务或明确取消所属工作时，禁止自动续跑，包括已排队的唤醒。保留任务状态和原有的同线程结果报告。停止智能体后，已由会话保留的进程继续运行。归档、删除会话或替换分支使待唤醒项失效，恢复会话也不能重新激活。子线程保留自己的被动通知，禁止转发到根线程。兼容路径、沙箱、PowerShell、持久终端和其他运行时均不新增唤醒行为。

### 服务依赖与启动顺序

箭头从消费者指向提供方。以下服务均在 `Phase.WhenReady` 初始化。注册回调不引入反向生命周期依赖。

```mermaid
flowchart TD
  Delivery[AgentSessionDeliveryService] --> Runtime[AgentSessionRuntimeService]
  Delivery --> Streams[AiStreamManager]
  Dispatch[AgentTaskNotificationDispatchService] --> Delivery
  Dispatch --> Runtime
  Dispatch --> Streams
  Dispatch --> Tasks[AgentTaskNotificationService]
  Runtime --> Tasks
  Tasks --> Terminal[TerminalService]
  Runtime --> Terminal
  Terminal --> Utility[UtilityProcessManager]
  Terminal --> Workspace[AgentWorkspaceStorageService]
```

| 组件 | 现有职责 | 完成事件处理 |
| --- | --- | --- |
| `TerminalService` | 管理进程与输出 | 同步报告资源预留、状态变化和会话关闭，不保存回复或投递状态。 |
| `AgentTaskNotificationService` | 管理下方八态状态机 | 预留时绑定归属，回执发布后调和退出。两条路径共用原子领取、确认、取消、批次、提交标识和重试预算。 |
| `AgentTaskNotificationDispatchService` | 调度空闲续跑 | 向会话队列注册空闲处理器，订阅就绪事件，在派发锁内核对提交、接纳续跑并安排重试。停机时注销并清理定时器。 |
| `AgentSessionRuntimeService` | 管理运行时、执行头和 `onTurnTerminal` | 解析原生根线程、分支和原回复，提供续写已有回复的入口。区分真实轮次结束、消息分段与用户取消。 |
| `AgentSessionDeliveryService` | 串行调度会话 | 优先处理已接纳消息，队列空闲时调用注册的处理器。写入暂停后重扫。无需了解终端或通知协议。 |
| `AiStreamManager` | 提供 `withDispatchLock`、`whenTerminalDispatchSettled` 和 `hasLiveStream` | 复用现有锁。锁内复核流、运行时忙闲和回复归属，接纳后释放锁，不持锁等待推理。 |
| Pi Durable 桌面适配器 | 通过 `TerminalTools` 读取完成记录 | `beforeRequest` 改为条件领取，`afterResponse` 按令牌确认。失败、取消、关闭时按令牌收尾，不直接启动新轮次。 |

事件通知只触发重新检查。先订阅再扫描，重连时重新扫描。会话调度器和适配器共用通知记录上的原子操作，避免从运行时反向依赖投递服务。调用模型前先保存领取结果。原进程的所有权和停止逻辑保持不变。

### 完成通知状态机

每个结果以会话、原生线程和执行标识为键。每个回复归属范围内同时最多有一个在途批次。领取令牌包含归属代次、批次标识和尝试序号。提交标识在重试间保持不变。确认和释放必须匹配当前令牌，忽略迟到的旧回调。若接纳结果不明，保留领取并先查询提交状态。仅在确认未接纳时释放。

取消单项只移除该执行，不能使同一回复的其他令牌失效。仅整组失效才递增归属代次。两条路径共享每项三次尝试的上限，未接纳不计，剩余次数不同的任务分批投递。按归属索引待投递任务，定时扫描无需逐个归属重复遍历已结束的执行。服务重启后重新订阅，销毁时释放事件源。

```mermaid
stateDiagram-v2
  s0: Running
  s1: Cancelled
  s2: Pending
  s3: Active request
  s4: Acknowledged
  s5: Idle continuation
  s6: Retry pending
  s7: Exhausted
  [*] --> s0
  s0 --> s1: Cancel or invalidate
  s0 --> s2: Command ends
  s2 --> s1: Cancel or invalidate
  s2 --> s3: Claim in turn
  s3 --> s1: Cancel or invalidate
  s3 --> s4: Matching request accepted
  s3 --> s2: Failure with budget
  s2 --> s5: Admit while idle
  s5 --> s4: Matching request accepted
  s5 --> s1: Cancel or invalidate
  s5 --> s6: Failure with budget
  s3 --> s7: Failure without budget
  s6 --> s6: Unrelated answer ignored
  s6 --> s1: Cancel or invalidate
  s6 --> s5: Retry same event with remaining budget
  s5 --> s7: Failure without budget
```

图中只展示一项任务。轮次结束会改变下次领取路径，不能撤销在途领取。取消会使令牌失效，已发出的请求不能撤回已发送的数据。已确认、停止投递和重试耗尽均为本次自动投递的终态，执行记录仍遵循原有保留策略。

- 运行中。在下一次模型请求时领取一批有大小限制的结果。让前台工具正常完成并带上其结果。领取后到达的完成事件仍待投递。如果本轮在发出请求前结束，立即重新判断能否在空闲时投递。
- 空闲。复用 Session Delivery 的串行调度和忙闲检查。以稳定的提交标识接纳 `cherry.shell-task-notification` 类型的续跑请求。推理前将本批结果绑定到该提交，排除普通注入路径。遇到重复事件、重连或接纳状态不明时，重试前先核对同一标识。如果用户输入先获接纳，遵守新回复的归属边界，禁止把旧任务挂到无关分支。
- 仅在模型响应成功返回（`stop`、`length` 或 `toolUse`）后确认本次领取的执行记录。请求期间保持独占。传输失败时释放当前轮领取的结果，或以同一标识重试已接纳的续跑请求。优先处理取消。限制重试次数，耗尽后保留状态供查看，停止自动重试。禁止重新执行 Bash。这样可避免重复消费，但响应丢失时无法保证只请求一次模型服务。

### 对话与生命周期

Pi Durable 1.7.0 在请求钩子前拒绝已回答会话的普通续跑。补丁只为绑定通知标记的当前任务首轮放行。普通续跑即使继承失败轮次的首条记录，也不继承该标记。

驱动声明续跑能力。空闲投递在同一事务内接纳 `continue` 和写入不含模型消息的通知记录。重试复用通知标识，记录本次原生提交，仅凭该提交的回答确认。两条路径只在对应请求内注入系统事件，禁止向原生历史写入伪造的用户消息。

发送可信的自动事件，包含执行标识、工具调用标识、退出码或停止原因、清理状态和输出游标。按需读取日志。命令文本和输出均按不可信数据处理。事件不能回答待确认的问题或授予权限。保留现有任务面板，在原助手回复中追加后续工作，保留已有内容和用量归属。禁止持久化伪造的用户消息、第二条工具结果或额外助手消息。通过 `AgentSessionDeliveryService.accept()` 向自身发送普通消息会创建消息记录，因此需单独复用调度能力。

轮次结束或桌面适配器断开后释放模型资源。应用运行期间，主进程保留任务并可重新打开所属运行时。退出应用时不为任务维持应用运行，也不承诺重启后恢复存活进程。

## 考虑过的替代方案

- 只在下一次请求时注入。空闲的智能体不会主动检查视频。
- 始终排队开启新一轮。当前轮已消费的结果会重复触发工作，还可能拆分回复。
- 轮询或一直保持模型轮次。常驻进程可能无限期占用会话。

## 影响

自动推理会消耗 Token，还可能连续派生后台任务。续跑沿用原有执行预算和权限检查。按归属合并已就绪的结果，单纯输出不触发唤醒。宿主丢失或重试耗尽可能使任务无法续跑。展示最后已知状态，不得宣称成功。

## 验证

- AC1 — Electron 与 DeepSeek Flash 实测 138 秒转码。120 秒转后台，首轮结束后未再输入，智能体调用一次 ffprobe，将 1380 帧与 1670287 字节的结果追加到同一回复。
- AC2 — `durableBashWakeup.native.test.ts` 和 Electron 验证前台运行期间的完成通知。模型在同轮返回退出码 14 和 FOREGROUND_OK，没有额外轮次。
- AC3 — `durableBashWakeup.native.test.ts` 和 `ShellCompletionStateMachine.native.test.ts` 验证立即退出、手动提升、分批领取、用户输入竞争和同一提交重试，未重新执行命令。
- AC4 — `ShellCompletionStateMachine.native.test.ts`、`TerminalTools.native.test.ts` 和 `durableBashWakeup.native.test.ts` 验证停止、接管、期限、归档恢复、分支失效、子任务及配置变更。
- AC5 — 在 Electron 主进程调用 `closeSession` 后，后台命令退出，运行时自动重连，原回复报告随机退出码 13，与终端一致。
- AC6 — `durableBashWakeup.native.test.ts` 检查通知不含原始日志、审批仍待处理、回复标识和任务记录保留。Electron 的三次输入只产生三条助手回复。
- AC7 — `ShellCompletionStateMachine.native.test.ts` 重放双任务竞争，验证在途批次阻止第二次领取，旧令牌不能确认新批次。

### 模型校验范围

TLA-ts 0.0.24 扩展双任务模型，加入单项取消、无关回复和跨路径计数。每项至多尝试两次，弱公平下共检查 1,004 个不同状态。原有互斥、取消、单次消费与最终完成性质均通过。三种故障变体分别违反 LiveToken、Ack 和 Bound。模型抽象令牌和提交关联，原生测试负责检查真实消息角色和运行时行为。
