# Agent Note: Linux 更新重启后仍可重试安装

Status: implemented

[English](2026-12-21-linux-update-relaunch.md) | 中文

## Problem

[问题 #29393](https://github.com/CherryHQ/cherry-studio/issues/29393) 报告重启后的进程继承了 NoNewPrivs，导致下一次更新时 pkexec 失败。具体设置该标志的位置仍未确认。每次 dpkg 失败都调用 apt-get 可能掩盖授权失败。安装前就将应用标记为正在退出，也会改变安装失败后关闭窗口的行为。

## Decision

Linux 打包版在 AppImage 之外的更新路径中调度辅助进程，等待旧进程退出。若已设置 NoNewPrivs 且 systemd 用户管理器可用，则通过它请求启动。更新器负责退出流程。应用收到原生更新退出事件后才标记退出，并向主窗口报告安装错误。

仅当 dpkg 返回退出码 1 且报告配置阶段缺少依赖时才修复。将 LC_ALL=C 放入提权后的命令，即使授权工具过滤调用者的环境变量，也能识别该诊断。

## Alternatives considered

仅使用脱离父进程的子进程仍会继承已有的限制。要求用户手动重启会中断自动更新。取消后重试可能再次弹出授权提示。

## Consequences

用户管理器本身也可能受限。请求被拒时，降级启动的子进程可能保留该标志。请求获接受也不能保证程序启动。35 秒的等待上限覆盖了 30 秒的退出时限，但仍可能遇到未释放的单实例锁。

## Verification

- Regression — `linuxUpdaterPatch.test.ts` 使用已安装的更新器检查授权失败、锁冲突、信号中断、依赖修复与重启。
- Regression — `Application.relaunch.test.ts`、`AppUpdaterService.test.ts` 与 `useAppUpdateHandler.test.ts` 检查调度、退出时机和错误反馈。连续两次打包更新与桌面授权仍需 Linux 实机验证。
