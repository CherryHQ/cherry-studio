# Agent Note: 将输入框易变订阅隔离在叶子边界之后

Status: implemented

[English](2026-12-26-composer-volatile-subscription-isolation.md) | 中文

## 问题

即使在[流式回复期间保持智能体输入框的输入稳定](../../archived/bug-fix/2026-12-25-agent-composer-streaming-rerender.md)之后，动态上下文用量更新、Cherry Cloud 可用性检查以及 ACP 本地智能体会话推送仍会在模型输出期间从四条耦合路径引起输入框重渲染或闪烁：

1. **普通 Chat 与 Agent 输入框 slot 业务属性透传**：`ChatContent` 派生了 `contextUsage`、`lastUsedModelId`、`lastUsedModelPending`、`providerQuotaExhausted`、`suggestSubscriptionModel` 以及每轮都会变化的 `chatTarget`（`parentAnchorId: activeNodeId`），并连同整包 `topic` 实体、`assistantContext` 与 `providers` 一起经由 `ChatComposerSlot` 透传进 `ChatPlacementComposer` 与 `ComposerSurfaceRuntime`。同理，`AgentChat` 与 `SelectionAgentConversation` 也将 `session`、`activeAgent`、`activeModel`、`workspaceWarning`、`providerQuotaExhausted`、`suggestSubscriptionModel`、`queuedSessionDeliveries` 与 `promptSuggestionMessages` 钻透进 `AgentComposerSlot`，导致实体刷新与轮次变化不断击穿 `React.memo`。
2. **Cherry Cloud 瞬态可用性闪烁与冗余广播**：只要 `availabilityFreshness !== 'fresh'`，`useCherryCloudQuotaExhaustion` 就会返回 `{ reason: 'unknown' }`；尽管 `quotaBlocksSend` 已排除 `'unknown'`，`AgentComposer` 与 `ChatComposer` 仍会在输入区上方挂载 `<CherryCloudQuotaNotice />`（闪出加载中/切换模型横幅）。同时 `useCherryCloudModelAvailability`（`src/renderer/hooks/useCherryCloudModelAvailability.ts`）会在窗口重新聚焦时触发同步，且 `@ref src/main/services/cherryCloud/CherryCloudService.ts#CherryCloudService` 在同步快照未变化时仍无条件递增 `revision` 并广播 `cherry_cloud.account_changed`。
3. **ACP 本地智能体高频扰动与整包订阅**：`@ref src/main/ai/agentSession/AgentSessionRuntimeService.ts#AgentSessionRuntimeService` 在同模型重连时会先清空 `agent.session.context_usage.${sessionId}` 再刷新，且未对 `publishLocalSessionInfo` 去重；`@ref src/main/ai/runtime/acp/AcpConnection.ts#AcpConnection` 会为未变化的 `usage`/`cost` 附加新的 `usageRevision`/`reportedAt` 绕过 `CacheService.isEqual`；同时 `AgentChat` 与 `AgentComposerInner` 直接订阅整包 `useLocalAgentSessionInfo` 并把 `localView` 传入 `sendAccessory`。
4. **紧凑布局测量耦合 render-prop 函数引用**：`ComposerSurfaceRuntime` 在 `compactMeasurementInputsRef` 中按函数引用追踪 `src/renderer/components/composer/ComposerSurfaceRuntime.tsx` 中 `ComposerSurfaceProps` 上的 `sendAccessory`、`renderCompactControls` 与 `renderPrimaryAction`，导致无关重渲染或内联闭包（如 `renderMinimalPrimaryAction`）触发 `requestCompactMeasurement()` 并引起瞬态紧凑模式布局翻转。

## 现状与证据

修复前，每条易变数据路径都会穿透被 `memo` 包裹的输入框壳层，引发多余重渲染或视觉跳动：

