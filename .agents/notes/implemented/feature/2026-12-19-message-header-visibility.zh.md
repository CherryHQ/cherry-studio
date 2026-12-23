# Agent Note: 消息头部显示开关

Status: implemented

[English](2026-12-19-message-header-visibility.md) | 中文

## Problem

每条助手消息的正文上方都会重复显示头像、名称和模型。在只有一个助手的对话里，从第二条回复起，这一行就不再提供新信息。Issue #12917 希望能用原生设置控制这些元素，因为组件结构一变，自定义 CSS 就会失效。

## Decision

全局偏好 `chat.message.show_header` 默认为 `true`，仅在气泡样式下生效。简洁样式没有气泡来区分双方，因此始终保留头部，开关留在原位并置灰，已保存的值不变。

头部隐藏后，消息时间移到底部操作按钮之后。并排回答和多选时保留简化头部，只显示模型和上下文标记，因为这些布局需要靠它们区分消息。从其他会话投递来的消息在多选时仍显示发送者。

目标轮次标签放在消息正文上方，不放在头部，因为它说明的是一条上方没有用户消息的回复。为显示而合并的导入回复保留底部操作栏，因此也能看到时间。

在设置页中，这个开关是消息样式的子选项。消息样式那一行的正下方有一个面板，里面是这个开关和只展示当前效果的预览。预览用聊天自己的消息组件渲染一段示例对话，因此会跟随消息日后的改动。这种布局是仓库中子选项的统一做法，定义在 `cherry-settings-ui` skill 中。

## Alternatives considered

Pull request #25679 提出七个独立选项，分别控制头像、服务商名称、背景和时间，并通过点击预览来选择。它覆盖了 issue 中更多的诉求，但需要支持的组合很多，用户还要学习一种新的设置控件。想让对话更清爽是最常见的诉求，一个开关就能满足。

如果让开关在简洁样式下也生效，连续的消息之间就没有明显的分界。如果去掉并排回答的头部，就看不出每个回答来自哪个模型。

## Consequences

各个元素不能单独隐藏，因此 issue 保持打开，留待处理其余诉求。回复生成过程中看不到时间，因为底部操作栏在生成结束后才出现。`MessageHeader` 现在分别接收 `showHeader` 和 `showAuthor`。

## Verification

- AC1 — `ChatPreferenceSections.test.tsx` 覆盖偏好写入，以及简洁样式下开关置灰且保留原值。
- AC2 — `MessageGroup.test.tsx` 覆盖气泡样式下单条回复和折叠回复隐藏头部，以及简洁样式下显示完整头部。
- AC3 — `MessageGroup.test.tsx` 和 `MessageHeader.test.tsx` 覆盖并排回答和多选时的简化头部，包括投递消息的发送者和上下文标记。
- AC4 — `MessageFrame.headerVisibility.test.tsx` 渲染真实的头部和底部操作栏，检查两种状态下时间都只出现一次，且目标轮次标签始终保留。`MessageGroup.test.tsx` 覆盖合并后的导入回复的底部操作栏。
- AC5 — `MessageStylePreview.test.tsx` 检查预览与所选样式和头部设置一致。
