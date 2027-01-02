# Agent Note: 跨渲染进程边界延迟加载超大工具输入与规范化编辑载荷

Status: proposed

[English](2026-12-30-deferred-tool-input-and-edit-payloads.md) | 中文

## 问题

包含大量文件编辑与写入操作的长智能体会话，即使启用了 `deferToolOutputs: true` 且仅打开单个标签页，渲染进程 V8 堆中仍会常驻数百 MB 的活跃字符串。`projectMessagePartForRenderer` 目前仅对超过 `32 KiB` 的 `part.output`、`part.errorText` 和 `resultProviderMetadata` 进行延迟加载，却把所有 `part.input` 以及 `callProviderMetadata.cherry.canonicalTool` 中的编辑/写入正文字段（`oldString`、`newString`、`content`、`hunks`、`edits`、diff `blocks`）原样内联通过 IPC 传入渲染进程，并长期驻留在消息缓存与回合 diff 投影中。

所有从主进程进入渲染进程的消息列表页与实时流式补丁，都必须对工具输入与工具输出统一遵守有界内联载荷不变量，仅在用户实际展开查看时按需拉取完整编辑块与原始输入。

## 现状与证据

在单标签页长智能体会话触发 GC 后采集的 V8 堆快照（总存活堆 `596.24 MiB`，其中字符串 `432.12 MiB`）中，即使启用了 `deferToolOutputs: true`，工具编辑载荷仍占据内存大头：

| 位置 | 当前内联保留的内容 | 实测 / 观察影响 |
| --- | --- | --- |
| `src/main/utils/messageOutputProjection.ts`（`projectMessagePartForRenderer`、`projectAgentNonTextPart`、`projectStreamChunkForRenderer`） | 仅对超过 `DEFER_TOOL_OUTPUT_BYTES`（`32 KiB`）的 `part.output`、`part.errorText` 和 `resultProviderMetadata` 做延迟引用，并剥离 `canonicalTool.output`；对 `part.input` 与 `canonicalTool.{oldString, newString, content, hunks, edits, blocks}` 未作限制。 | 单会话内 `canonicalTool.{oldString, newString}` 保留了 1,548 个字符串、共 `263.07 MiB`；低于 `32 KiB` 的 `part.output` 另占 `37.73 MiB`。 |
| Edit / Write / MultiEdit 工具分片 | `part.input`（`old_string`、`new_string`、`content`、`edits`）与 `callProviderMetadata.cherry.canonicalTool` 同时保存同一份文件/补丁文本副本。 | 每次编辑或写入工具调用在同一个投影分片中将大段源码文本重复保存了两份。 |
| `src/renderer/services/agentDiff/fileEdits.ts`（`projectFileEdits`）与 `src/renderer/pages/agents/diff/agentTurnDiffModel.ts` | 同步从消息分片读取 `canonical.oldString`、`canonical.newString`、`canonical.content`、`canonical.hunks` 和 `canonical.edits`，用于计算行数统计和 diff 块。 | 即使从未展开工具卡片或打开 diff 面板，也迫使完整 diff 文本常驻渲染进程消息数组。 |
| `src/renderer/services/aiTransport/ToolResultService.ts` 与 `src/main/ipc/handlers/ai.ts`（`ai.tool.get_result`） | 已基于 `DeferredToolResultRef`（`topicId`、`messageId`、`partId`、`toolCallId`）实现 `16 MiB` 字节上限 LRU 的按需拉取，但仅服务于 `output` / `errorText` / `resultProviderMetadata`。 | 尚无针对延迟 `input` 或 `canonicalTool` 编辑块的按需拉取通道。 |

既有决策[智能体会话时间线与上下文迁移](../../implemented/architecture/2026-11-19-agent-session-timeline-and-context-transfer.md)已为工具输出确立 `DeferredToolResultRef` 寻址契约；本 Spec 将该边界扩展至工具输入与规范化编辑载荷。

## 限界上下文与领域模型

渲染进程中的**投影工具分片**包含两层语义清晰的数据：

