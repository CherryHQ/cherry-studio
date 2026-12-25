# Agent Note: 面向长驻第三方插件的沙盒与 SandboxService 底座

Status: implemented

[English](2026-12-02-sandbox-plugin-host-foundation.md) | 中文

## Problem

`@cherrystudio/sandbox` 与 `SandboxService` 最初为短生命周期诊断运行设计，无法在 macOS、Windows 和 Linux 上承载长驻第三方 Cherry Studio 插件。此前存在五处结构性缺口：

1. `packages/sandbox/src/backends/mxc/lease.ts` 在 `channel === 'stdio'` 模式下仍将 `child.standardOutput` 字节计入 1 MiB 累计 `outputBytes` 上限，导致长驻 RPC 插件在累计通信超过 1 MiB 后被强杀。
2. `packages/sandbox/src/rpc/peer.ts` 仅实现了演示子集：请求与入站 handler 超时写死为 5 秒、出站参数上限 32 KiB、缺少入站缓冲前的帧/头大小限制、缺少通知与带背压的流式传输、缺少 `sandbox.hello`/`sandbox.ready` 就绪握手、缺少遵循 `stopGraceMs` 的优雅关闭 `sandbox.shutdown`，且抛出非结构化 `Error`、缺少用于可重放安全判断的 `outcome` 字段。
3. 插件 manifest 声明的网络访问缺少跨平台架构。`packages/sandbox/src/backends/mxc/proxy.ts` 通过 `ipaddr.js` 的 `range() !== 'unicast'` 拒绝了 Clash/Surge 的 fake-IP DNS 响应（`198.18.0.0/15`），不支持链式转发到 Cherry 配置的上游代理，且无法在 Windows（`identitylessLoopbackProxy` 需放开宽泛的 `hostLoopback: 'allow'`）和桌面 Linux（Bubblewrap 代理强制执行依赖 `slirp4netns`、`unshare`、`nsenter`、`ip` 与 `iptables`）上安全通用运行。
4. `src/main/services/SandboxService.ts` 声明了 `@DependsOn(['WindowManager'])` 并将公开接口耦合到诊断窗口（`withRun`、`senderId` 及 4 窗口上限）。`PluginHostService`、`AgentSessionRuntimeService` 和 `AiService` 等无头服务无法依赖 `SandboxService` 而不将 `WindowManager` 拖入启动和关闭依赖图。
5. 生产限额与空闲回收预算缺少通过 `SandboxManager` 运行真实 `ELECTRON_RUN_AS_NODE=1` 的冷启动延迟、空闲 RSS、流式 RPC 吞吐与优雅关闭实测数据。

## Decision

`@cherrystudio/sandbox` 已升级为面向长驻插件的宿主底座，`SandboxService` 已拆分为无头运行时所有者与绑定窗口的诊断服务。

### 1. 将 stdio RPC 流量与 `outputBytes` 解耦

在 `packages/sandbox/src/backends/mxc/lease.ts` 与 `packages/sandbox/src/host/ByteQueue.ts` 中：

- 当 `channel === 'stdio'` 时，`child.standardOutput` 不再计入 `outputBytes`。对 `child.standardOutput` 应用流级 `pause()`/`resume()` 背压，并将 stdout/stdin 队列上限设为 `Math.max(ioBufferBytes, rpcLimits.maxBufferedBytes)`。
- `child.standardError` 仅在显式配置 `spec.limits.outputBytes` 时计入累计上限；`stdio` 模式下省略 `outputBytes` 时允许长驻插件持续输出日志而不触发 1 MiB 终止，同时仍由 `ioBufferBytes` 限制未读 stderr 内存。
- `channel === 'none'` 保持原有语义（stdout 与 stderr 共同计入 `outputBytes ?? 1048576`）。

### 2. 插件宿主级 `RpcPeer`、有界分帧与生命周期握手

在 `packages/sandbox/src/rpc/RpcError.ts`、`packages/sandbox/src/rpc/framing.ts`、`packages/sandbox/src/rpc/peer.ts`、`packages/sandbox/src/host/instance.ts` 与 `packages/sandbox/src/host/SandboxManager.ts` 中：

