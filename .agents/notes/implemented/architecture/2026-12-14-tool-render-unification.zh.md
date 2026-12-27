# Agent Note: 工具渲染统一、`ToolCallView` 边界与热路径隔离

Status: implemented

[English](2026-12-14-tool-render-unification.md) | 中文

## Problem

渲染层工具渲染建立在 AI SDK v6 `ToolUIPart`、三层 `CanonicalToolCall`、32 叉增量树 `ProjectionRowLayout` 和支持懒挂载的 `MessageDisclosure` 之上，但此前由于五代外壳层层叠加且未清理旧边界，在 36 个渲染层生产文件（而主进程、Shared 与 `packages/` 中对 `NormalToolResponse` / `McpToolResponse` 的引用数为 0）中持续造成一致性缺陷与 O(N^2) 流式性能瓶颈：

1. **v1.x 逆向适配边界（`NormalToolResponse` / `McpToolResponse`）**：
   - 原 `buildToolResponseFromPart` 将 v2 `ToolUIPart` 反向翻译成 v1.x `McpToolResponse | NormalToolResponse`：凭空构造空 `McpTool.inputSchema` 占位符，把 AI SDK 7 态压扁成 6 个有歧义的 `McpToolResponseStatus`（`approval-requested` 与已同意的 `approval-responded` 均映射到 `'pending'`；拒绝与中断均映射到 `'cancelled'`），并把 `output-error` 文本反向包装成伪造的 MCP `{ isError: true, content }` 对象。
   - 由于 `buildToolResponseFromPart` 丢失了 `approval-requested` 身份，调用方被迫通过 `findToolPartByCallId` 线性扫描全会话 `PartsContext`。六个非 Agent 工具家族（`MessageWebSearch`、`MessageKnowledgeSearch`、`MessageGenerateImage`、`MessageMetaTool`、`MessageAutomationRepl`、`MessageGenUi`）漏掉该回查或忽略 `response.isError === true`，在 `approval-requested` 或 `cancelled` 下无限转圈；`EditTool` 和 `MultiEditTool` 则静默丢弃规范化错误对象。
2. **五层瀑布路由与五套折叠外壳并存**：
   - 路由逻辑曾分散在 `messagePartLayouts.ts`、`MessageTools.tsx`、`chooseTool.tsx`、`AgentExecutionTimeline.tsx`、`AgentToolCallCard.tsx`、`toolRendererRegistry.tsx` 和 `agentInlineResultPresentationRegistry.tsx` 中。canonical `web_search` 被改写为 `'WebSearch'` 后退化为裸文本卡片而非 `MessageWebSearch`；非白名单服务器上的 MCP 类型工具携带的 `canonicalTool` 会被截胡进 `MessageMcpTool`；`mcp__assistant__navigate` 存在双路由并在 `AgentExecutionTimeline` 中绕过审批与拒绝检查；`AgentToolCallCard` 直接以普通函数调用含 Hook 的渲染器并依赖不完整的手写 `key` 强刷重挂载（`task_control` 在 `action` 切换时因 `key` 遗漏 `action` 存在 Hooks 风险）。
   - 五套互不兼容的外壳原语（`MessageDisclosure`、`ToolDisclosure`、`AgentToolDisclosure`、Radix `Accordion` 及六套手写结果卡片）在展开箭头、hover 分组、错误色彩 token、嵌套滚动容器、截图展开导出和截断预算上各自为政（`GrepTool`/`GlobTool` 还不识别 Windows `C:\...` 路径且缺失行号跳转属性）。