1. **内联摘要元数据（始终有界、同步可用）**：工具标识（`toolCallId`、`toolName`、`state`）、`canonicalTool.kind`、`filePath`、`changeKind`、`partial`、`replaceAll`、预计算的 `editStats`（`additions`、`deletions`、`hunkCount`）、简短展示摘要，以及序列化 UTF-8 大小不超过内联传输预算（`DEFER_TOOL_PAYLOAD_BYTES`，目标 `16 KiB`）的小型载荷。
2. **延迟重型载荷（主进程持有、按需拉取）**：完整的 `part.input`、`canonicalTool` 正文字段（`oldString`、`newString`、`content`、`hunks`、`edits`、diff `blocks`）以及超大 `part.output` / `errorText` / `resultProviderMetadata`。它们持久保存在主进程 SQLite 消息与边车存储中，在渲染进程以强类型 `DeferredToolPayloadRef`（`topicId`、`messageId`、`partId`、`toolCallId`、`section: 'input' | 'canonicalEdit' | 'output'`、`byteLength`）表示。

SQLite 持久化记录仍是完整工具输入、规范化编辑块与输出的唯一真实来源。消息投影绝不修改主进程持久化数据，仅负责投影渲染进程传输视图。

## 所有权与边界

`src/main/utils/messageOutputProjection.ts` 是所有工具分片进入渲染进程前执行内联字节预算的唯一闸口，覆盖历史消息查询（`AgentSessionMessageService.toHistoryMessages`、`messages` DataApi 处理器）与实时流式补丁（`projectAgentNonTextPart`、`projectStreamChunkForRenderer`）。

```text
SQLite / Agent Runtime (full input, canonicalTool, output)
                  |
                  v  projectMessagePartForRenderer / projectAgentNonTextPart
      [Bounded inline summary + DeferredToolPayloadRef]  (<= 16 KiB per field)
                  |  IPC / DataApi
                  v
   Renderer message list / SessionChangeIndex (lightweight metadata & editStats only)
                  |
                  |  user expands tool card or opens file diff
                  v
   ToolResultService (16 MiB byte-LRU) ---> ai.tool.get_result / get_payload ---> Main SQLite
```

- **主进程投影（`messageOutputProjection.ts`）**：在剥离超大编辑块前补算缺失的 `editStats`；当 `canonicalTool` 已承载编辑表示时剥离 `part.input` 中的重复文本；对其余超限 `input`、`canonicalTool` 编辑正文与 `output` 替换为强类型延迟引用。
- **主进程拉取（`src/main/ipc/handlers/ai.ts`）**：沿用同一 `(topicId, messageId, partId, toolCallId)` 归档行按 `section` 返回延迟的 `input` 与 `canonicalEdit`，并遵守 `purpose: 'preview' | 'full'` 字节上限。
- **渲染进程缓存（`ToolResultService`）**：统一管理按 `(ref, section, purpose)` 索引的 `16 MiB` 字节上限 LRU 缓存。
- **渲染进程消费端（`fileEdits.ts`、`agentTurnDiffModel.ts`、`AgentToolRenderer`、`DiffReviewPanel`）**：从内联元数据同步渲染文件列表、徽标与 `+N/-M` 行数统计，仅在卡片展开或选中文件 diff 时通过 `ToolResultService` 异步加载编辑块。

## 不变量

- 任何经由历史查询或实时流式补丁进入渲染进程的投影工具分片，其内联 `part.input`、`canonicalTool` 编辑/写入正文及 `part.output` 均不得超过 `DEFER_TOOL_PAYLOAD_BYTES`（受同一上限约束的引用骨架除外）。
- 当 `edit`、`multi_edit` 或 `write` 工具调用已携带 `callProviderMetadata.cherry.canonicalTool` 时，绝不在 `part.input` 中二次传输重复的原始文件/补丁文本（`old_string`、`new_string`、`content`、`edits`）。
- 延迟后的编辑分片始终同步保留预计算的 `editStats`（`additions`、`deletions`）与 `filePath` / `changeKind`，确保会话加载时回合页脚、`SessionChangeIndex` 文件列表与折叠态工具卡片零 IPC 往返即可渲染。
- `ToolResultService` 水合延迟载荷时绝不原地修改 SWR 或 `MessageProjectionService` 中的消息分片；已拉取数据仅存于 `ToolResultService` 的有界字节 LRU 中，可在内存压力下安全淘汰。
- 未预存 `editStats` 的历史持久化消息在主进程投影剥离前按需计算统计值，无需破坏性 SQLite 数据迁移。

