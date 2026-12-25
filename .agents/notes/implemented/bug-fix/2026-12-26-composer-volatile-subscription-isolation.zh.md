# Agent Note: 将输入框易变订阅隔离在叶子边界之后

Status: implemented

[English](2026-12-26-composer-volatile-subscription-isolation.md) | 中文

## Problem

即使在[流式回复期间保持智能体输入框的输入稳定](2026-12-25-agent-composer-streaming-rerender.md)之后，动态上下文用量更新、Cherry Cloud 可用性检查以及 ACP 本地智能体会话推送仍会在模型输出期间引起输入框重渲染或闪烁：

- 在普通 Chat 中，`ChatContent` 从 `runtime.activeLiveReply ?? savedReply` 派生 `contextUsage`，并一路经由 `ChatComposerSlot`、`ChatComposerRoot`、`ChatComposerInner` 和 `sendAccessory` 透传进 `ComposerSurfaceRuntime`，每次步骤用量变化都会触发整棵输入框子树重渲染。
- 在使用 Cherry Cloud 模型的 Agent 与普通 Chat 中，只要 `availabilityFreshness !== 'fresh'`，`useCherryCloudQuotaExhaustion` 就会返回 `{ reason: 'unknown' }`；尽管 `quotaBlocksSend` 已排除 `'unknown'`，两侧输入框仍会在输入区上方挂载 `<CherryCloudQuotaNotice />`（闪出加载中/切换模型横幅）。同时 `useCherryCloudModelAvailability` 会在窗口重新聚焦时触发同步，且 `CherryCloudService.syncEntitledModels()` 在模型与账号快照未变化时仍无条件递增 `revision` 并广播 `cherry_cloud.account_changed`。
- 在 ACP 本地智能体会话中，`AgentSessionRuntimeService.observeConnection` 在同模型重连时会先清空 `agent.session.context_usage.${sessionId}` 再刷新，`publishLocalSessionInfo` 未做去重会重复广播相同视图，`AcpConnection` 会为未变化的 `usage`/`cost` 附加新的 `usageRevision`/`reportedAt` 绕过 `CacheService.isEqual`，且 `AgentChat` 与 `AgentComposerInner` 直接订阅整包 `useLocalAgentSessionInfo` 并把 `localView` 放进了 `sendAccessory` 依赖。
- `ComposerSurfaceRuntime` 在 `compactMeasurementInputsRef` 中按函数引用追踪 `sendAccessory`、`renderCompactControls` 和 `renderPrimaryAction`，导致无关重渲染或内联闭包（如 `renderMinimalPrimaryAction`）触发 `requestCompactMeasurement()` 并引起瞬态紧凑模式布局翻转。

## Decision

将输入框易变状态收口到叶子订阅边界，去重主进程无变化广播，屏蔽非阻塞过渡态横幅，并通过 Oxlint 固化架构约束：

- 通过 `ChatContextUsageProvider`（位于 `src/renderer/components/composer/variants/chat/ChatContextUsageContext.tsx` 的引用稳定外部 store）向 `ChatComposerContextUsage` 叶子提供 Chat 上下文用量，不再经由 `ChatComposerSlot` 透传 `contextUsage`。
- `AgentComposer` 与 `ChatComposer` 仅在已确认的非 `unknown` 障碍时渲染 `<CherryCloudQuotaNotice />`；在 `useCherryCloudModelAvailability` 中关闭 SWR 的 `revalidateOnFocus`；在 `CherryCloudService.syncEntitledModels()` 中对 `modelFact` 与 `accountFact` 做深比较，未变化时跳过 `publishAccountReceipt('models')`。
- 新增 `useLocalAgentSessionInfoSelector`（在 `setState` 前用 ref + `isEqual` 拦截等价更新），让 `AgentChat` 与 `AgentComposerInner` 仅订阅所需窄切片；将本地智能体模型与思考强度控件下沉到 `AgentComposerModelAccessory` 叶子，使 `sendAccessory` 不再依赖 `localView`；在 `AgentSessionRuntimeService` 同模型重连及空闲断开时保留缓存的 `context_usage` 并对 `publishLocalSessionInfo` 去重；在 `AcpConnection` 中对未变化的 `usage`/`cost` 事件去重。
- 从 `ComposerSurfaceRuntime` 的 `compactMeasurementInputsRef` 中移除 render-prop 函数引用比较，改由 `useCompactComposerPresentation` 通过 `ResizeObserver` 直接观察 `[data-composer-actions]` 像素宽度变化，并稳定 `AgentComposer` 的 `renderMinimalPrimaryAction`、`renderAboveControls` 与 `renderBelowControls`。
- 新增 `composer-boundaries` Oxlint 插件（`scripts/lint/composer-boundaries.mjs`），强制检查 `no-volatile-composer-props`、`no-inline-surface-render-props`、`no-memo-defeated-props` 与 `no-unselected-volatile-subscriptions`。

