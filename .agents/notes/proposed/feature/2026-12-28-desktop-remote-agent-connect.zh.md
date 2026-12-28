# Agent Note: 从桌面端访问远程智能体

Status: proposed

[English](2026-12-28-desktop-remote-agent-connect.md) | 中文

## Problem

笔记本用户需要查看工作站上的智能体历史记录和运行中的工具，无需复制项目或传输屏幕画面。

## Proposal

复制现有邀请的 JSON。客户端主进程通过直连或中继验证固定的主机身份并申请智能体访问权限。使用 safeStorage 或私有文件一起保存独立的客户端密钥和授权。会话投影仅保留在内存中，重连后从检查点重建。主机负责命令、审批和文件。

## Alternatives considered

将会话复制到 SQLite 会造成多个写入方竞争。共享屏幕会暴露无关应用。

## Acceptance criteria

- AC1 — 桌面端可配对、重启并通过直连或中继重新连接，同时拒绝不同的主机密钥 (verification: unit)
- AC2 — 用户可切换计算机、创建会话、上传、发送、审批和取消，并保留远程历史记录 (verification: renderer)
- AC3 — 断流后可恢复连接，不会重复执行命令或写入客户端智能体数据表 (verification: unit)

## Risks

剪贴板历史可能保留邀请密钥。批准前请核对验证码。密钥链不可用时，仅靠文件权限保护的安全性较低。
