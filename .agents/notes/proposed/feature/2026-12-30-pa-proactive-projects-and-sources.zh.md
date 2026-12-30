# Agent Note: Personal Assistant 主动项目编排、回归摘要与共享知识源授权

Status: proposed

[English](2026-12-30-pa-proactive-projects-and-sources.md) | 中文

## Problem

Personal Assistant（PA）已经具备任务派发、项目协调器、定时计划和外部 MCP 事件唤醒能力，但在日常主动协作场景下仍存在六处明显断层：

1. 用户无法在对话中直接查看、启用、新建、暂停、恢复、归档项目或处理项目规则建议，必须切换到设置界面手动操作。
2. 统一的 PA 右侧栏全局展示所有任务卡片与计划，缺少轻量级项目筛选器，多项目并行时信息噪点偏高。
3. 将本地已有工作区启用为 PA 项目时，协调器无法立刻拿到该仓库的 Git 状态、技术栈、README 摘要、Agent 规范文件或待办清单。
4. 用户暂离后回到 PA，需要手动翻查任务卡片与各个仓库，才能发现未合并的 Git worktree、卡住或等待审批的任务以及仓库的外部提交。
5. 全局 PA 共享设置已支持 MCP 服务器、技能、禁用工具、权限模式与勿扰时段，但无法按需授权指定知识库子集并自动继承给项目协调器。
6. PA 系统提示词缺少对 `project` 工具启用后汇报 recon 以及配置条件触发型 Ambient Scout 定时任务（`delivery: "conditional"`、`execution: "coordinate"`）的明确引导。

## Proposal

在现有 Personal Assistant 架构之上叠加六项聚焦增量，不引入平行数据库表，也不破坏既有协调器不变量：

1. **对话式 `project` 协调器工具**：在 `coordinatorTools.ts` 中注册 `mcp__workspace__project`（暴露给 Pi Durable 协调器根回合，并在根回合自动放行审批）。`list` 对全局 PA 返回已启用项目与未启用的用户工作区，对项目协调器仅返回自身所属项目并省略 `availableWorkspaces`。所有写操作（`enable`、`create_managed`、`update`、`pause`、`resume`、`archive`、`resolve_proposal`）仅限全局 PA 的交互式用户回合，其余场景抛出 `DispatchInputCorrection`；其中 `enable` 会同时执行确定性项目上手侦察并返回 `{ project, recon }`。
2. **右侧栏项目筛选器**：在统一的 PA 右侧栏提供项目范围筛选，使用户可按单个项目或全局视角筛选任务卡片、计划与项目状态，而不改变单一 PA 对话入口。
3. **确定性项目上手侦察（Project Onboarding Recon）**：在 `projectOnboardingRecon.ts` 实现有界 Tier-0 只读探测并暴露 `GET /pa/projects/:workspaceId/recon`。通过 `execFile('git', ...)`（严格 `1500` ms 超时、`256` KB 输出上限）探测 Git 分支、脏文件数与最近 5 条提交，并按单文件不超过 `8` KB、总计不超过 `32` KB 的上限读取顶层文件以识别 `AGENTS.md`/`CLAUDE.md`、技术栈标记（`package.json`、`tsconfig.json`、`pyproject.toml`、`requirements.txt`、`Cargo.toml`、`go.mod`）、`README.md` 首段摘要（不超过 `240` 字符）及最多 5 条未勾选 `TODO.md` 项。目录缺失或非 Git 目录均优雅降级。
4. **回归摘要（Return Digest / Catch-Up）**：在 `paCatchUpDigest.ts` 实现确定性汇总并暴露 `GET /pa/catch-up?since=<ms>`。汇总未释放的 worktree（处于 completed、blocked 或 `needs_review` 且 `releasedAt === null`）、卡死或等待用户审批/回答的任务，以及最多 8 个活跃项目的外部 Git 变更（脏文件或 `since` 之后的近期提交，单条命令超时 `1000` ms）。无需要关注事项时返回 `totalItems: 0`；对话画布保持纯净不叠常驻浮层，由后续交互讨论确定承载形态。
5. **共享知识库授权与项目协调器继承**：在 `PaSettings`（`GET/PATCH /pa/settings`）中增加由全局 PA `agent_knowledge_base` 关系表支撑的 `knowledgeBaseIds`，写入事务内校验每个 ID 均存在于 `knowledge_base`。通过 `resolveSessionAgentSettings` 将 `knowledgeBaseIds` 同步继承给全局 PA 与各项目协调器，并在 `agentMcpServers.ts` 的 `getKnowledgeAccess` 中解析有效设置：当显式配置了 `knowledgeBaseIds` 时将 `kb_*` 工具严格限定在授权集合内，不再被 `allKnowledgeBases: true` 绕过；为空时保持默认开放语义。
6. **Ambient Scout 条件定时巡检引导**：在 `resources/builtin-agents/personal-assistant/agent.json` 的指令中补充两句简洁规则：启用项目后总结 `recon` 并给出具体下一步建议；遇到持续关注主题或项目巡检需求时，使用 `mcp__schedules__cron` 创建 `delivery: "conditional"` 与 `execution: "coordinate"` 的计划，综合比对授权知识库（`kb_search`）、联网搜索（`web_search`）、历史会话（`session_search`）、`USER.md`/`MEMORY.md` 与已连接 MCP 工具，仅在发现真正新增且与用户相关的变化时汇报，否则以 `no_change` 保持静默。

