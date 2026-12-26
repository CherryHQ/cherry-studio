# Agent Note: 让 Pi Durable 模型知道用户的本地日期

Status: implemented

[English](2026-12-17-pi-durable-local-date.md) | 中文

## 问题

Pi Durable 不向模型发送当前日期。一个“每小时科技新闻”定时运行搜索当天新闻，把恰好一年前的发布当成新消息报告。打包的 Claude Code CLI 会自己附上 UTC 日期，Pi Durable 什么都没有。

## 决定

`buildDurablePrompt` 在 `plugin_context` 之后加一个 `current_date` 提示词段，内容是本地日期、星期、IANA 时区和 UTC 偏移，不含时刻。隔离的子智能体也保留这一段。pi-durable 每次请求前渲染各段，只记录有变化的段。全新、清除、分叉或压缩后的上下文在完整基线里拿到日期。进行中的对话在本地日期变化时收到只含这一段的补丁。提示词预览把这一段显示为只读的“当前日期”块。

## 考虑过的替代方案

- 在每轮用户消息前加一行日期。每轮都有时间会让模型主动提起时间。前缀还让运行时认不出 `/goal`，判断上下文是否重置也要从上一条消息读取压缩和清除的 part（#27564）。
- 只在首轮和本地日期变化时加一行日期，依据上一条消息的 `created_at` 判断。这仍与用户文本耦合，也仍需判断上下文重置，而 harness 本来就会比较各段差异。
- 同时给日期和时刻。每次请求都变的值会让系统提示词每轮重写，提示缓存失效。
- 给 Claude Code 也加同样的段。它的 CLI 已经附上 UTC 日期和日期变化提示，所以本次不改它。

## 影响

多数服务商不接受对话中途的系统消息，pi-ai 会把日期补丁并入开头的系统提示词。每个对话因此每天最多重建一次提示缓存。在本地零点到 UTC 日期变化之间，Pi Durable 和 Claude Code 看到的日期可能不同。日期按请求时主进程的时区计算。

## 验证

- Regression — `durablePromptPreview.test.ts` “shows the user's local date, not the UTC date”：发现亚洲/上海 00:01 时缺少日期或给出 UTC 日期；格式化改用 UTC 取值时该测试失败。
- Regression — `durableDesktop.test.ts` “builds an isolated childAgentConfig with only workspace context, cwd and the date”：发现根智能体或子智能体丢失这一段。
- Regression — `PiDurableRuntimeConnection.native.test.ts` “patches only plugin_context when transitioning between absent and present without rewriting other sections”：发现后续轮次重发未变化的段，包括日期段。

在开发实例中，Pi Durable 搭配 DeepSeek V4.1 Flash，新对话不用工具答出“2026-12-17，星期四”，随后的无关回答没有提到日期。日期变化的补丁没有实测观察到。
