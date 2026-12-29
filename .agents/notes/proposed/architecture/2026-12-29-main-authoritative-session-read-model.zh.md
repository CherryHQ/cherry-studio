# Agent Note: 主进程权威的会话修订读模型

Status: proposed

[English](2026-12-29-main-authoritative-session-read-model.md) | 中文

## 问题

打开一个智能体会话标签页，切走让 React 19 `<KeepAliveActivity mode="hidden">` 将其挂起，在后台启动或继续一轮对话（或切到恢复出的副上下文 `:ctx:<ctxId>`），再切回来。当前渲染进程展示的视图是由三个没有公共版本空间的独立缓存手工拼装出来的：`DataApi` / SWR 历史分页、`SharedCache` 流状态与流地址路由键，以及 `MessageProjectionService`（`ai.projection.*`）实时分片投影。

由于这三个平面各自异步推进，且 `DataApi` 采用无版本的边沿失效脉冲，隐藏标签页可能在 SWR `dedupingInterval` 窗口内漏掉成员变更；副上下文的 `streamTopicId !== sessionTopicId` 会让陈旧的 `SharedCache` 状态否决活跃的 `ProjectionRowLayout`；每轮结束时渲染层还要运行复杂的对账状态机（`useHistoryRowUpdates`、`readAppendedPages`、`useHistoryReplies`、`mergeLiveReplies`）去逆向拼装主进程的持久化状态。同时，因为状态交接和上下文路由依赖渲染层 Hooks，也阻碍了无头 Agent Runtime（Headless Agent Runtime）的演进。

对话视图必须收敛为一个主进程权威、按实体寻址的修订读模型，在 `<Activity>` 挂起恢复、副上下文切换、多窗口并发与无头执行下保持线性一致——同时完整保留现有细粒度资源获取优化（`deferToolOutputs: true`、`ToolResultService` 按需读取、无状态 `loadOlder` 游标分页以及 O(1) `LivePartPatch` 渲染）。

## 现状与证据

阶段 0 对 `src/main/` 与 `src/renderer/` 全量生产者与消费者的审计锁定了当前耦合面：

| 平面 | 现有实现 | 结构性缺陷 |
| --- | --- | --- |
| Agent 持久层写入 | 主要表写位于 `src/main/data/services/AgentSessionMessageService.ts`（13 处 `notifyDataApiDataChange`），另有通过同表别名 `agentSessionMessageTable` 直接写表的 `claudeContext.ts:130`（由 `AgentChatContextProvider.ts:497` 触达）、`AgentSessionForkService.ts:233` 与 `AiUsageRecordService.ts:2213`，以及 `AgentChatContextProvider.ts`（`notifyReservedMessages`）、`AgentSessionService.ts`（`notifyPurged` 与 `:1476–1535` 会话改绑智能体）和 `AgentService.ts`（保留会话的归属智能体归档/恢复/删除）。 | 发出的是无版本中性 `membership` / `projection` 脉冲；`AgentSessionMessageService` 之外的直接表写与会话改绑不发统一强类型增量，且已有 3 处通知漂移（`saveSessionCost` 与 `updateSessionMessage` 缺少 `entityIds`；`createSessionWithDelivery` 缺少 `routeParams.sessionId`）。 |
| Home 持久层写入 | `src/main/data/services/MessageService.ts`（8 处）、`TopicService.ts`（`setActiveNode`、`notifyPurged`）与 `AiUsageRecordService.ts`。 | 同样的中性失效模型，迫使 SWR 无限分页整页重拉（`#24827` 实测 6 轮全页重读分配达 9.5 GB）。 |
| 流状态与路由缓存 | 主进程各有唯一写点：`ChatStreamLifecycle.ts`（`topic.stream.statuses.<topicId>`）、`AgentSessionRuntimeService.ts`（`agent.session.stream_topic.<sessionId>` 与 `AGENT_SESSION_TURN_ORIGIN_CACHE_KEY`）。 | 破坏规范寻址（`sessionId` 与 `:ctx:<ctxId>` 混用）；活跃对话逐条订阅 `turnOrigin`，且允许陈旧 `SharedCache` 状态否决实时投影；`useAgentSessionStreamTopic` 还泄漏至 `AgentComposer.tsx`（原生 follow-up 队列/排空状态）、`AgentComposerSlot.tsx`（MCP elicitation 覆盖）、`AgentRightPane.tsx`（子工具/轨迹面板）与 `useAgentToolParts.ts`。 |
| 实时执行叠加层 | `MessageProjection.ts` / `TopicMessageProjection.ts` → `ai.projection.*` → `MessageProjectionService.ts`。 | 仅覆盖当前活跃轮次，不覆盖已存历史；每 80 ms 合并刷新一次 `LivePartPatch`。`MessageProjectionService` 还额外监听 `dataApiService.onDataChanged` 来失效 `ToolResultService`。 |
| 渲染层对账胶水 | `useAgentSessionParts.ts`、`useTopicMessages.ts`、`useHistoryRowUpdates.ts`、`useHistoryReplies.ts`、`useAgentChatRuntimeState.ts`、`useChatRuntimeState.ts`。 | 在固定页长的 SWR `SessionPage[]` 内通过 `readAppendedPages`、`keepHistoryPageLayout`、`pageReads` 票据、`WeakRef` 交接和 `mergeLiveReplies(..., 'omit')` 逆向重建主进程状态；还将 `streamTopicId` 泄漏进 `ai.stream.abort`、`ai.tool.respond_approval`、MCP elicitation 与原生 follow-up 队列匹配。 |
| 远端访问（`#26918`） | `src/main/services/remoteAccess/sessionSyncBridge.ts` + `agentJournal.ts`。 | `sessionSyncBridge.ts` 已订阅主进程粗粒度领域事件（`AgentSessionService.onSessionUpdated`、`onSessionsDeleted`、`AgentService.onAgentUpdated`、`toolApprovalRegistry`、`ComposerFollowupQueueService`）驱动 `RemoteAgentHub`，但缺少带显式 `'append' | 'update' | 'reset'` 分类且与桌面端共享的统一会话修订变更源。 |

对 PR `#30838`（渲染层战术修复，已关闭未合并以改走根因架构重构）、`#24827`、`#26918` 与 `#17144` 的复盘表明，仅在渲染层打补丁无法根除跨通道撕裂读与实体寻址漂移。

### 与既有 Agent Notes 的决策对账

