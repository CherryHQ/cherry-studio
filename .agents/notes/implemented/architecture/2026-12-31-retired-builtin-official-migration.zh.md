# Agent Note: 为 v2.2.12 已启用的内置插件自动下载对应官方包

Status: implemented

[English](2026-12-31-retired-builtin-official-migration.md) | 中文

这项决策局部调整了[宿主扩展协议](2026-12-28-plugin-host-extensions.md)与 [Git 官方包决策](2026-12-28-git-official-package.md)中“仅允许手动安装”的规则。全新安装以及从未启用（或已停用）`builtin.vcs`、`builtin.github` 的配置仍须在「发现」页手动安装。现有宿主路径映射、[迁移 0068](../../../../migrations/sqlite-drizzle/0068_official_git_worktrees.sql)、签名校验以及不跨插件迁移旧 KV/UI 偏好的约定保持不变。

## 问题

在 `v2.2.12` 中，Git（`builtin.vcs`）和 GitHub（`builtin.github`）作为内置插件随应用分发，默认处于停用状态。曾在 `v2.2.12` 中主动启用这两个插件的用户，在升级到独立官方包（`cherry.git`、`cherry.github`）版本后会失去对应功能，必须手动前往「发现」页重新下载并启用。

## 迁移前的行为

在 `v2.2.12` 中，[迁移 0065](../../../../migrations/sqlite-drizzle/0065_plugin_ownership.sql)已将内置插件启用状态持久化在 `plugin` 表（`source = 'builtin'`）中；用户启用 Git 或 GitHub 后，对应行的 `enabled` 为 `1`。后续版本从 [registerBuiltinPlugins.ts](../../../../src/main/services/plugins/registerBuiltinPlugins.ts) 移除了静态注册，但保留了这些 `plugin` 行。[PluginManagerService](../../../../src/main/features/plugins/PluginManagerService.ts) 启动时仅恢复已安装的官方插件行。

## 限界上下文与领域模型

| 概念 | 标识与生命周期 |
| --- | --- |
| 退役内置记录 | `plugin` 表中 `id` 为 `builtin.vcs` 或 `builtin.github` 且 `source = 'builtin'` 的行。`enabled = 1` 表示来自 `v2.2.12` 且尚未迁移的启用记录；`enabled = 0` 表示从未启用、此前已停用或已完成迁移。该行始终保留在 SQLite 中，不触发外键级联删除，也不破坏工作树归属检查。 |
| 官方后继包 | 按当前桌面版本、SDK、平台与发布通道，从固定公钥验签的官方目录中选出的签名包（`cherry.git` 或 `cherry.github`）。 |
| 迁移落定 | 在同一个 SQLite 写事务中写入官方插件安装记录，并将对应退役内置行的 `enabled` 置为 `0`。 |

## 所有权与边界

| 所有者 | 职责 |
| --- | --- |
| [PluginService](../../../../src/main/data/services/PluginService.ts) | 提供面向 `plugin` 表的纯 SQLite 查询（`exists`、`isBuiltinEnabledTx`）与原子落定方法（`disableExistingBuiltinTx`）。 |
| [legacyBuiltins.ts](../../../../src/main/features/plugins/package/official/legacyBuiltins.ts) | 维护退役内置插件与官方后继 ID 的映射（`builtin.vcs` → `cherry.git`、`builtin.github` → `cherry.github`）及最新兼容未撤销版本选择。 |
| [OfficialInstaller](../../../../src/main/features/plugins/package/official/OfficialInstaller.ts) | 将下载字节落盘并按签名目录重新验签；无论自动迁移还是手动首次安装，都在同一事务中提交安装记录并落定对应的退役内置行。 |
| [PluginManagerService](../../../../src/main/features/plugins/PluginManagerService.ts) | 在 `onAllReady` 中非阻塞触发后台迁移，按插件锁串行提交，通过 [OfficialActivation](../../../../src/main/features/plugins/package/official/OfficialActivation.ts) 激活后继插件并广播 `plugin.state_changed`，在 `onStop` 时中止下载并等待任务收敛。 |

## 不变式

