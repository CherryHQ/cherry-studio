# Agent Note: 本地 Web 服务进程

Status: implemented

[English](2026-12-28-local-web-process.md) | 中文

## 问题

CodeBuddy、本地智能体 Web UI、Hermes Dashboard、DeepSeek Harness 和 OpenClaw 原先都通过 `ProcessManager.spawn()` 启动进程，还要分别跟踪子进程、等待页面可用，并清理启动失败的进程。其中三个服务分配本机回环端口的方式相同。当停止请求与就绪探测并发，或子进程只发出 close 事件时，各服务对进程归属的判断并不一致。

用户可能已经自行启动了 CodeBuddy 或 OpenClaw。发现地址后，Cherry 可以打开页面。只有 Cherry 自己启动的子进程才能由 Cherry 停止。

## 决策

在现有生命周期服务内，每个受管进程 ID 对应一个 `LocalWebProcess` 实例。本地智能体的每个预设各用一个实例。统一串行启动、取消、通过 `ProcessManager` 创建子进程、就绪超时、进程事件和停止清理。保留现有进程注册表及应用退出时的兜底清理。

各服务判断能否复用现有地址以及如何确认就绪，继续负责启动环境、认证、缓存更新、失败信息、配置回滚及[模型凭据的生命周期](../architecture/2026-11-27-local-agent-launch-model-binding.md)。OpenClaw 保留会话租约、强制停止策略和端口检查。崩溃时沿用各服务的退出行为，不自动重启。

## 考虑过的替代方案

独立启动器便于看清协议差异，但会重复实现取消和清理。将发现和健康检查放入 `ProcessManager` 会让所有受管进程都依赖 HTTP，还可能把可访问的端口误当作自有子进程。

## 影响

`ProcessManager` 仍是唯一的进程注册表。停止会取消先前排队和进行中的启动。就绪检查失败时，清理只针对本次启动的子进程。句柄在创建失败、退出或仅收到 `close` 时通知服务，旧进程的迟到事件不会改变新进程的状态。

## 验证

- AC1 — `LocalAgentWebUiService.test.ts` 和 `CodeBuddyWebUiService.test.ts` 验证停止会取消排队的启动，不同预设的端口可独立释放。
- AC2 — 五个服务的测试验证页面认证、分段输出的 Kimi 令牌、Hermes 主目录、DeepSeek 令牌交换和 OpenClaw 冷启动。
- AC3 — `HermesDashboardService.test.ts` 和 `OpenClawService.test.ts` 验证创建失败后可重试、预检和探测可取消、延迟退出仅终止一次，以及仅收到关闭事件后迟到的成功响应无效。
- AC4 — `CodeBuddyWebUiService.test.ts`、`OpenClawService.test.ts` 和 `LocalAgentInstallService.test.ts` 验证外部服务复用、停止权限及卸载时的端口检查。服务测试覆盖意外退出后的状态与诊断。