| 路径 | 修复前观测现象 | 根因 |
| --- | --- | --- |
| 普通 Chat / Agent 输入框 slot | 每次 `contextUsage` 变化、`activeNodeId`/`chatTarget` 变更、话题/会话元数据刷新或提示条翻转都会重渲染 `ChatComposerSlot` / `AgentComposerSlot` 及其子树。 | `ChatComposerSlot` 与 `AgentComposerSlot` 接收了大量易变派生状态（`contextUsage`、`chatTarget`、`providerQuotaExhausted`、`suggestSubscriptionModel`、`lastUsedModel*`、`queuedSessionDeliveries`、`promptSuggestionMessages`）以及整包业务实体（`topic`、`session`、`activeAgent`、`activeModel`、`assistantContext`、`providers`）。 |
| Chat / Agent 中的 Cherry Cloud 模型 | 后台同步或窗口切换焦点时，输入框上方闪现加载中/切换模型的 `<CherryCloudQuotaNotice />` 横幅。 | 两侧输入框对 `reason === 'unknown'` 挂载横幅；SWR 启用了聚焦重验证；`syncEntitledModels()` 在快照未变时仍广播事件。 |
| ACP 本地智能体会话 | 同模型重连、空闲断开及未变化的 `usage`/`cost` 心跳会清空上下文用量或重渲染 `AgentChat` 与 `AgentComposerInner`。 | `observeConnection` 无条件清空 `context_usage`；`publishLocalSessionInfo` 与 `AcpConnection` 缺少等价去重；渲染壳层订阅整包 `LocalAgentSessionView`。 |
| 紧凑模式输入框布局 | 无关父级重渲染反复触发 `requestCompactMeasurement()`，造成瞬态紧凑/常规布局翻转风险。 | `compactMeasurementInputsRef` 比较 render-prop 函数引用，而非观察实际渲染的 `[data-composer-actions]` 像素宽度。 |

## 限界上下文与领域模型

输入框的易变状态横跨三个协同上下文，必须在壳层边界保持解耦：

```mermaid
flowchart LR
  subgraph Main["1. Main-Process Producers"]
    CC["CherryCloudService"]
    ASR["AgentSessionRuntimeService"]
    ACP["AcpConnection"]
  end
  subgraph Stores["2. Leaf Subscription Stores"]
    CCU["ChatComposerStateProvider"]
    ACS["AgentComposerStateProvider"]
    LSI["useLocalAgentSessionInfoSelector"]
    CCM["useCherryCloudModelAvailability"]
  end
  subgraph UI["3. Composer Shells & Leaf Islands"]
    SHELL["ChatComposerSlot / AgentComposerSlot / ComposerSurfaceRuntime"]
    LEAVES["ChatComposerContextUsage / ChatComposerNotices / AgentComposerNotices / AgentComposerModelAccessory"]
    MEASURE["useCompactComposerPresentation (ResizeObserver)"]
  end

  CC -- "deduped receipt" --> CCM
  ACP -- "deduped usage/cost" --> ASR
  ASR -- "deduped session_updated" --> LSI
  CCU --> LEAVES
  ACS --> LEAVES
  LSI -- "narrow slice" --> SHELL
  LSI --> LEAVES
  CCM -- "confirmed obstacle only" --> LEAVES
  LEAVES -. "DOM width only" .-> MEASURE
```

- **易变读数（Volatile reading）**：高频或异步运行时状态（`contextUsage`、Cherry Cloud 可用性新鲜度、ACP `LocalAgentSessionView`、流式实时回复），其变化不得使富文本编辑器壳层失效。
- **叶子岛组件（Leaf island）**：窄粒度子组件（`ChatComposerContextUsage`、`AgentComposerModelAccessory`、`CherryCloudQuotaNotice`），直接订阅自身所需的易变读数，仅重渲染本地 DOM 子树。
- **稳定输入框壳层（Stable composer shell）**：高层容器（`ChatContent`、`ChatComposerSlot`、`AgentChat`、`AgentComposerInner`、`ComposerSurfaceRuntime`），跨 memo 边界仅传递稳定回调与结构标识。

