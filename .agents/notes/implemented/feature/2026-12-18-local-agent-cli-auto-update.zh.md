# Agent Note: 已启用本地智能体 CLI 自动更新

Status: implemented

[English](2026-12-18-local-agent-cli-auto-update.md) | 中文

## Problem

此前智能体服务仅在用户打开某个智能体详情页时检查新版本，且每次都需要手动点击更新按钮。已启用的 CLI 因此容易落后于上游版本，直到用户主动回到设置页查看并升级。

## Decision

新增全局偏好 `feature.code_cli.auto_update`，默认值为 `true`，在智能体服务左侧栏底部（`LocalAgentDirectory`）提供勾选框控制。

由主进程 `LocalAgentInstallService` 统一负责自动更新：

- 应用就绪后（`onAllReady`，以及服务 `restart()` 后的 `onReady`）订阅 `PreferenceService` 偏好变更，并通过 `SchedulerService` 调度基于 `SingleFlight` 的后台检查（启动延迟 30 秒，之后每 4 小时并带 ±15% 抖动）。关闭开关时释放调度句柄，重新勾选时立即触发检查（若当前扫描正在运行则登记一次尾随补扫）。
- `ai.local_agents.version`（`getVersion`）默认保持纯只读查询，仅智能体服务详情页通过 `autoUpgrade: true` 显式启用自动升级；创建、启用或恢复本地智能体（`onLocalAgentEnabled`）时也会在满足条件时触发自动升级，而对话内的升级提示条（`AgentErrorUpgrade`）保持只读查询并同步共享升级状态。
- 自动更新仅覆盖**已启用**、未配置 `executableOverride` 且支持应用内升级（`canUpgrade`）的 CLI；未启用的 CLI 仍仅保留手动更新提示。
- 执行自动升级前，`maybeAutoUpgrade` 会复查当前已安装版本，避免延迟返回的版本查询重装或降级刚被其他流程升级完毕的 CLI；升级进程以退出码 `0` 结束后会再次核验实际已安装版本，若版本未推进至 `targetVersion`（例如上游稳定通道滞后或被前序 `PATH` 旧二进制遮蔽），则将 `(presetId, targetVersion)` 记入本周期失败去重，防止陷入无限升级循环。
- 绝不中断活跃使用：若该预设对应的托管 CLI Gateway/WebUI 宿主正在启动或运行（`isAgentHostRunning`），或内存追踪会话在 `{ scope: 'idle' }` 或 `{ scope: 'archive' }` 作用域下处于忙碌状态，则在升级前及关闭空闲热连接前推迟升级并在后续检查重试，不记为失败版本。真实的安装失败通过 `busyInstallResults` 与忙碌推迟精确区分，按 `(presetId, targetVersion)` 在单周期内去重，直到下一个定时周期、用户手动点击升级或重新勾选开关时清除。
- 进行中的安装与升级操作统一归一为规范 `LocalAgentPreset['id']` 键并写入共享缓存 `feature.local_agent.installing`，使智能体服务页面（排除 `cursor` 与配置了 `executableOverride` 的项）及对话升级提示条实时展示后台升级进度，同时不会在后台自动升级时锁死高级设置抽屉的关闭操作。

## Alternatives considered

- 在每个 CLI 详情页头部或高级设置里分别放独立勾选框被放弃，因为用户通常希望用一个默认开启的全局开关管理所有已启用的 CLI，而无需逐个配置。
- 自动更新本机所有已检测到的 CLI（含未启用项）被放弃，以避免改动用户并未在 Cherry Studio 中启用的第三方工具。
- 仅在渲染进程触发自动升级被放弃，因为多窗口可能重复触发，且用户不打开设置页就无法在后台完成更新。

## Consequences

已启用的 CLI 无需手动操作即可自动保持最新；需要固定版本的用户可取消全局勾选或设置 `executableOverride`。后台升级复用与手动升级相同的包管理器归属校验与空闲会话保护，完成后通过广播 `binary.availability_changed` 静默刷新界面版本。

## Verification

- AC1 — `src/renderer/pages/localAgents/components/__tests__/LocalAgentDirectory.test.tsx`：验证 `feature.code_cli.auto_update` 默认勾选、切换持久化，以及共享缓存 `feature.local_agent.installing` 的后台升级进度展示。
- AC2 — `src/main/services/cliHost/__tests__/LocalAgentInstallService.test.ts`：验证已启用 CLI 在版本检查时自动升级，并跳过未启用、配置了 `executableOverride` 或关闭自动更新开关的情况。
- AC3 — `src/main/services/cliHost/__tests__/LocalAgentInstallService.test.ts`：验证活跃会话期间跳过升级且空闲后正常升级，失败版本在周期内去重并在下个定时周期重试，以及过期的定时版本查询在另一条升级完成后不会重装。
- AC4 — `src/main/services/cliHost/__tests__/LocalAgentInstallService.test.ts` 与 `src/main/ipc/handlers/__tests__/ai.test.ts`：验证启动定时调度、偏好变更响应与启用时的触发钩子，包括 `ai.local_agents.update_settings`、`ai.agent.create`、`ai.agent.restore` 的生产安装通知。