## Alternatives considered

- **启用项目时启动独立 LLM 回合做仓库探索**：会带来明显延迟、Token 消耗与不确定性；确定性 Tier-0 只读探测可在毫秒级返回结构化事实，交由协调器直接总结。
- **直接修改 `builtinAgentCapabilities.ts` 关闭 PA 的 `allKnowledgeBases`**：会破坏未配置知识库白名单（`knowledgeBaseIds: []`）时的默认全库可用体验，也会打破与 Cherry Assistant 的内置能力对齐测试；在 `getKnowledgeAccess` 中按有效 `baseIds` 动态收窄可兼顾默认开放与显式授权。
- **为回归摘要新建持久化表或后台常驻轮询**：`assistantPublicationService.works()` 搭配最多 8 个活跃项目的有界按需 Git 检查即可提供实时且确定性的摘要，无需额外存储或空转轮询。

## Acceptance criteria

- AC1 — 全局 PA 交互式回合可通过 `project` 协调器工具完成 `list`、`enable`（返回 `{ project, recon }`）、`create_managed`、`update`、`pause`、`resume`、`archive` 与 `resolve_proposal`，而项目协调器在 `list` 中仅可见自身项目且无法执行任何写操作（验证：unit）
- AC2 — PA 右侧栏提供项目筛选器，可按项目范围过滤展示的任务卡片与项目上下文，同时保持单一 PA 对话入口不变（验证：renderer）
- AC3 — `GET /pa/projects/:workspaceId/recon` 与 `inspectProjectOnboarding` 返回确定性有界 Tier-0 Git、技术栈、Agent 规范、README 摘要与未完成 TODO 事实，并在非 Git 目录与缺失路径下安全降级（验证：unit）
- AC4 — `GET /pa/catch-up` 与 `buildPaCatchUpDigest` 确定性聚合未合并 worktree、卡死或等待输入任务及活跃项目 Git 变更，并在无待处理事项时返回 `totalItems: 0`（验证：unit）
- AC5 — `PATCH /pa/settings` 校验并持久化全局 PA 的 `knowledgeBaseIds`，`resolveSessionAgentSettings` 将其继承至项目协调器，且 `agentMcpServers` 在非空时严格按 `knowledgeBaseIds` 限定范围、为空时保留 `allKnowledgeBases`（验证：unit、renderer）
- AC6 — `resources/builtin-agents/personal-assistant/agent.json` 明确引导 PA 在启用项目后汇总 `recon`，并在持续巡检场景创建 `delivery: "conditional"`、`execution: "coordinate"` 的 Ambient Scout 计划且在 `no_change` 时保持静默（验证：unit）

## Risks

- `GET /pa/catch-up` 对最多 8 个活跃项目并发执行 `git status` 和 `git log`，在慢速网络文件系统上可能产生额外延迟；通过单命令 `1000` ms 超时与并发执行将最坏耗时控制在有界范围内。
- 项目上手侦察仅读取顶层标记文件且受单文件 `8` KB、总计 `32` KB 限制；深层 Monorepo 子包或含大段前缀徽章的 `README.md` 可能只提取部分技术栈或摘要，协调器可在需要时按需进一步检查。
- `getKnowledgeAccess` 在 `baseIds.length > 0` 时关闭 `allKnowledgeBases` 的逻辑同样适用于单轮显式选择的 `selectedKnowledgeBaseIds`，与 `resolveKnowledgeBaseScope` 的收窄契约保持一致。
