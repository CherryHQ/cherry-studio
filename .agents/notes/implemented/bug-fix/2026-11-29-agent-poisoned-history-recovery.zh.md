# Agent Note: Agent 会话在网关输入安检拒绝后可恢复

Status: implemented

[English](2026-11-29-agent-poisoned-history-recovery.md) | 中文

## 问题

一个 Agent 会话（Claude Code 运行时，经 `api.commandcode.ai` 调用第三方 `Qwen/Qwen3.8-Flash`）在一次服务商拒绝后永久卡死（#20174）：权限分类器把约 1100 字符的防御性安全文本写入历史，下一轮服务商调用返回 `400 {"error":{"message":"<400> InternalError.AlgoInspectionFailed: Input text data may contain inappropriate content.","type":"data_inspection_failed"}}`。之后每次重试都重发同一份历史并以相同方式失败；切换模型也不能清除已污染的历史。

两个产品缺口叠加：`src/shared/utils/errorCategory.ts` 中的 `classifyErrorCategory` 没有针对结构化 `data_inspection_failed` code、DashScope "Input text data may contain inappropriate content" 句子或网关改写（`DataInspectionFailed`、`AlgoInspectionFailed`）的锚定信号，该 400 落入 `bad_request`/`unknown`，只展示原始 JSON。而 Agent 消息列表禁止删除 assistant 消息（`src/renderer/pages/agents/messages/agentMessageListAdapter.tsx` 中的 `message.role !== 'assistant'`），被污染的工具回合无法删除；即使直接放开，时间线分段行（`<id>:part:<partId>`）也会因未映射到持久消息 id 而 404。

## 决策

把网关输入安检拒绝归为 `content`，并让单条消息删除成为 Agent 会话可用的恢复路径：`src/shared/utils/errorCategory.ts` 与 DashScope 门控共用结构化证据分析——解析出的 `code`/`type` 值为 `data_inspection_failed` 或网关改写（`DataInspectionFailed`、`AlgoInspectionFailed`、`algo_inspection_failed`，可带 `InternalError.` 前缀）、DashScope 句子，或未解析文本中的行首 token 才计入；散文提及与校验消息中转义回显的 code 保持 `bad_request`。`content` 分类在 `ErrorBlock` 渲染本地化内容诊断（content 错误不提供设置或 AI 诊断动作）；`src/renderer/utils/errorDiagnosis.ts` 仅在 `diagnoseError` 的上下文提示中复用相同的锚定匹配器，而生产 `ErrorBlock` 路径不会对已归为 content 的错误使用该提示。用户侧恢复入口是删除 affordance 加从之前 fork，而非 AI 诊断。`canDeleteMessage` 改为允许 `user` 与 `assistant` 行，继续拦截 `system` 与时间线 `marker`/`interrupted` 占位行；适配器在调用 DataApi DELETE 前把任意分段 id 映射回 `sourceMessageId`；当会话没有删除能力时包装器保持 `undefined`，以保留无删除态。Main 的删除门控按消息计：当 replacement handoff 实际 admit 了该消息时锁定——即 cutoff 祖先链中最后一个 `data-clear` 边界之后、限于 reference-history 的行，且不论该行自身绑定是否在迁移后存留——或当 pending handoff 在一轮正在飞行时覆盖该消息（跨会话投递待处理，或普通交互分发在 admission 读取历史前持久化的 pending assistant 行）时锁定；未被走到的 sibling 分支与 clear 之前的回复仍可删除。

#25867 的两条复审加固规则是本决策的一部分。映射后的删除回调同时供单条删除与多选批量删除使用，且多选控制器还在第一次 DELETE 之前、依据删除前的消息快照把每个选中分段 id 解析为其持久 source id 并去重，因此中途的历史刷新不会丢失 continuation 的映射；选中靠后的 continuation 分段（`<id>:part:<partId>`）会删除其持久 Run，而不是报成功但回复仍在。渲染层对未知 id 永不静默成功，交由 Main 抛出 `notFound`。当前置 user 输入仍保持原生绑定（父消息上的 `inputContextId`/`nativeSessionId`）时，删除已落定的 assistant 回复会在 `deleteSessionMessageTx` 以 `native input binding` 被拒绝，因为热发送会复用原生 follow-up 句柄、冷发送会恢复同一原生线程，污染内容仍留在原生 transcript 中。已落定的 assistant 回复若仅凭其自身的存活 `contextId` 归属同样被拒绝：原生 Pi Durable fork 会把 `contextId` 恢复到没有 input binding 的拷贝行上，普通本地 Codex 回合也把 ownership 记录在那里，仅靠父行检查会把删除误报为修复而存活原生线程仍保留污染回复；该 context 变得 reclaimable 后锁即解除。原生绑定会话的恢复路径仍是从干净原生 checkpoint 之前的 fork。

## 备选方案

- 只精确匹配 `data_inspection_failed` 字符串：不采用，因为上游措辞分散在 message、`type`、code 字段（`AlgoInspectionFailed`、`DataInspectionFailed`、`inappropriate content`），分类器刻意按信号而非原文匹配。
- 放开包括 `system` 在内的所有角色删除：不采用，因为 setup/system 行没有面向用户的持久恢复语义，marker/interrupted 行本身不拥有消息。
- 同一 PR 内做工具文本 PATCH 编辑：暂缓，因为删除加已有的从早前 fork 已足以解卡，而 `edit_resend` 受 checkpoint 约束且仅面向 user 消息。
- 新增专用错误分类：不采用，因为 `content` 已存在且 `navTarget` 为空是正确的；为一种服务商措辞新增分类会分叉 i18n、诊断与 doctor 检查。

## 后果

被污染的历史消息现在展示为"内容被安全系统拦截"而非原始 400，Agent 用户可删除单条被污染的 user/assistant 消息（单选或多选）或从其之前 fork，再从修复后的 DB 头部重试。`deleteSessionMessageTx` 保留既有保护（root、飞行中投递、原生输入绑定），并在父输入仍保持原生绑定、或其自身 `contextId` 指向存活 context 时拒绝 assistant 删除，另有 fork 前缀失效，因此修复路径不绕过 Main 侧安全，也不会在原生线程仍会重放污染内容时把删除呈现为成功的重试修复。真正的请求失败与其他 content 信号不受影响。

## 验证

- 回归 — 对九个受影响套件（消息服务、history actions、session-messages handler、错误分类、选择控制器、Agent 适配器/编辑）执行定向 `pnpm exec vitest run`：1287 项测试通过；最终格式化触及的四个文件复跑干净（261 项），submission、session-history、chat-context 与 home-adapter 套件通过（171 项）。
- 回归 — `pnpm typecheck:node` 与 `pnpm typecheck:web`：通过。
- 回归 — 对全部改动源码/测试文件执行 `pnpm exec oxlint --deny-warnings` 与 `pnpm exec oxfmt --check`：干净。
- 回归 — 对本文档执行 `pnpm docs:check-pairing --write` 并执行 `pnpm docs:check-notes`：配对已记录、格式通过。`git diff --check`：干净。
