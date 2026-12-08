# Agent Note: 手动压缩上下文期间保持输入框可编辑

Status: implemented

[English](2026-12-08-composer-compaction-draft-handoff.md) | 中文

## Problem

在智能体会话中提交 `/compact` 后，`AgentComposer` 在等待 `ai.agent.session.run_slash_command` 返回期间一直保持 `isDirectSending` 为真。主进程等到 `connection.compact()` 结束才返回结果。输入框传入 `editable={!isDirectSending}`，使编辑器处于 `contenteditable=false` 状态。会话较长时，用户可能有几十秒无法编辑，界面也没有解释原因。

主进程返回接受结果后，输入框会无条件调用 `clearCurrentDraft()`。如果只解除编辑限制，迟到的回复就可能清掉用户在压缩期间输入的内容。如果原输入框已卸载，迟到的回复还可能通过 `writeAgentDraftCache` 将空草稿写入持久化缓存。

## Decision

`AgentSessionRuntimeService.handleCompactionStart` 在调用 `compact()` 前发布 `{ status: 'compacting', trigger: 'manual', … }`。提交命令的输入框观察到这一状态后，将待处理的命令标记为已消费，清除已提交的文本，并打开可编辑的新草稿。收到接受结果时，只有仍拥有该草稿、且尚未卸载的输入框才能清除它。一次性的消费标记用于判断归属，即使用户又输入了一条相同的 `/compact` 也能保留新草稿。

`handleSendDraft` 在入口处拦截手动压缩期间的提交。输入框通过 `sendDisabled` 和 `sendBlockedReason` 反映这一限制，并复用现有的 `chat.compaction.compacting` 文案。用户可以先写好后续消息，等压缩结束且原请求返回后再提交。

## Alternatives considered

- 在压缩期间将后续消息加入队列。这需要让 `ComposerFollowupQueueService` 根据压缩状态处理队列，并在调度时检查运行时状态。Issue #26809 已允许禁用提交并显示原因，因此无需增加一套状态机。
- 让 `/compact` 的 IPC 请求提前返回，使渲染进程无需继续等待。这会改变 `run_slash_command` 的完成语义，而 `useAgentChatRuntimeState` 中的 `trimContext` 操作依赖该语义获取请求是否被接受的结果。
- 显示禁用原因，同时继续锁定编辑器。用户在整个压缩期间仍然只能等待，无法起草下一条消息。
- 新增本地化文案。现有的“正在压缩上下文…”已经说明无法发送的原因。

## Consequences

会话级压缩缓存条目没有请求标识。两个输入框几乎同时为同一会话提交 `/compact` 时，未获得执行机会的输入框可能会先清掉自己的命令文本，随后才收到主进程因忙碌而拒绝的结果。此处接受这一罕见的竞态，以免引入请求标识或改动 IPC 契约。

### Acceptance criteria

- AC1 — 手动压缩开始时，提交命令的输入框打开可编辑的新草稿。此后输入的文本在命令回复到达后仍会保留。 (verification: renderer)
- AC2 — 手动压缩期间禁止提交，并显示压缩中的原因。即使 IPC 回复先于压缩状态结束到达，提交仍被拦截。压缩结束且请求返回后可以发送草稿。 (verification: renderer)
- AC3 — 原输入框卸载后，即使收到迟到的回复，同一会话重新挂载的输入框所保存的草稿也会保留。 (verification: renderer)

## Verification

- AC1 — 渲染进程测试验证手动压缩开始时会打开新草稿，完成提示到达后草稿仍会保留，重新输入相同的 `/compact` 也一样。
- AC2 — 渲染进程测试验证禁用原因，并在压缩仍在进行时分别于 IPC 回复前后尝试提交，最后在压缩结束后将保留的草稿发送一次。
- AC3 — 渲染进程测试验证原请求的回复到达后，重新挂载的输入框所保存的草稿仍会保留。仅移除 `composerMountedRef.current` 检查时，恰好只有此用例失败（`1 failed | 185 passed`）。
- Regression — `pnpm test:renderer src/renderer/components/composer/variants/__tests__/AgentComposer.test.tsx` 的 186 个测试全部通过。三个新增行为断言在修复前的组件上均失败。
- Regression — `pnpm test:renderer src/renderer/components/composer/__tests__/ComposerSurface.lazy.test.tsx` 的 34 个测试全部通过。`pnpm typecheck` 和 `pnpm lint` 的退出码均为 0。

尚未在真实 Electron 环境中验证 ProseMirror 焦点与输入法输入、提示是否可见，以及实际的上下文压缩。