- **[消息列表订阅](../../implemented/architecture/2026-11-09-message-list-subscriptions.md)（部分替代）：** 保留独立 `agent_session_message_part` 存储、Home 平行 `partIds`、`ProjectionRowLayout`、单 part `onDone` 落盘以及 AC1–AC20 保证；其第 4–5 节的渲染层历史交接（`useHistoryReplies` + SWR 历史 Hook）在各界面切流后由 `SessionViewService` 与 `SessionViewStore` 接替。
- **[工具结果投影边界](../../implemented/architecture/2026-11-09-tool-result-projection-boundaries.md)（完全保留）：** 保留 `deferToolOutputs: true`、`AcceptedToolResults`、最新值覆盖及受限按需 `ToolResultService`（`ai.tool.get_result`）读取；仅将失效触发点从 `dataApiService.onDataChanged` 改为 `delta.invalidatedToolResults`。
- **[智能体会话时间线与上下文迁移](../../implemented/architecture/2026-11-19-agent-session-timeline-and-context-transfer.md)（部分替代 —— 双向互链）：** 保留智能体运行/时间线定位（`pos`）、原生来源标识、part ID 分配与副上下文所有权（并将 `:ctx:<ctxId>` 路由严格收敛为主进程内部实现）。在智能体会话切流后，替代其尚未落库的持久化历史游标章节（`agent_session.committedRev`、`agent_session.resetVersion`、行级 `rev`）及 AC4，改由主进程内存 `(epoch, historyRevision)` + 有界元数据 delta 索引 + Idle LRU 实现（零表结构迁移，详见“考虑过的替代方案”）。两份文档的中英文版本均已双向互链。
- **[智能体历史边界模型](../../implemented/architecture/2026-12-27-agent-session-history-boundary-model.md)（完全保留）：** 保留主进程权威的 `readHistoryActions`（`resolveForkAvailability` / `resolveEditAvailability`）。审计 `src/main/ai/agentSession/fork/readHistoryActions.ts` 确认其为纯 SQLite 边界查询（不探文件系统、不读 `turnBusy`），因此主进程可在批量 delta 装配时直接为受影响 ID 计算。

## 限界上下文与领域模型

**会话对话读视图**是一个严格按领域实体标识寻址的单线性一致读模型：`SessionEntityId`（智能体会话为 `sessionId`，首页话题为 `topicId`）。包含 `:ctx:<ctxId>` 的副运行时上下文（`ScopedStreamTopicId`）属于主进程内部执行地址，绝不进入对话读模型或活跃命令契约。

主进程中每个实体的权威可观测状态定义为一个双层游标元组：

```text
SessionViewState(E) = (epoch, historyRevision, H(historyRevision), liveRevision, LiveMap(liveRevision))
```

- **`SessionViewEpoch`（`epoch`）：** 主进程分配协调器条目时生成的不透明代际标识；在 Idle LRU 淘汰重建、数据库恢复或进程重启时切换。
- **`HistoryRevision`（`historyRevision`）：** 单调递增整数，仅在影响该实体当前活跃分支的 SQLite 事务提交（或会话清理/重置）时递增；由有界纯元数据 delta 索引记录 `{ historyRev, kind: 'append' | 'update' | 'reset', messageIds, invalidatedToolResults }`（不缓存消息正文）。
- **`LiveRevision`（`liveRevision`）：** 临时连续帧序号，仅随高频实时叠加层更新（`LivePartPatch` 与执行态变化）递增；与 `historyRevision` 严格分层，避免 80 ms 流式刷新冲爆持久层 delta 索引。
- **`LiveMap`（`LiveOverlaySnapshot`）：** 按 `messageId` 索引的多执行映射，原生兼容智能体单根轮次与首页聊天 `@mention` 多模型并发轮次。每次基线响应携带 `live: { liveRevision, executions } | null`，明确标出该快照覆盖的 `liveRevision`。每条执行记录携带执行标识、attemptId、状态（`'active' | 'awaiting-approval' | 'unresolved'`）、`turnOrigin` 及带 `partIds` 的精简实时 parts。
- **跨进程与进程本地类型归属（`docs/dev/references/architecture/shared-layer.md`）：** `src/shared/ai/sessionView.ts` 仅保留跨进程线协议契约与游标品牌类型（`SessionEntityId`、`SessionViewEpoch`、`HistoryRevision`、`LiveRevision`、`AttachRequest`、`AttachResponse`、`SessionViewFrame`、`LiveOverlaySnapshot`）。仅主进程使用的 `ScopedStreamTopicId` 放在 `src/main/ai/sessionView/`；仅渲染进程使用的 `AssistantRowBinding`（可辨识联合 `{ kind: 'live', layout, reader } | { kind: 'settled', parts, partIds }`，把原有的三通道笛卡尔积坍缩为互斥二态）放在渲染层读取侧（`src/renderer/types/` 或 `src/renderer/services/aiTransport/`）。
- **消费者分层边界：**
  - **活跃对话与会话工作区消费者（迁入）：** 智能体对话（`useAgentSessionParts`、`useAgentChatRuntimeState`、`AgentSessionMessages`、`agentMessageListAdapter`、`MessagePartsRenderer`、`SelectionAgentConversation`、`AgentComposer` 原生 follow-ups/排空状态、`AgentComposerSlot` MCP elicitation 覆盖、`AgentRightPane` 子工具/轨迹面板、`useAgentToolParts`）与首页对话（`useTopicMessages`、`useChatRuntimeState`、`useTopicMessagesCache`、`useToolApprovalBridge`）。
  - **轻量汇总与生命周期守卫（严禁挂完整对话读模型）：** 侧边栏运行态（`useAgentSessionStreamStatuses`、`SessionItem.tsx`、`TopicListBody`、`Topics`）、历史列表（`AgentHistoryRecords`、`AssistantHistoryRecords`）、`AgentBrowserRuntimeService` 及主进程 `ComposerFollowupQueueService`。
  - **无状态冷读（保留 DataApi `GET`）：** `GlobalSearchMessagePreviewPanel`、`MinimalAgentList`（`AgentResultPreview`）、`forkTargets`（`readForkTip`）、导出与搜索。
  - **无 DB 临时流界面（保留轻量 `ai.projection.*`）：** `QuickAssistantView`、`ActionGeneral`（划词窗口）与 `translateText`。

## 所有权与边界

```text
  [SQLite Write Layer]                    [Runtime & Execution Layer]
  • AgentSessionMessageService (13 sites) • AgentSessionRuntimeService (:ctx: internal)
  • AgentChatContextProvider              • StreamManager / TopicMessageProjection
  • AiUsageRecordService / SessionService • ToolApprovalRegistry
  • (Phase 5) MessageService / TopicService
            │ post-withWriteTx domain event          │ live parts + terminal commit
            │ ('append' | 'update' | 'reset')        │ (per-part onDone suppressed while live)
            ▼                                        ▼
┌────────────────────────────────────────────────────────────────────────────┐
│           SessionViewService (Main-authoritative, keyed by entityId)       │
│ • (epoch, historyRevision) + bounded metadata delta log + Idle LRU         │
│ • liveRevision + Multi-Execution LiveMap + atomic live→settled handoff     │
│ • Batch read: deferToolOutputs:true + readHistoryActions + turnOrigins     │
│ • Active-session command router: open / abort / respond_approval           │
└───────┬──────────────────────────┬──────────────────────────┬──────────────┘
        │                          │                          │
  [Desktop IPC]            [Lightweight Summary]      [Canonical Domain Feed]
  attach(epoch, rev)       SharedCache / Summary      • Remote Access (#26918)
  → 304 | delta | snapshot • Sidebar / BrowserGuard   • Future Headless CLI/WS/SDK
  + LivePartPatch          • FollowupQueue (Main)
  + stateless loadOlder
  + ai.tool.get_result
        │
========╪=====================================================================
        ▼
┌────────────────────────────────────────────────────────────────────────────┐
│           SessionViewStore (Renderer — pure TS reducer, flat list)         │
│ • Flat ordered rows + id→index map + olderCursor (epoch/resetGen guarded)  │
│ • Discriminated live|settled binding preserving React tree & partId keys   │
│ • Home pure selector projectBranchMessages & FlowLiveState (Phase 5)       │
└────────────────────────────────────────────────────────────────────────────┘
```

