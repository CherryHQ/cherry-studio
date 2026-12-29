# Agent Note: 统一智能体交接生命周期、容量预算与内联投递防护架构

Status: implemented

[English](2026-12-29-agent-handoff-lifecycle-and-budgeting.md) | 中文

## 问题

非空智能体会话上的跨智能体切换此前将交接决策分散在四个层级中，缺少统一的容量权威：

1. **跨后端手动 `/compact` 会复活已被压缩的历史：** 当用户在智能体 A 上运行多轮，切换到智能体 B 并执行手动 `/compact`，再切回智能体 A 时，`resolveBranchContextsTx` 只在 `data-clear` 处截断。它仍会选中 A 保留的 `active` 上下文走 `resume_with_delta`，把用户明确要求摘要丢弃的旧轮次在 A 中重新复活，且 `previewSessionTransition` 也会误报为增量交接而非新建交接。
2. **预算与生命周期所有权在 `sessionHistory.ts` 与 `AgentSessionRuntimeService.ts` 之间割裂：** `sessionHistory.ts` 既负责容量预算（硬编码 80% 增量阈值与 512 token 底线），又负责消息序列化与裁剪，却没有消费 `ThreadContextUsage` 已提供的分配字段（`free`、`reserved`、`outputReservation`、非 `messages` 的 `included` 分类）、Runtime 静态底噪以及本轮待发送提示词和附件开销。由于 `sessionHistory.ts` 无权替换已满的原生上下文，接近满窗的 `resume_with_delta` 目标仍会被强塞增量，随后立即触发上游爆窗或代价高昂的强制压缩。
3. **内联 CLI 交接缺少斜杠命令防护：** Claude Code 与 Local/ACP 连接通过 `withAgentContext` 无条件将 `input.context` 拼在 `message.data.parts` 前面。把历史文本拼在用户斜杠命令之前会破坏第 0 字节的 CLI 命令识别（或把历史塞进 `/compact` 指令参数），同时历史文本中引用的 `/command` 词元也可能在扫描全文的 CLI 中误触发命令。
4. **被省略历史缺少结构化恢复契约：** `readSessionHistory` 因预算裁剪轮次时仅输出一段纯文本提示（`[Earlier turns omitted due to handoff context budget]`），后续接入按需回读历史工具时无法直接获取结构化的省略消息范围，只能反解析文本。

本决策对[无缝切换架构](2026-12-06-seamless-session-agent-switching.md)进行局部演进（新增分支级跨后端手动压缩退役与发送前增量容量滚动，完整保留按后端保留、`resume_with_delta`、`hasDivergedOutsideBranch`、惰性切换与时间线标记），直接消费不变的[上下文占用契约](2026-10-30-agent-context-usage.md)，保持一次性[种子交接状态](../bug-fix/2026-12-27-context-seed-handoff-state.md)不变，并将容量预算从[交接历史预算与自愈修复](../bug-fix/2026-12-29-handoff-history-budgeting-and-repair.md)中抽离，同时保留其远端/BPE 计数、白名单序列化、经验证的 `firstKeptMessageId` 压缩折叠以及 Pi Durable 脏数据自愈能力。

## 限界上下文与领域模型

四个领域概念在不新增 SQLite 表或数据库迁移的前提下统一治理跨智能体交接：

1. **分支压缩退役边界（Branch Compaction Retirement Boundary）：** 位于当前活动分支路径上、严格晚于某保留后端上下文 `lastSeenMessageId` 且由其他上下文写入的已完成手动压缩锚点（`data-compaction-anchor`，`status === 'done'`，`trigger === 'manual'`，非 `in-loop`）。与 `data-clear` 不同，它不清空可见产品历史，只使旧后端在该分支上失去 `resume_with_delta` 资格，平行编辑分支不受影响。自动压缩（`trigger === 'auto'`）不会单独退役其他后端。
2. **交接容量快照（Handoff Capacity Snapshot）：** 准入前收集的纯输入：有效窗口（`min(modelContextWindow, contextUsage.contextWindow, autoCompactThreshold)`）、可选的已确认 `ThreadContextUsage`（`used`、`free`、`reserved`、`outputReservation`、`breakdown.categories`）、`runtimeStaticOverhead`（L1 实时非 `messages` 的 `included` 分类之和 -> L2 观测校准或配置态 BPE 加 Runtime 基线 -> L3 安全兜底）以及 `currentTurnInputTokens`（本轮文本/提醒的本地 `o200k_base` BPE + 轻量图片头尺寸估算或有界兜底 + 文件附件估算）。
3. **交接预算判决（`HandoffBudgetDecision`）：** 由 `handoffBudget.ts` 输出的纯判决：
   - `mode: 'fresh'` 及 `tokenBudget`（受 `DEFAULT_HANDOFF_MAX_TOKENS`、有效窗口 `25%` 与 `freshHeadroom` 共同约束）。
   - `mode: 'fit-delta'` 及 `tokenBudget`（受 `DEFAULT_HANDOFF_MAX_TOKENS` 与 `50%` `deltaHeadroom` 共同约束）。
   - `mode: 'rollover-fresh'` 及 `tokenBudget`（当 `deltaHeadroom < MIN_USEFUL_DELTA_TOKENS`（`1_024`）且 `freshHeadroom > deltaHeadroom` 时触发）。
