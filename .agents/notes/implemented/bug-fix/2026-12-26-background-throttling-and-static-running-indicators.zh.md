# Agent Note: 首帧后开启后台节流并将常驻运行态改为静态语义指示器

Status: implemented

[English](2026-12-26-background-throttling-and-static-running-indicators.md) | 中文

## 问题

在 120Hz macOS 显示器上，仅运行两个后台 Agent 会话即可在 5 小时内累计近 1 小时 GPU 进程 CPU 时间，即使渲染进程几乎无 JS 执行，GPU + Renderer 也持续占用 25–30% 以上 CPU。问题由两方面叠加引起：

1. `WindowType.Main` 与 `WindowType.SubWindow` 在 `windowRegistry.ts` 中永久保持 `backgroundThrottling: false`（v1 时代渲染进程直连流式请求的遗留设置）。窗口被其他应用遮挡、最小化或藏入托盘后，Chromium 仍以 120Hz 驱动 `CVDisplayLink`、无限 CSS 动画和合成提交。
2. 长时常驻表面（左侧会话列表行、右侧任务与自动化列表、定时任务时间线与状态位、上下文用量条、单个工具状态徽章、处理中模型头像）普遍使用无限装饰动画（`animate-spin`、`animate-pulse` 及 `box-shadow` 驱动的 `.animation-pulse`）。单个 14px `<svg class="animate-spin">` 即可每秒触发 120 次主线程样式重算（占 33% 总 CPU：15.7% GPU + 16.0% Renderer），导致后台跑 Agent 时连静止页面也被持续唤醒。

## 决策

1. **在首帧绘制完成后动态开启 `backgroundThrottling`，而非构造期静态开启**：
   - `windowRegistry.ts` 构造阶段保留 `backgroundThrottling: false`，确保 `MainApp` 在隐藏启动期（含 `launchToTray=true`）通过 `requestAnimationFrame` 上报 `'painted'` 以及 `SubWindow` 预热 standby 的隐藏首帧不会被饿死。
   - 在 `MainWindowService.setupWindowPresentation` 中，当 `drawable && content === 'painted'`（同时覆盖前台启动与托盘启动）或运行期重建触发 `ready-to-show` 后，调用 `webContents.setBackgroundThrottling(true)`。
   - 在 `SubWindowService` 中，通过 `onWindowCreatedByType(WindowType.SubWindow)` 监听 `ready-to-show`，首帧就绪后调用 `webContents.setBackgroundThrottling(true)`。
   - `SelectionCapsule` 保持不节流，因其复用宿主需在隐藏态完成尺寸测量后再显示。
2. **将常驻环境态 spinner / 闪烁替换为克制的静态语义指示器**：
   - 将长时运行态表面的 `<Loader2 animate-spin />` / `<LoaderCircle animate-spin />`（`ConversationRowStatus`、`AgentSessionDetailsSections` `TaskStatusIcon`、`SessionAutomationsSection`、`ScheduledTaskConversation`、`ScheduledTaskRuns`、`ToolStatusBadge`）统一替换为静态 `<CircleDot />`（语义色 `text-info` / `text-primary`），与现有 `Circle` / `CircleCheck` / `CircleStop` / `CircleX` 图标族形成形状与颜色双区分。
   - 移除 `ContextUsageSummary` 进度条上的装饰性 `isBusy && 'animate-pulse'`，改为 `transition-[width] duration-200 ease-out`，仅在 token 数值实际变化时平滑过渡。
   - 将 `MessageGroupModelList` 中处理中模型头像的 `box-shadow` `.animation-pulse` 替换为静态语义环（`ring-2 ring-primary/35`），删除 `animation.css` 中不再被引用的 `@keyframes animation-pulse` / `.animation-pulse`，并移除 `.animation-shimmer` 上无效的 `will-change: background-position`，同时完整保留原有 `linear` 流光扫过效果。

## 考虑过的替代方案