- **主进程（`SessionViewService` + 纯函数 `planAttachResponse`）：** 唯一拥有对话历史修订号、活跃上下文路由（`:ctx:<ctxId>`）、live 到 settled 交接、`readHistoryActions` 装配、`turnOrigins` 装配与 `DeferredToolResultRef` 失效权的权威组件。核心逻辑必须通过传输无关的 `SessionSink` 抽象交付，不直接耦合 `Electron.WebContents`，以便 Headless Agent Runtime（独立 Daemon / WS / CLI / SDK）直接复用。
- **规范领域变更源：** 在 `src/main/services/remoteAccess/sessionSyncBridge.ts` 既有主进程领域事件层（`AgentSessionService.onSessionUpdated`、`onSessionsDeleted`、`AgentService.onAgentUpdated`、`toolApprovalRegistry`、`ComposerFollowupQueueService`）基础上演进升级，补充强类型 post-`withWriteTx` `'append' | 'update' | 'reset'` 消息提交分类及保留会话的归属/改绑重置事件；两者刻意保持独立线协议，以保留移动端（`agentJournal.ts`）的 16 KiB 分片、端到端加密与 SHA-256 内容锚定约束。
- **渲染进程（`SessionViewStore` + 纯函数 `applySessionViewDelta`）：** 瞬态观察者，不持有业务对账状态机；仅管理 UI 表现态（虚拟视口、选区、折叠、草稿及 Home 的纯函数 `projectBranchMessages` 分组）。
- **非会话类 `DataApiService` 集合：** 设置、助手、工作区与侧边栏列表继续使用 REST 风格 `DataApi` + `useDataChange`（任何通用 `<Activity>` 补拉仅服务于非会话 CRUD 集合）。

## 不变量

### 协议与一致性不变量

1. **绝无假阳性 304（`NoFalse304`）：** `attach(entityId, { subscriptionId, epoch, sinceHistoryRevision, sinceLiveRevision?, forceLiveBaseline?, pageSize })` 仅当 `epoch === currentEpoch && sinceHistoryRevision === currentHistoryRevision && !forceLiveBaseline` 且客户端实时游标与主进程当前 live 状态完全一致（`(currentLive === null && sinceLiveRevision === undefined) || (currentLive !== null && sinceLiveRevision === currentLive.liveRevision)`）时才允许返回 `{ kind: 'unchanged' }`。因此流式期间两个持有相同 `(epoch, historyRevision)` 的窗口中，错过 `LivePartPatch` 的窗口会收到“空历史增量 + 最新 `{ liveRevision, executions }` 基线”的 `delta`，而未掉队的窗口命中 `unchanged`。
2. **完备三分支握手与在线帧并集：** 每次 `attach(entityId, { subscriptionId, epoch, sinceHistoryRevision, sinceLiveRevision?, forceLiveBaseline?, pageSize })` 必且仅返回 `{ kind: 'unchanged' }`、`{ kind: 'delta', epoch, historyRevision, appended, updated, invalidatedToolResults, live }` 或 `{ kind: 'snapshot', epoch, historyRevision, firstPage, live }` 之一，其中 `live` 形态为 `{ liveRevision, executions } | null`。仅当 `epoch` 匹配、`sinceHistoryRevision` 位于保留 delta 窗口内且区间 `(sinceHistoryRevision, currentHistoryRevision]` 仅含 `'append'` 或 `'update'` 时才返回 `delta`（包含持久历史无变更、仅 `live` 推进或请求 `forceLiveBaseline` 的情形）。在活跃 `subscriptionId` 租约期间，主进程经有序无损 `SessionSink` 推送三类 `SessionViewFrame`：
   - `{ kind: 'delta', subscriptionId, epoch, baseHistoryRevision, historyRevision, appended, updated, invalidatedToolResults, live }`
   - `{ kind: 'snapshot', subscriptionId, epoch, historyRevision, firstPage, live }`（在 `BranchReset`、`DbRestore`、清理、归属智能体生命周期/改绑重置或 delta 窗口溢出时在线推送）
   - `{ kind: 'live-parts', subscriptionId, liveRevision, patches }`（`LivePartPatch` 流）
3. **先监听后握手与旧订阅隔离（`execution-overlay.md:85–87`）：** 发起 `attach` 前，渲染层先分配新的 `subscriptionId`、先注册 `SessionViewFrame` 监听并缓冲最多 100 条归属该 `subscriptionId` 的早到帧；来自任意过期 `subscriptionId` 的迟到帧或握手响应一律丢弃。收到 `attach` 响应（`unchanged`、`delta` 或 `snapshot`）后，渲染层安装基线、忽略已被 `(epoch, historyRevision, liveRevision)` 覆盖的缓冲帧、按序应用后续连续缓冲帧，并在缓冲溢出、帧号缺口或非法定位时以新 `subscriptionId` 重新 `attach`。
4. **双游标分层隔离：** 高频 `LivePartPatch` 仅推进 `liveRevision`，绝不占用或驱逐持久层 `historyRevision` 的有界 delta 索引槽位。
5. **原子 live→settled 交接（`SumTypeExclusivity`）：** 终端持久化提交后在**同一帧**原子下发已提交行（含 `deferToolOutputs: true`、`historyActions` 以及关联用户消息的 `historyActions` 更新）并从 `LiveMap` 移除该执行；禁止任何跨通道 `SharedCache` 状态否决活跃 `live` 行。
6. **增量与基线恢复的工具详情失效（`tool-detail-baseline-invalidation`）：** 连续 `delta` 帧继续通过 `delta.invalidatedToolResults` 对 `ToolResultService` 缓存做精准失效。任何缺少完整失效历史的基线替换——包括 `{ kind: 'snapshot' }`（无论是握手返回还是在 delta 窗口溢出、切分支、LRU 淘汰、归属智能体重置或 DB 恢复时在线推送的 `OnlineSnapshot`）以及因 `LivePartPatch` 缺口、早到缓冲溢出或非法定位触发的 `forceLiveBaseline` 重连——必须在安装基线前执行 **owner 级（会话/topic 级）`ToolResultService` 详情缓存失效**，防止同一 `partId` 的旧结果缓存残留（守住 `docs/dev/references/ai/execution-overlay.md:73`）。
7. **流式期无 O(P²) 序列化（`ComplexityBounds`）：** 对处于 `LiveMap` 活跃态消息的中间单 part `onDone` 落盘，禁止触发整行 `delta.updated` 广播；在线渲染层走 O(1) `LivePartPatch`，恢复挂载的渲染层直接读取当前 `{ liveRevision, executions }` 基线。
8. **并发分页安全（`LoadOlderBranchSafety`）：** `loadOlder(entityId, beforeCursor, limit)` 携带客户端发起时的 `epoch` 与 `resetGeneration`；返回时若两者任一变化，必须丢弃响应，杜绝旧分支老页拼入重置后的新分支。
9. **结构共享与 React 子树保活：** `applySessionViewDelta` 对所有未修改行保持 `Object.is` 引用不变；助手行从 `{ kind: 'live' }` 切至 `{ kind: 'settled' }` 时保持同一 React 组件树与 `partId` key（`mountCount === 1`，守住 `2026-11-09-message-list-subscriptions.md` 的 AC3/AC17 滚动锚点、选区与展开态）。