## Alternatives considered

- 继续把 `contextUsage` 与 `localView` 当作 props 透传并叠加更多 `React.memo`：只要易变 prop 更新，`sendAccessory` 与输入框壳层仍会重渲染，内联闭包也会静默击穿 `memo`。
- 保留 `reason: 'unknown'` 的 `<CherryCloudQuotaNotice />` 并加防抖延迟：后台同步偶发失败时仍会把未确认状态耦合到输入框高度跳变，而业务本身并不阻塞发送。
- 在全仓启用全局最大 props 数量限制：会对非热路径表单产生大量误报，不如精准守卫输入框与会话 slot 边界。

## Consequences

普通 Chat 的动态上下文用量更新、无变化的 Cherry Cloud 同步，以及无变化或无关字段的 ACP 会话推送均不再触发输入框壳层重渲染或误触紧凑布局测量。`ChatComposer` 的独立调用方仍可通过显式 `contextUsage` prop 覆盖，而 `ChatContent` 改用 `ChatContextUsageProvider`。后续若有人把易变会话状态钻透进输入框 slot、向 `ComposerSurface` render props 或 memoized slot 传入内联闭包、或在输入框壳层调用整包易变订阅 hook，都会被 `pnpm lint` 拦截。

## Verification

- Regression — `src/renderer/pages/home/__tests__/ChatContent.test.tsx`：动态 `contextUsage` 变化（`null` -> `42` -> `57` -> `'pending'` -> `null`）只更新叶子圆环，`ChatPlacementComposer` 额外重渲染次数为 0。
- Regression — `src/renderer/components/composer/variants/__tests__/AgentComposer.test.tsx` 与 `ChatComposer.test.tsx`：`{ reason: 'unknown', state: 'loading' }` 既不禁用发送也不渲染 `<CherryCloudQuotaNotice />`，而已确认的 `quota_exhausted` 仍正常禁用发送并展示横幅。
- Regression — `src/renderer/hooks/agent/__tests__/useLocalAgentSessionInfo.test.ts`：等价的 `session_updated` 事件与未选中字段更新均触发 0 次重渲染。
- Regression — `src/main/services/cherryCloud/__tests__/CherryCloudService.test.ts`：连续两次相同结果的 `syncEntitledModels()` 保持 `revision` 不变且不广播 `cherry_cloud.account_changed`。
- Regression — `src/main/ai/agentSession/__tests__/AgentSessionRuntimeService.test.ts`：`resetConnectionRuntimeState(..., { preserveContextUsage: true })` 保留 `agent.session.context_usage.*`，重复 `publishLocalSessionInfo` 仅广播一次。
- Regression — `scripts/lint/__tests__/composer-boundaries.test.ts`（4/4）以及覆盖 469 个受约束文件的 `oxlint --deny-warnings`（0 warning, 0 error）；`pnpm typecheck:web`、`pnpm typecheck:node` 与 `pnpm docs:check` 全部通过。