## 所有权与边界

- **普通 Chat 输入框状态 Store（`src/renderer/components/composer/variants/chat/ChatComposerStateContext.tsx`：`ChatComposerStateProvider`、`useChatComposerStateSelector`、`useChatComposerStateStore`、`useChatContextUsage`）**：负责承载普通 Chat 的 `contextUsage`、`lastUsedModelId`、`lastUsedModelPending`、`providerQuotaExhausted`、`suggestSubscriptionModel`、`chatTarget`、`assistantContext` 与 `providers`；`ChatComposerSlot` 仅接收原始 ID（`topicId`、`assistantId`）与壳层回调。
- **Agent 输入框状态 Store（`src/renderer/components/composer/variants/agent/AgentComposerStateContext.tsx`：`AgentComposerStateProvider`、`useAgentComposerStateSelector`）**：负责承载 `session`、`activeAgent`、`activeModel`、`workspaceWarning`、`suggestSubscriptionModel`、`providerQuotaExhausted`、`queuedSessionDeliveries` 与 `promptSuggestionMessages`；`AgentComposerSlot` 仅接收原始 ID（`sessionId`、`agentId`、`agentType`）与壳层/编辑回调。
- **ACP 本地智能体选择器（`@ref src/renderer/hooks/agent/useLocalAgentSessionInfo.ts#useLocalAgentSessionInfoSelector`）**：`AgentChat`、`AgentComposerInner` 与 `AgentComposerModelAccessory` 订阅 `LocalAgentSessionView` 切片的唯一边界；禁止在输入框与页面壳层调用整包 `useLocalAgentSessionInfo`。
- **Cherry Cloud 可用性与额度横幅（`src/renderer/hooks/useCherryCloudModelAvailability.ts`、`@ref src/main/services/cherryCloud/CherryCloudService.ts#CherryCloudService`）**：`CherryCloudService.syncEntitledModels()` 在发布 `cherry_cloud.account_changed` 前负责快照深比较去重；`AgentComposer` 与 `ChatComposer` 仅在已确认的非 `unknown` 障碍时渲染 `<CherryCloudQuotaNotice />`。
- **ACP 运行时用量与会话去重（`@ref src/main/ai/agentSession/AgentSessionRuntimeService.ts#AgentSessionRuntimeService`、`@ref src/main/ai/runtime/acp/AcpConnection.ts#AcpConnection`）**：`AcpConnection` 负责去重未变化的 `usage`/`cost` 通知并保护空 `contextUsageModel` 清理；`AgentSessionRuntimeService` 负责对 `publishLocalSessionInfo` 去重，并在同模型重连与空闲断开时保留缓存的 `context_usage`。
- **紧凑布局测量（`@ref src/renderer/components/composer/useCompactComposerPresentation.ts#useCompactComposerPresentation`、`ComposerSurfaceRuntime`）**：仅响应真实 DOM/像素变化（`[data-composer-actions]` 的 `ResizeObserver`、编辑器文本与容器变更），不再响应 render-prop 闭包引用变化。
- **静态边界门禁（`scripts/lint/composer-boundaries.mjs`，注册于 `oxlint.config.mts`）**：Oxlint 插件 `composer-boundaries` 在所有受守卫输入框与页面壳层文件中机械拦截回退。

## 不变量