3. **热路径 O(N^2) 退化、无缓存 Zod 解析、折叠态急切挂载与 Context 广播风暴**：
   - [uiParts.ts](../../../../src/shared/data/types/uiParts.ts) 中的 `readCherryCallMeta` 和 `readCherryMeta` 每次调用都执行无缓存的 Zod `safeParse`；`isInlineResultToolPart` 不先校验 `toolName` 就连续触发 5 次无缓存 `buildToolResponseFromPart`，使单个已完成 tool part 的 Zod 联合解析被放大至 ~15–49 倍。
   - `projectAgentTimeline` 对未拆分的 assistant 行也总是附上全新引用的 `partIds` 数组，导致 `MessagePartsRenderer` 每次新增 part 都重新执行 `filterProjectionRow`、重建全新 `WeakMap` 与二叉树节点，击穿 `ProjectionRowLayout` 的结构共享并退化为累积 O(N^2)；`toolGroupDigest.ts` 的 `mergePaths` 在线性折叠中也存在 O(N^2) 集合拷贝。
   - `AgentToolDisclosure` 默认设 `unmountOnClose = false`，把 `lazy` 关掉，使所有折叠工具行在隐藏容器内照常挂载 `CodeViewer`、`AgentFileDiffView`、`TerminalOutput`、`ToolAudioBlock` Blob、`Preview` IPC 请求与未虚拟化的海量 `ClickableFilePath`，同时在 `toolRendererRegistry` 渲染期同步执行解析和格式化。
   - `useOptionalMessageListTopicId()` 订阅完整 `MessageListDataContext`；`isAgentToolFlowActive` 与 `sourceIds` 在切右侧栏 Tab 或新增 part 时令 `MessageListActionsContext` 失效；`useToolApproval` 让每个历史 `MessageMcpTool` 持续订阅 `useMcpServers()`；assistant 消息订阅完整 `disclosures` map；`AgentSessionMessages` 每次渲染都为乐观输入新建 `{}` 默认值。

本 Note 补充[工具结果存储、投影和详情边界](2026-11-09-tool-result-projection-boundaries.md)（保留 `ai.tool.get_result`、`AcceptedToolResults` 与 `MessageProjectionService` 失效机制），延伸[增量持久化、时间线投影与消息列表订阅边界](../../implemented/architecture/2026-11-09-message-list-subscriptions.md)中的渲染器订阅隔离边界，并推进[规范化工具展示、统一 CLI 运行时描述与领域命名边界](../../implemented/architecture/2026-12-07-agent-tool-presentation-and-cli-runtime-consolidation.md)的 Track 1b，彻底退场渲染层 v1.x `NormalToolResponse`/`McpToolResponse` 包装并直接消费 `CanonicalToolCall`。

## Decision

围绕五条不变量，已将渲染层工具展示收敛为一条单向管道：

1. **单次边界解析与 `WeakMap` 引用缓存**：[projectToolCall](../../../../src/renderer/components/chat/messages/tools/model/projectToolCall.ts) 在渲染层入口处将每个 `ToolUIPart` 一次性投影为 `ToolCallView | null`，通过渲染层自持的 `cherryMetaCache.ts`（封装 [uiParts.ts](../../../../src/shared/data/types/uiParts.ts) 中保持无状态的 `readCherryCallMeta` 与 `readCherryMeta`）建立 `WeakMap` 对象引用缓存；`messagePartLayouts.ts` 中的内联结果谓词在投影前先按工具名快速筛除；边界内部仅消费强类型 `ToolCallView`。
2. **显式 7 态 `ToolCallView` 领域模型**：`ToolCallView`（`toolCallView.ts`）彻底取代 `NormalToolResponse`、`McpToolResponse` 与 `McpToolResponseStatus`，携带正交 `ToolCallIdentity`（`wireName` 绝不被 `canonical` 覆写）、一等公民 `canonical?: CanonicalToolCall`、统一归一化输出 `NormalizedToolOutput`（收口于 `normalizeToolOutput.ts` 与 `textBudget.ts`），以及显式 7 态判别联合 `ToolExecutionState`（`streaming-input` | `running` | `awaiting-approval` | `done` | `error` | `denied` | `aborted`）。`MessagePartsRenderer`/`ToolBlockGroup` 与 `PermissionRequestComposer`（`permissionRequestComposerRequest.ts`）均直接消费 `ToolCallView`，消除了 `findToolPartByCallId` 线性审批回查与 `newMessage.ts` 僵尸字段。
3. **单一 O(1) 纯数据路由与 `Header` / 懒挂载 `Body` 组件契约**：统一 `ToolPresenterRegistry`（`resolveToolRoute.ts`）按 `custom` -> 领域服务器工具 -> `canonical`（优先于通用 MCP 兜底）-> `builtin` -> `mcpFallback` -> `genericFallback` 路由，且可渲染性检查不分配任何 React 元素。所有展示器拆分为轻量 `Header` 与懒挂载 `Body` React 组件对，统一由基于 `MessageDisclosure`（`lazy={true}` + `deferMount`、持久化 `disclosureKey`、`expandInCapture`、单层滚动容器、统一错误/拒绝展示）的 `ToolRowFrame` 承接，内联独立卡片收口为 `ResultCard`。核心与领域工具（`ReadTool`、`EditTool`、`MultiEditTool`、`BashTool`、`GrepTool`、`GlobTool`、`MessageWebSearch`、`GenericTool`、`GenericMcpTool` 等）直接消费 `CanonicalToolCall`，支持 Windows 路径、行号跳转及 200 KiB 大载荷统一预算截断。
4. **热路径状态域隔离、线性 Digest、Memo 边界与静态边界守卫**：
   - 未拆分 assistant 时间线行直接透传 `sourceRow` 并跳过 `filterProjectionRow`（`agentTimeline.ts` 中的 `isFilteredSlice` 标记）。
   - 从 `MessageListDataContext` / `MessageListActionsContext` 中拆出 `MessageListTopicIdContext` 与 `MessageListToolFlowActiveContext`，用 ref 稳定 action 回调，将 `disclosures` 订阅限制在 `user` 消息，清理 `MessageMcpTool` 中的旧 `useToolApproval` 服务器订阅，使 `toolGroupDigest.ts` 的 `mergePaths` 在折叠中保持 O(N)，稳定 `ToolBlockGroup` / `MessageProcessGroup` / `ToolHeader` memo 属性，并移除被绕过的 `tools/agent/index.ts` barrel 使 `React.lazy` 真正作用于重型叶子组件（`CodeViewer`、`AgentFileDiffView`、`TerminalOutput`、`ToolAudioBlock`、`MessageChannelConfigTool`、`AgentExecutionTimeline`）。
   - 通过静态边界测试（`toolRenderBoundary.test.ts`）禁止 `tools/presenters/**` 直接导入 `readCherryCallMeta` 或 `CallToolResultSchema`，并已彻底删除 `src/renderer/types/mcpTool.ts`、`src/renderer/types/tool.ts`、`buildToolResponseFromPart`、`AgentToolDisclosure`、`ToolDisclosure`、`MessageTool`、`chooseTool`、`useToolApproval`、`SearchTool`、`agent/WebSearchTool` 与 `SimpleFieldInputTool`。

