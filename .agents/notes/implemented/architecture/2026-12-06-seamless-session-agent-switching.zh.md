# Agent Note: 非空智能体会话的无缝切换设计

Status: implemented

[English](2026-12-06-seamless-session-agent-switching.md) | 中文

## 问题

[线程与 Harness 归属规范](2026-12-02-agent-thread-harness-ownership.md)引入了延迟 `PATCH` 改绑（`AgentLifecycleService.reassignSession`）、`ExecutionPlan`（`reuse` 与 `create_fresh`）以及 `agent_session_context.status`（`pending | active | reclaimable`）。但此前仍有五个缺口阻碍非空智能体会话实现无缝、无损切换：

1. **跨后端切换在首次发送后即销毁原原生线程。** 在 [AgentSessionContextService](../../../../src/main/data/services/AgentSessionContextService.ts) 中，`activateContextTx` 会调用 `supersedeIncompatibleRootsTx`，将同会话内所有拥有不同 `runtimeKind`、`localProviderId` 或 Claude `configDir` 的旧非回收根上下文标记为 `reclaimable` 并触发提交后定向 autoGC。用户按 `A -> B` 切换并在 `B` 发送一轮后，`A` 的 Durable `.sqlite` 或 Claude `.jsonl` 原生状态即被永久解绑并回收，切回 `B -> A` 只能退化为有损的 `create_fresh` 摘要接力。
2. **缺少 `resume_with_delta` 执行计划与分支分叉守卫。** 即使 `A` 的 `active` 上下文保留在磁盘上，[resolveBranchContextTx](../../../../src/main/data/services/AgentSessionContextService.ts) 也会停在当前分支末尾由 `B` 产出的消息上，导致 [resolveExecutionTransition](../../../../src/main/ai/agentSession/threadOwnership.ts) 将 `B -> A` 判定为 `create_fresh`。此外，若 `A` 的原生线程曾在其他分支继续演进（例如通过编辑重发产生当前分支祖先链之外的轮次），缺少分支分叉守卫的原生恢复会泄漏跨分支历史。
3. **Pi Durable 对重复的上下文同步写入存在请求去重。** 在 [PiDurableRuntime](../../../../packages/agent-runtime-pi-durable/src/runtime.ts) 中，`initializeContext(text)` 使用固定 `requestId: 'cherry.reference-context'` 提交写请求。由于 Pi Durable 会按会话内的 `requestId` 去重，同一 Durable 线程上第二次注入 `cherry.reference-context`（例如 `A -> B -> A` 或 `A -> B -> A -> B -> A`）会被静默忽略。
4. **急切关闭暖连接、渠道会话粘滞绑定以及子归档缺少改绑校验。** [AgentLifecycleService](../../../../src/main/ai/agents/AgentLifecycleService.ts) 的 `reassignSession` 会无条件调用 `closeSessionForArchive(sessionId)`，导致 `A -> B（未发送）-> A` 丢失暖连接。同时，[AgentSessionService](../../../../src/main/data/services/AgentSessionService.ts) 改绑时会清除定时任务复用（`taskId`），却未将 `agent_channel_session.isActive` 置为 `false`，且 [AgentChannelService](../../../../src/main/data/services/AgentChannelService.ts) 的 `findBySessionId` 未过滤 `isActive = true`，使已改绑的渠道会话仍被后续入站消息劫持；针对子归档会话（`ownerSessionId !== null`）的独立改绑也缺少显式拒绝校验。
5. **界面禁止非空会话切换且缺少内联状态指示。** [AgentChat](../../../../src/renderer/pages/agents/AgentChat.tsx) 在存在消息后将 `agentTriggerMode` 锁定为 `'edit'` 并弹出模型切换确认框，缺少只读切换预览 IPC，也没有 `afterMessages` 待生效分隔线与持久化在触发用户消息上的 `data-handoff` 时间线标记。

本说明扩展并部分取代[线程与 Harness 归属规范](2026-12-02-agent-thread-harness-ownership.md)：将第 4 节与 AC4 中整会话粒度的 `supersedeIncompatibleRootsTx` 替换为按后端与未引用保留的 `supersedeUnreferencedSameBackendRootsTx`，为 `ExecutionPlan` 新增 `resume_with_delta` 变体，将运行时连接切换延后至实际轮次触发，并补充渠道解绑、切换预览与时间线交接交互。本文同时细化[时间线与上下文迁移提案](2026-11-19-agent-session-timeline-and-context-transfer.md)第 5 节，使 `A -> B -> A` 通过有上限的增量补齐原生复用 `A1`，而非总是新建 `A2`。

