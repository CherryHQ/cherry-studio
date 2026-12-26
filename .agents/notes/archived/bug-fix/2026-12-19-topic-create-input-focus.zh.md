# Agent Note: 编辑时的新建话题快捷键

Status: implemented

[English](2026-12-19-topic-create-input-focus.md) | 中文

## 问题

打字时按下 `Ctrl+N` 或 `Cmd+N` 可能切换到空话题，导致当前对话和未发送的草稿从视野中消失。

## 决策

给 `topic.create` 的键位绑定加上 `!input.focused`。聊天和智能体页面的默认快捷键与自定义快捷键遵循相同的焦点规则。新建话题按钮仍然可用。

## 考虑过的替代方案

检查草稿内容会允许快捷键在空编辑器中切换话题，还需要各个输入组件自行判断哪些内容算作草稿。

## 影响

空编辑器自动获得焦点后也会阻止该快捷键。再次使用前，需要先将焦点移出编辑器。

## 验证

- Regression — `keybindings.test.ts` 检查三个平台的默认和自定义快捷键。`CommandProvider.test.tsx` 检查草稿内容、按键事件是否被取消，以及焦点移到按钮后命令能否触发。
