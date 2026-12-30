# Agent Note: 加固上下文交接预算、compaction 检查点与旧库超大参考上下文自愈

Status: implemented

[English](2026-12-29-handoff-history-budgeting-and-repair.md) | 中文

## Problem

`readSessionHistory` 的跨 Agent 与新上下文交接原先使用固定 64,000 字符上限（`16,000 * 4` 字符），既不感知目标模型上下文窗口大小，也忽略中文/JSON token 膨胀；序列化采用黑名单透传，将 `providerMetadata`、`thinkingSignature`、原始 base64 data URL 和 UI 噪音写入文本；未截断超长 tool `input` 与 `reasoning`；在截断前全量水合所有延迟工具输出；单轮超出剩余预算时直接丢弃最新一轮；遇到缺失 `errorText` 的失败工具 part 时崩溃（#27516）；且未复用已完成的 compaction 检查点摘要。同时，旧版 Pi Durable 会话若已写入超过模型窗口 50% 的 `cherry.reference-context` 条目，会既无法继续发送消息，也无法找到 `/compact` 切分点（#27052、#27058）。

## Decision

1. **按实际服务协议做远端计数 + 本地 BPE 兜底的动态 token 预算**：`readSessionHistory` 按 `min(maxTokens = 16_000, 25% contextWindow)` 控制交接 token 预算；delta 模式额外按原生上下文 80% 压缩阈值余量收紧，同时保留 512 token 正下限，避免在 >=95% 高水位回切时于自动压缩前静默丢弃整段待交付 delta。发生裁切或超过预算 50% 且 `allowRemoteCount !== false` 时，`src/main/ai/tokens/remoteTextCount.ts` 按目标 runtime 实际使用的 `endpointType` 调用官方远端计数接口，失败或不支持时回退至主进程内置 `o200k_base` BPE 分词器（`loadGptO200kTokenizer()`）。本地斜杠命令（如 `/goal` 状态查询）显式传入 `allowRemoteCount: false`，离线完成种子预算，绝不向新 provider 外发历史对话。*（拟议演进：[统一智能体交接生命周期、容量预算与内联投递防护架构](../../proposed/architecture/2026-12-29-agent-handoff-lifecycle-and-budgeting.md)拟将容量预算从 `sessionHistory.ts` 抽离至 `handoffBudget.ts`，并保留 512 token 增量下限、远端/BPE 计数、白名单序列化、经验证压缩折叠及 Pi Durable 自愈；在该提案栈落地前仍以本文已交付行为为准。）*
2. **严格 part 白名单、受限附件透传、懒水合与「保头+略中+保尾」截断**：`serializeHistoryRow` 仅白名单保留模型必需的 part（`text`、头尾截断的 `reasoning`、文本 JSON 中仅路径/元数据的 `file`、`scheduled-run-report`，以及头尾截断 `input`/`output` 且做 `errorText` 守卫的工具调用）。对小体积/托管历史 `FileUIPart` 保留最近最多 4 个（跳过 >64 KB 的内联 base64 data URL），既兼容原生视觉交接又避免大 base64 膨胀。延迟工具输出从尾部按需懒水合；单字段、多 part 超大单轮（为超长最终结论预留头尾截断空间，避免仅保留开场白而丢弃结论）与多轮切片均统一保留头尾、省略中间。
3. **带已验证切分边界的 compaction 检查点复用**：Pi Durable 的 `compact()` 将原生压缩条目的 `head`（`firstKept`）反查映射为对应 `cherry.user-input` 产品消息 ID（`firstKeptMessageId`）并写入 `data-compaction-anchor`。仅当活跃切片中最新一条已完成、非 `in-loop` 的 `data-compaction-anchor` 同时具备非空 `summary` 和切片内存在的 `firstKeptMessageId` 时，`readSessionHistory` 才将严格早于 `firstKeptMessageId` 的轮次折叠为 `[Compacted conversation summary]`，完整保留未进入摘要的近期后缀；缺少摘要或已验证切分边界时回退为常规预算历史。
4. **带干净扫描缓存的 Pi Durable 旧库自愈**：`packages/agent-runtime-pi-durable/src/runtime.ts` 的 `repairOversizedReferenceContext` 在 `compact()` 与主线程 `submitTurn()` 前仅扫描最新 compaction 边界之后的活跃条目；仅当活跃上下文超过模型窗口 50% 时，通过 append-only `ContextEdit`（`cherry.reference-context-repair`，`action: 'replace'`）对超标 `cherry.reference-context` 做头尾精简，并在每个会话上缓存干净扫描状态（仅在新的 `seedReference`、`syncDelta` 或模型窗口变小时失效），避免健康高水位会话每轮重复扫描 SQLite 分页。

## Alternatives considered

继续使用固定字符上限或 `chars / 4` 估算会在 16K–32K 小窗口与中文/JSON 场景下严重低估 token，又在大窗口上过度截断。完全剥离所有历史 `FileUIPart` 会破坏受管/小图的历史视觉交接契约，而限制数量并过滤超大内联 base64 data URL 可兼顾视觉能力与体积控制。若不携带原生 `firstKeptMessageId` 而直接截断 `data-compaction-anchor` 之前的全部消息，会丢失压缩时未进入摘要的近期保留轮次；要求已验证切分边界后可彻底规避丢失。每轮无条件改写或全量扫描 Pi Durable 历史会破坏 KV Cache 或引入额外存储读取开销。

## Consequences

新交接在 16K–1M 各类模型窗口下均稳定可控，消除 `#27516` 崩溃，本地斜杠命令保持离线不外发历史，高水位 delta 与超长最终回答均不会被静默丢弃，复用 compaction 摘要时不丢失未压缩后缀，并在跨 Agent 往返中通过 append-only `syncDelta` 保住原生 KV 前缀缓存。旧版超大 Pi Durable 会话在下次提交或 `/compact` 时自动脱困，健康高水位会话稳态零额外扫描开销。

## Verification

- Regression — `src/main/ai/tokens/__tests__/remoteTextCount.test.ts`：覆盖 Anthropic、Gemini、OpenAI Responses 远端计数、多端点模型按 `endpointType` 选路、`allowRemoteCount: false` 离线模式，以及本地 `o200k_base` BPE 回退。
- Regression — `src/main/ai/agentSession/__tests__/sessionHistory.test.ts`：覆盖动态窗口与 >=95% 高水位 delta 下限预算、严格 part 白名单、`#27516` 缺失 `errorText` 守卫、受限历史文件透传、可观测 SQLite 懒水合、多 part 超大最终结论保留、`allowRemoteCount: false` 离线预算，以及带 `firstKeptMessageId` 的 compaction 检查点复用与回退。
- Regression — `src/main/ai/runtime/claudeCode/__tests__/desktopRuntime.integration.test.ts`：验证原生 owner 通过 `readSessionHistory` 正确派发真实历史图片字节。
- Regression — `packages/agent-runtime-pi-durable/tests/runtime.test.ts`：覆盖超标旧 `cherry.reference-context` 在 `compact()` 与 `submitTurn()` 时的 append-only `ContextEdit` 自愈、原生 compaction 上报 `firstKeptMessageId`，以及健康轮次缓存跳过重复扫描。
- Regression — `src/main/ai/agentSession/__tests__/handoffAudit.aimock.integration.test.ts`：覆盖 Pi Durable、真实 Claude Code CLI 与 Local ACP 对接 `@copilotkit/aimock` 的 13 个真实 harness 审计用例，实测验证 token 预算、请求字节数、KV 前缀命中率、`#27052` 自愈以及真实 Pi Durable `/compact` 后跨运行时交接。
