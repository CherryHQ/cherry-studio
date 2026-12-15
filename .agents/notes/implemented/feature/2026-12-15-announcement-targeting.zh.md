# Agent Note: 声明支持按客户端 ID 定向接收官方公告

Status: implemented

[English](2026-12-15-announcement-targeting.md) | 中文

## Problem

客户端 ID 用于向指定安装实例投递公告。旧版客户端可能为其他用途发送 ID，但尚不支持定向公告。每轮拉取可能有多页，每页返回的总数都取决于接收范围。

## Decision

`OfficialAnnouncementService` 每轮通过 `getClientId()` 读取一次现有安装 ID。每一页 `GET /api/announcements` 请求都在 `Client-Id` 中发送该 ID，并携带 `X-Announcement-Targeting: 1`。服务端先按已发布名单、产品、平台和语言筛选，再统计总数和分页。

## Alternatives considered

仅凭 ID 判断会让旧版客户端意外收到定向公告。按版本号判断会把支持能力与特定发布分支绑定。显式声明能力也适用于回移了该功能的版本。

## Consequences

未声明支持的客户端继续接收全量公告。支持定向公告的客户端每轮都会向公告服务发送安装 ID。请求头无法证明身份。定向只影响后续响应，已保存的通知不会被删除。

## Verification

- AC1 — `NotificationService.test.ts` 检查同一轮拉取的两页都携带相同的 ID 和能力声明，且 URL 不含 ID。
- AC2 — 与本地 Go 服务的 HTTP 联调测试验证仅带 ID 时只返回全量公告，带有能力声明且 ID 匹配的客户端还会把定向公告写入 SQLite。
