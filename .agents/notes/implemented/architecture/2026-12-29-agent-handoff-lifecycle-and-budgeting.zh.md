# Agent Note: 统一智能体交接生命周期、容量预算与内联投递防护架构

Status: implemented

[English](2026-12-29-agent-handoff-lifecycle-and-budgeting.md) | 中文

## 问题

此前非空智能体会话的跨智能体切换将交接决策分散在四层中，缺乏统一的容量权威：

1. **跨后端手动 `/compact` 会复活已压缩历史：** 当用户在智能体 A 上对话后切换到智能体 B、在 B 上手动执行 `/compact` 再切回 A 时，`resolveBranchContextsTx` 仅在 `data-clear` 处截断，仍为 A 选中旧的保留 `active` 上下文走 `resume_with_delta`，把用户明确要求压缩掉的历史重新复活，且 `previewSessionTransition` 也仍预告增量切换而非全新交接。
2. **容量预算与生命周期所有权分裂在 `sessionHistory.ts` 与 `AgentSessionRuntimeService.ts`：** `sessionHistory.ts` 同时承担容量预算（硬编码 80% 增量阈值与 512 token 下限）与消息序列化/裁剪，忽略 `ThreadContextUsage` 已提供的容量字段（`free`、`reserved`、`outputReservation`、非 `messages` 的 `included` 分类）、运行时静态底噪以及本轮新用户输入与附件开销。由于 `sessionHistory.ts` 无法替换满载原生上下文，高水位 `resume_with_delta` 目标仍会被强行写入 delta，随即触发超窗或昂贵强制压缩。
3. **内联 CLI 交接缺少斜杠命令安全防护：** Claude Code 与 Local/ACP 连接通过 `withAgentContext` 无条件将 `input.context` 拼在 `message.data.parts` 之前。在用户斜杠命令前拼接历史会破坏第 0 字节 CLI 命令解析（或把历史塞进 `/compact` 指令参数），且引用历史中（含 JSON 序列化 `"..."` 片段内）的 `/command` 词元会在扫描提示词的 CLI 中误触发。
4. **被省略历史缺少结构化找回契约：** 当 `readSessionHistory` 因预算省略中间轮次时仅输出自然语言占位符（`[Earlier turns omitted due to handoff context budget]`），迫使未来按需回查工具去解析自由文本而非消费结构化省略区间。

本决策细化[非空智能体会话的无缝切换设计](2026-12-06-seamless-session-agent-switching.md)（补充跨后端手动 `/compact` 分支级退役与分支安全发送前容量滚动，同时保留按后端保留、兄弟分支保留、`resume_with_delta`、`hasDivergedOutsideBranch`、惰性切换与时间线标记），复用既有[上下文用量契约](2026-10-30-agent-context-usage.md)，保留一次性[种子交接状态](../bug-fix/2026-12-27-context-seed-handoff-state.md)，并将容量预算从[交接历史预算与修复](../bug-fix/2026-12-29-handoff-history-budgeting-and-repair.md)抽离，同时保留其 512 token 增量正下限、远端/BPE 计数、白名单序列化、经验证 `firstKeptMessageId` 压缩折叠及 Pi Durable 自愈。两份既有规范均已添加双向互链指向本已实现说明。

## 限界上下文与领域模型

在不新增任何 SQLite 表或迁移的前提下，四个领域概念共同治理跨智能体交接：

