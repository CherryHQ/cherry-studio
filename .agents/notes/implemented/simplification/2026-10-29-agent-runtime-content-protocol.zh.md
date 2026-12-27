# Agent Note: Runtime 观察统一使用 AI SDK 内容协议

Status: implemented

[English](2026-10-29-agent-runtime-content-protocol.md) | 中文

## 问题

目前 Runtime 适配器先把原生内容转换为 `ContentItem`，Main 再将这些 item 转回 AI SDK chunk 和消息。`MessageItem`、`ToolCallItem`、`ToolResultItem` 重复定义了 Cherry 已经使用的内容模型。这还会丢失原生 block 顺序：Pi 分别收集文本和工具调用，Claude 则为每个 block 生成一个 item。子会话投影随后把这些来源 item 当成独立的显示消息。

由此暴露的问题有不同根因。重复显示助手标题源于来源与消息的粒度不一致；工具进度不显示源于 preliminary 输出处理和存档/实时数据的优先级；子任务仍运行却显示结束源于使用了父任务的活动状态。替换内容类型解决第一处转换边界，同时必须保留另外两类问题已经单独验证的修复。

本方案部分取代[公共 Runtime 契约](../architecture/2026-10-17-agent-runtime-contract.md)中的内容表达和 reader 位置、[harness 边界](../architecture/2026-10-17-agent-harness-boundaries.md)中排除 AI SDK 的约束，以及 [Claude 迁移](../architecture/2026-10-27-agent-runtime-claude-code.md)中的内容转换。原有执行、输入接纳、原生存储、子任务所有权和产品交付契约继续有效。已批准的迁移已分布在对应栈层实现；剩余验收证据完成之前，本文继续保留 proposed 状态。

proposed [运行时边界所有权后续方案](2026-11-05-agent-runtime-boundary-ownership.md)通过补齐输入、子线程访问和原生控制事实，并收敛其桌面资源所有者，补充本文的内容契约。SDK 内容表示、来源到产品消息的组合、持久化及已记录证据仍归本文；后续方案不把未完成验收标记为完成。

该后续方案的 2026-11-06 修订明确拟撤去公开 InputState.response、ThreadSnapshot.coverage 和 Claude 重复归档输出。现有 aliases、实际响应到产品回复的计费关联、SDK 内容、历史保留算法及唯一产品写入者继续保留；旧批准和证据不覆盖这些新增删除项。

## 决策

### 1. 复用 SDK 模型，保留观察契约

标准内容变化使用 `UIMessageChunk`，累积后的内容使用 `UIMessage`。Harness 中立意味着不依赖 Pi、Claude SDK、Electron 和 Cherry 产品实体，并不要求排除可复用的内容协议。显式依赖仓库固定的 `ai@6.0.185`，执行 SDK reader 的包需要声明运行时依赖。不要把 SDK 类型复制成另一套本地内容 union，也不要给这些包引入 React。

