# Agent Note: 插件内技能的单点启用偏好在父插件开关后仍保留

Status: implemented

[English](2026-12-14-plugin-skill-enable-preference.md) | 中文

## Problem

`agent_global_skill.is_enabled` 这一列同时承担了两件事：用户对单个技能的启用偏好，以及父插件的启用状态。所有插件投影路径都会写它：

- `SkillService.setPluginSkillsEnabled` 对该插件下的每个技能调用 `updateGlobalEnabled(…, enabled)`，于是停用父插件会把 `false` 写入其全部技能、重新启用又把 `true` 写入全部技能。用户此前单独停用的技能因此被静默重新启用，这就是本次报告的回归。
- `preparePluginSkillsSync` 的 update 与 insert 分支都写了 `isEnabled: enabled`，重新安装或升级插件会以同样方式覆盖该偏好。
- `rollbackStaged` 把 `isEnabled: previous.isGlobalEnabled` 写回，升级失败时可以把这个有效值持久化进原始列。

读路径同样不查插件自身状态：`list({ agentId })` 只按原始列过滤，停用插件下的技能之所以不可见，纯粹是因为级联已经把原始列刷成了 `false`。

由于一列被两种语义共用，值本身无法区分「用户主动停用」与「插件停用」，父插件恢复后也无从还原用户的意图。

## Decision

`agent_global_skill.is_enabled` 只存用户自己的偏好，有效启用状态在读取时计算。

`AgentGlobalSkillService.selectWithComponent` 通过 `plugin_component.pluginId` 左连接 `plugin_installation`（用 `coalesce` 回落到 `agent_global_skill.source_plugin_id`），`rowToInstalledSkill` 返回 `row.is_enabled AND (installation == null OR installation.install_state = 'installed-enabled')`。没有安装记录的技能（内置、本地、历史 marketplace）不参与门控，`null` 连接结果正表示这种情形。`list({ agentId })` 按映射后的值过滤，因此停用插件下的技能不会出现在 Agent 可用集合、提示词预览、Agent 配置工具目录与会话创建里。任何非 `installed-enabled` 的安装状态都按停用处理，保留了原先级联提供的 fail-closed 行为。

投影路径不再写这一列：`setPluginSkillsEnabled` 只发布与 `updateGlobalEnabled` 相同的一组数据变更事件（projection、agent membership、`/skills/:skillId`）；`preparePluginSkillsSync` 的两个分支与 `rollbackStaged` 都去掉了 `isEnabled` 写入，于是插入回落到 `true` 默认值、更新保留用户的值。通知必须由数据服务内部发出，因为 `dataApiDataChange` 的治理栅栏只允许在那里产生副作用；`PluginManagerService.setEnabled` 仍然先写 `install_state` 再调用投影，所以由通知触发的渲染层重新拉取看到的就是新的有效值。

## Alternatives considered

- 「父插件停用前记住哪些技能是 `false`」需要新的持久状态：放内存会丢在「停用 → 退出 → 重新启用」这条常见路径上，`plugin_kv` 会被 `clearData` 清掉，新加一列还要迁移。比直接连接已有状态更重。
- 只在 `list({ agentId })` 处门控、不动原始列，代码更少，但过不了验收读数（未被动过的技能在父插件停用期间必须读作停用），并且留下三个绕开该查询的 Agent 侧读者：提示词预览、Agent 配置工具目录、`createBuiltinSkillSession`。
- 为已被旧代码刷平的存量行做回填无法与用户真实停用区分，因此刻意不做：重新打开一个技能只需一次点击。

## Consequences

属于停用插件的技能会报告 `isGlobalEnabled: false` 并从所有 Agent 侧列表消失，但存储的偏好不被修改，所以重新启用后恢复的正是用户离开时的状态。两个行为上的变化是有意的：父插件停用期间切换某个技能会把偏好写下来，而界面开关显示的是有效状态；启动这类技能现在会在会话创建处失败，而不是静默地把它重新启用。全新安装行为不变，因为新装插件本身就是启用的，映射直接返回行值。MCP 投影未改动；MCP 服务器升级被重置的同类问题另行跟进。

## Verification

- 回归 — `src/main/features/plugins/__tests__/PluginManagerService.test.ts` 新增七步用例，每一步同时断言原始列、投影值与 `list({ agentId })`：全新安装、单点停用、父插件停用、父插件重新启用、父插件停用期间的切换、父插件停用期间执行升级。把修复前那处 `is_enabled` 写入临时恢复后，用例在「未被改动技能的原始列」断言处失败；恢复修复后通过。
- 回归 — `SkillService.test.ts`、`skills.test.ts`、`PluginSkillDistribution.test.ts`、`PluginSkillRemoteUpdate.test.ts`、`createBuiltinSkillSession.test.ts` 原样通过（6 个文件 161 条用例）。
- 故障证据 — 临时故障只用 `git stash` 施加在 `SkillService.ts` 上、从未提交；失败信息是在父插件停用后「未被动过技能的原始值保持不变」断言处的 `expected false to be true`。
