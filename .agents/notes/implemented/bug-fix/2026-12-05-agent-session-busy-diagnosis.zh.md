# Agent Note: 忙碌的智能体会话被诊断为网络中断

Status: implemented

[English](2026-12-05-agent-session-busy-diagnosis.md) | 中文

## Problem

在 Work（智能体）会话中，当上一轮仍被视为进行中时发送的后续消息会立即失败：`RequestError` code 为 `-32600`，`data.code = turn.agent_busy`（"another turn is already in progress"）。该失败经 `AiStreamManager` 以上报为 `AI stream error`（`failure.reason = execution_failed`），且没有 provider HTTP 状态，于是渲染层回退到 `error.diagnosis.stream`——"响应传输中断，请检查网络稳定性或重试"。重试会得到同样的拒绝，会话在此之前一直不可用，直到忙碌标记自行清除或重启应用（#26463 中连续三次被拒绝；同一窗口内的 provider 401/403/429 记录表明，失败的一轮将会话留在了忙碌状态）。

两个缺陷叠加：忙碌信号没有自己的诊断分类，而 `failed` 投递（`reply-delivery-failed`）会让会话永久保持忙碌。

## Decision

会话忙碌拒绝现在是一等 `busy` 诊断，优先于传输类分类：

- `src/main/ai/utils/serializeError.ts` 保留顶层 `code`，使 `-32600` 能越过主进程→渲染进程边界（`data` 本就携带着 `turn.agent_busy`）。
- `src/shared/utils/errorCategory.ts` 在 `ERROR_CATEGORIES` 中新增 `busy`，并新增 `isBusyErrorMessage()`，匹配 `turn.agent_busy`、`another turn is already in progress`、`session is still busy`、`still generating`、`unavailable or busy` 等；在 `stream`/`network` 分支之前检查，但泛化措辞仅在没有结构化 HTTP 状态时才算数，结构化的 `agent_busy` 代码仍具权威性。
- `src/renderer/utils/errorClassifier.ts` 同时从结构（`code === -32600`、`data` 含 `agent_busy`）和文本识别忙碌，返回 `error.diagnosis.busy` 且无设置页跳转。历史说明：#26463 的报告来自一个回退逻辑会把忙碌失败渲染为 `error.diagnosis.stream` 的版本；本变更所基于的基线分类器并没有自动的 `streamStage === 'response-stream'` → `stream` 转换，因此保证诊断正确的正是忙碌分支本身，而非移除某种回退。
- `src/shared/ai/executionFailure.ts` 将 `busy` 映射为 `internal` 原因，并把 `code`/`data` 纳入分类文本，使持久化不再将其记为 `stream_interrupted`。无 HTTP 状态的忙碌失败保持 `runtime` 来源，真实 HTTP 状态则优先于已声明的 `busy` 标签。
- `src/main/ai/streamManager/AiStreamManager.ts` 对忙碌的序列化错误打上 `providerErrorCategory: 'busy'`，并在流启动前与流中两条错误路径上跳过 `streamStage = 'response-stream'`。它不会用泛化的忙碌措辞覆盖权威的服务商分类或 HTTP 状态；仅无状态或结构上可证（`agent_busy` / `-32600`）的忙碌信号才会被打标。
- `src/main/ai/agentSession/AgentSessionRuntimeService.ts` 的 `markTurnTerminal` 现在会对 `failed` 投递做终态结算（此前直接返回），使 `reply-delivery-failed` 的轮次释放 `isSessionBusy`，不再卡死会话。保留下来的失败轮次会留存其投递失败诊断，关闭时的重试会像正常关闭路径一样附上该诊断，而不是用裸投影部件将其覆盖。在该关闭时重试落盘之前，保留下来的回复对备份/恢复写入门控（`entryCanWrite`/`drainInFlight`）保持可见，即使会话本身已空闲。
- `error.diagnosis.busy` 文案（中英）告知用户会话仍在忙于上一轮，请等待完成或停止后再试；提示条为 `info` 配重试动作。

## Alternatives considered

- 将忙碌映射到 `bad_request` 或 `server`：否决，两者分别指向服务商设置或服务商故障稍后重试，而忙碌会话需要等待/停止语义，不应跳转设置页。
- 把忙碌留在 `stream` 分类：否决，这正是上报的缺陷，会把会话状态问题指引用户去检查网络。
- 在准入报忙时自动关闭运行时连接：否决，可能杀死正常运行中的上一轮；显式的用户停止仍是重置路径，忙碌文案中已写明。
- 把撞上原生忙碌的新轮次静默转为后续消息重排：否决，此时用户/助手占位行已持久化，重排有重复用户消息的风险；明确的忙碌提示加重试是更安全的契约。

## Consequences

忙碌拒绝展示"仍在忙碌——等待或停止后再试"并提供重试提示条，不再跳转服务商设置；传输错误保持原有 `stream`/`network` 诊断。失败投递会结算为空闲，单轮失败不再将会话卡死在忙碌态。分类器对裸 `-32600` 仍要求同时出现忙碌信号（code、`agent_busy` 数据或忙碌措辞），无关的 JSON-RPC 非法请求错误不受影响。缺少结构信号的泛化忙碌措辞仅在没有 HTTP 状态时才算数，因此引用了忙碌措辞的服务商 400/503 错误保留其状态诊断，也不会被当作从未被准入的回复。Work 的重试会与自身轮次在准入确认中绑定的持久化 ID 绑定，因此另一轮次的忙碌终态不能将其重定向到其他输入；被阻塞的重试则会展示其真实原因，而不是虚构的忙碌错误。

## Verification

- Regression — `pnpm vitest run src/shared/utils/__tests__/errorCategory.test.ts src/shared/utils/__tests__/errorCategoryServiceTier.test.ts src/renderer/utils/__tests__/errorClassifier.test.ts src/shared/ai/__tests__/executionFailure.test.ts src/renderer/services/__tests__/toast.test.ts`：869 项测试通过，含忙碌用例（`turn.agent_busy` 从不归为 `stream`、服务商 503/400 状态优先于泛化忙碌措辞、无状态忙碌保持 `runtime` 来源）、结构化 `insufficient_quota` 代码在 429 时仍归为 `quota`，以及重建提示条保留新失败自身的恢复动作。
- Regression — `pnpm vitest run src/renderer/pages/agents/__tests__/useAgentChatRuntimeState.test.tsx`：87 项测试通过，含生产形态的排队重试（`injected` 确认携带前序轮次的 execution）、跨轮次排队重试绑定、快速重复忙碌拒绝的身份保留、被阻塞重试的原因保留。
- Regression — `pnpm vitest run src/main/data/services/__tests__/LocalAgent.test.ts`：忙碌拒绝行复用、选中同级分支时不复用、已准入的部分回复与服务商 503 回复均不会被当作从未准入而丢弃。
- Regression — `pnpm vitest run src/main/ai/agentSession/__tests__/AgentSessionRuntimeService.handoff.test.ts`：37 项测试通过，含 `failed` 投递可终态结算并保留以供关闭重试，且在 `markTurnTerminal` 释放前台忙碌后仍对备份 drain 可见。
- Regression — `pnpm vitest run src/main/ai/streamManager/__tests__/AiStreamManager.test.ts src/main/ai/agentSession/__tests__/AgentSessionRuntimeService.test.ts`：507 项测试通过。
- Regression — `pnpm typecheck:node` 与 `pnpm typecheck:web` 通过；`pnpm i18n:check`、`pnpm docs:check-notes`、`pnpm oxlint`、`pnpm oxfmt --check` 在变更文件上通过。
