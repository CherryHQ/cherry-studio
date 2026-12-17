# Agent Note: 按客户端 ID 定向接收官方公告

Status: implemented

[English](2026-12-15-announcement-targeting.md) | 中文

## Problem

桌面端此前拉取公告时未发送安装 ID，服务端只能返回全量公告。每轮拉取可能有多页，每页返回的总数都取决于接收范围。

## Decision

`OfficialAnnouncementService` 每轮通过 `getClientId()` 读取一次现有安装 ID。每一页 `GET /api/announcements` 请求都在 `Client-Id` 中发送该 ID。服务端先按已发布名单、产品、平台和语言筛选，再统计总数和分页。

## Alternatives considered

现有安装 ID 已足以用于定向投递。增加能力请求头或设置最低版本号都需要客户端与服务端额外协调。

## Consequences

未发送 ID 的客户端仍然只能收到全量公告。只要发送的 ID 匹配，任何版本的客户端都符合 ID 筛选条件。客户端 ID 无法证明身份。定向只影响后续响应，已保存的通知不会被删除。

## Verification

- AC1 — `NotificationService.test.ts` 检查同一轮拉取的两页都携带相同的 ID，且 URL 不含 ID。
- AC2 — 与本地 Go 服务的 HTTP 联调测试验证未带 ID 时只返回全量公告，ID 匹配的客户端还会把定向公告写入 SQLite。
