---
description: 当前 MXC 沙盒实现的进程边界、模块职责、双向 RPC、生命周期与支持范围
status: implemented
date: 2026-10-22
sources:
  - packages/sandbox/package.json
  - packages/sandbox/src/types.ts
  - packages/sandbox/src/host/SandboxManager.ts
  - packages/sandbox/src/host/instance.ts
  - packages/sandbox/src/backends/mxc/MxcBackend.ts
  - packages/sandbox/src/backends/mxc/policy.ts
  - packages/sandbox/src/backends/mxc/lease.ts
  - packages/sandbox/src/rpc/peer.ts
  - packages/sandbox/src/backends/mxc/proxy.ts
  - packages/sandbox/src/diagnostics
  - packages/sandbox/src/cli/lab.ts
  - src/main/services/SandboxService.ts
  - src/main/services/SandboxDiagnosticsService.ts
  - src/main/ai/runtime/piDurable/durableSandbox.ts
  - src/shared/ipc/schemas/sandbox.ts
  - src/renderer/components/sandbox/SandboxDialog.tsx
---

# Sandbox 当前架构

本文描述当前实际代码：**Cherry 管理实例、权限映射、生命周期和双向 RPC；MXC 负责操作系统隔离。** 独立包 `@cherrystudio/sandbox` 已接通 macOS Seatbelt 和 Windows ProcessContainer，CLI 与程序调用使用同一实现。Windows 不接受上游尚未可靠执行的显式 deny 覆盖策略。自研 Seatbelt 后端、C supervisor 和对应构建脚本已删除。

