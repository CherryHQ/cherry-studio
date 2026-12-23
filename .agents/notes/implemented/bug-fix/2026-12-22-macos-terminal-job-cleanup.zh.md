# Agent Note：确认终端清理并恢复执行额度

Status: implemented

[English](2026-12-22-macos-terminal-job-cleanup.md) | 中文

## 问题

在 #29618 的复现场景中，启用作业控制的 Shell 退出后，同一会话中的其他进程组仍可能运行。重试只向根进程组发信号，无法停止这些作业。四条这样的管道就会耗尽对话额度。

## 决策

在 macOS 和 Linux 上，用户显式关闭、停止任务和关闭终端允许管理程序在强制终止阶段停止会话内的剩余进程。根进程并发退出时保留该意图。管理程序在 macOS 上取得 Mach 审计令牌，在 Linux 上取得 pidfd，然后重新核对会话归属，再向已核实身份的任务发送信号。只有扫描确认会话为空且辅助程序已关闭，才能确认清理完成。

观察流中断时，原 Host 仍可能封闭准入并清理资源。Main 在退役前向它请求一次最终清理证据。各平台共用这条路径。5.5 秒的预算覆盖 5 秒清理窗口及 IPC 往返。每条确认只释放对应的占用记录，并保留 Main 已知的命令结果。

各平台的辅助程序仅在建立控制连接和创建子进程前使用退出码 72。若 Windows 上加入 Job 失败，辅助程序终止挂起的子进程，等进程句柄确认退出后才报告 `no_child`。发送最终事件后，辅助程序半关闭连接，最多用一秒接收并发的停止请求，降低 Winsock 清理时丢失事件的风险。超时本身不能确认清理。

## 考虑过的替代方案

复用保存的 PID 可能误停其他进程。让占用记录过期会使仍在使用的文件失去保护。Shell 退出时自动停止所有作业会改变后台命令行为。

## 影响

Shell 自然退出时沿用原有策略。无法核实身份的作业在清理确认前仍占用额度并保留工作区保护，包括 Linux 缺少 pidfd 支持的情况。若 Host 无法响应，当前运行期间保留未确认的占用记录，不另建恢复通道。

## 验证

- Regression — `TerminalService.native.test.ts` 用独立作业占满四条管道，验证重试可恢复准入且不会释放其他作业。
- Regression — `TerminalHost.native.test.ts` 覆盖真实作业控制和身份查询被拒的情况。`terminalCleanupModel.test.ts` 用有界模型检查停止意图、身份与会话已清空的证据。
- Regression — `TerminalService.native.test.ts` 通过注入观察流中断，覆盖额度恢复、部分回执、身份不匹配、未确认和超时。
- Regression — `ManagedProcess.native.test.ts` 在 Windows 上覆盖短命令与停止请求并发的管道和 ConPTY 场景，以及控制连接、创建进程和加入 Job 失败。
- Regression — `ManagedProcess.native.test.ts` 在 POSIX 上验证显式关闭交互式 PTY 能停止后台作业，并验证 fork 前连接失败可以释放额度。
