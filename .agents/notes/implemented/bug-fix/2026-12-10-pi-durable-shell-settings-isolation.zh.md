# Agent Note: 隔离 Pi Durable 与独立 Pi 的 Shell 设置

Status: implemented

[English](2026-12-10-pi-durable-shell-settings-isolation.md) | 中文

## 问题

在 Windows 上，桌面驱动曾读取独立 Pi 的 `~/.pi/agent/settings.json` 中的 `shellPath`。填写 `powershell.exe` 等路径会在建立连接时触发 Bash 路径校验错误，智能体来不及请求模型或使用[独立的 PowerShell 工具](2026-11-10-pi-windows-powershell.md)。

## 决策

在 Windows 上用 Cherry 现有的 Git Bash 发现逻辑设置 Bash 路径。设置文件由独立 Pi 管理，桌面驱动启动时无需读取它。

## 考虑过的替代方案

- 遇到无效设置时回退到自动发现。有效路径仍会让独立 Pi 决定桌面智能体使用哪个 Shell。
- 改善错误提示或提供重置功能。会话启动仍依赖外部设置。

## 影响

独立 Pi 用户可以保留现有设置。此前通过该文件为桌面智能体指定自定义 Bash 路径的用户，现在会使用 Cherry 的 Git Bash 发现逻辑。Windows 仍提供独立的 PowerShell 工具。

## 验证

- 回归 — Windows 上的 `PiDurableRuntimeConnection.native.test.ts` 覆盖 Git Bash 发现未返回路径、独立 Pi 设置指向 PowerShell 的情形。智能体成功启动，执行涉及 Unicode 文件路径的 PowerShell 命令，从配置的 PATH 找到命令，并保留原有设置内容。
