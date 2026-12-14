# Agent Note: 工具渲染统一、`ToolCallView` 边界与热路径隔离

Status: proposed

[English](2026-12-14-tool-render-unification.md) | 中文

## Problem

渲染层工具渲染虽然已经建立在 AI SDK v6 `ToolUIPart`、三层 `CanonicalToolCall`、32 叉增量树 `ProjectionRowLayout` 和支持懒挂载的 `MessageDisclosure` 之上，但由于五代外壳层层叠加且未清理旧边界，在 36 个渲染层生产文件（而主进程、Shared 与 `packages/` 中对 `NormalToolResponse` / `McpToolResponse` 的引用数为 0）中持续造成一致性缺陷与 O(N^2) 流式性能瓶颈：

1. **v1.x 逆向适配边界（`NormalToolResponse` / `McpToolResponse`）**：
   - [buildToolResponseFromPart](../../../../src/renderer/components/chat/messages/tools/toolResponse.ts) 将 v2 `ToolUIPart` 反向翻译成 v1.x `McpToolResponse | NormalToolResponse`：凭空构造空 `McpTool.inputSchema` 占位符，把 AI SDK 7 态压扁成 6 个有歧义的 `McpToolResponseStatus`（`approval-requested` 与已同意的 `approval-responded` 均映射到 `'pending'`；拒绝与中断均映射到 `'cancelled'`），并把 `output-error` 文本反向包装成伪造的 MCP `{ isError: true, content }` 对象。
   - 由于 `buildToolResponseFromPart` 丢失了 `approval-requested` 身份，调用方被迫通过 `findToolPartByCallId` 线性扫描全会话 `PartsContext`。六个非 Agent 工具家族（`MessageWebSearch`、`MessageKnowledgeSearch`、`MessageGenerateImage`、`MessageMetaTool`、`MessageAutomationRepl`、`MessageGenUi`）漏掉该回查或忽略 `response.isError === true`，在 `approval-requested` 或 `cancelled` 下无限转圈；`EditTool` 和 `MultiEditTool` 则静默丢弃规范化错误对象。
2. **五层瀑布路由与五套折叠外壳并存**：
   - 路由逻辑分散在 `messagePartLayouts.ts`、`MessageTools.tsx`、`chooseTool.tsx`、`AgentExecutionTimeline.tsx`、`AgentToolCallCard.tsx`、`toolRendererRegistry.tsx` 和 `agentInlineResultPresentationRegistry.tsx` 中。canonical `web_search` 被改写为 `'WebSearch'` 后退化为裸文本卡片而非 `MessageWebSearch`；非白名单服务器上的 MCP 类型工具携带的 `canonicalTool` 会被截胡进 `MessageMcpTool`；`mcp__assistant__navigate` 存在双路由并在 `AgentExecutionTimeline` 中绕过审批与拒绝检查；`AgentToolCallCard` 直接以普通函数调用含 Hook 的渲染器并依赖不完整的手写 `key` 强刷重挂载（`task_control` 在 `action` 切换时因 `key` 遗漏 `action` 存在 Hooks 风险）。
   - 五套互不兼容的外壳原语（`MessageDisclosure`、`ToolDisclosure`、`AgentToolDisclosure`、Radix `Accordion` 及六套手写结果卡片）在展开箭头、hover 分组、错误色彩 token、嵌套滚动容器、截图展开导出和截断预算上各自为政（`GrepTool`/`GlobTool` 还不识别 Windows `C:\...` 路径且缺失行号跳转属性）。