1. **分支压缩退役边界（Branch Compaction Retirement Boundary）：** 位于当前分支路径上、严格晚于某保留后端上下文 `lastSeenMessageId` 且归属另一上下文的已完成手动压缩锚点（`data-compaction-anchor`，`status === 'done'`、`trigger === 'manual'`、非 `in-loop`）。与 `data-clear` 不同，它不清空可见产品历史，仅在该分支上退役旧后端的 `resume_with_delta` 资格，兄弟分支不受影响。自动压缩（`trigger === 'auto'`）不会单独退役其他后端。
2. **交接容量快照（Handoff Capacity Snapshot）：** 准入前收集的纯输入：有效窗口（`min(modelContextWindow, contextUsage.contextWindow, autoCompactThreshold)`）、可选已确认 `ThreadContextUsage`（`used`、`free`、`reserved`、`outputReservation`、`breakdown.categories`）、`runtimeStaticOverhead`（L1 实时非 `messages` 的 `included` 分类 -> L2 观测校准或配置 BPE + 运行时基线 -> L3 安全兜底），以及 `currentTurnInputTokens`（出站文本/提醒的本地 `o200k_base` BPE + 图片轻量头尺寸估算或有界兜底 + 以路径清单透传的文件系统 `file://` 非图片附件路径清单 token 估算，仅对内联 `data:` 非图片载荷保留 `DEFAULT_FILE_FALLBACK_TOKENS`）。
3. **交接预算裁决（`HandoffBudgetDecision`）：** 由 `handoffBudget.ts` 产出的纯判定：
   - `mode: 'fresh'` 与 `tokenBudget`（受 `DEFAULT_HANDOFF_MAX_TOKENS`、有效窗口 `25%` 与 `max(MIN_HANDOFF_FLOOR_TOKENS = 512, freshHeadroom)` 上限约束，确保小窗口大提示词绝不会把一次性完整交接预算清零）。
   - `mode: 'fit-delta'` 与 `tokenBudget`（受 `DEFAULT_HANDOFF_MAX_TOKENS`、`windowCap` 与 `max(MIN_DELTA_FLOOR_TOKENS = 512, floor(deltaHeadroom * 0.5))` 约束，且未知用量回退分支同样单次扣减静态底噪并应用半余量上限，确保保守估算绝不会静默丢弃待交付增量）。
   - `mode: 'rollover-fresh'` 与 `tokenBudget`（`freshBudget`）及 `existingThreadBudget`（供未执行滚动的调用方使用的 512 下限保守增量预算），当 `deltaHeadroom < MIN_USEFUL_DELTA_TOKENS`（`1_024`）且 `freshHeadroom > deltaHeadroom` 时触发。
4. **交接物化与省略清单（`HandoffOmissionManifest`）：** 由 `readSessionHistoryWithManifest` / `readHistoryForDirectiveWithManifest` 随序列化 `CherryMessagePart[]` 一并返回的结构化元数据，记录被省略的历史轮次区间（`omittedTurnCount`、`firstOmittedMessageId`、`lastOmittedMessageId`、最多保留最近 50 条的 `omittedMessageIds`），供后续按需历史回查工具直接按精确区间检索。

## 所有权与边界

```text
AgentSessionContextService (SQLite branch topology)
  ├── data-clear hard boundary
  └── cross-backend manual /compact soft retirement (branch-scoped)
              │
              ▼
threadOwnership.ts / sessionTransition.ts (pure ExecutionPlan + excludeContextId allocation + preview)
              │
              ▼
AgentSessionRuntimeService (pre-admission Handoff Admission Gate)
  ├── handoffBudget.ts (pure capacity + rollover verdict, zero I/O/DB)
  ├── one-shot excludeContextId + ensureConnection (branch-safe rollover on rollover-fresh)
  ├── sessionHistory.ts (serialization, compaction fold, head+tail trim, omissionManifest)
  └── inlineHandoffGuard.ts (inline /\u2060 defanging + slash-command turn protection)
              │
              ▼
Runtime Drivers (PiDurable out-of-band seed/delta | Claude/Local inline withAgentContext)
```

- `AgentSessionContextService` 仍是分支拓扑的唯一 SQLite 读取者，绝不导入 `src/main/ai/**`。
- `src/main/ai/agentSession/handoffBudget.ts` 统一拥有全部 token 预算运算、`ThreadContextUsage` 解析、运行时静态底噪估算、本轮输入开销估算与 `fit-delta` / `rollover-fresh` 裁决。
- `src/main/ai/agentSession/sessionHistory.ts` 拥有历史加载、经验证压缩折叠、白名单序列化、受视觉预算约束的历史文件保留、按调用方给定 `tokenBudget` 的「保头+略中+保尾」裁剪以及 `omissionManifest` 输出。
- `src/main/ai/agentSession/inlineHandoffGuard.ts` 拥有内联投递运行时（`claude-code`、`local`）的斜杠命令分类与 Unicode Word Joiner（`/\u2060`）钝化。Pi Durable 的带外 `seedReference`/`syncDelta` 不经过内联提示词前置拼接。
- `AgentSessionRuntimeService` 拥有单次发送前滚动编排（通过一次性 `excludeContextId` 透传至 `AgentRuntimeConnectInput` -> `resolveBranchContextAllocationTx`）与按后端观测到的运行时静态底噪缓存。

