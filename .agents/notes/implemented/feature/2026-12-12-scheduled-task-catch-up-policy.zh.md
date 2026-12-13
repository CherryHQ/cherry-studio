# Agent Note: 按任务补跑错过的定时运行

Status: implemented

[English](2026-12-12-scheduled-task-catch-up-policy.md) | 中文

## Problem

所有智能体任务都曾以 `catchUpPolicy: { kind: 'skip-missed' }` 保存。应用关闭或电脑睡眠期间到期的 cron 或 interval 触发会被无提示地丢弃，因此笔记本 07:30 才唤醒时，07:00 的每日简报当天不会运行。任务层已经实现 `after-startup`，`trash.purge` 也在使用，但任何任务入口都无法选择它。#18684 修复 interval 饥饿问题时，有意把补跑作为单独的可选决策留给 #18607。

## Decision

补跑是按任务显式开启、默认保持原有行为的选项。任务表单提供“补跑错过的任务”开关和以分钟为单位的延迟。开启时任务以 `{ kind: 'after-startup', minutes }` 保存，关闭时以 `skip-missed` 保存。`ai.agent.task.create` 命令接受可选的 `catchUpPolicy`，编辑补丁可以修改它，任务读模型返回它以便表单显示已保存的值。现有记录以及通过其他入口创建的任务保持 `skip-missed`。

启动时的补跑扫描及其单次补跑入队逻辑保持不变。无论错过多少次触发，一次启动最多产生一次补跑，并按所选分钟数延迟，便于错开多个任务。一次性触发不会被扫描判定为逾期，因此不显示该字段。

## Alternatives considered

全局设置会让高成本摘要和低成本提醒只能采用同一策略，也无法错开共享本地模型的任务。把默认值改为 `after-startup` 会让现有用户遇到意外运行，这正是 #18684 拒绝的结果。补跑每一次错过的触发会在离开一周后集中触发大量 LLM 调用。在运行历史中显示被跳过的触发有价值，但相互独立，留待后续处理。

## Consequences

补跑在 JobManager 启动后 60 秒的静默窗口之后再加上所选延迟才开始，因此开关说明只承诺启动后运行，不承诺具体时间。如果应用在下一次计划时间前不久启动，补跑与下一次自然触发可能相隔很近。补跑使用任务当前的提示词和工作区，而不是错过时的值。补跑仍依赖应用启动；电脑一直关机时不会产生运行。

## Verification

- AC1 — `AgentJobsService.test.ts`：未指定策略创建的任务以 `skip-missed` 保存并返回。
- AC2 — `AgentJobsService.test.ts`：`after-startup` 策略在创建和编辑时保存并返回，不重新布置定时器，也不改写任务输入模板。
- AC3 — `AgentJobsService.test.ts`：以 `after-startup` 保存的逾期任务产生一次按其分钟数延迟的补跑入队；在隔离的 Electron 配置中，应用关闭期间错过的任务在重新启动后运行一次，而 `skip-missed` 任务没有运行。
- AC4 — `scheduleForm.test.ts` 和 `AgentTasksPage.test.tsx`：表单往返保持已保存的策略，编辑补丁只发送变化的策略，清空的延迟保存为零分钟。
- AC5 — `pnpm i18n:check`：所有渲染进程语言包都包含新增文案。
