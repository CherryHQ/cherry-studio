---
description: 聊天领域契约 — 渲染进程共享模块、消息树、会话排序、输入框模式、普通聊天上下文不变量与导航
sources:
  - packages/aiCore/src/contextOverflow.ts
  - packages/aiCore/src/core/context
  - src/renderer/components/chat
  - src/renderer/components/composer
  - src/renderer/services/ComposerDraftService.ts
  - src/renderer/pages/home/messages
  - src/renderer/pages/agents/messages
  - src/main/data/services/MessageService.ts
  - scripts/data-classify/data/target-key-definitions.json
  - src/shared/data/preference/preferenceSchemas.ts
  - src/shared/data/types/contextSettings.ts
  - src/shared/utils/contextSettings.ts
  - src/shared/data/types/assistant.ts
  - src/shared/data/types/model.ts
  - src/main/ai/constants.ts
  - src/main/ai/contextBuild
  - src/main/ai/streamManager/context/PersistentChatContextProvider.ts
  - src/main/ai/runtime/aiSdk/params/features/contextBuild.ts
  - src/main/ai/runtime/aiSdk/params/features/inLoopCompaction.ts
  - src/main/ai/runtime/aiSdk/params/features/contextOverflowRecovery.ts
  - src/main/ai/streamManager/persistence/trimToolOutputs.ts
  - src/main/ai/messages/attachmentBudget.ts
  - src/main/ai/messages/attachmentRouting.ts
  - src/main/data/services/ModelService.ts
  - src/renderer/pages/home/useChatRuntimeState.ts
  - src/renderer/pages/home/hooks/useChatWriteActions.ts
  - src/renderer/utils/errorToast.ts
  - src/shared/utils/errorCategory.ts
---

# 聊天参考

[English](README.md) | 中文

**聊天（Chat）**领域涵盖可复用的渲染进程对话模块、页面归属的投影适配层、输入框界面、SQLite 话题消息树、会话列表排序以及普通持久化聊天的上下文预算管理。

## 归属权与防腐边界

- **渲染进程共享聊天模块（`src/renderer/components/chat/`）**：`messages/` 负责共享消息列表契约、渲染、工具、Markdown 与流式行为；`actions/` 负责动作描述符与话题/会话动作集；`{resourceList,shell,panes,flow}/` 负责资源导航、对话外壳、辅助面板与话题树可视化。调用方直接从归属模块导入，不存在根级 `@renderer/components/chat` barrel。
- **输入框（`src/renderer/components/composer/`）**：负责共享输入框界面、Chat/Agent 变体、私有富剪贴板 token、智能体 Plan/Goal 控制、斜杠命令补全以及下一句提示词建议展示。
- **未发送的草稿**在同一窗口内按 Chat 话题或智能体会话各保留一份内存快照，由 `ComposerDraftService` 写入 `CacheService`。编辑器立即提交改动，退出历史预览或临时编辑时读取最新快照。隐藏的编辑器仍会保留草稿。最后一个编辑器关闭后，或没有编辑器时写入草稿后，才开始计算 24 小时有效期。
- **页面级投影（`src/renderer/pages/{home,agents}/messages/`）**：负责将业务状态投影到共享消息列表契约，包括首页的 `maxMessages` 截断预览（`contextWindowBoundary.ts`）与错误提示的 `trimContext` 处理。
- **消息树（`@ref src/main/data/services/MessageService.ts#MessageService`）**：SQLite 话题消息邻接表树、兄弟节点组、压缩标记与删除语义的唯一权威。
- **普通聊天上下文（`src/main/ai/contextBuild/`、`PersistentChatContextProvider.ts`）**：负责普通持久化聊天的助手/全局上下文设置合并、token 预算、轮次起始持久压缩、循环内压缩与超长恢复。智能体会话的上下文解析独立于本层。

## 领域模型

- **消息树与上下文边界**：话题通过虚拟根节点下的邻接表存储消息（`MessageService`）。插入合成的上下文边界标记后，锚定在其后的请求会排除该标记及更早消息，同时保留可见历史记录不被删除。
- **普通聊天上下文预算**：六个全局偏好（`chat.context_settings.*`）在 `resolveContextSettings.ts` 中与助手级覆盖逐字段合并。当模型声明了有效 `contextWindow` 时，`resolveInputRoom.ts` 计算 `inputRoom = max(contextWindow - outputReservation, floor(contextWindow * 0.2))`、`trigger = floor(inputRoom * thresholdPercent / 100)` 与 `keptRecentBudget = floor(trigger * 0.375)`。未知或非正窗口会直接跳过基于窗口的压缩，绝不虚构隐藏默认值。
- **智能体输入框控制与建议**：Plan 作为独立快捷面板开关提供（`Shift+Tab`，写入原生 `plan`/`default` 权限模式），不出现在权限模式子菜单中；Goal 通过 `/goal` 前缀填充草稿且不自动发送；斜杠补全会为运行时声明的技能插入可移除 Skill token。下一句提示词建议（`agent.input.suggestions.enabled`）按 Tab 或前向方向键填充草稿，且绝不写入会话历史。

### 会话列表排序

