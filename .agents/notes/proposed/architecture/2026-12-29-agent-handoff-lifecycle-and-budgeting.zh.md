# Agent Note: 统一智能体交接生命周期、容量预算与内联投递防护架构

Status: proposed

[English](2026-12-29-agent-handoff-lifecycle-and-budgeting.md) | 中文

## 问题

非空智能体会话上的跨智能体切换目前把交接决策分散在四个层级中，缺少统一的容量权威：

1. **跨后端手动 `/compact` 会复活已被压缩的历史：** 当用户在智能体 A 上运行多轮，切换到智能体 B 并执行手动 `/compact`，再切回智能体 A 时，`resolveBranchContextsTx` 只会在 `data-clear` 处截断。它仍会选中 A 保留的 `active` 上下文走 `resume_with_delta`，把用户明确要求摘要丢弃的旧轮次在 A 中重新复活，且 `previewSessionTransition` 也会误报为增量交接而非新建交接。
2. **预算与生命周期所有权在 `sessionHistory.ts` 与 `AgentSessionRuntimeService.ts` 之间割裂：** `sessionHistory.ts` 既负责容量预算（硬编码 80% 增量阈值与 512 token 底线），又负责消息序列化与裁剪，却没有消费 `ThreadContextUsage` 已提供的分配字段（`free`、`reserved`、`outputReservation`、非 `messages` 的 `included` 分类）、Runtime 静态底噪以及本轮待发送提示词和附件开销。由于 `sessionHistory.ts` 无权替换已满的原生上下文，接近满窗的 `resume_with_delta` 目标仍会被强塞增量，随后立即触发上游爆窗或代价高昂的强制压缩。
3. **内联 CLI 交接缺少斜杠命令防护：** Claude Code 与 Local/ACP 连接通过 `withAgentContext` 将 `input.context` 拼在 `message.data.parts` 前面。把历史文本拼在用户斜杠命令之前会破坏第 0 字节的 CLI 命令识别（或把历史塞进 `/compact` 指令参数），同时历史文本中引用的 `/command` 词元（包括 JSON 序列化后的 `"..."` 历史条目）也可能在扫描全文的 CLI 中误触发命令。
4. **被省略历史缺少结构化恢复契约：** `readSessionHistory` 因预算裁剪轮次时仅输出一段纯文本提示（`[Earlier turns omitted due to handoff context budget]`），后续接入按需回读历史工具时无法直接获取结构化的省略消息范围，只能反解析文本。

本 Spec 对[无缝切换架构](../../implemented/architecture/2026-12-06-seamless-session-agent-switching.md)进行局部演进（新增分支级跨后端手动压缩退役与分支安全的发送前增量容量滚动，完整保留按后端保留、兄弟分支保留、`resume_with_delta`、`hasDivergedOutsideBranch`、惰性切换与时间线标记），直接消费不变的[上下文占用契约](../../implemented/architecture/2026-10-30-agent-context-usage.md)，保持一次性[种子交接状态](../../implemented/bug-fix/2026-12-27-context-seed-handoff-state.md)不变，并将容量预算从[交接历史预算与自愈修复](../../implemented/bug-fix/2026-12-29-handoff-history-budgeting-and-repair.md)中抽离，同时保留其 `512` token 增量正下限、远端/BPE 计数、白名单序列化、经验证的 `firstKeptMessageId` 压缩折叠以及 Pi Durable 脏数据自愈能力。两份既有决策文档均补充双向交叉引用，并在实现生效前继续以已交付行为为准。

## 现状与证据

