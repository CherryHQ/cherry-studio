# Agent Note: 忙碌的智能体会话被诊断为网络中断

Status: implemented

[English](2026-12-05-agent-session-busy-diagnosis.md) | 中文

## Problem

在 Work（智能体）会话中，当上一轮仍被视为进行中时发送的后续消息会立即失败：`RequestError` code 为 `-32600`，`data.code = turn.agent_busy`（"another turn is already in progress"）。该失败经 `AiStreamManager` 以上报为 `AI stream error`（`failure.reason = execution_failed`），且没有 provider HTTP 状态，于是渲染层回退到 `error.diagnosis.stream`——"响应传输中断，请检查网络稳定性或重试"。重试会得到同样的拒绝，会话在此之前一直不可用，直到忙碌标记自行清除或重启应用（#26463 中连续三次被拒绝；同一窗口内的 provider 401/403/429 记录表明，失败的一轮将会话留在了忙碌状态）。

两个缺陷叠加：忙碌信号没有自己的诊断分类，而 `failed` 投递（`reply-delivery-failed`）会让会话永久保持忙碌。

#28140 是同一卡死现象的另一条触发路径：不是原生忙碌拒绝，而是提供方错误——`agent generate error`（`AI_APICallError` 包裹网关响应形状校验的 `AI_TypeValidationError`/`ZodError`）之后，会话永久保持忙碌：停止与斜杠命令被 `AgentSessionEditError: busy` 拒绝，删除会话被归档忙碌守卫拒绝，只能重启应用恢复。

## Decision

会话忙碌拒绝现在是一等 `busy` 诊断，优先于传输类分类：

- `src/main/ai/utils/serializeError.ts` 保留顶层 `code`，使 `-32600` 能越过主进程→渲染进程边界（`data` 本就携带着 `turn.agent_busy`）。
- `src/shared/utils/errorCategory.ts` 在 `ERROR_CATEGORIES` 中新增 `busy`，并新增 `isBusyErrorMessage()`，匹配 `turn.agent_busy`、`another turn is already in progress`、`session is still busy`、`still generating`、`unavailable or busy` 等；在 `stream`/`network` 分支之前检查。
- `src/renderer/utils/errorClassifier.ts` 同时从结构（`code === -32600`、`data` 含 `agent_busy`）和文本识别忙碌，返回 `error.diagnosis.busy` 且无设置页跳转，优先于 `streamStage === 'response-stream'` → `stream` 的回退。
- `src/shared/ai/executionFailure.ts` 将 `busy` 映射为 `internal` 原因，并把 `code`/`data` 纳入分类文本，使持久化不再将其记为 `stream_interrupted`。
- `src/main/ai/streamManager/AiStreamManager.ts` 对忙碌的序列化错误打上 `providerErrorCategory: 'busy'`，并在流启动前与流中两条错误路径上跳过 `streamStage = 'response-stream'`。
- `src/main/ai/agentSession/AgentSessionRuntimeService.ts` 的 `markTurnTerminal` 现在会对 `failed` 投递做终态结算（此前直接返回），使 `reply-delivery-failed` 的轮次释放 `isSessionBusy`，不再卡死会话。失败轮次会被保留（`retainedFailedTurns`，并带上其投递错误），显式关闭时以同一回复 ID 重试其最终持久化，而不是直接丢弃；当轮次从未建立投影时，关闭会保留终态错误标记已存入的部件，未存入时补上投递错误。原地忙碌重试在 `beginTurn` 之前把运行时条目的分支锚点从被删除的拒绝回复重定向到替代回复，使现有连接被复用而不是被关闭。
- `src/renderer/pages/agents/useAgentChatRuntimeState.ts` 的重试确认仅淘汰它实际消费的那一条缓存条目，因此确认前送达的忙碌终态事件可以为下一次重试发布新持久化的用户行。
- `error.diagnosis.busy` 文案（中英）告知用户会话仍在忙于上一轮，请等待完成或停止后再试；提示条为 `info` 配重试动作。