### 形式化验证模型契约（`SessionViewProtocol.tla`）

`tests/fixtures/sessionView/SessionViewProtocol.tla` 必须真实建模异步投递、握手竞态与并发边界：

- **有界域：** 2 个独立客户端（`Clients = {1, 2}`，可持有相同 `(epoch, historyRevision)` 与不同 `liveRevision`）、`MaxRev = 4`、`MaxEpoch = 2`、`DeltaWindow = 2`、`MaxLiveRev = 3`，在 `tla@0.0.22` 下目标去重状态数控制在 5,000–30,000。
- **传输假设与在途状态：** 单次活跃 `SessionSink` 订阅租约（`subscriptionId`）在挂载期间为**有序无损通道**（对齐 Electron IPC 与 WebSocket，不存在挂载态静默丢弃最后一帧的不可恢复场景）。跨操作乱序与竞态按客户端显式建模为：
  - `inflightAttach[c]`（带 `subscriptionId` 的无序在途 `attach` 响应，与早到在线帧竞态），
  - `inflightOnline[c]`（按活跃 `subscriptionId` 维护有序 FIFO 流，承载 `OnlineDelta`、`OnlineSnapshot` 与 `LivePatch`，同时建模过期 `subscriptionId` 迟到帧的丢弃，以及基线安装前有界缓冲溢出触发的重连），
  - `inflightLoadOlder[c]`（携带发起时 `(epoch, resetGeneration)` 的无序并发分页响应）。
- **受检状态转移：** `AppendMsg`、`UpdateSettledMsg`、`PartOnDoneWhileLive`、`EmitLivePartPatch`、`TerminalCommitAtomic`、`TerminalPersistFail`、`BranchReset`（向在线客户端推送 `OnlineSnapshot`）、`OwnerAgentReset`（归档/恢复/删除/改绑推送 `OnlineSnapshot`）、`EvictIdleLRU`、`DbRestore`（推送 `OnlineSnapshot`）、`ClientDetach`、`ClientAttach`（以新 `subscriptionId` 先监听后握手）、`DeliverAttachResponse`、`DeliverOnlineDelta`、`DeliverOnlineSnapshot`、`DeliverLivePatch`、`DiscardStaleSubscriptionFrame`、`ForceLiveReattach`（非法定位或早到缓冲溢出触发）、`StartLoadOlder` 与 `CompleteLoadOlder`。
- **弱公平性活性（`EventuallyConverges`）：** 在客户端保持挂载且主进程写入/重置趋于静止的前提下，对 `DeliverAttachResponse`、`DeliverOnlineDelta`、`DeliverOnlineSnapshot`、`DeliverLivePatch`、`ForceLiveReattach` 与 `ClientAttach` 施加 `WF_vars`，保证所有在线客户端最终收敛到主进程权威的 `(dbRows, live)`。仿照 `tests/fixtures/approval/Approval.tla:56` 与 `scripts/__tests__/approvalModel.test.ts:158–166`，刻意移除 `WF_vars` 的变异必须以退出码 `13` 失败（`Temporal property EventuallyConverges was violated`）。
- **生产轨迹精化字母表：** 真实 SQLite + IPC 集成测试采集的标注边必须精化映射到 `Attach304`、`AttachDelta`、`AttachSnapshot`、`OnlineDelta`、`OnlineSnapshot`、`LivePatch`、`DiscardStaleSub`、`ForceLiveReattach`、`TerminalAtomic`、`BranchReset`、`OwnerAgentReset`、`EvictLRU`、`DbRestore`、`LoadOlderCommit` 与 `LoadOlderDiscard`。

### 编译期与运行期防漂移护栏

- **按进程归属拆分的 TypeScript 品牌类型：** 跨进程品牌类型 `SessionEntityId`、`SessionViewEpoch`、`HistoryRevision` 与 `LiveRevision` 放在 `src/shared/ai/sessionView.ts`；仅主进程使用的 `ScopedStreamTopicId` 放在 `src/main/ai/sessionView/`；仅渲染进程使用的 `AssistantRowBinding` 放在渲染层读取侧；并对 `AttachResponse`、`SessionViewFrame` 与 `AssistantRowBinding` 强制 `assertNever` 穷尽检查。
- **强类型写事务边界：** `AgentSessionMessageService`（含审计出的直接表写点 `claudeContext.ts`、`AgentSessionForkService.ts`、`AiUsageRecordService.ts` 及后续 `MessageService`）通过强类型 `commitMessageMutation` 包装器收敛 SQLite 消息表写入，要求 `withWriteTx` 回调必须显式返回 `{ change: 'append' | 'update' | 'reset', messageIds, invalidatedToolResults? }`，提交后自动发布领域事件，从类型层消除漏传 `entityIds` 或 `routeParams`。
- **自定义 Oxlint 插件（`scripts/lint/session-view-boundary.mjs`）与依赖图测试：**
  - `session-view/no-stream-topic-in-renderer`：除显式 B 类白名单（`useAgentSessionStreamStatuses`、`SessionItem.tsx`、`AgentHistoryRecords`、`AgentBrowserRuntimeService`）外，禁止渲染层引用 `AGENT_SESSION_STREAM_TOPIC_CACHE_KEY`、`useAgentSessionStreamTopic` 或拼接 `:ctx:`。
  - `session-view/no-cross-channel-transcript-read`：禁止活跃对话组件/Hooks 读取 `useTopicStreamStatus`、`topic.stream.statuses`、`AGENT_SESSION_TURN_ORIGIN_CACHE_KEY` 或订阅消息路由的 `useDataChange`。
  - `session-view/single-mutation-publisher`：禁止在规范提交发布口之外对 `/agent-sessions/:sessionId/messages`（Phase 5 含 `/topics/:topicId/messages`）直接手工调用 `notifyDataApiDataChange`，**并同时禁止**在受审 `commitMessageMutation` 所有者之外直接对 `sessionMessagesTable` 或 `agentSessionMessageTable` 执行 `.insert` / `.update` / `.delete`。
  - 扩展 `scripts/lint/incremental-projection.mjs`（`addressed-writes`）覆盖 `SessionViewService` 流式热路径写手，编译期封杀全消息读与整行广播。
  - 新增 `scripts/lint/__tests__/session-view-graph.test.ts`（参照 `mcp-graph.test.ts`），把所有跨边界对话读写边锁定在受审白名单内。
