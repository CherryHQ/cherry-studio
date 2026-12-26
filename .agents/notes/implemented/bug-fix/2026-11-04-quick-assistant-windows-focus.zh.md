# Agent Note: Windows 下隐藏速记助手时用 blur 加 hide 交还焦点

Status: implemented

[English](2026-11-04-quick-assistant-windows-focus.md) | 中文

## 问题

在 Windows 上，用全局快捷键隐藏速记助手（Quick Assistant）面板后，键盘焦点仍留在 Cherry Studio，没有回到之前的前台应用。用户必须点击原应用或按 Alt+Tab 才能继续输入（issue #23292）。

`hideQuickAssistant()` 在 Windows 上使用 `setOpacity(0)` 加 `minimize()`。该做法复制自 `MainWindowService.minimizeToTrayOnWindows()`（PR #16277），对普通重叠窗口有效。但速记助手窗口是 `alwaysOnTop` 加 `skipTaskbar: true` 加 `minimizable: false`（`windowRegistry.ts`，`WindowType.QuickAssistant`），对这类工具窗口 `minimize()` 不能可靠地交还激活状态，且会把窗口留在透明度为 0 的最小化状态，使下一次切换必须走显示恢复路径而不是普通显示。（在锁定的 Electron 45.2.2 中，最小化窗口报告 `isVisible() == false`——`NativeWindowViews::IsVisible()` 在 Windows 上返回 `visible && !IsMinimized()`。）

## 决策

Windows 隐藏流程改为 `setOpacity(0)`、`setAlwaysOnTop(false)`、已聚焦时 `blur()`、再 `hide()`。降级是关键步骤：Chromium 的 `HWNDMessageHandler::Deactivate` 沿源窗口自身 Z 序分段内的 `GW_HWNDNEXT` 查找下一个窗口，因此仍置顶时 `blur()` 只能到达另一个置顶窗口（或无窗口/任务栏），永远到不了之前的普通非置顶应用。先降级（`HWND_NOTOPMOST`）会把速记助手放到普通分段顶部、紧挨之前的应用，激活查找便落到它身上；随后 `blur()` 释放激活状态，`hide()` 移除工具窗口，透明度保证切换过程无闪烁。注册表中的 `reapplyAlwaysOnTop` quirk 会在下一次 `show()` 时重新置顶，`proceedShow()` 恢复透明度为 1。

`QuickAssistantService.ts` 的配套改动：

- `toggleQuickAssistant()` 以 `isVisible() && !isMinimized()` 判断可见，与 `MainWindowService.toggleMainWindow()` 一致。Electron 45 本就把最小化窗口报告为不可见，因此这也使旧版本遗留的最小化窗口走显示/恢复路径，而不是再次隐藏。
- `hideQuickAssistant()` 在窗口已隐藏（包括按 Electron 45 契约的最小化状态）时直接返回；经 `onBlur` 的 `blur()` 重入由 `isFocused()` 防护限制。
- `closeQuickAssistant()` 仅在 Windows 上委托给 `hideQuickAssistant()`。macOS 和 Linux 保持普通 `hide()`，使设置页发起的显式关闭不会因过期的显示时 `wasMainWindowFocused` 值而触发 macOS `<26` 的 `app.hide()` 路径。
- `onMainVisible` 保持直接 `hide()`，因为主窗口本身正在获取激活状态。
- `proceedShow()` 保留对旧版本最小化窗口的 `show()`（而非 `restore()`）恢复逻辑。

macOS 隐藏（26 以下版本的 `app.hide()`）、Linux 隐藏、置顶时的 blur 行为以及无闪烁显示流程均保持不变。

## 考虑过的替代方案

- Windows 继续沿用 `minimize()`：否决，工具窗口无法交还激活状态，且会把窗口留在透明度为 0 的最小化状态，迫使下一次切换走恢复流程。
- 仍保持 `alwaysOnTop` 时 `blur()`（不降级）：否决，Chromium 的激活查找（`GW_HWNDNEXT`）对置顶源窗口只在置顶分段内查找，可能激活另一个置顶窗口或任务栏，而不是之前的普通应用——上游 electron/electron#21963 有实测案例。
- `proceedShow()` 恢复时用 `restore()` 代替 `show()`：否决，现有注释记录了 Electron 多显示器缩放因子缺陷。
- `closeQuickAssistant()` 全平台委托给 `hideQuickAssistant()`：否决，macOS `<26` 下设置页发起的关闭可能因过期的 `wasMainWindowFocused == false` 调用 `app.hide()`，把用户正在操作的设置窗口藏起来。
- 新增原生 `SetForegroundWindow` 模块：否决，与 PR #16277 的结论一致，属于过度设计。

## 影响

在 Windows 上用快捷键、blur 自动隐藏或显式关闭隐藏速记助手后，输入直接回到之前的前台应用，无需额外点击或 Alt+Tab，下一次快捷键显示面板时无可见闪烁。反复切换不会进入“只隐藏不显示”的卡死状态。主窗口托盘行为、macOS 与 Linux 隐藏路径、置顶行为和全屏处理均保持不变。

## 验证

- Regression — `pnpm vitest run --project main src/main/services/__tests__/QuickAssistantService.test.ts src/main/services/__tests__/MainWindowService.test.ts src/main/core/window/__tests__/WindowManager.quirks.test.ts --silent`：3 个文件 / 211 项测试通过（12 + 153 + 46），覆盖 Windows 先降级后 blur 的顺序（透明度 0、`setAlwaysOnTop(false)`、`blur()`、`hide()`）、已失焦时跳过 blur、按 Electron 45 真实契约建模（`isVisible() == false`、`isMinimized() == true`）的最小化窗口切换、旧最小化窗口不用 restore 的显示恢复、已隐藏时无操作、macOS 关闭不调用 app.hide，以及 Windows 隐藏降级后在下一次显示重新置顶的 `reapplyAlwaysOnTop` quirk。
- Fault evidence — 从 Windows 隐藏分支移除 `setAlwaysOnTop(false)` 降级行后，先降级后 blur 与 Windows 关闭两项测试失败（2 failed）；恢复后通过（2 passed）。
- Regression — `pnpm exec oxlint src/main/services/QuickAssistantService.ts src/main/services/__tests__/QuickAssistantService.test.ts src/main/core/window/windowRegistry.ts --deny-warnings`：干净；同一批文件已运行 `pnpm exec oxfmt --write`。
- Regression — `pnpm exec tsc --noEmit -p tsconfig.node.json --composite false`：干净。
- 局限：没有可用的交互式 Windows 桌面，因此原生焦点交还本身（包括存在另一个可见置顶窗口或任务栏的情形）是依据 Chromium 156 / Electron 45.2.2 源码语义与上述模拟窗口调用顺序确立的，未经真实 GUI 运行验证。具备 Windows 桌面的审查者应确认：聚焦一个非置顶应用，呼出速记助手，用快捷键隐藏，检查输入无需点击或 Alt+Tab 即在该应用恢复——并在存在另一个可见置顶窗口时重复。