> **拟议后续演进：** [统一智能体交接生命周期、容量预算与内联投递防护架构](../../proposed/architecture/2026-12-29-agent-handoff-lifecycle-and-budgeting.md)拟补充跨后端手动 `/compact` 分支级退役以及接近满窗 `resume_with_delta` 的分支安全发送前容量滚动，同时保留本文定义的按后端保留、兄弟分支保留、惰性切换、预览 IPC 与时间线标记。在该提案栈落地前，仍以本文已交付规则为准。

## 决策

### 1. 按后端保留活跃上下文（`supersedeUnreferencedSameBackendRootsTx`）

在同一会话的当前分支段中，**每个运行时后端**最多保留一个 `active` 根上下文（`parentContextId IS NULL`），同时保留仍有引用消息或子上下文的同后端兄弟分支、尾部编辑与 Fork 根上下文，直至 `/clear` 或会话删除/彻底清理：

1. **将 `supersedeIncompatibleRootsTx` 替换为 `supersedeUnreferencedSameBackendRootsTx`：** 在 `AgentSessionContextService.activateContextTx` 中，当执行会话级取代（`parentContextId === null`）时，仅将同 `sessionId` 下与新激活上下文 `row` 共享**同一后端元组**、且不再持有 `contextId`/`inputContextId` 消息或非回收子上下文的旧非回收根上下文转为 `reclaimable`：
   - `candidate.runtimeKind === row.runtimeKind`
   - `row.runtimeKind !== 'local' || candidate.localProviderId === row.localProviderId`
   - `row.runtimeKind !== 'claude-code' || (candidate.runtimeMeta?.configDir ?? null) === (row.runtimeMeta?.configDir ?? null)`
   - `!isRootContextReferencedTx(tx, row.sessionId, candidate.id)`
2. **保留其他后端的 `active` 上下文与原生文件：** 从 `A` 切到 `B` 并激活 `H_B` 后，`H_A` 保持 `status = 'active'`，其 `nativeThreadId` 与 `durableStoreId` 均不被释放。由于 `agentOrphanSweep` 依据 `agent_session_context` 中的 `pending` 与 `active` 行构建保留集合，`H_A` 对应的 `.sqlite` 存储或 `.jsonl` 记录不会被定向 autoGC 或孤儿清理误删。
3. **显式回收边界：** 同会话内跨后端保留的所有旧根上下文仅在以下场景统一转为 `reclaimable`（并触发提交后定向 autoGC）：
   - 用户执行 `/clear`（通过 [AgentSessionMessageService](../../../../src/main/data/services/AgentSessionMessageService.ts) 写入 `data-clear` 边界，并在落盘时解绑先前跨后端上下文）；或
   - 通过 `AgentLifecycleService` 删除或彻底清理该会话。
   - 缺失文件重建（`rebuildFileBranch`）仍仅将缺失的上下文标记为 `reclaimable`。

### 2. `resume_with_delta` 执行计划与分支分叉守卫

在 [threadOwnership.ts](../../../../src/main/ai/agentSession/threadOwnership.ts) 中为 `ExecutionPlan` 增加与 `reuse`、`create_fresh` 并列的第三个变体：

```typescript
export type ExecutionPlan =
  | {
      readonly [executionPlanProof]: true
      readonly kind: 'reuse'
      readonly target: TargetAgentRuntime
      readonly context: ActiveHarnessContext
    }
  | {
      readonly [executionPlanProof]: true
      readonly kind: 'resume_with_delta'
      readonly target: TargetAgentRuntime
      readonly context: ActiveHarnessContext
      readonly lastSeenMessageId: ProductMessageId
      readonly deltaMessageCount: number
    }
  | {
      readonly [executionPlanProof]: true
      readonly kind: 'create_fresh'
      readonly target: TargetAgentRuntime
      readonly handoffCutoffMessageId: ProductMessageId | null
      readonly supersedesPriorSessionContexts: boolean
    }
```

通过 [threadOwnership.ts](../../../../src/main/ai/agentSession/threadOwnership.ts)（`resolveBranchContextsTx`、`planSessionTransitionTx`、`resolveBranchContextAllocationTx`）与 [sessionTransition.ts](../../../../src/main/ai/agentSession/sessionTransition.ts)（`resolveTargetAgentRuntime`、`previewSessionTransition`、`resolveTurnHandover`、`HistoryDirective`）统一的切换策略与交接协调规则如下：