- **运行期不变量自检与形式化直连：**
  - `planAttachResponse`（主进程）与 `applySessionViewDelta`（渲染层）保持零运行时外部导入的纯模块（参照 `src/main/ai/toolApproval/nativeDecision.ts`），直接交由 `tla-ts`（`tla@0.0.22`）模型检验。
  - `SessionViewStore` 内置连续性守卫（仅在基线安装完成、且过滤已覆盖早到缓冲帧与过期 `subscriptionId` 之后生效）：遇到异常的 `frame.epoch !== state.epoch` 或 `frame.baseHistoryRevision !== state.historyRevision` 时，开发/测试态抛错，生产态记录日志并以新 `subscriptionId` 自动重连自愈。
  - 主进程 `append` 守卫：记录 `'append'` 前校验 `parentId === activeBranchHead`，非尾部写入自动降级为 `'reset'`，非活跃分支写入自动忽略。

## 生命周期、故障与恢复

| 事件 | 主进程行为 | 渲染进程行为 |
| --- | --- | --- |
| 首次持久化写入或无头轮次启动（零窗口挂载） | 若协调器尚未分配，懒分配 `(epoch, historyRevision = 1)`，在每次持久化提交时推进 `historyRevision` 并记录有界 delta 元数据（活跃期间维护 `LiveMap`），闲置后落入 Idle LRU；零 IPC 构造开销。 | 无渲染进程挂载；此后首个无游标 `attach` 始终获得覆盖全部既有提交与当前活跃 `LiveMap` 的完整权威 `snapshot`。 |
| 首次挂载（无游标 `attach`） | 复用已有协调器（若不存在则懒分配 `(epoch, historyRevision = 1)`）；读取热窗口首页（`firstPage`、`deferToolOutputs: true`、`historyActions`、`turnOrigins`）+ 当前 `LiveMap`；登记订阅租约。 | 将 `snapshot` 装入扁平有序列表 + ID 索引 + `olderCursor`；为活跃行接入 `ProjectionRowLayout`。 |
| `<Activity mode="hidden">`（解绑） | 移除推送租约；协调器元数据保留在有界 **Idle LRU**（256–512 个闲置实体，仅存元数据、零消息正文）；活跃执行不受影响。 | 解除 IPC 订阅，本地保留扁平列表、`(epoch, historyRevision)` 及最后应用的 `liveRevision`（闲置时为 `undefined`）。 |
| `<Activity mode="visible">`（恢复，无变更） | 按新 `subscriptionId` 登记租约，校验 `epoch`、`historyRevision` 与 `sinceLiveRevision`（同为闲置或相同 `liveRevision`）均一致且 `!forceLiveBaseline` → 返回 `{ kind: 'unchanged' }`（0 SQLite 查询、0 序列化）。 | 发起 `attach` 前已注册监听；丢弃已覆盖的早到缓冲帧，按序应用竞态到达的后续连续帧；若无竞态帧则零状态更新、零重渲染。 |
| `<Activity mode="visible">`（恢复，后台有追加/更新或流式期间推进） | 合并 `(sinceHistoryRevision, currentHistoryRevision]` 受影响 ID；非空时执行受控 O(1) 常量次批量 SQLite 查询（`WHERE id IN (...)`、`deferToolOutputs: true` + 复用协调器缓存 `agentId` 归属的边界列，零全页扫描）；若仅 `live` 推进则跳过 SQLite 直接返回 `{ kind: 'delta', appended: [], updated: [], invalidatedToolResults: [], live: { liveRevision, executions } }`。 | 执行 `applySessionViewDelta`：尾部追加、按 ID 原地更新已加载行（含较老已加载页，忽略未加载老行）、用 `delta.invalidatedToolResults` 失效 `ToolResultService`、安装所覆盖的 `{ liveRevision, executions }` 基线并排空后续连续缓冲帧。 |
| `<Activity mode="visible">`（切分支、删除、LRU 淘汰或 DB 恢复） | DB 恢复清空整个 Idle LRU、递增活跃 `epoch` 并向在线 sink 推送 `OnlineSnapshot`；切分支/删除记录 `'reset'` 并推送 `OnlineSnapshot`；恢复 `attach` 返回 `{ kind: 'snapshot', epoch, historyRevision, firstPage, live }`。 | 执行 owner 级 `ToolResultService` 详情缓存失效，用 `firstPage` 替换已加载列表，重置 `olderCursor`，安装 `live` 基线、排空后续连续缓冲帧并递增 `resetGeneration`（丢弃所有在途旧 `loadOlder`）。 |
| 活跃 `live` 期间单 part `onDone` 落盘 | 写入 `agent_session_message_part`；抑制整行 `delta.updated` 广播；继续按 `liveRevision` 推送 O(1) `LivePartPatch`。 | 仅唤醒对应 `partId` 订阅者；未变更 part 零重渲染。 |
| 轮次终端持久化成功 | 在 `withWriteTx` 提交后递增 `historyRevision`，读取精简落盘行及受影响 `historyActions`，从 `LiveMap` 移除该执行，向所有在线 sink 发出单帧原子 `delta`。 | `applySessionViewDelta` 原子切换为已落盘行并移除实时执行；`MessagePartsRenderer` 切换绑定而不卸载 `partId` 子树。 |
| 轮次终端持久化失败 | 在 `LiveMap` 保留可读内容并标记 `status: 'unresolved'` 与 `persistenceError`；发布执行态更新（不宣称 DB 交接成功）。 | 保留可读实时输出并展示可恢复错误提示。 |
| `LivePartPatch` 非法定位或早到缓冲溢出 | 收到携新 `subscriptionId`、当前 `(epoch, historyRevision)` 与 `forceLiveBaseline: true` 的 `attach`；若 `historyRevision` 未变则跳过 SQLite 直接返回 `{ kind: 'delta', appended: [], updated: [], invalidatedToolResults: [], live: { liveRevision, executions } }`。 | 执行 owner 级 `ToolResultService` 详情缓存失效，并安装最新 `{ liveRevision, executions }` 基线，不重读未变更历史行。 |
| 活跃会话命令与会话级控件（`ai.stream.abort`、`ai.tool.respond_approval`、MCP elicitation、原生 follow-up 队列/排空） | 接收 `sessionId`（或规范 `agent-session:<id>`），内部解析当前活跃/副 `:ctx:<ctxId>` 上下文并执行或匹配，结果经同一视图流广播。 | 仅按 `sessionId` 发命令并读取 elicitation/follow-up/右侧面板投影，不再查询 `streamTopicId` 或轮询 `SharedCache` 等待轮次结束。 |
| 归属智能体被归档（移入回收站）、恢复、永久删除且保留其会话（`AgentService`，含无活跃 delivery），或会话改绑至其他智能体（`AgentSessionService.ts:1476–1535`） | 通过规范 post-`withWriteTx` 变更源为每个受影响保留会话发射 `'reset'`，清除协调器缓存的 `agentId` 可用性、推进 `historyRevision` 并向在线 sink 推送 `OnlineSnapshot`。 | 在线标签页收到含最新 `historyActions` 的 `OnlineSnapshot`；已解绑标签页恢复时因 `historyRevision` 变化获得最新 `snapshot`。 |
| 多窗口 / 零窗口（无头运行） | 多窗口共享同一协调器，一次读取扇出同一不可变帧；零在线窗口时照常懒分配/推进版本与完成轮次且零 IPC 构造开销。 | 所有在线窗口严格收敛至同一 `(epoch, historyRevision)` 视图。 |

## 可证伪假设与重审条件

