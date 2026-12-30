# Agent Note: Personal Assistant 主动项目编排、虚拟首屏引导、增量去重巡检与共享知识源授权

Status: proposed

[English](2026-12-30-pa-proactive-projects-and-sources.md) | 中文

## Problem

Personal Assistant（PA）已经具备任务派发、项目协调器、定时计划和外部 MCP 事件唤醒能力，但在日常协作体验上仍存在六处明显断层：

1. 用户无法在对话中直接查看、启用（按已有工作区 ID 或本地目录路径）、新建、暂停、恢复、归档项目或处理项目规则建议，必须切换到设置界面手动操作。
2. 统一的 PA 右侧栏全局展示所有任务卡片与计划，缺少轻量级项目筛选器，多项目并行时信息噪点偏高。
3. 将本地已有目录启用为 PA 项目时，协调器无法立刻拿到该目录的 Git 状态、技术栈、README 摘要、Agent 规范文件或待办清单。
4. 全局 PA 共享设置已支持 MCP 服务器、技能、禁用工具、权限模式与勿扰时段，但无法按需授权指定知识库子集并自动继承给项目协调器。
5. 条件触发型 Ambient Scout 定时计划（`delivery: "conditional"`、`execution: "coordinate"`）在触发提示中缺少抗上下文压缩的已汇报基线（`priorDeliveries` / `lastNotifiedAt`），且系统提示词缺少在对话边界自然提议建立巡检（同时严禁未经确认私建后台计划）的明确引导。
6. PA 初始空会话页采用居中落地页样式，在输入框下方堆叠泛化建议胶囊与独立项目选择框，缺少与正式对话一致的底栏布局以及覆盖消息频道、外部工具、知识库、工作目录和通用任务的响应式首屏引导气泡。

## Proposal

在现有 Personal Assistant 架构之上叠加六项聚焦增量，不引入平行数据库表、写库假消息、无消费方路由或对话画布常驻浮层：

1. **对话式 `project` 协调器工具与受保护路径接入**：在 `coordinatorTools.ts` 中注册 `mcp__workspace__project`（暴露给 Pi Durable 协调器根回合）。`list` 对全局 PA 返回已启用项目与未启用的用户工作区，对项目协调器仅返回自身所属项目并省略 `availableWorkspaces`。所有写操作（`enable`、`create_managed`、`update`、`pause`、`resume`、`archive`、`resolve_proposal`）仅限全局 PA 的交互式用户回合，其余场景抛出 `DispatchInputCorrection`。`enable` 支持传已有 `workspace_id` 或本地绝对目录 `path`（经 `projectPathGuard.ts` 执行 `realpathSync` 规范化并拒绝磁盘根目录、家目录/临时目录根、系统目录、Cherry `userData` 及 `~/.ssh` 等敏感凭据目录）；在 `piCoordinatorApproval.ts` 中，首次接入未注册的本地 `path` 强制走显式工具审批（`approval: 'prompt'`），已注册工作区保持免审批；`enable` 同时执行确定性项目上手侦察并返回 `{ project, recon }`。
2. **右侧栏项目筛选器**：在统一的 PA 右侧栏提供项目范围筛选，使用户可按单个项目或全局视角筛选任务卡片、计划与项目状态，而不改变单一 PA 对话入口。
3. **内置确定性项目上手侦察（Project Onboarding Recon）**：在 `projectOnboardingRecon.ts` 实现有界 Tier-0 只读探测（`inspectProjectOnboarding` / `inspectDirectoryOnboarding`），由 `project(action="enable")` 直接调用返回。通过 `execFile('git', ...)`（严格 `1500` ms 超时、`256` KB 输出上限）探测 Git 分支、脏文件数与最近 5 条提交，并按单文件不超过 `8` KB、总计不超过 `32` KB 的上限读取顶层文件以识别 `AGENTS.md`/`CLAUDE.md`、技术栈标记（`package.json`、`tsconfig.json`、`pyproject.toml`、`requirements.txt`、`Cargo.toml`、`go.mod`）、`README.md` 首段摘要（不超过 `240` 字符）及最多 5 条未勾选 `TODO.md` 项。目录缺失或非 Git 目录均优雅降级。
4. **共享知识库授权与项目协调器继承**：在 `PaSettings`（`GET/PATCH /pa/settings`）中增加由全局 PA `agent_knowledge_base` 关系表支撑的 `knowledgeBaseIds`，写入事务内校验每个 ID 均存在于 `knowledge_base`。通过 `resolveSessionAgentSettings` 将 `knowledgeBaseIds` 同步继承给全局 PA 与各项目协调器，并在 `agentMcpServers.ts` 的 `getKnowledgeAccess` 中解析有效设置：当显式配置了 `knowledgeBaseIds` 时将 `kb_*` 工具严格限定在授权集合内，不再被 `allKnowledgeBases: true` 绕过；为空时保持默认开放语义。
5. **条件定时巡检增量去重基线与边界提议引导**：
   - 在 `paScheduleAdmission.ts` 中新增 `readPriorConditionalDeliveriesTx`，从 `agent_task_run` 读取同一计划最近最多 3 条已完成且已实际投递（`report === 'relayed'` 或 `localPublicationId !== null`）或已入队早报（`reasonCode === 'quiet-hours-buffered'`）的记录，对 `<system-reminder>` 标签做安全转义并限制每条摘要不超过 `400` 字符。仅在非初始化的 `delivery === 'conditional'` 触发回合中将 `lastNotifiedAt` 与 `priorDeliveries` 注入 `scheduledInstruction`（`always`、`silent`、初始化和首次运行保持原样）。
   - 在 `resources/builtin-agents/personal-assistant/agent.json` 中补充简洁引导：启用项目后总结 `recon` 并给出具体下一步建议；在对话边界遇到重复追问的外部动态或刚完成上手的项目时可简短提议建立条件巡检，但绝不未经用户确认擅自创建后台计划；运行条件巡检时综合比对授权知识库（`kb_search`）、联网搜索（`web_search`）、历史会话（`session_search`）、`USER.md`/`MEMORY.md` 与已连接 MCP 工具，仅在相对 `priorDeliveries` 存在真正新增变化时汇报，否则以 `no_change` 保持静默。
