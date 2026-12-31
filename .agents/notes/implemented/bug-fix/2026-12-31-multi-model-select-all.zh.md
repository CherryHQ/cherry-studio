# Agent Note: 全选所有可勾选的模型回答

Status: implemented

[English](2026-12-31-multi-model-select-all.md) | 中文

## Problem

全选原来按上下文活动分支判断回答是否可见。并排展示时会漏掉可勾选的回答，在折叠组里切换浏览其他模型后还可能选中隐藏的回答。

## Decision

选择控制器与消息列表共用分组、实际布局和折叠回答的选择规则。只要保存的上下文分支仍与当前分支一致，折叠组就选中用户正在浏览的回答。其他布局选中所有可勾选的回答。

## Alternatives considered

选中所有同组回答会包含隐藏的回答。读取已挂载的复选框会漏掉虚拟列表中未挂载的消息。

## Consequences

选中数量和批量操作范围与逐个手动勾选一致。改变勾选状态不会改变会话上下文。

## Verification

- Regression — `useMessageSelectionController.test.tsx` 验证选中的消息 ID、取消勾选一条回答后的部分选中状态，以及混合布局下折叠组中正在浏览的回答。
