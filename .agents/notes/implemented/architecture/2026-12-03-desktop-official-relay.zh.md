# Agent Note: 桌面官方与自建 Relay 准入

Status: implemented

[English](2026-12-03-desktop-official-relay.md) | 中文

## Problem

[桌面 Relay 和 P2P 接入](https://github.com/CherryHQ/cherry-studio/pull/26196) 支持用户配置 HTTPS origin。Cherry 官方 Relay 在升级 WebSocket 前要求短期访问许可。桌面需要接入官方服务，并继续支持自建和直连。

## Decision

Relay 开关默认关闭，提供官方和自建两种模式。新配置优先选官方，未设置模式但已经保存自建地址时沿用自建。保存地址不启用 Relay，切换模式时保留自建地址。主进程解析实际地址，并向设置和配对提供已在线的端点。

新增 `OfficialRelayAccessService`，在 `CherryCloudService` 和 `RemoteAccessService` 初始化后注册官方路由。设置与连接生命周期仍由 `RemoteAccessService` 持有。LAN 和自建 Relay 沿用原启动依赖。Cloud 持有账号、设备签名和会话范围。Relay socket 适配器执行监听及接入握手。

用当前登录的国内或海外 Cloud origin 匹配官方 Relay。两个官方 origin 都要求准入，无论从哪个设置入口输入。复用 Product Session 和设备签名 v2，发送空请求体的 `POST /api/v1/relay/grants`。校验目标 origin 和过期时间，在账号会话与目标 origin 范围内合并并发请求和内存缓存。账号变化时作废旧许可和在途结果，撤下旧官方监听和未完成的接入。

使用已发布的 Relay client 和 protocol 包。监听和接入采用同一官方路由，通过 WebSocket 子协议携带 Grant。握手拒绝时在当前尝试内补签一次。未登录或缺权益时等待用户或账号变化，临时网络失败沿用现有退避。Grant 自然过期不会关闭已建立的 socket。延用 Noise、设备批准、二维码载荷和 [P2P 传输契约](2026-11-05-remote-p2p.md)。

## Alternatives considered

将 Cloud 加为远程访问的启动依赖，会让自建和直连等待 Cloud 恢复。独立准入服务可以保持启动边界，让两种地址复用同一传输适配器。

## Verification

- AC1 — 官方与自建 Relay 模式切换、保留已保存自定义地址、发布就绪配对端点及未登录下 LAN/自建可用由 `src/renderer/components/DeviceConnectionsPanel/RemoteRelaySettings.tsx`、`src/renderer/components/DeviceConnectionsPanel/useRelayPreferences.ts` 与 `src/main/services/remoteAccess/RemoteAccessService.ts` 实现，并由 `src/renderer/components/DeviceConnectionsPanel/__tests__/DeviceConnectionsPanel.test.tsx` 与 `src/main/services/remoteAccess/__tests__/RemoteAccessService.test.ts` 验证。
- AC2 — 中国区/全球区官方 Relay 源映射与经由 WebSocket 子协议传递准入 grant、同时保留自建握手由 `src/main/services/remoteAccess/OfficialRelayAccessService.ts`、`src/main/services/remoteAccess/relayAdmission.ts` 与 `src/main/services/remoteAccess/relayConnection.ts` 实现，并由 `src/main/services/remoteAccess/__tests__/OfficialRelayAccessService.test.ts`、`src/main/services/remoteAccess/__tests__/relayConnection.test.ts` 与 `src/main/services/remoteAccess/__tests__/relayConnection.ws.test.ts` 验证。
- AC3 — 按会话与源失效缓存 grant、过期后于下次握手刷新及准入被拒时仅刷新重试一次且不降级为无凭据握手由 `src/main/services/remoteAccess/OfficialRelayAccessService.ts` 与 `src/main/services/remoteAccess/relayAdmission.ts` 实现，并由 `src/main/services/remoteAccess/__tests__/OfficialRelayAccessService.test.ts` 与 `src/main/services/remoteAccess/__tests__/relayConnection.ws.test.ts` 验证。
- AC4 — 官方服务桌面注册及沿用既有 Noise 配对范围接纳兼容客户端由 `src/main/services/remoteAccess/OfficialRelayAccessService.ts`、`src/main/services/remoteAccess/RemoteAccessService.ts` 与 `src/main/services/remoteAccess/RemotePairing.ts` 接入，由 `src/main/services/remoteAccess/__tests__/OfficialRelayAccessService.test.ts` 与 `src/main/services/remoteAccess/__tests__/pairing.test.ts` 验证，并记录于 `docs/dev/references/api-gateway/remote-connectivity.md`。

## Consequences

签发占用握手时限，需要有界取消。Renderer 和诊断事件只提供连接状态与在线端点。移动端需要支持 Grant，才能使用官方路径。
