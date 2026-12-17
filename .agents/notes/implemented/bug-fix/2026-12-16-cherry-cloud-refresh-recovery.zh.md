# Agent Note: 恢复响应丢失的 Cherry Cloud 令牌刷新

Status: implemented

[English](2026-12-16-cherry-cloud-refresh-recovery.md) | 中文

## 问题

Cherry Cloud 在提交刷新时轮换 refresh token。响应丢失时，桌面端仍保存着已被消费的令牌。在本地代理后方断开的连接可能让 Chromium 或代理原样重发同一个已签名请求，Cloud 对这份副本返回 `409 REQUEST_REPLAYED`。桌面端原先只尝试一次刷新并直接返回失败：模型可用性检查失败，定时 Agent 任务在连续三次这类失败后暂停，下一次用已消费令牌刷新会得到 `401 AUTH_REQUIRED`，用户因此被退出登录。

## 决策

Cloud 在 60 秒内保留已提交轮换的恢复能力：携带旧令牌、新 `Cherry-Request-ID`、新时间戳和新签名的刷新请求会拿到同一套轮换后的令牌。`refreshSession` 在该窗口内以有界退避重试 `409 REQUEST_REPLAYED`、5xx、Chromium `net::ERR_*`、fetch `TypeError` 和超时失败。每次尝试的超时不超过窗口剩余时间。新令牌集持久化之前一直保留旧令牌，其他拒绝仍只尝试一次。服务停止会结束退避。每次失败的尝试都会记录请求 ID、状态码和 `Cherry-Error-Code`，退出登录也会记录原因。

## 备选方案

Cloud 可以对重复的 `Cherry-Request-ID` 直接返回原来的令牌集。Cloud 拒绝了这个方案，因为它会削弱设备签名的防重放保护，还需要按请求 ID 缓存令牌。只在 `409` 时重试，会让同样可能发生在轮换提交之后的网络失败和超时，在窗口过后把用户退出登录。

## 影响

Cloud 或网络故障期间，一次刷新最多可能等待约 60 秒，而不是立即失败。调用方仍按各自的截止时间停止，刷新在后台继续。此修复之前的版本在刷新响应丢失后仍会失去会话。

## 验证

- Regression — `CherryCloudService.test.ts`“recovers a rotation whose refresh response was lost”：409、503、`net::ERR_CONNECTION_CLOSED`、`TypeError` 和超时都能用同一个 refresh token 和新请求 ID 恢复。
- Regression — `CherryCloudService.test.ts`“stops recovering a lost refresh at the end of the recovery window”和“does not retry a lost refresh after the service stops”：恢复窗口和服务停止会限制重试。
