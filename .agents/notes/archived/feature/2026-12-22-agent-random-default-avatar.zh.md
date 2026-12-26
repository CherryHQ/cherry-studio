# Agent Note: 智能体随机头像与按 ID 派生的默认头像

Status: implemented

[English](2026-12-22-agent-random-default-avatar.md) | 中文

## 问题

创建向导给每个新智能体相同的未修改默认头像 `cherry-ip:sprout`（红色小芽），导致智能体列表的图标完全相同。`create_agent` 工具在没有有效 emoji 时使用 `✨`。许多已有智能体已经以默认小芽保存。

## 决定

新智能体以随机的 Cherry IP 形象和颜色开始。`@cherrystudio/cherry-avatar` 中的 `pickRandomCherryIpAvatar()` 从除默认小芽/樱桃红组合之外的所有形象与颜色组合中挑选，因此随机头像不会与未修改的默认头像相同。创建向导每次打开只挑选一次并保存在状态中，重新渲染时预览保持不变。`create_agent` 工具在规划阶段挑选，因此已批准的计划与实际执行保存同一个头像。

已有智能体的存储数据保持不变。当存储的头像为空或恰好是 `cherry-ip:sprout`，且智能体没有 `builtin_role` 时，`getAgentAvatarFromConfiguration(configuration, avatarSrc, agentId)` 显示 `deriveCherryIpAvatar(agentId)`。派生头像是 ID 在同一套形象与颜色表上的稳定哈希。上传的图片和其他头像照常显示。所有渲染已知智能体的界面都会传入其 ID，包括列表与会话图标、侧边栏快捷方式、归档、资料面板、编辑选择器、输入框标签、聊天、选择器、资源库、历史记录、划词窗口、提示词设置、通知和子智能体行。

该回退不写入任何数据。只有用户选择头像后，头像才会被保存。

## 考虑过的替代方案

- 把已存储的 `cherry-ip:sprout` 改写为随机头像会写入用户数据，同样无法区分用户的主动选择。
- 渲染时随机回退会在每次渲染和不同界面之间变化。
- 只在智能体列表中派生会让同一智能体的顶部标签、资料面板和消息仍显示红色小芽。

## 影响

- 主动选择默认红色小芽的用户也会看到派生头像，因为存储的 `cherry-ip:sprout` 不带颜色后缀，与未修改的默认值相同。其他颜色的小芽及其他所有头像保持所选。内置的 Cherry 助手保留小芽。
- 在传入 ID 的界面上，空头像现在显示派生头像而不是 `🤖`。没有 ID 的调用方（例如已删除智能体的快照）仍显示 `🤖`。
- 工作标签页图标（`AgentPage` 和 `useAgentTabIconChangeSync`）仍读取存储的头像；其同步约定会在头像被清除时移除图标。已有智能体的 `create_agent` 工具卡片也显示存储的头像。
- `DEFAULT_AGENT_CREATE_AVATAR`（`✨`）仅保留为工具卡片的显示回退。

## 验证

- Regression — `packages/cherry-avatar/src/__tests__/cherryAvatar.test.ts`：随机挑选覆盖除小芽/樱桃红外的所有组合；派生结果对同一种子稳定，并在随机与连续 UUID 上覆盖所有形象和颜色。
- Regression — `src/renderer/utils/__tests__/agent.test.ts` 与 `resourceEntityIcon.test.tsx`：空头像和未修改的默认头像显示按 ID 派生的头像；自定义、图片、内置和无 ID 的情况保持不变。
- Regression — `ResourceCreateWizard.test.tsx`：每次打开的随机头像在重新渲染后保持不变，重新打开后改变；`agentConfigTools.integration.test.ts`：`create_agent` 保存随机的 Cherry IP 头像。
- Regression — `AgentAvatarSync.test.tsx`：资料面板、任务列表和聊天框显示相同的派生头像，并跟随之后的选择。
- Limitation — 未启动 Electron，未验证运行中应用的渲染效果。