1. **直接复用（`reuse`）：** 当 `!hasVisibleHistory` 且 `matchingActiveContext` 为 `active` 且 `!hasDivergedOutsideBranch`，或 `latestContext`（沿 `pathRows` 回溯至 `root` 或 `data-clear` 为止最近的非回收上下文）为 `active` 且与目标 `target` 后端元组匹配（`kind`、`localProviderId`、`claudeConfigDir` 一致），或 `matchingActiveContext` 为 `active`、`!hasDivergedOutsideBranch` 且 `deltaMessageCount === 0`（例如 `latestContext` 是上次中止留下的 `pending` 上下文）时，返回 `reuse` 且无需注入增量。这同时覆盖 `A -> A` 与 `A -> B（未发送）-> A`。
2. **目标后端查找与 `hasDivergedOutsideBranch`：** 在 `resolveBranchContextsTx(tx, sessionId, branchHeadId, target)` 中，除 `latestContext` 与 `lastCommittedAgent` 外，还计算 `matchingActiveContext`（沿 `pathRows` 匹配 `target` 后端元组的最近 `status === 'active'` 上下文）、`lastSeenMessageId`（`pathRows` 上通过 `contextId` 或 `inputContextId` 归属于 `matchingActiveContext` 的最新消息）以及 `deltaMessageCount`（`pathRows` 上严格位于 `lastSeenMessageId` 之后的已落定可见 `user`/`assistant` 消息数，排除 `locallyHandled`）：
   - 计算 `hasDivergedOutsideBranch`：当且仅当 `matchingActiveContext` 在 `sessionId` 中存在任何 `id` 不在 `pathRows` 内的 `agent_session_message` 行时为 `true`（表明其已在兄弟分支上发生分叉）。
   - 若 `matchingActiveContext` 为 `active`、`!hasDivergedOutsideBranch`、`lastSeenMessageId !== null` 且 `deltaMessageCount > 0`，则 `planSessionTransitionTx` 返回携带 `lastSeenMessageId` 与 `deltaMessageCount` 的 `resume_with_delta`。
   - 否则（冷启动、退场运行时、无可用 `matchingActiveContext` 或 `hasDivergedOutsideBranch === true`），回退至 `create_fresh`（`handoffCutoffMessageId = hasVisibleHistory ? preTurnBranchHead : null`，`supersedesPriorSessionContexts: false`）。
3. **基于 `HistoryDirective` 的增量/全量历史注入（16,000 Token 上限）：** [sessionTransition.ts](../../../../src/main/ai/agentSession/sessionTransition.ts) 中的 `resolveTurnHandover` 综合分支状态、已绑定/重建上下文以及目标运行时，生成显式 `HistoryDirective`（`none` | `full` | `delta`），并交由 [sessionHistory.ts](../../../../src/main/ai/agentSession/sessionHistory.ts) 的 `readHistoryForDirective` 执行读取。`readSessionHistory(..., options?: { afterMessageId?: string; maxTokens?: number })` 默认 `maxTokens = 16_000`（64,000 字符预算）；在 `delta` 模式下绕过 `hasContextModelInput`、`handoffStatus === 'delivered'` 与 `prefix.some(contextId)` 的早退检查，严格截取 `afterMessageId` 之后至 `maxEnd` 的已落定 `user`/`assistant` 轮次（遇到 `data-clear` 停止、剥离 `data-handoff` 并跳过 `pending`/`streaming`/未消费行），超出时插入截断提示。对于丢失原生文件后重建的编辑 Fork，`resolveTurnHandover` 会统一输出 `full` 历史指令与对应的 `full` `data-handoff` 分隔线；健康的原生编辑 Fork 则保持 `history: { kind: 'none' }`。
4. **投递与重试幂等性：** `resume_with_delta` 在原生提交前将新用户消息 `u_next` 绑定至 `matchingActiveContext.id`（`inputContextId`）。若原生接纳前失败，`releaseNativeInputBinding` 会释放该绑定，且 `resolvePreTurnBranchHeadTx` 仍回退至 `preTurnBranchHead`，从而保证重试计算出完全一致的 `(lastSeenMessageId, deltaMessageCount)`。接纳成功后，`u_next` 及其回复带有 `contextId = matchingActiveContext.id`，后续在 `A` 上继续对话将直接命中 `reuse`。

