# Agent Note: 普通对话上下文硬上限

Status: implemented

[English](2026-12-06-normal-chat-context-hard-ceiling.md) | 中文

## Problem

普通对话曾将 72213 token 的提示词按原样发送给声明窗口为 72192 的自定义模型，服务方以 `request (…) exceeds the available context size (…)` 拒绝。80% 输入预算触发器只负责启动 LLM 摘要，当压缩器被禁用、摘要失败或无动作、或找不到保留边界时，超窗提示词仍会被直接发送。

## Decision

待发送提示词遵守 `max(trigger, 90% input room)` 硬上限。当估计值仍超限且 LLM 摘要无法运行或找不到边界时，turn-start 历史与 in-loop `prepareStep` 回退到非 LLM 滑动窗口，丢弃最旧轮次直到估计值符合上限。窗口仅对齐到 `user` 行，保留前置 `system` 消息与工具调用原子性，保留当前问题，且不推进持久压缩边界；单条消息超限则按原样发送，使服务方 400 仍能按 `context_length` 分类并给出清理或压缩动作。回退会校验完整候选（前缀加后缀）后再发送，因此不会单独转发仍超限的最新轮次，且 in-loop 保护在摘要失败后依然有效。窗口化后的附件白名单保留完整路径的 `read_file` 句柄，同名附件幸存时句柄不变。关闭上下文管理时仍按原样发送。

## Alternatives considered

- 在未声明 `max_tokens` 时于 `resolveInputRoom` 内预留余量：会让所有用户的触发提前，属于超出应急保护所需的行为变更。
- 上限取输入预算的 100%：改动最小，但没有为估计误差和补全余量留出空间。
- 在无压缩器时也注册溢出恢复中间件：保持不变；发送前回退与现有 `context_length` 分类已覆盖该路径。

## Consequences

除单条消息超限外，超窗提示词在发送前被窗口化，仍走分类路径。回退不改变存储历史与压缩边界，只缩小当次发送视图。由于上限不低于触发器，100% 阈值设置依然有效。

## Verification

- Regression — `pnpm vitest run src/main/ai/contextBuild/__tests__/resolveInputRoom.test.ts`：9 项通过，包含 72213 对 72192 的上限用例。
- Regression — `pnpm vitest run src/main/ai/runtime/aiSdk/params/features/__tests__/inLoopCompaction.test.ts`：38 项通过，包含无动作与失败时的窗口化及单条消息直通。
- Regression — `pnpm vitest run src/main/ai/streamManager/context/__tests__/PersistentChatContextProvider.compaction.test.ts src/main/ai/streamManager/context/__tests__/PersistentChatContextProvider.overflow.test.ts`：34 项通过，包含精确的 72192/72213 自定义模型形态且存储历史不变。
- Regression — `pnpm vitest run src/main/features/apiGateway/__tests__/errors.http.test.ts`：1200 项通过，锁定 `exceeds the available context size` 为溢出分类。