3. **热路径 O(N^2) 退化、无缓存 Zod 解析、折叠态急切挂载与 Context 广播风暴**：
   - [uiParts.ts](../../../../src/shared/data/types/uiParts.ts) 中的 `readCherryCallMeta` 和 `readCherryMeta` 每次调用都执行无缓存的 Zod `safeParse`；`isInlineResultToolPart` 不先校验 `toolName` 就连续触发 5 次无缓存 `buildToolResponseFromPart`，使单个已完成 tool part 的 Zod 联合解析被放大至 ~15–49 倍。
   - `projectAgentTimeline` 对未拆分的 assistant 行也总是附上全新引用的 `partIds` 数组，导致 `MessagePartsRenderer` 每次新增 part 都重新执行 `filterProjectionRow`、重建全新 `WeakMap` 与二叉树节点，击穿 `ProjectionRowLayout` 的结构共享并退化为累积 O(N^2)；`toolGroupDigest.ts` 的 `mergePaths` 在线性折叠中也存在 O(N^2) 集合拷贝。
   - `AgentToolDisclosure` 默认设 `unmountOnClose = false`，把 `lazy` 关掉，使所有折叠工具行在隐藏容器内照常挂载 `CodeViewer`、`AgentFileDiffView`、`TerminalOutput`、`ToolAudioBlock` Blob、`Preview` IPC 请求与未虚拟化的海量 `ClickableFilePath`，同时在 `toolRendererRegistry` 渲染期同步执行解析和格式化。
   - `useOptionalMessageListTopicId()` 订阅完整 `MessageListDataContext`；`isAgentToolFlowActive` 与 `sourceIds` 在切右侧栏 Tab 或新增 part 时令 `MessageListActionsContext` 失效；`useToolApproval` 让每个历史 `MessageMcpTool` 持续订阅 `useMcpServers()`；assistant 消息订阅完整 `disclosures` map；`AgentSessionMessages` 每次渲染都为乐观输入新建 `{}` 默认值。

本 Spec 补充[工具结果存储、投影和详情边界](../../implemented/architecture/2026-11-09-tool-result-projection-boundaries.md)（保留 `ai.tool.get_result`、`AcceptedToolResults` 与 `MessageProjectionService` 失效机制），延伸[增量持久化、时间线投影与消息列表订阅边界](2026-11-09-message-list-subscriptions.md)中的渲染器订阅隔离边界，并推进[规范化工具展示、统一 CLI 运行时描述与领域命名边界](2026-12-07-agent-tool-presentation-and-cli-runtime-consolidation.md)的 Track 1b，彻底退场渲染层 v1.x `NormalToolResponse`/`McpToolResponse` 包装并直接消费 `CanonicalToolCall`。

## Proposal

围绕五条不变量将渲染层工具展示收敛为四层单向管道：

1. **单次边界解析**：`ToolUIPart` 仅在进入渲染层边界时经由 `projectToolCall(part, fallbackId) -> ToolCallView | null` 解析一次，并对 `part`、`readCherryCallMeta` 与 `readCherryMeta` 建立 `WeakMap` 引用缓存；边界内部仅消费强类型 `ToolCallView`。
2. **显式 7 态领域模型（`ToolCallView`）**：用统一 `ToolCallView` 替代 `NormalToolResponse`、`McpToolResponse` 与 `McpToolResponseStatus`，携带正交 `ToolCallIdentity`（`wireName` 绝不被 `canonical` 覆写）、一等公民 `canonical?: CanonicalToolCall`、统一归一化输出 `NormalizedToolOutput`（收口单一 `CallToolResult` / `cherry-media://tool-result/` / 错误提取器与统一 `textBudget` 预算），以及显式 7 态判别联合 `ToolExecutionState`：
   - `streaming-input` | `running` | `awaiting-approval` | `done` | `error` | `denied` | `aborted`
   - 同时让 `MessagePartsRenderer`/`ToolBlockGroup` 与 `PermissionRequestComposer` 直接消费 `ToolCallView`，消除 `findToolPartByCallId` 线性审批回查与 `newMessage.ts` 中的僵尸字段。
