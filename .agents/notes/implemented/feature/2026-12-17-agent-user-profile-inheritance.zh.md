# Agent Note: 新 Agent 继承最新的同级 USER.md 用户档案

Status: implemented

[English](2026-12-17-agent-user-profile-inheritance.md) | 中文

## 问题

每个新建 Agent 的首次对话都会从头重复相同的 bootstrap 用户问题（首选称呼、时区、工作时间、语言、沟通偏好），即使已有其他 Agent 完成过 bootstrap。这些重复回答在不同 Agent 之间也可能不一致。拟议中的规范共享记忆存储（见[共享记忆](./2026-10-29-shared-memory.md)）尚不存在，因此创建流程没有可消费的用户级数据源。

## 决策

桌面端 Agent 创建（`ai.agent.create` 非 local 路径，且仅此入口 opt-in——模型工具创建不 opt-in）解析唯一的继承来源：Agents 数据根目录下仍有效的同级 Agent 中（数据库白名单排除目录滞留的已删除/已回收 Agent），`USER.md` 为真实、非符号链接文件且内容为实质内容（非模板）的档案中修改时间最新者。点目录、`system` 工作区根、新建 Agent 本身以及内置角色 Agent 均被排除；渠道关联 Agent 同样被排除——同时按当前渠道绑定、已记录的渠道会话历史以及首次渠道会话激活时和删除持有对话的渠道时由归属服务 `AgentService` 写入 Agent 配置的持久标记 `ever_channel_linked` 排除，解除绑定、删除渠道或删除会话也不能洗白可能在外部 onboarding 中写入的档案（该标记仅由这些溯源路径写入：更新 DTO 中为 `z.never()`，且 `AgentService` 在 PATCH 时跳过/拒绝；一次性 seeder 会为激活标记引入之前的渠道对话回填该标记，候选从渠道会话记录、遗留渠道默认会话以及升级前已删除渠道遗留下来的渠道处理器命名的 `Channel session` 会话推导——仅绑定过渠道但从未对话的 Agent 不会被标记）。延迟来源读取还要求 Agents 数据根目录下的来源目录为真实、非符号链接目录。超过 1 MB 的档案跳过，候选先按元数据排序再从新到旧读取直至首个实质档案。携带渠道创建的 Agent 不记录来源。创建时不将任何档案内容复制进新 Agent：其 `USER.md` 保持为空占位符，仅将来源 id 记录在 `shared_user_profile_source_agent_id`。解析为尽力而为——失败时 Agent 仍正常创建且不记录来源。记录的来源仅由创建写入：它在更新 DTO 中为 `z.never()`，且 `AgentService` 在 PATCH 时拒绝/跳过，无法被改指向无关 Agent。

Bootstrap 提示词构建仅在桌面会话中呈现已继承档案：实质内容的自身 `USER.md`（遗留 Agent）从身份快照确认；否则从同级 Agent 回读已记录来源的档案并嵌入 bootstrap 区块供确认——用户档案步骤改为简要确认摘要，仅就缺口提问（人格/语气探索仍照常进行），确认后写入新 Agent 自身的 `USER.md`。两者皆无的 Agent 保留原有的逐项提问。首次桌面 bootstrap 时按当前数据库状态重新校验已记录来源（仍有效、非内置、从未关联渠道，查询失败时 fail closed）：创建后被回收、删除或转为渠道关联的来源既不呈现也不命名为回写目标，该 Agent 改走原有逐项提问。渠道关联会话完全不接收已继承档案——永不指示向外部投递确认摘要，不命名来源内容与回写路径，且在已继承档案尚未确认（`bootstrap_completed !== true` 且未显式 opt-out（`bootstrap_disabled !== true`）——显式 opt-out 与完成一样使 onboarding 尘埃落定，因为不会运行确认且延迟内容从不复制进该 Agent 自身文件）期间身份快照会扣留 `USER.md`，因此事后将 Agent 绑定到渠道（渠道 `agentId` 可变）也无法通过快照投递或文件读取向外部参与者暴露已复制的档案。同一扣留规则适用于当前绑定了渠道的 Agent 的所有会话：会话分类本身并非投递边界，因为无头定时任务与 MCP 事件运行执行于桌面分类会话，而其输出仍可通过任务渠道订阅、可信通知渠道与投递中继到达渠道订阅者；解除绑定即恢复桌面确认，通过完整问答完成 bootstrap 仍会写入该 Agent 自己的档案。修正默认仅应用于新 Agent 自身；仅当用户在对话中明确要求更新其他 Agent 时，提示词才命名已记录的来源 `USER.md` 作为可选回写目标，且渠道关联会话永不命名。档案尚未确认时从桌面编辑器保存的 bootstrap 区块覆盖在渠道关联和渠道绑定会话中会被忽略；来源资格与接收方绑定状态同为两个运行时的连接重建事实，任一变化都不会让预热连接重放陈旧的确认指令。

