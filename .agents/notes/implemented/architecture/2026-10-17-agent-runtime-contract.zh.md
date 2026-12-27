# Agent Note: Runtime 访问、输入、观察与生命周期契约

Status: implemented

[English](2026-10-17-agent-runtime-contract.md) | 中文

旧 Pi 执行器的源码／测试链接固定在收缩前的 `46d76e4`，仅保留历史证据。现行实现及测试归属见[运行时边界收缩方案](../simplification/2026-11-05-agent-runtime-boundary-ownership.md)第 11 节；这些旧入口已退出生产路径。

## Problem

Cherry 需要跨 harness 打开原生上下文、提交输入、独立于某次提交观察工作，并释放资源。要求所有 harness 采用 Cherry 的会话引擎，会重复实现原生调度和恢复；庞大的能力矩阵则会迫使每个消费者自行解释差异。

本文接替栈中的 Runtime 所有权与行为设计，记录已实现的 v0 访问边界及其理由，以及接入时仍需履行的宿主责任。[公共类型](../../../../packages/agent-runtime/src/contracts.ts)、Pi 适配器和 [Pi Durable 适配器](../../../../packages/agent-runtime-pi-durable/src/runtime.ts)维护精确签名。Pi 和 Pi Durable 的桌面调用现已使用公共 Runtime 和独立 child 投影。下述完整验收仍未完成；接线已经交付不代表所有恢复或性能保证都已成立。[Harness 边界](2026-10-17-agent-harness-boundaries.md)维护更上层的职责划分。

[SDK 内容协议](../simplification/2026-10-29-agent-runtime-content-protocol.md)维护已实现的 `ContentItem` 替换，以及共享观察来源中的 SDK 内容累积。其 `RuntimeMessage` 契约取代下文的 item 事件和 Main reader 描述。访问、输入接纳、生命周期、原生恢复和产品所有权继续由本文维护。

proposed [运行时边界所有权后续方案](../simplification/2026-11-05-agent-runtime-boundary-ownership.md)拟部分替代桌面输入往返、子线程访问衔接及原生控制解释的职责安排。它复用本文的访问／生命周期契约，不向 package 增加产品依赖；该后续方案获批并实现前，现有要求继续有效。

同一后续方案的 2026-11-06 修订拟退役未消费的 policies、输入 response／snapshot coverage 输出、receipt value 和原生专有 facet，同时保留原生身份、接纳、观察、恢复与持久化。新增删减范围不由旧批准覆盖；替代后的公开接口由该后续方案维护。

## Decision

### 保持公共入口精简

当前公共形状如下：

```typescript
interface AgentRuntime {
  open(ref: Thread): Promise<OperationResult<ThreadHandle>>
  shutdown(): Promise<OperationResult<ShutdownReceipt>>
}

interface ThreadInput {
  readonly policies: readonly BusyPolicy[]
  submit(input: InputDraft): Promise<SubmitResult>
}

interface ThreadHandle {
  readonly thread: Thread
  readonly input?: ThreadInput
  observe(sink: ObservationSink): Promise<OperationResult<Observation>>
  interrupt?: () => Promise<OperationResult<InterruptReceipt>>
  release(): Promise<void>
}

interface Observation {
  stop(): Promise<void>
}
```

| 入口 | 单独存在的原因 |
| --- | --- |
| `open` | 访问已知上下文，不创建替代品，也不覆写其配置。 |
| `input?.submit` | 在访问支持输入时交给原生接纳；回执与观察到的输出分开，不拥有唯一专属响应流。 |
| `observe` | 重新观察已有工作，包括没有新提交仍在继续的 child 工作。 |
| `interrupt?` | 仅在存在原生中断能力时提供入口，并保留实际作用范围。 |
| `release` / `stop` | 结束调用方的访问或观察，不取消其他所有者的工作。 |
| `shutdown` | 由资源所有者关闭整个已配置 Runtime 实例。 |
| `thread` / `input.policies` | 保存可寻址上下文并选择支持的输入安排，无需解释通用能力语言。 |

异步工厂与 `create` 保留在具体适配器。Pi 接收 `AgentRuntimeSessionOptions`，包含原生 `ModelRuntime`、`Model` 和 `SessionManager`；Pi Durable 接收原生 `HarnessOptions`、独占存储工厂和 `ConversationCreateOptions`。这些都是强类型配置，不是任意 options 袋。初始化失败时清理已取得的资源；宿主共享模型服务仍是借用资源。

Pi Durable 的具体 Runtime 提供 `resume` 和 `lookupInput`。线程句柄的 `input.submit` 按会话内的请求键去重。单笔输入撤回属于原生 SDK 能力。原生命令发现、配置变更、上下文编辑和 fork 不属于公共强制方法。工具、审批和模型桥保留在现有适配器与宿主边界；只有消费者需要跨实现相同语义时才提取公共行为。

接口没有通用 `spawn`、精确任务取消、交互响应、历史分页或重放游标。可选的 `ThreadHandle.input` 表达只读访问，可选的 `Subagent.child` 表达没有可访问上下文的关系。当前 Pi 和 Durable 的具体句柄均提供输入。Pi 托管 child 的输入经过扩展所有者，只暴露 `steer`。[子智能体控制文档](../../implemented/architecture/2026-10-18-agent-runtime-subagent-control.md)记录本轮已实现部分及剩余控制方案。

### 把提交定义为原生输入接纳

`InputDraft` 包含宿主的 `inputId`、`text` 和 `whenBusy: 'reject' | 'steer' | 'follow-up'`。具体访问入口决定原生输入路径。普通 Pi 根会话 prompt 可能在到达模型接纳前触发命令或钩子：

```text
Input -> native command/input hooks -> locally handled
                                  -> model admission applies whenBusy
```

| 到达原生模型接纳点时 | `reject` | `steer` | `follow-up` |
| --- | --- | --- | --- |
| 前台空闲 | 可以开始工作。 | 可以开始工作。 | 可以开始工作。 |
| 前台忙碌 | 拒绝这次模型输入，不排队。 | 在原生支持的边界安排干预。 | 按原生规则安排后续输入。 |

这不是针对指定执行的原子条件，也不证明所有后台工作和队列均为空。不支持的策略在原生派发前拒绝；配置或已关闭资源仍可能阻止本来允许的输入。先前处理的命令或钩子不受 busy 策略约束：Pi 的 `/goal pause` 在忙碌且选择 `reject` 时仍可处理。`locally-handled` 标识处理路径，不证明命令成功。跳过 Pi prompt-template 展开不能跳过所有输入 handler，因此不能实现无副作用的 idle-only 操作。这类保证需要原生原子接纳或受约束的扩展，不能靠前置 `isIdle` 检查实现。

Pi 托管 child 输入使用所有者的 `messageSubagent`：运行中的 child 接收排队消息，已结束的 child 则加载上下文并启动新的后台 run。它仅接受 `steer`，不把斜杠文本解释为根会话命令，也不模拟其他策略。续接保留控制器对 loader 的要求、用户停止后的拒绝规则和原生结果交付。这不保证消息不会唤醒执行。

提交回执报告证据：`accepted`、`queued`、`dispatch-started`、`locally-handled` 和 `placed` 是事实集合，不是线性状态机。排队、派发和放置均不证明模型已消费。确认接纳不证明执行完成或目标成功。通用操作返回 `confirmed`、`rejected`、`unsupported` 或 `unknown`；提交使用 `acknowledged` 表示已确认交接。预期失败通过结果表达；编程错误仍可抛出。v0 的错误码是字符串，不是穷尽的公共枚举。诊断消息不能携带密钥或原生对象；宿主把注入的错误回调接到 `loggerService`。

Main 在派发前保存用户消息和本次捕获的 `inputContextId`。原生目标负责记录接纳与终态。明确未接纳时释放本次绑定。投递不确定时保留原目标，不自动重发。

同一 `InputId` 固定正文、目标和忙时策略。普通 Pi Durable 输入使用该 ID 作为原生请求键。子会话命令保留父会话决策选定的子提交键。对账只读原提交及其完成时的回答。子提交接纳前，父命令记录只能证明已开始派发。普通 Pi 和 Claude 缺少运行时证据时返回未知。调用方停止等待后，Main 仍持有在途提交。后续查询失败保留已确认的接纳。若允许重试，使用最初实际派发的草稿。调用方负责保证内容一致，原生只按键与提交类型去重。撤回单笔输入区分 `withdrawn`、`already-placed` 和 `already-settled`。

### 只公开消费者需要引用的身份

| 公共身份 | 用途 |
| --- | --- |
| `Thread { backendId, id }` | 定位已配置 backend 内的原生上下文；持久性取决于原生存储。 |
| `InputId` | 宿主逻辑输入身份，至少在目标上下文内唯一，独立于传输尝试。 |
| `ItemRef { session, id }` | 标识可更新内容与工具关联。 |
| `SubagentId` | 在父 Thread 内标识跨 child 输入和运行保留的关系，不建立任务身份，也不要求存在可访问的子上下文。 |
| `NativeInputRef { session, id }` | 在支持时定位真实原生输入，供查询或撤回。 |

ID 使用不同的 branded 字符串类型。消费者可以序列化它们，但不能互换、解析前缀或从格式推断生命周期。宿主提供 `InputId`；适配器返回原生、上下文和内容引用。恢复 branded ID 前应校验存储和传输数据。宿主配置稳定的 `backendId` 命名空间并保证唯一写入者；v0 不增加跨进程锁。

`SourceRef`、epoch、revision 和 sequence 留在来源映射与排序内部。需要时使用的传输尝试身份、跨进程投影版本和订阅替换标记属于宿主，这不要求新增持久化 attempt 表。不提供把停止本地等待、中断原生工作和结束观察混成同一含义的通用调用上下文或取消信号。

适配器在共享来源处统一归一化内容。重新观察同一实时来源保持 Item 身份。当前 Pi 分配实时消息身份，并在重新绑定或压缩时重置映射；这些不是持久历史键。Durable 可以从原生 entry 派生已保存内容的身份，但预览使用临时 epoch。有确定映射时可发送 `replaces`；否则通过 `gap` 和替换快照明确断点。Runtime 重建后不能猜测丢失映射中的 ID 与新 ID 等价。

### 观察提供可读的来源视图

公共内容包含 text/reasoning 消息 parts、参数可能尚不完整的 `argumentsText` 工具调用，以及可选携带可序列化 `JsonValue` 的工具结果。它不导出 SDK 对象、UI chunk 或原生重放格式。`complete` 表示内容完整，不表示目标达成。前台 `Activity` 不代表所有后台任务或等待中的 preflight。

父快照可以暴露 `Subagent { id, parent, child? }` 记录。当前两个适配器从原生所有权证据发现 child，以父方范围内的原生 child ID 标识关系，并通过同一 Runtime 路由可访问的子 Thread；宿主创建的跨 harness 路由是另一项职责。关系跨 child 续接保留，不携带任务完成状态。缺少 `subagents` 表示不提供发现能力；空数组表示当前没有可见关系，不表示从未存在 child。缺少 `child` 表示未提供可独立访问的上下文。父观察既不递归混入 child 内容，也不向父方交付结果。

快照只替换该来源的当前视图，不删除宿主归档、其他 Thread 或 child 视图。当前适配器提供 `current-view`；协议也允许 `live-only` 和 `retained-view`，均不承诺包含所有历史分支。观察先发送 snapshot，再使用 `item.upsert`、`item.remove`、`input.changed`、`activity.changed`、`subagent.upsert`、`diagnostic`、`gap` 和 `closed`。Upsert 携带累计值，不是任意 token chunk；移除 Item 不等于删除原生上下文。v0 没有为 execution 或 interaction 事件预留未定义的变体。

[ThreadFeed](../../../../packages/agent-runtime/src/observation.ts) 复制视图与事件，在每个 sink 内串行交付，并隔离观察者。Sink 可能在 `observe` Promise 返回前执行，必须预先捕获 Thread 和订阅上下文。注册确认不等于消费者已保存首帧。等待 sink Promise 仅对该观察者施加背压，不阻塞同步原生派发或其他 sink。

待交付队列有界。当前 feed 在待处理帧超过 100 时合并为明确的 `gap` 与替换快照，并保持首帧必须是快照的要求。这恢复的是当前视图，不是全部丢失的历史事件。映射丢失和断线也通过 gap 表达；来源无法恢复时关闭观察。快照接入不能静默遗漏注册边界的变化。

`stop` 或访问释放后，不再开始新的 sink 调用；已进入的异步消费者可以完成。Stop 幂等，其完成本身就是确认，不强制再发终态回调。Shutdown 或来源丢失尽力发送 `closed`。Sink 抛错时解除该订阅，并在 sink 之外报告，不能把异常传入原生派发。宿主负责投影 flush，并在替换观察前封闭旧订阅的写入。单 sink 顺序不解决跨进程重放，也不解决独立观察流合并。

### 协调访问，不接管执行

同一 Runtime 内并发打开相同上下文，共享加载过程与原生所有者。`open` 校验 backend 和原生身份，缺失时返回 `not-found`，不回退到 `create`。Pi 的宿主 loader 必须返回准确的已保存 manager 和配置，不能把空文件或缺失文件转成新会话。新 Runtime 重新打开已保存 Thread 时，需要新的访问和观察对象；未保存上下文不会仅因有 ID 就变得可恢复。

当前没有单 Thread 驱逐，也不在最后一个访问释放时自动 dispose。资源和当前归一化视图保留到 Runtime shutdown，因此某个访问释放不会干扰其他调用方或不可见的原生工作。随着打开 Thread 增多，内存会持续驻留；宿主需要驻留政策。为回收一个 conversation 而关闭共享 Durable Harness，会关闭整个组。独立驱逐需要后续经过原生验证的契约。

每个上下文串行处理公共提交的接纳，直到取得确认或拒绝证据，或原生调用结束；不等待整次模型运行完成。等待中的调用只是本地协调，不是额外的已接纳或持久队列。原生扩展与其他进程不受这个顺序约束。Pi preflight 挂起会阻塞该上下文后续公共接纳，其他上下文仍独立。适配器不能超时后猜测失败。

Interrupt 绕过接纳屏障。它不取消本地尚未派发的尝试，也不保证待决 preflight 后续不能启动。Release 封闭该访问，阻止其排队尝试派发，已派发操作继续结算；宿主仍收集结果。已取消的产品动作若迟到取得访问或观察，应 release/stop 该资源，不删除已创建的上下文。严格的“停止后保持静止”还需要封闭宿主投递，并协调待决接纳和原生队列；v0 不承诺这个原子操作。

### 明确适配器的控制范围