3. **单一 O(1) 纯数据路由与 `Header` / 懒挂载 `Body` 组件契约**：用编译为 `custom` -> 领域服务器工具 -> `canonical`（优先于通用 MCP 兜底）-> `builtin` -> `mcpFallback` -> `genericFallback` 的单一 `ToolPresenterRegistry` 取代五层瀑布路由与双注册表；将工具展示拆为轻量 `Header` 与仅展开后挂载的 `Body` React 组件，统一包裹在基于 `MessageDisclosure`（默认 `lazy={true}` + `deferMount`、持久化 `disclosureKey`、`expandInCapture`、单层滚动容器、统一状态与错误展示）的唯一外壳 `ToolRowFrame`，以及收口独立卡片的 `ResultCard`。
4. **热路径状态域隔离与增量树保真**：
   - 通过 `isFilteredSlice` 标记，使未拆分时间线行跳过 `filterProjectionRow` 直通 `sourceRow`，恢复 32 叉 `ProjectionRowLayout` 的 O(log N) 结构共享。
   - 从 `MessageListDataContext`/`MessageListActionsContext` 拆出 `MessageListTopicIdContext` 与 `MessageListToolFlowActiveContext`，用 ref 稳定 action 回调，将 `disclosures` 订阅限制在 `user` 消息，清理 `MessageMcpTool` 中已废弃的 `useToolApproval` 服务器订阅，线性化 `mergePaths`，并将 `React.lazy` 从被 barrel 击穿的 `tools/agent/index.ts` 下沉至重型叶子 `Body` 组件。

### 堆叠 PR 实施顺序

- **Layer 0（`spec/tool-render-unification`）**：本 Proposed Spec 三件套。
- **Layer 1（`perf/tool-render-hemostasis`）**：`uiParts.ts` `WeakMap` 缓存、内联结果谓词 `toolName` 快筛、未拆分行跳过 `filterProjectionRow`、`AgentToolDisclosure` 默认 `lazy={true}`、热 Context 隔离（`MessageListTopicIdContext`、`MessageListToolFlowActiveContext`、稳定 action refs、局部 `disclosures`、提升常量、移除 `MessageMcpTool` 中的 `useToolApproval` 订阅），以及立即清理 `McpConfig`、`newMessage.ts` 僵尸字段、`SimpleFieldInputTool` 和 `ToolRenderer`。
- **Layer 2（`feat/tool-call-view-and-frame`）**：引入 `ToolCallView`、`projectToolCall`、`normalizeToolOutput`、`textBudget`、`ToolPresenterRegistry` 与 `ToolRowFrame`；迁移 `MessagePartsRenderer`、`ToolBlockGroup`、`toolGroupDigest`、`SubtasksSection`、`useToolResponsePreview` 与 `PermissionRequestComposer` 到 `ToolCallView`，并建立 7 态契约测试护栏。
- **Layer 3（`refactor/tool-presenters-and-legacy-removal`）**：将核心与领域叶子工具迁移为直接消费 `CanonicalToolCall` 的 `Header` + 懒挂载 `Body` 组件；合并 `WebSearch`、收口 `Generic`/`Unknown`/`MCP` 与 `ResultCard`、修复 `Grep`/`Glob` Windows 路径与行号跳转及统一大载荷截断；删除 `mcpTool.ts`、`tool.ts`、`buildToolResponseFromPart`、`AgentToolDisclosure`、`ToolDisclosure`、`MessageTool`、`chooseTool`、`MessageTools`、`useToolApproval`、`SearchTool` 和 `agent/WebSearchTool`。
- **Layer 4（`perf/tool-digest-and-memo-boundaries`）**：线性化 `mergePaths`，稳定 `ToolBlockGroup`/`MessageProcessGroup`/`ToolHeader` memo 边界，拆干净 `tools/agent/index.ts` barrel，补充静态边界导入守卫并将本 Note 迁移至 `implemented/`。

## Alternatives considered

- **继续在 `NormalToolResponse` / `McpToolResponse` 上增加判空守卫与 `memo` 包装**：被拒绝，因为保留 v1 逆向适配必然继续引发状态压扁 Bug、`findToolPartByCallId` 线性回查、伪造 `McpTool.inputSchema` 以及依赖手写 `key` 强刷的 Hooks 补丁。
- **只重做 `AgentToolCallCard` 而保留非 Agent 渲染器（`MessageMcpTool`、`MessageWebSearch`、`MessageMetaTool`、`PermissionRequestComposer`）不动**：被拒绝，因为 7 态审批/拒绝/错误缺陷、无缓存 Zod 解析和订阅风暴横跨所有工具家族及审批输入预览链路。
- **在单个大 PR 中一次性重写全部 36 个文件**：被拒绝，因为将性能止血、领域模型/外壳统一、叶子组件拆分与 Digest/分包收尾拆成堆叠 PR，每一层都可以独立审查、独立验证和安全回滚。

## Acceptance criteria