- `BoundedMessageReader` 与 `BoundedMessageWriter` 包装 `vscode-jsonrpc` 以执行可配置的 `RpcLimits`（`maxFrameBytes`、`maxHeaderBytes`、`maxBufferedBytes`、`frameTimeoutMs`、`maxActiveRequests`、`maxActiveHandlers`、`maxNotificationsPerSecond`、`defaultRequestTimeoutMs`、`defaultHandlerTimeoutMs`）。默认值为 4 MiB 帧上限、4 KiB 头部上限、8 MiB 缓冲上限、64 并发请求/handler、1000 条/秒通知限速、30 秒请求/handler 超时、10 秒不重置的帧超时。
- 在缓冲消息体之前严格校验头部（`Content-Length` 仅出现一次、纯十进制且 `<= maxFrameBytes`、可选 UTF-8 JSON `Content-Type`、拒绝未知头部），拒绝 JSON-RPC batch 数组，并为控制帧（`$/cancelRequest`、`sandbox.shutdown`、`$/stream.cancel` 与响应）预留出站写缓冲空间。
- 结构化 `RpcError` 与 `isRpcError` 暴露 `source: 'local' | 'remote'`、类型化 `code` 以及 `outcome: 'not-dispatched' | 'unknown' | 'response-received'`。`BoundedMessageWriter` 在 `output.write` 前取消排队未发请求以确保 `'not-dispatched'` 严格对应零字节写出，`BoundedMessageReader` 记录真实来自线上的错误响应 ID，防止本地断连被误判为远端响应。
- `notify`/`on` 提供带 `kind: 'notification'` 授权、1 秒滑动洪泛断开与监听异常隔离的通知机制。`requestStream`/`handleStream` 基于 `$/stream.open`、`$/stream.chunk`、`$/stream.credit`、`$/stream.cancel` 实现带信用背压与取消的双向流式传输。
- `SandboxManager` 在解析 `instance.ready` 前强制完成 `sandbox.hello`（`{ version: 1 }`）-> `{ version: 1, limits }` -> `sandbox.ready` 握手（受 `startupTimeoutMs` 约束），并导出 guest 辅助函数 `connectSandboxRpc`。
- `SandboxManager` 在 `instance.stop()` 时发送 `sandbox.shutdown`，`lease.terminate()` 先等待至多 `stopGraceMs` 让目标优雅退出，超时后再回退 `child.kill()`。

### 3. Manifest 声明的网络架构与 `proxy.ts` 修复

插件网络访问拆分为跨平台默认路径与 macOS 可选代理路径：

| 模式 | 平台 | 机制 | 安全与代理特性 |
| --- | --- | --- | --- |
| 默认：`network: 'deny'` + 宿主代办 HTTP/流式 RPC | macOS、Windows、Linux | guest 在 OS 层 `network: 'deny'` 下运行，通过 `RpcPeer` 调用宿主注册的 `net.fetch` / `net.fetchStream` | 通过 Electron `net.fetch`（`credentials: 'omit'`、`redirect: 'error'`）自动遵循 Cherry `ProxyService`；复用 `miniApp/capabilities/network.ts` 的 SSRF `BlockList`（豁免 `198.18.0.0/15`）、manifest 精确域名白名单、禁止请求头列表与宿主侧凭据注入，避免向 guest 内存暴露密钥 |
| 可选：`packages/sandbox` 中的 `network: 'proxy'` | macOS（Seatbelt）；Windows 与 Linux 保持默认拒绝（`POLICY_UNSUPPORTED`） | 每实例独立回环 `proxy-chain` 白名单代理 | `packages/sandbox/src/backends/mxc/proxy.ts` 通过 `ipaddr.js` 拦截全部非单播 DNS 响应并仅豁免 Clash/Surge `198.18.0.0/15`，支持可选 `upstreamProxyUrl` 链式代理、回环直连绕过、尽力而为的本地 DNS 检查、`validateSpec` 校验、`effectivePolicy` 凭据脱敏，并在 `effectivePolicy.limitations` 中明示 `proxy-chain` 会将主机名交由受信任的上游解析跳处理 |

MXC 1.1.0 `network: 'proxy'` 的平台约束：

- Windows（`processcontainer` / BaseContainer）：MXC 1.1.0 的 `identitylessLoopbackProxy` 要求 `ingress.hostLoopback: 'allow'`，因非 MSIX 打包的 Electron 主进程不具备可供 `allowedProxyPeer` 使用的 AppContainer Package Family Name，会宽泛开放宿主回环。在 MXC 支持按端口限制回环代理前保持失败关闭。
- Linux（`bubblewrap`）：MXC 1.1.0 代理强制执行（`bubblewrapNetwork.proxyEnforcement`）依赖 `slirp4netns`、`unshare`、`nsenter`、`ip`、`iptables` 及非特权网络命名空间，普通桌面 Linux 并不普遍预装。`network: 'deny'` 加宿主代办 HTTP 作为 Linux 通用路径。

### 4. 无头 `SandboxService` 与 `SandboxDiagnosticsService` 拆分