聊天与智能体会话列表分别保存独立的分组与排序选择（`Last updated`、`Date created`、`Name` 或 `Manually`），在各分组内生效，同时置顶行维持置顶顺序。`Last updated` 基于 `lastActivityAt`，重命名不会改变顺序；`Name` 在主进程加载当前页前使用语言感知的 ICU/CLDR 排序规则对元数据排序，无需原生 SQLite ICU 扩展即可保持分页一致。完整规则与首次升级推断逻辑见[会话排序、输入框模式与普通聊天上下文](./conversation-and-context.md#conversation-list-sorting)。

## 不变量

- `INV-CHAT-01` — 话题消息在虚拟根节点下构成由 `MessageService` 拥有的 SQLite 邻接表树，保持兄弟组、分支完整性以及压缩/删除语义一致。（执行保障：`src/main/data/services/__tests__/MessageService.test.ts`、`src/main/data/services/__tests__/MessageService.compaction.test.ts`）
- `INV-CHAT-02` — 会话列表排序在主进程游标分页前应用所选顺序，名称排序采用共享 ICU/CLDR 排序规则，同时维持置顶顺序并确保重命名不改动 `lastActivityAt`。（执行保障：`src/main/data/services/__tests__/conversationListSort.test.ts`、`src/shared/utils/__tests__/nameOrdering.test.ts`）
- `INV-CHAT-03` — `max_messages` 窗口裁剪在主进程与首页 UI 之间共享 `src/shared/utils/contextSettings.ts`，向前回溯以确保切分点绝不落在助手回复上，并将非法上限视为不限制。（执行保障：`src/shared/utils/__tests__/maxMessagesWindow.test.ts`、`src/renderer/pages/home/messages/__tests__/contextWindowBoundary.test.ts`）
- `INV-CHAT-04` — 普通聊天输入空间计算（`resolveInputRoom`）仅扣除已声明的输出预留并将剩余空间保底在 `contextWindow` 的 20%；未知或非正模型窗口直接跳过基于窗口的压缩，绝不假设隐藏默认值。（执行保障：`src/main/ai/contextBuild/__tests__/resolveInputRoom.test.ts`、`src/main/ai/streamManager/context/__tests__/PersistentChatContextProvider.compaction.test.ts`）
- `INV-CHAT-05` — 上下文超长恢复在模型步骤产出输出前仅执行一次压缩并重试失败的模型步骤，绝不重放已完成工具调用，并在无法折叠或重试仍失败时快速暴露错误而非无限重试。（执行保障：`src/main/ai/runtime/aiSdk/params/features/__tests__/contextOverflowRecovery.test.ts`、`src/main/ai/streamManager/context/__tests__/PersistentChatContextProvider.overflow.test.ts`）

## 已废弃与反模式

- **不存在根级聊天 barrel 或通用 `components/chat/adapters/` 层**：历史目标架构草案未落地；请直接从 `components/chat/` 或 `pages/{home,agents}/messages/` 下的归属模块导入。
- **禁止仅在渲染进程对分页结果排序**：仅重排已加载页面会遗漏后续页中真正排在最前的会话；排序必须在主进程分页前完成。
- **禁止隐藏默认 `contextWindow` 或以 `maxInputTokens` 替代预算输入**：`model.maxInputTokens` 不参与压缩预算公式，未知窗口必须跳过基于窗口的压缩而非使用隐式默认值。
- **禁止通过重试失败的助手回复来生效新上下文边界**：重试会从失败消息的父锚点（边界之前）重建历史；建立上下文边界后应重新发送问题。

## 文档地图

| 文档 | 覆盖范围 |
| --- | --- |
| [会话排序、输入框模式与普通聊天上下文](./conversation-and-context.md) | 完整排序规则、智能体 Plan/Goal/斜杠补全、下一句建议、上下文偏好、未知窗口行为矩阵与超长恢复 |
| [输入框富剪贴板](./composer-rich-clipboard.md) | 跨复制粘贴保留输入框 token 的私有剪贴板格式、还原规则与归属边界 |
| [消息树](./message-tree.md) | 话题消息树模型：邻接表、虚拟根节点、兄弟组、不变量、删除语义与消费契约 |
| [AI 参考](../ai/README.md) | `AiStreamManager`、智能体会话运行时、工具审批与流式持久化 |
| [数据系统参考](../data/README.md) | 偏好设置（`chat.context_settings.*`）、DataApi 话题/消息持久化与输入框草稿缓存键 |

## 新助手的默认 MCP 服务器

在设置 > 通用设置中，选择**新助手的默认 MCP 服务器**。默认不选任何服务器。创建新助手时，保存前可在 MCP 服务器步骤中查看继承的选项。可以为当前助手更改或清空选项，不会影响全局默认设置。

只有仍然存在且处于启用状态的服务器才会被继承。已删除、已停用或仅在浏览器中可用的服务器会被跳过，已保存的偏好不会改变。读取偏好失败时，必须重试后才能创建助手，不会直接按空列表创建。即使另一个窗口在向导打开期间修改了默认设置，当前向导中已确认的选项也不会改变；实际创建时会再次检查服务器是否启用。已有助手、复制和导入流程均不受影响。