### 3. Pi Durable 按触发消息生成唯一 `requestId`（`cherry.context-sync:<userMessageId>`）

更新 `packages/agent-runtime-pi-durable/src/runtime.ts` 与 `PiDurableRuntimeConnection` 中的增量上下文写入（现为 `syncDelta(deltaId, text)`；参见 [seed 交接说明](../bug-fix/2026-12-27-context-seed-handoff-state.md)），使按轮次触发的增量同步写入使用：

```text
requestId = `cherry.context-sync:${userMessageId}`
```

`entry.kind` 仍保持 `'cherry.reference-context'`，以确保 Durable 投影过滤（`content.ts` 与 `behavior/history.ts`）继续将其视为仅供给模型的参考上下文而不产生重复产品消息。按用户消息 ID 作用域生成 `requestId`，可避免 Pi Durable 按对话的 `requestId` 去重机制丢弃多次 `A -> B -> A -> B -> A` 的增量同步，同时对同一 `userMessageId` 的重试保持幂等。

### 4. 运行时连接延迟切换、渠道自动失活与子归档守卫

1. **运行时连接延迟切换：** `AgentLifecycleService.reassignSession` 在 `sessionLocks` 与 `assertSessionEditable` / `!hasUnsettledWork` 校验下更新 `agent_session.agent_id`（并清理不兼容的 `model` 覆盖与 `taskId` 复用），但**不立即关闭**活跃的暖运行时连接。
   - `A -> B（未发送）-> A` 会完整保留 `A` 的暖连接（`AgentSessionRuntimeService` 条目与 `ClaudeCodeWarmQueryManager` 暖查询）以便直接复用。
   - 当用户实际在 `B` 上发送消息（或触发实时命令）时，[AgentSessionRuntimeService](../../../../src/main/ai/agentSession/AgentSessionRuntimeService.ts) 校验现有连接与目标智能体及 `ExecutionPlan` 的一致性；若不匹配，则在轮次切换点关闭或分离旧后端连接并打开/恢复 `B` 的连接。
2. **`agent_channel_session` 自动失活：** 在 `AgentSessionService.updateTx` 中，当 `reassigned === true` 时，在同一同步写事务内将该 `sessionId` 对应的 `agent_channel_session.isActive` 置为 `false`。同时更新 `AgentChannelService.findBySessionId(sessionId)` 过滤 `isActive = true`。被改绑的渠道会话将转变为由新智能体驱动的独立对话，而下一条入站渠道消息会自动为渠道配置的智能体创建并激活新会话。
3. **拒绝子归档会话独立改绑：** 在 `AgentLifecycleService.reassignSession`、`AgentSessionService.update` 及 `PATCH /agent-sessions/:sessionId` 入口显式拒绝针对子归档会话（`ownerSessionId !== null`）的独立改绑请求；仅允许父会话改绑时在 `AgentSessionService.updateTx` 内向属下子归档级联同步 `agentId`。

### 5. 只读切换预览 IPC（`ai.agent.session.get_transition_preview`）

在[共享 AI IPC Schema](../../../../src/shared/ipc/schemas/ai.ts) 与 [AI IPC 处理器](../../../../src/main/ipc/handlers/ai.ts) 中新增只读路由 `'ai.agent.session.get_transition_preview'`：

- **输入：** `{ sessionId: string, branchHeadId?: string }`
- **语义：** 纯只读计算（零 SQLite 写入、零进程或连接启动），委托给 [sessionTransition.ts](../../../../src/main/ai/agentSession/sessionTransition.ts) 中的 `previewSessionTransition`，基于 `resolveTargetAgentRuntime`（复用 `resolveClaudeConfigDirForProvider`）与 `planSessionTransitionTx` 评估当前 `agentId` 与 `lastCommittedAgent`。
- **输出：** `{ kind: 'none' | 'full' | 'delta' | 'native_reuse', fromAgent?: { id?: string, name: string, type?: AgentType, emoji?: string, avatarFileId?: FileEntryId }, toAgent?: { id, name, type?: AgentType, emoji?: string, avatarFileId?: FileEntryId }, deltaMessageCount?: number }`（派生自 `ContextHandoffAgentSchema`，其从 `MessageSnapshotSchema` pick `{ id, name, emoji, avatarFileId }` 并扩展 `type: AgentTypeSchema.optional()`），使渲染层能够清晰区分无需接力（`none`）、全量参考接力（`full`）、增量补齐（`delta`）以及无增量原生恢复（`native_reuse`）。