| 操作 | Pi | Pi Durable |
| --- | --- | --- |
| 初始化 / open | 加载并校验原生上下文；扩展初始化可能产生效果。不承诺恢复在途调用或内存队列。 | `Harness.open` 协调已保存的原生状态；打开 conversation 不开启调度。 |
| observe / lookup | 不发 prompt，只观察已知上下文；没有原生输入查询扩展。 | 使用 watch/status/submission 查询，不调用会开启调度的 wait。 |
| submit | 根会话使用原生 prompt 与 preflight 证据；空闲时的 steering 不直接映射到原生 steer 调用。托管 child 使用所有者的消息／续接路径，仅支持 `steer`。 | 原生事务接纳；即使本次输入被拒绝，submit 仍可能开启共享调度器。 |
| interrupt | 自有访问调用会话所有者；托管后台 child 经父控制器停止，仍在 streaming 的前台 child 可能需要中断父轮。 | 默认 `Conversation.abort` 撤回 queued input 并中断 owned nonbackground 工作；会开启调度，不覆盖 queued write 和 background 工作。 |
| resume / retract | Pi 不提供这些原生设施的公共实现。 | 开启整个 Runtime 的调度器；另有原生输入撤回，回报放置或结算状态。 |
| shutdown | 封闭访问、跟踪接纳与原生调用，按生命周期 abort/dispose 所有者，最后关闭观察。 | 关闭共享 Harness、在途操作、投影和独占存储。关闭不等于持久任务取消。 |

对于 Pi，普通父会话中断不会停止全部后台 child。扩展记录用户停止并抑制自动唤醒父会话；前台取消遵循原生所有权。显式 child 中断使用 child 级控制。后台 child 的 `requested` 回执不证明终止；即使是 `native-scope-idle`，也不证明队列、preflight、所有扩展或后续工作均已停止。仅凭 `interrupt` 方法存在，无法推断这些区别。

资源所有者必须先接受 Durable 的 Harness 级调度影响，才能使用 submit/interrupt/resume。原生恢复不承诺外部工具副作用恰好一次。更严格、更窄的控制需要具体适配器能力或上游增强，不能靠通用能力矩阵假装所有效果等价。

### 关闭 Runtime，而非产品历史

`shutdown` 让当前已配置适配器实例退出服务，释放其全部上下文的接入资源。它不关闭其他 Runtime 实例，不删除产品或原生历史，不撤销工具效果，也不统一把所有任务标成取消。Shutdown 后不能复用该实例及旧句柄；需要新建 Runtime 才能重新打开已保存上下文。

Shutdown 封闭新的 open/create/submit/resume/control 调用，拒绝未派发工作，跟踪已开始的操作并释放自有资源。重复调用共享同一次关闭尝试。清理结果未知时，Runtime 继续拒绝新工作，不能返回 confirmed `closed`。Pi 可能需要等待无法取消的 preflight，因此不保证停机时间有界。宿主取消等待不会取消清理 Promise。宿主协调进程退出前的投影 flush，不能仅为排空观察而调用会开启调度的 native wait。

Pi 可以重新打开已持久化的上下文，但不恢复被中断的执行或未保存队列。Pi Durable 在重新打开适当的持久存储后，可以按原生恢复规则继续未终结任务；内存存储无法跨进程退出保存。因此 shutdown 不是通用的保存后暂停操作。

| 宿主动作 | 对应访问操作 |
| --- | --- |
| 关闭窗口 | 停止窗口订阅，不再需要时释放访问；宿主投影可以继续观察。 |
| 停止生成 | 在支持时中断目标上下文，并按适配器原生范围解释结果。 |
| 退出应用或停用执行环境 | 关闭对应 Runtime，协调宿主持久化与 flush。 |
| 打开已有工作 | 打开已保存 Thread，开始观察，再在访问支持相应策略时提交输入。 |
| 父结束后继续关注 child | 打开发现的 child，独立于父消息观察它。 |

### 桌面接入实现方案

