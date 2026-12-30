# Agent Note: 频道重连的职责归属

Status: implemented

[English](2026-12-27-channel-reconnect-ownership.md) | 中文

## Problem

长时间断网曾导致频道在网络恢复后仍然离线，直到用户手动重连。

## Current behavior and evidence

[启动重试决策](../../archived/bug-fix/2026-11-02-channel-startup-retries.md)覆盖了 `ChannelAdapter.connect()` 抛错的情况。调用成功返回时，频道仍可能在等待握手、轮询启动或扫码登录。过去 Discord、Slack、Telegram 和飞书重试 50 次后停止，QQ 重试 100 次后停止。模拟断网 110 分钟时，飞书连同首次连接共尝试握手 51 次，此后一直离线。

## Bounded context and domain model

每个频道在一个配置版本下只有一个期望连接。传输可在该版本内中断并恢复。消息投递、交互登录和本地 Web 服务各有独立的生命周期。

## Ownership and boundaries

`ChannelManager` 读取连接意图。`ChannelRuntime` 调度应用层重试。适配器执行单次尝试、判断协议结果并保留会话状态。SDK 自行恢复传输期间保持控制权，直至停止尝试。

## Invariants

每个频道最多有一次待执行的重试。各次尝试串行执行并检查当前意图。单独的断开状态不会触发重试。已退出的适配器不能安排后续工作或发布结果。

## Lifecycle, failure, and recovery

首次连接失败或传输中断计为第 1 次失败。前 9 次重试的等待上限依次为 1、2、4、8、16、32、60、60、60 秒，每次在该档上限的 90% 到 100% 之间随机取值。从第 10 次失败起，每次随机等待 10 到 12 分钟。只要频道仍然启用，重试就会继续。

自首次失败满两小时后，每次遇到可重试的错误，频道状态都会在最新错误旁提醒用户检查配置。重试定时器只负责启动下一次尝试，因此在等待期间满两小时时，频道状态保持不变。

网络从离线恢复或系统唤醒时，提前执行一次待处理的重试，保留失败次数和已持续的时间。Telegram 在轮询启动期间或运行中自行处理唤醒，等上一次轮询结束后再启动下一次。

一次连接尝试涵盖旧连接清理、加载适配器、协议启动和失败后的清理。运行时将此期间的恢复信号合并，当前尝试因临时故障失败时立即补试一次。中途上报未连接会保留信号。连接就绪、出现终止性错误或连接意图变更时，信号作废。清理旧连接失败后，必须等清理成功才能启动替代连接。重试期间保留最近的错误和已有的提醒。

运行时在连接前重新检查连接意图。如果重试时读取失败，运行时按退避策略等待，再次读取成功后才能建立连接。连接就绪时立即上报状态，连续稳定连接 30 秒或显式协调时重置失败记录。停用和销毁会取消待执行及进行中的尝试。

明确的凭据错误、Discord 致命关闭码和企微连接被顶替需要用户处理，联网和唤醒不会触发重试。飞书在换取令牌时，若平台明确拒绝应用 ID 或密钥（包括应用不存在或已停用的 [10014](https://open.feishu.cn/document/server-docs/api-call-guide/generic-error-code)），则停止自动重试。SDK 也会把限频和 HTTP 403 归为 `permission_denied`，因此只收到这个标记时仍会重试。SDK 自行恢复和交互式扫码不消耗次数。钉钉在五分钟内未恢复时将重试交还运行时，企微在 SDK 耗尽传输重试次数时交还。

Telegram 注册命令时如果凭据被拒，调用方会收到失败。Slack 在两个启动接口收到 `not_allowed_token_type` 时都视为凭据错误。企微收到订阅拒绝后立即停止。如果调用方仍在等待鉴权，本次连接会返回凭据错误。后续 SDK 自行恢复时若鉴权失败，频道通过连接状态报告错误。SDK 默认的认证重试累计等待 31 秒，超过 30 秒的启动期限，会让运行时在 SDK 报告失败前重新创建客户端。

如果 QQ 以 `INVALID_SESSION` 或[关闭码 4006、4007](https://github.com/tencent-connect/bot-docs/blob/645787a45937e5d9c4f0f61afefdffde0f38696e/docs/develop/api-v2/dev-prepare/error-trace/websocket.md) 拒绝 `RESUME`，适配器会清除旧会话，立即向同一网关新建连接并尝试一次 `IDENTIFY`。重新登录沿用原握手期限。再次被拒后按正常策略退避。

## Falsifiable assumptions and revisit conditions

恢复连接依赖当前适配器的会话和去重状态。若已退出的 SDK 在取消后仍能重连或投递回调，需要重新评估交接方式。

## Alternatives considered

只删除次数上限会留下五套调度器。每次断线都重建适配器会丢失会话恢复信息。对每个断开状态都重试会与存活的 SDK 会话争用连接。

如果连续失败 10 次或超过固定时长就停止重试，DNS 或平台恢复时可能没有网络事件，频道会一直离线。每次握手成功就清零会让频繁断开的连接反复使用最短的重试间隔。

## Decision

本决策将 11 月 2 日的自动恢复策略扩展到传输中断，并限制长期重试的频率。`ChannelRuntime` 用一个重试定时器和已有协调器处理连接抛错和适配器明确上报的恢复方式。`resume` 保留适配器及会话，`restart` 立即隔离旧适配器并在退避后替换，`manual` 取消自动恢复。Discord、Slack 和 QQ 从查询网关到协议就绪总共最多等待 30 秒。飞书 SDK 初次握手同样限时 30 秒。超时后适配器关闭连接并忽略迟到的回调。

## Compatibility and migration

不新增 IPC、设置、持久化状态或依赖。回退后恢复原有重试次数上限。

## Consequences

长时间断网时，已启用的频道仍会低频尝试连接。如果平台恢复时没有网络事件，下一次尝试最多需要等 12 分钟。

## Verification

- AC1 — `ChannelRuntime.test.ts` 验证随机退避、低频重试和稳定连接时长。`ChannelManager.test.ts` 验证退避和连接期间的联网恢复、系统唤醒，以及满两小时后的首次失败才触发提醒。`FeishuAdapter.test.ts` 验证长时间断网后即使没有网络事件也能恢复。
- AC2 — `ChannelRuntime.test.ts` 验证合并请求、旧连接清理失败、适配器加载失败和连接意图读取失败后的恢复，以及重试期间的状态、停用和销毁。`ChannelManager.test.ts` 验证重试前检查 Agent 归档状态。`FeishuAdapter.test.ts` 验证配置变更能替换卡住的重试。
- AC3 — Discord、QQ 和 Slack 适配器测试验证网关请求和握手超时、会话延续及消息重投。QQ 测试覆盖会话恢复被拒后只立即重新登录一次。`FeishuSdkLifecycle.test.ts` 验证限频、原因不明的 HTTP 错误和应用凭据被拒的处理差异。明确的凭据错误会停止重试，包括 Discord 网关的 HTTP 401。
- AC4 — `TelegramAdapter.test.ts` 覆盖轮询冲突、唤醒和取消。`ChannelManager.test.ts` 验证 grammY 启动时收到唤醒信号会等旧轮询结束。飞书和微信的适配器测试覆盖 SDK 自恢复和二维码过期。钉钉和企微的适配器测试验证中途断开时会保留恢复信号，直到 SDK 交还重试权。本机 WebSocket 服务接受企微 SDK 的首次订阅，拒绝下一次订阅。测试验证手动重连返回失败，且不会自动重试。另一项测试验证 SDK 自行恢复时若鉴权失败，也会停止重试。
