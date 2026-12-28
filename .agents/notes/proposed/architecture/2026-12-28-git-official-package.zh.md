# Agent Note: 从官方目录安装 Git

Status: proposed

[English](2026-12-28-git-official-package.md) | 中文

## 问题

目前修复 Git 需要发布桌面端。只移走服务端，克隆表单和分支选择器就会指向不存在的提供方。同时删除两处注册，用户又会失去审阅智能体每轮变更和管理已有工作树的入口。

## 现状与证据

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

## 提案

保留 `plugins/vcs` 作为 `cherry.git` 的源码目录，构建只含服务端入口的 `@cherrystudio/official-git` 归档。复用[分发契约](../../implemented/architecture/2026-12-18-official-plugin-distribution-and-server.md)和[宿主发布机制](../../implemented/architecture/2026-12-28-plugin-host-extensions.md)。支持版本控制契约的宿主声明 SDK 1.3。保留已有的 [Git 操作](../../implemented/feature/2026-12-03-git-github-plugins.md)和[共享差异面板](../../implemented/architecture/2026-12-15-host-diff-surface.md)。

包按需声明控件，提供 ID、顺序、标签和可见性。宿主将它们绑定到已有扩展点、类型化操作和事件。Git 可执行文件的调用、文件系统检查和仓库决策由服务端负责。包在这一契约内可以独立更改配置和工作流。

## 兼容性与迁移

取代 Git 内置例外和改名为 `builtin.vcs.git` 的计划。只将原内置 `builtin.vcs` 且供应器为 `worktree` 的环境转给 `cherry.git`。保留环境 ID、路径、状态和会话关联。其他所有者和插件私有数据保持不变。沿用仓库和工作树根目录。用户需重新安装并启用 Git。旧开关或快捷入口不会为新包授权。

## 验收标准

- AC1 — 两次干净构建产出完全相同且通过校验的 Git 归档，含声明的身份、服务端和图标。SDK 低于兼容下限的宿主无法选中它。（验证：打包产物）
- AC2 — 只显示已声明的控件，并绑定到发布它们的所有者。无效声明被拒绝，停用后贡献消失。（验证：渲染进程和主进程）
- AC3 — 全新桌面端不捆绑 Git 或 GitHub 实现。签名目录独立提供两者。取消、安装后禁用、启用 Git 分别有可见的结果。（验证：打包 Electron）
- AC4 — 安装的 Git 提供方支持克隆、分支选择、工作区变更、提交与每轮差异、设置和工作树控件。GitHub 能找到活动的 Git，缺少它时仍能读取远端内容。（验证：插件测试和打包 Electron）
- AC5 — 升级后的工作树在新所有者下保留路径和状态。无关记录保持不变。清理或卸载 Git 不影响用户文件。（验证：带数据的 SQLite 和生命周期测试）
- AC6 — 已启用且获授权的 Git 包可以离线重启恢复。已禁用或不受信任的包不提供活动操作。（验证：打包 Electron 和激活测试）

## 风险

若桌面端移除内置实现时尚无兼容的签名版本，用户将无法使用 Git 控件。桌面端推出前需确保经过审核的 Git 包和能识别其身份的 GitHub 构建都已可用。本次仅在本地演练发布。生产发包和桌面端发布仍需单独决策。
