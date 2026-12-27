# Agent Note: 有任务运行时在主窗口确认退出

Status: implemented

[English](2026-12-15-in-app-quit-confirmation.md) | 中文

## 问题

原生警告不跟随应用主题，操作时需要系统级输入。将退出确认移到主窗口后，如果窗口隐藏、渲染进程正在重新加载或不可用，用户就可能无法退出。

## 决定

`RuntimeQuitConfirmationService` 注册一个退出守卫。空闲时，守卫同步放行。有任务运行时，服务显示主窗口，通过 `app.quit_confirmation.requested` 发送本地化文案。`QuitConfirmationHost` 使用 `@cherrystudio/ui` 的 `ConfirmDialog` 显示一个对话框，初始焦点位于“继续运行”。守卫只接受目标窗口针对当前请求 ID 发出的 `app.quit_confirmation.ack` 和 `app.quit_confirmation.respond`。如果提交决定的 IPC 请求被拒绝，对话框保持打开，允许用户重试，确保守卫仍能收到决定。

显示窗口和等待展示回执共用三秒时限。重建后的渲染进程通过 `navigation.protocol_dispatch_ready` 通知服务已就绪，服务可据此重发尚未收到回执的请求。收到回执后停止计时。再次请求退出时，服务恢复窗口。若此前已收到回执，服务会用相同 ID 再次请求回执，以检测宿主是否仍在。

每个请求只结束一次，并在条件允许时发送 `app.quit_confirmation.ended`。显示窗口的过程中可能同步触发关闭事件，因此守卫在重新计时前再次检查请求是否已结束、窗口和渲染进程是否可用。旧请求无法清除后续请求。展示失败或渲染进程失效时，服务通过 `setImmediate` 等原生 `before-quit` 调用栈退出后再调用 `dialog.showMessageBox`，即使创建窗口同步失败也能避免 macOS 重入问题（#27559/#27570）。显示警告前，服务再次检查应用是否正在退出以及服务是否已停止或销毁。

## 考虑过的替代方案

限制用户做决定的时间会打断阅读。单独创建窗口会增加启动开销。仅通过 `PopupService` 的 `popup.confirm` 弹窗，守卫无法获得展示回执，也无法在回退时关闭指定的过期提示。

## 影响

冷启动重建窗口可能触发原生警告。收到回执后，若宿主静默卸载，用户可能需要再次请求退出。两种对话框都默认让任务继续运行。`Application` 仍负责执行硬性退出限制，并在批准后重新发起退出。

## 验证

主进程专项测试通过 68 项，渲染进程测试通过 13 项。Electron 冒烟测试通过 1 项，耗时 9.0 秒。

- AC1 — `quitConfirmation.test.ts` 在生成过程中检测到一个对话框，截取了浅色和深色主题画面，原生警告调用次数为零。
- AC2 — `QuitConfirmationHost.test.tsx` 覆盖了提交决定遭拒后的重试。Electron 验证了“继续运行”初始获得焦点，按 Escape 或在初始焦点下按 Enter 均保留生成任务。
- AC3 — `RuntimeQuitConfirmationService.test.ts` 验证了空闲时同步放行、取消退出和明确确认退出。`Application.quitGuards.test.ts` 覆盖了硬性退出限制。
- AC4 — Electron 隐藏主窗口，调用 `app.quit()` 后验证窗口恢复显示并获得焦点。Windows 和 Linux 的焦点行为仍需桌面验证。
- AC5 — 服务测试验证了缺少回执或渲染进程失效时只回退一次，收到回执后用户考虑的时间不限。再次请求退出时同步关闭窗口没有遗留计时器，下一次提示仍能接受退出决定。
- AC6 — Playwright 取消两次后再次请求退出，点击“中断并退出”，观察到退出码为 0。macOS 原生托盘、Dock 和 ⌘Q 退出入口仍需手动验证。