4. **交接物化与省略清单（`HandoffOmissionManifest`）：** 通过 `readSessionHistoryWithManifest` / `readHistoryForDirectiveWithManifest` 与序列化后的 `CherryMessagePart[]` 伴随返回的结构化元数据，记录被省略的历史轮次范围（`omittedTurnCount`、`firstOmittedMessageId`、`lastOmittedMessageId` 以及上限 50 条的 `omittedMessageIds`），供后续按需回读工具直接精确查询而无需解析自然语言提示。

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
  ├── detachBranchTx + ensureConnection (single-shot rollover on rollover-fresh)
  ├── sessionHistory.ts (serialization, compaction fold, head+tail trim, omissionManifest)
  └── inlineHandoffGuard.ts (inline /\u2060 defanging + slash-command turn protection)
              │
              ▼
Runtime Drivers (PiDurable out-of-band seed/delta | Claude/Local inline withAgentContext)
```

- `AgentSessionContextService` 仍是分支拓扑的唯一 SQLite 读取方，不导入 `src/main/ai/**`。
- `src/main/ai/agentSession/handoffBudget.ts` 独占所有 token 预算计算、`ThreadContextUsage` 解析、Runtime 静态底噪估算、本轮新输入开销统计以及 `fit-delta` / `rollover-fresh` 判决。
- `src/main/ai/agentSession/sessionHistory.ts` 负责历史加载、经验证压缩点折叠、白名单序列化、受视觉预算约束的历史图片保留、按调用方给定 `tokenBudget` 执行保头略中保尾裁剪，并输出 `omissionManifest`。
- `src/main/ai/agentSession/inlineHandoffGuard.ts` 独占内联投递 Runtime（`claude-code`、`local`）的斜杠命令分类与 Unicode 词连接符（`/\u2060`）脱敏。Pi Durable 的带外 `seedReference`/`syncDelta` 不经过内联提示词拼接。
- `AgentSessionRuntimeService` 负责发送前单次滚动编排以及按后端维度维护的观测静态底噪缓存。

## 不变式

- **手动压缩退役的分支隔离性：** 分支 1 上的手动 `/compact` 仅在分支 1 上退役智能体 A 保留的 `active` 上下文；切回不含该压缩锚点的平行分支 2 时，智能体 A 仍可正常走 `resume_with_delta`，且后端自身早先执行的手动 `/compact` 绝不会退役自己。
- **静态底噪绝不重复扣减：** 在增量模式下，只要已有原生线程确认了 `ThreadContextUsage.used`（或 `free`），绝不再额外扣减一次 `runtimeStaticOverhead`。
- **同智能体普通 `reuse` 永不自动滚动：** 容量自动滚动仅适用于 `resume_with_delta`。同智能体正常对话维持同步 `turn-admitted` 准入、原生续跑并交由其自身压缩机制处理。
- **单轮滚动有界性：** 单轮内从 `resume_with_delta` 到 `create_fresh` 的自动滚动最多执行一次，且仅在 `freshHeadroom > deltaHeadroom` 时触发，防止单条本轮用户输入本身超窗时陷入重连死循环。
- **发送前滚动时机：** 自动滚动的旧上下文卸载（`detachBranchTx` -> `reclaimable`）、清理 `lastResumeToken` 与新连接建立严格发生在 `turn-admitted` 和 `connection.send()` 之前，在不改动数据库 schema 的前提下保持 `ActiveHarnessContext` 与 `PendingHarnessContext` 不变式。
- **内联斜杠命令安全且不破坏路径：** `/\u2060` 脱敏仅作用于历史内联交接文本的行首、空白或 JSON/引号边界（`(?<=^|[\s"'`([{])\/(?=[^\s/"'`)\]}]+(?:[\s"'`)\]}]|$))`），绝不改写 POSIX 文件路径（`/Users/...`、`/usr/bin/node`）与 URL。维护类斜杠命令（`/compact`、`/clear`、`/context`、`/cost`、`/status`、`/help`、`/doctor`、`/model`）抑制内联交接与 `data-handoff`；提示词类斜杠命令（如 `/review`）保持在第 0 字节，脱敏后的交接上下文追加在命令之后。
- **稳定的省略清单契约：** `readSessionHistoryWithManifest` 发生任何轮次级省略时，均输出与省略提示一致的精确 `omissionManifest`（省略消息 ID 与数量）；无省略时返回 `undefined`。

## 生命周期、故障与恢复

| 事件 | 已交付结果 |
| --- | --- |
| 用户执行 A -> B -> B 上手动 `/compact` -> 切回 A | `resolveBranchContextsTx` 检测到晚于 A 的 `lastSeenMessageId` 的外部手动压缩锚点，仅在当前分支移除 A 的 `matchingActiveContext`；`previewSessionTransition` 与 `resolveTurnHandover` 一致解析为 `create_fresh`（`full`），并折叠 B 的经验证压缩摘要。 |
| 用户执行 A -> B -> B 上自动压缩 -> 切回 A | 自动压缩不会退役 A。只要 A 的 `deltaHeadroom >= 1_024`，A 继续通过 `resume_with_delta` 复用原生线程（保住 A 的 KV Cache）；否则进入发送前自动滚动。 |
| `resume_with_delta` 满足 `deltaHeadroom < 1_024` 且 `freshHeadroom > deltaHeadroom` | 在 `turn-admitted` 之前，宿主通过 `detachBranchTx` 将旧 `active` 上下文标为 `reclaimable`（接入既有异步 scoped autoGC），清除 `lastResumeToken`，关闭旧连接，通过 `ensureConnection` 打开全新的 `pending` 上下文，以 `freshBudget` 重新生成 `full` 交接历史，并以 `contextMode: 'seed'` 发送及持久化 `full` 模式的 `data-handoff` 分隔线。 |
| 自动滚动重建连接期间用户点击 Stop | 宿主在每次 `await` 后重新校验 `isCurrentEntry`、`entry.stopping`、`currentTurn` 与 `isTurnLive`，并在 `connection.send()` 前中止。新分配的 `pending` 上下文保持有效，下一轮可继续完成全量交接，不丢历史。 |
| 仅本轮新输入本身已超过窗口（`freshHeadroom <= deltaHeadroom`） | 宿主跳过滚动，避免无限重连循环，以最小/零交接预算继续交由正常错误路径反馈超大输入。 |
| `getContextUsage()` 返回 `unknown` / `unsupported` 或超时 | 增量模式回退到同模型缓存读数或保守动态上限，不阻断发送；新建模式依次回退 L2（观测/配置态加基线静态底噪）-> L3 安全默认值。 |
| 内联 Runtime 收到 `/compact` 等维护类命令且存在待投递/增量交接 | `applyInlineHandoffGuard` 抑制内联 `context` 与该轮 `data-handoff` 分隔线，确保原生命令原样执行。 |
| 内联 Runtime 收到 `/review` 等提示词类斜杠命令且存在交接上下文 | `applyInlineHandoffGuard` 与 `withAgentContext` 将 `/review` 保留在第 0 字节并在其后追加经 `/\u2060` 脱敏的交接上下文，同时 `buildLocalPromptContent` 仍将后置的历史文件标记为历史附件。 |

## 可证伪假设与重审条件

- **假设 1：** 只有手动压缩（`trigger === 'manual'`）表达了用户跨后端丢弃旧细节的意图。*重审条件：* 若用户反馈显示在相近窗口后端上触发自动压缩也应退役旧后端，再重新评估自动压缩的退役策略。
- **假设 2：** `MIN_USEFUL_DELTA_TOKENS = 1_024` 能在“保住健康 `resume_with_delta` 的 KV Cache”与“避免立刻爆窗/强制压缩”之间取得平衡。*重审条件：* 若观测到剩余空间在 `1_024~4_096` 时增量写入后仍频繁触发强制自动压缩，则上调该阈值。
- **假设 3：** 本地 `o200k_base` BPE 配合轻量 PNG/JPEG/WebP/GIF 头尺寸读取（不解码像素）及 L1/L2/L3 静态底噪估算能在不引入网络延迟的前提下将误差控制在 ±15% 以内。*重审条件：* 若新外部 CLI 引入未体现在 `ThreadContextUsage` 分类中的大体积隐藏系统提示，需补充对应驱动测量接口。
- **假设 4：** Claude Code 与 ACP CLI 上的提示词类斜杠命令支持在 `/command [args]` 后附加参考上下文。*重审条件：* 若某目标 CLI 拒绝多行斜杠命令参数，则改为显式待投递增量状态以替代后置上下文。

## 考虑过的替代方案

- **在 `handleCompactionComplete` 中直接将旧后端标为 `reclaimable`：** 否决。带平行编辑分支的会话会在未执行 `/compact` 的兄弟分支上误毁智能体 A 的原生线程。在 `resolveBranchContextsTx` 中做分支级检测零迁移、分支安全，且自动保持 `previewSessionTransition` 一致。
- **在 `readSessionHistory` 内部或 `turn-admitted` 之后执行滚动：** 否决。`readSessionHistory` 是纯读取器不拥有连接，且 `ensureConnection` 会故意拒绝替换已进入 `turn-admitted` 的连接。发送前滚动完整保留现有状态机不变式。
- **以静态签入的 JSON 底噪表作为主来源：** 否决。Cherry Studio 的 `ThreadContextUsage` 已为 Pi Durable 和 Claude Code 提供实时分类 token 读数（`system-prompt`、`system-tools`、`mcp-tools`、`skills`、`memory-files`、`reserved`、`free`）。静态基线仅作为 L2/L3 兜底，并结合实时观测动态校准。
- **在本次 stack 中一并注入按需回读历史 MCP 工具：** 否决，避免过度耦合范围。本次先在 `sessionHistory.ts` 暴露稳定的 `omissionManifest` 契约，后续接入回读工具时无需再改预算与序列化层。

## 决策

1. **分支级跨后端手动 `/compact` 退役（`src/main/data/services/AgentSessionContextService.ts`）：** `readBranchPathChunkTx` 投影已完成且非 `in-loop` 的手动 `data-compaction-anchor`（`manual_compaction`）。`resolveBranchContextsTx` 解析该压缩的归属上下文（直接 `contextId ?? inputContextId` 或最近一条前驱已归属消息），仅当其他上下文在 `matchingActiveRow` 最后一轮之后提交了手动压缩时，才在该分支清除 `matchingActiveRow`。
2. **纯容量预算权威模块（`src/main/ai/agentSession/handoffBudget.ts`）：** 集中实现 `readImageDimensionsFromBytes`、`estimateImageTokensFromBytes`、`estimateFilePartTokens`、`estimateCurrentTurnInputTokens`、`estimateCurrentTurnInputTokensBpe`、`resolveRuntimeStaticOverhead`（L1 实时非 `messages` 的 `included` 分类 -> L2 观测/配置加基线 -> L3 安全兜底）与 `evaluateHandoffBudget`（`fresh` | `fit-delta` | `rollover-fresh`）。
3. **收窄历史物化器并暴露 `omissionManifest`（`src/main/ai/agentSession/sessionHistory.ts`）：** 将兜底预算委托给 `evaluateHandoffBudget`，支持上游直接传入 `budgetDecision` / `resolvedBudgetTokens`，按剩余视觉预算约束保留的历史图片，并通过 `readSessionHistoryWithManifest` / `readHistoryForDirectiveWithManifest` 返回 `HandoffOmissionManifest`，同时保持 `readSessionHistory` / `readHistoryForDirective` 向后兼容。
4. **发送前增量自动滚动与底噪观测缓存（`src/main/ai/agentSession/AgentSessionRuntimeService.ts`）：** 保持普通 `reuse` / `full` 轮次同步 `turn-admitted`，在 `resume_with_delta` 进入 `turn-admitted` 之前执行 `evaluateHandoffBudget`，在返回 `rollover-fresh` 时单次执行 `detachBranchTx`、`invalidateContextUsage`、清除 `lastResumeToken`、`closeConnectionAsync` 与 `ensureConnection`，并从已确认的 `ThreadContextUsage` 中按后端 + 工作区缓存观测到的非 `messages` 静态底噪。
5. **内联 CLI 斜杠命令投递防护（`src/main/ai/agentSession/inlineHandoffGuard.ts`、`src/main/ai/runtime/agentUserContent.ts`、`src/main/ai/runtime/localContent.ts`）：** 在空白与 JSON/引号边界对历史 `/command` 词元注入 `/\u2060` 脱敏且不改写 POSIX 路径或 URL，在维护类命令上抑制内联交接与 `data-handoff`，在提示词类斜杠命令上保留命令在第 0 字节并将脱敏上下文附在命令之后，且不影响 Pi Durable 的带外 `seedReference`/`syncDelta`。

## 后果

- 跨智能体交接准确遵循用户手动 `/compact` 边界，同时不破坏平行编辑分支，也不因另一后端自动压缩误伤健康 KV Cache。
- 预算计算准确计入实时 `ThreadContextUsage` 预留、Runtime 静态底噪与大体积本轮输入/图片，且增量模式下绝不重复扣减底噪。
- 接近满窗的 `resume_with_delta` 线程可平滑滚动至新上下文而非爆窗或触发昂贵压缩，同时健康增量线程保持 90%+ 前缀缓存命中率。
- 内联 CLI Runtime 安全处理用户斜杠命令与历史引用中的 `/command` 词元，`omissionManifest` 为后续按需回读历史工具提供稳定契约。

## 验证

- AC1 — `pnpm test:main src/main/ai/agentSession/__tests__/sessionTransition.test.ts src/main/data/services/__tests__/AgentSessionContextService.test.ts src/main/ai/agentSession/__tests__/threadOwnership.test.ts`（19/19 通过）：验证分支级跨后端手动 `/compact` 退役在 `previewSessionTransition` 与 `resolveTurnHandover` 中一致生效、新上下文折叠经验证压缩摘要、兄弟分支保持 `resume_with_delta`、自动压缩不退役以及后端自身早先手动 `/compact` 不退役。
- AC2 — `pnpm test:main src/main/ai/agentSession/__tests__/handoffBudget.test.ts`（7/7 通过）：验证 PNG/JPEG/GIF/WebP 头部尺寸解析、本轮 BPE/图片/文件开销估算、L1/L2/L3 静态底噪解析、`ThreadContextUsage.free` 直接消费且不重复扣减、`rollover-fresh` 判决、超大本轮输入不滚动守卫以及新建预算按比例收紧。
- AC3 — `pnpm test:main src/main/ai/agentSession/__tests__/sessionHistory.test.ts`（36/36 通过）：验证 `evaluateHandoffBudget` 委托、`resolvedBudgetTokens` 覆盖、保留历史图片预算约束、直接与延迟加载裁剪下的精确 `omissionManifest` 边界，以及未省略时返回 `undefined`。
- AC4 — `pnpm test:main src/main/ai/agentSession/__tests__/AgentSessionRuntimeService.handoff.test.ts`（38/38 通过）：验证发送前单次 `resume_with_delta` 自动滚动（`detachBranchTx` -> `reclaimable`、新上下文激活、`contextMode: 'seed'`、`full` 模式 `data-handoff`）、同智能体接近满窗 `reuse` 绝不滚动、非增量轮次同步准入时序以及取消安全性。
- AC5 — `pnpm test:main src/main/ai/agentSession/__tests__/inlineHandoffGuard.test.ts src/main/ai/runtime/__tests__/agentUserContent.test.ts src/main/ai/agentSession/__tests__/AgentSessionRuntimeService.handoff.test.ts`（47/47 通过）：验证空白及 JSON/引号边界 `/\u2060` 脱敏且不修改 POSIX 路径与 URL、维护类命令抑制内联交接与 `data-handoff`、`withAgentContext`/`buildAgentUserContent`/`buildLocalPromptContent` 保持提示词斜杠命令位于第 0 字节，以及 Pi Durable 带外交接不受影响。
- AC6 — `pnpm test:main src/main/ai/agentSession/__tests__/handoffAudit.aimock.integration.test.ts`（15/15 通过）：端到端验证跨后端手动 `/compact` 退役（`TC-14`）、32K 窗口下 14K 本轮输入加静态底噪收紧新建预算（`TC-15`），以及健康 Pi Durable、Claude Code CLI 与 Local ACP 往返维持 90%+ KV 前缀缓存命中率（`TC-02`–`TC-13`）。
- AC7 — `pnpm docs:check && pnpm agent-notes:check-transition --base spec/agent-handoff-lifecycle-budgeting`：验证架构文档更新（`agent-session-architecture.md`、`agent-session-runtime.md`）、双语配对与合法的 `proposed -> implemented` Spec 生命周期迁移。
