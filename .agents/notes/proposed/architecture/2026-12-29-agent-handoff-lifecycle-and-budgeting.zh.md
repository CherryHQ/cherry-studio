# Agent Note: 统一智能体交接生命周期、容量预算与内联投递防护架构

Status: proposed

[English](2026-12-29-agent-handoff-lifecycle-and-budgeting.md) | 中文

## 问题

非空智能体会话上的跨智能体切换目前把交接决策分散在四个层级中，缺少统一的容量权威：

1. **跨后端手动 `/compact` 会复活已被压缩的历史：** 当用户在智能体 A 上运行多轮，切换到智能体 B 并执行手动 `/compact`，再切回智能体 A 时，`resolveBranchContextsTx` 只会在 `data-clear` 处截断。它仍会选中 A 保留的 `active` 上下文走 `resume_with_delta`，把用户明确要求摘要丢弃的旧轮次在 A 中重新复活，且 `previewSessionTransition` 也会误报为增量交接而非新建交接。
2. **预算与生命周期所有权在 `sessionHistory.ts` 与 `AgentSessionRuntimeService.ts` 之间割裂：** `sessionHistory.ts` 既负责容量预算（硬编码 80% 增量阈值与 512 token 底线），又负责消息序列化与裁剪，却没有消费 `ThreadContextUsage` 已提供的分配字段（`free`、`reserved`、`outputReservation`、非 `messages` 的 `included` 分类）、Runtime 静态底噪以及本轮待发送提示词和附件开销。由于 `sessionHistory.ts` 无权替换已满的原生上下文，接近满窗的 `resume_with_delta` 目标仍会被强塞增量，随后立即触发上游爆窗或代价高昂的强制压缩。
3. **内联 CLI 交接缺少斜杠命令防护：** Claude Code 与 Local/ACP 连接通过 `withAgentContext` 将 `input.context` 拼在 `message.data.parts` 前面。把历史文本拼在用户斜杠命令之前会破坏第 0 字节的 CLI 命令识别（或把历史塞进 `/compact` 指令参数），同时历史文本中引用的 `/command` 词元也可能在扫描全文的 CLI 中误触发命令。
4. **被省略历史缺少结构化恢复契约：** `readSessionHistory` 因预算裁剪轮次时仅输出一段纯文本提示（`[Earlier turns omitted due to handoff context budget]`），后续接入按需回读历史工具时无法直接获取结构化的省略消息范围，只能反解析文本。

本 Spec 对[无缝切换架构](../../implemented/architecture/2026-12-06-seamless-session-agent-switching.md)进行局部演进（新增分支级跨后端手动压缩退役与发送前增量容量滚动，完整保留按后端保留、`resume_with_delta`、`hasDivergedOutsideBranch`、惰性切换与时间线标记），直接消费不变的[上下文占用契约](../../implemented/architecture/2026-10-30-agent-context-usage.md)，保持一次性[种子交接状态](../../implemented/bug-fix/2026-12-27-context-seed-handoff-state.md)不变，并将容量预算从[交接历史预算与自愈修复](../../implemented/bug-fix/2026-12-29-handoff-history-budgeting-and-repair.md)中抽离，同时保留其远端/BPE 计数、白名单序列化、经验证的 `firstKeptMessageId` 压缩折叠以及 Pi Durable 脏数据自愈能力。

## 现状与证据