## 生命周期、故障与恢复

| 事件 | 预期结果 |
| --- | --- |
| 会话历史分页加载（`deferToolOutputs: true`） | 主进程统一通过 `messageOutputProjection.ts` 投影每个工具分片。折叠态时间线卡片与 `SessionChangeIndex` 立即渲染 `filePath`、`changeKind` 与 `+N/-M` 行数，零次 `ai.tool.get_result` 调用。 |
| 实时流式工具调用（`input-streaming` → `input-available` → `output-available`） | 工具调用完成（以及超大 `input-available` 载荷）应用同一内联字节预算，生成 `partId` 与归档行一致的 `DeferredToolPayloadRef`。 |
| 用户展开延迟的 Edit/Write 卡片或在 `DiffReviewPanel` 中选中文件 | 消费端通过 `ToolResultService` 按需请求 `canonicalEdit` / `input`（默认先 `preview`，显式展开或复制时请求 `full`）。加载期间展示有界骨架，不阻塞其他文件。 |
| 导出、复制或分叉（Fork） | 导出与复制路径经由主进程/IPC 获取 `full` 载荷，而非读取已剥离的渲染进程消息分片；会话分叉直接操作主进程 SQLite 行，不受影响。 |
| 归档行缺失、被截断或拉取发生 IPC 错误 | `ToolResultService` 为该卡片或文件 diff 返回结构化不可用/错误态并提供重试入口；其他文件与消息时间线保持可用且不崩溃。 |
| 长会话或频繁切换下的内存压力 | 超出 `16 MiB` 字节预算时 `ToolResultService` 按 LRU 淘汰最久未用载荷；再次打开已淘汰文件时透明重拉。 |

## 可证伪假设与重审条件

本设计假设用户在同一时刻仅查看历史编辑/写入块中的极小部分，因此将完整编辑文本从渲染进程消息数组迁入 `ToolResultService` 的 `16 MiB` LRU 后，单会话存活字符串内存可从数百 MB 降至有界的数十 MB 量级。如果未来业务需要在渲染进程对所有历史编辑正文执行同步全文检索（而非主进程 SQLite FTS），应重审检索归属并放在主进程完成，而不是全量回填渲染进程分片。如果主进程在历史投影阶段补算旧消息 `editStats` 带来可观测的查询延迟（每 50 条消息分页 `> 5 ms`），后续应在 `AgentSessionMessageWriter` 写入阶段持久化 `editStats`。

## 考虑过的替代方案

1. **保持编辑载荷内联，仅依赖 `SessionChangeIndex.dispose()` 与标签页 LRU 淘汰**：放弃。即使仅打开单个活跃标签页，GC 后仍有 `263.07 MiB` 留在 `canonicalTool.{oldString, newString}` 中，标签页淘汰无法限制当前活跃长会话的内存上限。
2. **仅下调 `DEFER_TOOL_OUTPUT_BYTES`，不延迟 `part.input` / `canonicalTool`**：放弃。快照中 `part.output` 仅占 `37.73 MiB`，远小于 `canonicalTool.{oldString, newString}` 的 `263.07 MiB`。
3. **水合 diff 后原地回写 SWR 消息分片**：放弃。原地回写会让已查看的大块文本再次永久钉死在 SWR 缓存中，使 `16 MiB` 字节 LRU 形同虚设。

## 提案

在本 Spec 之上以两个堆叠实现层分步交付：

1. **第 1 层 — 共享协议、主进程投影与 IPC 拉取**：
   - 在 `src/shared/ai/transport.ts` 定义 `DeferredToolPayloadRef` 及延迟编辑块标记类型，并在 `src/main/utils/messageOutputProjection.ts` 引入 `DEFER_TOOL_PAYLOAD_BYTES`（`16 * 1024`）。
   - 扩展 `projectMessagePartForRenderer` 与 `projectAgentNonTextPart`：当 `canonicalTool` 存在时剥离 `part.input` 重复编辑/写入文本；在缺失时先计算 `editStats`；将超限的 `input`、`canonicalTool` 编辑正文与 `output` 替换为强类型延迟引用。
   - 扩展 `ai.tool.get_result`（在 `src/shared/ipc/schemas/ai.ts` 与 `src/main/ipc/handlers/ai.ts` 现有协议上增加可选 `section` 参数），支持按 `preview` / `full` 返回延迟的 `input` 与 `canonicalEdit` 载荷。
