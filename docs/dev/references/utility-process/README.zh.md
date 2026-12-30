---
description: Utility Process 领域契约 — 归属权、错误与取消模型、编译期不变量、反模式与导航
sources:
  - src/main/core/utilityProcess
  - src/main/core/paths/pathRegistry.ts
  - electron.vite.entries.config.ts
---

# Utility Process 参考

[English](README.md) | 中文

`src/main/core/utilityProcess/` 将受信任但易崩溃的任务（本地模型运行时、原生库、重型 worker）隔离在 Electron 独立工具进程中，避免拖垮主进程。它是**崩溃与原生库隔离边界，而非操作系统级安全沙箱**——子进程拥有完整 Node 上下文，绝不可运行不可信代码。

## 归属权与防腐边界

- **宿主管理器（`@ref src/main/core/utilityProcess/UtilityProcessManager.ts#UtilityProcessManager`）**：`Phase.WhenReady` 生命周期服务，负责定义注册、惰性缓存客户端（`client()`）、独立持有实例（`createInstance()`）、进程拉起、线协议、请求/流关联、取消、熔断器、维护门控（`withStopped`）以及并行关闭。
- **定义与子进程运行时（`@ref src/main/core/utilityProcess/defineUtilityProcess.ts#defineUtilityProcess`、`@ref src/main/core/utilityProcess/runtime/serveUtilityProcess.ts#serveUtilityProcess`）**：消费者编写冻结契约与位于 `utilityEntries/` 下的独立入口文件，在 `electron.vite.entries.config.ts` 中注册（`pnpm build:utility-process`），并拥有处理器逻辑、资源键与恢复体验。
- **构建与导入边界**：直接导入由 Oxlint `import-boundaries/no-restricted-paths` 约束，传递导入由 `scripts/utilityProcessEntryGuard.ts` 检查；子进程产物禁止导入 `@application`、`@logger`、`@data/*`、`ipc` 或 `host/**`。
- **网络与路径**：入口产物从 `app.utility_process`（`out/utility-process/<entry>.js`）只读解析；子进程网络请求优先使用 `electron.net.fetch()` 以继承应用代理配置。

## 领域模型

取消策略与基础设施错误码均为编译期封闭联合类型（`@ref src/main/core/utilityProcess/types.ts#UtilityProcessCancellation`、`@ref src/main/core/utilityProcess/UtilityProcessError.ts#UtilityProcessErrorCode`）：

```ts type-equiv from="src/main/core/utilityProcess/types.ts#UtilityProcessCancellation"
type ProcessCancellationMode = 'terminate' | 'cooperative'
```

```ts type-equiv from="src/main/core/utilityProcess/UtilityProcessError.ts#UtilityProcessErrorCode"
type ProcessErrorCode =
  | 'PROCESS_START_FAILED'
  | 'PROCESS_EXITED'
  | 'PROCESS_PROTOCOL_ERROR'
  | 'PROCESS_REMOTE_ERROR'
  | 'PROCESS_SERIALIZATION_FAILED'
  | 'PROCESS_BLOCKED'
  | 'PROCESS_CIRCUIT_OPEN'
  | 'PROCESS_STOP_FAILED'
```

- **惰性单代际执行**：`client()` 与 `createInstance()` 均在首次 `request()` 或 `openStream()` 时才拉起进程。`client()` 为每个已注册定义缓存一个宿主；`createInstance()` 拥有独立宿主，可选覆盖 `createInitData` 并指定 `restart: 'never'`。
- **有界双向流**：`openStream()` 在显式的双向字节、帧数与待写队列上限下传输扁平标量 `metadata` 与可选 `Uint8Array` 视图，并提供单一输出迭代器。
- **隔离基线环境**：子进程仅继承 `NODE_ENV`、`PATH`、区域/时区、Cherry 临时目录以及必需的操作系统加载器变量——绝不继承 `HOME`、代理变量、令牌或 `NODE_OPTIONS`。

## 不变量

