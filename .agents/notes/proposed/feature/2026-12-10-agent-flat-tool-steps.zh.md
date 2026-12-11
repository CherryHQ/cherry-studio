# Agent Note: Agent 会话的扁平工具步骤时间线

Status: proposed

[English](2026-12-10-agent-flat-tool-steps.md) | 中文

## Problem

Agent 的一轮回复会执行大量工具调用和思考。共享消息渲染器把它们显示为嵌套、可各自折叠的工具分组，每行是带边框的卡片；思考块使用独立的折叠样式；子代理调用被抽到底部的单独列表；回复结束后所有中间叙述和分组仍然铺在屏幕上。长的 Agent 回复难以浏览，最终回答被埋在大段过程 UI 之下。

## Proposal

- 在 `MessageRenderConfig` 中新增 `flatToolSteps` 展示开关，只由 Agent 消息列表 adapter 开启；Home 聊天等其他界面保持现有的嵌套分组，共享组件读取该开关而不是页面模式布尔值。
- 开关开启时，每个过程分组渲染为一条扁平时间线：不再有嵌套子分组和同类折叠；每个工具调用和思考块都是一行 22px 的 `[状态标记] [标签] [可选品牌 logo] · [弱化的单行摘要]`，挂在带边框方形折叠按钮下方的左侧导轨上。点击某行仍然展开它原有的详情面板。
- 终端命令显示为 `终端命令 已运行|运行中 [logo] · [意图/描述 · ]<原始命令>`，并为 `git`、`gh`、`pnpm`、`npm`/`npx`、`node` 显示品牌 logo；其他工具行也在同一行内联显示模型提供的 `intent`，不再在行上方拆出独立段落；思考显示为 `已思考|思考中 · <预览>`。
- Agent/Task 子代理调用按时间顺序内联在时间线中，点击仍然打开右侧 Flow。
- 执行中的分组可以折叠；即使关闭了思考自动折叠，结束的分组也默认折叠；展开时各行依次淡入。
- 一轮回复结束后，最终回答之前的所有内容折叠到一个 `用时 <时长>` 标题下。
- 运行期间，底部保留一个 3×3 点阵动画和当前活动的状态条。

## Alternatives considered

- **只重新设计嵌套分组的样式：**仍然保留双层折叠（分组，再到子分组），长回复依旧难以浏览。
- **专门的 `ProcessTimelineRow` 组件：**各行已经通过该开关共享同一套样式；新组件只增加一层间接，效果不变。
- **同样应用到 Home 聊天：**Home 的回复较短，很少嵌套；改动它会扩大评审范围，收益不明确。

## Acceptance criteria

- AC1 — 在 Agent 会话中，工具调用和思考直接渲染为单行时间线条目，没有嵌套子分组，而 Home 聊天保留嵌套分组（verification: renderer）
- AC2 — 终端命令行显示 `终端命令 已运行|运行中`、在存在时内联显示 `intent` 或 `description`、以原始命令作为摘要，并显示 `git`、`gh`、`pnpm`、`npm`/`npx` 或 `node` 的品牌 logo，其他扁平工具行也在同一行内联显示 `intent` 而不是放在行上方（verification: unit, renderer, Electron）
- AC3 — Agent/Task 子代理调用按时间顺序内联显示，而不是移到底部的单独列表（verification: renderer）
- AC4 — 即使关闭了思考自动折叠，结束的过程分组也默认折叠，展开时各行依次淡入（verification: renderer, Electron）
- AC5 — 一轮回复结束后，最终回答之前的所有内容折叠在一个 `用时 <时长>` 标题下，展开后显示中间叙述（verification: renderer, Electron）
- AC6 — 运行期间，回复底部保留一个点阵状态条（verification: Electron）

## Risks

- 默认隐藏中间叙述可能让把它当作回答一部分的用户感到意外；点击一次即可恢复。
- 逐行出现的动画依赖 Chromium 的 `animate-in` 工具类，在减少动态效果设置下会关闭。
- 品牌 logo 是内联 SVG；无法识别的程序不显示 logo，而不是显示通用图标。