| 位置 | 当前行为 | 架构缺口 |
| --- | --- | --- |
| `src/main/data/services/AgentSessionContextService.ts`（`resolveBranchContextsTx`） | 沿 `parent_id` 回溯，仅在 `root` 或 `data-clear` 停止；返回 `matchingActiveContext`、`lastSeenMessageId`、`deltaMessageCount` 与 `hasDivergedOutsideBranch`。 | 忽略在 `lastSeenMessageId` 之后由其他上下文提交的已完成手动压缩锚点（`data-compaction-anchor`，`trigger: 'manual'`）。 |
| `src/main/ai/agentSession/sessionTransition.ts`（`resolveTurnHandover`、`previewSessionTransition`） | 将 `ExecutionPlan`（`reuse` / `resume_with_delta` / `create_fresh`）映射为固定上限 `DEFAULT_HANDOFF_MAX_TOKENS = 16_000` 的 `HistoryDirective`（`none` / `full` / `delta`）。 | 对 `ThreadContextUsage`、Runtime 静态底噪与本轮新输入大小一无所知。 |
| `src/main/ai/agentSession/sessionHistory.ts`（`readSessionHistory`、`resolveDynamicMaxTokens`） | 按 `min(16_000, 25% window)` 与 `80% * window`（带 `512` token 下限）估算预算，再执行序列化与裁剪输出 `CherryMessagePart[]`。 | 容量策略与序列化耦合；未消费 `ThreadContextUsage.free` / `reserved` / `outputReservation` / 非 `messages` 分类及本轮输入/附件，且不产出结构化省略清单。 |
| `src/main/ai/agentSession/AgentSessionRuntimeService.ts`（`openTurnStream`） | 在第 5430 行就先写入 `turn-admitted`，随后才调用 `resolveTurnHandover`、`getContextUsage()` 与 `readHistoryForDirective`，并直接把 `context` 交给 `connection.send()`。 | 一旦进入 `turn-admitted` 就无法干净地将满窗的 `resume_with_delta` 滚动为全新上下文；缺少 Runtime 冷启动底噪观测缓存。 |
| `src/main/ai/runtime/agentUserContent.ts`（`withAgentContext`）、`ClaudeSdkConnection.ts`、`localContent.ts` | 无条件把 `context` 片段前置在 `message.data.parts` 之前。 | 会破坏内联 Runtime 第 0 字节斜杠命令识别，且历史中的 `/command` 词元未做脱敏。 |

## 限界上下文与领域模型

四个领域概念在不新增 SQLite 表或数据库迁移的前提下统一治理跨智能体交接：

1. **分支压缩退役边界（Branch Compaction Retirement Boundary）：** 位于当前活动分支路径上、严格晚于某保留后端上下文 `lastSeenMessageId` 且由其他上下文写入的已完成手动压缩锚点（`data-compaction-anchor`，`status === 'done'`，`trigger === 'manual'`，非 `in-loop`）。与 `data-clear` 不同，它不清空可见产品历史，只使旧后端在该分支上失去 `resume_with_delta` 资格，平行编辑分支不受影响。自动压缩（`trigger === 'auto'`）不会单独退役其他后端。
2. **交接容量快照（Handoff Capacity Snapshot）：** 准入前收集的纯输入：有效窗口（`min(modelContextWindow, autoCompactThreshold)`）、可选的已确认 `ThreadContextUsage`（`used`、`free`、`reserved`、`outputReservation`、`breakdown.categories`）、`runtimeStaticOverhead`（L1 实时非 `messages` 的 `included` 分类之和 -> L2 配置态 BPE 加 Runtime 基线/首轮观测校准 -> L3 安全兜底）以及 `currentTurnInputCost`（本轮文本/提醒的本地 `o200k_base` BPE + 轻量图片头尺寸估算或有界兜底 + 文件附件估算）。
3. **交接预算判决（`HandoffBudgetDecision`）：** 由 `handoffBudget.ts` 输出的纯判决：
   - `mode: 'fresh'` 及 `tokenBudget`（受 `DEFAULT_HANDOFF_MAX_TOKENS`、有效窗口 `25%` 与 `freshHeadroom` 共同约束）。
   - `mode: 'fit-delta'` 及 `tokenBudget`（受 `DEFAULT_HANDOFF_MAX_TOKENS` 与 `50%` `deltaHeadroom` 共同约束）。
   - `mode: 'rollover-fresh'` 及 `tokenBudget`（当 `deltaHeadroom < MIN_USEFUL_DELTA_TOKENS`（`1_024`）且 `freshHeadroom > deltaHeadroom` 时触发）。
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
  ├── replaceContextId + detachBranchTx (single-shot rollover on rollover-fresh)
  ├── sessionHistory.ts (serialization, compaction fold, head+tail trim, omissionManifest)
  └── inlineHandoffGuard.ts (inline /\u2060 defanging + slash-command turn protection)
              │
              ▼
