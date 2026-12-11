# Agent Note: Agent 会话的扁平工具步骤时间线

Status: implemented

[English](2026-12-10-agent-flat-tool-steps.md) | 中文

## Problem

Agent 的一轮回复会执行大量工具调用和思考。共享消息渲染器曾把它们显示为嵌套、可各自折叠的工具分组，每行是带边框的卡片；思考块使用独立的折叠样式；子代理调用被抽到底部的单独列表；回复结束后所有中间叙述和分组仍然铺在屏幕上。长的 Agent 回复难以浏览，最终回答被埋在大段过程 UI 之下。

## Decision

- `MessageRenderConfig.flatToolSteps`（`src/renderer/components/chat/messages/types.ts`）是一个展示开关，只由 `agentMessageListAdapter.tsx` 开启；右侧子代理 Flow 通过展开 Agent 配置继承它。Home 聊天保持 `false` 和嵌套分组，共享组件读取该开关而不是页面模式布尔值。
- 开关开启时，`MessagePartsRenderer.tsx` 在投影条目路径（`renderNestedHistory`）和 addressed 布局路径（`AddressedHistoryRun`）上都直接渲染为行：没有嵌套 `ToolBlockGroup`，没有同类折叠。每行高 22px：`ToolStepStatusIcon`（完成、运行中、等待、失败、取消）、前景色标签、可选品牌 logo、`·` 以及弱化的单行摘要。各行挂在 `MessageProcessGroup.tsx` 中带边框方形折叠按钮下方的左侧导轨上；点击某行仍然展开原有的详情面板。
- `ToolHeader.tsx` 保留来自 `getReadableToolActivity` 的可读语义活动标签作为前景色标签（如 `查看 远程仓库信息`、`切换 项目版本`，运行中为 `正在查看 …`），以原始命令作为弱化摘要，并跳过开头的 `cd` 片段和环境变量赋值，根据第一个程序解析品牌 logo（`getCommandKindIcon`）：Git、GitHub CLI、pnpm、npm/npx 和 Node 的图形位于 `tools/shared/CommandBrandIcons.tsx`。`getFlatToolIntent` 在 `ToolHeader.tsx` 和 `MessageMcpTool.tsx` 中将模型提供的 `intent`（shell 命令在与原始命令不同时回退到 `description`）以 `text-foreground` 优先级内联在同一行中，原始命令/描述通过 `flex-1` 优先截断，同时 `ToolBlockGroupRow` 在扁平模式下抑制行上方的独立 `<p data-testid="tool-intent">` 段落。在扁平行中，`AgentToolCallCard.tsx` 只在出错时保留状态文字，其 tooltip 带有错误信息。
- `MessageProcessGroup.tsx` 通过 `formatFlatProcessSummary` 在完成的扁平分组标题后附带最多 3 项去重后的语义工具活动（`执行工具 N 次 · <活动摘要>`），并让 `ActiveProcessHeader` 在运行中显示当前工具的语义活动；`ToolBlockGroupHeaderContent` 对超长分组摘要做截断省略。
- `ThinkingBlock.tsx` 将 `已思考|思考中 · <预览>` 渲染为时间线中的一行，使用同样的状态标记且没有箭头。
- Agent/Task 子代理调用在两条渲染路径上都保持时间顺序；其行仍然打开右侧 Flow。
- 执行中的分组可以折叠且默认展开；结束的分组默认折叠，并忽略思考自动折叠偏好。展开分组时各行短暂依次出现（`animate-in`，间隔 30ms，最多 12 行），只在用户切换时触发，在减少动态效果设置下关闭。
- 一轮回复和流都结束后，`TurnHistoryDisclosure` 把最终回答之前的过程步骤和中间叙述折叠到 `用时 <时长>` 下；时长不含等待审批的时间，最后一个分组不再重复显示，且生成的回答内容（如 `render_ui` 结果和其他内联值块）、投影出的最终回答（含位于尾部思考之前的情况）以及终态错误在折叠区外保持可见并持续挂载。
- 运行期间，`PlaceholderBlock.tsx` 停留在回复底部，显示 3×3 点阵加载动画，工具运行时显示该工具的可读活动。
- 新文案位于每个 renderer 语言文件的 `message.tools.flat.*` 下。