| 位置 | 当前行为 | 架构缺口 |
| --- | --- | --- |
| `src/main/data/services/AgentSessionContextService.ts`（`resolveBranchContextsTx`） | 沿 `parent_id` 回溯，仅在 `root` 或 `data-clear` 停止；返回 `matchingActiveContext`、`lastSeenMessageId`、`deltaMessageCount` 与 `hasDivergedOutsideBranch`。 | 忽略在 `lastSeenMessageId` 之后由其他上下文提交的已完成手动压缩锚点（`data-compaction-anchor`，`trigger: 'manual'`）。 |
| `src/main/ai/agentSession/sessionTransition.ts`（`resolveTurnHandover`、`previewSessionTransition`） | 将 `ExecutionPlan`（`reuse` / `resume_with_delta` / `create_fresh`）映射为固定上限 `DEFAULT_HANDOFF_MAX_TOKENS = 16_000` 的 `HistoryDirective`（`none` / `full` / `delta`）。 | 对 `ThreadContextUsage`、Runtime 静态底噪与本轮新输入大小一无所知。 |
| `src/main/ai/agentSession/sessionHistory.ts`（`readSessionHistory`、`resolveHandoffTokenBudget`） | 按 `min(16_000, 25% window)` 与 `80% * window`（带 `512` token 下限）估算预算，再执行序列化与裁剪输出 `CherryMessagePart[]`。 | 容量策略与序列化耦合；未消费 `ThreadContextUsage.free` / `reserved` / `outputReservation` / 非 `messages` 分类及本轮输入/附件，且不产出结构化省略清单。 |
| `src/main/ai/agentSession/AgentSessionRuntimeService.ts`（`admitTurn`） | 在解析交接、`getContextUsage()` 与 `readHistoryForDirective` 之前写入 `turn-admitted`，并直接把 `context` 交给 `connection.send()`。 | 无法在不影响兄弟分支的前提下为当前分支滚动满窗的 `resume_with_delta` 上下文；缺少 Runtime 底噪观测缓存。 |
| `src/main/ai/runtime/agentUserContent.ts`（`withAgentContext`）、`ClaudeSdkConnection.ts`、`localContent.ts` | 无条件把 `context` 片段前置在 `message.data.parts` 之前。 | 会破坏内联 Runtime 第 0 字节斜杠命令识别，且历史中的 `/command` 词元未做脱敏。 |

## 限界上下文与领域模型

四个领域概念在不新增 SQLite 表或数据库迁移的前提下统一治理跨智能体交接：

1. **分支压缩退役边界（Branch Compaction Retirement Boundary）：** 位于当前活动分支路径上、严格晚于某保留后端上下文 `lastSeenMessageId` 且由其他上下文写入的已完成手动压缩锚点（`data-compaction-anchor`，`status === 'done'`，`trigger === 'manual'`，非 `in-loop`）。与 `data-clear` 不同，它不清空可见产品历史，只使旧后端在该分支上失去 `resume_with_delta` 资格，平行编辑分支不受影响。自动压缩（`trigger === 'auto'`）不会单独退役其他后端。
2. **交接容量快照（Handoff Capacity Snapshot）：** 准入前收集的纯输入：有效窗口（`min(modelContextWindow, contextUsage.contextWindow, autoCompactThreshold)`）、可选的已确认 `ThreadContextUsage`（`used`、`free`、`reserved`、`outputReservation`、`breakdown.categories`）、`runtimeStaticOverhead`（L1 实时非 `messages` 的 `included` 分类之和 -> L2 观测校准或配置态 BPE 加 Runtime 基线 -> L3 安全兜底）以及 `currentTurnInputTokens`（本轮文本/提醒的本地 `o200k_base` BPE + 多模态图片轻量读头尺寸估算或有界兜底 + 仅按路径转发的 `file://` 非图片附件路径清单开销，仅对内联 `data:` 非图片载荷保留较大估算）。
3. **交接预算判决（`HandoffBudgetDecision`）：** 由 `handoffBudget.ts` 输出的纯判决：
   - `mode: 'fresh'` 及 `tokenBudget`（受 `DEFAULT_HANDOFF_MAX_TOKENS`、有效窗口 `25%` 与 `max(MIN_HANDOFF_FLOOR_TOKENS, freshHeadroom)` 共同约束，其中 `MIN_HANDOFF_FLOOR_TOKENS = MIN_DELTA_FLOOR_TOKENS = 512`，确保小窗口大提示词绝不会把一次性全量交接压成 0 token）。
   - `mode: 'fit-delta'` 及 `tokenBudget`（受 `DEFAULT_HANDOFF_MAX_TOKENS`、`25%` 窗口上限与 `max(MIN_DELTA_FLOOR_TOKENS, floor(deltaHeadroom * 0.5))` 共同约束，`MIN_DELTA_FLOOR_TOKENS = 512`，且未知用量回退分支同样单次扣减静态底噪并应用 `floor(deltaHeadroom * 0.5)`），确保保守估算绝不会把未投递增量压成 0 token。
   - `mode: 'rollover-fresh'` 及 `tokenBudget`（新上下文预算）与 `existingThreadBudget`（带 `512` token 下限的旧线程紧缩增量预算），当 `deltaHeadroom < MIN_USEFUL_DELTA_TOKENS`（`1_024`）且 `freshHeadroom > deltaHeadroom` 时触发。未执行滚动的调用方（含第 2 层部署前的第 1 层）消费 `existingThreadBudget`，保证独立部署安全。