### 6. 待生效时间线分隔线、持久化 `data-handoff` 分片与无弹窗交互

1. **非空、渠道与定时任务会话的无弹窗切换：** 更新 `AgentChat` 与 `AgentComposer`，在非空会话（含渠道来源会话与定时任务会话）中同样保持 `agentTriggerMode` 为 `'selector'` 且不弹出确认弹窗；`isEmptyConversation` 仅继续用于门控 `canChangeWorkspace`。
2. **待生效时间线分隔线（`afterMessages`）：** 当非空会话当前分配的智能体与分支最近已提交的智能体不一致、且 `ai.agent.session.get_transition_preview` 返回 `kind !== 'none'`（`'full' | 'delta' | 'native_reuse'`）时，[AgentSessionMessages](../../../../src/renderer/pages/agents/components/AgentSessionMessages.tsx) 在 `afterMessages` 槽位渲染内联 [ContextHandoffDivider](../../../../src/renderer/components/chat/messages/frame/ContextHandoffDivider.tsx)。若发送前切回 `A -> B -> A`，预览恢复为 `kind: 'none'`，待生效分隔线随之消失且不落库任何数据。
3. **触发用户消息上的持久化 `data-handoff` 分片（`MessageFrame`）：** [uiParts.ts](../../../../src/shared/data/types/uiParts.ts) 中的 `ContextHandoffPartDataSchema`（`type: 'data-handoff'`、`mode: ContextHandoffMode`、嵌套 `fromAgent: ContextHandoffFromAgent` 与 `toAgent: ContextHandoffAgent` 及可选 `deltaMessageCount`）在非空切换发送首轮时通过 `AgentSessionMessageService` 持久化到触发该轮次的 `user` 消息上（排除在 FTS `searchableText` 之外，并在发送/编辑/重发时通过 `stripContextHandoffPart` 从模型提示词与草稿中剥离）：
   - 分片仅携带不可变的交接元数据（源/目标智能体展示身份、切换模式及 `deltaMessageCount`），不携带可变 Harness 存活状态。
   - [MessagePartsRenderer](../../../../src/renderer/components/chat/messages/blocks/MessagePartsRenderer.tsx) 对 `data-handoff` 返回 `null`，不在用户消息气泡正文中重复渲染。
   - [MessageFrame](../../../../src/renderer/components/chat/messages/frame/MessageFrame.tsx) 提取 `user` 消息上的 `data-handoff` 分片，并在该消息上方渲染持久化的 [ContextHandoffDivider](../../../../src/renderer/components/chat/messages/frame/ContextHandoffDivider.tsx)（`state="committed"`，基于 [MessageTimelineMarker](../../../../src/renderer/components/chat/messages/blocks/MessageTimelineMarker.tsx) 构建），将清除上下文、压缩锚点、中断、对话重置与上下文交接全部统一为 `border-border-subtle` 虚线细条、三级静默文字、`1.5px` 细描边图标及悬停淡出的语义背景头像遮罩（`bg-background/50` / `bg-background/35`），并在重载、切分支与 Fork 后保持精确的分支级交接展示。

## 备选方案

- **继续在激活时销毁跨后端上下文（`supersedeIncompatibleRootsTx`）：** 已否决；因为 `A -> B -> A` 在 `B` 发送一轮后即丧失 `A` 的原生 KV 缓存、工具状态与原生会话，只能退回有损摘要接力。
- **在 `A -> B -> A` 时总是全量回放历史：** 已否决；向 `A` 的原生线程重新灌入 `A` 已经历过的早期轮次会造成冗余和 Token 浪费，`resume_with_delta` 仅补充 16,000 tokens 上限内的未见增量轮次。
- **在 `PATCH` 改绑阶段急切关闭暖连接：** 已否决；用户仅查看或误点后切回（`A -> B -> A` 未发送）时会被迫重新拉起 CLI/进程与 MCP 服务。
- **插入合成 `system` 消息行代替用户消息上的 `data-handoff` 分片：** 已否决；合成系统行会增加 `parentId` 祖先链、编辑重发子树替换及 `resolvePreTurnBranchHeadTx` 回退逻辑的复杂度，将 `data-handoff` 附着在触发用户消息上可与分支轮次原子绑定。
- **切换非空会话智能体时弹出确认弹窗：** 已否决；基于延迟落盘与按后端保留策略，发送前切换完全无损且可逆，无需打断用户。

## 影响

