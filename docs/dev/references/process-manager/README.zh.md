---
description: 应用自有外部子进程的注册表归属、启动状态与有界关闭契约
sources:
  - src/main/services/process/
  - src/main/utils/ProcessRegistry.ts
  - src/main/services/CodeBuddyWebUiService.ts
  - src/main/services/LocalAgentWebUiService.ts
  - src/main/services/OpenClawService.ts
  - src/main/services/OvmsManager.ts
  - src/main/services/HermesDashboardService.ts
  - src/main/services/deepSeekHarness/DeepSeekHarnessService.ts
---

# 进程管理器

[English](README.md) | 中文

`ProcessManager` 是位于 `src/main/services/process/` 下的业务服务，不属于核心生命周期基础设施。它拥有 Cherry Studio 直接启动的外部子进程，提供 `ChildProcessHandle` 实例注册表，并作为生命周期系统的停机安全网清理应用停止时仍活跃的句柄。

本地 Web 服务共用启动和停止流程。就绪条件、配置回滚、诊断和外部进程发现由各服务负责。

## 所有权与防腐层（Ownership & ACL）

- **`ProcessManager`（`src/main/services/process/ProcessManager.ts`）**：业务生命周期服务，负责 Cherry 直接拉起的外部子进程的句柄注册（`register`）、预构建环境启动（`spawn`）、查询（`get`）、注销（`unregister`）与应用停机清扫（`onStop`）。
- **`ProcessRegistry`（`src/main/utils/ProcessRegistry.ts`）**：无 Electron 依赖的归属注册表，强制 ID 唯一、按实例身份核验释放（防止已退役句柄移除替代句柄）并在停机时关闭准入。
- **`ChildProcessHandle`（`src/main/services/process/ChildProcessHandle.ts`）**：管理单个子进程的状态迁移（`Idle` → `Starting` → `Running` → `Stopping` → `Stopped`/`Crashed`）、并发 `start()`/`stop()` 合流、单句柄回调以及受单一 `killTimeoutMs` 截止时间约束的进程树终止。
- [`LocalWebProcess`](../../../../src/main/services/process/LocalWebProcess.ts) 按进程 ID 串行执行启动和停止，管理就绪超时并清理启动失败的子进程。各智能体预设独立运行。进程崩溃后不自动重启。
- **归属业务服务（`CodeBuddyWebUiService`、`LocalAgentWebUiService`、`OpenClawService`、`OvmsManager`、`HermesDashboardService`、`DeepSeekHarnessService`）**：声明 `@DependsOn(['ProcessManager'])`，并各自负责就绪探测、凭据脱敏、配置回滚与外部进程发现。

## 不变量

- `INV-PROCESS-MANAGER-01` — `ProcessManager` 强制注册 ID 唯一，进入停机阶段后拒绝新注册与新启动，且绝不允许已退役的句柄移除以同一 ID 重新注册的替代句柄。（执行保障：`src/main/services/process/__tests__/ProcessManager.test.ts`）
- `INV-PROCESS-MANAGER-02` — `ChildProcessHandle` 将 `Starting` 作为真实的在途状态：并发 `start()` 调用合流到同一过渡过程而不产生重复子进程，在 Shell 环境解析期间到达的 `stop()` 会在拉起子进程前取消启动。（执行保障：`src/main/services/process/__tests__/ChildProcessHandle.test.ts`）
- `INV-PROCESS-MANAGER-03` — `ProcessManager.spawn()` 原样保留调用方准备好的环境变量而不再合并 Shell 变量，并在进程退出时即释放句柄而无需等待继承的 stdio 流关闭。（执行保障：`src/main/services/process/__tests__/ProcessManager.test.ts`）
- `INV-PROCESS-MANAGER-04` — 停机流程在优雅终止与强制进程树终止之间共享单个 `killTimeoutMs` 总截止时间，确保单个卡死子进程不会突破生命周期停机预算。（执行保障：`src/main/services/process/__tests__/ChildProcessHandle.test.ts`、`src/main/utils/__tests__/processRunner.killProcessTree.test.ts`）
- `INV-PROCESS-MANAGER-05` — `TerminalService` 保留历史回放绑定与变更回执仅用于重复围栏而不阻塞新准入；活跃 Host、管道与 PTY 不设固定数量上限，仅保留瞬态待准入背压。（执行保障：`src/main/services/terminal/__tests__/TerminalService.native.test.ts`）

## 作用域

每个宿主各自持有一份独立的 [`ProcessRegistry`](../../../../src/main/utils/ProcessRegistry.ts) 实例。它强制 ID 唯一、仅释放匹配条目，并在派发停机前关闭准入，不依赖 Electron 或应用容器。归属方负责提供停止操作并判定清理完成条件。

```text
ProcessManager (lifecycle service)
  └── ProcessRegistry
        └── ChildProcessHandle
              └── Node.js ChildProcess created through crossPlatformSpawn()
```

当前生产环境的归属服务如下：