## 备选方案

- 消费拟议[共享记忆](./2026-10-29-shared-memory.md)规范（及 #15669）的规范共享存储：本切片不采用，因为该存储在 `main` 上尚不存在；此继承方式为过渡方案，待该规范落地后应被取代。
- 在创建向导中预填字段：不采用，因为问题位于 bootstrap 对话而非向导表单，仅改向导仍会在对话中重复提问。
- 将确认结果总是回写来源：不采用，因为单个 Agent 的设置会静默污染其他 Agent 继承到的档案；回写必须由用户在对话中明确选择 opt-in。

## 后果

继承遵循“最新者优先”且不做合并：创建后分歧的同级档案仍保持分歧，后续 Agent 从最近修改的合格 `USER.md` 继承。通过 DataApi、导入、local-agent 路径或模型工具创建的 Agent 不记录来源，携带渠道创建的 Agent 亦然；渠道关联 Agent（当前绑定、会话历史或持久标记）永不作为来源，已记录来源在首次桌面 bootstrap 前失去资格时也会在呈现时被丢弃，而非沿用创建时的资格状态。记录的来源 id 仅由主进程创建流程写入，且无法通过配置 PATCH 修改。首次桌面 bootstrap 确认之前，已继承档案只存在于来源 Agent 的文件中——新 Agent 不持有任何可被外部渠道对话触达的副本。

## 验证

- AC1 — 新 Agent 将最新的实质同级 `USER.md` 记录为延迟来源且不复制内容：`sharedUserProfile.test.ts`（最新者胜、大小写不敏感文件名、空/模板/点目录/`system`/排除 id/超限/符号链接跳过、有效 Agent 白名单、按 id 回读已记录来源）、`createAgent.test.ts`（仅桌面 opt-in、有效且非内置且非渠道关联的候选资格、携带渠道不记录来源、创建时不复制内容、来源配置键、失败不致命）、`agentDataDirectory.test.ts`（空 `USER.md`/`SOUL.md` 占位符）、`AgentChannelService.test.ts`（当前绑定、历史渠道会话以及渠道删除后仍存续的持久标记推导渠道关联 id、遗留默认会话查找、当前绑定检查、以及仅标记有对话历史 Agent 的激活前回填）、`AgentService.test.ts` + `agents.test.ts`（创建时记录来源且保留标记、两者在更新补丁中均被拒绝）。
- AC2 — 首次对话桌面 bootstrap 确认已继承档案而不再重复提问，无档案时保留原问答：`bootstrap.test.ts`（确认措辞、延迟内容以数据形式嵌入、保留人格探索与 `complete_bootstrap`、配置工具提及次数）与 `promptContext.test.ts`（自身文件仍为空时呈现延迟来源、来源已不再合格或缺少资格校验时保留原问答、实质 vs 模板 `USER.md`、无来源的遗留档案、已完成的 bootstrap 不受影响）以及 `buildAgentPrompt.test.ts`（延迟来源在首次 bootstrap 前被回收时保留原问答；接收方绑定渠道时在桌面分类会话中也保留完整问答，直至解除绑定）。
- AC3 — 修正默认仅作用于新 Agent，可选回写目标仅在桌面会话中命名，且已继承档案不到达渠道关联投递：`bootstrap.test.ts`（默认本地与 opt-in 措辞）以及 `promptContext.test.ts` / `buildAgentPrompt.test.ts`（桌面会话含档案内容、来源路径与确认，渠道关联会话与渠道绑定接收方全部不含，来源文件消失时不含来源）、`identity.test.ts`（Claude 身份 hooks 在扣留时不投递 `USER.md`）。
- AC4 — 受影响范围的类型、lint、格式化与文档门禁通过：`pnpm typecheck:node`、`pnpm typecheck:web`、范围内的 `oxlint`/`oxfmt`、`pnpm docs:check`。