4. **交接物化与省略清单（`HandoffOmissionManifest`）：** 与序列化后的 `CherryMessagePart[]` 伴随返回的结构化元数据，记录被省略的历史轮次范围（`omittedTurnCount`、`firstOmittedMessageId`、`lastOmittedMessageId` 以及上限受控的 `omittedMessageIds`），供后续按需回读工具直接精确查询而无需解析自然语言提示。

## 所有权与边界

```text
AgentSessionContextService (SQLite branch topology)
  ├── data-clear hard boundary
  └── cross-backend manual /compact soft retirement (branch-scoped)
              │
              ▼
threadOwnership.ts / sessionTransition.ts (pure ExecutionPlan + preview)
              │
              ▼
AgentSessionRuntimeService (pre-admission Handoff Admission Gate)
  ├── handoffBudget.ts (pure capacity + rollover verdict, zero I/O/DB)
  ├── excludeContextId -> resolveBranchContextAllocationTx (branch-safe rollover; sibling roots preserved; unreferenced roots reclaimed on activateContextTx)
  ├── sessionHistory.ts (serialization, compaction fold, head+tail trim, omissionManifest)
  └── inlineHandoffGuard.ts (inline /\u2060 defanging + slash-command turn protection)
              │
              ▼
Runtime Drivers (PiDurable out-of-band seed/delta | Claude/Local inline withAgentContext)
```

- `AgentSessionContextService` 仍是分支拓扑的唯一 SQLite 读取方，不导入 `src/main/ai/**`。
- `src/main/ai/agentSession/handoffBudget.ts` 独占所有 token 预算计算、`ThreadContextUsage` 解析、Runtime 静态底噪估算、本轮新输入开销统计以及 `fit-delta` / `rollover-fresh` 判决。
- `src/main/ai/agentSession/sessionHistory.ts` 收窄为历史加载、经验证压缩点折叠、白名单序列化、受视觉预算约束的历史文件保留、按调用方给定 `tokenBudget` 执行保头略中保尾裁剪，并输出 `omissionManifest`。
- `src/main/ai/agentSession/inlineHandoffGuard.ts` 独占内联投递 Runtime（`claude-code`、`local`）的斜杠命令分类与 Unicode 词连接符（`/\u2060`）脱敏。Pi Durable 的带外 `seedReference`/`syncDelta` 不经过内联提示词拼接。
- `AgentSessionRuntimeService` 负责发送前单次滚动编排（通过 `ensureConnection` -> `driver.connect` -> `resolveBranchContextAllocationTx` 传递一次性 `excludeContextId`）以及按后端维度维护的观测底噪缓存。

## 不变式

