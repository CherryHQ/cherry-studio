# Agent Note: 已启用本地智能体 CLI 自动更新

Status: implemented

[English](2026-12-18-local-agent-cli-auto-update.md) | 中文

## Problem

此前智能体服务仅在用户打开某个智能体详情页时检查新版本，且每次都需要手动点击更新按钮。已启用的 CLI 因此容易落后于上游版本，直到用户主动回到设置页查看并升级。

## Decision

新增全局偏好 `feature.code_cli.auto_update`，默认值为 `true`，在智能体服务左侧栏底部（`LocalAgentDirectory`）提供勾选框控制。

由主进程 `LocalAgentInstallService` 统一负责自动更新：

- 应用就绪后（`onAllReady`）通过 `SchedulerService` 调度后台检查（启动延迟 30 秒，之后每 4 小时并带 ±15% 抖动）。关闭开关时注销定时任务，重新勾选时立即触发一次检查。
- 打开智能体详情页触发版本检查（`getVersion(..., true)`）或创建、启用、恢复本地智能体（`onLocalAgentEnabled`）时，若满足条件也会自动触发升级。
- 自动更新仅覆盖**已启用**、未配置 `executableOverride` 且支持应用内升级（`canUpgrade`）的 CLI；未启用的 CLI 仍仅保留手动更新提示。
- 绝不中断活跃会话：若该预设存在运行中的会话，则跳过本次自动升级并在后续检查重试，不记为失败版本。非忙碌导致的安装失败按 `(presetId, targetVersion)` 在单周期内去重，直到下一个定时周期、用户手动点击升级或重新勾选开关时清除。
- 进行中的安装与升级状态同步写入共享缓存 `feature.local_agent.installing`，让智能体服务页面实时展示后台升级进度。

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
