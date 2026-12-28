# Agent Note: 解耦 ACP 会话事件与桌面端命名

Status: implemented

[English](2026-12-24-acp-session-events.md) | 中文

## 问题

`@cherrystudio/agent-runtime-acp` 中虽然同步增量事件分发器本身不依赖 Electron 或桌面业务，却保留了一套以桌面端命名的旁路（`desktopUpdates.ts`、`AcpDesktopEvents`、`DesktopOptions`、`initializeDesktop` 以及 `runtime.ts` 中的 `if (desktop)` 分支）。这导致外部 `createAcpRuntime` 调用方无法使用该事件流，也无法统一声明 `session` 能力（`compaction`、`notices`、布尔 `configOptions`）或接收原生回合与后台任务路由。

## 决策

将 `desktopUpdates.ts` 重命名为 `sessionEvents.ts`（`AcpSessionEvents`、`bindSessionEvents`），把 `clientInfo`、`events`、`denyMutation`、`harness` 和 `capabilities` 收口到统一的 `AcpRuntimeOptions`，并从 `packages/agent-runtime-acp/src/` 移除 `DesktopOptions`、`initializeDesktop` 及 `if (desktop)` 双轨分支。为所有 `createAcpRuntime` 和 `connectAcpStdio` 调用方统一声明 `session` 能力并接入原生回合与后台任务路由。

## 考虑过的替代方案

将 `desktopUpdates.ts` 整体移回 `src/main/ai/runtime/acp/` 虽然能缩小包体积，但会让外部 SDK 调用方失去压缩状态机、原生回合交叠缓冲与回合后继续输出等通用协议兼容处理。

## 影响

`@cherrystudio/agent-runtime-acp/v1` 中的 `AcpDesktopEvents` 替换为 `AcpSessionEvents`。启用同步事件流模式的句柄调用 `handle.observe()` 时返回 `session-events-mode`。

## 验证

- Regression — `pnpm test:agent-runtime-acp packages/agent-runtime-acp/tests/runtime.test.ts packages/agent-runtime-acp/tests/lifecycle.test.ts packages/agent-runtime-acp/tests/desktopWire.test.ts`：验证直接通过 `createAcpRuntime({ events: 'per-session' })` 分发 `AcpSessionEvents`、声明 `session` 能力及压缩事件（85/85 通过）。
- Regression — `pnpm test:main src/main/ai/runtime/acp/__tests__/kimiProtocol.test.ts src/main/ai/runtime/acp/__tests__/codeBuddyProtocol.test.ts src/main/ai/runtime/acp/__tests__/qwenPromptSuggestion.test.ts src/main/ai/runtime/acp/__tests__/grokProtocol.test.ts src/main/ai/runtime/acp/__tests__/acpSteerAdapters.test.ts`：验证桌面端 ACP 协议消费方切换为 `AcpSessionEvents` 与 `connectAcpStdio` 后全部通过。