包仍为 private `0.0.1`，已由 Cherry Electron 主进程的无头 `SandboxService`（无 `WindowManager` 依赖，统一拥有 `MXC_FFI_DIR`、`SandboxManager` 与运行时 spec 构造）托管；设置 → 关于中的沙箱诊断入口由 `SandboxDiagnosticsService`（`@DependsOn(['SandboxService', 'WindowManager'])`）通过类型化 IPC 提供环境检测、JavaScript 执行、固定诊断与停止。Pi Durable 上声明了沙箱 overlay 的 Agent（目前是 Cherry Support）通过服务的 `probe(spec)` / `start(spec)` 在沙箱中逐条执行 Bash 命令，策略见 [tool-approval](../dev/references/ai/tool-approval.md#shell-sandbox)。Electron 45.2.2 内置 Node 24，满足 Windows 标准流要求。本文是当前实现说明；[design](./design.md)、[api](./api.md)保留更完整的设计目标，不代表这些目标已经实现。运行命令与示例见[包 README](../../packages/sandbox/README.md)。

脚本执行 IPC 固定使用内置 Electron 的 Node 模式，禁止网络，只授予运行时文件读取和单次临时目录写入，限制 30 秒及 64 KiB 输出。调用窗口身份来自主进程，不接受 renderer 指定权限、命令或 owner。每个窗口最多一个操作，最多四个窗口同时运行；停止、窗口销毁和应用退出均会取消运行。源码写入单次临时目录中的 CommonJS 文件后执行，避免有效的 32,768 字符脚本超过 Windows 命令行长度限制。后端完成清理后删除脚本和临时目录，状态未知时保留并记录日志。当前后端不执行内存和进程数配额。SDK 与 Koffi 在打包时解包，通过 `MXC_FFI_DIR` 指向真实原生库目录。应用入口不提供 Python 执行；固定功能诊断通过独立包的双向 RPC 调用沙盒 guest。

诊断弹窗默认展示文件权限、双向 RPC、实例管理和网络白名单四组功能测试。分组入口说明检查范围并保留各自结果，选择分组后可运行此组或查看已有结果；重新运行仅替换对应组的结果。逐项结果使用本地化名称，预期、实际证据和完整报告按需展开。运行与停止按钮位于固定操作栏。RPC 和网络分组还提供交互输入：编辑数值与回调授权，或编辑请求 URL 与来源 URL 白名单，点击“发送请求”后查看实际生效策略、请求、宿主回调、返回值和清理记录。调用过程在请求结束后展示，并非实时事件流。

独立的“自定义脚本”页签提供可编辑的测试示例：运行时信息、目录内文件操作、越界写入、环境变量名称、回环网络探测、非零退出、超时及输出上限。选择示例会加载脚本、对应时限和预期结果，仍使用同一个 `sandbox.run` 入口。实际输出需与预期对照，不自动标记验收通过；编辑脚本后隐藏原示例的预期提示。网络探测只把 `EACCES` / `EPERM` 归为权限拒绝，连接拒绝或超时显示 `inconclusive`，不能证明隔离生效。

交互入口 `sandbox.request` 只接收有界 RPC 数值、回调授权或 HTTP(S) URL 与最多 64 个白名单来源；禁止 URL 凭据，renderer 不能选择宿主方法、可执行文件、owner 或文件授权。RPC 固定调用 `compute(value) → host.double(value) → +1`，网络在沙盒内使用 HTTP/HTTPS 代理发出 GET，保留 TLS 证书校验，最多显示 4 KiB 响应且不自动跟随重定向。手动请求结果不自动标记为隔离验收通过，外部服务不可达与策略拒绝需分别判断。

固定功能诊断通过 `sandbox.diagnose` 仅接收分组名，支持单组、顺序运行全部和停止。文件权限检查原文件即时写入、只读目录、未授权同级目录与拒绝后的内容完整性；RPC 检查嵌套回调、授权拒绝、并发响应和取消恢复；实例管理检查独立授权及停止 A 后 B 继续响应。单组最多两个实例，30 秒总时限，由现有 SandboxService 管理取消与临时目录。

网络组在宿主创建两个真实可达 HTTP 服务，以请求计数验证白名单访问、其他 host/port 拒绝、CONNECT 放行/拒绝、重定向后再次授权及直连绕过被 OS 拒绝。结果逐项显示通过、失败、不支持、取消或无法判定，并附预期和实际证据。macOS 已接通；Windows 代理模式仍拒绝，不会放宽策略或误标通过。此组验证 HTTP/CONNECT，不等于 HTTPS 证书链验收。

## 1. 进程与依赖边界

```mermaid
flowchart TB
    subgraph Host[可信宿主进程]
        Caller[CLI 或程序调用方] --> Manager[SandboxManager]
        Manager --> Instance[实例状态与生命周期]
        Manager --> Backend[MxcBackend]
        Backend --> Policy[SandboxSpec 转 MXC 策略]
        Backend --> Lease[BackendLease：进程与标准流]
        Policy --> Lease
        Lease --> SDK[MXC Node SDK / 原生 FFI]
        Lease --> Proxy[实例专属 HTTP/CONNECT 白名单代理]
        Manager --> RPC[RpcPeer / vscode-jsonrpc]
        Methods[注册的宿主方法与授权回调] <--> RPC
    end
    subgraph Target[Seatbelt / ProcessContainer / Bubblewrap 限制下的目标进程]
        Guest[Node / Python / 普通命令]
    end
    SDK -->|启动与停止| Guest
    RPC <-->|stdin / stdout：JSON-RPC| Guest
    Guest -->|stderr：诊断输出| Lease
    Guest -->|macOS proxy 模式的网络出口| Proxy
```

`@microsoft/mxc-sdk@1.2.0` 在宿主内加载原生库并启动目标进程；Cherry 没有再启动一个自研沙盒管理进程，也不通过上游 MXC CLI 执行命令。目标必须是独立进程，OS 隔离约束施加在该进程上，宿主保留管理及执行授权方法的能力。

RPC 使用 `vscode-jsonrpc@9.0.3`，通过 MXC 暴露的标准流传输。图中的 RPC 连线表示消息路径；实际字节经过 lease、输出队列和 Node 流适配。它不要求目标加载 MXC SDK，也不通过后端控制 API 分派业务方法。

## 2. 模块职责

| 模块 | 当前职责 |
| --- | --- |
| [SandboxManager](../../packages/sandbox/src/host/SandboxManager.ts) | 验证并冻结启动描述、分配实例 ID、持有实例、绑定宿主授权上下文、连接 RPC；`dispose()` 停止所持实例 |
| [instance](../../packages/sandbox/src/host/instance.ts) | 管理 ready/completion、运行时长、取消、停止及清理重试 |
| [MxcBackend](../../packages/sandbox/src/backends/mxc/MxcBackend.ts) | 探测 macOS Seatbelt / Windows ProcessContainer / Linux Bubblewrap、Node 运行时和 Windows 初始化要求，编译策略并创建 lease |
| [policy](../../packages/sandbox/src/backends/mxc/policy.ts) | 将公共 `SandboxSpec` 映射为 MXC `ContainerRequest`，拒绝不支持的配置，报告有效策略和限制 |
| [lease](../../packages/sandbox/src/backends/mxc/lease.ts) | 持有 `MxcProcess`，适配 spawn/wait/kill/dispose、标准流、启动期限与 I/O 预算 |
| [proxy](../../packages/sandbox/src/backends/mxc/proxy.ts) | 实例专属回环代理、目标 host/port 校验、私网 DNS 拒绝与连接回收 |
| [diagnostics](../../packages/sandbox/src/diagnostics/run.ts) | 通过公共 manager 运行固定功能检查、收集宿主证据并回收测试资源 |
| [RpcPeer](../../packages/sandbox/src/rpc/peer.ts) | 双向请求、显式方法注册、授权、取消、超时与断线结算；复用 JSON-RPC 协议库 |
| [CLI](../../packages/sandbox/src/cli/lab.ts) | 解析参数、调用公共 manager、转发标准流并映射退出码 |

公共入口包括包根的 `SandboxManager`、`/types` 的契约、`/rpc` 的 `createRpcPeer`，以及 `/diagnostics` 的固定功能诊断。诊断 guest 在构建时打包现有 RPC 实现，不需要授权读取开发依赖目录。后端、策略编译与 lease 都是包内实现。宿主业务方法由调用方注册，包本身不包含插件加载、Agent 编排或业务持久化。

## 3. 启动与策略映射

可信调用方构造 `SandboxSpec`，指定 `ownerId`、命令、目录、环境、文件权限、通道和预算。manager 校验结构并冻结副本；`ownerId` 是资源归属，实例 ID 由宿主生成，不接受目标自行声明身份。

`probe(spec)` 只检查配置及 SDK 后端可用性，返回策略预览，不执行目标。`start(spec)` 可独立调用，在启动时重新编译策略。加载、策略或启动失败时返回失败结果，不降级为普通进程执行。

当前支持 `environmentId: native`、`runtimeProfileId: mxc-command-v1`、`network.mode: deny`，macOS 另支持 `proxy`：

| 公共描述 | MXC 映射与效果 |
| --- | --- |
| executable + args | macOS 使用 POSIX 引用和 `exec`；Windows 使用 CRT 参数引用并直接启动目标；保留字面参数语义 |
| cwd / env | 显式传入；cwd 本身不授予文件权限，env 不复制宿主环境；Windows 补充 SYSTEMROOT 与指向 cwd 的 LOCALAPPDATA |
| read / write | 解析实际路径，映射 readonlyPaths / readwritePaths；直接操作原文件，不创建隔离副本 |
| denyRead | macOS 映射 deniedPaths，同时禁止该路径写入；Windows 拒绝 |
| denyWrite | macOS 映射 readonlyPaths，必须处于已有 read/write 授权内；Windows 拒绝 |
| network deny | ingress 与 egress 默认拒绝；可写目录内 Unix socket 是已接受的例外 |
| network proxy | macOS egress 仅可连接实例专属回环代理；代理按 host/port 精确白名单转发 HTTP/CONNECT；Windows 拒绝 |

代理复用 `proxy-chain`，由 lease 持有和关闭。直连模式下，域名解析到非单播地址时通过 `ipaddr.js` 拒绝（仅豁免 Clash/Surge TUN fake-IP 使用的 `198.18.0.0/15`），私网目标需显式 IP 授权；支持可选 `upstreamProxyUrl` 链式转发（回环 IP 字面量绕过上游代理，并在 `effectivePolicy` 中脱敏凭据）。由于 `proxy-chain` 会将原始主机名转发给上游代理执行最终 DNS 解析，链式模式下的本地 DNS 校验仅作为尽力而为的纵深防御，私网地址拦截最终依赖对所配置上游代理的信任（已在 `effectivePolicy.limitations` 中明示）。CONNECT 授权的是 TCP 端点，不校验隧道内 TLS 身份、路径或方法。MXC 注入代理环境变量，客户端需实际使用代理；原始直连仍被拒绝。停止时撤销代理连接，代理服务异常触发目标停止，失败清理保留重试责任。

MXC 还提供运行所需的系统资源基线。`effectivePolicy.runtimeAccess` 当前概括报告该基线，并未逐文件列举所有额外访问。`limitations` 明示路径硬链接、Unix socket、进程组回收差异；2026-10-12 决策接受这些差异，不把它们作为启动阻断条件。

Windows 在 MXC 1.2.0 下仅使用原生 BaseContainer（PSEC），不再修改目标路径 ACL，并已移除早期 Tier 3 AppContainer/DACL 的 `setup:windows` / `wxc-host-prep` 回落路径；当原生探测未报告 `base-container` 时直接返回 `unavailable`。Node/Python 初始化需要 Win32k，因此请求 `ui.disable: false`，剪贴板和输入注入仍请求禁止；UI 隔离未专项验收，23H2 缺少新的 Job 输入注入限制。Windows SDK 1.0.0 实测未执行可写父目录内的 deny 覆盖；适配器仍对所有显式 `denyRead`/`denyWrite` 返回 `POLICY_UNSUPPORTED`，要求使用分开的授权目录，直到在 Windows CI 实测 BaseContainer 原生行为后另行评估放开。

原生验收使用 GitHub 托管的 `windows-11-arm`，要求 Windows 11 24H2+、实际 BaseContainer 隔离层及 public probe 就绪；Windows Server 只运行普通契约测试。该原生任务纳入必需 CI gate，环境不支持时失败，不回落到 Tier 3。23H2 x64 历史结果与新的 ARM64 验收不能互相替代。

## 4. 原始标准流与双向 RPC

两种模式使用同一个后端：

| 模式 | 调用方得到什么 | 目标要求 |
| --- | --- | --- |
| `channel: none` | stdin、stdout、stderr；rpc 为 null | 普通可执行程序，无需实现协议；CLI 使用此模式 |
| `channel: stdio` | RpcPeer、stderr；原始 stdin/stdout 为 null | stdin/stdout 专用于 JSON-RPC 2.0 + Content-Length，日志写 stderr |

RPC 模式必须提供同步 `configure(peer)` 注册方法，以及异步 `authorize({ instanceId, ownerId, method, params })`。每个进入宿主的请求只分派给明确注册的方法，授权使用宿主绑定的实例身份；业务参数和结果的运行时校验由方法实现承担，不能只依靠 TypeScript 类型。

当前 Node/Python 示例的调用闭环如下：

```mermaid
sequenceDiagram
    participant Caller as 可信调用方
    participant Host as 宿主 RpcPeer
    participant Guest as 沙盒内 RpcPeer
    Caller->>Guest: compute({value: 20})
    Guest->>Host: double({value: 20})
    Host->>Host: 查找方法并执行 authorize
    Host-->>Guest: {value: 40}
    Guest-->>Caller: {value: 41}
```

主请求等待期间，宿主仍可处理目标发起的回调。Node 目标复用 `/rpc` 入口；Python 示例直接实现相同分帧，无需为每种语言提供完整 SDK。Python 当前只演示一次嵌套回调，不是通用并发 RPC 客户端。

当前 peer 通过 `BoundedMessageReader` 与 `BoundedMessageWriter` 在缓冲前执行可配置的 `RpcLimits`（默认 4 MiB 帧上限、4 KiB 头上限、8 MiB 缓冲、64 并发请求/handler、30 秒默认请求与 handler 超时、10 秒不重置的帧超时、1000 条/秒通知限速），提供 `notify`/`on`、带信用背压的双向流式 `requestStream`/`handleStream` 以及结构化 `RpcError`（含 `outcome: 'not-dispatched' | 'unknown' | 'response-received'`）。`channel: 'stdio'` 模式下 `stdout` RPC 流量不再计入累计 `outputBytes` 上限，仅在显式配置时对 `stderr` 计入。

出站请求在写出前被取消时跳过底层写入并返回 `outcome: 'not-dispatched'`；写出后超时或取消继续占用并发槽位，直到响应到达或连接释放，并返回 `outcome: 'unknown'`。`timeoutMs` 只接受 `1..2147483647` 的整数，避免 Node 将过大的延迟转换为约 1ms。

## 5. 生命周期与完成语义

`start()` 返回实例句柄；调用方等待 `ready` 后发起 RPC。`channel: 'stdio'` 模式下 `ready` 同时等待 MXC 启动目标进程以及 guest 完成 `sandbox.hello` → `sandbox.ready` 握手（受 `startupTimeoutMs` 约束）。正常停止时宿主发送 `sandbox.shutdown` 通知并在 `lease.terminate` 中等待 `stopGraceMs`，超时后再强制 `child.kill()`。

实例由 `starting` 进入 `running`；目标退出、取消、超时或显式 `stop()` 汇入 `stopping`，依次执行后端 terminate 与 cleanup。清理成功进入 `stopped`；停止结果未知或清理未完成进入 `failed`，manager 保留所有权以便重试。`completion` 保留首次完成报告，重试后的结果通过 `stop()` 返回值和 `snapshot().lastCompletion` 获取。

准备或启动失败时，`target: not-started` 不触发正常退出处理，`ready` 保留启动错误，完成原因是 `startup-error`。清理未完成时，后端仍关闭输出队列并报告 `OUTPUT_TRUNCATED`：已缓冲的输出可继续读取，后续输出不再收集，避免调用方一直等待流结束。此时进程和清理责任仍由 manager 持有。处理依据见[失败后的资源归属决策](../../.agents/notes/implemented/bug-fix/2026-10-18-sandbox-pending-resources.md)。

正常退出也不等于输出 EOF。后端继续收集 stdout/stderr，直到管道 EOF 且队列被消费，等待上限取 `ioDrainTimeoutMs` 与 `cleanupTimeoutMs` 的较小值，再释放 SDK 流。提前关闭、输出预算丢弃或超时未排空均报告 `OUTPUT_TRUNCATED`。

| 完成字段 | 含义 |
| --- | --- |
| target | 根目标是否启动、是否退出及其退出码 |
| tree | `gone` 用于未启动等情况；目标退出后当前 MXC 后端返回 `unverified`，不保证脱离进程组的后代已退出；`unknown` 表示停止未确认 |
| cleanup | 当前适配器和 SDK 资源是否完成处理，独立于整棵进程树的保证 |
| issues | 启动失败、预算超限、未消费输出被丢弃等诊断 |

`tree: unverified` 与 `cleanup: complete` 可以正常完成当前实例。已执行的预算包括启动期限、运行时长、停止优雅等待（`stopGraceMs`）与强杀总期限（`stopTimeoutMs`）、I/O 队列、累计输出和输出排空期限。`cleanupTimeoutMs` 限制输出排空等待，但不能中断同步的 SDK `dispose()`。

## 6. 支持范围与验证入口

| 能力 | 当前状态 |
| --- | --- |
| macOS 原生命令、授权目录直接读写、网络 deny | 已接通 MXC Seatbelt |
| CLI 与程序 API 共用实现 | 已完成；CLI 黑盒测试覆盖允许读、原文件即时写入、禁止目录外读取 |
| Node / Python 双向回调 | 已有示例及回归测试；另覆盖授权拒绝、超时、断线与合并帧读取 |
| Windows 原生命令与 RPC | 已接通 ProcessContainer；实测允许读写、越界拒绝、只读保护、loopback 拒绝、ACL 回收；早期本机 detached 子进程停止结果不能代表托管 BaseContainer，后者的子进程启动与后代回收尚未验收，不纳入当前 demo 必需门槛 |
| Linux | MXC Bubblewrap；目录授权、deny 网络、CLI 与 stdio RPC 已接入；需 Bubblewrap 0.5.0+ 和非特权 user namespace。原生验收由独立 Ubuntu CI 任务执行，当前 macOS 开发机未实测 |
| 内存/进程数配额、挂载映射、专用通道、unrestricted 网络及 Windows proxy | 当前拒绝请求，不声称已强制执行 |
| macOS 网络白名单 | HTTP/CONNECT 代理和固定诊断已实现；不包含 TLS 身份校验 |
| Electron 集成 | Electron 44.9.3 / Node 24.22.0；主进程服务与开发者诊断入口已接通，Windows 原生库在 ASAR 外加载；签名分发另行验证 |
| 插件加载、编排、Durable API | 不属于本包职责 |

复现方式、平台前置条件和测试命令见[包 README](../../packages/sandbox/README.md#tests)。[后端调研](./backend-options.md)保留机制和历史实验；本机功能测试不代表三平台或打包后的验收。
