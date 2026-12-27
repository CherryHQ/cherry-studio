# Agent Note: 允许 DeepSeek Harness WebUI 缓慢启动

Status: implemented

[English](2026-12-13-dsh-startup-timeout.md) | 中文

## 问题

30 秒的启动超时会中止 Windows 上原本可以成功的 WebUI 启动。实测最慢的一次在 96.8 秒时报告就绪，将启动超时设为 180 秒后可以成功启动。[Issue #23820](https://github.com/CherryHQ/cherry-studio/issues/23820#issuecomment-6825952583)

## 决策

默认等待 180 秒，并从解析后的运行时环境读取 `CHERRY_DSH_START_TIMEOUT_MS`。默认时限覆盖已报告的慢启动，并为 HTTP 就绪检查留出时间。覆盖值必须是 Node.js 定时器支持范围内的整数毫秒数。参见[本地智能体运行时](../../../../docs/dev/references/ai/local-agent-runtime.md)。

## 考虑的替代方案

- 添加设置项能让用户更容易找到此配置，同时也会为特定机器上的运行时问题引入一个需持久化的偏好设置。
- 提高固定时限能帮助已报告问题的机器，但其他用户如果需要更长的时限，仍需等待新版本。
- 自适应超时需要在首次启动完成前获得可靠的启动耗时估计。

## 影响

正常启动在就绪检查成功后立即返回。使用默认时限时，始终没有就绪信号的进程可能要等三分钟才会超时。退出 Cherry Studio 会取消尚未完成的启动。更改环境变量后需要重启 Cherry Studio。

## 验证

- Regression — `DeepSeekHarnessService.test.ts` 模拟 97 秒后就绪，并验证默认时限、环境变量覆盖、无效值和超时后的清理。
