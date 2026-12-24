# Agent Note: 限制智能体轮次首次有效输出前的等待时间

Status: implemented

[English](2026-11-07-agent-turn-startup-output-bound.md) | 中文

## 问题

智能体轮次可能持续数分钟没有任何模型输出。唯一的时限是获取数据源后才生效的 120 分钟逐项空闲计时器，因此获取数据源本身可能无限等待。到期时结果为 `paused`，而不是可见的超时错误。

[聊天流空闲决策](2026-10-29-chat-stream-idle-bound.md) 继续负责较长的逐项空闲额度。本决策为满足条件的智能体执行增加独立启动时限，同时保留已有输出的流和其他调用方的空闲额度。

## 决策

`AiStreamManager` 仅为 `runtime.kind === 'agent-session'` 且没有显式 `requestOptions.timeout` 的执行提供首次有效输出前的 90 秒预算。单调时钟起点为执行的 `startedAt`，包含执行循环设置截止计时器之前已经流逝的时间。数据源获取和消费都与中止信号竞争；迟到的数据源会被取消而不被消费，不配合取消的操作不能延迟可见失败。

明确的有效输出白名单接受非空且不裁剪空白的文本、推理和工具输入增量；工具输入、审批控制和结果事件，包括合法的空输入或空结果；非空的 `data-agent-plan` 更新（排除 `removed: true`、空对象、空 `entries` 以及空白条目或空白 markdown）；以及可用的文件或来源 URL、文档标题。消息源对权威快照和实时 `AgentPartChange` 事件（`part-append`、`part-correct`、`part-add`、`part-put`）采用对应内容检查，同时忽略 `part-open`、`part-finish`、空载荷、其他 `data-*` 部分、无输入的 `input-streaming` 以及仅投影的 `approval-requested` 部分。管理控制、边界、空的开始事件或骨架、其他 `data-*` 部分和心跳都不会终止启动计时。正常完成的空响应仍为成功。有效输出永久终止启动计时，保留既有空闲策略。

原生智能体推理穿过进程内网关（包括 HTTP 代理流和对象传输）时，线协议无法表达的上游进度（增量工具参数）会在进程内回传给持有启动期限的执行。网关与执行侧共用同一有效输出判定表，避免仍在产出的模型因协议转换缓冲而被误判超时。对于线协议产生模型进度但不投影可见消息块的运行时（特别是 Codex 主线程的 `item/reasoning/summaryTextDelta`、`item/reasoning/textDelta` 以及非空的已完成 `reasoning` 项），会向 `AgentSessionRuntimeService` 发出 `model-progress`，由其调用同一个 `notifyUpstreamOutput` 入口。Codex 轮次内的自动 `contextCompaction` 改为发出携带 `done` 锚点的 `compaction-complete`，不再发出宿主编写的 `'Conversation context compacted.'` 文本，避免压缩完成提示提前解除启动期限。准备阶段的推理（回复之前跑的压缩摘要）因此不会解除期限：连接或压缩准备阶段暂停预算期间到达的进度一律不计（涵盖上游通知、运行时 `model-progress` 以及消息源的实时/快照输出），准备结束后续用剩余预算。

连接建立、压缩和待处理审批暂停剩余启动预算。所有重叠或重复的准备阶段共用累计 120 分钟上限；准备结束后继续使用剩余额度，不会刷新预算，累计额度耗尽后即使仍在准备，也恢复倒计时。准备 sink 是可选的进程内回调。权威快照中的 `approval-requested` 仅提供暂停计时所需的工具调用记录：它不算输出、不发布审批、不更改审批计时器，也不创建待处理或已发布的审批锚点。既有控制块路径仍是唯一的审批发布路径。

启动计时器触发的到期通过 `request_timeout` 显示为错误，沿用既有可见错误和手动恢复路径，不会自动重试。真实的用户取消以及此前观察到的提供商错误保留原分类。同步终态认领阻止迟到发布和重复终态派发。Home 和内部提示词流保留 120 分钟默认值；网关的 20 分钟覆盖值和其他显式覆盖值保留既有行为。

## 考虑过的替代方案

- SDK `chunkMs`：衡量 SDK 块而非有效输出，无法统一覆盖原生连接和数据源获取。
- 缩短共享空闲常量：会中断其他调用方合法的长时间推理和输出后等待。
- 修改网关的 20 分钟常量：无法覆盖普通智能体轮次，而且会改变另一项显式策略。
- 仅增加渲染进程提示：无法限制主进程负责的数据源获取、持久化失败，或在窗口关闭后结算轮次。
- 按提供商设置：增加配置和提供商专属策略，却没有修复共同的执行边界。