- **普通 Chat 与 Agent 输入框状态的叶子与 slot 隔离**：`ChatContent` 通过 `ChatComposerStateProvider` 发布会话派生状态，仅向 `ChatComposerSlot` 传入原始 `topicId`/`assistantId`（动态 `contextUsage` 变更、话题重命名及每轮 `chatTarget` 读取均触发 0 次 `ChatPlacementComposer` 重渲染，错误横幅隔离在 `ChatComposerNotices` 内）；`AgentChat` 与 `SelectionAgentConversation` 通过 `AgentComposerStateProvider` 发布会话状态，仅向 `AgentComposerSlot` 传入原始 `sessionId`/`agentId`/`agentType`，额度与模型推荐横幅隔离在 `AgentComposerNotices` 内。
- **禁止推测性 Cherry Cloud 额度横幅**：`useCherryCloudQuotaExhaustion` 返回 `reason === 'unknown'` 时既不禁用发送也不挂载 `<CherryCloudQuotaNotice />`；结果相同的 `syncEntitledModels()` 保持 `revision` 不变且不广播 `cherry_cloud.account_changed`。
- **React 状态提交前的选择器拦截**：`useLocalAgentSessionInfoSelector` 在调用 `setState` 前用已提交 ref 与 `equalityFn`（默认 `isEqual`）比对切片，等价广播或未选中字段变更产生 0 次重渲染。
- **ACP 同模型上下文保留与去重**：同模型重连或空闲断开保留 `agent.session.context_usage.${sessionId}`，重复的 `publishLocalSessionInfo` 仅广播一次，未变化的 `usage`/`cost` 帧不递增 `usageRevision`/`reportedAt`。
- **DOM 驱动的紧凑布局测量**：`ComposerSurfaceRuntime` 绝不因 render-prop 闭包引用变化触发 `requestCompactMeasurement()`，`[data-composer-actions]` 宽度变化由 `ResizeObserver` 观察。
- **机械 Lint 守卫**：`composer-boundaries/no-volatile-composer-props`、`no-inline-surface-render-props`、`no-memo-defeated-props` 与 `no-unselected-volatile-subscriptions` 在受守卫文件上保持 0 warning、0 error。

## 生命周期、故障与恢复

- **外部 Store 挂载与更新（`ChatComposerStateProvider` / `AgentComposerStateProvider`）**：Store 实例在 Provider 首次挂载时经由 `useState` 创建一次，并在 `useLayoutEffect` 中按等价判断同步最新值。`ChatComposer` 在发送时通过 `useChatComposerStateStore()?.getSnapshot().chatTarget` 命令式读取发送目标（零订阅）；当 `ChatComposer` 或 `AgentComposer` 脱离 Provider 独立挂载时，显式 prop 覆盖仍无缝回退生效。
- **Cherry Cloud 同步失败或陈旧快照**：后台同步失败或尚未完成（`availabilityFreshness !== 'fresh'`）时，输入框保持可交互且不闪现 `<CherryCloudQuotaNotice />`；一旦稳定快照确认具体障碍（如 `quota_exhausted`），立即阻断发送并展示横幅。窗口切回焦点不再触发后台模型同步（`revalidateOnFocus: false`）。
- **ACP 重连、空闲断开与作用域切换**：`resetConnectionRuntimeState(..., { preserveContextUsage: true })` 在同模型重连与空闲断开期间保留缓存的 `context_usage`，切换模型或彻底销毁会话时仍清理旧用量。当 `useLocalAgentSessionInfoSelector` 的 `sessionId`/`bindingKey` 变化时，作用域比对会立即重置返回切片，避免串入上一会话数据。
- **紧凑布局 `ResizeObserver` 生命周期**：`useCompactComposerPresentation` 随编辑器观察器同步挂载与断开 `[data-composer-actions]` 的 `ResizeObserver`，并在输入法组合态（`isComposing()`）期间跳过测量。

## 可证伪假设与重审条件

