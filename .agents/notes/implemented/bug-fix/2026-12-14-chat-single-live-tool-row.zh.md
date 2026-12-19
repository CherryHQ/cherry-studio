# Agent Note: Chat 回复调用工具时只留一行实时进度

Status: implemented

[English](2026-12-14-chat-single-live-tool-row.md) | 中文

## Problem

一条正在调用工具的 Chat 回复会把同一个进度行渲染两遍，上下一共两行：上面是 `MessageProcessGroup` 的 `ActiveProcessHeader`（图标、当前步骤、已用时间），下面是 `renderNestedHistory` 产出的嵌套 `ToolBlockGroup` header（同样的图标与标题，没有耗时）。两行里只有下面那行可点击，而且要用户自己发现。

这个结构比 #26892 更早；#26892 让上面那行显示当前运行工具的图标与语义标题，于是两行看起来一模一样，而同一次改动只在「实时步骤默认展开」的场景跳过嵌套 header。`renderNestedHistory` 用 `skipNestedToolGroup = toolProcessCount === 1 && (!isLiveNested || nestedDefaultExpanded)` 跳行，Chat 的 `expandLiveToolSteps` 是 `false`，所以每个单工具实时回合都会留下嵌套那行。只把嵌套行藏掉也不行——它是打开实时步骤的唯一入口，因为上面那行原本是不可交互的普通 `div`。

## Decision

单个工具 process 组只保留一行，且这一行就是该组自己的 disclosure。

`renderNestedHistory` 在 `toolProcessCount === 1` 时不再渲染嵌套 header，实时与已完成历史一致。`MessageProcessGroup` 的 active 分支改成与 completed 分支同构的 Radix `Accordion`：原 header 内容成为 trigger，内容经 `CompletedProcessContent` 渲染，收起动画期间不会看到 `null`；disclosure key 按 phase 区分（`live-process[:groupId]` 与 `completed-process[:groupId]`），展开实时行不会改变已完成历史的初始折叠。默认展开由调用方决定：`ActiveMessageProcess` 传 `expandLiveToolGroups` 或「用户保持推理可见」，`AddressedProcessHistory` 传 `expandLiveToolGroups`；纯 reasoning 组（没有工具项）仍然默认展开，因为它没有嵌套 header 可重复。chevron 只在该行 hover 或聚焦时出现，与 `ToolBlockGroup` 一致，因此默认展开的 Agent 回合观感不变。

## Alternatives considered

- 用 CSS 藏掉嵌套行。重复 header 仍在 DOM 与无障碍树里，等于被读两次。
- 只留嵌套那行，把耗时下沉到 `ToolBlockGroup`。这需要把「是否渲染嵌套 header」的判定（依赖外层 process item 的工具项）提升到外层组，而且当同一个 process item 含多个工具项时外层与最后一行的图标文本仍然重复。
- 回退 #26892 的 header 改动，让两行文字不同。重复仍然存在。
- 给 Chat 打开 `expandLiveToolSteps`。步骤会默认展开，与报告的期望相反，还会改动已存偏好。
- 两行都留、只在 hover 或窄屏时隐藏其中一行。重复是契约问题，不是空间问题。

## Consequences

已完成历史、推理同步、`expandToolSteps`/`expandLiveToolSteps` 取值、多组回合的嵌套组都没有变化；Agent 会话仍是一行且默认展开。实时行现在响应点击，因为 trigger 是 button，点击会拿到焦点，既有的 focus pin（`canComplete && !hasFocus`）在这段时间内会把它当作「用户正在交互」。`flattenSingleExploreFold` 在一个窄场景下收窄：当某个 process item 只有一个可见 entry、同时还含其它 nested item 时，单个 Explore fold 现在保留而不是被摊平，与 Agent 会话原本的行为一致。

## Verification

- 回归 — `src/renderer/components/chat/messages/blocks/__tests__/MessagePartsRenderer.test.tsx` 覆盖运行中的 Chat 工具：没有 `child-tool-group`、只有一行 live、默认折叠、连续两次点击分别展开与收起。同一用例在修复前的源码上失败，嵌套组仍然挂载。
- 回归 — 同文件保留 Agent 会话覆盖：一行 live、默认展开、无嵌套组；settled 工具、web search、终端布局与 steer 用例改到 live 行上。
- 回归 — `MessageProcessGroup.test.tsx` 覆盖 active disclosure 契约：默认折叠、内容仅在打开时挂载、`defaultExpanded` 决定初始展开。
- 手动 — 用 Playwright 起真实 Electron，播种一条带运行中 `dynamic-tool` 的待完成 Chat 回复。修复前：两行，`child-tool-group` 计数 1；修复后：一行显示 `Processing... · 3s`，`child-tool-group` 计数 0，点击一次展开、再点收起。