- **手动压缩退役与容量滚动的分支隔离性：** 跨后端手动 `/compact` 退役与容量自动滚动均不得破坏其他可选兄弟分支仍引用的 `active` 原生根上下文。手动压缩退役在 `resolveBranchContextsTx` 中按分支判定；容量滚动通过 `excludeContextId` 为当前分支分配新 `pending` 上下文而不对旧根调用 `detachBranchTx`。仅当新上下文在 `activateContextTx` 激活时，由 `supersedeUnreferencedSameBackendRootsTx` 与提交后 `notifyReclaimable`（保留 `nativeThreadId` 以支持 Claude 转录回收）回收已无引用的旧根。
- **静态底噪绝不重复扣减：** 在增量模式下，只要已有原生线程确认了 `ThreadContextUsage.used`（或 `free`），绝不再额外扣减一次 `runtimeStaticOverhead`。
- **绝不因零预算静默丢失交接或增量（`delta-handoff-zero-budget`）：** 保守容量估算绝不能把待交付的 `full` 或 `resume_with_delta` 预算压成 0 token 并在未送出历史的情况下静默放行本轮提交或标记为已交付。`fresh` 与未滚动的 `delta` 轮次均保留 `MIN_HANDOFF_FLOOR_TOKENS = MIN_DELTA_FLOOR_TOKENS = 512` 正下限（仅受 `maxTokensCap` 与 `windowCap` 上限约束）；第 1 层回退调用方在未执行滚动时消费 `existingThreadBudget` 而非较大的 `freshBudget`。
- **同智能体普通 `reuse` 永不自动滚动：** 容量自动滚动仅适用于 `resume_with_delta`。同智能体正常对话维持同步 `turn-admitted` 准入、原生续跑并交由其自身压缩机制处理。
- **单轮滚动有界性与发送前时机：** 单轮内从 `resume_with_delta` 到 `create_fresh` 的自动滚动最多执行一次，严格发生在 `turn-admitted` 与 `connection.send()` 之前，且仅在 `freshHeadroom > deltaHeadroom` 时触发，在不改动数据库 schema 的前提下保持 `ActiveHarnessContext` 与 `PendingHarnessContext` 不变式。
- **内联斜杠命令安全、不破坏路径且不丢失交接：** `/\u2060` 脱敏仅作用于历史内联交接文本的行首、空白或 JSON/引号边界（`` (?<=^|[\s"'`([{])\/([^\s/"'`)\]},.;:!?]+)(?=[,.;:!?]*(?:[\s"'`)\]}]|$)) ``），并显式跳过常见单段 POSIX 根目录（`/tmp`、`/etc`、`/home`、`/workspace`、`/var`、`/usr`、`/bin`、`/opt`、`/dev`、`/proc`、`/sys`、`/root`、`/mnt`、`/srv`、`/lib`、`/sbin`、`/run`、`/media`、`/boot`、`/lib64`、`/volumes`、`/applications`、`/library`、`/system`、`/users`）、多段与含点路径（`/Users/...`、`/my.app/config.yaml`、`/v1.0/users`、`/next.js/docs`、`/usr/bin/node`）与 URL。出站斜杠分类依据会话当前运行时支持的命令目录（`supportedCommands`）并通过 `AgentRuntimeCommand` 将显式 `contextPlacement`（`'prepend' | 'append'`）透传给 `withAgentContext` 与 `buildLocalPromptContent`，避免驱动侧二次误判：
  - 未识别的斜杠形态普通对话（如 Codex 上的 `/model`）保持 `prepend`，绝不丢弃交接。
  - 无参数且无文件附件的裸 `/clear` 作为显式上下文重置抑制内联交接与 `data-handoff`；带参数或文件附件的 `/clear` 回退为 `prepend`（与 Codex 无参 `/clear` 路由一致）。
  - 在新建 `pending` 上下文的 `full` 交接上（或任意携带文件附件的轮次），已识别的 `/compact` 采用 `prepend`，防止原生 `/compact` 丢弃参数的运行时（如 Codex）吞掉全量历史与附件，确保 `handoffStatus: 'delivered'` 真实有效。
  - 在已有 `active` 上下文的无附件 `delta` 交接上，已识别的 `/compact` 抑制内联增量上下文与 `data-handoff`，并仅将该维护轮次的消息标记为 `handoffSuppressed: true`，使 `resolveBranchContextsTx` 为下一普通轮次保持 `lastSeenMessageId` 与 `deltaMessageCount` 待交付状态（同时 `sessionHistory.ts` 仍保留其后独立的 `system` 压缩锚点）。
  - 其余经消息准入路由的已识别命令（如 `/review`）保持在第 0 字节（`append`）并将脱敏上下文附在命令之后。
- **稳定的省略清单契约：** `readSessionHistoryWithManifest` 发生任何轮次级省略时，均输出与省略提示一致的精确 `omissionManifest`（省略消息 ID 与数量）；无省略时返回 `undefined`。

## 生命周期、故障与恢复

| 事件 | 必须达成的结果 |
| --- | --- |
| 用户执行 A -> B -> B 上手动 `/compact` -> 切回 A | `resolveBranchContextsTx` 检测到晚于 A 的 `lastSeenMessageId` 的外部手动压缩锚点，仅在当前分支移除 A 的 `matchingActiveContext`；`previewSessionTransition` 与 `resolveTurnHandover` 一致解析为 `create_fresh`（`full`），并折叠 B 的经验证压缩摘要。 |
| 用户执行 A -> B -> B 上自动压缩 -> 切回 A | 自动压缩不会退役 A。只要 A 的 `deltaHeadroom >= 1_024`，A 继续通过 `resume_with_delta` 复用原生线程（保住 A 的 KV Cache）；否则进入发送前自动滚动。 |
| `resume_with_delta` 满足 `deltaHeadroom < 1_024` 且 `freshHeadroom > deltaHeadroom` | 在 `turn-admitted` 之前，宿主关闭旧连接、清空 `lastResumeToken` 与上下文占用缓存，并通过 `ensureConnection` 传入一次性 `excludeContextId = oldContextId`。`resolveBranchContextAllocationTx` 为当前分支分配全新的 `pending` 上下文而**不**卸载 `oldContextId`（使共享该根的兄弟分支继续保留 `active` 的 `oldContextId`）。新上下文在准入激活时由 `activateContextTx`（`supersedeUnreferencedSameBackendRootsTx` + 提交后 `notifyReclaimable`，保留 `nativeThreadId`）仅在无引用时回收 `oldContextId`；否则 `oldContextId` 继续供兄弟分支使用，并在当前分支上由新上下文遮蔽。 |
| 自动滚动重建连接期间用户点击 Stop | 宿主在 `connection.send()` 前中止。由于 `oldContextId` 从未被提前卸载，兄弟分支保持完整，新分配的 `pending` 上下文（`handoffStatus: 'pending'`、`handoffCutoffMessageId: preTurnHead`）保持有效，下一轮可继续完成全量交接，不丢历史。 |
| 仅本轮新输入本身耗尽估算余量（`freshHeadroom <= deltaHeadroom`） | 宿主跳过滚动（避免重连死循环），改按 `512` token 的 `MIN_DELTA_FLOOR_TOKENS` 下限投递有界增量而非零预算跳过。若只是估算保守（如工作区路径附件或高密度文本），增量仍会安全投递。一旦运行时接受提交（例如 Pi Durable 在提交轮次前写入 delta，且原生输入绑定仅在 `rejected` / `unsupported` 时释放而不在后续上游报错时回滚），该增量即视为已交付，不会自动重发。 |
| `getContextUsage()` 返回 `unknown` / `unsupported` 或超时 | 增量模式回退到同模型缓存读数或保守动态上限（单次扣减静态底噪并应用 `floor(deltaHeadroom * 0.5)` 与 `512` token 下限），不阻断发送；新建模式依次回退 L2（观测/配置态加基线静态底噪）-> L3 安全默认值。 |
| 内联 Runtime 在待投递（`full`）或 `delta` 交接下收到 `/compact` 或 `/clear` | 无参且无附件的裸 `/clear` 抑制内联 `context` 与 `data-handoff`；带参数或附件的 `/clear` 按 `prepend` 正常投递交接。在新建 `pending` 的 `full` 交接上（或任意携带文件附件的轮次），`/compact` 按 `contextPlacement: 'prepend'` 前置脱敏历史，防止 Codex/ACP/Claude 吞掉全量交接或附件并确保 `handoffStatus: 'delivered'` 真实有效。在已激活的 `delta` 交接（无附件）上，已识别的 `/compact` 抑制内联 `context` 与 `data-handoff`，同时将本轮消息标记为 `handoffSuppressed: true`，使下一普通轮次仍完整收到待交付增量。未识别的斜杠形态文本（如 Codex 上的 `/model`）按 `prepend` 正常投递。 |
| 内联 Runtime 收到已识别的提示词或消息路由斜杠命令（如 `/review` 等）且存在交接上下文 | 内联防护层将 `/command` 保留在第 0 字节，并在命令后追加经 `/\u2060` 脱敏的交接上下文，使 CLI 既能识别命令又能拿到跨智能体上下文。 |

## 可证伪假设与重审条件

- **假设 1：** 只有手动压缩（`trigger === 'manual'`）表达了用户跨后端丢弃旧细节的意图。*重审条件：* 若用户反馈显示在相近窗口后端上触发自动压缩也应退役旧后端，再重新评估自动压缩的退役策略。
- **假设 2：** `MIN_USEFUL_DELTA_TOKENS = 1_024` 能在“保住健康 `resume_with_delta` 的 KV Cache”与“避免立刻爆窗/强制压缩”之间取得平衡，而 `MIN_DELTA_FLOOR_TOKENS = 512` 能防止无法滚动时静默丢增量。*重审条件：* 若观测到剩余空间在 `1_024~4_096` 时增量写入后仍频繁触发强制自动压缩，则上调滚动阈值。
- **假设 3：** 本地 `o200k_base` BPE 配合轻量图片头尺寸读取（不解码像素）、`file://` 文本附件按路径清单计费及 L1/L2/L3 静态底噪估算能在不引入网络延迟的前提下将误差控制在 ±15% 以内。*重审条件：* 若新外部 CLI 对 `file://` 附件直接内联全文或引入未体现在 `ThreadContextUsage` 中的大体积隐藏系统提示，需补充对应驱动测量接口。
- **假设 4：** Claude Code 与 ACP CLI 上的提示词类斜杠命令支持在 `/command [args]` 后附加参考上下文，且排除常见单段 POSIX 根目录能避免路径被改写。*重审条件：* 若某目标 CLI 拒绝多行斜杠命令参数或新增与 POSIX 根目录同名的斜杠命令，再调整策略。

## 考虑过的替代方案

- **在容量滚动时直接调用 `detachBranchTx(tx, oldContextId)`：** 否决。`detachBranchTx` 会全局修改上下文行（`status = 'reclaimable'`、`nativeThreadId = null`），不仅破坏共享 `oldContextId` 的兄弟分支，还会擦除 Claude Code 定向转录回收所需的 `nativeThreadId`。通过分支安全的 `excludeContextId` 分配新上下文可保留兄弟分支，并将无引用回收交由 `activateContextTx` 既有的未引用校验与提交后 `notifyReclaimable` 处理。
- **在 `freshHeadroom <= deltaHeadroom` 时允许 `fit-delta` 返回 0 token 预算：** 否决。保守估算（例如仅按路径转发的工作区文本附件）可能算出 0 余量但上游仍成功接受该轮请求，从而将本轮绑定到旧上下文并永久丢失未投递增量。保留 `512` token 下限可确保增量绝不静默丢失。
- **在 `handleCompactionComplete` 中直接将旧后端标为 `reclaimable`：** 否决。带平行编辑分支的会话会在未执行 `/compact` 的兄弟分支上误毁智能体 A 的原生线程。在 `resolveBranchContextsTx` 中做分支级检测零迁移、分支安全，且自动保持 `previewSessionTransition` 一致。
- **以静态签入的 JSON 底噪表作为主来源：** 否决。Cherry Studio 的 `ThreadContextUsage` 已为 Pi Durable 和 Claude Code 提供实时分类 token 读数（`system-prompt`、`system-tools`、`mcp-tools`、`skills`、`memory-files`、`reserved`、`free`）。静态基线仅作为 L2/L3 兜底，并结合实时观测动态校准。
- **在本次 stack 中一并注入按需回读历史 MCP 工具：** 否决，避免过度耦合范围。本次先在 `sessionHistory.ts` 暴露稳定的 `omissionManifest` 契约，后续接入回读工具时无需再改预算与序列化层。

## 提案

在当前 Spec PR 之上通过 `gh-stack` 拆分两层实现 PR 交付：

1. **第 1 层 — 分支压缩退役、纯 `handoffBudget.ts` 模块与 `sessionHistory.ts` 解耦（覆盖 `AC1`、`AC2`、`AC3`）：**
   - 扩展 `AgentSessionContextService.resolveBranchContextsTx`，在分支路径扫描中识别外部已完成的手动 `data-compaction-anchor`，仅在当前分支退役 `matchingActiveContext`（`previewSessionTransition` 与 `planSessionTransitionTx` 自动继承）。
   - 新增 `src/main/ai/agentSession/handoffBudget.ts`，实现 `estimateCurrentTurnInputTokens`（文本 BPE、多模态图片轻量 PNG/JPEG/WebP/GIF 读头尺寸估算与兜底、按路径转发的 `file://` 非图片附件路径清单计费，以及内联 `data:` 非图片有界兜底）、`resolveRuntimeStaticOverhead`（L1 `ThreadContextUsage` 非 `messages` 的 `included` 分类 -> L2 观测校准或配置态 BPE 加基线 -> L3 安全兜底）与 `evaluateHandoffBudget`（返回 `fresh` | 带 `512` token 下限的 `fit-delta` | 同时包含 `tokenBudget` 与部署安全的 `existingThreadBudget` 的 `rollover-fresh`）。
   - 收窄 `sessionHistory.ts` 职责，直接消费调用方解析的预算（未滚动的增量调用消费 `existingThreadBudget`），按视觉预算约束保留的历史图片，并通过 `readSessionHistoryWithManifest` / `readHistoryForDirectiveWithManifest` 输出结构化 `omissionManifest`（保持 `readSessionHistory` 兼容）。
2. **第 2 层 — 分支安全的发送前容量自动滚动、底噪观测缓存、内联 CLI 斜杠命令防护、真实 harness aimock 集成验证、文档更新与 Spec 迁移（覆盖 `AC4`、`AC5`、`AC6`、`AC7`）：**
   - 为 `resolveBranchContextAllocationTx`、`AgentRuntimeConnectInput`、`prepareDurableBranch`、`prepareClaudeBranch` 与 `resolveLocalLaunch` / `localContext` 增加分支安全的 `excludeContextId` 支持，并在 `AgentSessionRuntimeService.admitTurn` 进入 `turn-admitted` 之前接入单次容量滚动，不对旧根调用 `detachBranchTx`，使兄弟分支保留 `active` 上下文并由 `activateContextTx` 提交后 `notifyReclaimable` 回收无引用旧根。
   - 在 `AgentSessionRuntimeService` 中按后端 + 工作区记录已确认的非 `messages` 静态底噪以校准 L2 估算。
   - 新增 `src/main/ai/agentSession/inlineHandoffGuard.ts` 并接入内联投递路径（`AgentSessionRuntimeService`、`withAgentContext`、`localContent.ts`），在空白与 JSON/引号边界对历史 `/command` 做 `/\u2060` 脱敏同时保留多段与单段 POSIX 路径（`/tmp`、`/etc`、`/home`、`/Users/...`）与 URL，在维护类斜杠命令轮次抑制内联交接，在提示词类斜杠命令轮次保持命令在第 0 字节。
   - 补全单元测试（含滚动后兄弟分支保留、工作区路径附件增量回切与单段 POSIX 路径）及基于 `@copilotkit/aimock` 的真实 harness 端到端集成测试（真实 `compact()` + 真实轮次提交、真实大输入与图片附件提交、真实 Pi Durable 滚动与兄弟分支保留），更新架构文档与双向引用，并将本 Spec 迁移至 `implemented/`。

## 兼容性与迁移

- 零 SQLite schema 改动与迁移；全部复用既有 `agent_session_context`、`data-compaction-anchor`（`trigger: 'manual'`）、`resolveBranchContextAllocationTx`、`activateContextTx`（`supersedeUnreferencedSameBackendRootsTx` + `notifyReclaimable`）、`ThreadContextUsage` 与 `CacheService`。
- 第 1 层可在第 2 层之前独立安全部署：未执行滚动的增量调用自动消费带 `512` token 下限的 `existingThreadBudget`。
- 通过伴随的 `readSessionHistoryWithManifest` / `readHistoryForDirectiveWithManifest` 保留现有 `readSessionHistory` 调用方的 `CherryMessagePart[]` 返回形态。
- 完整保留现有 `data-handoff` UI 标记、`ai.agent.session.get_transition_preview` IPC 契约，以及 Pi Durable 的 `seedReference` / `syncDelta` / `cherry.reference-context-repair` 行为。
- 回滚只需干净撤销第 2 层与第 1 层代码，无需清理任何持久化数据。

## 验收标准

- AC1 — 当智能体 B 在分支 1 上智能体 A 最后一轮之后提交了已完成的手动 `/compact` 锚点（包括切到 B 后未发回复直接运行独立 `/compact` 的顺序），切回智能体 A 时 `previewSessionTransition`、`resolveTurnHandover` 与 `resolveBranchContextAllocationTx` 均在分支 1 上解析为 `create_fresh`（折叠 B 的经验证压缩摘要），而不含该压缩锚点的平行分支 2 仍为 A 解析为 `resume_with_delta`，B 上的自动压缩不会退役 A，且独立手动 `/compact` 显式记录 `data.contextId` 归属，确保 A 自身执行的手动 `/compact`（即使在刚切回 A 时立即执行）绝不会退役 A 自身或跳过 B 的未交付轮次。 (verification: unit)
- AC2 — `evaluateHandoffBudget` 消费 `ThreadContextUsage`（`free`、`reserved`、`outputReservation`、非 `messages` 的 `included` 分类）且在增量模式下绝不重复扣减静态底噪，在新建模式及未知用量增量回退分支中单次扣减 L1/L2/L3 Runtime 静态底噪（并统一应用 `floor(deltaHeadroom * 0.5)`），对按路径转发的 `file://` 文本附件按路径清单计费并叠加文本 BPE 与图片读头尺寸估算，在新建与增量预算上均保留 `512` token 下限（`existingThreadBudget`）防止保守估算静默丢交接或增量，并随大段提示词或图片按比例收紧交接预算。 (verification: unit)
- AC3 — `sessionHistory` 将兜底预算委托给 `evaluateHandoffBudget`（未滚动增量调用使用 `existingThreadBudget` 以保证第 1 层部署安全），在远端/跨方言校准时强制满足 `calibratedTextTokens + retainedFileTokens <= tokenBudget` 联合上限，在 `handoffSuppressed` 维护轮次之后仍保留独立的经验证 `system` 压缩锚点，并在发生轮次裁剪时返回包含精确省略轮次数与省略消息 ID 边界的结构化 `omissionManifest`，未省略时返回 `undefined`。 (verification: unit)
- AC4 — 当 `resume_with_delta` 目标上下文满足 `deltaHeadroom < 1_024` 且 `freshHeadroom > deltaHeadroom` 时，`AgentSessionRuntimeService` 在 `turn-admitted` 之前通过分支安全的 `excludeContextId` 分配单次滚动至新上下文，以 `contextMode: 'seed'` 投递 `full` 交接并写入 `full` 模式的 `data-handoff` 分隔线，保留共享旧根的兄弟分支 `active` 上下文并在激活时回收无引用旧根，按 `(runtimeKind, workspace)` 维度隔离运行时静态底噪观测缓存；同智能体普通 `reuse` 绝不滚动；本轮输入单独耗尽估算余量时保留 `512` token 增量下限；触发 Stop 时干净中止。 (verification: unit)
- AC5 — Claude Code 与 Local/ACP 的内联交接投递会在空白与 JSON/引号边界对历史 `/command` 词元注入 `/\u2060` 脱敏且不修改多段与含点 POSIX 路径（`/my.app/config.yaml`、`/v1.0/users`、`/next.js/docs`）、单段 POSIX 根目录（`/tmp`、`/etc`、`/home`、`/workspace`）与 URL；依据 `supportedCommands` 分类并向 `withAgentContext` / `buildLocalPromptContent` 透传显式 `contextPlacement`（`'prepend' | 'append'`）；对未识别斜杠普通对话（Codex `/model`）、带参数或附件的 `/clear`，以及 `full` 交接或带文件附件的 `/compact` 均采用 `prepend`（并通过真实 Codex dispatcher 回归验证）；对无附件的 `delta` `/compact` 抑制内联增量并通过 `handoffSuppressed` 保留待交付位置使下一普通轮次仍完整收到前后端轮次；对裸 `/clear` 抑制内联交接；对其余已识别提示词命令（`/review`）保持第 0 字节（`append`）；且不影响 Pi Durable 的带外 `seedReference`/`syncDelta`。 (verification: unit)
- AC6 — 基于 `@copilotkit/aimock` 的真实 harness 集成测试通过真实轮次提交端到端验证跨智能体真实 `compact()` 手动退役、真实大提示词与图片附件轮次提交保持在窗口预算内、真实 Pi Durable 接近满窗 `resume_with_delta` 自动滚动且保留兄弟分支上下文，以及增量余量充足时维持高 KV 前缀缓存命中率。 (verification: unit)
- AC7 — 更新后的架构文档（`docs/dev/references/ai/agent-session-architecture.md` 与 `docs/dev/references/ai/agent-session-runtime.md`）、既有决策文档双向交叉引用以及双语 Agent Note 生命周期迁移通过 `pnpm docs:check` 与 `pnpm agent-notes:check-transition`。 (verification: docs gate)

## 风险

- **滚动重建连接与并发 Stop / reconcile 的竞态：** 在 `turn-admitted` 之前执行滚动时，每次 `await` 后都必须重新检查 `this.isCurrentEntry(entry)`、`entry.stopping` 与 `this.isTurnLive(entry, turn)`，防止已取消轮次遗留孤立连接。由于不会提前卸载 `oldContextId`，取消操作不会破坏兄弟分支。
- **过度悲观的底噪/预留估算导致过早滚动、损失 KV Cache 命中率：** 若 `runtimeStaticOverhead` 或 `workReserve` 估算过于保守，原本健康的 `resume_with_delta` 线程可能提前滚动并失去 90%+ 前缀缓存命中。通过增量模式优先复用 `ThreadContextUsage.free` 实测值、对按路径转发的文本附件按路径清单计费并保守封顶 `workReserve`，在 `@copilotkit/aimock` 缓存命中率回归矩阵中直接验证来缓解。
- **内联历史中的 Unicode 词连接符（`\u2060`）：** 主流模型分词器对 `U+2060` 兼容良好且能可靠阻止 CLI 命令误触发，但必须通过测试确保其绝不注入 POSIX 路径（含 `/tmp`、`/etc`、`/home`）、URL 或 Pi Durable 带外写入条目。
