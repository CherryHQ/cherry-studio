# Agent Note: 新 Agent 继承最新的同级 USER.md 用户档案

Status: implemented

[English](2026-12-17-agent-user-profile-inheritance.md) | 中文

## 问题

每个新建 Agent 的首次对话都会从头重复相同的 bootstrap 用户问题（首选称呼、时区、工作时间、语言、沟通偏好），即使已有其他 Agent 完成过 bootstrap。这些重复回答在不同 Agent 之间也可能不一致。拟议中的规范共享记忆存储（见[共享记忆](../../proposed/feature/2026-10-29-shared-memory.md)）尚不存在，因此创建流程没有可消费的用户级数据源。

## 决策

桌面端 Agent 创建（`ai.agent.create` 非 local 路径，且仅此入口 opt-in——模型工具创建不 opt-in）解析唯一的继承来源：Agents 数据根目录下仍有效的同级 Agent 中（数据库白名单排除目录滞留的已删除/已回收 Agent），`USER.md` 为真实、非符号链接文件且内容为实质内容（非模板）的档案中修改时间最新者。点目录、`system` 工作区根、新建 Agent 本身以及内置角色 Agent 均被排除；超过 1 MB 的档案跳过，候选先按元数据排序再从新到旧读取直至首个实质档案。携带渠道创建的 Agent 永不种子。内容被种子写入新 Agent 的 `USER.md`，且仅当种子写入确实落地时才将来源 id 记录在 `shared_user_profile_source_agent_id`。解析与种子写入均为尽力而为——失败时 Agent 仍正常创建（未种子）且不记录来源。记录的来源仅由创建写入：它在更新 DTO 中为 `z.never()`，且 `AgentService` 在 PATCH 时拒绝/跳过，无法被改指向无关 Agent。

Bootstrap 提示词构建在桌面会话中将实质内容的自身 `USER.md` 视为已继承档案：用户档案步骤改为简要确认摘要，仅就缺口提问（人格/语气探索仍照常进行），而没有实质档案的 Agent 保留原有的逐项提问。渠道关联会话完全不接收已继承档案——永不指示向外部投递确认摘要，也不命名任何回写来源。修正默认仅应用于新 Agent 自身；仅当用户在对话中明确要求更新其他 Agent 时，提示词才命名已记录的来源 `USER.md` 作为可选回写目标，且渠道关联会话永不命名。

## 备选方案

- 消费拟议[共享记忆](../../proposed/feature/2026-10-29-shared-memory.md)规范（及 #15669）的规范共享存储：本切片不采用，因为该存储在 `main` 上尚不存在；此继承方式为过渡方案，待该规范落地后应被取代。
- 在创建向导中预填字段：不采用，因为问题位于 bootstrap 对话而非向导表单，仅改向导仍会在对话中重复提问。
- 将确认结果总是回写来源：不采用，因为单个 Agent 的设置会静默污染其他 Agent 继承到的档案；回写必须由用户在对话中明确选择 opt-in。

## 后果

继承遵循“最新者优先”且不做合并：创建后分歧的同级档案仍保持分歧，后续 Agent 从最近修改的 `USER.md` 继承。通过 DataApi、导入、local-agent 路径或模型工具创建的 Agent 不会被种子，携带渠道创建的 Agent 亦然。记录的来源 id 仅由主进程创建流程写入，且无法通过配置 PATCH 修改。

## 验证

- AC1 — 新 Agent 继承最新的实质同级 `USER.md` 并记录其来源：`sharedUserProfile.test.ts`（最新者胜、大小写不敏感文件名、空/模板/点目录/`system`/排除 id/超限/符号链接跳过、有效 Agent 白名单）、`createAgent.test.ts`（仅桌面 opt-in、有效且非内置的候选资格、携带渠道不种子、种子写入失败不记录来源、来源配置键、失败不致命）、`agentDataDirectory.test.ts`（种子写入后的 `USER.md` 与空 `SOUL.md`、种子落地/失败报告）、`AgentService.test.ts` + `agents.test.ts`（创建时记录来源、更新补丁中拒绝）。
- AC2 — 首次对话桌面 bootstrap 确认已继承档案而不再重复提问，无档案时保留原问答：`bootstrap.test.ts`（确认措辞、保留人格探索与 `complete_bootstrap`、配置工具提及次数）与 `promptContext.test.ts`（实质 vs 模板 `USER.md`、无来源的遗留档案、已完成的 bootstrap 不受影响）。
- AC3 — 修正默认仅作用于新 Agent，且可选回写目标仅在桌面会话中命名：`bootstrap.test.ts`（默认本地与 opt-in 措辞）以及 `promptContext.test.ts` / `buildAgentPrompt.test.ts`（桌面会话含来源路径与确认、渠道关联会话两者皆不含、来源文件消失时不含来源）。
- AC4 — 受影响范围的类型、lint、格式化与文档门禁通过：`pnpm typecheck:node`、`pnpm typecheck:web`、范围内的 `oxlint`/`oxfmt`、`pnpm docs:check`。
