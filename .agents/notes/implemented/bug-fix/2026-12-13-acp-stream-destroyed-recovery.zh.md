# Agent Note: 从 stdio 流被销毁的 ACP 会话中恢复

Status: implemented

[English](2026-12-13-acp-stream-destroyed-recovery.md) | 中文

## 问题

Issue #27531 报告：在 Windows 11 上，与本地 ACP 智能体的会话失败，报错 `Internal error: Cannot call write after a stream was destroyed`，此后每次重试都以同样方式失败，直到重启应用。报告本身没有给出流被销毁的原因。Cherry 中的三处缺口让这个故障既无法诊断，也无法恢复：

- 智能体只返回一个不带 `data` 的 JSON-RPC `-32603`。`formatAcpError` 只在两条退出消息（`ACP connection closed`、`Local agent process exited`）上附带对端的 `stderr`，于是进程 stderr 被丢弃，返回的是裸的 `RequestError`。
- `acpError` 格式化失败时不带 preset。模型发现（`AcpManagement.run`）与聊天（`AcpConnection`）都调用它，主进程日志因此无法区分失败的是哪个 ACP 智能体。
- 请求被拒绝并不会拆掉连接：`AcpConnection` 只在显式关闭或连接循环上报失败时才被销毁。进程仍存活而 stdio 已损坏时，`reconcile` 依然返回 `'current'`，`ensureConnection` 继续复用该连接，而 `refreshSessionCommands` 直接 `await getSupportedCommands()`，没有处理其 rejection。坏连接一直是当前连接，之后每次 `setLocalSessionInteractive` 都在它上面重新 prepare。

## 决策

- 对 code 为 `-32603` 的 `RequestError`，当 `error.data` 得不到字符串 detail 时，`formatAcpError` 回退到 `stderr`，与两条退出消息的处理完全一致。`error.data.details` 或 `message` 优先，`stderr` 为空白时返回原错误对象，其他 code 不变，脱敏与保留末尾 4000 个字符仍留在 `acpError`。
- `acpError(error, stderr, presetId?)` 只在 `acpError.ts` 一处写一条结构化告警 `ACP operation failed`，内容为 `{ presetId, errorName, errorCode, hasStderr }`。`AcpManagement.run`、`AcpConnection.start` 与 `AcpConnection.finish` 只透传 `this.config.presetId`，自身不打日志。不记录环境变量、token 或未脱敏的 stderr；成功的轮次（`finish(undefined, …)`）不打日志。
- `refreshSessionCommands` 捕获 `getSupportedCommands()` 的 rejection，通过既有的 `closeConnectionAsync(entry)`（与 reconcile 判定 `failed` 时相同的路径）关闭可疑连接，然后原样重新抛出错误。当 entry 处于 busy、autonomous、transitioning，或持有已准入的活跃轮次时，或者捕获的连接已不是当前连接、entry 正在关闭时，不关闭连接。不重试任何请求：下一次打开会先等待关闭屏障再 spawn 新进程，与 [ACP v1 运行时笔记](../architecture/2026-11-09-agent-runtime-acp-v1.md) 一致。

## 考虑过的替代方案

- 修改 `IpcApiService`、`IpcError` 或渲染端文案。IPC 层本就原样送达了错误，丢失发生在它之前。
- 匹配“流被销毁”的消息文本并重试、新增状态机，或重启 OpenClaw gateway。针对某个智能体措辞的字符串匹配、一个新状态和一次猜测性重启，每一项都比一个覆盖整类问题的 fail-closed 驱逐代价更高，而且流被销毁从未被追溯到 gateway。
- 在调用点记录 preset。`AcpManagement` 与 `AcpConnection` 会各写一次，而模型发现不经过 `ensureConnection`，所以在 `acpError.ts` 记录一处即能以单次写入同时覆盖两条路径。
- 读失败就无条件关闭。`refreshSessionCommands` 可能在轮次流式输出期间执行，此时关闭会中断该轮次。
- 合入前先在 Windows 11 虚拟机上跨全部 preset 复现。报告者没有复现，QA 的复现请求也无人回应，盲目跑全矩阵成本高且结果不确定。诊断与驱逐先合入，等拿到 `presetId` 与 `stderr` 后再做单点复现。

## 影响

- 裸的 `-32603` 现在会带上智能体的 stderr，经脱敏并只保留末尾 4000 个字符。本就带 detail 的错误以及其他 code 的表现与之前完全一致。
- 带 preset 的 ACP 操作每次失败会多一行告警，写明 preset、错误名与 code，以及是否存在 stderr。成功的轮次保持静默。
- 在空闲会话上，目录读取失败的代价是下一次打开多一次进程重启，会话可以重新 prepare，而不是直到重启应用前一直失败。在活跃轮次期间，坏连接会被保留，错误照旧上浮。
- 失败的读取依然不重试，流被销毁的根因也依然未知。本笔记记录的是诊断与恢复，而不是对外部智能体的结论。

## 验证

- Regression — `pnpm test:agent-runtime-acp packages/agent-runtime-acp/tests/desktopWire.test.ts`：不带 detail 的 `-32603` `RequestError` 配上 stderr 时，返回保留 code 并追加 stderr 的 `RequestError`；stderr 为空或纯空白时返回原错误对象；显式的 `data.details` 优先于 stderr；`-32602` 与 `-32800` 原样返回。
- Regression — `pnpm test:main src/main/ai/runtime/__tests__/connections.test.ts`：`acpError(new RequestError(-32603, …), 'boom sk-ant-…', 'claude-code')` 保留 code 与脱敏后的 stderr，并恰好记录一次 `{ presetId: 'claude-code', errorName: 'RequestError', errorCode: -32603, hasStderr: true }`；不传 `presetId`，或传入成功轮次的 `undefined` 错误时，不记录任何日志。
- Regression — `pnpm test:main src/main/ai/agentSession/__tests__/AgentSessionRuntimeService.test.ts`：当 `getSupportedCommands()` 抛错而 `reconcile` 返回 `'current'` 时，该连接被关闭一次，错误被重新抛出，下一次 `refreshSessionCommands` 连接到替代连接并返回其命令目录；同样的抛错发生在已准入的活跃轮次期间时，连接保持打开，并在轮次结束后继续为刷新服务。
