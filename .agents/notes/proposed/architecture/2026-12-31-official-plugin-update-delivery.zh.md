# Agent Note: 提醒用户更新官方插件，在满足条件时直接切换版本

Status: proposed

[English](2026-12-31-official-plugin-update-delivery.md) | 中文

## 问题

正在评审 PR 42 的用户可能直到打开“发现”才知道 GitHub 插件有修复。选择更新时，用户需要知道能否继续工作、是否要先关闭评审页再重试，以及何时必须重启 Cherry Studio。发布修复时，经评审通过的交互也应一起交付。

## 当前行为与证据

[GitHub 1.1.1 补签任务](https://github.com/CherryHQ/cherry-studio/actions/runs/52914011187)将签名目录的序号从 3 推进到 4。1.1.0 和 1.1.1 都包含概览 Worker。经验证，序号 4 对应的执行授权列表为空。宿主可以提供 1.1.1 更新并渲染静态概览。按这份授权列表，已经运行过 1.1.0 的客户端需要重启才能切换版本。

[启动时](../../../../src/main/features/plugins/PluginManagerService.ts)，宿主会为已启用的安装项刷新信任信息。[发现](../../../../src/renderer/pages/marketplace/MarketplacePlugins.tsx)和[插件设置](../../../../src/renderer/pages/extensions/plugins/OfficialPluginSettings.tsx)按需查询可用版本。[客户端更新服务](../../../../src/main/services/AppUpdaterService.ts)已经会发布新版通知。插件更新还没有定时提醒机制。

## 限界上下文与领域模型

| 概念 | 标识与生命周期 |
| --- | --- |
| 执行授权 | 发布方分别为同一插件 ID、版本和归档完整性值签署 `worker` 和 `live` 决策。每份签名列表对应一个目录序号。 |
| 可用更新 | 当前用户配置中已安装的归档摘要与符合条件的最高新版本。任意一方变化都会使这条更新信息失效。 |
| 更新通知 | 按用户配置、插件 ID 和目标版本区分。通知记录发现更新的事实。打开或忽略通知后，用户仍可选择更新。 |
| 待生效更新 | 用户针对特定安装版本和权限集合确认的候选版本。发起更新的窗口关闭后仍可继续激活。 |

## 所有权与边界

| 负责方 | 职责 |
| --- | --- |
| [发布工作流](../../../../.github/workflows/plugin-release.yml) | 选出经过评审的归档，验证发布证据，分别签署两项执行决策。插件无法自行授权。 |
| [插件管理器](../../../../src/main/features/plugins/PluginManagerService.ts) | 在主进程调度检查，复用[版本筛选逻辑](../../../../src/main/features/plugins/package/official/OfficialInstaller.ts)，向所有窗口提供同一份结果，决定何时提醒。 |
| [通知服务](../../../../src/main/services/NotificationService.ts) | 遵循通知中心和系统通知的现有偏好，按需保存记录，点击时打开对应的已安装插件。 |
| [激活逻辑](../../../../src/main/features/plugins/package/official/OfficialActivation.ts)与[注册表](../../../../src/main/services/plugins/PluginRegistryService.ts) | 决定用户确认的更新何时可以运行。所有窗口共用同一代插件实例。 |

## 不变量

- 检查更新、发送通知和打开通知都不会下载归档、授予权限、启用插件或确认更新。下载和确认仍由用户分别操作。
- Worker 运行资格、热切换资格和用户授权相互独立。宿主检查 `ui.worker` 的有效权限、对应归档的签名决策和[插槽契约](../../implemented/architecture/2026-12-27-plugin-slot-web-worker.md)。始终保留静态 GenUI。
- 可更新数量只统计当前能选择的更新。阅读通知只改变未读数。用户确认后，候选版本从可更新转为待生效，直至生效或被丢弃。

## 生命周期、故障与恢复

```mermaid
flowchart TD
  Check[Startup, scheduled or manual check] --> Verify{Fresh signed catalog?}
  Verify -->|No| Retry[Wait for a valid refresh]
  Verify -->|Yes| Select[Reconcile installed plugins and offers]
  Select -->|New offer| Show[Update sidebar and apply notification preferences]
  Show -->|Open| Detail[Recheck in plugin details]
  Detail -->|User chooses Download| Preview[Verify bytes, permissions and timing]
  Preview -->|Cancelled or stale| Discard[Discard preview]
  Preview -->|User confirms| Pending[Stage candidate]
  Pending -->|Disabled| Enable[Wait for explicit enablement]
  Pending -->|Enabled| Gate{Check activation}
  Enable --> Gate
  Gate -->|Clean start| Start[Prepare and commit verified candidate]
  Gate -->|Eligible and idle| Drain[Retire old generation]
  Drain -->|Released| Start
  Start -->|Published| Active[Show new active version]
  Gate -->|Busy| Wait[Keep work intact]
  Wait -->|Retry when idle| Gate
  Gate -->|Restart required| Restart[Wait for user restart]
  Restart -->|Clean start| Gate
  Gate -->|Expired catalog| Retry
  Gate -->|Revoked| Stop[Reject revoked release]
  Drain -->|Cleanup failed| Restart
```

目录检查失败时保留待生效更新。重试或启动时重新核验原版本和候选版本。原版本被撤销后立即停止提供服务。已撤销的候选版本不能取代仍符合条件的原版本。检查点过期、试运行中断、注册项发布失败时沿用[在线更新恢复规则](../../implemented/architecture/2026-12-29-official-plugin-online-updates.md)。只有新注册项已经可见，才能显示新版本正在运行。

## 可证伪假设与重审条件

若反复切换后仍有旧进程、提供方引用、MCP 调用或旧操作存活，撤回该归档的热切换资格。若多个窗口重复检查，或后台为版本未变的安装项拉取元数据，应先修复共享筛选逻辑，再考虑提高频率。若多个插件经常同时发版，重新评估逐条发送系统通知的做法。

## 考虑过的替代方案

每个版本都要另行手动续签，导致已发布的 GitHub Worker 未能启用。按插件 ID 继承权限会把授权交给不同的归档。只替换界面可能让新操作调用旧服务。各渲染进程自行轮询会重复请求，所有窗口关闭后也无法发现更新。复用客户端版本通知会把插件用户带到应用升级流程。

## 提案

### 随发布签署执行授权

在常规 [Changesets 发布](../../implemented/process/2026-12-30-official-plugin-changesets.md)中，依据已通过评审的合并提交及其验证过的构建结果，为每个新归档分别判定两项资格。证据绑定准确的源码 SHA 和 npm 完整性值。检查过程不持有发布凭据。受保护的签名作业核对证据与待上架产物是否一致。

- 声明了 Worker 且官方发布评审已覆盖其网络和存储使用、入口校验及静态回退行为时，自动授予 `worker` 资格。缺少声明或评审时保持关闭。
- 只有实际打包的版本通过反复激活和释放检查，才自动授予 `live` 资格。验证范围覆盖双窗口、打开的页面、执行中的命令和 MCP 调用、过期句柄，以及监听器和子进程的清理。仅用模拟版本通过测试，不能给其他归档授权。

某项证据缺失时，该项保持关闭。必要的构建、身份或完整性校验失败仍须中止发布。只有经评审的版本 PR 首次上架新摘要对应的归档时，才可自动新增这些授权。沿用现有签名方式，一起发布 `catalog.json` 和 `approvals.json`。保留仍有效的历史决策。重试、重放和[补签](../../implemented/bug-fix/2026-12-31-official-plugin-main-deployment.md)均不得恢复已撤回的授权。经过评审的 `renew` 可以单独撤回任一资格。撤销整个版本时，两项资格一并失效。

### 统一发现更新，沿用现有通知渠道

对每份安装了官方插件的用户配置，启动时先恢复安装状态，再计算可用更新。复用启动时已有的目录刷新结果。若所有官方插件均已停用，则补做一次检查。此后通过 [SchedulerService](../../../../src/main/core/scheduler/SchedulerService.ts) 每四小时检查一次。自动与手动检查重叠时，共用[目录客户端](../../../../src/main/features/plugins/package/official/OfficialPluginClient.ts)正在执行的刷新。退出时停止调度。手动检查独立于客户端升级，随时可用。

发布结果前核对当前安装状态。排除已卸载、内置、社区、不兼容、已撤销和已有待生效更新的条目。安装、确认、激活和卸载后刷新计数。若原安装版本已变，丢弃迟到的结果。检查失败不发通知，失败结果不能用于下载。目录返回 `304` 时仍刷新执行授权。

- 保留[扩展侧栏](../../../../src/renderer/pages/extensions/ExtensionsLayout.tsx)的已安装数量。可更新数量大于零时再单独显示，并使用本地化文案。所有窗口和插件详情共用同一份可用更新列表。
- 发布 `plugin-update` 通知，使用 `category: official` 和 `source: update`。遵循[相互独立的通知偏好](../../implemented/feature/2026-12-24-notification-center-os-decoupling.md)。通知中心默认开启，更新类系统通知默认关闭。两者都关闭时，侧栏仍展示可用更新。
- 展示插件名、已安装版本、目标版本和简短的纯文本更新摘要。发现新版本后，复用[发现页核验过的来源](../../implemented/feature/2026-12-30-official-plugin-discovery.md)，限制中英文版本历史的读取大小，只提取目标版本对应的条目。获取失败时仍展示名称和版本。可用更新无需等待版本说明。
- 即使通知中心关闭，也按用户配置、插件和目标版本持久记录提醒状态。合并并发请求，重启、忽略通知或目录续签后不重复提醒。后续版本单独记录。
- 两种点击路径均使用携带插件 ID 和版本的强类型[通知目标](../../../../src/shared/data/types/notification.ts)。即使只发系统通知，也能打开 `/app/marketplace/plugins/$pluginId` 对应的已安装插件。显示当前可用更新或待生效状态。目标过期或不可用时说明原因，不按旧版本执行操作。

### 说明更新何时生效

确认前，在核实过的权限差异旁展示预计生效时间。保留用户已拒绝的权限，新增权限须征得用户同意。安装状态或授权变化时丢弃预览。在插件锁内，释放旧实例前和提交前均须复核。按下表顺序采用首个匹配条件。如果生效时间变化，告诉用户原因和下一步操作。

| 条件 | 结果 |
| --- | --- |
| 插件已停用 | 保持停用。用户明确启用时再检查。 |
| 当前进程从未运行过此插件的任何版本 | 通过校验后启动已确认的候选版本，无需重启或热切换授权。 |
| 新旧归档均获 `live` 授权，所有资源可追踪且空闲 | 暂停接收新任务，释放旧实例，直接切换整个插件。 |
| 其余条件满足，但仍有页面打开或操作进行中 | 保留仍符合条件的旧实例。保存并关闭页面或等待操作结束后重试，无需再次下载。 |
| 任一版本缺少热切换授权、资源不可追踪或清理失败 | 说明需要全新启动的原因。保留待生效版本，等待用户下次重启。不得强制重启。 |

停用再启用不能清除执行历史。仅刷新授权时，可以在当前插槽恢复或停止 Worker，无需替换服务端。重试时重新检查新获得的热切换授权。

## 兼容性与迁移

沿用现有清单、目录、授权文件格式、用户权限和待生效记录。已支持执行授权校验的宿主刷新目录后即可采用新决策。定时提醒和可更新数量需要客户端包含本次功能。保留[手动维护](../../../../docs/dev/references/plugin/publishing.md#approve-worker-execution-and-live-updates)能力。对已经发布的 GitHub 1.1.0 和 1.1.1，先分别验证，再通过 `renew` 补充相应授权。无需重新发布 npm，也不能从新版本反推旧版本的资格。宿主可能长期持有 Git [注册的提供方](../../../../plugins/vcs/src/server/index.ts)。一旦运行过 Git，更新它仍须重启。社区包不会因此获得新权限。

## 验收标准

- AC1 — 经过评审的版本 PR 合并后，只给匹配的归档签署分别有证据支持的资格，无需第二次人工部署。产物不匹配时失败。重放和补签不能恢复已撤回的授权。（验证：发布工作流和本地分发演练）
- AC2 — 同一 GitHub 归档的授权改变后，可在静态概览和交互式概览间切换，包含目录返回 `304` 的情况。用户拒绝授权或执行授权过期时，Worker 不运行。（验证：Electron 打包试跑）
- AC3 — 启动检查、每四小时的检查和与之重叠的手动检查在双窗口间共享刷新。只统计有合格新版本的已安装官方插件，包含停用项。检查不下载归档。（验证：主进程调度与安装器测试）
- AC4 — 通知中心和系统通知的四种开关组合都按预期工作。同一用户配置中，每个插件的每个版本最多提醒一次，跨窗口、忽略通知和重启后都不再重复。下一个版本可以再次提醒。缺少译文或版本说明时，通知仍有实用信息。（验证：通知服务和 SQLite 测试）
- AC5 — 已安装数量与可更新数量分开。任一通知都能打开正确的详情，包含仅发系统通知的情况。已更新、待生效、已移除和已撤销的目标均不能触发过期下载。（验证：渲染进程和 Electron）
- AC6 — 空闲时切换，两个窗口看到同一代 GitHub 新实例。打开的评审页和执行中的 MCP 调用会推迟切换。结束工作后重试成功，无需重新下载，不丢失草稿或重放操作。（验证：Electron 打包试跑）
- AC7 — 已停用的插件保持停用。进程首次启用该插件时可应用候选版本。已运行的 Git、缺少热切换授权和清理失败均展示重启原因。重新启用不能绕过限制。（验证：主进程生命周期测试和打包试跑）
- AC8 — 网络故障、过期响应、版本撤销和激活中断都不会产生错误通知或激活未验证的版本。恢复时保留已提交的安装记录，遵守最新的权限决定。（验证：主进程故障注入和重启试跑）

## 风险

发布测试可能漏掉注册表之外的残留资源。保留运行时拒绝切换和独立撤回资格的能力。另一个窗口先完成更新时，后台检查可能留下过期操作。打开和确认时均须复核。系统通知可能在锁屏上暴露插件名称。继续由用户主动开启，排除工作区和账号详情。