[SDK 流协议](https://ai-sdk.dev/docs/ai-sdk-ui/stream-protocol)和 [reader 文档](https://ai-sdk.dev/docs/ai-sdk-ui/reading-ui-message-streams)说明了这种模型的复用方式。其当前页面描述的是更新版本，因此实现兼容性必须核对已安装的 `6.0.185` 源码，尤其是 `ui-message-chunks.ts`、`ui-messages.ts` 和 `read-ui-message-stream.ts`。

第一轮迁移采用下述内容观察结构。[Timeline 契约](../../implemented/architecture/2026-11-19-agent-session-timeline-and-context-transfer.md) 已替换这套观察结构，并保留 SDK 内容模型。

```typescript
import type { UIMessage, UIMessageChunk } from 'ai'

type RuntimeMessage = UIMessage<{
  completeness: Completeness
  inputId?: InputId
}>

type ContentObservation =
  | { type: 'message.upsert'; message: RuntimeMessage; replaces?: readonly ItemRef[] }
  | { type: 'message.remove'; ref: ItemRef }

// ThreadSnapshot.messages: readonly RuntimeMessage[]
// Adapter content input: UIMessageChunk or an authoritative RuntimeMessage.
```

`RuntimeMessage` 只是 SDK 泛型的具体化，不再重新定义文本、推理或工具。现有 `completeness` 事实表示原生消息是否完整，不表示执行成功。`inputId` 仍然表示有证据支持的、已放入上下文的用户输入，不是助手回复的唯一所有者。`InputState`、`Activity`、`Subagent`、覆盖范围、gap 和观察关闭状态继续放在内容 parts 之外。

第一轮迁移明确保留 `observe()` 的 snapshot/upsert 形式。具有原生 delta 的适配器向共享内容累积器输入 SDK chunk，订阅者接收 SDK 消息；不另加一个公开的原始 chunk 订阅。因此，“使用 SDK 协议”不等于“通过 Electron IPC 发送 SSE”，也不等于“每个观察者都运行一个 parser”。这项内容依赖不会恢复已删除的 AI SDK model-call port：模型执行继续经过原生 harness 及其网关绑定。

### 2. 在共享来源处累积一次内容

演进现有 `ThreadFeed` 来源，不再新建第二个流管理器。其内容辅助实现对每条流式原生助手消息使用 `readUIMessageStream`，随后才向观察者分发。Pi 和 Claude 适配器将原生 delta 映射为标准 chunk。Durable 可以直接从原生 watch 发布权威 SDK 消息值；快照生产者不必人为制造 token delta。

```mermaid
flowchart TD
  H[Native harness events or snapshots] --> A[Typed adapter]
  A -->|UIMessageChunk or UIMessage| F[ThreadFeed shared content state]
  F -->|snapshot and message updates| M[Main product projection]
  M --> D[Existing message archive and checkpoint mapping]
  M --> P[Shared ai.projection snapshot and patches]
  P --> R[Renderer]
```

来源拥有 SDK reader 生命周期和标准化消息状态，但不拥有原生执行调度、输入接纳、重试或任务完成逻辑。Main 继续拥有产品消息身份、分组、展示元数据、持久化和共享发布服务。Renderer 消费投影后的消息，不再推断原生消息分组。

`ThreadMessageProjection` 删除 `ContentItem` 解析、工具结果关联、文本前缀差分和每个 item 的 SDK reader。仅保留调用者仍需要的职责；简单的订阅转接可以直接收回调用者。Pi root 和 Durable root 改为消费权威消息视图后，删除 `ThreadProjection` 的“累积 item 转 chunk”逻辑。`RootMessageProjection` 仍有真实职责：多条原生消息可以属于一条产品回复，原生内容替换后也必须保留这个归属。

后续增量优化保留这些所有权和现有 SDK/IPC 契约。普通 upsert 只投影发生变化的原生消息，reducer 将变化消息直接返回给 root 消费者。完整快照、替换和显式显示元数据失效仍保留完整协调语义。即使原生正文未变化，Claude 审批、提醒过滤、思考耗时和刷新的 MCP 标签也必须仍然可见。Root 组合按产品回复索引有序来源 ID，不存储第二份正文；恢复和 checkpoint 格式保持兼容。快照缺席绝不作为显式产品历史删除向下游转发。

验证在优化前后使用相同的固定事件序列，覆盖短／长历史以及一个／十个独立投影。记录总耗时、CPU、单事件延迟、装饰工作量和转发消息数；时间数据作为证据，不作为 CI 阈值。契约测试覆盖顺序、规范 ID 替换、仅元数据变化、消费者失败及独立子任务生命周期，并用冻结的原生 transcript 语料重放验证持久化和重新打开。本轮保持共享发布复制、80 ms 周期及终态持久化屏障不变。这些测量不证明模型延迟、Electron 渲染成本或崩溃恢复。

### 3. 区分原生消息、part 和产品回复

一条观察到的 SDK 消息对应一条原生会话消息，不对应 token、content block、工具结果、整个 Thread 或任意一次 run。文本、推理和工具调用在 `parts` 中保留原始顺序。工具结果更新拥有该调用的助手消息中的工具 part。工具进度使用带 `preliminary: true` 的 `tool-output-available`，最终结果清除此条件。一个工具结束不代表整条助手回复结束。

| 身份 | 规则 |
| --- | --- |
| `Thread` | 拥有独立内容视图，包括父任务结束后继续运行的后台子任务。 |
| `UIMessage.id` | Thread 内标准化原生消息的稳定身份，不是 block 下标。 |
| SDK 文本/推理 part ID 和 `toolCallId` | 在有效的消息/线程范围内定位 part。保留原生调用身份或显式映射后的身份，不能从显示文本推导。 |
| `InputState.response` | 继续引用有证据支持的终态原生消息。多个输入可以共享它；其定位使用与内容相同的别名映射。 |
| 产品消息 ID | 由 Main 拥有，重连后保留。多条原生消息可以映射到同一条产品回复。 |
| 原生 entry/UUID/task 身份 | 恢复、撤回或计费需要时，继续保留在类型化的适配器来源映射和现有 checkpoint 中。 |

不能一并删除 `ItemId` 和 `ItemRef`：behavior 历史、fork 锚点和回复关联仍在使用来源身份。应删除自定义内容分支及其导出，不删除无关的身份契约。SDK 内容也不替代 `agent-behavior` 的执行/历史事实或原生模型上下文。

Main 必须对 root 和 child 使用相同的回复归属规则。已经放入上下文的可见用户输入建立会话边界，刚收到但仍排队的输入不会建立边界。工具步骤留在已确定的回复中。Steer 放入上下文后可以按现有输入边界行为拆分可见回复；follow-up 创建后续回复。快照刷新、压缩和重连必须保留已记录的归属。不能只因为 role 相同就合并所有相邻助手行：隐藏输入、重试和分别完成的回复都需要有证据的边界。无法恢复历史归属时，保留原有的独立消息并明确恢复限制，不虚构合并关系。

将 `buildAgentChildFlowProjection` 临时放在 Renderer 的分组逻辑迁入 Main 的统一组合流程，然后删除 Renderer 对来源 item 的重新分组。Renderer 仍然负责布局，但实时、重新打开和另一个窗口看到的回复边界必须一致。

### 4. 映射已接入的 harness，不重建它们的调度器

| 适配器 | 原生证据与拟采用的映射 | 恢复及限制 |
| --- | --- | --- |
| Pi | `runtimeProjection.ts` 接收原生消息 start/update/end 和 `input_placed` / `input_settled`。保留一条消息中 block 的顺序；将工具结果关联到调用，真正的 delta 使用 SDK chunk。模型消息结束不代表智能体工具循环结束。 | 保留原生 entry 到 live 的别名和 child-origin 过滤。重新绑定/压缩可能使 live 身份失效；不能证明等价时明确发出 mapping reset。 |
| Pi Durable | `projection.ts` 读取 `ConversationView`、`pi.live`、generation attempt、tool slot 和已提交 entry。直接生成 SDK 消息快照；即使调用已经提交，也继续展示 preliminary 工具输出。 | 用 task/entry 证据替换预览。重复 watch 快照保持幂等。重试或有歧义的 preview-to-entry 关联不能通过文本匹配复用身份。原生 run 元数据继续用于 behavior 和结果/用量归属。 |
| Claude Code | `projection.ts` 接收 `message_start`、带下标的 content block、assistant/user UUID、result 和显式撤回。将 block 保留在同一条 SDK 消息中；把原生 tool-result block 映射回拥有调用的消息。 | 保留 live-to-committed 别名、UUID 撤回、部分输出中止事实、command/input 关联，以及网关计费使用的原生回复 ID。原生 API 消息 ID 不等于产品回复 ID。 |

通过 SDK part 和类型化元数据保留文件、图片、引用、推理元数据、结构化结果、工具输出详情和错误内容。可移植的 native-to-SDK 映射属于适配器。Cherry 特有的 MCP 展示名称、任务卡片、业务错误展示和网关记账留在 Main。`ClaudeMessageMetadata` 不应再重建公共模型丢弃的内容，应收敛到真实的产品装饰和控制职责。观察范围之外缺失的工具调用不意味着可以虚构调用：支持时从原生历史恢复，否则保留已有证据并报告 gap。

实现范围是这三个已经接入的适配器。更广的 harness 对比仍由[证据文档](../testing/2026-10-17-agent-harness-evidence.md)维护；本方案不新增通用 run、spawn 或 stop 接口，也不以 Pi 或 Claude 测试声称 Codex/ACP/DSH 已验收。

### 5. 保留顺序与恢复语义，不广播原始 token 流

来源状态变化、SDK reader 结果、原生快照替换和终态事实都必须经过同一个串行发布边界。发布的快照覆盖订阅交接屏障之前的全部来源变化，后续消息在其后交付。输入终态事实不能越过对应内容更新。停止一个订阅只解除该订阅者，不取消执行或其他观察者的 reader。

替换来源时，先隔离旧 reader 的回调，再接受新值。已安装 SDK 的 `UIMessage` seed 不会恢复活动文本 ID 或部分工具参数缓冲区。因此，重新打开或替换部分原生消息后，必须根据原生证据重建合法的 start/delta 序列，或者继续发布权威 SDK 消息值。不能向刚 seed 的 reader 直接发送剩余 delta。重建时可以保留上次发布的视图，直到替换完成；不能发布一条瞬时空消息。

观察者溢出沿用有界的 `gap` 后接 snapshot 机制，发生在内容累积之后。窗口重连订阅 Main 已保留的视图，不创建新的原生订阅或 reader。进程重启使用原生存储和已持久化的产品映射，显示消息不是原生执行 checkpoint。必须区分显式来源删除与压缩/current-view 快照中的缺席；后者不能删除保留的产品历史。

保留当前 `ai.projection` snapshot/patch 传输、revision 检查、批处理和独立 child target。Main 将 SDK 消息值差分为已有窗口更新。SDK 快照复制存在成本，但目前没有测量证明它是主要瓶颈；替换 parser 或传输前先测量。Root 结束不能 flush、关闭或完成仍在运行的 child 来源。

### 6. 切换内容与存储时保留已有历史

原生存储继续作为原生恢复的权威来源。`agent_session_message` 继续存储 Cherry 消息内容，现有 context checkpoint 保留原生到产品的关联。本迁移不新增 input ledger、subagent 关系表或第二套 transcript 存储。

修改 writer 前，使用有代表性的原生 transcript 和已有数据的产品存档分别重放新旧路径。比较可见内容及顺序、调用与结果、富内容 part、输入结果、来源撤回和回复归属。比较规范化结果，不比较原始事件数或偶然生成的临时 ID。单独记录预期差异：合并助手展示和恢复进行中的输出是预期改进；丢失文本或改变失败状态不是。

现有 checkpoint 包含 block/item 身份，root 消息还包含 part offset，不能直接解释成整条消息的身份。按现有含义读取，仅转换有原生 entry/UUID/block 证据支持的关联，并为新的 checkpoint payload 标明版本。保留已有产品行 ID、分支边、submission 链接和存档内容。旧的拆分行可以在 Main 视图中组合，不破坏性合并数据库行；物理行合并迁移不在本次范围内。原生历史不可用时，已有存档仍可读取，不改写不确定的关联。Checkpoint 和变更消息继续通过 `DbService.withWriteTx` 原子写入。

每条原生线程只切换一个内容生产者。差分重放测试可以同时运行两个转换器，生产环境不能同时发布旧 item 和新 SDK 消息。Root 和 child 重新订阅后应得到相同的 Main 视图和持久化内容。所属消费者完成迁移后，再删除过时转换器和 Renderer 临时分组。采用 SDK 内容模型本身不需要重写原生存储或修改依赖补丁。

### 7. 放回各自所属的栈层

已于 2026-10-29 核对远程 PR 的 base 和 head。下表中的各层均未合并；当前检出的桌面端 head 为 `63eb7c3777dc`。整个栈以 `main` 为根，#21910 下方是重放修复 #22413 和 Pi 依赖升级 #21743。真正改写栈前需重新核对远程 head。

| 栈层 | 本层负责的修改 | 验证责任 |
| --- | --- | --- |
| [#21910](https://github.com/CherryHQ/cherry-studio/pull/21910)，`feature/agent-runtime-harness-adapters` | 内容契约决策、显式 SDK 依赖、`ThreadFeed` 累积、Pi/Durable 包映射、导出和包 README。这是最先调整的实现层。实现前按 Spec-first 流程发布 proposed Spec，不把决策藏在桌面端 PR。 | 包 build/typecheck；公共观察和原生适配器契约测试。 |
| [#22010](https://github.com/CherryHQ/cherry-studio/pull/22010)，`feature/agent-runtime-input-correlation` | 将 `InputState.response` 和别名处理关联到消息身份，不改变输入接纳或成功语义。 | 共享回复、steer/follow-up、终态与内容顺序、重启关联测试。 |
| [#22107](https://github.com/CherryHQ/cherry-studio/pull/22107)，`feature/agent-runtime-pi-root` | Pi 桌面端通过现有 chunk 传输消费 SDK 消息。临时 `ThreadProjection` 桥接保留到 #22856 引入 root 消息来源消费者时删除。 | Pi root 流式、工具、错误和输入边界消费者。 |
| [#22689](https://github.com/CherryHQ/cherry-studio/pull/22689)，`feature/agent-runtime-child-projection` | 简化 `ThreadMessageProjection`；接入 Main 的 child 回复组合、存档/checkpoint 兼容和独立进度。已完成的 Pi child 渲染修复按文件所有权放在本层。 | Child 投影、已有数据的存档、父子生命周期和 Renderer 消费者。 |
| [#22698](https://github.com/CherryHQ/cherry-studio/pull/22698)，`feature/agent-runtime-shared-projection` | 新消息值复用共享交付路径。保留现有 IPC/revision 语义，只有真实消费者不匹配时才修改生产代码。 | 重连、重复/缺失 revision、慢订阅者和多个窗口。 |
| [#22755](https://github.com/CherryHQ/cherry-studio/pull/22755)，`feature/agent-runtime-durable-behavior` | Durable SDK 快照/存档映射、桌面端 root/child 接线和 preliminary 输出。Root 在 #22856 前保留现有 chunk 传输；保留原生 run 元数据和共享 behavior。 | Watch 快照、工具、后台续接、原生重启和真实模型桌面行为。 |
| [#22809](https://github.com/CherryHQ/cherry-studio/pull/22809)，`feature/agent-runtime-claude-code` | Claude 包内容映射、archive 来源、撤回和有序原生元数据。 | Partial/live/archive 等价、中止、富内容和输入/回复关联。 |
| [#22856](https://github.com/CherryHQ/cherry-studio/pull/22856)，`feature/agent-runtime-claude-code-desktop` | 通过 `RootMessageProjection` 完成 Pi/Durable root 的 `messageSource: projection` 切换，收敛 `ClaudeMessageMetadata`，删除临时 chunk 桥接和 `PiStreamAdapter`。对齐由 [#22766](https://github.com/CherryHQ/cherry-studio/pull/22766) 拥有的迁移文档。 | Transcript 重放、root/child 桌面消费者和网关回复/计费归属。 |

依赖升级、网关执行、behavior 调度和消息树 schema 层不需要顺带重设计。下层契约变化时，对中间消费者做必要的机械迁移。每个生成后的 PR 都必须能基于各自验证过的父层构建，不能依赖栈顶修好无效的中间层。使用 `gh-stack` 重排，并为每个改写层重新运行显式变更范围和受影响检查。修改已按所有权分配到各分支。中间层的 Pi 和 Durable root 在 #22856 引入共享 root 消费者前保留现有传输；下层分别进行限定的包、消费者或文档验证。发布必须保留已有 PR base，并核对本地、远程和 PR head 身份。

### 8. 验证顺序

先验证包层：真实 SDK reader、确定性的原生适配器、重复快照、观察者溢出和 live-to-archive 身份变化。随后使用明确的测试文件过滤，运行现有 Main 投影及受影响 Renderer 测试。Checkpoint 兼容和原子写入使用已有数据的 SQLite fixture。脱敏重放样本覆盖文本/推理交错、多个工具、工具错误/拒绝、图片/文件/引用、中止、撤回、压缩和 steer 边界。

最后在隔离 Electron 实例中使用真实模型验收 Pi、Pi Durable 和 Claude：前台 child、父任务先结束、两个并行 child、用户续接 child、preliminary Bash 输出、部分文本、child 失败、关闭/重新打开窗口，以及工作未完成时的原生重启。确认 child 在实时和恢复视图中具有一致的产品回复组合、独立状态，且没有重复写入父消息的内容。针对一个和十个 child，测量 IPC 字节数、消息写入和发布频率，并与当前路径比较；不能预设线性成本或瓶颈。此前的 child 流式验收属于本地 bug 修复证据；需要针对本次协议迁移重新执行，才能计入验收。

### 9. 完成产品投影所有权收拢

#22856 中已获批准的后续重构移除仍保留 chunk 假设的正文所有者，不改变 SQLite schema、checkpoint v2、原生存储或共享投影 IPC。普通 AI SDK 执行保留 chunk reader。所有智能体驱动都提供权威消息；同时删除可选的驱动来源标志和智能体 chunk fallback。

`RootMessageProjection` 先逐个规范化原生 source，再展平 parts 并计算 checkpoint offset。它拥有宿主 data/approval 展示，包括先于原生内容到达的 ExitPlanMode 输入；原生工具结束后，移除它不能重新生成宿主卡片。`pipeMessageStream` 转发完整正文和执行元数据，不再独立保留 input、approval 或 data-part 副本。

终态 backend 同步保存 owning projection 的最新正文和 checkpoint。流关闭后，source 更新保留在投影中，直到这次提交。提交之后，包括异步保存后处理期间，更新会替换已存正文和 checkpoint。尚未打开的 steer continuation 将预留回复保留在投影中，等待对应行和流创建。持久化失败保留可读输出并明确交付失败，不遗留 pending recovery Promise，也不自动重新提交模型请求。

Pi 和 Durable 停止重复发送 `background-flow-chunk` 正文。生产者迁移后，删除后台 SDK accumulator 及 `flow_parts` 缓存和 Renderer 订阅。任务状态继续沿已有 task events 更新；child 正文仍由独立投影拥有。已保存的历史任务 parts 和 child archive 继续可读。

Claude 恢复区分初始历史基线与包含未交付原生执行事实的 overflow 基线。Typed observation 保留 live source ID 和 provisional replacement。先对账当前正文，再交付未处理的原生结果，按结果身份去重，并保留多输入共享结果及 steer 边界。Source-loss salvage 只按本轮真实原生 source ID 统计 assistant 输出；用户 prompt 和历史长答案不能满足本轮门槛。不从 idle activity 或 snapshot coverage 推断成功。

消费者读取同一当前视图：大型原生工具输出携带内容版本，替换使 Renderer 缓存失效；成功持久化后，读取交给已保存的消息。准备后的终态结果同时更新 Manager 保留的执行视图。原生会话重连保留回复已提交的事实。远程 reducer 在内容跨过引用阈值时接收 pinned bytes；回放在字节与时间预算内保留这些内容，reset 清除失效的消息关联。Slack/Discord 将已有空 draft 替换为本地化的处理中提示，首次空更新不创建 draft。网关响应 ID 与序列化到 wire 的 ID 一致，用量归属可补充，费用不变且不重复计费。不引入新的 projection manager、submission ledger、事件总线或执行状态机。

### 实现证据（2026-10-29）

- 已实现公共 SDK 累积器、三个适配器的内容映射、root 消息来源、Main child 回复组合和第二版来源 checkpoint。旧 Pi item-to-chunk 适配器及 Renderer 重新分组已删除。原生持久化和共享 projection IPC 保持原有契约。
- 针对内容迁移的包、Main/SQLite、Renderer 和投影交付测试通过；21 个可移植 fixture 和 83 个本机 transcript 重放案例通过，本机内容未提交。原生 Claude 桌面集成还验证了回复归属和计费。Node/web 及四个 Runtime 包的类型检查通过。
- 首轮 Durable 真实模型检查发现驱动漏声明内容来源：模型已有输出，但宿主选用了旧 chunk 消费者，丢弃了消息投影。最初的修复在连接前声明来源。已获批准的后续重构会彻底移除可选标志和智能体 fallback。Renderer 现有的空成功消息兜底生成了误导性的“无响应”错误，这是独立的 `main` 问题。
- Pi 从原生 custom-message 条目保留 behavior 子任务输入。Claude Code 2.1.311 的实时流会发送前台子任务的首条用户消息。后台子任务从 `task_started.prompt` 取得起始指令，以子线程 ID 标识。两条路径都能在读档前工作。恢复时，原生首条消息的 UUID 和实时来源对应同一条产品消息及其 parts。
- Pi 后台活动不再保持父回复流打开。Pi 和 Durable 的本地 `/goal` 回答使用宿主消息投影，在移除旧内容 chunk 消费者后仍保留命令回复。修复前复现了三项回归；修复后，相关桌面与 root 投影的 39 项测试通过。
- 通过网关调用真实 DeepSeek 模型，Pi、Durable 和 Claude 均通过后台子任务场景：父任务先结束，child 输出保持独立，组合后的一条 assistant 回复在窗口刷新后保留相同 ID 和内容。Pi 与 Durable 还呈现了部分文本和 preliminary Bash 输出；当前安装的 Claude SDK 转发完整 child 内容块，本轮未观察到 child 逐 token 增量或 preliminary Bash 输出。
- 增量投影验证补充了装饰／转发工作量上限、有序批量更新、装饰失败、仅元数据变化的 root/child 刷新和实时快照别名的契约覆盖。`projectionCost.test.ts` 在 20／1,000 条历史消息以及一个／十个独立投影下，为每个投影重放 40 次 upsert。1,000 条历史、十个投影场景中，装饰次数和转发消息数均从 400,400 降至 400，内容保持不变。这些是 Main 投影操作数，不包括原生 SDK 累积、IPC、数据库写入或 Renderer 成本。21 个可移植样本和 83 个本机 transcript 样本也通过了内容及持久化／重新打开检查。
- 更完整的 Electron 场景矩阵仍待完成。不能从上述检查推导崩溃恢复或跨平台验收；一个与十个 child 的 Electron 对比测量仍待完成。

### 后续重构实现证据（2026-11-04）

- 第 9 节已在 #22856 工作树中实现。Root source 规范化、提交归属、保留的执行视图及延迟工具结果版本在流关闭、成功持久化和连接重建之间保持一致。已移除智能体 chunk fallback、后台整正文累积及 `flow_parts` 缓存路径；没有新增数据库迁移。
- 使用生产迁移的 SQLite 回归覆盖活跃／关闭未提交／已提交／重连边界、显式撤回、预留 steer 回复及 host-first 审批结算。Claude SDK/CLI 对本地脚本化 HTTP provider 的集成验证覆盖超过 100 批积压后的恢复、终态恰好交付一次、后续输入，以及仅统计 assistant 输出的截断 salvage。包、Main、Renderer 和 Shared 消费者测试均使用明确文件过滤并通过。
- 独立复核发现了额外的执行／延迟结果缓存过期、重连丢失提交事实、远程 pin 提前删除及用户正文误用于 salvage 的问题。修复具有定向覆盖，包括真实 Renderer SWR facade 与生产远程 reducer。回放 pin 内容计入保留预算；回放淘汰后，journal 当前视图仍然可读。
- 使用 agent 拥有的隔离 Electron 实例验证了双窗口 root 替换、64 KiB 工具结果的可见替换／撤回、父回复完成后 child 继续更新、提交后的 root 修订，以及窗口重载后稳定的 child 回复身份。本次使用脚本化 runtime driver 和原生 child handle，经过生产 Main、SQLite、IPC 及 Renderer 代码。验收后已停止实例；本轮没有调用真实 provider、真实 IM 平台或远程设备，也未执行原生进程重启。
- Node/web 类型检查、限定范围 lint/format、Claude Runtime 包构建和文档检查通过。第 8 节更完整的真实模型 Electron 矩阵及一个／十个 child 成本对比仍待完成；不能仅凭这些改动声称性能提升。为剩余验收保留 proposed 状态。

## 考虑过的替代方案

- 为避免所有 SDK 依赖而保留 `ContentItem`：不采用，因为它重复定义了可用的通用内容模型，并引入有损转换。显式依赖 SDK 协议与 harness 中立并不冲突。
- 仅修改 Renderer 分组：适合作为局部修复，但来源粒度、重复转换和恢复所有权在不同消费者之间仍不一致。
- 向每个观察者和 Renderer 交付原始 chunk：本次不采用，因为会重复累积并使 snapshot/replay 交接更复杂。只有测量证明消费者需要时，再加入具有明确恢复契约的传输。
- 将整个 Thread 作为一条 SDK 消息：不采用，因为 follow-up、steer 边界、原生撤回和保留历史都需要多条消息。
- 用 SDK 消息取代原生存储，或删除别名/checkpoint：不采用，因为显示内容不保留原生执行状态、来源撤回或计费关联。

## 影响

将共享 SDK 累积器移到 Main 下方会改变资源所有权，SDK 升级也会成为 Runtime 协议兼容边界的一部分。缓慢或失败的解码不能无限阻塞原生执行，也不能留下被误判为成功的内容。现有 SDK 消息不会序列化活动 reader 的内部状态，因此部分输出的重启需要原生证据，不能盲目 seed。

改变粒度时，即使文本看起来正确，也可能破坏已保存的来源映射或计费关联。这些关系必须独立于视觉等价单独验证。未知的历史回复边界仍是明确限制；本方案不授权基于文本去重、删除数据库数据或虚构原生生命周期事实。大范围栈改写也会使先前的 review 证据失效，因此各层验证必须跟随真正改写后的范围。

## 验证

- AC1 — `packages/agent-runtime/package.json`、`packages/agent-runtime/tests/messageStream.test.ts` 与 `packages/agent-runtime/tests/observation.test.ts` 采用 AI SDK `UIMessage`/`UIMessageChunk` 类型，并从公共运行时契约移除 `ContentItem`/`ToolCallItem`/`ToolResultItem`。
- AC2 — `packages/agent-runtime/tests/messageStream.test.ts`、`packages/agent-runtime-pi-durable/tests/projection.test.ts` 与 `packages/agent-runtime-claude-code/tests/projection.test.ts` 保留原生文本/推理/工具顺序、增量更新及工具过程输出。
- AC3 — `packages/agent-runtime/tests/observation.test.ts`、`packages/agent-runtime-pi-durable/tests/pendingObservation.test.ts` 与 `packages/agent-runtime-claude-code/tests/observation.test.ts` 验证了快照先行有序观测、溢出缺口/快照恢复、替换/移除与旧读取器隔离。
- AC4 — `src/main/ai/agentSession/__tests__/RootMessageProjection.test.ts`、`src/main/ai/agentSession/__tests__/ChildThreadProjection.test.ts`、`src/renderer/hooks/__tests__/useHistoryReplies.test.ts` 与 `src/renderer/services/aiTransport/__tests__/MessageProjectionService.test.ts` 验证了根与子会话在实时输出、steer/追问、重开及多窗口下共用回复边界。
- AC5 — `src/main/ai/agentSession/__tests__/nativeSubmission.test.ts`、`src/main/ai/agentSession/__tests__/AgentSessionRuntimeService.handoff.test.ts` 与 `src/main/ai/agentSession/__tests__/agentSessionRuntimeState.test.ts` 验证了多输入共享回复、区分失败/中止/未回答结果以及内容先于终态提交。
- AC6 — `src/main/ai/agentSession/__tests__/AgentSessionArchivePersistence.integration.test.ts` 与 `src/main/ai/agentSession/__tests__/ChildThreadProjection.test.ts` 验证了既有 SQLite 归档兼容、v2 检查点转换及无破坏性合行的可读兜底。
- AC7 — `src/main/ai/agentSession/__tests__/AgentSessionRuntimeService.child.test.ts`、`src/main/ai/agentSession/__tests__/ChildThreadProjection.test.ts` 与 `packages/agent-runtime/tests/observation.test.ts` 验证了父完成、窗口断开及同级/观察者失败不中断运行中的子线程输出。
- AC8 — `packages/agent-runtime-claude-code/tests/projection.test.ts`、`packages/agent-runtime-claude-code/tests/archive.test.ts`、`src/main/ai/agentSession/__tests__/ThreadMessageProjection.claude.test.ts` 与 `src/main/ai/agentSession/__tests__/AgentSessionUsageAttribution.test.ts` 保留了富内容、工具标识、签名、撤回、部分错误内容及计费关联。
- AC9 — `src/main/ai/agentSession/RootMessageProjection.ts`、`src/main/ai/agentSession/ThreadMessageProjection.ts`、`src/main/ai/agentSession/__tests__/ThreadMessageProjection.integration.test.ts` 与 `src/renderer/services/aiTransport/__tests__/MessageProjectionService.test.ts` 确保每条原生线程只有一个生产内容写入方并保留共享投影 IPC 与版本恢复。
- AC10 — `src/main/ai/agentSession/__tests__/projectionCost.test.ts`、`docs/dev/references/ai/agent-session-runtime.md`、`scripts/docsGovernance/verify-agent-note-format.ts` 与 `scripts/docsGovernance/verify-agent-note-transitions.ts` 保留了变更范围、开销度量与证据文档。
- AC11 — `src/main/ai/agentSession/__tests__/RootMessageProjection.test.ts` 与 `src/main/ai/agentSession/__tests__/AgentSessionArchivePersistence.integration.test.ts` 验证了空片段过滤、中断落盘与重开归属以及正文与检查点的原子提交。
- AC12 — `src/main/ai/agentSession/__tests__/AgentSessionRuntimeService.handoff.test.ts` 与 `src/main/ai/agentSession/__tests__/AgentSessionRuntimeService.projection.test.ts` 验证了开启、关闭未提交与已提交状态的刷新/撤回及持久化失败显式上报。
- AC13 — `packages/agent-runtime-claude-code/tests/observation.test.ts` 与 `src/main/ai/runtime/claudeCode/__tests__/desktopRuntime.integration.test.ts` 验证了溢出恢复、至多一次终态交付与后续输入接收。
- AC14 — `src/main/ai/runtime/claudeCode/__tests__/ClaudeCodeRuntimeDriver.test.ts` 与 `src/main/ai/runtime/claudeCode/__tests__/desktopRuntime.integration.test.ts` 验证了仅限本轮助手输出的截断抢救策略。
- AC15 — `src/main/ai/agentSession/__tests__/RootMessageProjection.test.ts` 与 `src/main/ai/agentSession/__tests__/AgentSessionRuntimeService.projection.test.ts` 验证了宿主先行的 ExitPlanMode 可见性及原生落定后撤回不复活审批卡。
- AC16 — `src/main/ai/agentSession/__tests__/ChildThreadProjection.toolMedia.test.ts` 与 `src/main/ai/agentSession/__tests__/AgentSessionRuntimeService.projection.test.ts` 验证了运行中大/结构化工具输出读取及替换/撤回缓存失效。
- AC17 — `packages/remote-protocol/tests/recovery.test.ts` 与 `packages/remote-protocol/tests/contracts.test.ts` 验证了远程流跨引用阈值继续、终态检查点回放与重置清理。
- AC18 — `src/main/ai/channels/adapters/__tests__/SlackAdapter.test.ts` 与 `src/main/ai/channels/adapters/__tests__/DiscordAdapter.test.ts` 验证了 Slack/Discord 撤回空态与恢复文本时复用同一草稿。
- AC19 — `src/main/ai/agentSession/__tests__/AgentSessionUsageAttribution.test.ts` 验证了 Chat/Responses 线协议 ID 将根/子消息绑定到原始调用且不重复扣费。
- AC20 — `src/main/ai/agentSession/__tests__/AgentSessionRuntimeService.projection.test.ts`、`src/main/ai/agentSession/__tests__/RootMessageProjection.test.ts` 与 `src/main/ai/agentSession/__tests__/AgentSessionRuntimeService.child.test.ts` 确认移除了智能体分块回退与后台整文写入器，同时保留普通 SDK 流与独立子线程生命周期。