本节是四个边界的实现目标：原生 child 所有权、继续输入、独立投影，以及持久化与恢复。它把包契约延伸到 Cherry 宿主，不表示桌面已完成迁移。通用 spawn/stop 与宿主跨 harness 编排仍属于独立的[后续控制工作](../../implemented/architecture/2026-10-18-agent-runtime-subagent-control.md#keep-common-spawnstop-as-follow-up-work)。

#### 起点与改动归属

Pi 根会话的桌面路径现为 `AgentChatContextProvider → AgentSessionRuntimeService → PiRuntimeDriver → PiRuntimeConnection → createPiRuntime`。连接使用公共输入和观察边界；原生 Pi provider 经 Cherry 内部网关发送模型请求。现有后台输出通过 `rootToolCallId` 找到父 assistant 行；没有该锚点就忽略输出，child parts 最终也写回父消息行。只替换工厂函数会保留这个所有权问题。

| 位置 | 计划改动 | 继续保留的职责 |
| --- | --- | --- |
| [公共契约](../../../../packages/agent-runtime/src/contracts.ts) | 优先使用已有 Thread、可选输入、关系和观察契约。只有原生证据与消费者都需要时才增加字段。 | 不放产品行、投递日志、调度器或 UI lane。 |
| Pi Runtime、投影和[子智能体所有者](https://github.com/CherryHQ/cherry-studio/blob/46d76e46c03d1d1f19da4ccf03cea27e24c11180/packages/agent-runtime-pi/src/subagent.ts) | 增加可验证的输入关联，并通过原生所有者恢复 child 访问。 | 原生会话、child 执行、结果交付和强类型 Pi 扩展。 |
| [Durable Runtime](../../../../packages/agent-runtime-pi-durable/src/runtime.ts) | 激活调度前，依据原生 submission/task 对账持久输入映射和 child 所有权。 | 原生 Harness/storage 所有权与恢复语义。 |
| 桌面 Pi 接入 | 复用宿主配置与装配，将原生 Pi provider 绑定到内部网关，逐步替换执行和输出路由。 | Prompt、skills、MCP、审批、shell 环境、模型政策、用量和 tracing。 |
| [AgentSessionRuntimeService](../../../../src/main/ai/agentSession/AgentSessionRuntimeService.ts) 及其持久化模块 | 持有已配置 Runtime 实例、逻辑输入投递和每个 Thread 的投影。`ThreadProjection.ts` 在现有模块中转换实时内容。 | 产品生命周期、授权、持久化屏障，以及与投递、fork 操作的集成。 |
| [数据 schema](../../../../src/main/data/db/schemas/agentSession.ts) 与[数据服务](../../../../src/main/data/services/README.md) | 用 `DbService` 增加上下文/child 关联及消息上两个输入身份，并追加 migration。 | 产品数据事务；不执行原生任务或解析 transcript。 |
| [useAgentSessionParts](../../../../src/renderer/hooks/useAgentSessionParts.ts) 与共享 IPC 契约 | 独立于父 assistant 消息寻址某个上下文的投影。 | 展示和订阅；Main 继续负责持久化。 |

辅助模块由现有生命周期服务持有，不增加单例或第二套执行引擎。原生路径通过 `application.getPath` 解析；跨进程 schema 放在 `src/shared`。持久业务数据查询走 DataApi；提交、观察、中断和恢复命令走 IpcApi。Renderer 输入必须针对关联的产品会话校验权限，不能因为携带了原生 ID 就被信任。

#### 边界一：child 生命周期归原生所有者

发现操作记录父子关系；打开 child 获取其上下文的访问。两者都不创建任务，也不报告结果。Pi 模型工具与宿主 child 输入必须到达同一个扩展控制器。Durable child 访问必须保留原生 conversation/task 关系；创建一个无关 conversation 再提交文本，并不等于实现原生子智能体。

Pi 冷启动重开时，先恢复父会话保存的 subagent registry 与交付状态，再经过该所有者及其 loader 解析 child。即使没有新的 `onSessionCreated` 回调，也要发布恢复出的关系。把 child 文件作为普通 root 加载，会绕过续接、停止和报告规则。如果无法恢复所有者，则保留历史关系，并让 child 打开失败；当前具体 Pi 句柄承诺提供输入，不能把它当作只读句柄。产品历史仍然可读。先补全 Pi 适配器的恢复路径，再让桌面依赖它。

结果报告继续由 Pi 扩展或 Durable 原生 reporter 机制负责。投影器绝不向父会话补发完成结果。直接向 Durable child 输入不会创建 reporter。用户停止父会话后，Pi 抑制自动唤醒父会话，这是接入 Durable 报告时需要保留的 Cherry 政策，并非上游示例已经保证的行为。

后续 spawn/stop 层再暴露工具与宿主共用的所有者方法。它必须区分 child 创建和首条输入接纳，并在接纳失败或未知时保留已创建 child 的身份。Stop 必须明确是否影响父会话、child 当前工作或后台后代，以及是否允许继续输入。本轮接入不需要因此增加公共强制 spawn/stop 接口。

#### 边界二：继续输入必须关联原生证据

对于消息承载的输入，Main 复用新用户消息 ID 作为 `InputId`，捕获指向 root 或 child 的不可变 `InputDraft`。公共契约不要求其他调用方拥有产品消息。派发前保存消息与目标关联；即使调用方停止等待，Main 仍收集结果。编辑或明确再次运行创建新身份。接纳、放置、回答归属和终态继续作为原生证据，由连接和投影消费。

| Cherry 需要的证据 | Pi 实现门槛 | Durable 实现门槛 |
| --- | --- | --- |
| 接纳 | 保留 preflight 与所有者控制器回执，包括本地处理的命令和迟到确认。 | 按需将消息与已捕获目标、稳定去重键及已确认原生 Submission 身份关联。 |
| 放置与输出归属 | 让输入关联贯穿钩子、原生队列、历史插入和 child 续接。不按文本或排队位置匹配。 | 对账原生 submission 放置和 run 的输入集合；多个输入可以共同产生一个回答。 |
| 产品终态 | 把原生完成、错误、中止或截断关联到受影响的输入集合。仅会话 settled 或 assistant item complete 不足以证明。 | 映射原生 done/unanswered/abort 证据，不把接纳或前台空闲当作成功完成。 |
| 不确定尝试的恢复 | 没有持久去重就不自动重试；丢失关联时保留未知。 | 在原生去重规则下查询并使用原始不可变草稿；查询失败不能撤销已知接纳。 |

未打补丁的 Pi 1.3.0 `PromptOptions` 没有调用方关联 token，steering/follow-up 的内部记录使用文本。P0 的第一部分现已在原生层增加调用方关联，贯穿输入变换、队列、历史放置和由所有者管理的 child 续接。Cherry 通过固定版本的依赖补丁携带这项变更，关联的 Pi 工作区保留源码及回归测试；它尚不是上游发布版本。[证据记录](../testing/2026-10-17-agent-harness-evidence.md#p0-input-correlation-check--2026-10-19)列出验证及限制。token 不修改 transcript 内容，不提供去重，也不会自行跨重开保留。

P0 现在已有包级终态和多输入归属证据。Pi 补丁在原生请求准备时保存尚未回答且已放置的输入集合，每个正常回复对应的输入批次在最终原生收束前都只是候选结果。运行后的续接会恢复最新候选回复的输入批次；独立排队的 follow-up 保留各自的回答关联。只有重试、恢复和 `agent_before_settle` 全部结束，`input_settled` 才发布实际终态响应 entry。续接失败不能保留候选成功结果；排队或稍后才放置的输入不能继承较早的响应。Pi 强类型 `input-settled` 事件保留原生 entry ID、输入 ID、停止原因和中止证据。这是原生响应归属，不证明任务语义上成功，也不证明任意上下文钩子处理后逐字消费了输入。桌面路径仍需满足 P1–P4 的接入门槛。

公共层仅增加可选的 `InputState.response: ItemRef`：多个输入可以共享同一个终态响应，无需创造执行 ID，也无需给 assistant 回答指定单个 `MessageItem.inputId`。Pi 提供原生输入集合证据，Durable 提供各 submission 的回答 entry。该引用遵循 current-view 身份与覆盖规则，不是通用持久历史键。正常最终回答映射为 `completed`，错误为 `failed`，中断为 `aborted`，截断或没有最终回答为 `unanswered`。Durable 原生 `done` 也包含截断／仅工具调用的回答，因此适配器读取实际回答后才声明成功。证据缺失时不设置 outcome。已处理命令可能失败而不产生 assistant 回答；迟到回执必须保留已确认终态。只有观察到原生终态证据并持久化对应投影后，才结束产品投递。

`whenBusy` 仍只表达输入接纳政策。不唤醒通知、回答交互和修改模型/配置属于独立的所有者操作，不能都编码成另一种 `steer`。本方案不增加通用交互或工具接口。

#### 边界三：Main 按 Thread 独立投影

##### P3 起点与所有权

P3 先用 Pi 验证后续 Durable 和 Claude Code 适配器共用的宿主路径。现有 [ThreadProjection](../../../../src/main/ai/agentSession/ThreadProjection.ts) 是只支持追加的 UI chunk 转换器：它把快照中的所有 Item 标为已结束，忽略删除/替换，并拒绝正文前缀变化。它尚不是这里定义的当前视图 reducer。Pi child 观察现已把 child 内容路由到独立投影；现有 root 转换器和小型任务卡片元数据继续使用各自的既有路径。

P3-A 核心现已落在 [ThreadMessageProjection](../../../../src/main/ai/agentSession/ThreadMessageProjection.ts)。每个实例接收一个 Thread 的观察，提供已提交的 `CherryUIMessage` 基线，并发布变化的消息、删除项、顺序和状态。它串行处理更新与 observation 替换，隔离退役回调，复用逐消息 SDK reader，并在订阅者失败时仅移除该订阅者，不停止原生工作。关闭投影会停止其 observation 和 reader，不释放原生句柄或中断执行。消息 ID 仍是该 Thread 内的来源身份；产品归档 ID 与持久映射属于 P3-B。Pi 桌面 child 渲染现已围绕该 reducer 补齐 P3-B/C 的所有权、持久化与路由；root 已共享下文的桌面交付契约；Claude Code 原生 flow 的迁移仍单独处理。

旧 flow 已通过 shared cache 推送并节流。Child 内容放在父消息 parts 内；后台累积和发布覆盖整条父消息；持续输出、恢复和收尾依赖父消息生命周期。这些是宿主的所有权组织方式，不是 AI SDK 的要求。完整复制有成本，但这里尚无测量证明它是主要瓶颈。P3 调整所有权与更新粒度，并对照既有 flow 验证性能。

[#20389](https://github.com/CherryHQ/cherry-studio/issues/20389) 记录了从已保存父 parts 重建时丢失流身份的问题；[#22482](https://github.com/CherryHQ/cherry-studio/issues/22482) 记录了 reader 失败后继续 enqueue，但没有证明其初始原因相同。P3 移除 child 对父消息 accumulator 的依赖，并单独验证失败恢复。

在已配置 Runtime 内，为每个 `(backendId, threadId)` 设置一个宿主投影所有者。它持有适配器句柄、观察、当前视图、来源到产品 Item 的映射，以及待持久化写入，归既有 Main 生命周期所有者管理。Renderer 窗口订阅该视图；打开第二个窗口不创建竞争的原生投影或持久化写入者。Root 和 child 使用相同归并规则，各自保留捕获的归档目标。

```text
Parent Thread observation -> parent projection -> parent display
          Subagent link ----------------------> child display link
Child Thread observation  -> child projection  -> child panel / tool card
                            |
                            +-> child context's product messages
```

Child 内容归与其上下文关联的独立产品归档，具有自己的消息身份和消息树根。父工具卡片保存关系和展示入口，不再作为 child 唯一的持久存储位置。父回合结束、移除其实时 assistant accumulator，以及关闭父视图都不能停止 child 观察。`toolCallId` 只保留启动/续接来源，不作为 child 身份。UI lane 是 Cherry 根据关联派生出的视图分组，不是 harness 执行身份。后台 shell 输出也不自动等同于 child Thread。

没有 `child` 的关系保留为可读的关系/结果卡片。可访问的 child 单独打开，只有新取得的访问和产品授权允许时才开放输入。历史关系、前台 idle 和观察到完整消息都不能授予控制权限，也不能证明任务成功。续接输入仍经过边界一的原生所有者；投影器从不发起 prompt、重试输入或向父级报告完成。

##### 将 observation 归并为状态

Main reducer 消费 `ObservationPayload`，产出变化的 Item/关系以及来源的当前视图，不调用原生控制或写数据库。内容随后映射为统一的产品消息模型。现有公共字段足以承担本阶段，不增加强制 replay cursor、lane 或 history API。

普通聊天、root agent 和 child agent 共用 [CherryUIMessage 与 CherryMessagePart](../../../../src/shared/data/types/message.ts) 表达、持久化和渲染产品内容。Runtime 的 `ContentItem` 与 Thread 关系描述来源事实，不引入第二套 UI 消息结构。复用既有流管理和生命周期基础设施；P3 不要求退役 `AiStreamManager` 或另建平行的流管理器。

每条消息的实时 `UIMessageChunk` 累积继续复用 `readUIMessageStream`，包括能表达为合法 chunk 的 observation 更新。它支持增量更新并连续输出消息快照；固定依赖版本在输出时复制消息。这不要求全量广播父消息或全量写库。一个 Thread 可以包含多条消息，不能把整个 Thread 变成不断增长的单条消息 accumulator。

同一个 Main 所有者协调实时 reader 输出与快照/历史替换，共同更新统一消息状态。已保存 parts 不包含 reader 活跃 part 身份的 checkpoint。替换或恢复时，先隔离旧 reader，再应用新基线并建立合法的续接序列；不能让迟到快照覆盖恢复状态，也不能向缺失起始帧的 reader 投递 delta。窗口重新附着时订阅既有 Main 视图，不重建该 reader。这一协调补充 SDK parser，不重新实现它的 token 累积。

| Observation | 当前视图规则 | 归档与控制边界 |
| --- | --- | --- |
| 初始或替换 `snapshot` | 仅替换该来源视图。遵循各 Item 的 `completeness`，partial Item 仍可更新，保留声明的 coverage。 | 不把快照追加成新 transcript、不删除旧消息，也不把所有 Item 标为结束。 |
| `item.upsert` | 替换该 Item 的累积值，包括变短/改写的文本与未完整的工具参数。相同更新保持幂等。 | 更新已建立的产品映射，不逐 token 建行、不按文本去重。多个内容 Item 仅凭有证据的分组映射到同一消息。 |
| `replaces` / `item.remove` | 按来源范围内的身份从当前视图移除指定 Item，替换与插入一并应用。 | 被替换的 preview 可以转交已证明的映射；单独删除 Item 不删除历史行，也不合并无关的已完成消息。 |
| `input.changed` / `activity.changed` | 输入证据、前台活动与内容独立更新。 | 视图重置仍保留原生证据，不把回执或终态复制到输入行。Idle 或内容完整不结算输入；终态提交仍需响应关联和持久化屏障。 |
| `subagent.upsert` / 快照关系 | 更新父级范围内的关系并发现可访问 child，不把其内容混进父视图。 | 当前列表省略或为空，不删除已保存关系、不终止 child，也不撤销所有历史入口。 |
| `gap` | 标记不连续。映射丢失后，先等待替换基线，再通过新映射应用变化。 | 保留已存历史并启动对账，不能静默把新身份拼接到旧流。 |
| `diagnostic` / `closed` | 记录诊断或观察不可用，保留最后可读视图。 | 观察失败不等于原生任务失败，也不允许重新提交。尽力交付的 `closed` 回调不等于 flush 确认。 |

按捕获的 Thread 验证 Item 和关系范围。Sink/reducer 失败时移除失败消费者、记录有界诊断，并允许显式恢复观察；不能继续向不可用 reader enqueue，也不能使另一 Thread 的投影失败。重新附着不会创建另一轮执行。

##### 区分当前视图交付与产品历史持久化

Sink 及时归并帧并调度合并写入，不在每次回调中等待数据库/IPC。已映射 Item 的待写累积值只保留最新版本，同时保留已接纳的身份变更和终态证据，直到对应写入完成。限制待处理工作量，归档失败时明确报错，不另建无界事件队列。这能降低压力，但不会让 `ThreadFeed` 无损：同步突发仍可能在消费者执行前超过待交付帧上限。

P3 有两项恢复责任：替换快照让 UI 跟上当前状态，原生证据负责把已提交内容对账到产品归档。Pi 提供强类型 `handle.pi.archive()` facet，包含原生 entry ID 和由原生消息身份证明的实时别名；在 `subagent-origin` 边界排除继承的父上下文。`PiRuntimeConnection` 读取该 facet，向 `ChildThreadProjection` 注入已提交的 `ContentItem` 数据。宿主投影消费公共 `ThreadHandle` 观察，不导入 Pi 类型，也不派发 child 输入。不新增必选的公共 Runtime 历史接口。不解析 `live:*` ID、不匹配文本/位置，也不穿透私有 session 字段；其他适配器必须提供各自的证据。

只在首次附着、gap/映射重置、终态收束或重开时，对账已绑定 child 及其可证明的历史范围。这不是定时轮询 transcript，也不是批量导入全部原生分支。原生历史读取与观察更新需要捕获原生边界并串行合并，避免并发完成被跳过或导入两次。只有原生关联证明时才复用已存产品 ID。映射未知时保留归档，并带可见断点展示新视图，不静默宣称历史完整。

已知产品映射、重开所需的原生 entry 关联，以及影响后续历史读取的断点，都是 Main 拥有的持久事实。来源 epoch、宿主 revision 和临时 preview key 保留为私有交付状态，不作为永久历史 ID。压缩可以改变当前视图，但不删除产品历史。最终原生 entry 可以替换已证明属于它的 partial 投影；不分别归档每次 token 修订。进程崩溃前，原生存储与 Cherry 都未提交的 partial 输出不保证可恢复。

保存最终响应内容和产品映射后，才依据原生终态证据宣告产品投递完成。DB 失败时保留待写投影供有界重试/显式恢复，产品终态提交保持未完成；绝不重复模型/工具操作。原生结果报告仍由 harness 负责，不等待宿主再生成一份报告。Durable 和 Claude Code 必须为同一归档边界提供各自的证据，不能复制 Pi entry 语义。

##### 附着、持久化与生命周期屏障

调用 `observe` 前捕获 Thread、归档目标和订阅替换标记：sink 可能早于注册返回执行。每个 Thread 仅保留一个串行写入者。替换观察时先封闭入口、调用 `stop`，等待已经进入的消费者和已接纳写入在其捕获目标上完成，再发布新来源映射。仅 `stop()` 不会排空异步 sink。旧标记的迟到回调不能改变新视图；排空失败时不能宣布交接成功，也不能启动竞争写入者。

Renderer 附着时，Main 发送统一消息视图与宿主 revision，随后仅发送受影响的消息或 part 及有序 revision。在同一串行操作中捕获附着边界并注册后续交付。按 revision 忽略重复/过期交付；缺失 revision 时请求替换视图。这些传输 revision 不进入 `agent-runtime`，也不是归档提交回执。未变更的 child/父视图保持稳定引用；普通 child 更新既不发布完整父 parts，也不通过 DataApi 刷新整个会话。DataApi 继续读取已保存历史，IpcApi 承担实时观察和控制。

同一已映射 part 的文本被证明只是追加时，宿主传输仅发送新增文本及其目标和 revision。前缀变化、part 重排或身份替换时，改为替换受影响的消息/part。交付补丁更新同一份 `CherryUIMessage` 状态；它们是传输表示，不是另一套消息模型或第二个 token parser。不能只因 child 已独立于父级，就在普通长输出期间反复序列化整份累积 child transcript。

Partial 按批更新同一产品行；内容收束、观察替换和协调关闭时 flush，但不把内容完整等同于输入成功。重连时恢复已存归档和有证据的实时映射，不把历史文本重放进 chunk parser。父工具卡片和 child 面板消费同一 child 投影并复用既有共享消息组件，不各自持有 parser 或持久化写入者。

最终原生历史对账需要可读边界。Pi 的强类型 `archive()` 在原生 shutdown 后仍可读取，直到对应访问被 release；命令和输入访问已经封闭。Connection 先停止原生执行，再 flush 已提交 child 内容及产品映射，最后释放句柄。Flush 失败仍保持未解决，可重试而不重复原生 shutdown。这不保证强制结束进程后的 token 恢复，也不自动适用于 Durable/Claude Code；每个适配器必须证明交接，不能使用可能启动调度的原生 wait。

| 产品动作 | 宿主行为 |
| --- | --- |
| 窗口关闭或切换选择 | 移除该订阅者；继续保留活跃工作与持久化需要的 Main 观察。 |
| 父会话结束，child 继续 | 独立于父消息，继续持有 child 投影和原生所有者。 |
| 用户停止生成 | 封闭相关宿主投递，请求文档约定范围的原生中断，并跟踪结果；不能用 `release` 替代，也不宣称所有队列已清空。 |
| 最后一个视图释放 | 移除该订阅者。首版 Main observer 跟随 Runtime 所有者保留；仅前台 idle 不能证明之后不会发生自主 child 工作。 |
| 备份/恢复持有写入屏障 | 拒绝新 child 输入并等待已接纳的提交，随后等待自有原生工作和归档写入结束。输入回执不代表写入完成；超时或 flush 失败必须阻止快照。 |
| 应用退出或执行环境退役 | 封闭接纳、收集进行中的回执，在原生关闭期间保留观察，对账最终持久内容，并在关闭数据库前排空/封闭投影写入。缺失终态回调或 flush 失败不能算作已确认的干净完成。 |

首轮 Pi 接入把 Runtime 作用域限定为一个产品会话的原生 root 及其自有 child 树，全部句柄由该所有者管理。Durable 作用域遵循其独占原生 storage/Harness，其中可以有多个 conversation。不能把旧的逐消息、逐连接 idle TTL 套到任一所有者内部的单个会话上。首版保留已配置所有者及已经打开的 Main observation，直到明确退役或应用退出；内存增长是已知限制。释放空闲观察或逐 Thread 驱逐需要有证据的原生重新发现/恢复路径，以及单独验证。

##### Root 与 child 共用桌面观察协议

Child 所有权独立，并不要求专用的交付协议。Root 与 child 现在共用 `ai.projection.attach/detach/changed` 和 Renderer 投影 store，同时保留独立的投影实例、原生所有者和归档目标。这改变桌面观察路径，不改变公共 Harness 接口或原生 root 转换器。整个 Spec 仍保持 proposed，等待更广泛的验收门槛。

Root 已有可复用的生产端：[pipeStreamLoop](../../../../src/main/ai/streamManager/pipeStreamLoop.ts) 用 `readUIMessageStream` 累积消息，[AiStreamManager](../../../../src/main/ai/streamManager/AiStreamManager.ts) 通过 `onAccumulatedSnapshot` 接收快照。直接从这个边界发布，不再创建 reader。Child 所有者在 `ThreadMessageProjection` 和归档对账之后发布已映射的消息；不把消息转回 chunk 让 Renderer 再解析一次。

```text
AiStreamManager snapshots -----> root view publisher --+
ChildThreadProjection messages -> child view publisher -+-> shared projection IPC
                                                         -> Renderer projection store
                                                         -> existing message views
```

| 边界 | 具体改动 |
| --- | --- |
| 共享契约 | 快照、补丁、排序与 revision 应用逻辑位于 [messageProjection.ts](../../../../src/shared/ai/messageProjection.ts)。保留 `CherryUIMessage`；所有者各自的活动、可用性和终态事实使用强类型状态传递，不从内容推导。 |
| Main 发布 | 共享差异计算、批处理和订阅交付。Child 原生映射/对账及归档写入留在 `ChildThreadProjection`；root 执行与终态持久化留在 `AiStreamManager` 及其 listener。每个视图捕获自己的所有者和目标。 |
| IPC | 使用 `ai.projection.*` 下统一的 attach/detach/changed 操作。按所有者权限解析既有 root/child 地址；`toolCallId` 仅为 child 查找入参。订阅身份是临时交付状态，不新增持久关系。输入、审批和中断仍通过所有者路由命令。 |
| Renderer | 共享订阅 store 与补丁 reducer。通过 `useAgentChildProjection` 读子会话投影，通过 `useStreamCommands` 读 topic 投影；保留引用稳定性、批量通知和终态到 DB 的交接。两个视图不能创建两套原生 reader 或 writer。 |

基线只在其声明的范围内完整：root 实时 overlay 不替换 topic 的已存历史，child 视图不包含父级或兄弟。Root 路由保留捕获的 topic、执行 attempt 和消息 anchor，覆盖多模型并发及续接。仅复用 model/execution ID，不能把迟到更新路由到新 attempt。所有者状态与其内容必须在一致的 revision 边界交付；观察到 idle、不可用或脱离状态，都不能证明输入成功完成。

沿用上方附着与持久化屏障，并遵守以下传输约束：

1. 先监听再附着，有界缓冲提前到达的更新，安装基线后应用尚未覆盖的更新。用订阅身份隔离迟到的附着结果和回调。Main 在同一串行操作中捕获基线并注册后续交付。
2. 合并更新后，为实际发布批次分配连续 revision。忽略已覆盖 revision，只应用下一个 revision。Gap、无效补丁或溢出时获取新基线。现有订阅期间不替换发布者：root 发布者在被观察时保留；child 关闭时先发布不可用状态，再释放交付。重新打开时以新订阅身份和基线附着到当前所有者，隔离旧 revision 域。已关闭原生所有者的自动重绑定不在本次传输改动范围内。
3. 发布终态前先 flush 已接纳内容，保留 root 先持久化再通知的屏障。终态附着包含最终基线，不能在缓冲内容尚未得到表达时先关闭。写入失败时保留可读视图，交付保持未解决；detach 不中断原生工作。
4. 限制待交付工作量，订阅者跟不上时替换基线，绝不静默丢弃已编号批次。当前视图恢复不需要 TCP 式确认/重传日志或新归档表。既有 chunk sequence 不能替代 revision，因为 chunk 合并和拆分不会产生连续的交付批次。

先在 [#22413](https://github.com/CherryHQ/cherry-studio/pull/22413) 修复既有 replay/终态交接，覆盖终态附着响应，以及 replay buffer 已不覆盖排队 live chunk 的场景。共享投影交付不能修复仍使用旧路径的消费者。这项迁移放到 P3 child PR 之上的聚焦后续 PR，覆盖 AC17–AC18；仅给 child API 改名不算完成。

两个真实生产端及其桌面消费者已使用共享路径。[MessageProjectionService](../../../../src/renderer/services/aiTransport/MessageProjectionService.ts) 消费 Main 快照；[useChatWithHistory](../../../../src/renderer/hooks/useChatWithHistory.ts)、快捷助手和划词窗口通过 [useStreamCommands](../../../../src/renderer/hooks/useStreamCommands.ts) 处理输入、停止和错误。旧 `IpcChatTransport`、`TopicStreamSubscription`、child 专用观察路由及 Renderer 重复 reader 已移除。保留 Main SDK 累积和仍有消费者的原始 listener。Claude Code 原生适配器迁移和 Durable 宿主接入仍是独立工作。

本地实现验证覆盖发布 revision、基线/live 重叠、重复交付、gap 与溢出恢复、旧订阅隔离、共享租约、父子隔离、模型重试隔离、终态内容、宿主审批决定及持久化成功/失败屏障，也覆盖四个桌面消费者组件。新隔离 Electron 实例使用 Claude Sonnet 4.5 验证了普通对话（185 次更新、181 次追加）、Pi root 与父结束后的同一 child 续接（74 次 child 更新、70 次追加）、快捷助手、划词窗口、已保存历史刷新，以及停止后再次发送。这些观察验证交付行为，不构成比较性能结论。两条旧 `subagentWake` 测试在干净的 P3 父分支检出中也失败，单独保留为已知问题。P3 续接顺序、崩溃/恢复和比较性能门槛仍未关闭。

#### 边界四：保存产品关联，恢复原生状态

##### 存储决策与范围

P1 使用 `DbService` 保存 Cherry 的上下文关联及消息上的两个输入身份，不新增 `agent_session_input` 或通用宿主输入日志。Pi 保留原生 session 文件；Pi Durable 使用独立文件中的原生 SQLite 存储。各 harness 拥有自己的序列化、提交和恢复语义，Cherry 负责位置、生命周期与产品关联。这些是 Main 私有的宿主记录，不增加公共 `agent-runtime` 接口。

当前[消息 schema](../../../../src/main/data/db/schemas/agentSessionMessage.ts)已经保存展示内容、搜索文本、运行时 resume token 和跨会话投递字段。[会话 schema](../../../../src/main/data/db/schemas/agentSession.ts)尚无显式原生上下文关联。旧 Pi loader在 token 没有已落盘文件时可能初始化会话。P1 在保留既有历史的同时建立明确关联；已迁移上下文采用严格打开。

| 数据 | 权威所有者 | 物理存储与消费者 |
| --- | --- | --- |
| 模型历史、分支、压缩、原生队列／task／reporter 状态 | Harness | Pi `SessionManager` 文件或一个原生 Durable store，由原生执行与恢复读取。 |
| Backend 位置、产品／原生上下文关联及必要输入身份 | Cherry Main | `DbService` 中的 backend/context 记录，以及既有用户消息上的 Main 私有元数据。由运行协调与恢复读取。 |
| 产品可见消息、搜索、用量与展示元数据 | Cherry 消息服务 | 原生接入期间保留 `agent_session_message`，另行迁移产品模型以复用既有 `topic`/`message` 树语义。由 Renderer 和产品查询读取。 |
| 流式片段、观察 revision 与当前 Item 映射 | Main 投影所有者 | 保留在内存，将合并后的更新写回同一展示行；不作为原生事件归档。 |

部分文本同时存在于原生历史与展示消息中，因为二者的保留规则和消费者不同。原生压缩或分支不能删除产品归档；产品编辑也不能静默改写模型的原生上下文。不再保存第三份完整 transcript，不把 Durable entry/submission/task/commit 镜像到 Cherry 表。保持已提交消息版本稳定，不强制向独立输入记录复制正文。未来若有重试消费者需要保留消息无法重现的变换后载荷，应为该路径单独论证私有载荷快照，不能据此要求每条输入都存一份。

更换 harness 或显式切换上下文时，用选中分支的产品消息构建有预算的参考历史，初始化新原生线程。Cherry 存储原生绑定和输入关联。[智能体会话 Timeline Spec](../../implemented/architecture/2026-11-19-agent-session-timeline-and-context-transfer.md) 负责切换、旧运行时释放和原生历史保留规则，并允许每个会话有多个根绑定。

```mermaid
flowchart LR
    Host["Main runtime coordinator"]
    Adapter["Pi / Durable adapter"]
    Native[("Native session files / Durable SQLite")]
    Projection["Main thread projection"]
    subgraph CherryDB["Cherry SQLite / DbService"]
        Records["Backend and native associations"]
        Messages["Product messages + private input identities"]
    end
    Host --> Records
    Host --> Adapter
    Adapter --> Native
    Adapter --> Projection
    Projection --> Records
    Projection --> Messages
```

##### 复用产品消息树

既有[消息树](../../../../docs/dev/references/chat/message-tree.md)使用 `topic`、`message.parentId` 和 `topic.activeNodeId` 表达消息前序、编辑／重发和分支选择，普通聊天也沿选中路径构造模型历史。产品结构优先复用这套模型，不再建立第二棵 context 树。`agent_session_message` 现保留独立物理表，同时采用这套树语义：单个隐藏根、`parentId` 和 `agent_session.activeNodeId`。这不代表桌面执行已切换到公共 Runtime。

| 关系 | 所有者与表达方式 |
| --- | --- |
| 消息续接与对话的备选分支 | 产品消息树及其既有分支选择。 |
| 产品位置到原生执行位置 | 包含 backend、原生 session／Thread 身份及必要 checkpoint 的绑定。 |
| 父 agent 到派生的 child | 独立的派生关系、原生所有权，以及访问允许时的输入目标；普通消息 `parentId` 不表达这些语义。 |

产品分支不必对应独立的原生 session：Pi 的 `SessionManager.branch()` 可以在同一 session 内分支。`Context` 只表达原生关联，不再承担第二套消息容器或分支层级。P2 接入前优先评估会话或分支锚点上的绑定，有具体投影消费者证明必要后才增加逐消息 `contextId`。由选中的产品分支解析原生目标，不通过 `rootContextId` 再维护一套分支选择。绑定用于定位原生状态，不负责从产品消息重建原生状态。

Child 内容可以复用消息存储和树形渲染，但界面上嵌套到父消息下，不代表它独立的历史、工具、生命周期或输入目标属于父 agent 的普通对话路径。继续输入前保留独立的 spawn 关系与原生所有者。P1 不要求 `agent_session_message.contextId` 或 `agent_session.rootContextId`；先明确绑定位置和迁移方案，再定稿这些字段。

##### 当前产品模型与迁移边界

以下盘点来自源码检查，不表示接入已完成：

| 关注点 | 当前普通聊天 | 当前 Agent 路径 | 拟议边界 |
| --- | --- | --- | --- |
| 容器与导航 | `topic` 拥有 assistant 选择、名称、排序、活跃时间、回收站及 `activeNodeId`。 | `agent_session` 混合了会话元数据、agent/workspace 绑定、计划复用及 `conversation`/`background` 分类。 | Runtime 切换期间保留既有 ID 和导航所有者。显式用户会话成员关系由 [#20635](https://github.com/CherryHQ/cherry-studio/issues/20635) 拆分；能够访问 Runtime 不代表应进入侧栏。 |
| 消息结构 | `message.parentId`、单个虚拟根、兄弟分组和选中路径查询。 | `agent_session_message.parentId` 和隐藏根定义前序，`agent_session.activeNodeId` 选择路径；追加迁移按 `(createdAt, id)` 串联未改动的平铺记录；启动 Seeder 仅回填遗留投递回复锚点。 | Agent 归档复用消息树契约，不以原生 context 代替消息节点。 |
| 编辑与 fork | 产品树操作选择或创建替代路径。 | [编辑](../../../../src/main/data/services/AgentSessionMessageService.ts)在发布原生 fork 后创建并选中兄弟输入，保留旧尾部；[fork](../../../../src/main/ai/agentSession/fork/AgentSessionForkOperations.ts)发布另一个产品会话并复制前缀。 | 已确认的目标行为是保留旧分支并选中编辑后的分支，随相应 UI/action 改动一起交付。“fork 为新会话”仍是另一项操作。 |
| 原生位置 | 普通聊天根据选中路径组装模型历史。 | 消息保留原生来源；`agent_session_context` 将根/分支锚点关联到原生身份和 fork checkpoint 映射。 | 持久化经过验证的原生绑定，保留历史 checkpoint；不能从选中的展示路径重建 harness。 |
| 可信产品状态 | 共享消息内容、snapshot、用量及附件。 | 另有 Main 写入的 `delivery*` 状态和原生 checkpoint 证据。 | 保留 Main 独占写入和跨会话投递语义；共享消息编辑不能接受这些字段。 |
| 依赖记录 | 聊天附件引用及 topic 导航/搜索。 | [Agent 附件引用](../../../../src/main/data/db/schemas/fileRelations.ts)、用量 `messageKind`、session 收藏、task/channel 绑定和保存的路由。 | 合表需要迁移所有消费者；内容列看起来相同不代表所有权可以互换。 |

建议首先共用树语义和既有[消息 UI 契约](../../../../src/renderer/components/chat/messages/README.md)，保留两套物理归档表及其所属服务。Agent 读写仍经 Agent API，共享组件不调用 Home topic mutation。只提取两个服务都有实际消费者的树操作。这样每份归档保持唯一内容写入者，原生接入也不依赖导航/表重构。

物理合并到 `topic`/`message` 是独立的迁移决策。给每个执行创建 topic，会混淆后台或 child 历史与用户会话成员关系。该决策必须明确隐藏归档、原生 checkpoint 和投递状态的所有者，以及 session 路由、收藏、附件外键的处理。#20635 初期指定一对一会话成员关系；本方案不将该 issue 隐式扩展为多对多会话模型。

##### 已确认的编辑与分支行为

用户已确认：编辑并重发时保留旧分支，并切换到新分支。桌面 driver 现已实现这一行为，并通过公共 Runtime 执行 Pi 根会话；独立 child 投影仍是后续工作。

```text
root
└── U1 → A1
    ├── U2  → A2       (retained)
    └── U2' → A2'      (selected)
```

编辑后的输入使用新的消息 ID 和逻辑输入 ID，与原输入拥有相同前序节点。产品树共享公共前缀，不改写既有消息、输入事实或原生绑定。原生 fork 从被编辑输入之前的已验证边界开始，不能从旧回答之后开始。新分支获得独立绑定。显式 fork 到另一个产品会话仍复制前缀，使用新的产品 ID 和原生 checkpoint 映射。

编辑首条输入时前缀为空，先记录预期原生身份，在派发时使用该操作已验证的配置按需创建新 Pi 上下文，不要求不存在的输入前 checkpoint。这是创建新分支的操作，不是对缺失上下文的降级重建。前缀非空而 checkpoint 缺失时仍拒绝执行，展示文本不能替代 checkpoint。

原生结果验证通过且来源版本仍匹配后，才发布新分支与选中状态。发布前失败，保留旧选中状态和历史。发布后提交被拒绝或结果未知，新分支仍展示真实状态；不能删除该分支、恢复旧尾部或自动重发。在另行定义如何安全中断或 fork 之前，保留当前禁止编辑尚有未结束工作的来源这一限制。打开或选中保留的分支，不会重新提交其输入。

##### 最小宿主模型与分支路由

下图表示逻辑关系，不代表新增七张表。“归档”指既有产品所有的消息存储；Agent 初期保留 `agent_session_message`。

```mermaid
flowchart LR
    Membership["User conversation membership"] --> Archive["Product message tree"]
    View["Selected message / activeNodeId"] --> Archive
    Archive --> Anchor["Root or branch anchor"]
    Anchor --> Binding["Verified native binding + fork checkpoints"]
    Binding --> Thread["Thread: backendId + native id"]
    Input["Message-owned input identities"] --> Binding
    Parent["Parent native context"] --> Relation["Subagent ownership relationship"]
    Relation --> Child["Optional addressable child context"]
    Child --> ChildArchive["Independent child archive"]
```

| 事实 | 拟议位置与约束 | 所需消费者 |
| --- | --- | --- |
| 产品所有者与选中路径 | 既有容器加产品 `activeNodeId`；Agent 按相同虚拟根及父节点规则支持树结构。选择状态不是执行游标。 | 历史、分支导航和输入框。 |
| 消息祖先关系 | 产品 `parentId`，校验相同所有者、单根及无环。表示展示路径，不证明模型消费了所有祖先。 | 既有消息树视图和分支操作。 |
| 原生存储身份 | 既有提案中的 `agent_runtime_backend` 和已验证原生 Thread 身份。 | 严格打开、所有权、备份与清理。 |
| 分支到原生的绑定 | 既有提案中的 context 记录将产品根或分支锚点关联到原生 Thread。已确认绑定保持原生身份不变；另一个原生上下文使用另一个绑定。 | 解析新输入目标，无需查询全局“最新 token”。 |
| 已发布执行位置 | Main 记录与已确认原生进度对应的产品末端，并在支持的边界保留 opaque checkpoint。它与用户选中节点分开。 | 判断继续原生末端还是 fork；隔离其他分支的迟到投影。 |
| 逻辑输入 | 复用用户消息 ID 和保留的已提交内容。两个 Main 私有字段保留已捕获 context 和有证据的原生输入身份，不另建消息容器。 | Busy 提交、迟到确认、恢复及多输入/单响应归属。 |
| Child 关系 | 父作用域下的 subagent 身份、原生所有者、可选 child 上下文及归档。 | 独立观察和经过所有者校验的继续输入；浏览历史不授予控制权。 |

Main 从操作开始时明确捕获的产品所有者和锚点解析输入，不在稍后重新读取 `activeNodeId` 决定目标。找到该路径上已发布的绑定，验证所有权及 checkpoint 兼容性，并对账待确认的原生事实。所选位置是绑定的可写末端时直接提交；位于历史位置时先准备原生 fork，再发布可写分支。Checkpoint 缺失或操作仍不确定时，历史保持可读并拒绝该执行操作，不能通过重放展示消息补齐。

P1/P2 保留稀疏锚点绑定与 fork checkpoint；分支末端由现有产品消息树负责，无需给每条展示行添加 `contextId`。Checkpoint 是可恢复位置，不证明新 fork 上下文最初生成了所复制的前缀。保留明确的 fork 映射，不改写历史作者归属。

初版可写分支优先经既有 checkpoint/发布所有者创建独立原生 fork。Pi 能在同一 session 中切换分支，但多个同时活跃的产品分支共享可变原生 leaf，需要当前适配器未暴露的额外协调。浏览分支绝不切换该原生 leaf。多个输入可能共用一个响应，因此输入到响应的关联与消息树的单父边分开。

##### UI 操作到 Main 与 harness 的映射

当前 Agent 发送/编辑接线位于 [useAgentChatRuntimeState](../../../../src/renderer/pages/agents/useAgentChatRuntimeState.ts)、[AgentChatContextProvider](../../../../src/main/ai/streamManager/context/AgentChatContextProvider.ts)和 [AI IPC handlers](../../../../src/main/ipc/handlers/ai.ts)。下表为目标映射：DataApi 负责已存产品数据的读写，生命周期/原生命令经 Main 协调；Renderer 提供产品 ID 与意图，不提供原始原生定位信息。

| UI 操作 | 产品/Main 操作 | Harness 操作与边界 |
| --- | --- | --- |
| 创建空会话 | 创建/复用产品占位会话及 workspace 关联。 | 可到首次输入时才创建原生上下文，不为展示空会话预先创建文件。 |
| 打开会话或窗口重连 | 读取选中分支的归档页并订阅 Main 的 Timeline，空闲时也能收到后续变化。 | 浏览触发的原生打开和调度器恢复次数均为零。原生状态缺失时历史仍可读。详见[打开归档与启动执行](../../implemented/architecture/2026-11-19-agent-session-timeline-and-context-transfer.md#opening-an-archive-and-starting-work)。 |
| 选择其他分支或历史节点 | 更新产品选择并加载该路径。 | 不修改原生状态。窗口切换后，活跃来源仍写入已捕获的分支。 |
| 在当前原生末端发送 | 持久化用户消息及已捕获的输入 context；原生派发前捕获目标/锚点。 | 按支持的策略调用 `handle.input.submit`，回执与完成分别消费。 |
| Busy 时发送 | 保持已捕获目标及所选、受支持的 `whenBusy` 策略。排队草稿不能跟随之后的分支切换。 | 原生接纳决定 reject/steer/follow-up；钩子和命令保留前文处理边界，不模拟原子 idle 接纳。 |
| 编辑并重发，或从历史继续 | 验证来源版本/checkpoint，准备原生分支，然后发布新分支/绑定及输入。保留旧路径并选中新路径。 | 强类型原生 fork，或在空根显式 create，之后再提交；不支持的历史操作保持不可用，普通历史选择不能触发它。 |
| Fork 为新会话 | 复用既有文件/checkpoint 协调发布及 workspace 政策，创建独立产品成员关系并复制前缀。 | 原生 fork，不能另行 `create` 后填入 UI 文本。来源继续拥有自己的执行。 |
| 重新生成历史回答 | 视为从已验证边界创建显式分支，适用时创建新逻辑输入。 | 不承诺通用“重跑回答”；只有适配器和产品操作定义了准确重放边界时才开放。 |
| 停止可见执行 | 解析已捕获执行目标，区分宿主待派发输入与原生已接纳工作，报告真实停止范围。 | 可选 `interrupt`，不等于 `release`、删除或保证取消全部 child。Durable interrupt 可能启用整个 Harness 调度。 |
| 查看或向 child 发消息 | 读取独立归档，通过所有者解析关系并验证输入访问。 | 独立 child `open`/`observe`；仅 handle 暴露 input 时提交。Pi 续接经父 controller，观察不向父报告结果。 |
| 关闭窗口或标签页 | 解除该视图的观察/访问；保留 Main 待写入数据、回执及其他所有者。 | `Observation.stop`/`release`，不隐式停止原生执行或删除历史。应用关闭由 Runtime 所有者处理。 |
| 重命名、收藏、归档或删除 | 元数据留在产品所有者。归档/永久删除经生命周期协调；共享树删除不能绕过受保护绑定和未完成投递。 | 普通元数据不调用原生。产品删除不自动删除 store；原生清理需检查保留引用及活跃工作。 |

共享 UI 操作继续由能力决定。当前公共 `InputDraft` 仅携带文本；既有富消息 parts、附件、工具审批、配置变更和原生命令仍需要生产适配器/宿主路径。不能通过将不支持的内容压平成文本，或把所有操作加入强制 Runtime 接口，宣称输入框完全等价。

##### 用 Pi 和 Durable 校验目标映射

所检查的关联 Pi 基线为 `8efd314fa3d3232ce197d8d7a6a5660530b9d83e` / 1.3.0。以下结论证明原生能力，不代表宿主接入通过验收。

| 操作 | Pi | Pi Durable | 剩余接入工作 |
| --- | --- | --- | --- |
| 打开既有上下文 | 包内 `open` 校验 loader 返回的原生 session ID；宿主必须严格加载既有文件。 | 包内 `open` 查询 backend store 中已有 conversation。 | 恢复写入前验证位置/store 身份，绝不创建替代状态。 |
| 从历史位置继续 | 原生 `SessionManager.branch()` 改变同一 session 的 leaf；当前 Cherry piFork使用 `createBranchedSession` 并返回重映射 checkpoint。 | 原生 [`Conversation.fork(at, options, context)`](https://github.com/earendil-works/pi/blob/8efd314fa3d3232ce197d8d7a6a5660530b9d83e/packages/durable/src/harness/harness.ts)从 entry 创建另一 conversation，单独指定所有权。 | 两个新 Runtime 适配器都尚未暴露 fork。通过原生能力扩展强类型适配器历史路径；不增加公共强制 fork，也不在 Main 操作适配器私有 session。 |
| 继续向 child 输入 | 所有者 controller 执行加载/停止/报告政策。 | Child conversation 可以接收输入，直接输入不创建 reporter。 | 允许控制前恢复所有权，结果回交与投影分开。 |
| 退出后重开 | 可重开已保存原生上下文；打开不能恢复未完成执行及内存队列。 | 被动打开/查询先于显式启用调度；提交或中断可能启用整个 Harness。 | 仍需真实进程崩溃测试及产品生命周期验证。 |

##### Schema 实现前需要验证的四条流程

1. **首次会话与输入：**创建产品占位会话，启用树后同时创建虚拟根；提交原生创建意图；在 DB 事务外经所选适配器创建；发布已验证绑定；保存用户消息及已捕获的输入 context，再派发。Pi 分配 session ID 可能早于文件落盘，因此重开能力在取得受支持证据前仍未确认。原生成功而 Cherry 写入失败时需要对账，不能据此再次创建或提交。
2. **正常继续输入：**捕获选中锚点及绑定，验证原生末端，保存用户消息、必要私有元数据及投影占位行，提交并处理任意顺序到达的回执/事件。最终投影保存后，才依据原生终态证据结束投递。并发窗口可选择不同路径，但不改变已捕获输入目标。
3. **编辑或分支续写：**读取一致来源/checkpoint，准备独立原生 fork，或在空根显式 create，重新校验来源版本，原子发布分支/绑定及选择，之后才提交新输入。未解决的操作不能发布成功分支或自动再次创建原生上下文。旧分支保留绑定；复制历史不产生新的用量、审批、投递所有权或 child 控制权限。
4. **重启与选择分支：**先恢复产品历史和选中节点，验证 backend/原生身份并恢复所有者关系，严格打开并观察，对账保存的输入及有证据的投影映射，之后才允许执行。选择旧路径是只读操作；之后在该路径发送时，使用已确认末端或显式 fork 边界。未知 Pi 接纳仍保持未知；Durable 查询/去重使用原 key 和草稿。

##### 原生 backend 身份与位置

持久化一条精简的 `agent_runtime_backend` 记录，让共享原生命名空间的上下文不必分别拥有路径，或各自关闭／删除 store。其 `id` 提供 `backendId`，在进程或 Runtime 对象替换后保持不变。保存 harness 类型和带版本的 Main 私有定位信息；凭据、提供商配置与可变 Runtime 对象仍归既有所有者。`backendId` 不是进程 ID，也不新增公共 `Backend` 接口。

Pi 使用已注册的 `feature.agents.pi.sessions` 位置，并验证每个加载出的 session header 与预期原生 ID 一致。可选的相对文件定位信息用于避免扫描，不能代替身份。关联迁移期间保持现有文件位置。Pi 分配出的 ID 和 `input-placed` 事件不证明延迟写入的 session 文件已持久化。尚无已验证文件的上下文仍不可重开，不能根据展示历史静默初始化。

Durable 为每个已配置 backend 分配独立的原生 SQLite 文件。同一 store 中的所有 conversation 共享 Harness 所有者和调度作用域。优先使用 1.3.0 已有的 `openNodeSqliteStorage`；包测试已经使用它，但 Electron 可用性与打包后的加载仍需 P4 验证。可选的 table prefix 不代表它能安全共享 Cherry 的数据库事务：`DbService` 拥有同步 better-sqlite3 连接，Durable 拥有自己的连接、事务、schema 和故障生命周期。

Durable 的数字 conversation ID 只标识 store 内记录，不能标识 store 本身。显式创建时，通过 Durable 已有的 `defineDoc` 机制，在 Cherry 拥有、session 作用域的原生文档中保存 backend ID；重开时先验证，再绑定 conversation 或允许 Harness 的恢复写入。已绑定 store 的标记缺失或不匹配意味着访问不可用，不能据此初始化或重新标记。创建标记走原生存储，不直接写 Durable 内部 SQL 表。Main 原生上下文辅助模块创建并校验该标记；它不属于公共适配器接口。

路径只通过 `application.getPath` 解析。Durable 的新位置注册在 `feature.agents.*` 下；需要由所有者控制创建时机的路径查询使用路径注册表的 `NO_ENSURE` 机制。纯数据库操作和严格 `open` 不得生成缺失的原生文件。包括 `openNodeSqliteStorage` 在内、会创建缺失文件的原生 API，必须在生产使用前具备严格打开已有文件的路径；单独检查文件存在不能消除检查／打开之间的竞态。P1 先验证仅打开已有存储、并在 `Harness.open` 执行恢复写入前读取身份的能力。优先使用原生能力；固定版本 API 无法满足该边界时，先记录所需的上游改进，再实现 loader。

##### 宿主记录与约束

下表区分新增的 backend/原生关联记录与保存在既有消息上的信息。P1 沿用既有 Agent session 所有者；树结构阶段在路由实际使用时增加稀疏分支锚点，物理归档合表不是前置条件。Drizzle 类型与命名遵循仓库规范。数据服务拥有对应写入；运行协调仍由现有生命周期所有者负责。

| 记录 | 最少保存的事实 | 约束 |
| --- | --- | --- |
| `agent_runtime_backend` | 稳定 backend ID、harness 类型、带版本的私有定位信息、创建意图和已确认的原生绑定。 | 原生存储只有一个 Main 所有者；位置变更保留身份，打开不初始化缺失的已绑定 store。 |
| `agent_session_context` | 产品上下文 ID、`sessionId`、backend ID、单个可选的 `nativeThreadId`，以及显式的 `bindingState: pending | bound`。 | 身份按 `(sessionId, backendId, nativeThreadId)` 唯一；pending 记录可以预留 ID，bound 记录必须持有原生证据确认的 ID。它描述原生关联，不表达消息前序。 |
| 既有用户消息及 Main 私有输入身份 | 消息 ID 即 `InputId`，`inputContextId` 记录派发目标。 | 恢复旧输入时只在原会话内使用已有的 `nativeInputId` 查证。 |

产品输入事件携带原始 `InputId`。原生自主提交保留其原生身份。Main 在用户行上记录一次放置位置，用 `replyId` 表示 Run 归属。首次观察在一份快照中提供历史输入事实。后续原生输入发生变化时才发布增量事件。

P1 不新增 `agent_session_input` 或 `agent_session_input_attempt`。原生 runtime 拥有持久接纳、队列和恢复状态；连接拥有临时 pending/steer 状态。Cherry 拥有消息、展示结果和跨存储身份。确认接纳不等于完成。未知接纳保留已捕获目标，不自动重试；查询不到不证明未接纳。两种存储不构成原子事务，宿主不承诺恰好执行一次。

保留旧分支的编辑设计创建新消息，不覆盖已派发版本。原生派发前，在同一个同步事务中校验保留内容并捕获目标；不支持的转换回滚绑定。异步转换前后仍须保留版本校验。原生明确拒绝或不支持时，只解除本次尚未确认的绑定，恢复正常编辑/删除规则；未知结果保留绑定。较晚拒绝不能清除已确认原生身份。消息树、原生来源和投递引用继续保留各自的保护。

只有明确消费者证明需要时，才重新考虑独立输入表：没有消息行的持久宿主输入、展示消息删除后仍需追踪的提交，或一条产品消息派发为多个独立执行。这些需求需要各自的保留与生命周期设计，不是 P1 前置要求。既有跨会话投递仍由原所有者负责。

产品分支选择与已观察到的 child 所有权是不同关系。P3 在 child 投影使用该关系时，以 `(parentContextId, nativeSubagentId)` 保存原生关系、可选 child 上下文及来源。关系可以描述不可访问的 child，既不是任务结果，也不是提交权限。P1 需要支持一个产品会话具有多个原生关联，无需引入尚无消费者的 task 或通用 spawn 表。

回答归属继续由投影消费原生证据。Pi 强类型输入事件与 Durable 原生 submission 标识回答，投影器把原生内容映射到产品消息并保存自己的 checkpoint。不再向每条输入复制响应消息 ID 或终态事实集合。多个输入可以共享一个回答，实时 item ref 不能被解码为永久键。Child 投影只通过匹配的 session、已捕获 context 和有证据的输入身份复用用户消息，不按文本或通用提交标记匹配。

`AgentSessionDeliveryService` 的跨会话业务投递继续与原生输入接纳分开。既有 `delivery*` 字段仍服务于该流程。投递在派发时可以关联输入，但业务投递 `accepted`、原生确认接纳和输入获得回答是不同事实，不把这些字段改成通用 Runtime 日志。

各 harness 的 backend 复用、原生身份分配、定位信息构造和分支准备由 Main 运行时集成层负责。数据服务保留版本化定位信息校验、归属关系、唯一性和绑定不可变约束，接收已确定的值，不选择 harness 策略。运行时所有者组合同步 `*Tx` 操作，使分支决策和预留保持原子性；所有间接读取也使用同一个事务。

严格存储加载器校验原生资源，不写入 Cherry 关联记录。运行时协调层显式确认经过验证的绑定，提交失败时关闭已取得资源。消息服务维护内容和身份约束，运行时集成层在同一个同步事务中组装草稿，使不支持的转换回滚绑定。已使用的 Pi context 缺失历史时保持不可用。启动清理区分实际原生 context/分支与旧路径 pending 消息，不能因一条已绑定输入就豁免整个 session。

##### 写入、错误与部分成功

[DbService.withWriteTx](../../../../src/main/data/db/DbService.ts)只执行同步数据库操作。数据服务组合 `*Tx` 写入；生命周期协调者在事务外执行 harness／文件操作，并在窗口停止等待后继续持有其 Promise。DataApi 端点不能把原生执行藏进数据库 mutation。

1. 提交上下文创建意图，或将保留的用户消息绑定到已捕获的 `inputContextId`。准备失败时不调用 harness，也不遗留绑定。不需要第二份输入正文或永久哈希。
2. 在派发前订阅。适配器在原生来源识别产品输入变化，异步投递仍携带原始目标。
3. 按产品 ID 和原 context 处理放置、本地命令和终态。只有本次尝试明确未接纳才释放目标。
4. 宣布产品投递完成前，保存最终展示及投影映射。完成由原生终态证据决定，foreground idle 或确认接纳都不充分。流式更新合并写回既有行。

即使都使用 SQLite，原生提交与 Cherry 事务仍是两个独立故障边界。不实现分布式事务，也不承诺模型／工具恰好执行一次。

| 故障位置 | 已持久化证据 | 所需恢复行为 |
| --- | --- | --- |
| 用户消息和已捕获目标已保存，没有回执 | 原生接纳仍不确定。 | 保留身份和目标，不自动重发，也不从消息 `success` 推断接纳。 |
| 原生上下文已创建，关联写入失败 | 创建意图，以及原生支持时预先选定的身份／定位信息。 | 先找回并验证该上下文再绑定；身份无法恢复时保留未解决意图，不自动另建上下文。 |
| 原生输入已接纳，身份写入失败 | 保留的消息和已捕获目标，原生身份可能可恢复。 | 所有者存活时重试关联写入，重开时对账原生证据；不能因 Cherry 关联缺失而重发。 |
| 确认接纳后查询失败 | 已确认的接纳仍有效。 | 单独记录读取失败，不降级为拒绝，也不覆盖已知终态。 |
| 原生输出已提交，展示／终态写入失败 | 产品输入，以及可能存在的原生回答证据。 | 被动重开，仅在映射可证实时修复投影；归属缺失保持未解决，不能据此再生成一次。 |
| 原生 store 缺失、为空、不可读或身份不符 | 产品历史及既有关联。 | 保留这些数据并报告原生访问不可用，`open` 不重建或创建替代上下文。 |

Pi 没有持久输入去重，不自动重试不确定的 Pi 调用。用户明确选择再次执行时，创建新的消息/输入 ID，并说明重复执行风险。Durable 使用显式传入的稳定 key 或已知原生 submission ID 查询已捕获 conversation。只有明确重试政策且实际草稿未变时，才可使用该 key 再次提交；支持查询不代表增加宿主重试队列。旧 key 下的变更载荷必须被拒绝。查询失败或未找到都不证明此前未接纳。

##### 迁移、恢复与保留

追加新的生产 migration，不改写已发布 migration。SQL 迁移增加表／可空列，保留既有消息 ID、内容、搜索字段、状态、投递字段和 resume token；不执行文件或 harness 调用，也不补造接纳／终态事实。

将三个迁移范围分开：

| 范围 | 数据变更 | 切换条件 |
| --- | --- | --- |
| 原生关联与输入身份 — P1 | 在一个迁移中创建 backend/context 及两个私有消息身份字段，不引入中间的 submission JSON 列。 | 保留归档、附件、投递与搜索；原生失败结果不代表未接纳。 |
| Agent 树与分支操作 — P2 产品切换前 | 为 Agent 消息增加 parent/root 语义，由产品所有者保存选择状态。一起替换平铺历史/删除尾部的读写路径，增加稀疏分支/原生绑定。 | 选中路径查询、保留分支的编辑、附件、投影路由及原生 fork 通过验收。在此之前保留当前平铺路径，不能把新树压平交给旧写入者。 |
| 物理归档合并/显式成员关系 — 独立设计 | 确定归档所有权；选择合表时迁移表引用和消费者。显式用户成员关系与 #20635 协调，后台/child 归档不自动进入侧栏。 | 每个已迁移所有者只有一套归档写入/读取模型，保留 ID 或具备完整映射，导航/保留语义得到验证。不长期双写完整消息。 |

树结构阶段将每个既有 session 回填为一个虚拟根，后面按当前 `(createdAt, id)` 展示顺序串成单链。保留所有既有消息 ID、内容和依赖引用，空 session 仅有根节点。选择状态初始化为最后一个展示节点，不能据此补造已完成执行末端。根仅表示结构，不进入公开内容、搜索或模型输入。该链只记录旧展示顺序，不证明排队或被拒绝的输入曾被消费。旧编辑逻辑已经删除的尾部无法从现有行中恢复，不能补造分支或按文本匹配导入原生历史。

启用树结构需要服务与 UI 协同变更。增加父节点同所有者校验及无环约束，在发布事务中重新验证来源/版本。新编辑消息位于被编辑位置的兄弟分支。Agent 消息适配器查询选中路径，通过共享 UI 契约开放分支操作；写入 API 及 Main 专属投递/checkpoint 字段仍由 Agent 服务拥有。Pending 和 streaming 行在原生对账前保留已记录状态。观察者写入已捕获的绑定和消息身份，不能写入窗口此刻选中的分支。

之后若选择物理合表，需要明确迁移以下依赖：

| 依赖 | 保留规则 |
| --- | --- |
| 消息 ID、祖先关系及私有状态 | 无冲突时保留 ID；否则持久化完整旧新映射并原子重写引用。为 Main 专属 checkpoint 和 `delivery*` 状态保留明确所有者，不能暴露为可编辑消息 parts。 |
| 附件 | 移除旧表前重建相关外键和引用行，考虑聊天与 Agent 附件关系支持的 role 差异。级联删除不能产生孤立文件或提前删除文件。 |
| 用量与搜索 | 用量 `messageKind`/消息 ID 是请求发生时的归属，复制前缀不能再次计费；读取方必须能解析既有账本身份。根据权威归档重建搜索索引，排除结构根。 |
| 导航与成员关系 | 协同迁移收藏、保存的路由/标签页、排序、活跃时间、回收站及占位会话复用。保留 agent/workspace、task-schedule 和 channel 绑定；`agentId` 不能当作 `assistantId`。通用 topic 导航纳入 Agent 归档前，必须明确成员关系。 |
| 备份与清理 | 一起捕获映射、产品元数据和原生关联；移除旧所有者前，恢复/永久删除必须理解新所有者。共享原生 store 仍受全部保留绑定保护。 |

数据库回填通过已注册的 AgentSessionContextSeeder 执行，顺序在旧 runtime 迁移 seeder 之后。它采用 `run-on-change`，覆盖已有安装，并在 `DbService` 尚在初始化时，使用传入的 `db` 执行同步事务。对于已知 Pi 会话，收集去重后的 `runtimeResumeToken` 和编辑后的 `data.nativeSessionId` 候选；待执行的 DSH 转换仅提供预先分配的新 Pi 身份，不使用旧 DSH token。其他 harness 和无法确定所有者的孤立历史保留归档，不猜测 Pi 关联。保留已有关联不变；新候选将 ID 保留在 `nativeThreadId` 中，并设置 `bindingState: pending`。确认只改变绑定状态，不复制或改变身份。原生上下文迁移一次创建单 ID 和显式绑定状态的最终表结构。

Seeder 事务只操作数据库，不读取原生文件、不创建 harness、不选择写入者、不改写消息历史，也不补造输入身份。Seeder journal 表示候选登记完成，不表示原生历史可用。事务失败不会留下部分回填；写入已提交但 journal 丢失时，重跑仍保留已有身份。

原生上下文层单独验证原生 header 与位置，再由 `confirmPiContext` 提交已确认的关联。文件缺失或证据冲突时保持未解决，并可独立于 Seeder journal 重试。不盲选最新 assistant token，也不按每条旧消息新造原生上下文。展示内容和文本匹配都不是身份依据。生产确认流程以及旧路径继续运行期间新增身份的登记，仍属于 P2 生命周期切换。

未迁移上下文保持既有执行路径。切换在原生派发前选定唯一写入者；发生错误或未知结果后，不能退回旧 driver 再调用一次。对于已迁移上下文，用原生对账替代现有 crash-orphan 扫描的一律报错／清 token 行为。无法验证原生上下文的既有 v2 历史仍可读取；这不是 v1 迁移兼容路径。

切换前失败，只有尚未发生新的原生派发时，才可继续保留现有执行所有者。已迁移所有者一旦写入分支或原生输入，关闭新路径不能将其交回不兼容的旧版本/写入者。应停止接纳并向前修复，或恢复协调备份；不能通过压平分支、清空输入绑定或重复原生工作“回滚”。

重启顺序为 **加载 backend／context 记录 → 验证原生存储与所有权 → 打开并观察 → 对账输入和产品映射 → 决定是否调度**。Pi 重开恢复已保存的上下文，不恢复中断执行或未落盘队列。Durable 对账保持被动，只有之后明确的宿主决策才能对整个 Harness 启用 submit／interrupt／resume，其中包括其他 conversation。不额外制造 reporter 或父通知。

编辑／fork 保留现有 checkpoint／文件事务所有者。得知原生结果后再发布产生的原生关联和产品分支选择；不改变旧输入的目标，也不覆盖旧上下文身份。历史展示行可以继续保留，但不能声称它们是在新 fork 的原生上下文中生成；复制前缀需要 fork 操作提供明确的原生映射。

窗口关闭、访问释放和产品软删除都不删除原生存储。永久删除由存储所有者在检查活跃工作和全部保留关联后协调；删除某个 Durable conversation 的产品视图不能移除其他 conversation 共用的 store。消息保留政策包含其私有输入身份；单独论证后增加的载荷快照遵循相同政策。原生数据仍有独立但需协调的保留边界。

备份／恢复必须协调捕获 backend／context 记录及关联原生数据。将既有 write-quiesce 边界扩展至原生写入者，排空产品投影写入，并使用受支持的原生快照或正常关闭的 store。不能只复制活跃 SQLite 主文件而忽略 WAL，也不能认为 `DbService.createSnapshot` 已包含原生文件。先恢复到暂存区，在发布前验证身份／关联；旧备份缺少原生数据时保留历史，不创建替代上下文。这是生产切换要求，不代表已经接入备份，也不代表所有 Pi 队列都能暂停后恢复。

##### P1 实现与验证边界

P1 沿用既有产品所有者，覆盖 backend/原生关联、消息上必要的输入身份、聚焦数据库服务、原生 store 绑定/严格 loader，以及恢复 fixture。不增加输入表或 attempt 历史；物理合表、逐消息 `contextId` 及会话 `rootContextId` 也不是前置要求。不改变公共 Runtime 必需方法，也不切换桌面执行。P2 产品切换前先完成 Agent 树迁移、保留旧分支的编辑操作及强类型原生历史路径，再由 P2 接入产品投影写入与生命周期。P3 增加独立持久化的 child 关系/输出，P4 在应用中验证 Durable 调度与崩溃恢复。对应 backend 在生产切换前必须完成文件所有权、备份捕获与删除覆盖。

| 待验证场景 | 必须可观察的结果 | 所有者／验收 |
| --- | --- | --- |
| 迁移包含真实行的当前 v2 数据库 | 既有历史、投递状态和搜索仍可用，新关联可保持 null。 | 使用 `setupTestDatabase()` 和生产 migration 的数据库测试；AC8。 |
| 回填空的及有数据的平铺 Agent 归档，包含待投递输入 | 保留既有 ID、附件、用量、私有状态和顺序；单根/选中路径有效，不补造接纳事实或已丢失分支。 | 树结构阶段的生产 migration/数据库 fixture；AC8。 |
| 编辑首条或后续输入，再查看并分别继续两个分支 | 旧后续消息保留，新分支被选中；每次发送解析各自原生末端/checkpoint。空前缀显式创建，非空前缀缺少 checkpoint 则拒绝。重开或浏览不执行工作。 | Pi/Durable 原生 fork fixture 与产品操作测试；AC9、AC12。 |
| 输入确认或投影迟到时切换窗口/分支 | 迟到写入保持原目标，不能改变另一分支的内容或选择；fork/版本冲突保持来源完整。 | 协调者/投影集成测试；AC6、AC9。 |
| 重开缺失／身份不符的原生上下文，或被换成另一份文件的 Durable store | 访问不可用，不创建替代文件／上下文／身份标记。 | 严格 loader／原生存储测试；AC1、AC8。 |
| 原生创建／接纳成功，随后 Cherry 提交失败 | 恢复只绑定一次有证据的上下文／输入，或明确保留不确定性。 | 真实 DB／原生 fixture 加边界故障注入的协调测试；AC8。 |
| 重试相同输入，或在旧身份／键下修改草稿 | Durable 在支持时使用原生去重；变更草稿被拒绝，不确定的 Pi 工作不静默重发。 | 输入数据／接纳测试；AC2、AC8。 |
| 编辑或删除已提交消息，或通过公开 API 修改其私有元数据 | 已提交内容/目标/策略和未解决的恢复证据保留；编辑创建新身份。展示 `success` 不被当成原生确认接纳。 | 消息服务/接纳集成测试；AC2、AC8。 |
| 终态先于确认接纳；两个输入共享一个响应 | 无需持久化回执事实或重复用户消息，原生/投影归属仍正确。 | 原生与投影集成测试；AC7、AC9。 |
| 被动重开 Durable 并查询 | 不启动模型／工具工作；强制退出进程后的恢复另由 P4 验证。 | P1 真实 Harness fixture，P4 worker 进程崩溃测试；AC8、AC11。 |

P1 基础现已包含 backend/context 的增量 migration、现有消息上的私有 `inputContextId` 和 `nativeInputId` 列、已提交内容保护、显式原生创建、严格打开和被动对账。[原生存储 fixture](../../../../src/main/ai/agentSession/__tests__/nativeContext.test.ts)、[消息提交测试](../../../../src/main/data/services/__tests__/AgentSessionSubmission.test.ts) 和[已有数据迁移 fixture](../../../../src/main/data/db/__tests__/agentNativeContextMigration.test.ts) 使用真实适配器和 SQLite。Seeder 测试 覆盖已注册的升级路径、初始化时机、事务回滚、重复执行和待转换 DSH 的目标身份。原生 fixture 单独验证 Seeder 完成后的确认与重试。Durable 会话创建后的关联若丢失且无法恢复原生身份，则保留未解决的创建意图。

严格打开通过固定版本依赖的小补丁实现：`SessionManager.openExisting` 验证当前格式的文件头，不初始化文件；`SqliteStorage.openExisting` 读取已有 schema，不执行 migration。Node SQLite 使用 [`mode=rw`](https://www.sqlite.org/uri.html)，缺失文件不会被创建。不支持的原生格式版本保持不可用，等待显式迁移。Runtime 所有者对账身份关联与投影写入；写入失败不能授权重新提交。原生创建与观察 fixture 保留在测试中，不再暴露并行的生产提交路径。初始输入路径接受保留的纯文本内容，拒绝其他 parts，不另存转换后的 payload 副本。

Agent 树阶段现已通过追加式 schema migration 重构未改动的平铺归档并增加存储约束，详见[存储约束决策](../../archived/bug-fix/2026-11-09-session-tree-storage-constraints.md)。这部分替代了原先的启动回填职责：注册的 `AgentSessionMessageTreeSeeder` 仅回填遗留投递回复锚点。迁移保留消息 ID、时间戳、附件、用量及投递元数据，再选中迁移后的末端，不补造提交事实；已有分支和选择状态保持不变。待完成回复的投递会捕获发送分支。既有 context 行增加 `anchorMessageId` 和 `checkpointMapping.fork` 命名空间；共享前缀行保留原始原生来源。根会话展示映射使用强类型的 `checkpointMapping.root` 命名空间，保存来源范围与移除记录；根投影写入保留 fork checkpoint。

既有桌面 driver 路径复用共享兄弟分支导航。选择兄弟节点会逐层沿最新的直接子节点选中，不打开 harness；后续发送再解析该分支的原生目标。发送在异步校验前捕获父节点，父节点已被推进则拒绝，不跟随后来的 UI 选择。Runtime 输出、排队轮次及完成/失败回复保持所捕获的分支。Renderer 收到确认后刷新 Main 选中路径，不将其他分支的预留消息插入缓存。

[树 fixture](../../../../src/main/data/services/__tests__/agentSessionMessageTree.test.ts) 验证可重复迁移、选中路径分页、分支隔离和迟到投递。原生发布 fixture 使用真实 Pi 会话文件与 SQLite，验证反复编辑和独立绑定，不改写公共前缀。这些 fixture 不证明 provider 执行或应用崩溃恢复。另外，已在受跟踪的开发版 Electron 实例中，经真实 UI/Main/Pi 路径及本地脚本 HTTP 模型验证后续输入编辑、兄弟分支切换、分别继续两套原生历史，以及首条输入编辑；原生请求仅包含选中分支的输入。这是开发环境接入证据，不等于真实 provider、打包构建、Durable 或强制退出进程后的恢复验收。

文档仍为 proposed：独立 child 所有者/投影接线、Durable 桌面接入、原生备份/删除集成及强制退出进程后的崩溃验收仍未完成。原生正常关闭/重开和数据库故障注入不能替代应用崩溃门槛。

#### Pi 根会话接入证据

根连接现已持有配置好的 Pi Runtime，并保留其访问句柄。原生历史和实时快照与产品归档各自独立。
Main 将已有用户行关联到捕获的 context 和有证据的原生输入 ID；连接消费原生结果，投影保存响应内容。原生 Pi provider 调用
Cherry 内部网关，由网关负责上游提供商选择、凭据及用量记账；Pi 负责原生历史、流式输出、工具与执行循环。Pi facet 将历史、上下文用量、工具查找
及手动压缩保留在公共 API 之外。停止或出错后仍未放入原生上下文的排队输入记录为 aborted，不自动重发。
提议中的 [Harness 上下文用量后续方案](2026-10-30-agent-context-usage.md) 仅替代上下文用量的归属，改为各适配器实现公共线程读取；其他原生 facet 不变，也不宣称实现已通过验收。

真实原生循环/SQLite fixture 覆盖创建、严格重开、流式输出、工具、steer、中断、文件缺失/歧义、附件、
禁用工具、压缩及输入身份写入恢复。网关集成 fixture 使用本地 HTTP 提供商，执行原生工具，并验证每次模型调用
只记一条用量。这些 fixture 不证明真实提供商或强制退出进程后的恢复。推理重放与提供商元数据遵循
Pi 原生 provider 实现及 transcript；Cherry 不另行编码重放格式。提交文本保留既有附件文件路径，
无需新增重复载荷列。

受跟踪的开发版 Electron 实例使用本地脚本化 HTTP 模型，验证了公共 Runtime 路径的新建、正常重启后重开、
保留旧分支的编辑、浏览时不调用模型，以及两条原生历史独立续写。运行中插入的消息依次记录 queued、placed
与最终响应关联。停止尚未进入原生上下文的输入时记录 aborted；下一次显式发送没有重放它。SQLite 中还核对了
已持久化的部分输出与逐次调用记账。这些检查覆盖 Pi 根会话接入，不涵盖独立 child 投影、打包产物或崩溃恢复。

#### 实现阶段与验证门槛

以下阶段描述完整路线；上面的实现证据说明哪些门槛已经验证。生产切换需同时满足 P0 原生证据与 P1 存储门槛。派发前为每个上下文选定唯一的执行和持久化路径。未迁移上下文保留既有路径；原生派发后，错误或未知回执不能触发回退到另一个 driver，也不能启动第二个写入者。

| 阶段 | 交付物 | 进入下一步前的门槛 |
| --- | --- | --- |
| P0 — 原生证据 | Pi 输入关联/上游改进与强类型终态映射；说明多输入共同回答的归属。 | 相同文本、文本变换/已处理/失败命令、排队及未送达输入、中止、截断、迟到确认和 child 续接都保留正确身份与终态。AC2、AC7。 |
| P1 — 关联与输入身份 | 原生关联、消息上两个私有身份字段、稳定 backend 作用域、严格 loader，以及已有数据迁移。 | 读取旧历史而不补造接纳事实、识别原生上下文缺失、对账部分创建/接纳，并拒绝旧身份/key 下的变更草稿。AC1、AC8。 |
| P2 — Pi root 接入 | Agent 树迁移、保留分支的编辑操作、强类型原生历史访问、原生 provider 与内部网关的绑定、root 投影及生命周期映射。 | 通过桌面 create/open/submit/observe/stop/reopen 及独立分支续写路径，保留权限、配置、用量、命令和投递完成行为。AC3、AC4、AC6、AC9、AC12。 |
| P3 — Pi child 独立接入 | 当前视图归并、有证据的独立归档、所有者恢复，以及没有活跃父消息时的 child 输入，按下方切片交付。 | 父结束/窗口关闭不丢已提交 child 输出；gap 和冷启动重开能对账且不重复历史；续接仅由所有者报告一次结果。AC3、AC5、AC6、AC8–AC10、AC12–AC16。 |
| P4 — Durable 宿主接入 | 复用宿主投影和消息提交关联，保留原生 submission、task 调度、报告政策与恢复。 | 被动重开不执行模型/工具；强制进程退出后，新进程使用同一 store 对账未完成工作和输入回执。AC8、AC11、AC12。 |
| 后续 — 公共控制 | 在控制文档下推进可选 spawn/stop 与宿主跨 harness 委派。 | 两种适配器都证明创建/部分接纳、停止范围和继续输入语义后，才共享签名。不是 P0–P4 的门槛。 |

P2 切换前，把当前 `PiRuntimeConnection` 的各项职责逐一映射到替代实现。每次原生 Pi 模型请求必须经过内部网关和 Cherry provider 执行路径，不能重新进入 `AiService.streamText` 的 agent-session 分支，也不能增加第二套工具循环。网关是唯一的用量记账方；原生用量用于上下文及展示。保留审批与 MCP 行为、冻结/实时配置规则、身份 prompt、shell 装配、tracing、命令/压缩和原生编辑/fork checkpoint。在声称行为一致前，经选定的原生协议验证推理重放，并说明如何表达不支持的内容/附件。

扩展现有 Pi Runtime 测试、[Durable Runtime 测试](../../../../packages/agent-runtime-pi-durable/tests/runtime.test.ts)和[观察测试](../../../../packages/agent-runtime/tests/observation.test.ts)，走公共边界验证。宿主验证放在现有 Runtime、归档持久化、投递、消息 backend 与 `useAgentSessionParts` 测试旁；引入投影及私有输入身份路径时，再增加聚焦测试。SQLite 测试使用 `setupTestDatabase()` 和生产 migration。Durable 崩溃测试使用隔离 worker 进程与持久 store，在有证据的 checkpoint 后直接杀进程，不调用 `shutdown`，再用新进程验证恢复。不假定外部工具副作用恰好执行一次。

实现改动只运行显式指定的受影响测试文件，并检查 `docs:affected`；仅在代码路径改变后更新当前参考文档。包级测试和有序 close/reopen 不能满足 Electron 或崩溃恢复门槛。P1 层还运行限定范围的宿主/原生 fixture、受影响消费者测试、Main 类型检查和 migration 检查。

#### P3 实现切片与验收

下表区分 P3 的实现与验收边界；A/B/C 在 Pi 桌面接入层之上的同一个 PR 中交付。下方证据区分核心检查与桌面检查。除非有适配器证据支持的消费者证明契约缺失，否则保持公共访问接口不变。[Claude Code 迁移 Spec](2026-10-27-agent-runtime-claude-code.md) 在独立 PR 中沿用这里的消费规则；Durable 桌面接入仍属于 P4。通用 spawn/stop、跨 harness 委派、配置协调，以及与 `topic`/`message` 物理合表都不是 P3 前置工作。

| 切片 | 改动边界 | 切换前所需证据 |
| --- | --- | --- |
| P3-A — 宿主投影核心 | 按 Thread 对账 observation 并映射为统一消息模型，复用逐消息 SDK reader，协调快照替换、实时更新与附着顺序。原生派发与产品存储由核心之外的层负责。 | Partial/替换快照、替换/删除、重复帧、gap 和消费者故障隔离满足 AC3、AC13，以及 AC15 的传输部分。除聚焦 fixture 外，还使用真实 Pi/Durable observation 与 `readUIMessageStream`。 |
| P3-B — child 所有权与归档 | 恢复 Pi 父所有者；补充原生 entry 关联、独立 child 归档归属、幂等产品写入及恢复/flush 屏障。仅增加这些路径消费的 schema 和强类型 Pi 扩展。 | 真实 Pi 父子文件与 `setupTestDatabase()` 证明 AC8–AC10、AC14，以及 AC15 的写入/关闭竞争。Child 重开不能变成无关的可写 root。 |
| P3-C — Pi 桌面切换 | 把发现的 child 路由到共享 Main 所有者，开放经过授权的历史/实时订阅和所有者路由输入，用共享消息视图替换已迁移 child 的 flow 渲染。 | Electron 验证 AC5、AC6、AC12 和 AC16，覆盖父结束、双窗口、续接输入、重连、冷启动重开及投影错误。Root 行为、审批与单次记账保持正确。 |

P3-A 建立 reducer，P3-B 提供原生历史/存储交接，P3-C 切换 Pi child 写入者与视图。合并后的 P3 PR 保留 Spec 的 proposed 状态，分别报告各边界的证据；reducer 测试通过不等于独立 child 验收通过。

P3-A 的[聚焦测试](../../../../src/main/ai/agentSession/__tests__/ThreadMessageProjection.test.ts)覆盖真实 SDK 累积、缩短/重排、替换/删除、输入关联、临时工具结果、已提交基线附着、退役回调、投影/订阅者失败和 `ThreadFeed` 溢出恢复。[集成测试](../../../../src/main/ai/agentSession/__tests__/ThreadMessageProjection.integration.test.ts)使用脚本化原生模型 Provider，运行真实 Pi/behavior 和 Durable 执行循环，覆盖两个 Pi 后台 child 在父结束/访问释放后继续运行、停止一个兄弟任务、同一 child 重附着后续接、前台 child 取消及父级后续轮次，以及 Durable 父/子/孙关系链与仅续接 child。这些测试不覆盖独立 child SQLite 归档、IPC/窗口、冷启动所有权恢复、强制崩溃或真实 Provider 验收。它们为 AC3、AC13 和 AC15 的观察部分提供证据；完整 P3 验收仍未完成。

P3-B/C 现已把 [ChildThreadProjection](../../../../src/main/ai/agentSession/ChildThreadProjection.ts) 接到 Pi 所有者管理的 child 访问、既有 session/message 表，以及所有者范围的 IPC。[投影测试](../../../../src/main/ai/agentSession/__tests__/ChildThreadProjection.test.ts)覆盖从空 assistant 消息开始的已发布快照稳定性、增量文本、延迟提交的顺序、idle 前的工具结果，以及归档读写失败后仅恢复观察而不重执行。[存储测试](../../../../src/main/data/services/__tests__/AgentChildArchive.test.ts)覆盖有数据的向前迁移、child 身份隔离、独立 root 接纳拒绝、回收站/恢复、外键删除及原生文件保留。桌面连接测试证明同一 child 续接、有序重开所有者且不新增模型调用；[Renderer 测试](../../../../src/renderer/hooks/agent/__tests__/useAgentChildProjection.test.ts)覆盖快照/实时更新重叠、重复及缺失 revision、附着缓冲上限和退役订阅隔离。

2026-10-26 的隔离 Electron 验收通过生产网关调用已配置的 Claude Sonnet 4.5 Provider，覆盖前台输出、父结束后两个后台兄弟任务、仅向 child 续接、双窗口观察、child 活跃时关闭一个窗口，以及冷启动历史展示。空消息回归曾导致桌面中间更新丢失；分开 SDK 可变 seed 与已发布视图后恢复了流式渲染。重复运行的 12 行场景交付 74 次更新，其中 70 次为文本追加补丁，结束前可见部分输出。这些是功能观察，不是旧 flow 的性能对比。强制崩溃恢复、迁移位置后的备份所有权和一/十个 child 性能矩阵仍未验证；完整 P3 验收保持未完成。

##### 最小 child 归档与迁移

产品消息落库后，已提交原生历史仍然决定消息顺序：沿用插入顺序可能把提前到达的流式回复放到提问前，并在重开后保留错误父链。对账重排有证据的消息，不改变消息 ID，也不删除未被覆盖的归档行。[投影回归测试](../../../../src/main/ai/agentSession/__tests__/ChildThreadProjection.test.ts)覆盖已提交提问与实时回复的边界，以及已保存错误顺序的修复。

预热只尽力完成，因此 [child 附着](../../../../src/main/ai/agentSession/__tests__/AgentSessionRuntimeService.child.test.ts)等待共享连接任务，并在订阅前重新核对订阅及连接归属。根连接就绪不代表 child 的配置和原生构建已经完成：附着到执行中的 subagent 时，要等待其投影就绪或工具、归属会话终止，避免过早回退丢弃订阅。历史 child 的原生初始化失败不使健康的父会话或兄弟会话失效，不替换其模型，也不改写已完成任务的结果。原生重开测试保留关系身份，并允许后续重开时重试；桌面连接测试保留可读的产品历史，并防止可恢复的启动诊断导致父连接反复重建。这些聚焦检查不能替代 Electron 或强制崩溃验收。

产品内容复用 `agent_session_message` 及其既有服务。首轮 child 归档采用独立 `agent_session` 容器和消息树根，仅沿用既有 `background` 分类使其不进入普通会话导航，不新增 `subagent` 会话类型。这是产品存储所有者，不是创建另一个原生 root、schedule 或跨会话投递。进入通用 session-open/input 路径前，先按 child 已保存的原生关系解析 Runtime 访问。不复制父消息前缀，也不把 child 节点合进父级普通选中路径。

只保存重开和展示消费的事实：child 归档身份 `(parentContextId, nativeThreadId)`、其所有权与工具调用来源，以及有证据的来源到产品映射/断点。Child 从父上下文继承 backend。运行时观察协议保留 `Subagent.id`；SDK 局部的 task 或 agent ID 留在适配器内，通过其原生 handle 恢复，不再成为第二套持久化归档身份。Child 来源映射、移除记录、组合关系和断点保存在强类型的 `checkpointMapping.child` 命名空间中；投影写入保留 `checkpointMapping.fork`。工具调用来源可以缺省，不能授权控制。不可访问的关系不需要虚构原生上下文或可写归档。真实 child 输入使用消息上的 context 与原生输入身份，不增加 input/attempt 表、原生 transcript 镜像或通用 run 表。

归档容器从其所有权关系继承产品访问权限，不能凭调用者提供的 ID 或 `type: background` 授权。查询、通用控制、搜索/导航和后台 GC 必须区分这种所有权与定时任务会话。父分支选择不能改变 child 写入目标；复制分支不能复制现有 child 的控制权。删除、备份和保留必须共同保护关系、归档及原生所有者。关系/GC 消费者审查是 P3-B 的生产门槛，不能假定既有 background 分类已经提供这些保证。

需要回填时使用追加 schema migration 和仅操作数据库的 Seeder。已有内嵌 child parts 保持可读。只提升能够验证的原生身份和映射；工具结果文本、内容相同或单个 tool-call ID 都不足以作为依据。未验证的旧内容保留为历史展示，不新增输入权限。原生 loader 在 seed 事务外验证候选；迁移从不创建或运行 harness。

启动写入者前，为每个已迁移 child 选定并保存唯一投影路径。父级可以保留旧历史内容，同时让新观察到的 child 走新路径，但同一 child 不能由两条路径同时写入。发布关联后，工具卡片读取所链接的归档；内嵌旧内容保留为历史快照，不成为第二条实时流。切换后发生失败或恢复不确定时，封闭该路径并修复，不重新启用旧 flow writer，也不重新提交输入。已迁移消费者获得覆盖后移除 Pi child flow 路径；CC 旧路径保留到其独立迁移。

##### P3 聚焦验证矩阵

| 场景 | 必须观察到的结果 | 验证所有者 |
| --- | --- | --- |
| 消息/工具参数仍为 partial 时附着；缩短或替换内容；重复 Durable 快照 | 统一消息模型反映累积值，继续流式更新，仅凭实际证据结束；不重复导入归档，也不被旧 reader 覆盖。 | 使用真实 `readUIMessageStream` 与 Pi/Durable 适配器观察的投影；AC13。 |
| 一次同步突发超过 100 帧，随后压缩或替换 preview | 明确出现 gap，视图收敛，原生已提交 entry 只对账一次。不可恢复内容保留可见断点，不虚构历史。 | `ThreadFeed`、Pi 历史桥接与真实 DB fixture；AC14。 |
| Child 继续运行时 reader/reducer 或 DB 写入失败 | 其他 Thread 继续；不重复 enqueue/刷日志、不虚报持久化完成、不重复模型/工具调用。修复复用原生所有者和身份。 | 使用真实 DB 的宿主故障注入；AC14、AC15。 |
| Sink/写入延迟时替换 observation；附着边界交错交付 replay 与 live | 旧的已接纳写入保持原目标；退役回调不覆盖新视图，每个来源更新只应用一次，保留合法重复文本。 | 协调器/传输竞争 fixture；AC9、AC15。 |
| 父结束、其 accumulator 被移除，或两个窗口中的一个关闭 | Child 输出由一个 Main observer/writer 持续处理，剩余窗口与已存归档一致。 | Electron 与投影所有权断言；AC5、AC6。 |
| 父结束后冷启动重开并续接同一 child | 恢复父所有权及产品 ID，保留历史，新结果由原生所有者报告一次。父所有者缺失时允许读历史，但不能回退为可写 root。 | 真实 Pi 文件/DB 与 Electron；AC10、AC12。 |
| 升级父级内嵌的旧内容、切换分支，随后删除或备份所有者 | 已证明关联只迁移一次，未验证内容保持可读；活跃/保留的 child 归档与原生数据不被当作可丢弃 job 清理。 | 生产 migration/Seeder 与生命周期 fixture；AC8、AC9。 |
| Partial 输出或终态持久化期间关闭 | 访问消失前完成原生尾部证据交接；已接纳产品写入完成，或明确保持未解决。区分正常重开与强制进程丢失。 | 原生/store 关闭 fixture 与 Electron；AC6、AC14、AC15。 |
| 运行一个和十个长输出 child，同时其他兄弟视图保持静止 | 普通更新仅包含变化的 child Item/part，不重写父 parts、不重新获取完整归档，也不重新渲染未变化兄弟。在相同 fixture 下记录 IPC 字节、写入批次和渲染次数，并与旧 flow 比较。 | Electron 性能场景；AC16。 |

## Alternatives considered

- 让 `submit` 返回唯一输出流：不采用，因为排队输入、原生自发工作、重连和 child 流不共享该生命周期。
- 再增加 `Backend` 抽象或为每种原生效果建立字符串矩阵：不采用，因为已配置的 `AgentRuntime` 已负责访问，消费者仍需要明确的原生语义。
- 把创建、工具、历史编辑、fork、resume 和委派控制放进强制接口：不采用，因为当前原生能力与所有权不同。在证明公共用途前保留强类型适配器扩展。
- 公开内部 epoch、revision、attempt 或原始 SDK payload：不采用，因为来源映射属于适配器，投递和投影协调属于宿主；增加字段不会创造持久保证。
- 重试未知输入、最后一个访问释放时 dispose，或用本地标记模拟原子 idle 接纳：不采用，因为这些做法会丢失证据，或与适配器不拥有的工作竞争。
- 把 Durable 表接到 `DbService` 后面，或实现通用宿主 `Storage`：P1 不采用，因为原生异步提交／恢复与 Cherry 同步业务事务具有不同所有者；复用独立文件中的既有原生 backend。
- 用展示消息充当原生历史，或只保留最新 resume token：不采用，因为这种投影无法恢复原生分支状态、队列、部分创建结果及准确原生载荷。
- 为编辑／分支另建 context 树，或通过普通消息前序表达 spawn：不采用，因为现有产品消息树已经负责分支导航，而 child 执行具有独立所有权和输入路由。
- P1 强制增加独立 input/attempt 表或逐消息 `contextId`：本阶段不采用。逻辑身份无需独立表；复用已提交消息及最少私有输入身份，评估会话/分支锚点绑定。独立保留输入需要具体消费者证明必要性。
- 把 child 内容及其流生命周期保留在父消息内，只增加节流或订阅包装：P3 不采用，因为所有权、恢复和完整父消息发布仍然耦合。每条 child 消息复用 SDK reader 仍是所选设计的一部分。
- 仅因 SDK 输出快照就另建 child 消息结构或替换其 parser：不采用，因为既有产品模型与增量 parser 可以复用；快照输出不决定传输粒度，也没有测量依据支持替换 parser。
- 长期保留两套桌面观察协议，或仅给 child 路由改名：前者眼下改动最少，但会重复维护附着、gap 和终态处理；后者保留了这种重复。让两个真实生产端共用交付路径，同时保持各自的执行所有者。
- 把更大的 observation buffer 或不等待的 sink 当持久日志：不采用，因为同步突发和原生压缩仍可能移除中间事实；归档对账需要原生身份及覆盖证据。
- 把 child 行插入父级普通消息路径，或为每份 child 归档创建新的原生 root：不采用，因为两者都会改变所有权和续接语义。复用独立产品归档，但不授予独立执行所有者身份。

## Verification

- AC1 — 共享原生所有权、身份校验与缺失上下文严格拒绝由 `packages/agent-runtime/src/contracts.ts`、`packages/agent-runtime-pi-durable/src/runtime.ts` 与 `src/main/ai/agentSession/durableNativeContext.ts` 实现，并由 `packages/agent-runtime-pi-durable/tests/runtime.test.ts` 与 `src/main/ai/agentSession/__tests__/nativeContext.test.ts` 验证。
- AC2 — 忙碌策略、去重、未知结果与释放竞态下的输入回执归属由 `packages/agent-runtime/src/contracts.ts` 与 `src/main/ai/agentSession/nativeSubmission.ts` 实现，并由 `packages/agent-runtime-pi-durable/tests/contract/inboundCases.ts` 与 `src/main/ai/agentSession/__tests__/nativeSubmission.test.ts` 验证。
- AC3 — 快照优先的有序多观察者投递及显式溢出/缺口/停止语义由 `packages/agent-runtime/src/observation.ts` 与 `src/main/ai/agentSession/ThreadMessageProjection.ts` 实现，并由 `packages/agent-runtime/tests/observation.test.ts` 与 `src/main/ai/agentSession/__tests__/ThreadMessageProjection.test.ts` 验证。
- AC4 — 单次句柄释放与宿主关闭及持久化重开的边界由 `packages/agent-runtime-pi-durable/tests/shutdown.test.ts`、`packages/agent-runtime-pi-durable/tests/runtime.test.ts` 与 `packages/agent-runtime-pi/tests/session.test.ts` 验证。
- AC5 — 子观察在父消息完成后继续存活且不重复原生结果投递由 `src/main/ai/agentSession/ChildThreadProjection.ts` 实现，并由 `packages/agent-runtime-pi-durable/tests/contract/childCases.ts`、`src/main/ai/agentSession/__tests__/ChildThreadProjection.test.ts` 与 `src/main/ai/agentSession/__tests__/ThreadMessageProjection.integration.test.ts` 验证。
- AC6 — 桌面归档保留、已捕获输入身份、观察隔离与刷盘/停止范围由 `src/main/ai/agentSession/AgentSessionRuntimeService.ts` 与 `src/main/ai/agentSession/RootMessageProjection.ts` 实现，并由 `src/main/ai/agentSession/__tests__/AgentSessionArchivePersistence.integration.test.ts` 与 `src/main/ai/agentSession/__tests__/AgentSessionRuntimeService.projection.test.ts` 验证。
- AC7 — 相同文本、转向输入、本地命令、中止与延迟回执的证据归属由 `packages/agent-runtime-pi-durable/tests/contract/inboundCases.ts`、`packages/agent-runtime-pi-durable/tests/followups.test.ts` 与 `src/main/ai/agentSession/__tests__/AgentSessionDeliveryService.test.ts` 验证。
- AC8 — 含数据前向迁移、已提交输入绑定不可变与按上下文隔离的启动清理由 `src/main/data/db/__tests__/agentNativeContextMigration.test.ts`、`src/main/data/db/__tests__/agentThreadModelUpgrade.test.ts` 与 `src/main/ai/agentSession/__tests__/durableNativeContext.fsFailures.test.ts` 验证。
- AC9 — 独立子归档持久化与分支隔离守卫由 `src/main/ai/agentSession/ChildThreadProjection.ts` 实现，并由 `src/main/data/services/__tests__/AgentChildArchive.test.ts` 与 `src/main/ai/agentSession/__tests__/ChildThreadProjection.test.ts` 验证。
- AC10 — 持久化父子所有权恢复及不将无主历史子归档升级为可写根会话由 `src/main/ai/agentSession/__tests__/AgentSessionRuntimeService.child.test.ts` 与 `src/main/data/services/__tests__/AgentChildArchive.test.ts` 验证。
- AC11 — Durable 重开、崩溃清扫恢复、被动对账与不重复上报由 `packages/agent-runtime-pi-durable/tests/contract/durabilityCases.ts`、`packages/agent-runtime-pi-durable/tests/fake/crashSweep.test.ts`、`packages/agent-runtime-pi-durable/tests/recoveryConfiguration.test.ts` 与 `src/main/ai/agentSession/__tests__/recoverSessionDeliveries.test.ts` 验证。
- AC12 — 根与子流程权限、单次用量记账、投递收尾与保留分支编辑/分叉由 `src/main/ai/agentSession/__tests__/AgentSessionUsageAttribution.test.ts`、`src/main/ai/agentSession/__tests__/AgentSessionDeliveryService.branch.test.ts` 与 `src/main/ai/agentSession/fork/__tests__/publication.test.ts` 验证。
- AC13 — 重复快照、实时分片、替换与工具参数变化下的共享产品消息收敛由 `src/main/ai/agentSession/ThreadMessageProjection.ts` 实现，并由 `src/main/ai/agentSession/__tests__/ThreadMessageProjection.test.ts` 与 `src/main/ai/agentSession/__tests__/RootMessageProjection.test.ts` 验证。
- AC14 — 溢出/压缩/重开对账与归档失败隔离由 `src/main/ai/agentSession/__tests__/ChildThreadProjection.test.ts`、`src/main/ai/agentSession/__tests__/AgentSessionArchivePersistence.integration.test.ts` 与 `packages/agent-runtime-pi-durable/tests/projection.test.ts` 验证。
- AC15 — 替换观察前的写入排空、退役回调拦截、重放与实时去重及消费者故障隔离由 `packages/agent-runtime/tests/observation.test.ts`、`src/main/ai/agentSession/__tests__/ThreadMessageProjection.test.ts` 与 `src/main/ai/agentSession/__tests__/AgentSessionRuntimeService.projection.test.ts` 验证。
- AC16 — 增量更新及 1/10 个独立线程的投影开销由 `src/main/ai/agentSession/__tests__/projectionCost.test.ts` 与 `src/renderer/hooks/agent/__tests__/useAgentChildProjection.test.ts` 验证。
- AC17 — 根与子共享快照/补丁订阅收敛由 `src/main/ai/messages/MessageProjection.ts` 与 `src/renderer/services/aiTransport/MessageProjectionService.ts` 实现，并由 `src/renderer/services/aiTransport/__tests__/MessageProjectionService.test.ts` 与 `src/renderer/hooks/agent/__tests__/useAgentChildProjection.test.ts` 验证。
- AC18 — 聊天（`src/renderer/pages/home/useChatRuntimeState.ts`）、智能体（`src/renderer/pages/agents/useAgentChatRuntimeState.ts`）、快捷助手（`src/renderer/components/quickAssistant/home/QuickAssistantView.tsx`）与划词（`src/renderer/windows/selection/action/components/ActionGeneral.tsx`）均通过 `useProjectedStream`（`src/renderer/hooks/useStreamCommands.ts`）消费共享投影且渲染层无 `readUIMessageStream` 调用方，由 `src/renderer/hooks/__tests__/useChatWithHistory.test.ts`、`src/renderer/components/quickAssistant/home/__tests__/QuickAssistantView.test.tsx` 与 `src/renderer/windows/selection/action/components/__tests__/ActionGeneral.test.tsx` 验证。

## Consequences

AC17–AC18 属于后续桌面观察方案，不属于已完成的 P3-A/B/C 证据。Root 迁移必须覆盖额外的 SDK transport 消费者和复用的 execution ID；仅共享 child 补丁类型不能证明行为一致。这项交付改动不解决原生历史缺口，也不解决下述同一 child 消息排序问题。

Rebase 后的验证发现了一次同一 child 续聊时已有消息顺序的偶发失败。后续定向运行和不同流速探测均通过，但没有生产代码修复，根因仍未确定，P3 验收仍受此阻塞。PR 保持 Draft，并保留失败运行的证据。

P3 不能根据 current-view 观察宣称 token 历史无损。Pi 现已提供实时到原生的映射、最终可读归档边界及 child 所有者恢复；原生保留不完整仍会限制 gap 后的修复能力。Child 归档在接纳、回收站/恢复、外键删除和原生文件保留方面继承 root 所有权，不继承定时任务策略。备份迁移位置后，如果原生父路径不再匹配，则在能证明所有权前保持只读。强制崩溃和可比较的一/十个 child 性能测量仍未完成；实现本身不证明性能收益。

精确任务取消和宿主跨 harness 编排仍是方案。可选 child/input 字段让受限访问可以表达，但不代表已有每种 harness 的适配器，也不从恢复的历史授予控制权限。Pi child 续接需要所有者的 loader，并保留原生报告策略。上下文保留到 shutdown 会增加内存占用；无法取消的 preflight 可能无限推迟关闭。归一化视图省略原生数据，背压下还可能丢失中间事件。Durable 的内存逻辑输入映射本身不能持久保存其与 Cherry 消息的关联。把这些限制当作公共类型已经解决的问题，会让纸面抽象强于实际实现。

独立原生 store 会增加协调备份/删除的工作，也会保留部分重复展示文本。复用消息要求已提交版本不可变、输入身份仅由 Main 管理；删除恢复证据或重试编辑后的内容会破坏关联。未来的载荷快照同样需要明确消费者及保留政策。P1 fixture 已在 Node 下覆盖严格打开已有 store、Durable store 身份标记及带真实数据的数据库迁移。所选原生 SQLite driver 在 Electron 中的支持仍是生产门槛。

将平铺的 Agent 会话归档与 `topic`/`message` 收敛，需要明确迁移、分支选择、原生绑定和 child 历史规则。复用树结构不代表其删除、历史构造或路由行为已经适用于原生 agent 执行。