- **同会话保留多个后端上下文会在显式回收或删除前增加磁盘占用：** 每个后端最多保留一个未回收活跃根上下文（以及仍有消息引用的同后端分支/编辑/Fork/清屏前根上下文），从而支持无损的 `resume_with_delta` 与分支回溯，代价是在显式回收（`markReclaimableTx`）或会话删除清理前会保留对应存储文件与记录。
- **严格分支分叉守卫（`hasDivergedOutsideBranch`）优先保障语义正确：** 通过将全会话 `context_id` / `input_context_id` 归属与当前分支祖先集合 `pathRows` 对比，可防止编辑或 Fork 分支上的原生上下文错乱，检测到分叉时保守回退到 `create_fresh`。
- **基于 `sessionLocks` 串行化渠道路由与连接切换：** 在更新 `agent_session.agent_id` 的同一 SQLite 写事务内置 `agent_channel_session.isActive = false`，并以 `sessionLocks` 串行化改绑与轮次接纳，避免快速 `A -> B -> 发送` 时的渠道路由或暖连接竞态。

## 验证

- AC1 — `AgentSessionContextService.test.ts`（7 passed）、`threadOwnershipCutover.test.ts`（12 passed）、`PiDurableRuntimeConnection.native.test.ts`（141 tests，140 passed / 1 pre-existing skipped）与 `agentOrphanSweep.test.ts`（12 passed）验证仅回收无引用同后端旧根上下文，并保留有引用同后端与跨后端 `active` 上下文及存储文件。
- AC2 — `threadOwnership.test.ts`（4 passed）、`sessionHistory.test.ts` 与 `AgentSessionRuntimeService.handoff.test.ts` 验证 `resume_with_delta` 判定、16,000 tokens 增量注入、`data-handoff` 剥离以及跨分叉/跨 `/clear` 时回退到 `create_fresh`。
- AC3 — `pnpm --filter @cherrystudio/agent-runtime-pi-durable test`（20 files，234 passed / 6 skipped）与 `PiDurableRuntimeConnection.native.test.ts` 验证 `cherry.context-sync:<userMessageId>` 写入在多次 `A -> B -> A -> B -> A` 同步时不被 `requestId` 去重且单轮重试保持幂等。
- AC4 — `AgentLifecycleService.workspace.test.ts`、`AgentLifecycleService.recovery.test.ts`、`ClaudeCodeWarmQueryManager.test.ts`、`claudeContext.test.ts` 与 `desktopRuntime.integration.test.ts`（3 files，108 passed / 1 skipped）验证 `A -> B（未发送）-> A` 保留暖连接及发送切换时的延迟对齐。
- AC5 — `AgentSessionService.test.ts` 与 `AgentChannelService.test.ts`（25 passed）验证改绑时原子失活 `agent_channel_session.isActive`、`findBySessionId` 过滤 `isActive = true` 以及显式拒绝子归档会话（`ownerSessionId !== null`）独立改绑。
- AC6 — `src/main/ipc/handlers/__tests__/ai.test.ts`（63 passed）验证只读 `ai.agent.session.get_transition_preview` 在无 SQLite 写入和无进程启动下正确输出 `none`/`full`/`delta`/`native_reuse`。
- AC7 — `useSessionTransitionPreview.test.ts`、`AgentSessionMessages.handoff.test.tsx` 与实机 Electron QA（`Wave3AgentSwitchQA2`）验证待生效交接分隔线在 `afterMessages` 的渲染以及发送前切回 `A -> B -> A` 的即时消除。
- AC8 — `uiParts.test.ts`（42 passed）、`ContextHandoffDivider.test.tsx`（7 passed）、`MessageFrame.handoff.test.tsx`（2 passed）、`messageListItem.test.ts`、`MessagePartsRenderer.test.tsx`、`CompactionAnchorBlock.test.tsx`（6 passed）、`MessageGroup.test.tsx`、`messageEditingDraft.test.ts`、实机 Electron QA（`Wave3AgentSwitchQA2` 重载保留与 `native_thread_id` 原生复用）与明/暗主题实机截图（`TimelinePolishQA`）验证 `data-handoff` 持久化、编辑草稿剥离与统一虚线/头像遮罩样式。
- AC9 — `AgentChatSettingsPanel.test.tsx`、`AgentConversationControls.test.tsx`、`useAgentChatRuntimeState.test.tsx`、`useSession.test.ts` 与实机 Electron QA 验证非空会话保留无弹窗智能体选择器且工作目录保持锁定。
