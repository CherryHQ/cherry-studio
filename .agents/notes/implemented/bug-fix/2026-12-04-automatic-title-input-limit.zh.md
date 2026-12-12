# Agent Note: 限制自动标题请求的输入

Status: implemented

[English](2026-12-04-automatic-title-input-limit.md) | 中文

## 问题

Chat 和 Work 的自动命名会发送完整的首轮对话来生成简短标题。粘贴长文档或收到长回复会增大标题请求。见 [#26400](https://github.com/CherryHQ/cherry-studio/issues/26400)。

## 决策

序列化自动标题请求时，沿用笔记命名的预算，把每条消息的正文限制在 2,000 个 UTF-16 代码单元以内。保留完整的代理对、消息角色和附件名。

## 考虑过的替代方案

按 token 限制需要依赖标题模型及其分词器。让首轮对话共享一个额度，则可能让第一条长消息占满全部输入空间。

## 影响

标题模型看到每条消息的开头。对话内容与保存的附件数据保持完整。

## 验证

- 回归 — `TopicNamingService.test.ts` 捕获 Chat 和 Work 的自动标题请求，检查正文上限、emoji 边界和 Chat 附件名。