## 影响

在本层，输出前的静默推理和心跳无法与停滞区分。合法但缓慢的推理阶段现在可能出现可见失败，需要手动重试。准备阶段只有有限的累计豁免。原生关闭和准入屏障仍由运行时负责，不会为了制造重试可用性而清除。没有新增设置、IPC schema、数据库变更或语言键。

## 验证

- Regression — `packages/agent-runtime-codex/tests/session.test.ts`：主线程推理增量及非空已完成 `reasoning` 项发出 `reasoning-progress`（空增量与骨架不发）；轮次内 `contextCompaction` 和 `thread/compacted` 发出 `{ type: 'compaction-complete', compacted: true }`，不再发出宿主文本 `'Conversation context compacted.'`。
- Regression — `src/main/ai/runtime/codex/__tests__/codexStartupBound.test.ts`：在真实 SQLite 上串联真实 `connectCodexAppServer` + `CodexSession.open` + `CodexSessionHost` + `AgentSessionRuntimeService` + `AiStreamManager`，验证直连登录的 Codex 轮次在超过 90 秒主线程推理增量及 `turn/plan/updated` 下保持存活，而轮次内自动压缩只发 `done` 锚点且不发宿主文本、忽略压缩期间的推理进度，并在剩余启动预算耗尽时精确超时。
- Regression — `src/main/ai/streamManager/__tests__/AiStreamManager.test.ts`：实时与快照 `data-agent-plan` 仅在计划非空时解除启动期限，并拒绝 `removed: true`、`{}`、空 `entries` 与空白条目或 markdown。
- Regression — `src/main/ai/streamManager/__tests__/StartupDeadline.test.ts`：精确到期、输出后永久解除限制、嵌套和重复暂停的剩余预算核算、累计准备上限和释放行为。
- Regression — `src/main/ai/streamManager/__tests__/AiStreamManager.test.ts` 和 `src/main/features/apiGateway/__tests__/proxyStream.stream.test.ts`：进程内回传解除零块执行的启动期限、会话和助手消息匹配及回退、未受限执行与输出后空闲不变，以及跨 91 秒的缓冲工具参数进度、控制块和普通请求隔离。
- Regression — `src/main/features/apiGateway/__tests__/proxyStream.startupBoundary.test.ts`：同一次运行里的真实网关与真实 manager——91 条被缓冲的工具参数增量让零 chunk 的智能体执行越过预算仍存活，同一 fixture 在上游无输出时仍在 90 秒到期。
- Regression — `src/main/ai/streamManager/__tests__/AiStreamManager.test.ts`：受限的数据源获取和消费、有效输出、仅快照审批的暂停且不发布、不改变计时、不留下终态锚点、真实审批发布且快照不重复发布、错误分类、单次终态派发、迟到数据源取消、显式覆盖值以及输出后的空闲行为。
- Regression — `src/main/ai/agentSession/__tests__/AgentSessionRuntimeService.handoff.test.ts`：连接及压缩的成对报告、重放和清理、错误持久化以及原生关闭归属。
- Regression — `src/main/ai/streamManager/__tests__/AiStreamManager.test.ts`：在无快照且无控制块时，实时 `AgentPartChange`（`onPartChange`）通过 `part-open`/`part-append`、`part-correct`、`part-add` 和 `part-put`（含 `terminalPatch`）解除启动期限；非有效实时 patch 仍在 90 秒超时；压缩准备期间忽略实时 `part-append` 与快照输出，而仅由审批快照暂停时实时 `part-put`（`output-available`）或 `part-append` 仍可解除期限。
- Regression — `src/main/features/apiGateway/__tests__/objectStream.startup.test.ts`：对象传输网关请求将缓冲的有效 `tool-input-delta` 块连同会话和助手身份上报给 `notifyUpstreamOutput`，并忽略非输出块。
- Regression — `src/main/utils/__tests__/withIdleTimeout.test.ts`：首个读取一直等待及既有逐项空闲契约；`src/main/ai/runtime/aiSdk/loop/__tests__/agentLoop.test.ts` 和 `src/main/features/apiGateway/__tests__/proxyStream.stream.test.ts`：受影响调用方的覆盖。两组指定测试分别通过 266 项和 127 项。
- Electron — `tests/e2e/smoke/agentStartupOutputBound.test.ts`：已更新为 `type: 'pi-durable'`（匹配当前 Agent schema）并通过 `pnpm typecheck:e2e`。由于当前 worktree 不存在已构建的 `out/` 应用，当前 head 未运行隔离 Electron 冒烟测试（NOT RUN）。