- `src/main/services/SandboxService.ts` 移除 `@DependsOn(['WindowManager'])` 及全部诊断窗口状态（`withRun`、`senderId`、4 窗口上限），作为 `MXC_FFI_DIR`、`SandboxManager`、`createNodeSpec`、`probe`、`start` 与 `onStop()` 释放的无头单一所有者。
- `src/main/services/SandboxDiagnosticsService.ts`（`@DependsOn(['SandboxService', 'WindowManager'])`）负责全部窗口绑定的诊断 UI 操作（`probe`、`run`、`diagnose`、`request`、`stopRun`、单窗口单任务与 4 窗口上限、`webContents` 销毁中止）。
- `src/main/ipc/handlers/sandbox.ts` 将全部 `sandbox.*` IPC 路由至 `SandboxDiagnosticsService`，并在 `src/main/core/application/serviceRegistry.ts` 注册。后续无头消费者（`PluginHostService`、`AgentSessionRuntimeService`、`AiService`）依赖 `SandboxService`，确保在 `SandboxService.onStop()` 前优雅排空。

### 5. `ELECTRON_RUN_AS_NODE=1` 实测基线与生产预算

在 macOS arm64（Apple Silicon 10 核、32 GiB 内存、Node 24.21.0、Electron 45.2.2、MXC Seatbelt、宿主机负载 19–20）上通过 `SandboxManager`（`channel: 'stdio'`、`network: 'deny'`）完成两轮各 7 次交替 Electron/Node 启动与 5 次 8 MiB 流式试验：

| 指标 | `ELECTRON_RUN_AS_NODE=1` | 普通 `node` | 瓶颈与预算结论 |
| --- | --- | --- | --- |
| 冷启动至 `ready`（热二进制缓存） | 中位数 93.7–187.7 ms（范围 88.3–227.1 ms；首次冷 FFI/dyld 试验 638–1858 ms） | 中位数 69.3–125.4 ms | 受 MXC Seatbelt 拉起与 Electron Framework 动态链接限制（比 Node 多 24–62 ms）；`startupTimeoutMs: 15000` |
| 空闲 RSS（`process.memoryUsage().rss` / `ps`） | 中位数 64.6 MiB（范围 64.5–64.8 MiB；heapUsed 3.7 MiB） | 中位数 52.5 MiB | 共享二进制页与 V8 isolate（比 Node 多 12.1 MiB）；常驻空闲插件上限设为 6–8 个，空闲 5 分钟 LRU 回收 |
| 流式 RPC 8 MiB（`creditWindow: 16`，32 KiB 分块） | 中位数 175–466 MiB/s（17.2–45.6 ms，0 错误） | N/A | 受单核 JSON 序列化/反序列化与管道缓冲拷贝限制；远高于 LLM 与 HTTP 流速率 |
| 优雅关闭 `sandbox.shutdown` | 中位数 21.0–82.0 ms（最大 153.9 ms，14/14 退出码 0） | 中位数 40.9–92.0 ms（14/14 退出码 0） | 协作式 guest 退出；`stopGraceMs: 2000`、`stopTimeoutMs: 5000` |

## Alternatives considered

- 仅调高 `outputBytes` 常量（如 100 MiB）而不解耦 stdio RPC：任何累计上限最终仍会杀死长驻插件，且混淆了协议流量与业务 stderr 输出。
- 自研 JSON-RPC 引擎而非用 `BoundedMessageReader`/`BoundedMessageWriter` 包装 `vscode-jsonrpc`：会重复实现 `vscode-jsonrpc` 已验证的请求/响应/取消关联逻辑。
- 在 Windows 上开启 `hostLoopback: 'allow'`（不设 `allowedProxyPeer`）来放通 MXC `network: 'proxy'`：会将 Cherry 本机回环监听端口（MCP OAuth 回调、trace bridge）暴露给第三方插件。
- 将诊断方法继续留在 `SandboxService` 并去掉 `@DependsOn` 改为延迟获取 `WindowManager`：会破坏诊断任务的逆拓扑关闭顺序，且使 UI 逻辑继续耦合在核心运行时服务内。

## Consequences

- `BoundedMessageReader` 与 `BoundedMessageWriter` 位于每条 stdio RPC 帧路径上，由单元测试、Node/Python 原生 RPC 与诊断验收测试共同守护。
- `channel: 'stdio'` 对 manager 启动的 guest 强制要求 `sandbox.hello`/`sandbox.ready`；仓库内全部 guest（`diagnosticGuest`、`rpcGuest.mjs`、`rpcGuest.py`、`coalescedRpc.mjs`）已同步更新，直接调用 `createRpcPeer` 默认保持 `handshake: 'none'`。
- 宿主代办 HTTP/流式能力 handler 仍归属后续 `PluginHostService` 层，该层必须强制 `credentials: 'omit'`、`redirect: 'error'`（或逐跳白名单校验）、SSRF `BlockList` 以及与 `src/main/features/miniApp/capabilities/network.ts` 一致的每插件并发配额。
- Windows BaseContainer 与 Linux Bubblewrap 原生验收由 CI runner 执行而非本 macOS 开发机。

