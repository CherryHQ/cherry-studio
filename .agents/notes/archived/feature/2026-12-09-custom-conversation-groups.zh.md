# Agent Note: 对话话题与智能体会话自定义分组

Status: implemented

[English](2026-12-09-custom-conversation-groups.md) | 中文

## 问题

用户无法在对话话题和智能体会话中创建自定义分组，也无法在所有分组视图（`time`、`assistant`、`workdir`、`agent` 及右侧面板）中统一查看这些分组并支持跨组拖拽。

## 决策

通过 Drizzle 迁移 `migrations/sqlite-drizzle/0052_silky_nighthawk.sql` 为 `topic` 和 `agent_session` 表新增可空外键 `group_id`，引用 `` `group`(id) ON DELETE SET NULL ``。扩展 `GroupService`、`TopicService` 和 `AgentSessionService`，支持 `entityType: 'topic' | 'session'` 自定义分组生命周期管理、作用域内 `orderKey` 排序及跨组移动。

在对话话题和智能体会话的所有视图中展示自定义分组，使用无图标的 `'bucket'` 分组头并使分组内条目与常规列表左对齐；支持创建、重命名和删除自定义分组、通过上下文菜单移动条目，以及在自定义分组间互相拖拽、从系统分组拖入自定义分组、拖拽自定义分组头重排序。

## 考虑过的替代方案

- 仅在新增的独立「自定义」视图模式下展示自定义分组 —— 被否决，因为用户希望在时间、助手、工作目录和智能体视图中直接看到并使用自定义分组，而无需切换模式。
- 为自定义分组标题添加 `Layers` 图标并为分组内条目增加左侧图标占位缩进 —— 被否决，改为与「已固定」「今天」等内置 `'bucket'` 分组头保持一致，避免多余的视觉干扰。
- 仅在客户端本地存储中维护分组成员关系 —— 被否决，因为自定义分组及删组清理需要依赖 SQLite 持久化与外键约束保证一致性。

## 影响

- 删除自定义分组时，成员的 `group_id` 通过 `ON DELETE SET NULL` 自动置为 `NULL`，并使关联的话题或会话缓存失效。
- 已固定条目独立展示在「已固定」分区中，不受自定义分组归属影响。
- 左侧面板会保留空的自定义分组作为拖放目标；当右侧面板按当前助手或智能体过滤后没有任何条目时，仍走列表空态。
- 自定义分组的折叠状态继续沿用各视图现有的持久化缓存键。

## 验证

- Regression — `topics.test.ts`（shared schema）：覆盖话题自定义 `groupId` 字段校验与更新模式。
- Regression — `GroupService.test.ts`：覆盖 `topic` 与 `session` 自定义分组的增删改、重名/空名校验、作用域内 `orderKey` 排序及删除清理。
- Regression — `TopicService.test.ts`：覆盖将话题移入/移出自定义分组、跨组移动及 `groupId` 持久化。
- Regression — `AgentSessionService.test.ts`：覆盖会话 `groupId` 分配、跨组移动及查询持久化。
- Regression — `agentSessions.test.ts`：覆盖 `/agent-sessions` DataApi 处理器对自定义 `groupId` 更新与移动的处理。
- Regression — `topics.test.ts`（main handler）：覆盖 `/topics` DataApi 处理器对自定义 `groupId` 更新与移动的处理。
- Regression — `Topics.test.tsx`：覆盖时间、助手及右侧面板视图下自定义分组渲染、分组头操作、菜单移动和拖拽交互。
- Regression — `Sessions.test.tsx`：覆盖时间、工作目录、智能体及右侧面板视图下自定义分组渲染、分组头操作、菜单移动和拖拽交互。
- Regression — `topicsHelpers.test.ts` 与 `sessionListHelpers.test.ts`：覆盖分组归类、排序权重与自定义分组标题/条目辅助逻辑。
- Regression — `useGroups.test.ts` 与 `useConversationListSorting.test.ts`：覆盖 `useGroups` 响应更新、空数组稳定回退及自定义分组内排序。
- Regression — Electron CDP UI 实机采集（`topics-custom-group-dnd-v2.gif` 及 5 张 v2 截图）：验证无图标 `'bucket'` 分组头、各视图条目左对齐与跨自定义分组拖拽。