## 核心不变量

- **手动压缩退役的分支隔离：** 分支 1 上的手动 `/compact` 仅在分支 1 上退役智能体 A 的保留 `active` 上下文；切回不包含该压缩锚点的兄弟分支 2 时仍为智能体 A 解析 `resume_with_delta`，且同一后端自身更早的手动 `/compact` 绝不会退役自身。
- **绝不重复扣除静态底噪：** 只要 delta 模式下已确认既有原生线程的 `ThreadContextUsage.used`（或 `free`），就绝不再二次扣除 `runtimeStaticOverhead`。
- **交接正下限与精确附件计费：** 文件系统 `file://` 非图片附件按实际透传的文件名与路径清单计费（与 `agentUserContent.ts` 一致），且所有全新交接及未滚动增量裁决均保留 `MIN_HANDOFF_FLOOR_TOKENS = MIN_DELTA_FLOOR_TOKENS = 512`（`rollover-fresh` 上提供 `existingThreadBudget`），避免保守估算把待交付交接或增量清零。
- **普通同智能体 `reuse` 永不滚动：** 容量滚动仅作用于 `resume_with_delta`。常规同智能体续聊保持同步 `turn-admitted`、原生延续与运行时自有压缩。
- **分支安全的单次发送前滚动：** 单轮最多从 `resume_with_delta` 滚动到 `create_fresh` 一次，且仅在 `freshHeadroom > deltaHeadroom` 时于 `turn-admitted` 与 `connection.send()` 之前执行。滚动通过一次性 `excludeContextId` 传入 `resolveBranchContextAllocationTx` 分配全新上下文而非调用 `detachBranchTx`，从而保持共享 `oldContextId` 的兄弟分支处于 `active`（完整保留 `nativeThreadId`），而不再被引用的同后端根上下文由 `activateContextTx`（`supersedeUnreferencedSameBackendRootsTx` + 提交后 `notifyReclaimable`）自动回收。
- **不破坏路径且不误丢交接的内联斜杠防护：** `/\u2060` 钝化仅作用于历史内联文本中行首、空白或 JSON/引号边界处的 `/command`（`` (?<=^|[\s"'`([{])\/([^\s/"'`)\]},.;:!?]+)(?=[,.;:!?]*(?:[\s"'`)\]}]|$)) ``），显式跳过多段及含点 POSIX 路径（`/Users/...`、`/my.app/config.yaml`、`/v1.0/users`、`/usr/bin/node`）、单段 POSIX 根目录（`/tmp`、`/etc`、`/home`、`/workspace` 等）及 URL。出站斜杠分类依据会话当前运行时支持的命令目录（`supportedCommands`）并通过 `AgentRuntimeCommand` 将显式 `contextPlacement`（`'prepend' | 'append'`）透传至 `withAgentContext` 与 `buildLocalPromptContent`：未识别的斜杠形态普通消息（如 Codex 上的 `/model`）、带参数或文件附件的 `/clear`，以及新建 `pending` 上下文完整交接或携带文件附件的 `/compact` 均采用 `prepend`，防止原生 `/compact` 丢弃参数的运行时（如 Codex）吞掉全量历史或附件，确保 `handoffStatus: 'delivered'` 真实有效；无附件 `delta` 交接上已识别的 `/compact` 抑制内联上下文并仅标记该轮消息 `handoffSuppressed: true`，使 `resolveBranchContextsTx` 为下一普通轮次保留待交付增量（同时 `sessionHistory.ts` 仍保留其后独立的 `system` 压缩锚点）；无参且无附件的裸 `/clear` 抑制内联交接与 `data-handoff`；其余已识别斜杠命令（如 `/review`）保留在第 0 字节（`append`）并在命令之后追加已钝化上下文。
- **稳定的省略清单契约：** `readSessionHistoryWithManifest` 每次发生轮次级省略均输出与省略标记一致的 `omissionManifest`（精确省略条数与消息 ID 区间），未省略时返回 `undefined`。

## 生命周期、故障与恢复

| 事件 | 已交付行为 |
| --- | --- |
| 用户执行 A -> B -> 在 B 手动 `/compact` -> 切回 A | `resolveBranchContextsTx` 检测到 B 的手动压缩锚点晚于 A 的 `lastSeenMessageId`，仅在该分支清空 A 的 `matchingActiveContext`，`previewSessionTransition` 与 `resolveTurnHandover` 均解析为 `create_fresh`（`full`）并折叠 B 的经验证压缩摘要。 |
| 用户执行 A -> B -> B 触发自动压缩 -> 切回 A | 自动压缩不会退役 A。若 A 的 `deltaHeadroom >= 1_024`，A 通过 `resume_with_delta` 复用原生线程保住 KV 缓存；否则触发发送前容量滚动。 |
| `resume_with_delta` 的 `deltaHeadroom < 1_024` 且 `freshHeadroom > deltaHeadroom` | 在 `turn-admitted` 之前，宿主关闭旧连接、清空 `lastResumeToken`，并通过一次性 `excludeContextId = oldContextId` 调用 `ensureConnection` -> `driver.connect` -> `resolveBranchContextAllocationTx` 分配全新 `pending` 上下文而不解绑 `oldContextId`。共享 `oldContextId` 的兄弟分支保持原生延续（`status = 'active'` 且 `nativeThreadId` 完好），未被引用的同后端根上下文在 `activateContextTx` 提交时经 `supersedeUnreferencedSameBackendRootsTx` + `notifyReclaimable` 自动回收。滚动后的轮次按 `freshBudget` 以 `full` 模式构建历史，并以 `contextMode: 'seed'` 与 `full` `data-handoff` 分隔线发送。 |
| 滚动重建连接期间用户点击 Stop | 宿主在 `finally` 中清理 `pendingRolloverExcludeContextId`，并在每个 `await` 后复查 `isCurrentEntry`、`entry.stopping`、`currentTurn` 与 `isTurnLive`，于 `connection.send()` 前安全中止。由于 `oldContextId` 从未被急切解绑，当前分支与兄弟分支均不会损坏。 |
| 本轮用户输入自身耗尽估算余量（`freshHeadroom <= deltaHeadroom`） | 宿主跳过滚动，避免无限重连循环，并按 `MIN_DELTA_FLOOR_TOKENS = 512` 交付有界增量，绝不静默丢弃待交付轮次。一旦运行时接受提交（例如 Pi Durable 在提交轮次前写入 delta，且原生输入绑定仅在 `rejected` / `unsupported` 时释放而不在后续上游报错时回滚），该增量即视为已交付，不会自动重发。 |
| `getContextUsage()` 返回 `unknown` / `unsupported` / 超时 | 增量模式回退至同模型缓存的已确认用量或保守动态上限（单次扣减静态底噪并应用 `floor(deltaHeadroom * 0.5)` 与 `512` token 下限），不阻塞本轮发送；全新模式依次回退 L2（观测/配置+基线静态底噪）-> L3 安全默认值。 |
| 内联运行时在待交接（`full`）或 `delta` 状态下收到 `/compact` 或 `/clear` | 无参且无附件的裸 `/clear` 抑制内联 `context` 与 `data-handoff`；带参数或附件的 `/clear` 按 `prepend` 正常投递交接。在新建 `pending` 的 `full` 交接上（或任意携带文件附件的轮次），`/compact` 按 `contextPlacement: 'prepend'` 前置脱敏历史，防止 Codex/ACP/Claude 吞掉全量交接或附件并确保 `handoffStatus: 'delivered'` 真实有效。在已激活的 `delta` 交接（无附件）上，已识别的 `/compact` 抑制内联 `context` 与 `data-handoff`，并仅将该轮消息标记为 `handoffSuppressed: true`，使下一普通轮次仍完整收到待交付增量（同时保留独立的 `system` 压缩锚点）。 |
| 内联运行时在待交接状态下收到 `/review` 等提示词斜杠命令 | `applyInlineHandoffGuard` 与 `withAgentContext` 将 `/review` 保留在第 0 字节，并在其后追加 `/\u2060` 钝化后的交接上下文（保持 `/tmp`、`/etc`、`/home` 等 POSIX 路径完好），`buildLocalPromptContent` 仍将后置历史文件标记为历史附件。 |

## 可证伪假设与复审条件

- **假设 1：** 仅手动压缩（`trigger === 'manual'`）明确代表用户跨后端丢弃早期细节的意图。*复审条件：* 若用户反馈在相近窗口后端上自动压缩也应退役旧后端，则扩展策略。
- **假设 2：** `MIN_USEFUL_DELTA_TOKENS = 1_024` 与 `MIN_DELTA_FLOOR_TOKENS = 512` 兼顾健康 `resume_with_delta` 线程的 KV 缓存保留、规避增量写入即溢出的抖动以及绝不丢弃待交付增量。*复审条件：* 若线上观测显示 `1_024`–`4_096` 余量下仍频繁触发强制自动压缩，则上调阈值。
- **假设 3：** 本地 `o200k_base` BPE、轻量 PNG/JPEG/WebP/GIF 头尺寸解析、`file://` 非图片附件路径清单计费及 L1/L2/L3 静态底噪估算可在零网络延迟下将误差控制在 +/-15% 内。*复审条件：* 若新外部 CLI 存在未暴露在 `ThreadContextUsage` 中的超大隐藏系统提示词，则补充对应校准项。
- **假设 4：** Claude Code 与 ACP CLI 的提示词斜杠命令支持在 `/command [args]` 之后附加多行上下文。*复审条件：* 若某目标 CLI 拒绝多行斜杠命令参数，则改为显式延迟待交接增量至下一普通轮次。

## 备选方案

- **在 `handleCompactionComplete` 中立即将旧后端标为 `reclaimable`：** 已拒绝，因为存在并行编辑分支时会误毁兄弟分支上尚未执行 `/compact` 的智能体 A 原生线程。在 `resolveBranchContextsTx` 内做分支级识别零迁移、分支安全，并天然保持 `previewSessionTransition` 一致。
- **滚动时调用 `detachBranchTx(oldContextId)`：** 已拒绝，因为 `detachBranchTx` 会全局将 `oldContextId` 标为 `reclaimable` 并清空 `nativeThreadId`，既破坏共享 `oldContextId` 的兄弟分支，也导致 Claude 转录 GC 无法定位待删文件。改为经 `resolveBranchContextAllocationTx` 透传一次性 `excludeContextId`，保留兄弟分支并由 `activateContextTx`（`supersedeUnreferencedSameBackendRootsTx` + `notifyReclaimable`）负责未引用根回收。
- **在 `readSessionHistory` 内或 `turn-admitted` 之后执行滚动：** 已拒绝，因为 `readSessionHistory` 是无连接所有权的纯读取器，且 `ensureConnection` 按设计拒绝替换已准入轮次的连接。在 `AgentSessionRuntimeService` 发送前门控执行滚动可完整保留现有状态机不变量。
- **以静态 JSON 底噪表作为主数据源：** 已拒绝，因为 Cherry Studio 的 `ThreadContextUsage` 已直接提供 Pi Durable 与 Claude Code 的逐项实时用量（`system-prompt`、`system-tools`、`mcp-tools`、`skills`、`memory-files`、`reserved`、`free`）。静态基线仅作为经实时观测校准的 L2/L3 兜底。
- **在同一 PR 栈内同步注入按需历史回查 MCP 工具：** 已拒绝，避免过早耦合；先通过 `sessionHistory.ts` 暴露稳定的 `omissionManifest` 契约，供后续回查工具零侵入接入。

## 决策

1. **分支级跨后端手动 `/compact` 退役（`src/main/data/services/AgentSessionContextService.ts`）：** `readBranchPathChunkTx` 为已完成且非 `in-loop` 的 `trigger === 'manual'` 压缩锚点投影 `manual_compaction`。`resolveBranchContextsTx` 解析压缩归属上下文（直接 `contextId ?? inputContextId` 或最近前序归属消息），仅当外部上下文在 `matchingActiveRow` 末轮之后提交了手动压缩时，才在该分支清空 `matchingActiveRow`。
2. **纯容量预算权威（`src/main/ai/agentSession/handoffBudget.ts`）：** 集中实现 `readImageDimensionsFromBytes`、`estimateImageTokensFromBytes`、`estimateFilePartTokens`（图片解析头尺寸、`file://` 非图片附件按路径清单计费、内联 `data:` 载荷走有界兜底）、`estimateCurrentTurnInputTokens`、`estimateCurrentTurnInputTokensBpe`、`resolveRuntimeStaticOverhead`（L1 实时非 `messages` `included` 分类 -> L2 观测/配置+基线 -> L3 兜底）以及 `evaluateHandoffBudget`（`fresh` | `fit-delta` | `rollover-fresh`，保留 `MIN_DELTA_FLOOR_TOKENS = 512` 并在 `rollover-fresh` 上暴露 `existingThreadBudget`）。
3. **收窄历史物化器与 `omissionManifest`（`src/main/ai/agentSession/sessionHistory.ts`）：** 默认预算委托给 `evaluateHandoffBudget`（未滚动增量调用使用 `existingThreadBudget`），支持上游传入 `budgetDecision` / `resolvedBudgetTokens`，按剩余视觉预算约束历史文件保留，并新增 `readSessionHistoryWithManifest` / `readHistoryForDirectiveWithManifest` 返回 `HandoffOmissionManifest`，同时保持 `readSessionHistory` / `readHistoryForDirective` 向后兼容。
4. **分支安全的发送前增量滚动与底噪校准（`src/main/ai/agentSession/threadOwnership.ts`、`src/main/ai/runtime/types.ts`、`src/main/ai/runtime/piDurable/`、`src/main/ai/runtime/claudeCode/`、`src/main/ai/agentSession/localContext.ts`、`src/main/ai/runtime/LocalRuntimeDriver.ts`、`src/main/ai/agentSession/AgentSessionRuntimeService.ts`）：** 保持普通 `reuse` / `full` 轮次的同步 `turn-admitted` 时序，仅对 `resume_with_delta` 在 `turn-admitted` 前评估 `evaluateHandoffBudget`，当裁决为 `rollover-fresh` 时通过一次性 `excludeContextId` 执行单次分支安全滚动（不解绑 `oldContextId`），并按后端与工作区缓存已确认 `ThreadContextUsage` 的非 `messages` `included` 静态底噪观测值。
5. **内联 CLI 斜杠命令投递防护（`src/main/ai/agentSession/inlineHandoffGuard.ts`、`src/main/ai/runtime/agentUserContent.ts`、`src/main/ai/runtime/localContent.ts`）：** 对空白及 JSON/引号边界的历史 `/command` 词元注入 `/\u2060` 钝化，跳过多段 POSIX 路径、单段 POSIX 根目录（`/tmp`、`/etc`、`/home` 等）与 URL；在维护类斜杠命令上抑制内联交接与 `data-handoff`；在提示词类斜杠命令上保留第 0 字节并将已钝化上下文后置；保持 Pi Durable 带外 `seedReference`/`syncDelta` 不受影响。

## 影响

- 跨智能体交接完整尊重用户手动 `/compact` 边界，同时不破坏兄弟分支，也不会因自动压缩误弃健康 KV 缓存。
- 容量预算准确计入实时 `ThreadContextUsage` 预留、运行时静态底噪、路径清单附件成本与大尺寸用户输入/图片，在增量模式下绝不重复扣除静态底噪，也绝不把待交付增量清零。
- 高水位 `resume_with_delta` 线程可平滑滚动到全新上下文且不破坏兄弟分支或 Claude 转录 GC，健康增量线程继续维持 >90% KV 前缀缓存命中率。
- 内联 CLI 运行时安全隔离用户斜杠命令与历史引用 `/command` 词元同时完整保留 POSIX 路径与根目录，`omissionManifest` 为后续按需历史回查工具奠定稳定契约。

## 验证

- AC1 — `pnpm test:main src/main/ai/agentSession/__tests__/sessionTransition.test.ts src/main/data/services/__tests__/AgentSessionContextService.test.ts src/main/ai/agentSession/__tests__/threadOwnership.test.ts`（23/23 通过）：验证 `previewSessionTransition`、`resolveTurnHandover` 与 `resolveBranchContextAllocationTx` 的分支级跨后端手动 `/compact` 退役（含无回复独立 `/compact` 顺序）、独立手动 `/compact` 显式写入 `data.contextId` 归属、内联增量 `/compact` 上的 `handoffSuppressed` 增量保留、新上下文折叠经验证压缩摘要、兄弟分支 `resume_with_delta` 保留、自动压缩不退役，以及 `excludeContextId` 分支安全新分配。
- AC2 — `pnpm test:main src/main/ai/agentSession/__tests__/handoffBudget.test.ts`（8/8 通过）：验证 PNG/JPEG/GIF/WebP 头尺寸解析、大体积工作区 `file://` 文本附件的路径清单计费及文本 BPE/图片头估算、L1/L2/L3 静态底噪解析、`ThreadContextUsage.free` 直接消费且不重复扣底噪、未知用量增量回退的单次静态底噪扣除与半余量上限、`MIN_HANDOFF_FLOOR_TOKENS = MIN_DELTA_FLOOR_TOKENS = 512`（`existingThreadBudget` 与全新交接下限）、`rollover-fresh` 信号以及全新预算随输入成比例收紧。
- AC3 — `pnpm test:main src/main/ai/agentSession/__tests__/sessionHistory.test.ts`（38/38 通过）：验证 `evaluateHandoffBudget` 委托（未滚动增量返回 `existingThreadBudget`）、远端/跨方言校准下 `calibratedTextTokens + retainedFileTokens <= tokenBudget` 联合上限重算、`handoffSuppressed` 维护轮次之后保留独立 `system` 压缩锚点、`resolvedBudgetTokens` 透传、直接与懒水合裁剪下的精确 `omissionManifest` 区间以及无省略时返回 `undefined`。
- AC4 — `pnpm test:main src/main/ai/agentSession/__tests__/AgentSessionRuntimeService.handoff.test.ts src/main/ai/agentSession/__tests__/threadOwnership.test.ts`（43/43 通过）：验证基于 `excludeContextId` 的单次发送前 `resume_with_delta` 滚动（新上下文以 `contextMode: 'seed'` 与 `full` `data-handoff` 激活，同时保持 `oldContextId` 为 `active` 且 `nativeThreadId` 完好以供兄弟分支 2 延续）、按 `(runtimeKind, workspace)` 隔离底噪观测缓存、携带两个 48KB+ 工作区 `file://` 文本附件时的增量完整交付、高水位同智能体普通 `reuse` 零滚动、非增量轮次同步准入时序保留以及 Stop 安全取消。
- AC5 — `pnpm test:main src/main/ai/agentSession/__tests__/inlineHandoffGuard.test.ts src/main/ai/runtime/__tests__/agentUserContent.test.ts src/main/ai/runtime/__tests__/localContent.test.ts src/main/ai/agentSession/__tests__/AgentSessionRuntimeService.handoff.test.ts`（66/66 通过）：验证空白及 JSON/引号边界的 `/\u2060` 钝化不破坏多段及含点 POSIX 路径（`/my.app/config.yaml`、`/v1.0/users`、`/next.js/docs`）、单段 POSIX 根目录（`/tmp`、`/etc`、`/home`、`/workspace`、`/var`）或 URL、依据运行时 `supportedCommands` 与显式 `contextPlacement` 透传在未识别斜杠普通消息（Codex `/model`）、带参数或附件 `/clear` 以及完整交接或带附件 `/compact` 上保持前置交接（经真实 `CodexSession` dispatcher 回归验证）、无附件内联增量 `/compact` 的 `handoffSuppressed` 增量保留、裸 `/clear` 抑制交接、已识别提示词命令（`/review`）第 0 字节后置交接，以及 Pi Durable 带外交接不受影响。
- AC6 — `pnpm test:main src/main/ai/agentSession/__tests__/handoffAudit.aimock.integration.test.ts`（16/16 通过）：验证基于 `@copilotkit/aimock` 的全真 Harness 端到端链路：真实 Local ACP -> 真实 Pi Durable 手动 `/compact` -> 真实 Local ACP 退役并折叠摘要（`TC-14`）、真实大提示词（~8K token）+ 1000×750 PNG 附件在真实 Pi Durable 32K 线上载荷内安全收敛（`TC-15`，51.1% 窗口，保留 2 vs 8 轮历史）、真实 Pi Durable 16K 高水位 `resume_with_delta` 滚动同时保留兄弟分支 2 活跃上下文（`TC-16`，48.8% 窗口），以及健康 Pi Durable、真实 Claude Code CLI 与 Local ACP 往返维持 >90% KV 前缀命中率（`TC-02`–`TC-13`）。
- AC7 — `pnpm docs:check && pnpm agent-notes:check-transition --base spec/agent-handoff-lifecycle-budgeting`：验证架构文档更新（`agent-session-architecture.md`、`agent-session-runtime.md`）、既有决策文档双向互链、双语配对检查以及合法的 `proposed -> implemented` 规范流转。
