# Agent Note: 原生硬件与模型级推理指标采集

Status: proposed

[English](2026-12-25-local-inference-metrics.md) | 中文

## 问题

本地模型监控页（`local_model.get_monitor`）目前依赖 `systeminformation` 和 Electron 的 `powerMonitor.getCurrentThermalState()` 采集硬件状态。在 Apple Silicon Mac 上只能拿到四档粗粒度热状态（`nominal`/`fair`/`serious`/`critical`），拿不到 CPU/GPU 实际摄氏度，也无法将 CPU、物理内存和 GPU 负载归因到当前加载的本地模型进程。使用本地模型时，用户最关心的是模型跑得快不快、模型自身占用了多少资源，以及变慢是否由散热降频或整机争抢导致。

## 方案

参照 `native/system-speech` 的原生包构建、签名与 NDJSON 子进程通信模式，新增独立包 `native/inference-metrics`（`@cherrystudio/inference-metrics`），并在主进程 `src/main/ai/localModel/metrics/` 下新增 `InferenceMetricsService`。

- 原生 Helper 边界（`native/inference-metrics`）：
  - **macOS（Phase 1）**：Swift Helper，无需 `sudo`：通过 IOKit `AppleSMC` 读取 CPU/GPU 摄氏度；通过 `IOAccelerator` `PerformanceStatistics` 读取整机 GPU 占用与显存；通过 `proc_pid_rusage`（`ri_phys_footprint` + 用户态/内核态 CPU 时间）采集目标 PID 的物理内存和 CPU 占用；通过 `AGXDeviceUserClient`（`accumulatedGPUTime` 增量）采集目标 PID 的 GPU 活跃时间。
  - **Windows 与 Linux（Phase 3）**：Windows 端通过 DXGI/PDH/进程计数器采集；Linux 端通过 `/proc`、`sysfs` 与 `hwmon` 采集。平台未提供的传感器统一保持 `undefined`，不伪造 0 值。
  - **构建与签名**：在支持的平台上随 `pnpm dev` / `pnpm debug` 自动增量编译；打包时通过 `before-pack.js` 放在 `asar` 外部（macOS 位于 `Contents/Helpers/cherry-inference-metrics`），采用与 `native/system-speech` 一致的空 entitlements 独立签名。
- 按需常驻生命周期与 NDJSON 协议：
  - 仅在「监控」页签轮询 `local_model.get_monitor` 时按需拉起 Helper；离开页签后空闲超时（如 10 秒无采样请求）或应用退出时自动优雅关闭，后台零常驻开销。
  - 请求经由 stdin 发送 NDJSON（`{"op":"sample","pids":[...]}`），stdout 返回单行 JSON 快照，分别包含整机 `host` 读数与按 PID 聚合的 `processes` 增量。
  - 当 Helper 不存在、平台不支持或异常退出时，`InferenceMetricsService` 自动回退到现有的 `systeminformation` + `powerMonitor` 逻辑，不导致 `local_model.get_monitor` 失败。
- 模型级归因（`InferenceMetricsService`）：
  - 活跃对话推理会话上报其工作进程或外部子进程的 OS PID（`mlx-node`、`node-llama-cpp` 等进程内引擎上报推理 `UtilityProcess` PID；`llama-server`、`ryzen-hybrid-bridge` 等外部引擎上报 `child.pid`）。
  - `InferenceMetricsService` 将活跃会话的 PID 绑定到当前模型，把进程级 CPU%、物理内存与校准后的 GPU 活跃占比和引擎提供的 TPS、TTFT、加载耗时、上下文占用汇总，在 `local_model.get_monitor` 与监控页 UI（Phase 2）中明确区分「当前模型占用」与「整机负载」。

## 考虑过的替代方案

- 继续仅用 `systeminformation` + `powerMonitor`：在无 `sudo` 情况下无法读取 Apple Silicon CPU/GPU 摄氏度，也无法将 GPU 与 `phys_footprint` 内存归因到推理进程。
- 每 2 秒轮询时重新拉起一次性子进程（`ioreg`、`powermetrics` 或一次性 Swift 程序）：每次采样都有进程启动开销，且难以准确计算计数器差值；`powermetrics` 还需要 root 权限。
- 直接在 Electron 主进程引入 Node-API C++/Objective-C++ 原生插件：会与 Electron Node ABI 强耦合且增加原生依赖打包复杂度；独立子进程可以隔离崩溃，并直接复用已验证的 `native/system-speech` 构建签名流水线。
- 将监控历史写入 SQLite：实时诊断视图不需要持久化，避免额外磁盘写入，使用内存短期滑动窗口即可。

## 验收标准

- AC1 — 在无需 root 权限的 Apple Silicon macOS 上，`cherry-inference-metrics` Swift Helper 能通过 NDJSON stdin/stdout 返回有效的 CPU/GPU 摄氏度以及指定 PID 的 `phys_footprint` 内存、CPU 与 GPU 时间增量（verification: unit）
- AC2 — `InferenceMetricsService` 在监控采样时按需拉起原生 Helper，空闲超时或服务停止时自动退出，且在 Helper 缺失或异常退出时无感回退到现有整机采集路径（verification: unit）
- AC3 — `local_model.get_monitor` 分别暴露模型归因指标与整机指标，平台缺失的传感器字段保持 `undefined` 而不伪造为 0（verification: unit）
- AC4 — 监控页在对应处理器卡片上展示真实 CPU/GPU 摄氏度，并区分展示当前模型资源占用与整机负载，同时保持空载占位卡片与 WebGL 趋势图正常渲染（verification: renderer）
- AC5 — macOS 打包产物将 `cherry-inference-metrics` 置于 `asar` 之外，具备有效的嵌套代码签名与空 entitlements，符合 `native/system-speech` 打包规范（verification: packaged artifact）

## 风险

- **不同代际 Apple Silicon 的 SMC 传感器键差异**：M1–M5 系列的 SMC 四字符键名存在差异，Swift Helper 需过滤有效温度范围并在缺失键时省略该字段而非报错。
- **进程级 GPU 占比口径校准**：`AGXDeviceUserClient` 的 `accumulatedGPUTime` 为累计 GPU 执行时间，需按采样窗口合理归一化，避免多队列并发导致显示超过 100% 的误导值。
- **macOS 公证与 Hardened Runtime 兼容性**：临时签名下已验证可读取 IOKit `AppleSMC` 与 `AGXDeviceUserClient`，但正式公证与 Hardened Runtime 打包产物仍需在发版前通过打包烟测确认。
