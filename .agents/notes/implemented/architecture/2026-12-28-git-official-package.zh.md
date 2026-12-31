# Agent Note: 从官方目录安装 Git

Status: implemented

[English](2026-12-28-git-official-package.md) | 中文

[首发契约](../simplification/2026-12-28-official-plugin-contract-v1.md)替换开发阶段的 SDK 下限。Git 仍负责仓库操作和工作树保留。

[退役内置插件迁移决策](2026-12-31-retired-builtin-official-migration.md)会为从 `v2.2.12` 升级且曾启用 `builtin.vcs` 的配置在启动时自动下载、验签、安装并启用 `cherry.git`，其余配置仍需在「发现」页手动安装。

## 问题

过去修复内置 Git 提供方需要发布桌面端。只移走服务端，克隆表单和分支选择器就会指向不存在的提供方。同时删除两处注册，用户又会失去审阅智能体每轮变更和管理已有工作树的入口。

## 基线与证据

在 `f8c0acfa6763` 的全新打包环境中，`builtin.vcs` 默认处于禁用状态。[服务端启动入口](https://github.com/CherryHQ/cherry-studio/blob/f8c0acfa6763d7324e78d18b640eb82945a290e4/src/main/services/plugins/registerBuiltinPlugins.ts)提供仓库路径。[界面启动入口](https://github.com/CherryHQ/cherry-studio/blob/f8c0acfa6763d7324e78d18b640eb82945a290e4/src/renderer/services/plugins/registerBuiltinUiPlugins.ts)导入控件、设置和翻译。[GitHub 服务端](../../../../plugins/github/src/server/index.ts)按需查找 Git 提供方。[发布选择器](../../../../scripts/official-plugins/target.ts)找不到 Git 清单。签名试跑目录只提供 GitHub。

## 限界上下文与领域模型

**发布版本**标识某个插件在给定版本和宿主兼容范围内经过审阅的字节。用户的**安装记录**可以独立于活动的**提供方**存在。**控件**把会话中的手势绑定到活动提供方。**工作树**有持久的环境 ID、父仓库、路径和供应器状态。关闭控件或卸载版本都不会结束该环境。

## 所有权与边界

| 所有者 | 写入 | 消费方 |
| --- | --- | --- |
| 官方分发系统 | 签名目录条目、兼容性和撤销信息 | 安装与激活流程 |
| Git 包 | 仓库操作、克隆、工作树策略、每轮快照、设置结构、本地化入口声明和图标 | 宿主控件、智能体钩子和 GitHub |
| 桌面端 | 通过验证的版本控制控件、按作用域调用的 RPC 传输、安装状态和工作区记录 | 当前窗口和供应器 |
| 用户 | 授权、启用选择和检出目录内容 | 安装流程和用户选择的 Git 操作 |

## 不变量

1. 桌面端在两个包都缺失时也能启动。用户明确同意后才下载归档。Git 安装后保持禁用。
2. 活动包用数据选择入口。渲染进程不加载下载的 React 模块。RPC 发给当前贡献的所有者。提供方和界面的生命周期同时结束。
3. 检出目录独立于可清理的插件存储。提供方身份变更不得授予权限、转移设置或删除文件。

## 生命周期、失败与恢复

```mermaid
flowchart TD
  Catalog[Verify official catalog] -->|Compatible release| Download[User requests download]
  Catalog -->|Unavailable| Retry[Keep local projects available]
  Retry --> Catalog
  Download --> Preview[Verify bytes and show permissions]
  Preview -->|Cancel| Idle[No new installation]
  Preview -->|Confirm| Disabled[Installed disabled]
  Disabled -->|Enable and validate| Active[Publish server and controls]
  Active --> Pick[Select a branch in the session]
  Pick --> RPC[Call the owning provider]
  Active --> Row[Git comparison and actions]
  Row -->|Review| Diff[Native comparison]
  Row -->|Commit| Draft[Editable message from quick model or user]
  Draft -->|Confirm local revision| RPC
  RPC --> Refresh[Refresh branch and changes]
  Active -->|Disable| Disabled
  Active -->|Uninstall| Idle
  Active -->|Restart offline| Resume[Recheck stored trust and archive]
  Resume -->|Authorized| Active
  Resume -->|Invalid| Unavailable[Keep checkout and withhold controls]
```

已过期或缺失的所有者无法处理这次选择。重新启用通过验证的包会恢复其控件。Git 缺失时，GitHub 仍可读取远端评审。需要仓库提供方的操作会重新查找它。

## 可证伪的假设与重新评估条件

实现相同版本控制契约的另一提供方，应能用不同 ID 发布部分控件。如果渲染进程需要按包名分支，或要求插件 JavaScript 在窗口内运行，就要重新审视这条边界。

## 备选方案

保留内置回退会留下两套命令来源，也会让修复继续依赖桌面端发版。将整个工作流放进 WebView 会重复实现宿主差异面板，并破坏内联分支选择体验。根据旧启用状态推断授权，会让新下载的代码未经确认就开始执行。

## 决策

[Git](../../../../plugins/vcs/plugin.json) 以 `cherry.git` 的身份交付，归档 `@cherrystudio/official-git` 只含服务端入口。复用[分发契约](2026-12-18-official-plugin-distribution-and-server.md)和[宿主发布机制](2026-12-28-plugin-host-extensions.md)。宿主 SDK 1.0.0 已包含版本控制插槽。保留已有的 [Git 操作](../feature/2026-12-03-git-github-plugins.md)和[共享差异面板](2026-12-15-host-diff-surface.md)。

[插件包](../../../../plugins/vcs/src/server/surfaces.ts)声明控件、顺序和可见性。服务端[决定分支和工作树选项](../../../../plugins/vcs/src/server/controls.ts)、[核验并执行操作](../../../../plugins/vcs/src/server/actions.ts)，并[管理差异范围](../../../../plugins/vcs/src/server/diffScopes.ts)。[宿主](../../../../src/renderer/components/plugins/versionControl/addVersionControls.tsx)通过[共享契约](../../../../packages/protocol/src/domain/versionControl.ts)提供原生分支选择、克隆、设置和差异查看控件。

## 兼容性与迁移

[插槽交互](2026-12-31-plugin-slot-interactions.md)将原先的变更区块和快捷操作合并到 [Git 编排的一行摘要](../../../../plugins/vcs/src/server/changesSummary.tsx)。比较基准和统计对应原生差异视图。选择提交后，快速模型仅根据本地改动的相对路径、类型和行数生成可编辑建议。用户确认后，Git 重新核对工作树并提交全部本地改动。推送失败保留已提交的版本，重试只执行推送。安装、工作树归属和其他入口保持原有契约。

这项决策取代 Git 内置例外和改名为 `builtin.vcs.git` 的计划。[迁移 0068](../../../../migrations/sqlite-drizzle/0068_official_git_worktrees.sql) 只将 `builtin.vcs` 且供应器为 `worktree` 的环境转给 `cherry.git`。任一 ID 的归属有冲突时都跳过迁移。环境 ID、路径、状态、会话关联、存储根目录和私有数据保持不变。恢复[分叉日志](../../../../src/main/ai/agentSession/fork/AgentSessionForkOperations.ts)时也会做相同的归属检查。插件激活后，宿主验证保存的状态和目录身份，再用当前供应器重试待处理的回滚。用户需主动安装并启用 Git。旧开关或快捷入口不会为新包授权。

## 后果

Git 和 GitHub 可以独立更新。桌面端上线前，签名目录中必须已有两个兼容版本。两个包都从 1.0.0 开始，要求 SDK `^1.0.0`。隔离试跑使用仓库版本号。公开分发需要单独发布。

## 验证

- AC1 — `reproduce.ts` 两次构建得到相同的 Git 包。打包试跑加载了服务端和图标。`verifyOfficialRelease` 在 SDK 1.0.0 和仓库版本下接受两份本地签名的发布记录，在 SDK 0.9.0 和 2.0.0 下拒绝它们。
- AC2 — `SurfacePublication`、`PluginRegistryService` 和 `PluginHostIntegration` 测试验证无效声明被拒绝、所选控件绑定到发布者，且路由失效时不发布控件。设置帮助和分支警告与控件同时生效和失效。
- AC3 — [打包试跑](../../../../scripts/official-plugins/trialCheck.mjs)检查桌面产物不含两份插件实现，并验证两个独立目录条目、取消安装、安装后默认停用和单独启用。
- AC4 — 重启后，试跑读取纯文本回合，确认回合前后的 Git 树相同、差异摘要为空。试跑还切换分支，检查工作区和提交的补丁。[回合快照测试](../../../../plugins/vcs/src/server/__tests__/turnSnapshots.test.ts) 在真实仓库中修改文件并核对变更路径。克隆、设置、工作树和 GitHub 集成测试覆盖本地操作和按需查找提供方。安装 Git 前就能读取远程评审。
- AC5 — `officialGitWorktreesMigration` 在有数据的数据库中检查目标行、无关行和归属冲突。分叉发布测试验证插件激活后重试待处理回滚，并保留冲突和无关日志。试跑确认清除数据后 Git 仍处于启用状态，卸载后 `plugin.list` 不再列出 Git。两次操作都保留工作树、未跟踪文件和会话。
- AC6 — 试跑离线恢复 Git 并检查停用后的入口。`PluginManagerService` 测试验证不受信任的包无法激活。