- **小窗口 delta 覆盖率假设：** 假设单实体有界 delta 索引（64–128 条持久记录）与 Idle LRU（256–512 个闲置实体）可让 99% 以上 `<Activity>` 切回命中 `unchanged` 或 `delta`。若实测因 LRU 频繁淘汰导致 `snapshot` 退化偏高，可无痛调大 LRU 上限（单实体元数据约 1–2 KB）而不改线协议。
- **受控 O(1) `historyActions` SQLite 查询预算：** 现有 `readHistoryActions`（`src/main/ai/agentSession/fork/readHistoryActions.ts:14–17`）内部会嵌套读取 `AgentService`（`AgentService.ts:746–759`）以及 `AgentSessionMessageService.ts:2261–2279`（活跃分支头、边界行与可能的历史回退查询）。为确保与历史总长度 $N$ 及增量大小 $|\Delta|$ 无关的受控 O(1) 语句预算，Layer 3 需在协调器上缓存会话级智能体存在性（智能体/会话变更时失效），并以固定常量次批量查询拉取受影响消息行及其 fork/edit 边界列（且测试必须统计穿过所有嵌套服务调用的真实 SQLite 语句总数，包含边界回退路径）。若未来规则依赖实时 `turnBusy`，应在视图状态中下发单个会话级 `turnBusy` 布尔位，而非全量重算所有历史行。
- **批量 `WHERE id IN (...)` 短路阈值：** 假设合并后的受影响 ID 数远小于 `pageSize`；若区间内去重 ID 数超过 `pageSize`，主进程应直接短路退回 `snapshot`。
- **Home 乐观写入重审条件：** 首页聊天现有的 `useTopicMessagesCache` 与 `TopicMessageFlowLiveState` 存在乐观修改 SWR 缓存的行为；进入 Phase 5（`#30863`）前需实测验证主进程预留回执是否足以取代前端乐观写，或需要为 `SessionViewStore` 保留受限乐观预留叠加层。

## 考虑过的替代方案

1. **继续扩展 PR `#30838` 的渲染层修补（`DataApiService` 256 条重放缓冲 + `useAgentChatRuntimeState` 补拉 + `MessageProjectionService` 被动行活跃度）：** 否决，因三通道非原子根因未除，仍需维护 SWR 固定分页拼接（`readAppendedPages`、`pageReads`、`useHistoryReplies`），`:ctx:<ctxId>` 仍泄漏至渲染层命令，且无头运行继续受制于渲染层 Hooks。
2. **让持久层写入与 80 ms `LivePartPatch` 共用同一单调 `revision`：** 否决，因 30 秒流式输出就会产生约 375 次刷新，迅速冲爆有界 delta 索引导致 `<Activity>` 恢复退化为全量 `snapshot`，且恢复时重放历史 token 增量远不如直接下发当前 `live` 基线。
3. **把全站 `DataApi` 集合（设置、助手、侧边栏列表）全部改成自定义投影服务：** 否决，低频 CRUD 集合不存在三通道流式撕裂读，保留 `DataApi`（按需配通用序列补拉）可避免过度设计。
4. **把桌面 IPC 与远端手机访问（`agentJournal.ts`）合并为同一套线协议：** 否决，移动端有 16 KiB 帧上限、E2E 加密与 SHA-256 内容锚定强约束；仅在主进程共享规范领域变更源即可顺带解掉 `#26918`，同时不牺牲两端传输效率。
5. **把首页聊天的多模型兄弟分组（`projectBranchMessages`）搬进主进程：** 否决，保持主进程 UI 无关，由主进程下发规范 `BranchMessage` 行与 `LiveMap`，渲染层保留纯函数 `projectBranchMessages` 即可。
6. **采用 `2026-11-19-agent-session-timeline-and-context-transfer.md` 中的持久化 SQLite 历史游标列（`agent_session.committedRev`、`resetVersion`、行级 `rev`）：** 否决。持久化行级 `rev` 需要表结构迁移，并在每次行/part 写入时增加额外写放大与索引维护成本，而其收益仅限于跨进程重启的增量追平；但进程重启与 DB 恢复属于低频冷路径，单次精简 `firstPage` `snapshot`（`deferToolOutputs: true`）已足够快且干净，而高频热路径（进程内 `<Activity>` 隐藏/恢复）已可由主进程内存 `(epoch, historyRevision)` + Idle LRU 在零表结构迁移下以 O(1) 完美满足。

## 提案

基于本 Spec PR，通过 5 层 `gh-stack` 增量推进：

1. **Layer 1（`#30860`，本 PR —— 纯文档 Spec）：** 锁定领域模型、线协议、防漂移护栏、形式化验证契约与 `AC1`–`AC14`。
2. **Layer 2（`#30861` 前半 —— 共享协议 + 零依赖纯核 + `tla-ts` 形式化证明）：**
   - 新增 `src/shared/ai/sessionView.ts`，严格仅包含跨进程线协议契约与游标品牌类型（`SessionEntityId`、`SessionViewEpoch`、`HistoryRevision`、`LiveRevision`、`AttachRequest`、`AttachResponse`、`SessionViewFrame`、`LiveOverlaySnapshot`）；主进程专用的 `ScopedStreamTopicId` 置于 `src/main/ai/sessionView/`，渲染进程专用的 `AssistantRowBinding` 置于渲染层读取侧（`src/renderer/types/` 或 `src/renderer/services/aiTransport/`）。
   - 新增零运行时依赖纯核模块（`planAttachResponse` + delta 合并、`applySessionViewDelta` + `loadOlder` `resetGen` 守卫）。
   - 新增有界原生 `tests/fixtures/sessionView/SessionViewProtocol.tla`（建模按 `subscriptionId` 有序无损的 `OnlineDelta`/`OnlineSnapshot`/`LivePatch` 在线流、与早到缓冲竞态的 `inflightAttach[c]` 及旧 `subscriptionId` 丢弃、并发 `inflightLoadOlder[c]`、同持久游标异实时游标双客户端与显式 `WF_vars`）、直连生产纯核的 `sessionViewCore.tla.ts` 及 `scripts/__tests__/sessionViewModel.test.ts`（锁定 `tla@0.0.22`），穷举证明 Safety（`NoFalse304`、`SumTypeExclusivity`、`LoadOlderBranchSafety`、`OnlineConvergence`）、Ghost Counter 复杂度上界（`unchanged ⇒ dbReads == 0`、`delta(历史未变) ⇒ dbReads == 0`、`delta(历史变更) ⇒ 常量次批量读`、`PartOnDoneWhileLive ⇒ rowBroadcasts == 0`）、Liveness（`EventuallyConverges`）及 5 项刻意故障变异测试：4 项 Safety 变异以退出码 `12` 失败（去掉 `epoch`、去掉 `sinceLiveRevision`/`forceLiveBaseline`、去掉 `resetGen`、拆散原子交接或放开 live per-part 整行广播），1 项移除 `WF_vars` 的 Liveness 变异以退出码 `13` 失败（`Temporal property EventuallyConverges was violated`）。