## Alternatives considered

- **只重新设计嵌套分组的样式：**仍然保留双层折叠（分组，再到子分组），长回复依旧难以浏览。
- **专门的 `ProcessTimelineRow` 组件：**各行已经通过该开关共享同一套样式；新组件只增加一层间接，效果不变。
- **同样应用到 Home 聊天：**Home 的回复较短，很少嵌套；改动它会扩大评审范围，收益不明确。
- **为每个命令显示灰色的类型图标（搜索、文件、包）：**无色图标和品牌图标混在一起显得杂乱；只有能识别的程序才显示 logo。

## Consequences

- 已结束的 Agent 回复中的中间叙述在用户打开 `用时 <时长>` 之前是隐藏的；用户手动切换过的分组通过 `useMessageDisclosureState` 保留状态。
- `ToolBlockGroup`、底部子任务列表和思考块箭头仍是 Home 的行为；去掉该开关即可恢复之前的 Agent 布局。
- 品牌列表以外的程序不显示 logo，其他工具类型保留现有的语义标签。
- 针对具体工具的状态条文案已实现，但没有在实际工具运行期间观察到；实时检查只看到了思考阶段的文案。

## Verification

- AC1 — `MessagePartsRenderer.test.tsx` 的 "lists flat tool steps as direct rows instead of a nested group"，以及默认配置下未改动的嵌套分组测试，加上 Agent 回复改动前后的 Electron 截图。
- AC2 — `ToolHeader.test.tsx` 覆盖 `cd`/带引号环境变量/路径/管道的品牌映射、`getFlatToolIntent`、可读 Bash 语义活动（`View code host info` / `Viewing code host info`）以及内联 `intent`/`description` 渲染；`MessageProcessGroup.test.tsx` 覆盖 `formatFlatProcessSummary` 去重、语言分隔符、3 项上限和扁平分组标题渲染；`ToolBlockGroup.test.tsx` 验证扁平模式下抑制独立 `<p data-testid="tool-intent">` 段落并对齐子任务状态图标；`MessageMcpTool.test.tsx` 与 `SessionSendTool.test.tsx` 验证内联意图；`MessagePartsRenderer.test.tsx` 验证运行中分组头部显示 Bash 实时语义活动；Electron 截图显示 `执行工具 3 次 · 查看 远程仓库信息、查看 运行环境` 以及带语义标签、CLI logo、内联意图的单行条目。
- AC3 — `MessagePartsRenderer.test.tsx` 的 "keeps flat-step subagents inline in timeline order"。
- AC4 — `MessagePartsRenderer.test.tsx` 的 "folds finished flat steps even when thinking auto-collapse is disabled"；`MessageProcessGroup.test.tsx` 验证 `motion-safe` 减少动态效果开关；展开过程中的 Electron 透明度采样从前几行依次读到 0.22 → 0.01 → 0，80ms 后所有行均为 1.00。
- AC5 — `MessagePartsRenderer.test.tsx` 验证 `用时 <时长>` 回合折叠、将 `render_ui`、尾部思考前的最终回答及终态 `Error` 标题保留在折叠区外并保持挂载，`MessageListSearch.test.tsx` 验证页面搜索自动展开折叠旁白；Electron 截图显示 `用时 21 秒` 折叠与展开对照。
- AC6 — `MessagePartsRenderer.test.tsx` 验证 addressed 路径下底部状态栏显示 Bash 实时语义活动；实时 Electron 截图显示运行时间线下方点阵状态条（`仔细查看 远程仓库信息`）。
