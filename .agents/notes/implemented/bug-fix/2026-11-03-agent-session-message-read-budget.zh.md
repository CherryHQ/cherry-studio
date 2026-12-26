# Agent Note: 在加载 payload 前限制智能体会话消息读取量

Status: implemented

[English](2026-11-03-agent-session-message-read-budget.md) | 中文

## 问题

Issue #23359 报告了读取智能体会话历史时的内存分配失败。旧的 `listSessionMessages` 路径先物化完整行并解析 JSON，之后 handler 才能延后加载大型工具输出。消息条数上限无法约束 payload 字节数，事后投影响应也就无法保护读取过程本身。首屏读取失败还可能在渲染层显示为空会话。

## 决策

`src/main/data/services/AgentSessionMessageService.ts` 负责读取预算和投影。`listSessionMessages` 在同步 deferred 只读事务内，先按展示顺序只解析 `limit+1` 行的 ID（普通快速路径和有序导入/回退路径均如此），再按主键分批用 SQL `coalesce(octet_length(column), 0)` 计算元数据并预检单条和整页输入预算。如果输入引用了更早的助手回复，初始窗口可扩展至该回复。预检覆盖所选路径片段内的消息文本列、有序部件行，以及原文读取时的归档工具输出。延后加载时，任务计划回放在还原所选消息中所需的增量任务归档结果前检查其大小。历史任务计划回放（`readPriorTaskPlanHistory` 与更早消息的归档水合）同样在加载 `parts.payload` 前预检部件字节、在水合 `agent_session_tool_output.output` 前预检归档字节。传入 `beforeLoad` 时，候选 SQL 使用按序求值的 `CASE WHEN` 谓词，在对 `parts.payload` 执行 `json_extract` 之前先检查静态任务类型和 `textBytes(parts) > 16 MiB`，对超限且未检查的 `dynamic-tool`/`tool-*` 部件 fail-closed 处理而不解析其 JSON（未传 `beforeLoad` 的调用方保持原 `or(...)` 谓词）。若历史回放命中单消息预算错误，`listSessionMessages` 直接截断至最新需要增量回放的组之前（若第 0 组就需要回放则立即抛出），不再按逐组弹出重复执行全历史回放；整页输入预算错误继续弹出最旧组重试，仅剩一组时抛出 `AGENT_SESSION_MESSAGE_READ_BUDGET_EXCEEDED` 且不解码超限行。仅作为 sentinel 的行只用于判断 `hasNext`，不计入预算，也不读取其 payload。随后按所选 id 用主键 `.get()` 逐条取行，附上部件，经 `rowToEntity`、可选投影、含兄弟消息 id 的返回实体预算检查后才保留实体。输入、其 `replyId` 指向的更早回复及中间所有行组成不可拆分的组。遇到会让输入或返回实体超限的组时，在该组前截断，组内有单行超限时也如此。若合成任务计划后返回实体超限，移除最旧组，按新页尾从原始投影重新回放。即使初始查询没有 sentinel，缩页也会按实际保留的最后一行返回 `nextCursor`。handler 补充历史操作。

单条输入预算为 16 MiB（`AGENT_SESSION_MESSAGE_READ_INPUT_BUDGET`）。整页输入预算在 `deferToolOutputs=true` 时为 512 MiB，缺省或 false 时为 16 MiB。整页返回实体预算为 16 MiB。恰好等于预算时允许通过。

仅当首条消息或不可拆分的首组自身超预算时才抛出 `DataApiError`，携带 `INVALID_OPERATION`、`isRetryable=false`、`details.reason=AGENT_SESSION_MESSAGE_READ_BUDGET_EXCEEDED`，并包含 `operation/scope/sessionId/messageId/bytes/budget/deferToolOutputs`。原生 `SQLITE_NOMEM` 和 `SQLITE_IOERR_NOMEM` 沿 `cause` 链识别后，以 `AGENT_SESSION_MESSAGE_READ_ALLOCATION_FAILED` 上报，带 `nativeCode` 和 `stage`。其它异常保持原样。

service 逐行投影，通过 `ListSessionMessagesOptions.deferToolOutputs` 控制。缺省仍为 false，返回保留原文内容的公开实体。true 时逐条使用既有 `projectMessagePartsForRenderer` 投影；其 32 KiB 阈值、citation skeleton 和 `$persistedToolOutput` 信封语义不变。

