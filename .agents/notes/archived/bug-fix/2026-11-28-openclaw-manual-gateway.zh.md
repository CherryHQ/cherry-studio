# Agent Note: 保持手动启动的 OpenClaw 网关运行

Status: implemented

[English](2026-11-28-openclaw-manual-gateway.md) | 中文

## 问题

打开智能体服务时，后台可能通过 OpenClaw 网关执行 ACP 探测。探测释放租约时会停止网关，即使用户已经为 WebUI 手动启动了该网关。

在 [Windows 桌面回归](https://github.com/CherryHQ/cherry-studio/actions/runs/47907332790/job/146940224229)中，打开健康网关的 WebUI 时再次触发了配置校验。校验子进程超时，导致控制台未能打开。

在 [macOS 桌面回归](https://github.com/CherryHQ/cherry-studio/actions/runs/47921745956/job/146990645092)中，健康探测将网关报告为已停止，但 Cherry 仍托管该进程。关闭控制台后，停止按钮消失了。

## 决策

在网关进程上记录显式启动状态。ACP 租约复用该进程，最后一个租约结束后，进程继续运行。

如果 Cherry 仍托管着健康的网关，且其端口和所选模型与请求一致，就直接保留该进程。正常启动路径仍会校验配置，包括所选模型变化、需要替换进程的情况。

只要 Cherry 仍托管该进程，就继续提供**停止服务**。网关健康状态仍决定能否打开 WebUI。

## 考虑过的替代方案

- 跳过设置页的后台探测仍会在聊天会话释放租约时触发同样的停止行为。
- 延长配置校验时限，仍会在打开健康进程的控制台前执行启动检查。

## 影响

为 ACP 会话启动的网关仍在最后一个租约结束后停止。用户可以通过**停止服务**结束显式启动的网关。进程退出时清除启动记录。

## 验证

- Regression — `pnpm test:main src/main/services/__tests__/OpenClawService.test.ts`: ACP 租约结束后，显式启动的进程继续运行，用户主动停止时进程退出。
- Regression — 同一套件覆盖预检命令不可用时保留健康网关的请求。ACP 租约释放后，原进程继续运行。
- Regression — `pnpm test:renderer src/renderer/pages/code/__tests__/CodeCliPage.test.tsx` 验证健康探测失败后，仍可停止 Cherry 托管的网关。