| 归属服务 | 受管进程 | 归属服务专有职责 |
| --- | --- | --- |
| `CodeBuddyWebUiService` | Cherry 启动的 CodeBuddy Web UI | 发现外部服务但不接管所有权，认证并探测自有服务 |
| `LocalAgentWebUiService` | 每个智能体预设对应的一个 Web UI | 按智能体管理凭据、配对链接与就绪检查 |
| `OpenClawService` | OpenClaw 网关 | 健康轮询、诊断与外部启动网关的回退发现 |
| `OvmsManager` | OVMS 服务 | 仅限 Windows 的可用性检查与外部启动 OVMS 进程的回退发现 |
| `HermesDashboardService` | Hermes Dashboard | 健康轮询与 `HERMES_HOME` 投影 |
| `DeepSeekHarnessService` | DeepSeek Harness Web UI | 就绪输出解析、凭据管理与配置回滚 |

本模块不接管已由其他子系统控制生命周期的进程（例如 MCP SDK 的 stdio 传输子进程，或 Claude Agent SDK 管理的 Claude Code 进程）。

## 公共 API

通过进程模块入口导入：

```ts
import { type ChildProcessHandle, type ProcessLogChunk, ProcessState } from '@main/services/process'
```

### 使用预构建环境变量的服务

CodeBuddy、本地智能体 Web UI、OpenClaw、Hermes Dashboard 和 DeepSeek Harness 通过 `LocalWebProcess` 调用 `ProcessManager.spawn(id, command, args, options)`。输出流立即可读。请原样传入完整环境，避免重新合并 Shell 环境时还原已移除的凭据或代理设置。

停止会取消排队和进行中的启动以及就绪探测。句柄在创建失败或退出时释放注册。旧进程迟到的事件不会影响新进程。CodeBuddy 和 OpenClaw 可以复用外部服务，停止和应用退出都会保留这些服务。OpenClaw 保留强制停止和端口检查逻辑。

### 注册选项

```ts
interface ChildProcessOptions {
  id: string
  command: string
  args?: string[]
  cwd?: string
  detached?: boolean
  env?: NodeJS.ProcessEnv
  forceOnWindows?: boolean
  killTimeoutMs?: number
  stdio?: StdioOptions
  skipOnStop?: boolean
}
```

- `id` 在注销前在 `ProcessManager` 内唯一。
- `env` 叠加合并到用户 Shell 环境之上；值为 `undefined` 会显式移除该变量。
- `detached` 启用进程树终止并在拉起后调用 `unref()`。
- `killTimeoutMs` 是优雅终止加强制终止的总时间预算（默认 4 秒，以确保落在生命周期停机上限内）。
- `skipOnStop` 将句柄排除出应用停机清扫；归属服务使用前必须提供其他可靠的生命周期管理者。

### 句柄接口

`ChildProcessHandle` 暴露以下成员：

```ts
readonly id: string
readonly state: ProcessState
readonly pid: number | undefined
readonly skipOnStop: boolean
start(): Promise<void>
stop(): Promise<void>
restart(): Promise<void>
onStarted?: (pid: number) => void
onExited?: (code: number | null, signal: NodeJS.Signals | null) => void
onError?: (error: Error) => void
onLog?: (chunk: ProcessLogChunk) => void
```

每个 `ProcessLogChunk` 承载一次已解码的 stdout/stderr 数据事件（可能是半行或多行）。输出可能在进程退出后继续排空直到下一次启动；先前启动产生的事件绝不能修改替代进程的状态或混入其日志。

回调归属各个句柄 — `ProcessManager` 不提供全局进程事件总线。注册 `onError` 同时意味着调用方自行负责记录错误详情，以便对进程专有密钥进行脱敏。

## 状态模型

```text
Idle ── start ──> Starting ── spawn ──> Running ── stop ──> Stopping ── exit ──> Stopped
                       │                    │                                      │
                       └── error ───────────┴──────────────────────────────────> Crashed

Stopped / Crashed ── start ──> Starting
```

`Starting` 是真实的在途状态：

- 并发 `start()` 调用合流到同一个 Promise，不会拉起两个子进程。
- `start()` 仅在子进程触发 `spawn` 后兑现，并在启动 `error` 时拒绝。
- 在 Shell 环境解析期间调用 `stop()` 会在 spawn 之前取消启动；若已开始启动，则会先等待 `start()` 过渡完成再停止新拉起的子进程。
- 启动期间调用 `unregister()` 会等待过渡完成后再判断是否可安全移除。

停止过程中退出会进入 `Stopped`；非主动停止下的非零退出进入 `Crashed`，正常退出进入 `Stopped`。

## 注册与归属权

启动前先注册句柄并挂载回调，在启动或就绪失败时务必停止并注销：

```ts
const pm = application.get('ProcessManager')
const handle = pm.register({ id: 'example-server', command, args: ['serve'], detached: !isWin })
handle.onLog = captureStartupDiagnostic
handle.onExited = handleUnexpectedExit
try {
  await handle.start()
  await waitForServiceReady()
} catch (error) {
  await handle.stop()
  await pm.unregister(handle.id)
  throw error
}
```