## Alternatives considered

- **继续在 `NormalToolResponse` / `McpToolResponse` 上增加判空守卫与 `memo` 包装**：被拒绝，因为保留 v1 逆向适配必然继续引发状态压扁 Bug、`findToolPartByCallId` 线性回查、伪造 `McpTool.inputSchema` 以及依赖手写 `key` 强刷的 Hooks 补丁。
- **只重做 `AgentToolCallCard` 而保留非 Agent 渲染器（`MessageMcpTool`、`MessageWebSearch`、`MessageMetaTool`、`PermissionRequestComposer`）不动**：被拒绝，因为 7 态审批/拒绝/错误缺陷、无缓存 Zod 解析和订阅风暴横跨所有工具家族及审批输入预览链路。
- **只做部分清理而保留 `tools/agent/index.ts` barrel 或内联 `buildToolResponseFromPart` 兼容垫片**：被拒绝，因为重型 barrel 仍会击穿懒加载分包，且残留逆向适配辅助函数容易导致热路径回退。

## Consequences

- `CodeViewer`、`AgentFileDiffView`、`TerminalOutput`、`ToolAudioBlock` 等重型视图仅在 `ToolRowFrame` 展开（或截图导出显式传入 `expandInCapture`）时挂载，保持折叠历史消息轻量化。
- 缺少预规范化 `CanonicalToolCall` 元数据的历史持久化工件仍可通过 `projectToolCall` 兜底投影渲染，同时完整保留 `wireName` 身份。
- 今后在 `projectAgentTimeline` 中新增任何拆行切片逻辑时，必须同步设置 `isFilteredSlice: true`，以保证 `MessagePartsRenderer` 安全复用到 `ProjectionRowLayout` 的结构共享。
- `toolRenderBoundary.test.ts` 通过静态守卫锁定了展示器边界，防止原始元数据解析或 MCP schema 回流到叶子展示组件。

## Verification

