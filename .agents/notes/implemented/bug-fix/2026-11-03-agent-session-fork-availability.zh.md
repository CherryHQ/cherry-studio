# Agent Note: Agent 会话 Fork 前置可用性

Status: implemented

[English](2026-11-03-agent-session-fork-availability.md) | 中文

## 问题

在 #23361 的合并基线 `07f99c17` 上，`agentSessionFork.ts` 已通过 `historyActions.fork` 根据 SQLite 元数据禁用 Fork，并解释 `not_turn_boundary`、`legacy_history`、`unsupported_checkpoint` 和 `runtime_unsupported`。通过这些检查的回复仍可能因原生历史或已提交前缀问题出现 `history_missing`、`history_corrupt` 或 `history_changed`。原生分组不匹配或 Claude 的 `content-replacement` 记录也可能导致 `unsupported_checkpoint`，并发修改则可能使源数据失效（`source_changed`）。

## 决策

主进程只读探针返回可用、附带既有原因的不可用或未知。每次 `ai.agent.session.fork_availability` 请求最多接收 200 个候选，按输入顺序去重。主进程读取一次 SQLite 窄快照，复用真实 Fork 的边界判定、排除和分组规则，并在候选之间让出事件循环。原生校验结束后，再读取一次快照，检查源数据、上下文绑定和保留前缀的元数据是否变化。

Claude 探针跳过 JSONL 空白行，比较两次读取的已提交前缀，允许在末尾追加内容。若更早的继承检查点之前已有 `content-replacement`，SDK 会将其移至末尾，导致继承前缀丢失该记录。探针先检查 `history_changed`，再对这种情况返回 `unsupported_checkpoint`。

`pi-durable` 用 `DurableForkCheckpointSchema` 校验检查点，要求后端和会话一致。探针通过 `openDurableStorage(store, 'ro')` 只读打开存储，用 `storage.conversation` 确认会话存在，再用限定会话范围的 `storage.entry` 检查所选条目及祖先是否可见。已绑定的存储文件或会话缺失时返回 `history_missing`，条目不可见或晚于所选条目时返回 `history_changed`。存储暂时不可读时，未判定的候选保持未知。

渲染层按事件重验，每次请求限时三秒。未知状态允许点击，不显示禁用原因。点击后由真实 Fork 报告失败。消息菜单或对话框提交失败后会重新探测，取消除外。真实 Fork 契约、失败原因、持久化和发布语义保持不变。

## 考虑过的替代方案

- 将可用性加入消息 DataApi 响应会越过数据层只读 SQLite 的边界。
- 在 `ai.agent.session.fork` 上增加 `dryRun` 会改变既有契约。
- 渲染层从公开消息的 anchor 自行计算不可行：`publicMessageData` 已剔除 anchor，已提交前缀的校验也必须读取原生文件。
- 固定每五秒轮询会反复重读整个文件，成本不可接受。
- 禁用所有未知项会让一次探针故障阻止原本可成功的 Fork。
- 原生菜单解释行留待后续处理；展示限制见下文。

## 影响

渲染层只探测已持久化、状态成功且 `historyActions.fork === null` 的助手回复。隐藏的标签页恢复显示时，会重试未完成和排队中的探测，忽略旧请求迟到的结果。快照不读取消息正文和工具输出。仅修改消息片段内容且前缀元数据不变时，探针结果不会因此失效。

每批请求内，Claude 通常对每个文件读取两次，Pi 按后端共享只读存储并按会话缓存条目可见性。请求之间不共享缓存。

没有用户交互时，外部修复不会自动反映；下一次窗口 focus、消息事件或新页面会触发重验。

`menu.presentation_mode=native` 时，菜单转换会丢失 description：原生菜单只有灰显而没有原因文案，cherry 菜单则显示真实 tooltip。

## 验证

- 回归验证 — 共享 IPC schema 测试集（`src/shared/ipc/schemas/__tests__/ai.test.ts`）通过 34 项测试。
- 回归验证 — 主进程测试对照不同分支、上下文交接和清空边界上的窄读与真实 Fork 绑定，验证导入的 Pi 检查点和排除规则，并确认批量探测会让出事件循环且不水合完整前缀。
- 回归验证 — 渲染层测试覆盖历史操作过滤、React Activity 隐藏与恢复、菜单判定、重验和 Fork 对话框失败路径。
- 回归验证 — 在 macOS 上，`tests/e2e/smoke/agentSessionForkAvailability.test.ts` 创建子会话，移走持久存储数据库并触发工作区复制失败。无需焦点事件，Cherry 菜单就会禁用 Fork 并提示历史缺失。恢复文件并重新聚焦后，Fork 再次可用。