## Verification

- AC1 — `pnpm --filter @cherrystudio/sandbox test`（`packages/sandbox/tests/contracts/lease.test.ts` 与 `packages/sandbox/tests/rpc.test.ts`）：在 `outputBytes: 65536` 下通过 stdio RPC 传输 1.5 MiB 不触发 `LIMIT_EXCEEDED`，同时 `channel: 'none'` 超限时仍触发 `LIMIT_EXCEEDED`。
- AC2 — `pnpm --filter @cherrystudio/sandbox test`（`packages/sandbox/tests/contracts/peer.test.ts`）：在 128 KiB `maxFrameBytes` 下通过 64 KiB 载荷，超限出站帧返回 `RpcError(source='local', code='INVALID_INPUT', outcome='not-dispatched')`，超限入站 `Content-Length`、超限头部、未知头部、batch 数组与不重置的停滞半帧均在缓冲前以 `PROTOCOL_ERROR` 拒绝。
- AC3 — `pnpm --filter @cherrystudio/sandbox test`（`packages/sandbox/tests/contracts/peer.test.ts` 与 `packages/sandbox/tests/rpc.test.ts`）：验证可配置 `defaultHandlerTimeoutMs`、已授权 `notify`/`on` 投递、未授权丢弃、通知洪泛断开以及带信用背压与取消的 `requestStream`/`handleStream`。
- AC4 — `pnpm --filter @cherrystudio/sandbox test`（`packages/sandbox/tests/contracts/peer.test.ts` 与 `packages/sandbox/tests/rpc.test.ts`）：验证 `instance.ready` 等待 `sandbox.hello` 与 `sandbox.ready`，未完成握手时以 `START_TIMEOUT` 失败，并拒绝 guest 主动发送 `sandbox.shutdown`。
- AC5 — `pnpm --filter @cherrystudio/sandbox test`（`packages/sandbox/tests/contracts/lease.test.ts` 与 `packages/sandbox/tests/rpc.test.ts`）：验证 guest 收到 `sandbox.shutdown` 后在 `stopGraceMs` 内退出时不调用 `child.kill()`，原生 guest 以退出码 0 退出。
- AC6 — `pnpm --filter @cherrystudio/sandbox test`（`packages/sandbox/tests/contracts/peer.test.ts`）：验证在 `output.write` 前取消排队请求时报告 `outcome: 'not-dispatched'` 且远端 handler 零调用，写出后超时/取消/断连报告 `outcome: 'unknown'`，真实远端错误响应报告 `source: 'remote', outcome: 'response-received'`。
- AC7 — `pnpm --filter @cherrystudio/sandbox test`（`packages/sandbox/tests/contracts/proxy.test.ts`）：验证 `isBlockedDnsAddress` 拦截私网/特殊地址并豁免 `198.18.0.0/15`，白名单非回环目标经 `upstreamProxyUrl` 链式转发而回环直连绕过，拒绝非法 `upstreamProxyUrl` 并在 `effectivePolicy` 中脱敏凭据。
- AC8 — `pnpm test:main src/main/services/__tests__/SandboxService.test.ts src/main/services/__tests__/SandboxDiagnosticsService.test.ts`、`pnpm test:renderer src/renderer/components/sandbox/__tests__/SandboxDialog.test.tsx`、`pnpm test:shared src/shared/ipc/schemas/__tests__/sandbox.test.ts` 与真实 Electron CDP E2E（`SandboxDialog` 运行全部 21/21 通过、交互 RPC 41 与 Access denied、自定义脚本探测就绪与运行退出码 0、退出日志确认 `SandboxDiagnosticsService` 先于 `SandboxService` 停止）：验证 `SandboxService` 无 `WindowManager` 依赖及完整诊断 IPC 与生命周期隔离。
- AC9 — 通过 `SandboxManager` + MXC Seatbelt 对内置 Electron 45.2.2（`ELECTRON_RUN_AS_NODE=1`）运行 `node bench-sandbox-plugin-host.mjs`（两轮各 7 次交替 Electron/Node 试验与 5 次 8 MiB 流式试验，0 错误）：实测热冷启动中位数 93.7–187.7 ms、空闲 RSS 中位数 64.6 MiB、流式吞吐中位数 175–466 MiB/s、优雅关闭中位数 21.0–82.0 ms（14/14 退出码 0）。