`useAgentSessionParts` 在读取失败时保留已加载的消息。瞬时失败后再次滚顶会重新验证已请求的页面，页数保持不变。不可重试的 `DataApiError` 会阻止滚顶重试。切换分支（`setActiveBranch`）会停止 load-all 模式，仅在存在 `error` 或处于 load-all 模式时将页数重置为 1，避免旧分支更早页的预算失败让新分支卡在过期数据上（若触发时处于 load-all 模式则补调第 1 页重验）；健康且非 load-all 状态下则调用 `mutate()` 保留已加载的多页上下文。`loadOlder` 返回布尔值表示分页请求是否被接受，`AgentChat` 仅在接受后写入搜索定位去重锁，从而在并发后台刷新完成后继续完成跳转。`AgentChat` 同时将错误态（`error` 与 `ok`）纳入该去重键，使可重试错误恢复且消息条数未变时能继续请求下一页，同时避免重复失败触发无限重试循环。`useAgentChatRuntimeState` 透传 `historyError` 和 `retryHistory`，因此即使首屏失败，也能通过 `AgentChat` 的提示框手动重试。

## 备选方案

- 将投影留在 handler：不采用，因为投影能缩减响应时，service 已物化并解析了整页。
- 只依赖消息条数分页：不采用，因为少量消息也可能超过输入预算；必须在读取 payload 前检查元数据。
- 只捕获分配错误，不做预算预检：不采用，因为 V8 堆耗尽会直接终止进程，无法返回可恢复的查询错误。
- 对所有消费者延后加载工具输出：不采用，因为缺省和 false 读取必须保留内部消费者使用的公开实体原文；这些读取改用较小的整页输入预算。

## 影响

service 在读取 payload 前检查输入大小，开启延后加载时也不再保留整页未经投影的实体。元数据检查和 payload 读取处于同一个同步事务中。预算拒绝明确且不可重试；渲染层展示历史读取失败，不再静默显示为空会话。

导出、远程查询、doctor 和 `readConversation` 可通过更短的原文页续读。附件扫描只需要用户文件来生成允许列表，因此请求延后加载工具输出。单个超限组仍可能阻止这两类扫描继续。

16/512 MiB 上限是明确的安全政策，不是任意数据形状或任意内存压力下的绝对 OOM 保证。50×8 MiB 的读取在主线程上仍耗时数百毫秒。本轮未复现原报告的 Windows `SQLITE_NOMEM`；V8 低堆 `SIGABRT` 不等于 Windows 原生分配失败。真实 Electron UI 验收与 CI 结果不在本轮证据范围内，本 note 不作此声明。

## 验证

在部件拆分存储后，`7ee9b047` 的真实 SQLite handler 会拒绝两组数据，分别是 100 轮各含 200 KiB 归档输出，以及 6 条消息各含 100 个 30 KiB 内联输出。回归测试现可在预算内按顺序跨页读完两组数据。服务测试覆盖回复边界、缩页后任务计划回放和解码前拒绝 64 MiB 单行。渲染层测试覆盖滚顶和提示框重试。

以下结果来自消息部件拆分存储前的原始实现。

- Regression — `node node_modules/vitest/vitest.mjs run --project main` 显式筛选 `AgentSessionMessageService.test.ts`、`agentSessionMessages.test.ts`、`agentSessionMessages.list.test.ts`、`messageOutputProjection.test.ts`、`ApiServer.test.ts`、`agent.test.ts`、`agentPagination.test.ts`、`doctorIncident.test.ts`、`readConversation.test.ts` 和 `AssistantFileToolsServer.test.ts`：10 文件 / 255 通过，覆盖 service、handler、投影及受影响的消费者。
- Regression — 本轮 shared 验证：1 文件 / 10 通过；`tsc -p tsconfig.node.json`、oxlint、eslint、oxfmt 退出 0。
- Regression — `--project renderer` 显式筛选 `useAgentSessionParts.test.ts`、`AgentChatHistoryError.test.tsx`、`useAgentChatRuntimeState.test.tsx` 和 `DataApiService.test.ts`：4 文件 / 83 通过；`tsc -p tsconfig.web.json`、lint、format 退出 0，覆盖错误透传、历史失败展示及分页行为。
- Regression — `--max-old-space-size=64` 隔离子进程对照，旧路径和新实现各跑 3 次，4×8 MiB true：旧路径 3/3 SIGABRT（V8 `JsonParser` OOM）；新实现 3/3 完整返回、ref 正确，读取阶段采样 RSS 197.83–199.61 MiB。
- Regression — 同一低堆对照，50×8 MiB true：旧路径 3/3 abort；新实现 3/3 成功，读取阶段采样 RSS 198.58–199.50 MiB，同步耗时 420–575 ms。
- Regression — 同一低堆对照，单条 64 MiB：旧路径 3/3 abort；新实现 3/3 在读取 payload 前拒绝（`rejectedPayloadGets=0`），之后健康小页正常读取，进程退出 0。
- Regression — 默认/false 的 4×8 MiB、50×8 MiB 在 `page-input` 预检拒绝（`rejectedPayloadGets=0`），之后健康小页仍可读取。
