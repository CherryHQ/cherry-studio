---
description: 由 CS_DIAGNOSTICS 开关控制的主进程按需性能诊断、信号指标与 CPU 采样捕获说明
sources:
  - src/main/core/diagnostics.ts
---

# 性能诊断

[English](README.md) | 中文

由环境变量 `CS_DIAGNOSTICS` 控制的主进程按需性能诊断设施。默认关闭 → 正常运行时零开销。

核心工具位于 [`src/main/core/diagnostics.ts`](../../../../src/main/core/diagnostics.ts)；各探针就近编写在被测代码旁，并检查同一个 `DIAGNOSTICS_ENABLED` 标志。

## 所有权与防腐层（Ownership & ACL）

- **诊断核心（`src/main/core/diagnostics.ts`）**：拥有 `DIAGNOSTICS_ENABLED`（`!!process.env.CS_DIAGNOSTICS`）、集中式 `SLOW_THRESHOLD_MS`（`dbQuery`、`ipcHandler`、`dataApiRequest`）、`CpuProfiler`、`EventLoopLagSampler` 与 `formatPhaseProfile`。
- **就近探针**：各归属子系统（`BaseService`、`LifecycleManager`、`DbService`、`IpcApiService`、`WindowManager`、`ApiServer`、`LoggerService`）在各自边界内维护受 `DIAGNOSTICS_ENABLED` 守卫的探针，并将 `[Diagnostics/...]` 日志写入 `application.getPath('app.logs')`（`app.<date>.log` 与 `boot-whenReady.cpuprofile`）。
- **零开销防腐边界**：诊断严格由主进程环境变量按需开启；关闭路径零采样、零慢事件开销，且探针绝不改变生产控制流或在生产响应中暴露仅限开发环境的耗时字段。

## 不变量

- `INV-DIAGNOSTICS-01` — 主进程性能插桩严格按需受 `DIAGNOSTICS_ENABLED`（`CS_DIAGNOSTICS`）门控；未设置时正常运行零诊断开销，且不产生任何采样器或慢事件输出。（执行保障：`src/main/core/diagnostics.ts#DIAGNOSTICS_ENABLED`、`src/main/data/api/core/__tests__/ApiServer.test.ts`）
- `INV-DIAGNOSTICS-02` — 所有慢事件阈值集中定义在 `SLOW_THRESHOLD_MS`（`dbQuery`、`ipcHandler`、`dataApiRequest`）中，且 DataApi 诊断模式仅记录单调请求耗时，不会在生产模式暴露仅限开发环境的处理器耗时字段。（执行保障：`src/main/core/diagnostics.ts#SLOW_THRESHOLD_MS`、`src/main/data/api/core/__tests__/ApiServer.test.ts`）
- `INV-DIAGNOSTICS-03` — `CpuProfiler` 以 1000µs 间隔采样并始终在 `finally` 块中断开 V8 Inspector 会话，而 `EventLoopLagSampler` 会对定时器调用 `unref`，确保诊断插桩绝不会阻止进程退出。（执行保障：`src/main/core/diagnostics.ts#CpuProfiler`、`src/main/core/diagnostics.ts#EventLoopLagSampler`）

## 已废弃与反模式（Deprecated & Anti-patterns）

- **禁止无守卫探针或硬编码慢事件阈值**：每个探针必须用 `if (DIAGNOSTICS_ENABLED)` 守卫，新增慢事件阈值统一写入 `SLOW_THRESHOLD_MS`，不要散落内联毫秒常量。
- **禁止将 `CpuProfiler` 采样间隔调低到 1000µs 以下**：100µs 会过度采样约 10 倍并引入约 135ms 的 inspector 开销，扭曲 `whenReady` 启动归因。
- **禁止依据并行层的 `_doInit` 挂钟耗时归因 CPU 开销**：`Promise.allSettled` 层会把兄弟服务的同步耗时混入等待跨度，真实 CPU 归因应查看 `boot-whenReady.cpuprofile` 的 self-time。
- **禁止误以为裸 `ipcMain` 处理器或 drizzle `logger` 自带慢事件计时**：裸 `ipcMain.handle/on` 不会被 `[Diagnostics/ipc]` 覆盖，且慢查询探针必须包装 `better-sqlite3`（`prepare`/`exec`），因为 drizzle 的 `logger` 不携带耗时。

## 启用方式

诊断完全由传递到**主进程**的 `CS_DIAGNOSTICS` 环境变量控制，所有信号同时开启。打包构建没有特殊处理 — 只要传入该变量，同一份生产二进制就会启用额外插桩。

### 开发环境

```bash
CS_DIAGNOSTICS=1 pnpm dev
```

### 打包构建（非开发模式）

通过 Finder / Dock / 开始菜单双击启动**不会**传入 Shell 环境变量，因此诊断保持关闭。请**从终端**启动应用二进制，使变量传递到主进程：

```bash
# macOS
CS_DIAGNOSTICS=1 "/Applications/Cherry Studio.app/Contents/MacOS/Cherry Studio"

# Windows (PowerShell) — adjust the path to your install location
$env:CS_DIAGNOSTICS=1; & "$env:LOCALAPPDATA\Programs\Cherry Studio\Cherry Studio.exe"

# Linux (AppImage; or the installed binary, whose path varies by distro)
CS_DIAGNOSTICS=1 "./Cherry Studio-<version>-<arch>.AppImage"
```

### 输出位置

