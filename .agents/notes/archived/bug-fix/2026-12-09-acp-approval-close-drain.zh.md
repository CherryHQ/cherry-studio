# Agent Note: 关闭 ACP 会话时等待对端读取审批回复

Status: implemented

[English](2026-12-09-acp-approval-close-drain.md) | 中文

## Problem

ACP 对端可能先结束已取消的提示轮次，随后才读取已写入 stdin 的待处理审批回复。在 POSIX 上立即终止进程可能丢失这条仍在缓冲区里的回复。

## Decision

关闭时，桌面端结束 ACP 对端的 stdin，最多等待 150 毫秒，再终止 POSIX 进程组。Windows 原有的关闭流程已包含这段等待。

## Alternatives considered

- 等待本地写入完成后终止进程组。写入完成时，回复仍可能留在管道中等待对端读取。

## Consequences

对端有时间读取取消回复。清理仍向进程组发送信号，即使对端读到 EOF 后已退出。对端无响应时，关闭最多增加 150 毫秒。

## Verification

- Regression — `connections.test.ts` 中的对端在结束已取消的提示轮次后暂停 75 毫秒，复现回复丢失。修复后对端记录了取消回复，macOS 上的 276 项连接测试全部通过。
