# Agent Note：启动完成后主进程 CPU 采样抓取

Status: implemented

[English](2026-12-01-post-boot-cpu-profile-capture.md) | 中文

## 问题

Issue #26120 报告了一次持续约 17 分钟的单核主进程自旋，触发条件是带着被中断的 agent/assistant 积压任务启动。报告里没有附主进程 CPU 采样，热点调用栈因此未知，任何修复都无法由证据支撑。

主进程采样能力是有的，但只覆盖启动阶段：`LifecycleManager` 只抓「到 `whenReady` 为止」这一段，写出 `boot-whenReady.cpuprofile`。窗口显示之后才开始的自旋、或越过 `allReady` 通知仍持续的自旋，就完全失去归属——报告人看得见自旋，却说不出是哪个函数在吃 CPU。

## 决策

- 在 `src/main/core/diagnostics.ts` 新增 `startPostBootDiagnostics(filePath)`：在 `Application.bootstrap()` 中、紧接 `lifecycleManager.allReady()` 之前启动一次现有的 `CpuProfiler`，把 `post-boot.cpuprofile` 写到 `app.logs` 下、与 `boot-whenReady.cpuprofile` 并列。
- 每次启动最多一个 300,000 ms 的采集窗口，在窗口到期或正常退出中较早的那一刻停止。重复或并发调用 stop 合并为一次写出与一次断开，持有的定时器两种路径都会清理。
- 复用现有的 `DIAGNOSTICS_ENABLED`（`CS_DIAGNOSTICS`）开关。诊断关闭时，代码在路径解析、inspector 构造、定时器创建之前就返回，不产生任何副作用。
- 采样间隔沿用 1,000 µs，`boot-whenReady.cpuprofile` 行为不变。
- 采集开始、写出、失败都以 `[Diagnostics/post-boot]` 记录。诊断自身失败只记日志，绝不阻断 `allReady()` 或服务销毁；启动失败时已获取的 inspector 会话会被释放。

300,000 ms 是**计划中的观测预算，不是抢占式截止时间**：定时器无法打断被同步阻塞的主线程。超出窗口的自旋仍然会以 V8 在停止那一刻缓冲到的采样收尾；文档照这个事实写，而不是承诺「冻结期间一定抓得到」。

## 曾考虑的替代方案

- **常驻 CPU 看门狗 / 持续高占用检测器。** 需要一个没人测过的阈值，并且给每次启动都加上常驻开销，而不是一个可选窗口。
- **给每个 job 加开始/结束埋点。** 在采样开口之前就先认定嫌疑对象；采样更便宜，也不预先押注「积压重放」这个假设。
- **把采样频率提高到 100 µs。** 之前的启动阶段工作实测该频率下 inspector 开销约为 10 倍（≈135 ms），足以淹没它本来想暴露的亚 100 ms 差异。
- **只在检测到积压时才埋点。** 这正是本 Issue 在质疑的那个检测启发式。
- **把现有 `boot-whenReady` 窗口延长到覆盖 `allReady()`。** 两个阶段混进同一个文件，评审者将无法判断某条采样属于启动还是属于积压重放。

## 影响

- 开启诊断的启动会在就绪后再保持一个 inspector 会话最多五分钟。代价是 V8 采样器（个位数百分比），不是轮询循环；开关关闭时不存在。
- `post-boot.cpuprofile` 可能有数 MB，与其它诊断产物一起落在 `app.logs`。
- 在就绪五分钟后才开始的自旋落在窗口之外。
- 本改动既不归属也不修复报告中的自旋，也不引入重试上限、purge 超时或 `recovery=skip` 逃生开关。在采样点出热点调用栈之前，Issue #26120 保持开启。

## 验证

- 回归 —— `node node_modules/vitest/vitest.mjs run --project main src/main/core/__tests__/diagnostics.test.ts src/main/core/application/__tests__/Application.diagnostics.test.ts`：诊断关闭时启动不获取 inspector 会话、不解析路径、不创建定时器、不写文件；开启时在 299,999 ms 仍处于采集态、在 300,000 ms 写出一次；提前退出写出一次并清理定时器；inspector 启动失败与采样写出失败都只记日志，不阻断 `allReady()` 与销毁流程。
- 回归 —— 同一次运行包含真实 `node:inspector` 演练：在 `onAllReady()` 中调度的 `postBootSentinelWorkload` 不出现在 `boot-whenReady.cpuprofile` 中，只出现在 `post-boot.cpuprofile` 中。
- 回归 —— `pnpm typecheck:node`、`pnpm exec oxlint --deny-warnings`、以及针对改动文件的 `pnpm exec eslint` 均通过。
- 回归 —— 未覆盖：带 `CS_DIAGNOSTICS=1` 的打包 Electron 实机启动，以及报告人所处的 Linux/Wayland 积压场景均未执行；两者留待报告人下一次采样。