## Alternatives considered

- 将忙碌映射到 `bad_request` 或 `server`：否决，两者分别指向服务商设置或服务商故障稍后重试，而忙碌会话需要等待/停止语义，不应跳转设置页。
- 把忙碌留在 `stream` 分类：否决，这正是上报的缺陷，会把会话状态问题指引用户去检查网络。
- 在准入报忙时自动关闭运行时连接：否决，可能杀死正常运行中的上一轮；显式的用户停止仍是重置路径，忙碌文案中已写明。
- 把撞上原生忙碌的新轮次静默转为后续消息重排：否决，此时用户/助手占位行已持久化，重排有重复用户消息的风险；明确的忙碌提示加重试是更安全的契约。

## Consequences

忙碌拒绝展示"仍在忙碌——等待或停止后再试"并提供重试提示条，不再跳转服务商设置；传输错误保持原有 `stream`/`network` 诊断。失败投递会结算为空闲，单轮失败不再将会话卡死在忙碌态。失败轮次终态结算后，会话在所有忙碌范围（前台、归档、编辑）均为空闲，用户停止、需要空闲态的斜杠命令以及归档/删除无需重启应用即可再次接受；这些守卫对真正进行中的轮次仍然拒绝。分类器对裸 `-32600` 仍要求同时出现忙碌信号（code、`agent_busy` 数据或忙碌措辞），无关的 JSON-RPC 非法请求错误不受影响。

## Verification

- Regression — `pnpm vitest run src/shared/utils/__tests__/errorCategory.test.ts src/renderer/utils/__tests__/errorClassifier.test.ts src/shared/ai/__tests__/executionFailure.test.ts`：748 项测试通过，含忙碌用例，断言 `turn.agent_busy` / `another turn is already in progress` 分类为 `busy` 而非 `stream`，即使带有 `streamStage: 'response-stream'`。
- Regression — `pnpm vitest run src/main/ai/agentSession/__tests__/agentSessionRuntimeState.test.ts src/main/ai/agentSession/__tests__/AgentSessionRuntimeService.test.ts`：325 项测试通过，`failed` 投递现可终态结算。
- Regression — `pnpm vitest run src/main/ai/streamManager/__tests__/AiStreamManager.test.ts src/renderer/pages/agents/__tests__/useAgentChatRuntimeState.test.tsx src/main/data/services/__tests__/LocalAgent.test.ts`：275 项测试通过。
- Regression — `pnpm vitest run AgentSessionRuntimeService.test.ts AgentSessionRuntimeService.handoff.test.ts AgentSessionRuntimeService.projection.test.ts`：393 项测试通过，含 #28140 用例：失败投递终态结算后释放前台/归档/空闲忙碌标记、保留回复以便关闭时重试持久化、用户停止可关闭并将其持久化为 `error`、需要空闲态的 `/clear` 可执行而不再被 `busy` 拒绝。
- Regression — `pnpm vitest run ConversationOwnerDeletion.integration.test.ts AgentLifecycleService.workspace.test.ts ErrorBlock.test.tsx`：263 项通过，1 项跳过。
- Regression — `pnpm typecheck:node` 与 `pnpm typecheck:web` 通过；所有变更文件 `pnpm oxlint` 通过；已执行 `pnpm oxfmt`。
- 评审跟进（#29799）：保留的失败轮次带上投递错误，无投影时关闭保留已存储部件；忙碌重试调度把分支锚点重定向到替代回复；渲染层重试仅淘汰实际消费的缓存条目。由 `AgentSessionRuntimeService.test.ts`（301）、`AgentChatContextProvider.test.ts`（33）与 `useAgentChatRuntimeState.test.tsx`（67）回归覆盖并通过；去掉身份守卫后，渲染层用例会再次命名旧行。