- **在 `windowRegistry.ts` 中静态设为 `backgroundThrottling: true`**：拒绝——`MainApp` 在隐藏启动期通过 `requestAnimationFrame` 上报 `'painted'`（特别是 `launchToTray=true`），`SubWindow` 预热 standby 也需在隐藏态完成首帧绘制。
- **全局将 `--animate-spin` / `--animate-pulse` / `.animation-shimmer` 降为低帧率 `steps()`**：拒绝——离散步进会降低短时加载器与流光的顺滑质感，且未解决常驻界面过度动效的根本问题。直接移除常驻无限循环后，静止页面可达 `0.0%` GPU/Renderer 占用，同时保留瞬态加载的丝滑体验。
- **修改 Blink 底层使 `background-position` 走 GPU 合成**：拒绝——跨 Electron 升级维护自定义 Blink/Skia 合成路径成本高，且无法消除其他动画带来的 120Hz `CVDisplayLink` 唤醒。

## 影响

- 被遮挡、最小化或常驻托盘的 `Main` 与 `SubWindow` 渲染进程会自动降频至约 0% CPU / 0% GPU；主进程 AI 流式/Agent 执行以及播放音频期间的语音能力（`AutoReadService`、`PcmPlayback`、`VoiceService`，受 Chromium 音频豁免）均不受影响。
- 后台运行 Agent 时浏览其他静止对话或设置页，不再因侧边栏 `<Loader2 animate-spin />` 以 120Hz 唤醒合成器，静止前景页可保持 `0.0%` GPU/Renderer 占用。
- 瞬态阻塞加载器保持丝滑的 `linear` 旋转，焦点状态行的 `.animation-shimmer` 保留原有流光扫过效果。
- 后续若渲染层新增确需在隐藏窗口运行 `requestAnimationFrame` 的能力，应在操作生命周期内显式调用 `webContents.setBackgroundThrottling(false)`（与 `BrowserGuestRegistry` 保持一致）。

## 验证

- Regression — `MainWindowService.test.ts` 与 `SubWindowService.test.ts` 覆盖前台启动（`content-first`/`paint-first`）、`launchToTray=true`、运行期重建、`SubWindow` 预热 `ready-to-show` 及已销毁窗口边界下的 `setBackgroundThrottling(true)` 调用行为（`pnpm test:main src/main/services/__tests__/MainWindowService.test.ts src/main/services/__tests__/SubWindowService.test.ts src/main/core/window/__tests__/windowRegistry.test.ts src/main/core/window/__tests__/windowRegistry.invariants.test.ts`）。
- Regression — `ConversationRowStatus.test.tsx`、`ScheduledTaskConversation.test.tsx`、`ScheduledTaskRuns.test.tsx`、`AgentSessionDetailsSections.test.tsx`、`AgentContextUsageSummary.test.tsx`、`MessageGroupModelList.test.tsx`、`ToolPartRenderer.test.tsx` 与 `MessageMenuBar.translationCopy.test.tsx` 验证常驻运行态改为静态指示器、无 `animate-spin` 残留且状态与无障碍语义保持一致。
- Regression — 生产预览包实机基准（`electron-vite preview --skipBuild`，Electron 45.8.2，Apple M5 / 120Hz ProMotion，隔离 profile，0 JS 负载）：
  - 无常驻动画的静默窗口：`0.0%` GPU CPU、`0.0%` Renderer CPU、`0` 次 Paint、`0` 次 RecalcStyle（对比单个 14px `<svg class="animate-spin">` 占 `33.0%` 总 CPU / `15.7%` GPU，原多指示器组合占 `52.9%` 总 CPU / `25.6%` GPU）。
  - 后台遮挡 + `backgroundThrottling: true`：`1x-shimmer-only` 由 `28.0%`（GPU `17.7%`）降至 `0.5%`（GPU `0.0%`）；`1x-svg-spin` 由 `33.0%`（GPU `15.7%`）降至 `0.0%`（GPU `0.0%`）。