2. **第 2 层 — 渲染进程按需水合与 diff 消费端适配**：
   - 扩展 `ToolResultService`（`src/renderer/services/aiTransport/ToolResultService.ts`），在其现有 `16 MiB` 字节 LRU 内缓存并去重延迟的 `input` / `canonicalEdit` 拉取请求。
   - 更新 `fileEdits.ts`、`agentTurnDiffModel.ts`、`AgentToolRenderer` 与 `DiffReviewPanel`，同步消费内联 `editStats`，仅在卡片展开或文件 diff 打开时通过 `ToolResultService` 按需水合编辑块。
   - 增加架构合约测试，断言包含大体积编辑/写入/输出分片的合成会话经投影后严格满足内联字节上限，且完整保留 `filePath`、`changeKind` 与 `editStats`。

## 兼容性与迁移

无需 SQLite 表结构迁移，主进程已持久保存完整的 `part.input`、`canonicalTool` 与 `part.output`。历史消息在读取投影时按需转换，缺少 `editStats` 的旧分片在剥离前由主进程补算。IPC 协议通过将 `section` 默认为 `'output'` 保持向后兼容。如需回滚，撤回两层代码即可，不影响持久化用户数据。

## 验收标准

- AC1 — 对包含超过 `DEFER_TOOL_PAYLOAD_BYTES`（`16 KiB`）载荷的已存或实时 Edit、Write、MultiEdit 及通用工具分片执行投影时，会剥离 `part.input` 中的重复文本并将超限的 `input`、`canonicalTool` 编辑正文与 `output` 替换为强类型延迟引用，同时保留 `filePath`、`changeKind` 与 `editStats`。(verification: unit)
- AC2 — `ai.tool.get_result` 能从归属归档行按 `preview` 与 `full` 两种模式解析延迟的 `input`、`canonicalEdit` 与 `output` 分区，并在目标分片不存在时返回结构化错误。(verification: unit)
- AC3 — 会话加载时，折叠态智能体时间线卡片、回合 diff 页脚与 `SessionChangeIndex` 无需调用 `ai.tool.get_result` 即可同步渲染 `filePath`、`changeKind` 与 `+N/-M` 行数统计，仅在展开卡片或在 `DiffReviewPanel` 中选中文件时通过 `ToolResultService` 按需水合完整编辑块。(verification: renderer)
- AC4 — 延迟编辑载荷的水合严格受 `ToolResultService` 的 `16 MiB` 字节 LRU 约束且不修改缓存中的 SWR 消息分片，重新打开已淘汰的文件 diff 时可透明重新拉取。(verification: renderer)
- AC5 — 在 Electron 中打开包含多次大文件编辑的长智能体会话时，GC 后渲染进程字符串常驻内存出现可测下降（折叠的历史回合不再常驻 `canonicalTool.{oldString, newString}`），且 diff 查看与复制/导出功能正常。(verification: Electron)

## 风险

- **遗漏同步读取 `part.input` 或 `canonicalTool.oldString` 的消费端**：若某组件或导出辅助函数未检查延迟标记而直接读取 `oldString` / `content`，可能导致 diff 空白或导出截断。缓解措施：在第 2 层实现时全面审计 `canonicalTool` 与 `part.input` 消费点，并用渲染进程测试覆盖 diff 卡片、`DiffReviewPanel` 及导出辅助函数。
- **冷加载历史消息时主进程计算 `editStats` 的 CPU 开销**：单页包含数十条历史大体积编辑时实时算行 diff 可能增加 IPC 延迟。缓解措施：对单块行统计施加与 `diffStats.ts` 一致的 `512 KiB` 上限保护，并在单测基准中验证分页加载耗时。