6. **融入对话流的纯视图层助理欢迎气泡与 `DESIGN.md` 视觉对齐**：在 `CoordinatorConversation.tsx` 中取消独立空态落地页，将 `PersonalAssistantWelcomeBubble.tsx` 直接接入 `CoordinatorTimeline` 的虚拟消息流（`role="log"`），以与真实 PA 回复一致的左对齐助理气泡（`message-assistant-bubble ... rounded-2xl bg-muted/60`，不向 SQLite 或模型上下文写入任何假消息）呈现。第一条气泡用自然对话口吻打招呼，第二条气泡内嵌紧凑的 `bg-card` 分隔列表展示工作目录（内联项目选择或 `+ 关联目录` 弹窗直连）与实时连接入口（IM 频道、MCP 工具、知识库、记忆与免打扰），首条消息发出前在气泡下方提供 4 个快捷回复建议胶囊。空会话首次发消息后，欢迎气泡继续留在对话流顶部与用户消息自然衔接（同时收起快捷建议胶囊）；后续已有持久化消息、工作或审批记录重新进入时不再重复展示。同步将 PA 顶栏迁入 `ConversationShell` 原生非重叠 `topBarCenter`（复用 `ConversationIdentityCapsule`）与 `topRightTool` 插槽，从 `/pa/scopes` 解析托管项目名称以消除原始哈希胶囊泄漏，将早报 emoji 替换为 Lucide `Moon`，将计划页常驻推广盒收敛为轻量 `+ 添加主题关注` 入口，并让共享设置 8 个标签页保持单行横向滚动。

## Alternatives considered