- AC1 — 单次边界解析：`readCherryMeta`、`readCherryCallMeta` 与 `projectToolCall` 基于对象引用缓存结果，同一 `ToolUIPart` 在单次 layout+render 周期内最多解析 1 次，且内联结果谓词在构造投影前按工具名快速拒止非目标工具 (verification: unit)
- AC2 — 增量树结构保真：未拆分的 assistant 时间线行在连续追加 100 个 part 期间直接消费 `sourceRow`，`filterProjectionRow` 调用次数为 0 (verification: unit)
- AC3 — 折叠态懒挂载：折叠的工具行在展开前不挂载 `Body` 子树（`CodeViewer`、`AgentFileDiffView`、`TerminalOutput`、`ToolAudioBlock` 或预览 IPC 链接） (verification: renderer)
- AC4 — 隔离消息列表订阅：切换右侧栏活动流选中态或更新 `MessageListDataContext` 中的流式元数据时，不触发无关工具卡或 `useOptionalMessageListTopicId` 消费方重渲染；assistant 消息不订阅完整 `disclosures` 映射 (verification: renderer)
- AC5 — 完整 7 态工具行为一致：所有已注册工具家族在 `awaiting-approval` 态隐藏，在 `denied`/`aborted`/`error` 态绝不渲染加载动画，且 `output-error` 与 `isError: true` 均显式呈现错误状态或错误信息 (verification: renderer)
- AC6 — 单一 O(1) 纯数据路由：`canonicalTool` 优先于通用 MCP 兜底，任意来源的 `web_search` 路由至同一 presenter，`navigate` 仅保留唯一路由归属，且可渲染性检查不分配任何 React 元素 (verification: unit)
- AC7 — 审批输入预览统一模型：`PermissionRequestComposer` 与 `permissionRequestComposerRequest` 直接消费 `ToolCallView`，移除 `NormalToolResponse`/`McpToolResponse` 及手动 `key` 重挂载补丁 (verification: renderer)
- AC8 — `Header` + 懒挂载 `Body` 组件化：核心与领域工具均拆为正规 React 组件对并直接消费 `CanonicalToolCall` 字段（恢复 `offset`/`limit`/`path`/`taskId`/`replaceAll` 等），消除条件调用 Hook 的工厂函数风险 (verification: renderer)
- AC9 — 旧壳清理与大载荷安全：彻底删除 `src/renderer/types/mcpTool.ts`、`src/renderer/types/tool.ts`、`buildToolResponseFromPart`、`AgentToolDisclosure`、`ToolDisclosure`、`MessageTool`、`chooseTool`、`useToolApproval`、`SearchTool`、`agent/WebSearchTool` 与 `SimpleFieldInputTool`；200 KiB 载荷受统一文本/列表预算约束；`Grep`/`Glob` 支持 Windows 路径与行号跳转 (verification: renderer + Electron)
- AC10 — O(N) Digest、Memo 边界、懒加载分块与静态边界守卫：`mergePaths` 在线性折叠期间为 O(N)，`tools/presenters/**` 禁止直接导入 `readCherryCallMeta` 或 `CallToolResultSchema`，重型 diff/代码查看器保持独立懒加载分块而非被工具分发 barrel 吞并 (verification: unit + docs gate)

## Risks

- **默认懒挂载对现有测试或截图导出的影响**：将 `AgentToolDisclosure` 默认改为懒挂载后，期望检查详情区 DOM 的测试需先触发展开，截图导出也需按需透传 `expandInCapture`。
- **中间层过渡期的共存复杂度**：在 Layer 2–3 过渡期间，尚未拆完的领域工具需通过薄适配属性平滑接入，避免把 `buildToolResponseFromPart` 重新引回热路径。
- **大载荷流式参数与路径解析边界**：对 `partialArguments` 截断及 `Grep`/`Glob` 列表分页时，必须保持截断提示准确并保证 POSIX 与 Windows 路径点击打开及行号跳转正确无误。
- **时间线行拆分判断的正确性**：在未设置 `isFilteredSlice` 时跳过 `filterProjectionRow`，前提是 `projectAgentTimeline` 为每个实际承载子集或非内容切片的行都准确标出 `isFilteredSlice: true`。
