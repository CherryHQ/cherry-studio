# Agent Note: Native hardware and per-model inference metrics

Status: implemented

English | [中文](2026-12-25-local-inference-metrics.zh.md)

## Problem

The local model Monitor tab (`local_model.get_monitor`) currently samples host metrics through `systeminformation` and Electron's `powerMonitor.getCurrentThermalState()`. On Apple Silicon Macs this only reports coarse four-level thermal pressure (`nominal`/`fair`/`serious`/`critical`) rather than real CPU/GPU Celsius temperatures, and it cannot attribute CPU, physical memory, or GPU activity to the currently loaded local model versus the rest of the machine. Users running local models want to know how fast the model is running, how much compute and memory the model itself consumes, and whether thermal throttling or host contention is causing slowdowns.

## Decision
Introduce a dedicated native helper package `native/inference-metrics` (`@cherrystudio/inference-metrics`) following the same packaging, signing, and NDJSON subprocess contract as `native/system-speech`, together with a main-process `InferenceMetricsService` under `src/main/ai/localModel/metrics/`.

- Native helper boundary (`native/inference-metrics`):
  - **macOS (Phase 1)**: Swift helper using IOKit `AppleSMC` for CPU/GPU Celsius temperatures (no `sudo`), `IOAccelerator` `PerformanceStatistics` for host GPU utilization/memory, `proc_pid_rusage` (`ri_phys_footprint` + user/system CPU time) for per-PID memory and CPU attribution, and `AGXDeviceUserClient` (`accumulatedGPUTime` delta) for per-PID GPU attribution.
  - **Windows & Linux (Phase 3)**: Windows helper using DXGI/PDH/process counters; Linux collector using `/proc`, `sysfs`, and `hwmon`. Missing platform sensors stay `undefined` rather than returning synthetic zeros.
  - **Packaging & signing**: Built incrementally during `pnpm dev` / `pnpm debug` on supported hosts and bundled outside `asar` (`Contents/Helpers/cherry-inference-metrics` on macOS) via `before-pack.js` with empty entitlements, matching `native/system-speech`.
- On-demand helper lifecycle & NDJSON protocol:
  - Main spawns the helper lazily only when the Monitor tab polls `local_model.get_monitor`, and stops it automatically after an idle timeout (e.g., 10 seconds without requests) or on app stop so there is zero background overhead when the tab is closed.
  - Requests travel over stdin as NDJSON (`{"op":"sample","pids":[...]}`) and return a single-line JSON snapshot over stdout containing `host` readings and per-PID `processes` deltas.
  - If the helper binary is unavailable, unsupported, or fails, `InferenceMetricsService` falls back transparently to the existing `systeminformation` + `powerMonitor` path without failing `local_model.get_monitor`.
- Model-level attribution (`InferenceMetricsService`):
  - Active chat inference sessions report their worker or child OS PID (`UtilityProcess` PID for in-process engines like `mlx-node` and `node-llama-cpp`; child process PID for external engines like `llama-server` and `ryzen-hybrid-bridge`).
  - `InferenceMetricsService` binds the active session's PID(s) to the current model, aggregates process CPU%, physical memory, and calibrated GPU activity alongside engine-provided TPS, TTFT, load time, and context usage, and explicitly separates model-attributed readings from host-wide readings in the `local_model.get_monitor` schema and Monitor UI (Phase 2).

## Alternatives considered

- Keep `systeminformation` + `powerMonitor` only: cannot read Apple Silicon CPU/GPU Celsius temperatures without `sudo` and cannot attribute GPU or `phys_footprint` memory to the inference process.
- Spawn a short-lived native CLI (`ioreg`, `powermetrics`, or one-shot Swift binary) on every 2-second poll: adds process-spawn overhead every tick and cannot compute accurate counter deltas cleanly; `powermetrics` also requires root privileges.
- Embed a Node-API C++/Objective-C++ native addon directly in the Electron main process: increases ABI coupling to Electron Node headers and native-dependency bundling complexity, whereas an out-of-process helper isolates crashes and reuses the proven `native/system-speech` build and signing pipeline.
- Store historical telemetry in SQLite: unnecessary persistence and write amplification for a live diagnostic view; an in-memory rolling window in `InferenceMetricsService` / renderer is sufficient.

## Verification
- AC1 — On Apple Silicon macOS without root privileges, the `cherry-inference-metrics` Swift helper returns valid CPU/GPU Celsius temperatures and per-PID `phys_footprint` memory, CPU, and GPU time deltas over NDJSON stdin/stdout (verification: unit)
- AC2 — `InferenceMetricsService` spawns the native helper lazily on monitor sampling, shuts it down after idle expiry or service stop, and falls back cleanly to host-only `systeminformation` readings when the helper is absent or exits unexpectedly (verification: unit)
- AC3 — `local_model.get_monitor` exposes separate model-attributed metrics and host-wide metrics with `undefined` for unsupported sensors rather than synthetic zeros (verification: unit)
- AC4 — The Monitor tab renders real CPU/GPU temperatures on processor cards and distinguishes current-model resource usage from host-wide utilization without breaking idle placeholders or WebGL trend rendering (verification: renderer)
- AC5 — Packaged macOS builds bundle `cherry-inference-metrics` outside `asar` with valid nested code signing and empty entitlements matching `native/system-speech` (verification: packaged artifact)

## Consequences
- **SMC sensor key variance across Apple Silicon generations**: SMC four-character keys vary between M1–M5 chips; the Swift helper must filter valid temperature ranges and tolerate missing keys by omitting readings instead of failing.
- **Process GPU attribution calibration**: `AGXDeviceUserClient` `accumulatedGPUTime` is cumulative GPU execution time and requires careful delta/window normalization so multi-queue bursts do not display misleading percentages above 100%.
- **macOS notarization and hardened runtime**: Reading IOKit `AppleSMC` and `AGXDeviceUserClient` works with ad-hoc signing, but notarized release builds with hardened runtime must be smoke-tested in CI/release validation before relying on it unconditionally.
