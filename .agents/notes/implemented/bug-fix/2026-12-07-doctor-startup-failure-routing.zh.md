# Agent Note：把遗漏的启动失败交给 Doctor

Status: implemented

[English](2026-12-07-doctor-startup-failure-routing.md) | 中文

## Problem

Doctor 原先只有两个入口：bootstrap 之后的兜底 `startApp().catch`，以及 fail-fast 的 `DbService` 对话框。有三类启动失败没有任何转交 Doctor 的机会：

- preboot 阶段的同步异常（实际是 `prepareBackupRestoreSession` 里的 `fs.mkdirSync`）发生在模块作用域，位于 `startApp()` 定义之后但在其 Promise 链之外，因此以未捕获异常逃出了兜底。
- 60 秒内第二次渲染进程崩溃时直接 `application.forceExit(1)`，既不解释原因也没有修复路径。
- 恢复日志为 `failed` / `expired` 时只弹出一个仅能确认的模态框，而 Doctor 实际上会读取该日志。

可用性判断还依赖 `existsSync`，因此一个已落盘但不可执行的载荷也会被视为可用；`launchDoctor` 在子进程真正 spawn 之前就返回，调用方无法区分启动失败。

## Decision

- 把模块作用域的 preboot 代码块整体移入 `startApp()` 顶部、`runDataReset()` 之前，顺序不变。异步函数体在第一个 `await` 之前同步执行，所以单实例获取、路径注册表冻结和特权 scheme 注册的时序保持不变，而同步异常会改为让 `startApp()` reject 并进入 `showStartupFailureDialog`。
- 渲染进程连续崩溃时显示带 Doctor 的对话框，等它结束后再退出；应用已在退出流程中时直接退出，不弹框。
- 恢复日志为 `failed` / `expired` 且 Doctor 可用时提供“继续”和“运行 Doctor”；选择 Doctor 会先清理终态恢复产物，再以日志状态作为 reason 启动并退出。Doctor 不可用时保持原有错误框。
- 可用性判断改为检查可执行文件（普通文件 + POSIX 可执行位），`launchDoctor` 只在 `spawn` 事件后 resolve，对话框拿到的就是真实结果。
- 把启动异常信息、服务错误和渲染进程崩溃原因通过 `--reason` 传给 Doctor。

## Alternatives considered

- 安装全局 `uncaughtException` 处理器。它会把启动很久之后才发生的错误也纳入，而那时弹框加退出是错误的响应方式，还会掩盖本应直接崩溃的问题。
- 保留模块作用域的 preboot，并为每个调用单独包 `try/catch`。七个重复的处理器仍需共享同一个对话框辅助函数，而兜底将不再是唯一的失败边界。
- 恢复失败时自动打开 Doctor。Doctor 会检查并可能改写数据，因此必须由用户显式选择。

lifecycle 服务默认的 `graceful` 策略有意保持不变：这些失败已经由使用方上报并恢复。

## Consequences

preboot 失败现在会显示启动对话框，reason 行会指出失败步骤。渲染进程崩溃对话框在每次崩溃循环中最多出现一次，且不影响“一分钟后自动 reload”的正常行为。恢复失败的 Doctor 转交会先消费日志，重启不会再次进入同一提示；live DB 被滞留在 aside 的情况仍会在清理前抛错并由 fail-fast 路径处理。已落盘但不可执行的载荷现在报告为不可用，而不是在 `spawn` 内部失败。

## Verification

- Regression — 对 `doctorLauncher.test.ts`、`MainWindowService.test.ts`、`backupRestoreGate.test.ts` 运行 `vitest run --project main`：可用性检查忽略不可执行 fixture；`launchDoctor` 在 spawn 后 resolve true、spawn 失败时 resolve false；两个对话框都会转发 `--reason`；连续崩溃会弹出对话框并仍然退出；退出流程中跳过弹框；恢复失败同时提供“继续”和“运行 Doctor”。
- Regression — 隔离数据手动启动：正常启动与退出；注入 preboot 异常后启动对话框带 reason 出现；连续两次强制渲染进程崩溃后出现崩溃对话框；预置 failed 日志后出现含两个按钮的恢复对话框，选择“运行 Doctor”会以 `--reason Restore failed: failed` 启动二进制、清理日志并退出应用。