- `INV-UTILITY-PROCESS-01` — 独立工具进程面向同一签名构建中的受信任代码提供崩溃与原生库隔离（绝非操作系统安全沙箱）；定义在注册前必须冻结并校验，且 `client()` 拒绝未注册定义。（执行保障：`src/main/core/utilityProcess/__tests__/defineUtilityProcess.test.ts`、`src/main/core/utilityProcess/__tests__/UtilityProcessManager.test.ts`）
- `INV-UTILITY-PROCESS-02` — 子进程以封闭基线环境启动（`PATH`、locale、`TZ`、`NODE_ENV`、Cherry 临时目录及系统加载器必需项）；绝不继承 `HOME`、代理变量、令牌或 `NODE_OPTIONS`，且 `createEnv()` 仅允许追加非保留键。（执行保障：`src/main/core/utilityProcess/__tests__/environment.test.ts`）
- `INV-UTILITY-PROCESS-03` — 核心层只重启进程，绝不重放进行中的业务请求：请求不自动重试或重放，连续三次基础设施故障会打开熔断器（`PROCESS_CIRCUIT_OPEN`）直至显式调用 `stop({ resetFailures: true })`，且 `restart: 'never'` 实例至多允许一个代际。（执行保障：`src/main/core/utilityProcess/__tests__/ProcessHost.breaker.test.ts`、`src/main/core/utilityProcess/__tests__/UtilityProcessManager.test.ts`）
- `INV-UTILITY-PROCESS-04` — 取消操作原样重抛调用方的 `signal.reason` 而非 `UtilityProcessError`；`terminate` 模式在释放队列前必须等待确认进程退出，且在派发前取消的排队请求绝不终止其他请求的进程。（执行保障：`src/main/core/utilityProcess/__tests__/ProcessHost.cancellation.test.ts`）
- `INV-UTILITY-PROCESS-05` — 维护操作（`withStopped`）按定义串行化，仅在确认子进程退出后执行，期间并发请求以 `PROCESS_BLOCKED` 失败；多宿主并行关闭共用单一停机预算。（执行保障：`src/main/core/utilityProcess/__tests__/ProcessHost.stop.test.ts`）
- `INV-UTILITY-PROCESS-06` — 有界流按方向强制执行字节、帧数与待写上限且输出仅支持单一迭代器，`closed` 仅在处理器确认关闭或确认进程退出后兑现。（执行保障：`src/main/core/utilityProcess/__tests__/ProcessHost.stream.test.ts`、`src/main/core/utilityProcess/__tests__/utilityProcessStream.test.ts`）

## 已废弃与反模式

- **绝不在 V1 中运行不可信代码**：独立工具进程是完整 Node 进程，不具备权限沙箱。
- **禁止在入口文件中编写处理器逻辑**：`utilityEntries/*.ts` 仅保留 `serveUtilityProcess()` 启动调用，处理器放在同级模块中以便脱离 `process.parentPort` 开展单元测试。
- **禁止在 `initialize` 中执行重活或自动重置熔断器**：冷启动 `initialize` 共享 10 秒握手预算；熔断器只能在用户可见的修复动作后重置，绝不放在自动重试循环中。
- **禁止在子进程包中导入主进程模块或绕过代理使用 `undici`**：绝不将 `@application`/`@logger`/`@data/*` 导入子进程入口；需感知代理的 HTTP 请求应使用 `electron.net.fetch()`。

## 文档地图

| 文档 | 覆盖范围 |
| --- | --- |
| [消费者指南](./consumer-guide.md) | 定义声明、入口编写、`createInstance`、恢复契约、`withStopped`、有界流、环境/网络与 Lint 边界 |
| [协议与状态机](./utility-process-protocol.md) | 线协议帧、握手、代际、取消、熔断器、有界流与停机预算 |
| [测试指南](./utility-process-testing.md) | 三层验证体系与真实 Electron 冒烟测试框架 |
| [后续演进](./utility-process-future.md) | V1 刻意留白的边界与规划演进顺序 |
| [架构参考](../architecture/utility-process.md) | 设计动因、归属边界与历史实验依据 |
| [进程管理器参考](../process-manager/README.md) | 外部直启子进程管理与 Electron 独立工具进程的职责区分 |