Runtime Drivers (PiDurable out-of-band seed/delta | Claude/Local inline withAgentContext)
```

- `AgentSessionContextService` 仍是分支拓扑的唯一 SQLite 读取方，不导入 `src/main/ai/**`。
- `src/main/ai/agentSession/handoffBudget.ts` 独占所有 token 预算计算、`ThreadContextUsage` 解析、Runtime 静态底噪估算、本轮新输入开销统计以及 `fit-delta` / `rollover-fresh` 判决。
- `src/main/ai/agentSession/sessionHistory.ts` 收窄为历史加载、经验证压缩点折叠、白名单序列化、按调用方给定 `tokenBudget` 执行保头略中保尾裁剪，并输出 `omissionManifest`。
- `src/main/ai/agentSession/inlineHandoffGuard.ts` 独占内联投递 Runtime（`claude-code`、`local`）的斜杠命令分类与 Unicode 词连接符（`/\u2060`）脱敏。Pi Durable 的带外 `seedReference`/`syncDelta` 不经过内联提示词拼接。
- `AgentSessionRuntimeService` 负责发送前单次滚动编排，以及通过 `CacheService` 维护按后端维度的冷启动底噪观测缓存。

## 不变式

- **手动压缩退役的分支隔离性：** 分支 1 上的手动 `/compact` 仅在分支 1 上退役智能体 A 保留的 `active` 上下文；切回不含该压缩锚点的平行分支 2 时，智能体 A 仍可正常走 `resume_with_delta`。
- **静态底噪绝不重复扣减：** 在增量模式下，只要已有原生线程确认了 `ThreadContextUsage.used`（或 `free`），绝不再额外扣减一次 `runtimeStaticOverhead`。
- **同智能体普通 `reuse` 永不自动滚动：** 容量自动滚动仅适用于 `resume_with_delta`。同智能体正常对话维持原生续跑并交由其自身压缩机制处理。
- **单轮滚动有界性：** 单轮内从 `resume_with_delta` 到 `create_fresh` 的自动滚动最多执行一次（`hasRolledOver` 守卫），且仅在 `freshHeadroom > deltaHeadroom` 时触发，防止单条本轮用户输入本身超窗时陷入重连死循环。
- **发送前滚动时机：** 自动滚动的旧上下文卸载与新连接建立严格发生在 `turn-admitted` 和 `connection.send()` 之前，在不改动数据库 schema 的前提下保持 `ActiveHarnessContext` 与 `PendingHarnessContext` 不变式。
- **内联斜杠命令安全且不破坏路径：** `/\u2060` 脱敏仅作用于历史内联交接文本，且只匹配不含第二个 `/` 的斜杠命令词元（`(?<=^|\s)\/(?=[^\s/]+(?:\s|$))`），绝不改写绝对文件路径（如 `/Users/...`、`/usr/bin/node`）。维护类斜杠命令（`/compact`、`/clear`、`/context`、`/cost`、`/status`、`/help`、`/doctor`、`/model`）绝不注入内联交接文本；提示词类斜杠命令（如 `/review`）保持在第 0 字节，脱敏后的交接上下文追加在命令之后。
- **稳定的省略清单契约：** `readSessionHistory` 发生任何轮次级省略时，均输出与省略提示一致的精确 `omissionManifest`（省略消息 ID 与数量）；无省略时返回 `undefined`。

## 生命周期、故障与恢复

| 事件 | 必须达成的结果 |
| --- | --- |
| 用户执行 A -> B -> B 上手动 `/compact` -> 切回 A | `resolveBranchContextsTx` 检测到晚于 A 的 `lastSeenMessageId` 的外部手动压缩锚点，仅在当前分支移除 A 的 `matchingActiveContext`；`previewSessionTransition` 与 `resolveTurnHandover` 一致解析为 `create_fresh`（`full`），并折叠 B 的经验证压缩摘要。 |
| 用户执行 A -> B -> B 上自动压缩 -> 切回 A | 自动压缩不会退役 A。只要 A 的 `deltaHeadroom >= 1_024`，A 继续通过 `resume_with_delta` 复用原生线程（保住 A 的 KV Cache）；否则进入发送前自动滚动。 |
| `resume_with_delta` 满足 `deltaHeadroom < 1_024` 且 `freshHeadroom > deltaHeadroom` | 在 `turn-admitted` 之前，宿主通过 `detachBranchTx` 将旧 `active` 上下文标为 `reclaimable`（接入既有异步 scoped autoGC），关闭旧连接，通过 `ensureConnection(..., { replaceContextId })` 打开全新的 `pending` 上下文，以 `freshBudget` 重新生成 `full` 交接历史，并以 `contextMode: 'seed'` 发送及持久化 `full` 模式的 `data-handoff` 分隔线。 |
| 自动滚动重建连接期间用户点击 Stop | 宿主在 `connection.send()` 前中止。新分配的 `pending` 上下文（`handoffStatus: 'pending'`、`handoffCutoffMessageId: preTurnHead`）保持有效，下一轮可继续完成全量交接，不丢历史。 |
| 仅本轮新输入本身已超过窗口（`freshHeadroom <= deltaHeadroom`） | 宿主跳过滚动，避免无限重连循环，以最小/零交接预算继续交由正常错误路径反馈超大输入。 |
| `getContextUsage()` 返回 `unknown` / `unsupported` 或超时 | 增量模式回退到同模型缓存读数或保守动态上限，不阻断发送；新建模式依次回退 L2（配置态 BPE + 观测/基线静态底噪）-> L3 安全默认值。 |
| 内联 Runtime 收到 `/compact` 等维护类命令且存在待投递/增量交接 | 内联防护层抑制内联 `context` 与该轮 `data-handoff` 分隔线，确保原生命令原样执行。 |
| 内联 Runtime 收到 `/review` 等提示词类斜杠命令且存在交接上下文 | 内联防护层将 `/review` 保留在第 0 字节，并在空行后追加经 `/\u2060` 脱敏的交接上下文，使 CLI 既能识别命令又能拿到跨智能体上下文。 |

## 可证伪假设与重审条件

- **假设 1：** 只有手动压缩（`trigger === 'manual'`）表达了用户跨后端丢弃旧细节的意图。*重审条件：* 若用户反馈显示在相近窗口后端上触发自动压缩也应退役旧后端，再重新评估自动压缩的退役策略。
- **假设 2：** `MIN_USEFUL_DELTA_TOKENS = 1_024` 能在“保住健康 `resume_with_delta` 的 KV Cache”与“避免立刻爆窗/强制压缩”之间取得平衡。*重审条件：* 若观测到剩余空间在 `1_024~4_096` 时增量写入后仍频繁触发强制自动压缩，则上调该阈值。
- **假设 3：** 本地 `o200k_base` BPE 配合轻量图片头尺寸读取（不解码像素）及 L1/L2/L3 静态底噪估算能在不引入网络延迟的前提下将误差控制在 ±15% 以内。*重审条件：* 若新外部 CLI 引入未体现在 `ThreadContextUsage` 或首轮校准中的大体积隐藏系统提示，需补充对应驱动测量接口。
- **假设 4：** Claude Code 与 ACP CLI 上的提示词类斜杠命令支持在 `/command [args]` 空行后附加参考上下文。*重审条件：* 若某目标 CLI 拒绝多行斜杠命令参数，则改为显式延迟投递状态以替代后置上下文。

## 考虑过的替代方案

- **在 `handleCompactionComplete` 中直接将旧后端标为 `reclaimable`：** 否决。带平行编辑分支的会话会在未执行 `/compact` 的兄弟分支上误毁智能体 A 的原生线程。在 `resolveBranchContextsTx` 中做分支级检测零迁移、分支安全，且自动保持 `previewSessionTransition` 一致。
- **在 `readSessionHistory` 内部或 `turn-admitted` 之后执行滚动：** 否决。`readSessionHistory` 是纯读取器不拥有连接，且 `ensureConnection` 会故意拒绝替换已进入 `turn-admitted` 的连接。发送前滚动完整保留现有状态机不变式。
- **以静态签入的 JSON 底噪表（类似 T3 Code 的 `agentContextBudget.json`）作为主来源：** 否决。Cherry Studio 的 `ThreadContextUsage` 已为 Pi Durable 和 Claude Code 提供实时分类 token 读数（`system-prompt`、`system-tools`、`mcp-tools`、`skills`、`memory-files`、`reserved`、`free`）。静态基线仅作为 L2/L3 兜底，并对黑盒本地 CLI 结合首轮观测值动态校准。
- **在本次 stack 中一并注入按需回读历史 MCP 工具：** 否决，避免过度耦合范围。本次先在 `sessionHistory.ts` 暴露稳定的 `omissionManifest` 契约，后续接入回读工具时无需再改预算与序列化层。

## 提案

在当前 Spec PR 之上通过 `gh-stack` 拆分两层实现 PR 交付：

1. **第 1 层 — 分支压缩退役、纯 `handoffBudget.ts` 模块与 `sessionHistory.ts` 解耦（覆盖 `AC1`、`AC2`、`AC3`、`AC7`）：**
   - 扩展 `AgentSessionContextService.resolveBranchContextsTx`，在分支路径扫描中识别外部已完成的手动 `data-compaction-anchor`，仅在当前分支退役 `matchingActiveContext`（`previewSessionTransition` 与 `planSessionTransitionTx` 自动继承）。
   - 新增 `src/main/ai/agentSession/handoffBudget.ts`，实现 `estimateCurrentTurnInputTokens`（文本 BPE、轻量 PNG/JPEG/WebP/GIF 头尺寸读取与兜底、文件附件估算以及保留的历史图片计数）、`resolveRuntimeStaticOverhead`（L1 `ThreadContextUsage` 非 `messages` 的 `included` 分类 -> L2 配置态 BPE + 校准基线 -> L3 安全兜底）与 `evaluateHandoffBudget`（返回 `fresh` | `fit-delta` | `rollover-fresh`）。
   - 收窄 `sessionHistory.ts` 职责，直接消费调用方解析的预算，移除内嵌的 `80%` / `512` 增量启发式逻辑，并随 `parts` 输出结构化 `omissionManifest`（同时为现有仅消费 `CherryMessagePart[]` 的调用方保持兼容封装）。
2. **第 2 层 — 发送前容量自动滚动、冷启动底噪观测缓存、内联 CLI 斜杠命令防护与真实 harness aimock 集成验证（覆盖 `AC4`、`AC5`、`AC6`，并将 Spec 迁入 `implemented/`）：**
   - 在 `AgentSessionRuntimeService` 进入 `turn-admitted` 之前接入发送前滚动门控：评估 `resolveTurnHandover` + `evaluateHandoffBudget`，当判决为 `rollover-fresh`（受单次 `hasRolledOver` 与 `freshHeadroom > deltaHeadroom` 守卫）时，通过 `detachBranchTx` 卸载旧上下文、通过 `ensureConnection(..., { replaceContextId })` 重建新连接，并切换为 `full` 交接。
   - 在 `CacheService` 中按后端元组 + 工作区记录首轮观测底噪（`inputTokens - userAndHandoffTokens`），自动校准黑盒 CLI 的 L2 估算。
   - 新增 `src/main/ai/agentSession/inlineHandoffGuard.ts` 并接入内联投递路径（`claude-code` 与 `local`），对历史 `/command` 做 `/\u2060` 脱敏、在维护类斜杠命令轮次抑制内联交接、在提示词类斜杠命令轮次保持命令在第 0 字节。
   - 补全单元测试及基于 `@copilotkit/aimock` 的真实 harness 集成测试，更新架构文档，并将本 Spec 迁移至 `implemented/`。

## 兼容性与迁移

- 零 SQLite schema 改动与迁移；全部复用既有 `agent_session_context`、`data-compaction-anchor`（`trigger: 'manual'`）、`detachBranchTx`、`replaceContextId`、`ThreadContextUsage` 与 `CacheService`。
- 通过伴随的结构化读取接口（如 `readSessionHistoryWithManifest`）保留现有 `readSessionHistory` 调用方的 `CherryMessagePart[]` 返回形态。
- 完整保留现有 `data-handoff` UI 标记、`ai.agent.session.get_transition_preview` IPC 契约，以及 Pi Durable 的 `seedReference` / `syncDelta` / `cherry.reference-context-repair` 行为。
- 回滚只需干净撤销第 2 层与第 1 层代码，无需清理任何持久化数据。

## 验收标准

- AC1 — 当智能体 B 在分支 1 上智能体 A 最后一轮之后提交了已完成的手动 `/compact` 锚点，切回智能体 A 时 `previewSessionTransition` 与 `resolveTurnHandover` 均在分支 1 上解析为 `create_fresh`（折叠 B 的经验证压缩摘要），而不含该压缩锚点的平行分支 2 仍为 A 解析为 `resume_with_delta`，且 B 上的自动压缩不会退役 A。 (verification: unit)
- AC2 — `evaluateHandoffBudget` 消费 `ThreadContextUsage`（`free`、`reserved`、`outputReservation`、非 `messages` 的 `included` 分类）且在增量模式下绝不重复扣减静态底噪，在新建模式下扣减 L1/L2/L3 Runtime 静态底噪，并扣减本轮文本、图片尺寸与文件附件开销，使用户附带大段提示词或图片时交接预算按比例收紧。 (verification: unit)
- AC3 — `sessionHistory` 直接消费调用方传入的预算而不再包含硬编码的 80%/512 增量启发式逻辑，并在发生轮次裁剪时返回包含精确省略轮次数与省略消息 ID 边界的结构化 `omissionManifest`，未省略时返回 `undefined`。 (verification: unit)
- AC4 — 当 `resume_with_delta` 目标上下文满足 `deltaHeadroom < 1_024` 且 `freshHeadroom > deltaHeadroom` 时，`AgentSessionRuntimeService` 在 `turn-admitted` 之前通过 `detachBranchTx` 与 `replaceContextId` 单次滚动至新上下文，以 `contextMode: 'seed'` 投递 `full` 交接并写入 `full` 模式的 `data-handoff` 分隔线；同智能体普通 `reuse` 绝不滚动；触发 Stop 或单条本轮输入超窗时干净中止且不会二次滚动。 (verification: unit)
- AC5 — Claude Code 与 Local/ACP 的内联交接投递会对历史 `/command` 词元注入 `/\u2060` 脱敏且不修改 POSIX 文件路径，在维护类斜杠命令（`/compact`、`/clear`、`/context`、`/cost`、`/status`、`/help`、`/doctor`、`/model`）上抑制内联交接与 `data-handoff`，在提示词类斜杠命令（如 `/review`）上保持命令位于第 0 字节并将脱敏上下文附在命令之后，且不影响 Pi Durable 的带外 `seedReference`/`syncDelta`。 (verification: unit)
- AC6 — 基于 `@copilotkit/aimock` 的真实 harness 集成测试端到端验证跨智能体手动 `/compact` 退役、接近满窗 `resume_with_delta` 自动滚动新上下文且无上游爆窗、本轮大输入/图片预算扣减，以及增量余量充足时维持高 KV 前缀缓存命中率。 (verification: unit)
- AC7 — 更新后的架构文档（`docs/dev/references/ai/agent-session-architecture.md` 与 `docs/dev/references/ai/agent-session-runtime.md`）以及双语 Agent Note 生命周期迁移通过 `pnpm docs:check` 与 `pnpm agent-notes:check-transition`。 (verification: docs gate)

## 风险

- **滚动重建连接与并发 Stop / reconcile 的竞态：** 在 `turn-admitted` 之前执行滚动时，每次 `await` 后都必须重新检查 `this.isCurrentEntry(entry)`、`entry.stopping` 与 `this.isTurnLive(entry, turn)`，防止已取消轮次遗留孤立连接。
- **过度悲观的底噪/预留估算导致过早滚动、损失 KV Cache 命中率：** 若 `runtimeStaticOverhead` 或 `workReserve` 估算过于保守，原本健康的 `resume_with_delta` 线程可能提前滚动并失去 90%+ 前缀缓存命中。通过增量模式优先复用 `ThreadContextUsage.free` 实测值、保守封顶 `workReserve`，并在 `@copilotkit/aimock` 缓存命中率回归矩阵中直接验证来缓解。
- **内联历史中的 Unicode 词连接符（`\u2060`）：** 主流模型分词器对 `U+2060` 兼容良好且能可靠阻止 CLI 命令误触发，但必须通过测试确保其绝不注入文件路径、URL 或 Pi Durable 带外写入条目。
