# Agent Note: 桌面官方与自建 Relay 准入

Status: proposed

[English](2026-12-03-desktop-official-relay.md) | 中文

## Problem

[桌面 Relay 和 P2P 接入](https://github.com/CherryHQ/cherry-studio/pull/26196) 支持用户配置 HTTPS origin。Cherry 官方 Relay 在升级 WebSocket 前要求短期访问许可。桌面需要接入官方服务，并继续支持自建和直连。

## Proposal

Relay 开关默认关闭，提供官方和自建两种模式。新配置优先选官方，未设置模式但已经保存自建地址时沿用自建。保存地址不启用 Relay，切换模式时保留自建地址。主进程解析实际地址，并向设置和配对提供已在线的端点。

新增 `OfficialRelayAccessService`，在 `CherryCloudService` 和 `RemoteAccessService` 初始化后注册官方路由。设置与连接生命周期仍由 `RemoteAccessService` 持有。LAN 和自建 Relay 沿用原启动依赖。Cloud 持有账号、设备签名和会话范围。Relay socket 适配器执行监听及接入握手。

用当前登录的国内或海外 Cloud origin 匹配官方 Relay。两个官方 origin 都要求准入，无论从哪个设置入口输入。复用 Product Session 和设备签名 v2，发送空请求体的 `POST /api/v1/relay/grants`。校验目标 origin 和过期时间，在账号会话与目标 origin 范围内合并并发请求和内存缓存。账号变化时作废旧许可和在途结果，撤下旧官方监听和未完成的接入。

使用已发布的 Relay client 和 protocol 包。监听和接入采用同一官方路由，通过 WebSocket 子协议携带 Grant。握手拒绝时在当前尝试内补签一次。未登录或缺权益时等待用户或账号变化，临时网络失败沿用现有退避。Grant 自然过期不会关闭已建立的 socket。延用 Noise、设备批准、二维码载荷和 [P2P 传输契约](2026-11-05-remote-p2p.md)。

## Alternatives considered

将 Cloud 加为远程访问的启动依赖，会让自建和直连等待 Cloud 恢复。独立准入服务可以保持启动边界，让两种地址复用同一传输适配器。

## Acceptance criteria

- AC1 — 设置支持两种模式，保留自建地址，并为配对提供实际在线端点。未登录时 LAN 和自建 Relay 可用 (verification: 桌面远程访问维护者运行渲染与集成测试)
- AC2 — 桌面官方监听和接入选择正确区域，通过子协议传递有效 Grant，自建 Relay 沿用原握手 (verification: 桌面远程访问维护者运行 socket 集成测试)
- AC3 — 会话和地址变化会作废对应 Grant，过期仅在下一次握手时刷新，握手拒绝最多补签一次，官方握手始终携带 Grant (verification: 桌面 Cloud 与远程访问维护者运行单元和集成测试)
- AC4 — 有权益的账号能在官方服务注册桌面，并让兼容客户端进入原有 Noise 配对流程 (verification: 桌面和移动端维护者运行生产联调)

## Risks

签发占用握手时限，需要有界取消。Renderer 和诊断事件只提供连接状态与在线端点。移动端需要支持 Grant，才能使用官方路径。
