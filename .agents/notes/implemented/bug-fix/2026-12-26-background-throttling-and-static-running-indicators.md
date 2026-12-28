# Agent Note: Enable post-paint background throttling and replace persistent ambient spinners

Status: implemented

English | [中文](2026-12-26-background-throttling-and-static-running-indicators.zh.md)

## Problem

On 120Hz macOS displays, running two background Agent sessions accumulated nearly an hour of GPU-process CPU time and continuous 25–30% GPU + Renderer CPU usage even with zero renderer JavaScript activity. Two causes compounded:

1. `WindowType.Main` and `WindowType.SubWindow` kept `backgroundThrottling: false` permanently in `windowRegistry.ts` (a v1 legacy from when streaming ran in the renderer). Even when the window was occluded behind other apps, minimized, or hidden in the tray, Chromium kept running `CVDisplayLink`, CSS infinite animations, and compositor commits at 120Hz.
2. Persistent long-running surfaces (sidebar session/topic rows, right-pane task and automation lists, scheduled-task timelines/indicators, context-usage meters, individual tool badges, and processing model avatars) used infinite decorative animations (`animate-spin`, `animate-pulse`, and `box-shadow` `.animation-pulse`). A single 14px `<svg class="animate-spin">` triggered 120/s main-thread style recalculations (33% total CPU: 15.7% GPU + 16.0% Renderer), keeping an otherwise quiet window continuously awake while background Agents ran.

## Decision

1. **Enable `backgroundThrottling` after initial paint instead of at construction**:
   - Keep `backgroundThrottling: false` in `windowRegistry.ts` during cold construction so `MainApp`'s hidden `requestAnimationFrame` `'painted'` startup gate (including `launchToTray=true`) and `SubWindow`'s eager hidden standby initial paint never starve.
   - In `MainWindowService.setupWindowPresentation`, call `webContents.setBackgroundThrottling(true)` once `drawable && content === 'painted'` (for both foreground and tray launches) or on `ready-to-show` for runtime rebuilds.
   - In `SubWindowService`, subscribe via `onWindowCreatedByType(WindowType.SubWindow)` and call `webContents.setBackgroundThrottling(true)` once `ready-to-show` fires.
   - Leave `SelectionCapsule` unthrottled because its recycled host must measure hidden frames before showing.
2. **Replace persistent ambient spinners and pulses with calm static semantic indicators**:
   - Replace `<Loader2 animate-spin />` / `<LoaderCircle animate-spin />` on long-running status surfaces (`ConversationRowStatus`, `AgentSessionDetailsSections` `TaskStatusIcon`, `SessionAutomationsSection`, `ScheduledTaskConversation`, `ScheduledTaskRuns`, and `ToolStatusBadge`) with static `<CircleDot />` in semantic `text-info` / `text-primary`, completing the existing `Circle` / `CircleDot` / `CircleCheck` / `CircleStop` / `CircleX` icon family without relying on color alone.
   - Remove decorative `isBusy && 'animate-pulse'` from `ContextUsageSummary` meter bars in favor of `transition-[width] duration-200 ease-out` so the meter only animates when token counts change.
   - Replace `MessageGroupModelList`'s `box-shadow` `.animation-pulse` on processing model avatars with a static semantic ring (`ring-2 ring-primary/35`), delete the now-unused `@keyframes animation-pulse` / `.animation-pulse` rules from `animation.css`, and drop the ineffective `will-change: background-position` declaration from `.animation-shimmer` while preserving its original smooth linear sweep.

## Alternatives considered

- **Set `backgroundThrottling: true` statically in `windowRegistry.ts`**: Rejected because `MainApp` reports `'painted'` from `requestAnimationFrame` while hidden during startup (especially with `launchToTray=true`), and `SubWindow` standbys paint their first frame while hidden.
- **Globally downgrade `--animate-spin` / `--animate-pulse` / `.animation-shimmer` to low-FPS `steps()`**: Rejected because discrete stepping degrades visual smoothness on short transient loaders and status shimmer while leaving unnecessary ambient animations mounted on persistent chrome. Removing persistent loops yields `0.0%` GPU/Renderer CPU on quiet views and keeps transient spinners smooth.
- **Patch Blink to GPU-composite `background-position`**: Rejected because maintaining a custom Blink paint-worklet/Skia path across Electron upgrades does not eliminate 120Hz `CVDisplayLink` wakeups from other animations.

## Consequences

- Occluded, minimized, and tray-hidden `Main` and `SubWindow` renderers throttle to ~0% CPU / 0% GPU while main-process AI streaming, Agent sessions, and active Web Audio playback (`AutoReadService`, `PcmPlayback`, `VoiceService`) remain unaffected.
- Viewing a quiet conversation or settings page while Agents run in the background no longer keeps a sidebar `<Loader2 animate-spin />` waking the compositor at 120Hz, bringing idle foreground GPU/Renderer usage to `0.0%`.
- Transient blocking loaders keep smooth `linear` CSS animation, and `.animation-shimmer` keeps its smooth linear sweep at the active focal status line.
- Any future renderer feature that genuinely requires unthrottled hidden-window `requestAnimationFrame` must opt out explicitly via `webContents.setBackgroundThrottling(false)` for the bounded lifetime of that operation (matching `BrowserGuestRegistry`).

## Verification

- Regression — `MainWindowService.test.ts` and `SubWindowService.test.ts` verify post-paint `setBackgroundThrottling(true)` activation across foreground (`content-first`/`paint-first`), `launchToTray=true`, runtime rebuild, `SubWindow` standby `ready-to-show`, and destroyed-window boundaries (`pnpm test:main src/main/services/__tests__/MainWindowService.test.ts src/main/services/__tests__/SubWindowService.test.ts src/main/core/window/__tests__/windowRegistry.test.ts src/main/core/window/__tests__/windowRegistry.invariants.test.ts`).
- Regression — `ConversationRowStatus.test.tsx`, `ScheduledTaskConversation.test.tsx`, `ScheduledTaskRuns.test.tsx`, `AgentSessionDetailsSections.test.tsx`, `AgentContextUsageSummary.test.tsx`, `MessageGroupModelList.test.tsx`, `ToolPartRenderer.test.tsx`, and `MessageMenuBar.translationCopy.test.tsx` verify static running indicators without `animate-spin` and preserved status/accessibility semantics.
- Regression — Production preview benchmark (`electron-vite preview --skipBuild`, Electron 45.8.2, Apple M5 / 120Hz ProMotion, isolated profile, 0 JS work):
  - Idle window with zero persistent animations: `0.0%` GPU CPU, `0.0%` Renderer CPU, `0` Paints, `0` RecalcStyle (vs `33.0%` total CPU / `15.7%` GPU for a single 14px `<svg class="animate-spin">`, and `52.9%` total CPU / `25.6%` GPU for the prior multi-indicator combo).
  - Hidden/occluded window with `backgroundThrottling: true`: `1x-shimmer-only` dropped from `28.0%` (`17.7%` GPU) to `0.5%` (`0.0%` GPU); `1x-svg-spin` dropped from `33.0%` (`15.7%` GPU) to `0.0%` (`0.0%` GPU).