- AC1 — `pnpm test:shared src/shared/data/types/__tests__/uiParts.test.ts`（40 项通过）与 `pnpm test:renderer src/renderer/components/chat/messages/tools/model/__tests__/projectToolCall.test.ts`：验证无状态 `uiParts.ts` 校验及渲染层 `readCachedCherryMeta`、`readCachedCherryCallMeta` 与 `projectToolCall` 的 `WeakMap` 引用缓存及投影前工具名快筛。
- AC2 — `pnpm test:renderer src/renderer/pages/agents/messages/__tests__/agentTimeline.test.ts` 与 `MessagePartsRenderer.test.tsx`：验证未拆分 assistant 时间线行在连续追加 100 个 part 期间直接消费 `sourceRow`，跳过 `filterProjectionRow`。
- AC3 — `pnpm test:renderer src/renderer/components/chat/messages/tools/frame/__tests__/ToolPartRenderer.test.tsx` 与 Electron E2E 实测（`656cf3cfc2d86df05d7a478d271d981c10bf93e8`）：验证折叠态重型查看器挂载数为 `0`（`heavyNodesBeforeHistory: 0`、`heavyNodesAfterHistory: 0`、`heavyNodesAfterCollapse: 0`），仅在展开后挂载 `CodeViewer`/`AgentFileDiffView`。
- AC4 — `pnpm test:renderer src/renderer/components/chat/messages/__tests__/MessageListProvider.test.tsx`：验证独立拆分的 `MessageListTopicIdContext` / `MessageListToolFlowActiveContext`、稳定 action refs 与局部 `disclosures` 订阅不触发无关工具卡重渲染。
- AC5 — `pnpm test:renderer` 覆盖 `ToolPartRenderer.test.tsx`、`MessageMcpTool.test.tsx`、`MessageWebSearch.test.tsx`、`MessageKnowledgeSearch.test.tsx`、`MessageGenerateImage.test.tsx`、`MessageMetaTool.test.tsx`、`MessageGenUi.test.tsx`、`AgentToolRenderer.test.tsx`：验证所有已注册工具家族遵循统一 7 态契约（`awaiting-approval` 隐藏、`denied`/`aborted`/`error` 无 spinner、`output-error` 与 `isError: true` 均显式报错）。
- AC6 — `pnpm test:renderer src/renderer/components/chat/messages/tools/registry/__tests__/resolveToolRoute.test.ts src/renderer/components/chat/messages/tools/frame/__tests__/ToolPartRenderer.test.tsx`：验证单一 O(1) 纯数据路由优先级（`canonicalTool` 优先于通用 MCP 兜底、统一 `web_search`、`navigate` 单一归属、可渲染性检查零 React 元素分配）。
- AC7 — `pnpm test:renderer src/renderer/components/composer/variants/__tests__/PermissionRequestComposer.test.tsx` 与 `permissionRequestComposerRequest.test.ts`：验证审批输入预览直接消费 `ToolCallView`，移除 v1 适配对象与手动 `key` 重挂载补丁。
- AC8 — `pnpm test:renderer` 覆盖 `CoreToolPresenters.test.tsx`、`ReadTool.test.tsx`、`GenericTool.test.tsx`、`SessionCreateTool.test.tsx`、`SessionSendTool.test.tsx`、`ToMarkdownTool.test.tsx`、`WorkflowTool.test.tsx`：验证 `Header` + 懒挂载 `Body` React 组件对直接消费 `CanonicalToolCall` 字段（`offset`/`limit`/`path`/`taskId`/`replaceAll`）。
- AC9 — `pnpm test:renderer`（45 个测试文件 / 668 项通过）、`pnpm typecheck:web`、`pnpm typecheck:node`、`pnpm lint`（10,992 文件 0 警告/错误）、`pnpm i18n:unused:check`、`pnpm i18n:hardcoded` 与隔离 Electron E2E 录屏验证（`656cf3cf`，`tool-render-verify.mp4`，276 帧 / 21.57 s，0 页面/控制台错误）：验证旧类型与旧外壳已删除、200 KiB 载荷截断、`Grep`/`Glob` Windows 路径与行号跳转、内联 `navigate`/诊断卡及全部工具家族展示正常。
- AC10 — `pnpm test:renderer src/renderer/components/chat/messages/blocks/__tests__/toolGroupDigest.test.ts src/renderer/components/chat/messages/tools/__tests__/toolRenderBoundary.test.ts` 与 `pnpm docs:check`：验证 `mergePaths` 线性化、`tools/presenters/**` 静态导入边界守卫以及拆包独立懒加载行为。