1. 若 SQLite 中不存在 `source = 'builtin'` 且 `enabled = 1` 的 `builtin.vcs` 或 `builtin.github` 行，启动时不得发起任何额外的目录或插件包网络请求。
2. 每个自动迁移的插件包在落盘和执行前，都必须通过完整的 Ed25519 固定公钥目录校验、兼容性检查、撤销检查、长度、SHA-512 完整性、清单和能力摘要核验。
3. 将退役内置行置为 `enabled = 0` 与提交官方安装记录在同一事务内原子完成（覆盖自动迁移和手动安装），且不删除该行；由此保留旧存储与工作树归属检查，并保证用户日后卸载官方包后不会再次自动重装。
4. 已存在的官方安装记录（含已停用状态）以及目标 ID 上的非官方冲突占位记录均不会被覆盖或强制启用。

## 生命周期、故障与恢复

```mermaid
flowchart TD
  Ready[onAllReady background check] --> Pending{Enabled retired built-in without existing target?}
  Pending -->|No| Idle[No network request]
  Pending -->|Official already installed| Settle[Set legacy built-in enabled=0]
  Pending -->|Yes| Refresh[Refresh signed official catalog]
  Refresh -->|Offline or invalid| Retry[Keep legacy enabled=1 for next launch]
  Refresh -->|Compatible release| Download[Download and verify archive]
  Download -->|Failed or aborted| Retry
  Download -->|Verified| Lock[Acquire per-plugin lock and recheck occupancy]
  Lock -->|Commit tx| Install[Install official row and set legacy enabled=0]
  Install --> Activate[OfficialActivation.enable]
  Activate -->|Active| Broadcast[Broadcast plugin.state_changed]
  Activate -->|Setup failed| Disabled[Keep installed-disabled and broadcast state]
```

两个待迁移插件相互隔离，单个下载或校验失败不会阻塞另一个。应用退出调用 `onStop` 时会先中止官方客户端信号并等待后台迁移结束，再停止已激活的官方插件。

## 可证伪假设与重审条件

本迁移依赖 `v2.2.12` 中 Git 和 GitHub 默认均为 `enabled = 0`、只有主动开启过才会记录为 `enabled = 1` 的前提。当不再需要支持从 `v2.2.12` 直接升级时，可以移除 `legacyBuiltins.ts` 挂钩而不影响已安装的官方包。

## 考虑过的替代方案

- 新增 SQLite 迁移或偏好设置项来记录迁移状态，会与 `plugin` 表已有状态重复，并在异常退出或手动安装场景下引入状态漂移风险。
- 仅自动下载安装但保持停用状态，会让升级后的用户在手动重新启用前丢失原本可用的内置能力。
- 迁移完成后直接删除 `builtin.*` 行会触发 `plugin_kv`、`plugin_entity_state`、`plugin_secret` 级联删除，并削弱非内置冲突检查。

## 决策

在 `PluginManagerService.onAllReady` 中检查 `plugin` 表内 `source = 'builtin'` 且 `enabled = 1` 的 `builtin.vcs` 与 `builtin.github` 记录。对目标 ID 尚未占用的待迁移项，后台刷新签名官方目录，按顺序（先 `cherry.git` 后 `cherry.github`）下载并验签最新兼容且未撤销的版本，在同一写事务中写入官方安装记录并将旧内置行置为 `enabled = 0`，随后通过 `OfficialActivation.enable` 自动激活。用户通过「发现」页手动首次安装（`OfficialInstaller.commit`）时同样落定对应旧内置行，避免手动安装后再卸载时于下次启动被重新拉起。

## 兼容性与迁移

宿主路径映射（`CHERRY_HOME/repos` 与工作树目录）以及[迁移 0068](../../../../migrations/sqlite-drizzle/0068_official_git_worktrees.sql)保持不变。`builtin.vcs` 与 `builtin.github` 下的旧 KV、实体状态、密钥和 UI 偏好原样保留，不跨插件复制。

## 后果

从 `v2.2.12` 升级且此前启用过 Git 或 GitHub 的用户，在首次联网启动后即可自动恢复对应官方插件，且之后可以随时停用或永久卸载；离线启动时不会阻塞主进程就绪，并在下次启动时自动重试。

## 验证

- Regression — `pnpm test:main src/main/features/plugins/__tests__/PluginManagerService.test.ts`：覆盖 `v2.2.12` 启用记录自动下载、验签、激活、状态广播、旧存储保留、卸载后不重装、未启用/非内置零网络请求、离线重试、手动安装后卸载落定、已有停用官方包与冲突本地包保护以及单插件失败隔离。