- **假设 1**：普通 Chat 的动态 `contextUsage` 更新不会改变 `ChatComposerSlot` 高度，也不需要父容器重算布局。*重审条件*：若未来上下文用量移出定高操作行或切换多行提示条显隐，需重新评估测量联动。
- **假设 2**：将 `availabilityFreshness !== 'fresh'`（`reason === 'unknown'`）视为非阻塞且不展示横幅优于在瞬态网络/启动期弹出告警，因为服务端仍会校验真实请求。*重审条件*：若产品明确要求首次发送前必须展示内联“额度校验中”指示器。
- **假设 3**：`scripts/lint/composer-boundaries.mjs` 中的显式清单（`COMPOSER_SHELL_COMPONENTS`、`VOLATILE_COMPOSER_PROPS`、`SHELL_OWNERS`）能够覆盖输入框热路径且不引入过高误报。*重审条件*：新增输入框壳层变体、易变订阅 hook 或 slot 包装器时，需同步登记进插件清单。

## 考虑过的替代方案

- **继续把 `contextUsage` 与 `localView` 当作 props 透传并叠加更多 `React.memo`**：落选，因为只要易变 prop 变化，`sendAccessory` 与输入框壳层仍会重渲染，且内联闭包会静默击穿 `React.memo`。
- **保留 `reason: 'unknown'` 的 `<CherryCloudQuotaNotice />` 并加防抖延迟**：落选，因为后台同步偶发失败时仍会把未确认新鲜度耦合到输入框高度跳变，而业务本身并不阻塞发送。
- **在全仓启用全局最大 props 数量规则**：落选，因为会对非热路径表单产生大量误报，不如精准守卫输入框与会话 slot 边界。

## 决策

将输入框易变状态收口到叶子订阅边界，去重主进程无变化广播，屏蔽非阻塞过渡态横幅，解除紧凑布局测量对 render-prop 引用的耦合，并通过 Oxlint 固化架构约束：

- 通过 `ChatComposerStateProvider`（`src/renderer/components/composer/variants/chat/ChatComposerStateContext.tsx`）向 `ChatComposerContextUsage`、`ChatComposerNotices` 与 `ChatComposerInner` 提供普通 Chat 会话派生状态（并在发送时命令式读取 `chatTarget`），通过 `AgentComposerStateProvider`（`src/renderer/components/composer/variants/agent/AgentComposerStateContext.tsx`）向 `AgentComposerNotices` 与 `AgentComposer` 提供 Agent 会话派生状态，将易变状态、业务逻辑与整包实体 props 从 `ChatComposerSlot` 与 `AgentComposerSlot` 彻底剥离。
- `AgentComposer` 与 `ChatComposer` 仅在已确认的非 `unknown` 障碍时渲染 `<CherryCloudQuotaNotice />`；在 `useCherryCloudModelAvailability`（`src/renderer/hooks/useCherryCloudModelAvailability.ts`）中关闭 SWR 的 `revalidateOnFocus`；在 `@ref src/main/services/cherryCloud/CherryCloudService.ts#CherryCloudService` 中对 `modelFact` 与 `accountFact` 做深比较，未变化时跳过 `publishAccountReceipt('models')`。
- 新增 `@ref src/renderer/hooks/agent/useLocalAgentSessionInfo.ts#useLocalAgentSessionInfoSelector`（在 `setState` 前用 ref + `isEqual` 拦截等价更新），让 `AgentChat` 与 `AgentComposerInner` 仅订阅所需窄切片；将本地智能体模型与思考强度控件下沉到 `AgentComposerModelAccessory` 叶子，使 `sendAccessory` 不再依赖 `localView`；在 `@ref src/main/ai/agentSession/AgentSessionRuntimeService.ts#AgentSessionRuntimeService` 同模型重连及空闲断开时保留缓存的 `context_usage` 并对 `publishLocalSessionInfo` 去重；在 `@ref src/main/ai/runtime/acp/AcpConnection.ts#AcpConnection` 中对未变化的 `usage`/`cost` 事件去重。
- 从 `ComposerSurfaceRuntime` 的 `compactMeasurementInputsRef` 中移除 render-prop 函数引用比较，改由 `@ref src/renderer/components/composer/useCompactComposerPresentation.ts#useCompactComposerPresentation` 通过 `ResizeObserver` 直接观察 `[data-composer-actions]` 像素宽度变化，并稳定 `AgentComposer` 的 `renderMinimalPrimaryAction`、`renderAboveControls` 与 `renderBelowControls`。
- 新增 `composer-boundaries` Oxlint 插件（`scripts/lint/composer-boundaries.mjs`），强制检查 `no-volatile-composer-props`、`no-inline-surface-render-props`、`no-memo-defeated-props` 与 `no-unselected-volatile-subscriptions`。