注册表即归属边界：

1. `register()` 拒绝重复 ID。
2. `ProcessManager` 一旦开始停止，就会拒绝新注册，且已注册句柄拒绝新启动。
3. 业务服务启动句柄并执行进程专有的就绪检查。
4. 启动失败、就绪失败或正常停止后，最终都必须注销非活跃句柄。
5. `unregister()` 等待在途启动完成，若句柄仍活跃则拒绝移除，且绝不移除同一 ID 的替代句柄。
6. `ProcessManager.onStop()` 停止所有未标记 `skipOnStop` 的已注册活跃句柄。

不要将就绪失败的子进程留在注册表中，否则后续重试会被重复 ID 检查拒绝。服务可以在意外终态退出时立即注销，也可在下一次注册前清理终态句柄。

## 停机契约

`stop()` 具备幂等性并会合流到在途停机操作。对运行中的进程，它依次执行：

1. 进入 `Stopping` 状态。
2. 发送优雅终止信号，最多等待 `killTimeoutMs` 的 75%。
3. 若仍存活则发送强制终止信号。
4. 仅使用原始总截止时间的剩余部分来确认退出。
5. 若到达截止时间仍未确认强制终止或退出，则拒绝返回错误。

`stop()` 在 `exit` 事件触发时落定，并以 `close` 作为兜底，不等待后代进程占用的继承 stdout/stderr 关闭（在流关闭前缓冲输出仍可能继续到达）。启动错误直接结束本次拉起；spawn 之后的错误在 exit 或 close 前仍保持句柄归属，停机超时也会使句柄保持可重试状态。总截止时间同时覆盖信号投递（包括 Windows `taskkill`）与退出等待。

在 Windows 以及其他平台的 detached 子进程上，终止操作面向整个进程树；预构建启动会设置 `forceOnWindows`，跳过无头控制台进程树的优雅等待。非 detached 的 Unix 子进程依次接收 `SIGTERM` 与 `SIGKILL`。

管理器会记录某次停机失败并继续停止其余句柄，避免单个卡死进程阻塞其他进程的清理。

## 服务集成

拥有受管进程的生命周期服务需在同一阶段声明 `@DependsOn(['ProcessManager'])`，注册新句柄前先停止并注销旧句柄，并在停止时完成清理：

```ts
@Injectable('ExampleService')
@ServicePhase(Phase.WhenReady)
@DependsOn(['ProcessManager'])
export class ExampleService extends BaseService {
  private handle: ChildProcessHandle | null = null

  async startServer(): Promise<void> {
    const pm = application.get('ProcessManager')
    const existing = pm.get('example-server')
    if (existing) { await existing.stop(); await pm.unregister(existing.id) }
    this.handle = pm.register({ id: 'example-server', command: executablePath })
    await this.handle.start()
  }

  async stopServer(): Promise<void> {
    const handle = this.handle
    if (!handle) return
    await handle.stop()
    await application.get('ProcessManager').unregister(handle.id)
    if (this.handle === handle) this.handle = null
  }
}
```

本地 Web 服务可用 `pollWebPage` 重复协议检查，或用 `readWebUrl` 从标准输出读取完整地址。

## 独立工具进程

[Utility Process Manager](../utility-process/README.md) 负责 Electron 独立工具进程（含类型化请求与就绪握手）；外部子进程使用 `ProcessManager`。

## 已废弃与反模式（Deprecated & Anti-patterns）

- **在 `ProcessManager` 中纳管 Electron 独立工具进程或 SDK 自管子进程**：Electron 独立工具进程请使用 [Utility Process Manager](../utility-process/README.md)，MCP SDK stdio 传输与 Claude Agent SDK 进程归其各自子系统管理。
- **将就绪失败的句柄留在注册表中或引入全局进程事件总线**：启动或就绪失败后必须执行 `stop()` 与 `unregister()`，避免重试触发重复 ID 拒绝；回调必须按句柄隔离，便于归属方脱敏密钥。
- **对 `ProcessManager.spawn()` 重新合并 Shell 环境变量**：绝不可将用户 Shell 变量再次叠加到调用方传入 `spawn()` 的完整环境上，否则会还原被刻意移除的凭据或代理配置。
- **等待继承 stdio 关闭或无替代管理者时使用 `skipOnStop`**：`stop()` 在单一 `killTimeoutMs` 预算内随 `exit`（以 `close` 兜底）落定；禁止阻塞等待后代占用的管道，也禁止在无可靠停机归属方时设置 `skipOnStop`。

## 检查清单

- 使用稳定、唯一的注册 ID。
- 在调用 `start()` 之前挂载启动回调。
- 在对外报告进程已运行前 `await start()`。
- 在就绪失败、正常停止或终态退出后执行停止并注销。
- 将按端口或进程名发现保留给外部启动的进程。
- 确保总强制终止截止时间处于归属生命周期服务的停机预算内。
- 针对生命周期变更补充聚焦的句柄、管理器与归属服务测试。
