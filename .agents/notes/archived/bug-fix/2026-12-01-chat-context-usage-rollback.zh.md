# Agent Note: 恢复普通聊天按回复用量显示上下文占用

Status: implemented

[English](2026-12-01-chat-context-usage-rollback.md) | 中文

## 问题

[按请求估算的方案](2026-11-28-chat-context-request-footprint.md)对所有持久聊天使用 `tokenx`。[Issue #26071](https://github.com/CherryHQ/cherry-studio/issues/26071) 报告了升级后读数大幅上涨。对合成文本的对照也显示，`tokenx` 给出的中文说明和 JSON 工具输出计数远高于 DeepSeek V4.1 Flash tokenizer。

## 决策

恢复 #25634 之前的桌面端行为。聊天输入框读取当前助手回复保存的上下文计数。发送前的压缩重新以上一条可用计数为起点，工具循环内的压缩和滑动窗口恢复原先的规则。保留已发布的 `ai-core` 可选参数供外部调用。

## 考虑过的替代方案

按模型选择 tokenizer 可以保留按请求估算的方案。再次替换默认计数之前，需要对各支持模型和端点的实际请求进行验证。

## 影响

当前回复缺少已保存计数时，输入框暂时隐藏占用读数，直到新的回复提供计数。供应商如果汇总服务端工具多轮推理的用量，仍可能抬高占用读数并提前触发压缩。

## 验证

- Regression — 使用本地模拟供应商的 Electron 验证新回复完成后输入框读取保存的步骤用量，并验证重新打开缺少已保存计数的历史时输入框隐藏占用读数。
