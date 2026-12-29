# Agent Note: 用 Electron 自带的 Node 运行产品测试

Status: implemented

[English](2026-12-24-electron-test-runtime.md) | 中文

## 问题

测试原先运行在系统 Node 26.15.1（V8 14.6）上，而应用运行在 Electron 45.8.2（Node 24.24.0，V8 15.6）上。只有 Node 26 才有的 API 可能通过测试，却在应用里报错。较旧的 V8 也会造成误报：`Temporal` 格式化中文日期的结果与应用不同。

## 决策

Vitest 与其他开发工具一样，仍运行在系统 Node 上。`tests/electronPool` 中的自定义 pool 扩展了 Vitest 的 fork worker，通过 `ELECTRON_RUN_AS_NODE` 让每个产品测试文件在 Electron 上运行。命令保持不变。

- 消息经 `seroval` 以 JSON 传输。Electron 的 V8 写出的结构化克隆格式比 Node 26 能读取的更新，因此 Vitest 的默认编码会失败。
- worker 中的 `process.execPath` 指向系统 Node。如果环境中缺少 `ELECTRON_RUN_AS_NODE`，用 Electron 启动的子进程会作为应用打开并弹出错误对话框。
- `scripts` 和 `docs-content-mapper` 测试的是开发工具，因此留在系统 Node 上。`remote-transport` 也留在系统 Node 上，因为它的测试模拟移动端，需要 Electron 加密模块不支持的 ChaCha20-Poly1305。
- 在 Linux 上，`tests/electronPool/linuxSharpTests.json` 列出的 22 个文件通过 `main-sharp` 项目运行在系统 Node 上。`sharp` 自带的 glib 与 Electron 加载的 glib 冲突，解码图片会使 worker 崩溃（[#20485](https://github.com/CherryHQ/cherry-studio/issues/20485)）。

## 考虑过的替代方案

- 让整个 Vitest 运行在 Electron 上，需要为每条命令加包装脚本，直接调用 `vitest` 会失效，工具测试也会离开系统 Node。
- 把系统 Node 退回 24 可以对齐 Node API，但不能对齐 V8，而且 Node 24 默认没有 `Temporal`。
- 在 Linux 上跳过 `sharp` 测试，可以让更多文件留在 Electron 上。但 CI 只在 Linux 上运行主进程测试，图片处理将失去 CI 覆盖。

## 影响

- 测试使用的是 Electron 的 Node，没有浏览器窗口，不能替代在运行中的应用里做的检查。
- 原先使用 worker 线程的项目改用进程。本地抽样的 38 个渲染进程测试文件，耗时从 6.0 秒变为 7.5 秒。
- pool 设置了 Vitest `ForksPoolWorker` 的私有字段，升级 Vitest 可能使其失效。
- 测试启动的子进程，以及各包自己的 `vitest.config.ts`，仍使用系统 Node。
- 在 #20485 修复之前，CI 无法发现 `sharp` 崩溃。修复时应删除 `linuxSharpTests.json` 和 `main-sharp` 项目。

## 验证

- Regression — `tests/helpers/__tests__/testRuntime.test.ts`：当产品测试不再运行于 Electron 的 Node，或 `process.execPath` 会把 Electron 作为应用启动时，测试失败。
- Regression — `scripts/__tests__/validationPlan.test.ts`：当 CI 的 main 组不再选择 `main*`（这会使 Linux 漏掉 `main-sharp`）时，测试失败。