- **向 `agent_session_message` 写入预制假消息**：以 `assistant` 开头的假消息会触犯主流模型接口的角色交替约束、污染模型上下文前缀、冻结多语言文案，且无法实时响应式显示渠道/目录连接状态。
- **对 `project(action="enable", path)` 免审批直通任意路径**：存在提示注入偷偷挂载敏感本地目录的风险；通过 `realpathSync` 根/凭据目录守卫 + 首次未注册路径强制 `approval: 'prompt'`，兼顾一步接入便利性与权限底线。
- **启用项目时启动独立 LLM 回合做仓库探索**：会带来明显延迟、Token 消耗与不确定性；确定性 Tier-0 只读探测可在毫秒级返回结构化事实，交由协调器直接总结。
- **保留独立 `/pa/projects/:workspaceId/recon`、`/pa/catch-up` 路由及对话画布常驻浮层**：常驻浮层会干扰对话画布并与右侧栏待办/工作列表重复，移除浮层后路由即成死接口；将 `inspectProjectOnboarding` 收敛为 `project(enable)` 内部返回既保留动作边界主动性，又避免多余 API 暴露面。
- **为 Ambient Scout 新建独立去重账本表**：`agent_task_run` 已经持久化记录每次已结算运行的 `requestedDelivery` / `summary`、`localPublicationId`、`report` 和 `reasonCode === 'quiet-hours-buffered'`，直接按计划查询最近投递记录即可避免平行状态。

## Acceptance criteria

- AC1 — 全局 PA 交互式回合可通过 `project` 工具完成 `list`、`enable`（支持已有 `workspace_id` 或受保护本地 `path`，返回 `{ project, recon }`，首次未注册路径需 `approval: 'prompt'`，非法/受保护路径返回 `DispatchInputCorrection`）、`create_managed`、`update`、`pause`、`resume`、`archive` 与 `resolve_proposal`，而项目协调器在 `list` 中仅可见自身项目且无法执行任何写操作（验证：unit）
- AC2 — PA 右侧栏提供项目筛选器，可按项目范围过滤展示的任务卡片与项目上下文，同时保持单一 PA 对话入口不变（验证：renderer）
- AC3 — `inspectProjectOnboarding` 与 `inspectDirectoryOnboarding` 为 `project(enable)` 返回确定性有界 Tier-0 Git、技术栈、Agent 规范、README 摘要与未完成 TODO 事实，并在非 Git 目录与缺失路径下安全降级（验证：unit）
- AC4 — `PATCH /pa/settings` 校验并持久化全局 PA 的 `knowledgeBaseIds`，`resolveSessionAgentSettings` 将其继承至项目协调器，且 `agentMcpServers` 在非空时严格按 `knowledgeBaseIds` 限定范围、为空时保留 `allKnowledgeBases`（验证：unit、renderer）
- AC5 — `readPriorConditionalDeliveriesTx` 与 `startManagedScheduleTurn` 为 `delivery === 'conditional'` 定时回合注入最近最多 3 条已投递或已入队早报的摘要基线（`lastNotifiedAt` + `priorDeliveries`，已转义且长度受限），在 `always`、初始化和首次运行时不注入；`resources/builtin-agents/personal-assistant/agent.json` 明确引导对话边界提议巡检与相对基线的增量汇报（验证：unit）
- AC6 — 空会话 PA 页面在 `CoordinatorTimeline`（`role="log"`）内渲染纯视图层左对齐助理欢迎气泡（含紧凑工作目录与实时连接器列表及快捷回复建议，不向 SQLite 或 LLM 写入假消息），在空会话首轮发消息后继续保留于对话流顶部并收起建议胶囊，在已有持久化消息、工作或审批记录挂载时不展示；PA 使用 `ConversationShell` 原生非重叠顶栏并解析托管项目名而不泄漏原始哈希胶囊（验证：renderer、Electron 真机亮/暗/窄屏截图）

## Risks

- 项目上手侦察仅读取顶层标记文件且受单文件 `8` KB、总计 `32` KB 限制；深层 Monorepo 子包或含大段前缀徽章的 `README.md` 可能只提取部分技术栈或摘要，协调器可在需要时按需进一步检查。
- `getKnowledgeAccess` 在 `baseIds.length > 0` 时关闭 `allKnowledgeBases` 的逻辑同样适用于单轮显式选择的 `selectedKnowledgeBaseIds`，与 `resolveKnowledgeBaseScope` 的收窄契约保持一致。
- 注入最多 3 条截断至 `400` 字符的 `priorDeliveries` 摘要可抵御上下文压缩遗忘并避免跨次重复播报，但语义级去重准确度仍取决于所选模型对 `priorDeliveries` 约束的遵循程度。
- `projectPathGuard.ts` 拦截了常见 macOS/Linux/Windows 系统目录与凭据目录（如 `~/.ssh`、`~/.aws`、`~/.gnupg`），但用户自定义位置的敏感目录仍依赖首次接入时的强制人工审批确认。