## 兼容性与迁移

- `ChatComposer` 与 `AgentComposer` 的独立调用方（含单元测试与非首页嵌入场景）保持向后兼容：显式传入的 props（`contextUsage`、`providerQuotaExhausted`、`suggestSubscriptionModel`、`lastUsedModelId`、`chatTarget`、`sessionOverride`、`resolvedAgent`、`resolvedModel` 等）仍会覆盖外部 Store。
- `useLocalAgentSessionInfo` 保留为 `useLocalAgentSessionInfoSelector` 的薄包装供非壳层调用方使用，输入框与页面壳层则统一迁移到窄切片选择器并受 `composer-boundaries/no-unselected-volatile-subscriptions` 守卫。
- 不涉及数据库 schema、偏好键或 IPC 协议迁移。

## 影响

普通 Chat 的动态上下文用量更新、无变化的 Cherry Cloud 同步，以及无变化或无关字段的 ACP 会话推送均不再触发输入框壳层重渲染或误触紧凑布局测量。后续若有人试图将易变会话状态钻透进输入框 slot、向 `ComposerSurface` render props 或 memoized slot 传入内联闭包、或在输入框壳层调用整包易变订阅 hook，都会被 `pnpm lint` 机械拦截。新增输入框壳层或易变 hook 时需同步更新 `scripts/lint/composer-boundaries.mjs`。

## 验证

- Regression — `src/renderer/pages/home/__tests__/ChatContent.test.tsx`：动态 `contextUsage` 变化（`null` -> `42` -> `57` -> `'pending'` -> `null`）与话题元数据刷新只更新叶子岛，`ChatPlacementComposer` 额外重渲染次数为 0。
- Regression — `src/renderer/pages/home/__tests__/ChatComposerSlot.test.tsx`、`src/renderer/pages/agents/__tests__/AgentComposerSlot.test.tsx` 与 `ClaudeCodeDownloadStatus.test.tsx`：slot 壳层仅接收原始 ID 与壳层回调，不再依赖业务实体或易变 props。
- Regression — `src/renderer/components/composer/variants/__tests__/AgentComposer.test.tsx` 与 `ChatComposer.test.tsx`：`{ reason: 'unknown', state: 'loading' }` 既不禁用发送也不渲染 `<CherryCloudQuotaNotice />`，而已确认的 `quota_exhausted` 仍正常禁用发送并展示横幅。
- Regression — `src/renderer/hooks/agent/__tests__/useLocalAgentSessionInfo.test.ts`：等价的 `session_updated` 事件与未选中字段更新均触发 0 次重渲染。
- Regression — `src/main/services/cherryCloud/__tests__/CherryCloudService.test.ts`：连续两次相同结果的 `syncEntitledModels()` 保持 `revision` 不变且不广播 `cherry_cloud.account_changed`。
- Regression — `src/main/ai/agentSession/__tests__/AgentSessionRuntimeService.test.ts`：`resetConnectionRuntimeState(..., { preserveContextUsage: true })` 保留 `agent.session.context_usage.*`，重复 `publishLocalSessionInfo` 仅广播一次。
- Regression — `scripts/lint/__tests__/composer-boundaries.test.ts`（4/4）以及覆盖 469 个受约束文件的 `oxlint --deny-warnings`（0 warning, 0 error）；`pnpm typecheck:web`、`pnpm typecheck:node` 与 `pnpm docs:check` 全部通过。