3. **Layer 3（`#30861` 后半 —— 主进程 `SessionViewService` + 写入收口 + 命令路由）：**
   - 将 `AgentSessionMessageService` 13 处写入（同步修复审计出的 3 处 `entityIds`/`routeParams` 缺口）、直接写 `agentSessionMessageTable` 的路径（`claudeContext.ts:130`、`AgentSessionForkService.ts:233`、`AiUsageRecordService.ts:2213`）、`AgentChatContextProvider`、`AgentSessionService`（`notifyPurged` 与 `:1476–1535` 会话改绑智能体）和 `AgentService` 影响保留会话的归档/恢复/永久删除生命周期变更（即使无活跃 delivery 也逐会话发射 `'reset'`）统一收敛至强类型 post-`withWriteTx` 规范会话变更源（`'append' | 'update' | 'reset'`，过滤 off-branch，带 `parentId === activeBranchHead` 运行期守卫），并演进承接 `sessionSyncBridge.ts` 既有事件桥接（`#26918`）。
   - 基于传输无关且有序无损的 `SessionSink` 实现 `SessionViewService`（Idle LRU 且 DB 恢复清空、多执行 `LiveMap`、在线 `OnlineDelta`/`OnlineSnapshot`/`LivePatch` 推送、live 期 per-part `onDone` 静默、原子 `live → settled` / `unresolved` 交接、`deferToolOutputs: true`、`readHistoryActions`、`turnOrigins`、`invalidatedToolResults`）。
   - 在主进程按 `sessionId` 路由 `ai.stream.abort`、`ai.tool.respond_approval`、MCP elicitation 匹配以及原生 follow-up 队列/排空操作，确保 `:ctx:<ctxId>` 来源的请求不漏判。
   - 落地 Oxlint 规则 `session-view/single-mutation-publisher`（同时覆盖零散 `notifyDataApiDataChange` 与受审所有者之外对 `sessionMessagesTable`/`agentSessionMessageTable` 的直接表写）、扩展 `scripts/lint/incremental-projection.mjs`，并补充 SQLite（`setupTestDatabase()`）、确定性嵌套查询/广播次数断言与 `SessionViewProtocol.tla` Trace 回放校验。
4. **Layer 4（`#30862` —— Agent Session 渲染层切换）：**
   - 新增 `SessionViewStore`（扁平有序列表 + ID 索引 + `olderCursor`、`subscriptionId` 先监听后握手缓冲、消费 `applySessionViewDelta` 并内置运行期连续性自愈及 `snapshot`/`forceLiveBaseline` 下的 owner 级 `ToolResultService` 失效）。
   - 迁移 `useAgentSessionParts`、`useAgentChatRuntimeState`、`AgentSessionMessages`、`agentMessageListAdapter`、`MessagePartsRenderer`、`SelectionAgentConversation`、`AgentComposer`（原生 follow-ups/排空状态）、`AgentComposerSlot`（MCP elicitation 覆盖）、`AgentRightPane`（子工具/轨迹面板）、`useAgentToolParts` 及朗读/完成 Hook 至纯 `sessionId` 寻址，移除活跃会话 UI 路径上的 `useAgentSessionStreamTopic`（仅保留 B 类白名单 `SessionItem.tsx`、`useAgentSessionStreamStatuses`、`AgentHistoryRecords`、`AgentBrowserRuntimeService`）、per-message `turnOrigins` `SharedCache` 订阅、`waitForApprovalTurnEnd`，以及 `MessageProjectionService` 中面向已迁移会话的 `dataApiService.onDataChanged` 监听。
   - 落地 Oxlint 规则 `session-view/no-stream-topic-in-renderer` 与 `session-view/no-cross-channel-transcript-read`，补齐 `Object.is` 结构共享测试、`mountCount === 1` 子树保活测试，以及 Electron 真机 `<Activity>` / 副上下文 / 多窗口验证。
5. **Layer 5（`#30863` —— Home Topics 收敛、清理旧胶水与 Spec 转 `implemented/`）：**
   - 将 `SessionViewService` 扩展至 Home Topics（`topicId`、`BranchMessage` 行、`@mention` 多并发 `LiveMap`、锚点导轨动态 `pageSize`、`MessageService`/`TopicService` 写入收口）。
   - 迁移 `useTopicMessages` 与 `useChatRuntimeState`（保留纯函数 `projectBranchMessages` 与 `TopicMessageFlowLiveState`），删除死掉的 `useHistoryRowUpdates` / `useHistoryReplies` / `mergeLiveReplies` 胶水，用 `scripts/lint/__tests__/session-view-graph.test.ts` 锁死全仓边白名单，跑 `#24827` 主进程内存分配基准，并将本 Spec 三件套迁至 `implemented/`。

## 兼容性与迁移

- **零 SQLite 表结构迁移：** 直接复用现有 `agent_session_message`、`agent_session_message_part`、`message` 与拆分工具输出表。
- **渐进式无破坏切流：** Layer 2 与 Layer 3 与既有渲染路径并行共存，零行为影响；Layer 4 切换 Agent Session，Layer 5 切换 Home Topics。
- **保留现有旁路能力：** DataApi `GET` 端点继续服务冷读消费者（`GlobalSearchMessagePreviewPanel`、`MinimalAgentList`、`forkTargets`、导出/搜索）；`ai.projection.*` 继续服务无 DB 临时流界面（`QuickAssistantView`、`ActionGeneral`）与子代理投影（`ChildThreadProjection`）；`SharedCache` 流状态继续服务侧边栏汇总与生命周期守卫（`AgentBrowserRuntimeService`、`ComposerFollowupQueueService`）。
- **可独立回滚：** Layer 4 与 Layer 5 均可独立回退，不影响任何 SQLite 持久化用户数据。

## 验收标准

