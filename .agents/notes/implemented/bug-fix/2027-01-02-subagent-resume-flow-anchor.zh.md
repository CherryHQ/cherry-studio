# Agent Note: 将续跑的子智能体流程统一到其派生锚点

Status: implemented

[English](2027-01-02-subagent-resume-flow-anchor.md) | 中文

## Problem

主智能体通过 Claude Code 的 `SendMessage` 续跑子智能体时，仍指向同一个原生子任务，但带有新的工具调用 id 和 SDK `run_id`。子会话归档仍以派生时的工具调用为键，而任务事件流丢失了 `run_id`。点击续跑调用会查找未知的工具调用，只显示续跑回执；`applyAgentTaskEvent` 也保留了终态并覆盖了派生锚点，导致概览面板仍显示已完成，其入口也打开错误的视图。

## Decision

将 SDK `run_id` 作为 `runId` 传递到任务事件。主进程任务事件缓存拒绝指向更早 run 的帧；渲染进程任务状态将更新的 run 或变化的触发调用视为重新打开，并保留首次看到的派生锚点。打开流程标签前，各入口通过派生与续跑工具片段、子智能体标识以及任务事件，将续跑调用解析到派生锚点。`SubagentStatusContext` 不让续跑调用进入派生链接，并允许派生任务事件补全会话链接。概览、后台任务、卡片和嵌套流程都传入任务 id 并规范化流程目标；标签同时匹配派生锚点或任务 id。

## Alternatives considered

- 继续以续跑调用作为流程标签键并增加子会话归档别名：过期任务事件仍会污染状态和链接归属，且历史会话没有续跑链接。
- 改写已存储的工具调用 id 或消息片段来合并多次 run：这会改写历史片段，并掩盖每次精确的子会话运行。
- 只在点击组件内解析：嵌套流程和恢复后的流程仍需要共享的锚点与状态约定。

## Consequences

续跑内容追加到同一子会话视图末尾，状态反映最新一次 run；没有 `runId` 的历史会话中，新出现的触发调用 id 也会重新打开已完成任务。`runId` 在持久化的 UI 片段数据中是可选的，已有记录仍然有效；run 的顺序依赖运行时归属模块已经使用的单调递增 SDK run id。续跑卡片保留自己的触发身份，流程链接指向派生锚点，同时也按任务 id 匹配。

## Verification

- Regression — `pnpm test:renderer src/renderer/pages/agents/components/AgentRightPane/__tests__/agentRightPaneProjection.test.ts src/renderer/pages/agents/components/AgentRightPane/__tests__/AgentRightPane.test.tsx src/renderer/components/chat/messages/tools/__tests__/AgentToolRenderer.test.tsx src/renderer/components/chat/messages/tools/agent/__tests__/AgentExecutionTimeline.test.tsx src/renderer/pages/agents/components/__tests__/AgentSessionBackgroundTasks.test.tsx` 覆盖续跑重新打开与过期帧防护、锚点解析、统一流程标题与状态，以及续跑/派生链接保留。
- Regression — `pnpm test:main src/main/ai/runtime/claudeCode/__tests__/ClaudeRuntimeState.test.ts src/main/ai/agentSession/__tests__/AgentSessionRuntimeService.test.ts src/main/data/services/__tests__/AgentChildArchive.test.ts` 覆盖 runId 映射、旧于当前 run 的任务事件缓存防护，以及续跑后的子会话归档仍以派生工具调用为键。
- Regression — 使用独立 profile 和夹具数据库的隔离 Electron 回放覆盖三种子智能体续跑夹具（无 runId 历史、进行中 runId、已完成）。概览、续跑卡片和派生行入口都打开同一个流程标签，显示包含追加续跑内容的完整子会话，不再出现只有续跑回执的视图。基线回放显示只有续跑回执以及过期的已完成概览状态。后台任务入口的连接由渲染进程测试覆盖。
