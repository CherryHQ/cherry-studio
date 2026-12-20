# Agent Note: 会话侧边栏的手动未读标记

Status: implemented

[English](2026-12-20-sidebar-mark-unread.md) | 中文

## Problem

用户快速浏览会话后，需要提醒自己稍后回来处理。流式完成圆点在打开会话时消失，无法表达这个意图。

## Decision

聊天话题行和智能体会话行显式启用右键菜单的已读与未读切换动作。每行只订阅自身 ID 是否在 `ui.chat.unread_topic_ids` 或 `ui.agent.unread_session_ids` 中。渲染进程通过 `RendererPersistCache` 在本地持久化并跨窗口同步。

标记当前行时保持会话打开。再次打开该行或选择「标记为已读」会清除标记。如果活跃 ID 延迟加载，列表会将其与挂载时记录的上次使用的 ID 比较，恢复同一会话时保留提醒。

## Alternatives considered

- 复用流式已读回执会把提醒绑定到单轮对话，重启后提醒也会丢失。
- SQLite 支持主进程查询和精简备份，但会为不影响排序或分页的显示选择引入迁移。

## Consequences

审批、运行、错误或完成指示优先于手动未读圆点，标题仍保持半粗体。绑定任务保留状态。历史记录菜单不显示此动作。侧边栏删除操作会清理已知 ID。其他入口的删除可能遗留 ID，因为仅凭部分分页数据无法判定是否已删除。清空本地存储或仅恢复精简备份会丢失提醒。

## Verification

- AC1 — `topicContextMenuActions.test.tsx` 和 `sessionItemActions.test.tsx` 验证两种文案及未显式启用时隐藏动作。
- AC2 — `Topics.test.tsx` 和 `Sessions.test.tsx` 验证显式已读、重新打开和标记活跃行。
- AC3 — `useConversationUnread.test.ts` 将持久化的 ID 重新加载到新缓存实例。`sidebarMarkUnread.test.ts` 在 Electron 中验证聊天话题切换和渲染进程重载。
- AC4 — `SessionItem.test.tsx` 和 `ConversationRowStatus.test.tsx` 验证绑定任务及不同的状态指示。
- AC5 — `pnpm i18n:check` 校验翻译目录。渲染进程测试在原侧边栏上失败，加入新动作后通过。