- AC1 — 原生 `SessionViewProtocol.tla`（含按 `subscriptionId` 有序无损的 `OnlineDelta`/`OnlineSnapshot`/`LivePatch` 在线流、与早到缓冲竞态的 `inflightAttach[c]` 及过期 `subscriptionId` 丢弃、无序 `inflightLoadOlder[c]`、显式 `DeliverAttachResponse`/`DeliverOnlineSnapshot` 转移、不同 live 游标双客户端与显式 `WF_vars`）与直连生产代码的 `sessionViewCore.tla.ts` 在 `tla@0.0.22` 下穷举验证通过 `NoFalse304`、`SumTypeExclusivity`、`LoadOlderBranchSafety`、`OnlineConvergence`、`ComplexityBounds` 幽灵计数及 `EventuallyConverges` 活性；4 项 Safety 故障变异以退出码 12 命中预期不变量违背，移除 `WF_vars` 以退出码 13 命中时序活性违背（验证：unit）
- AC2 — 从 `<Activity mode="hidden">` 恢复且 `epoch`、`historyRevision` 与 `liveRevision`（或闲置态）全部一致且 `!forceLiveBaseline` 时，通过主进程 Idle LRU 返回 `{ kind: 'unchanged' }`，达成零 SQLite 查询、零载荷序列化与零渲染行重渲染；流式期间两个共享 `(epoch, historyRevision)` 的窗口中，仅错过 `LivePartPatch` 的窗口收到最新 `{ liveRevision, executions }` 实时基线（零 SQLite 查询），未掉队窗口返回 `{ kind: 'unchanged' }`（验证：unit）
- AC3 — 后台在保留 delta 窗口内发生 `append` 或 `update` 后恢复挂载时，主进程合并受影响 ID 并在受控 O(1) 常量级 SQLite 语句预算内完成读取（计入所有嵌套服务调用含 `historyActions` 与其边界回退路径、`deferToolOutputs: true`、`turnOrigins`，零全页扫描且与历史规模 $N$ 和 $|\Delta|$ 无关），渲染层保持未变更行的 `Object.is` 引用不变，原地更新已加载老行并忽略未加载老行（验证：unit）
- AC4 — 切分支、删除、归属智能体归档/恢复/永久删除且保留会话（含无活跃 delivery）、会话改绑至其他智能体（`AgentSessionService.ts:1476–1535`）、Idle LRU 淘汰（`epoch` 不匹配）、delta 窗口溢出或数据库恢复均干净推进持久修订号/epoch、向在线 sink 推送 `OnlineSnapshot` 并在恢复时返回 `{ kind: 'snapshot' }`（更新 `historyActions` 且不发生假阳性 304）并递增 `resetGeneration`，丢弃任何在途旧分支 `loadOlder` 响应而不发生错位拼接（验证：unit）
- AC5 — 处于活跃 `live` 态消息的中间单 part `onDone` SQLite 落盘产生零次整行 `delta.updated` 广播，同时 `LivePartPatch` 在 20,000+ 已完成 part 场景下以 O(1) 仅唤醒目标 part 订阅者（验证：renderer）
- AC6 — 终端持久化提交后发出单帧原子 `live → settled` 交付已提交行（含关联用户消息的 `historyActions`）并移除实时执行；持久化失败则在 `status: 'unresolved'` 下保留可读输出；切换瞬间 `MessagePartsRenderer` 保持 React 组件树与 `partId` key 不变（`mountCount === 1`），无滚动锚点跳动或选区丢失（验证：Electron）
- AC7 — 活跃智能体会话的订阅、命令（`ai.stream.abort`、`ai.tool.respond_approval`）、MCP elicitation 覆盖（`AgentComposerSlot`）、原生 follow-up 队列/排空控制（`AgentComposer`）、右侧面板/工具投影（`AgentRightPane`、`useAgentToolParts`）、朗读与完成回调均仅按 `sessionId` 寻址，主进程内部路由 `:ctx:<ctxId>` 副上下文，活跃会话 UI 路径彻底移除 `streamTopicId` 与逐条 `turnOrigin` `SharedCache` 读取（验证：Electron）
- AC8 — 连续 `delta` 帧严格通过 `delta.invalidatedToolResults` 精准失效 `ToolResultService` 详情缓存，而任何缺少完整失效历史的基线替换（`snapshot` 恢复或因缺口/非法定位触发的 `forceLiveBaseline` 重连）必须执行 owner 级 `ToolResultService` 详情缓存失效（须验证同一 `partId` 输出替换后经 `snapshot` 恢复不返回陈旧详情），保持 `deferToolOutputs: true` 与按需 `ai.tool.get_result`（`preview`、`text-range`、`full`）完好，并移除 `MessageProjectionService` 中面向已迁移会话的 `dataApiService.onDataChanged` 监听（验证：renderer）
- AC9 — 两个并发窗口观察同一会话时从主进程单次 delta 读取收敛至完全一致的 `(epoch, historyRevision)` 视图；零窗口无头运行的会话可正常推进版本并完成整个轮次（验证：unit）
- AC10 — 真实 SQLite + IPC 执行轨迹可精化映射到 `SessionViewProtocol.tla` 且无模型外隐藏转移，主进程运行期 `append` 守卫自动将非尾部写入（`parentId !== activeBranchHead`）降级为 `'reset'` 并过滤非活跃分支写入（验证：unit）
- AC11 — 全仓通过编译期防漂移护栏：按进程归属拆分的品牌类型（`src/shared/ai/sessionView.ts` 仅放 `SessionEntityId`、`SessionViewEpoch`、`HistoryRevision`、`LiveRevision`；主进程专用 `ScopedStreamTopicId`；渲染进程专用 `AssistantRowBinding`）、强类型 `commitMessageMutation`、Oxlint 插件 `scripts/lint/session-view-boundary.mjs`、扩展后的 `scripts/lint/incremental-projection.mjs` 以及 `scripts/lint/__tests__/session-view-graph.test.ts` 边白名单（验证：unit）
- AC12 — 首页话题收敛至同一主进程修订协议，保留 `@mention` 多模型并发 `LiveMap`、渲染层纯函数 `projectBranchMessages` 兄弟分组、锚点导轨动态 `pageSize` 与 `TopicMessageFlowLiveState`，并删除失效的 `useHistoryRowUpdates`、`useHistoryReplies` 与 `mergeLiveReplies` 胶水（验证：Electron）
- AC13 — 在 `#24827` 大会话负载（含多 part 流式轮次）下产出同口径前后主进程内存分配对比，证实消除整页重读且无 O(P²) 单 part 序列化退化（验证：unit）
- AC14 — 侧边栏汇总（`useAgentSessionStreamStatuses`、`SessionItem.tsx`、`TopicListBody`、`AgentBrowserRuntimeService`）、无状态 DataApi 冷读（`GlobalSearchMessagePreviewPanel`、`MinimalAgentList`、`forkTargets`）及无 DB 临时流投影（`QuickAssistantView`、`ActionGeneral`）继续独立运行，不挂载完整对话读模型（验证：renderer）

## 风险

- **主进程写入路径遗漏：** 任何绕过 `commitMessageMutation` 的 SQLite 写操作（包括通过 `sessionMessagesTable` 或 `agentSessionMessageTable` 任一导出别名直接写表的路径，如 `claudeContext.ts:130`、`AgentSessionForkService.ts:233` 与 `AiUsageRecordService.ts:2213`）都会导致 `historyRevision` 陈旧并引发假阳性 304。缓解措施：Layer 3 将全部已审计表写点收口进 `commitMessageMutation`，`session-view/single-mutation-publisher` 同时拦截直接表写与零散通知，并由 `session-view-graph.test.ts` 锁定全部边。
- **`live → settled` 切换引起子树重挂载：** 若在 `MessagePartsRenderer` 中将 `live` 与 `settled` 写成两套互斥组件分支，轮次结束瞬间会卸载重挂 Markdown/工具子树。缓解措施：限定和类型仅控制数据源与订阅绑定，并在渲染单测用 `mountCount === 1` 强制把关。
- **首页聊天乐观预留写差异：** 首页话题拥有更复杂的乐观缓存写与流程图联动。缓解措施：先落地智能体会话（Layer 3–4），进入 Layer 5 前专项验证首页乐观写边界。
- **TLA+ 状态空间爆炸：** 无界递增版本、实时帧或消息集合会拖垮 CI。缓解措施：固定小对称有界域（`Clients = {1, 2}`、`MaxRev = 4`、`MaxEpoch = 2`、`DeltaWindow = 2`、`MaxLiveRev = 3` 及每客户端有界在途 FIFO/握手/分页队列），将去重状态控制在 5,000–30,000 区间内数秒跑完，对齐 `approvalModel.test.ts`。