开发运行与打包运行均写入通过 `application.getPath('app.logs')` 暴露的**应用日志目录**。设置 `CS_DEV_PROFILE_ROOT` 时，未打包运行使用 `{profileRoot}/logs`；否则开发模式会在平台日志位置附加与 `userData` 相同的后缀（默认为 `Dev`，可由 `CS_DEV_USER_DATA_SUFFIX` 替换）。例如，macOS 打包运行使用 `~/Library/Logs/CherryStudio/`，默认开发运行使用 `~/Library/Logs/CherryStudioDev/`。信号日志写入 `app.<date>.log`，CPU 采样文件同目录输出为 `boot-whenReady.cpuprofile`。

## 诊断信号

| 信号 | 日志标签 | 位置 | 说明 |
|--------|---------|-------|-------------------|
| 单服务初始化耗时 | `[Diagnostics/_doInit]` | `BaseService._doInit` | 每个服务的 `onInit` 与 `onReady` 耗时。属于挂钟时间 — 在并行层级中会混入同层兄弟服务的同步耗时（见注意事项）。 |
| 阶段服务时间跨度 | `[Diagnostics]` | `LifecycleManager.startPhase` | 每个服务相对阶段起点的开始/结束偏移。整层服务在同一时刻结束 ⇒ 说明有单个服务占住了主线程。 |
| 事件循环延迟 | `[Diagnostics]` | `LifecycleManager.startPhase` | `totalLag` 偏高 ⇒ 事件循环被同步任务阻塞；长跨度下趋近于零 ⇒ 瓶颈在 IO/宏任务。`fires=0` ⇒ 纯微任务级联（定时器从未触发）。 |
| whenReady CPU 采样 | `[Diagnostics] CPU profile written to …` | `LifecycleManager.startPhase` | whenReady 阶段的 V8 采样剖面。按函数自身耗时（self-time）归因 — 启动为单一微任务链时唯一可靠的归因依据。 |
| 慢数据库查询 | `[Diagnostics/slow-query]` | `DbService.installSlowQueryProbe` | 超过 15ms 的任意查询：耗时、行数、SQL 与调用栈。覆盖单条语句、多语句 `exec` 块以及事务内部查询。 |
| 慢 IpcApi 请求 | `[Diagnostics/ipc-api]` | `IpcApiService.handleRequest` | 超过 50ms 的任意 IpcApi 请求：总派发耗时与类型化路由。 |
| 慢旧版 IPC 处理器 | `[Diagnostics/ipc]` | `BaseService.ipcHandle` | 通过旧版 BaseService 辅助方法注册且耗时超过 50ms 的处理器。裸 `ipcMain.handle/on` 注册不在此覆盖范围内。 |
| 窗口创建 | `[Diagnostics/window]` | `WindowManager.createWindow` | 按窗口记录同步构造开销，以及从同一起点到 `ready-to-show` 的绘制延迟。 |
| 慢 DataApi 请求 | `[Diagnostics/dataapi]` | `ApiServer.handleRequest` | 超过 50ms 的任意 DataApi 请求：耗时与 `method path`。耗时通过单调时钟（`performance.now()`）测量且仅在启用时计算。 |
| 详细日志 | — | `LoggerService`（主进程 + 渲染进程） | 该标志使日志行为与开发模式完全一致：文件日志级别降至 `silly`、开启控制台输出，且 `CSLOGGER_*` 过滤器在打包构建中生效。见[日志过滤环境变量](../logging/usage-and-error-reporting.md#filtering-logs-with-environment-variables)。 |

所有 `slow-*` 阈值统一定义在一处 — `src/main/core/diagnostics.ts` 中的 `SLOW_THRESHOLD_MS`。

## 阅读 CPU 采样文件

采样文件写入应用日志目录下的 `boot-whenReady.cpuprofile`（位于 `app.<date>.log` 同目录，即 `application.getPath('app.logs')`）。可使用 Chrome DevTools（Performance → Load profile）或 VS Code 内置 `.cpuprofile` 查看器打开。按 **self time** 排序以定位真实 CPU 消耗。

采样间隔为 1000µs（V8 默认值）。不要调低此值 — 100µs 会过度采样约 10 倍，引入约 135ms 的 inspector 开销，而这部分开销会全部压在被采样的 whenReady 阶段上，淹没 100ms 以内的真实差异。

## 注意事项

- **并行层级中单服务 `_doInit` 耗时会被污染。**同一层级的服务通过 `Promise.allSettled` 并行执行；`await this.onReady()` 让出微任务期间，兄弟服务的同步代码会执行完毕，并计入当前正在计时的服务。真实 CPU 归因请以 CPU 采样文件的 self-time 为准，而非单服务耗时。
- **慢查询探针包装的是 better-sqlite3，而非 drizzle。**drizzle 自带的 `logger` 选项虽会记录每条语句（含事务内部），但不含耗时信息，无法标记*慢*查询。因此探针包装的是 better-sqlite3 连接的 `prepare` 与 `exec` — 覆盖 drizzle 发出查询的全部路径。

## 新增诊断项

1. 在目标代码处导入标志：`import { DIAGNOSTICS_ENABLED } from '@main/core/diagnostics'`。
2. 用标志守卫探针：`if (DIAGNOSTICS_ENABLED) { … }` — 关闭路径必须保持零开销。若为慢事件探针，应在 `SLOW_THRESHOLD_MS` 中新增阈值，而非硬编码毫秒数。
3. 使用 `[Diagnostics/<name>]` 作为日志标签，便于统一检索。
4. 在上方的“诊断信号”表格中补充一行记录。
