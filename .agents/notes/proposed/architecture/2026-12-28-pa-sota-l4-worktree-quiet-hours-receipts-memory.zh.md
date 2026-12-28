# Agent Note: Personal Assistant L4 隔离 Worktree 审阅合流、免打扰、计划一行回执与全局记忆

状态：proposed

[English](2026-12-28-pa-sota-l4-worktree-quiet-hours-receipts-memory.md) | 中文

## 问题

在 L1（`#29973`）、L2（`#30608`）与 L3（`feat/pa-sota-l3`）跑通 PA 编排、IM 双向通道、Project Playbook 规则提议和 MCP 事件唤醒后，仍存在四项影响日常使用的闭环缺口：

1. **隔离 Worktree 交付闭环缺失**：PA 已能将 Worker 派发到独立 Git worktree（`assistant_work.environment_id`），但用户无法在 PA 界面直接审阅变更 Diff、安全合入主分支、冲突时派回 Worker Rebase 或在不删除 Worker 历史记录的前提下清理工作区。
2. **后台静默运行缺乏透明回执**：定时计划（`PlanCard`）在后台静默检查且无异常时不打扰用户，用户无法一眼确认“是查过一切正常，还是没跑或失败了”。
3. **夜间后台通知缺乏免打扰聚合**：定时计划与外部事件在夜间也会直接推送，缺少简洁的免打扰时段与早间简报汇总。
4. **内置 PA 全局记忆不可见**：Cherry Studio 已有 Agent 四文件记忆（`SOUL.md`、`USER.md`、`memory/FACT.md`、`memory/JOURNAL.jsonl`）及 `<AgentMemoryPanel>`，但内置 PA 未在 `SharedAssistantSettings` 中挂载。

## 方案

在 `feat/pa-sota-l4` 上零 SQLite 迁移复用 Cherry 现有基建完成四项能力：

1. **隔离 Worktree 审阅、无损本地合入与安全清理**：
   - 在 `AssistantPublicationService` 中为 `WorkCardData` 投影 `worktree` 元数据（`environmentId`、`sessionId`、`path`、`repoRoot`、`branch`、`baseRef`、`releasedAt`）。
   - 新增由主进程校验权限与归属的 PA IPC 路由（`ai.personal_assistant.worktree.summary`、`.merge`、`.create_pr`、`.inspect_release`、`.release`），由 `paWorktreeLifecycle.ts` 实现：
     - `merge` 校验 Worktree 与主仓库工作区均干净，依次尝试 `--ff-only` 与 `--no-edit`，冲突时立即执行 `git merge --abort` 保持主仓库完全未改动并返回冲突文件列表。
     - `create_pr` 推送已提交的 Worktree 分支并通过 `gh` 创建（或返回已有）GitHub PR；当 `gh` 或远端不可用时返回 `fallback_needed`，由界面回填到对话框交由 Worker 处理。
     - `release` 校验 Worker 会话空闲、关闭空闲运行时连接、先解除 `work.sessionId` 的 `environmentId` 绑定以保留 `WorkProcess` 历史，再调用 `WorkspaceEnvironmentService.release`，若存在未确认风险或失败则原子回滚绑定。
   - 在 `WorkDetailsPanel` 中挂载紧凑文件列表组件 `WorkWorktreeSection`，并直接复用 Cherry 原生停靠式 `LazyDiffReviewPanel`（含 `DiffFileTree`、`StyledDiffView`、单双栏切换与行级批注自动回填 `PersonalAssistantComposer`）。
2. **`PlanCard` 与 MCP 事件订阅的一行唤醒回执**：
   - 从 `agent_task_run` 确定性投影最近 5 次已结算运行记录（`recentRuns`：`notified`、`dispatched_work`、`no_change`、`quiet_hours`、`failed`、`missed`）及 `notifyDuringQuietHours` 到 `PlanCardData`，在 `PlanCard` 底部以单行状态呈现并支持展开最近 5 次记录。
   - 通过 `/pa/event-subscriptions`（`GET`、`PATCH`、`DELETE`）暴露 PA 的 MCP 事件订阅列表与单行回执，在 `SharedAssistantSettings` 的通道设置中提供「免打扰时段仍立即通知」勾选项与取消订阅按钮，并在对话流 `CoordinatorTimeline` 中对穿透免打扰的事件提醒提供一键静音。
3. **去术语化的定时免打扰与单行夜间简报**：
   - 在 `PaSettings` 中扩展 `quietHours`（`enabled`、`start`、`end`）存储于全局 PA 配置，并在 `PaPlan` 中提供单计划的 `notifyDuringQuietHours` 勾选项，在 `app_state`（`pa.mcp_events.state`）中记录单条事件订阅的免打扰直通开关与后台频控保护。
   - 免打扰时段内，将未勾选立即通知的自动计划和未开启直通（或触发后台频控）的事件提醒暂存到 `app_state`（`pa.quiet_hours.buffer`），并在免打扰结束或关闭时合并排空为一条夜间简报 `AssistantEntry`（含 `briefItems`）。
   - 对话流 `CoordinatorTimeline` 中夜间简报仅以单行紧凑卡片呈现，点击后在右侧 `WorkDetailsPanel` 展开完整列表；`SharedAssistantSettings` 中仅暴露 1 个开关和起止时间段。
4. **PA 全局记忆面板、跨 Harness 委派提示与单项目 `WorkRow` 精简**：
   - 在 `SharedAssistantSettings` 新增「记忆」Tab 直接挂载现成 `<AgentMemoryPanel>`，并在内置 PA 提示词中明确要求委派外部 Worker 时携带来自 `USER.md` / `FACT.md` 的任务相关用户偏好。
   - 当 PA 会话仅涉及单一工作区时隐藏 `WorkRow` 上冗余的工作区名标签，多工作区并存时继续保留以消除同名任务歧义。

## 备选方案

- **在 PA 中自建居中 Diff 弹窗**：已否决。Cherry Studio 已在同一个 `RightPanel` 容器内拥有成熟的 `LazyDiffReviewPanel`（`@pierre/diffs`、`DiffFileTree`、单双栏切换与行级评论），直接复用体验更好且零重复代码。
- **在 SQLite 中为 PA 另建全局记忆表**：已否决。会与 Cherry 现有 Agent 记忆文件（`USER.md` / `FACT.md`）产生双写分裂。
- **在免打扰 UI 中暴露 `P0/P1`、`Digest/Auto`、每小时破窗上限等工程术语**：已否决。用户界面仅保留开关、时间段和单计划勾选，防刷屏保护作为后台默认机制静默生效。

## 验收标准

- AC1 — `WorkCardData` 正确投影 Worktree 元数据，`ai.personal_assistant.worktree.summary` 返回变更文件列表，`.merge` 支持无冲突合入并在冲突时自动 `merge --abort` 返回 `conflictFiles`，`.create_pr` 支持直接创建/复用 PR 或返回 `fallback_needed`，`.release` 在保留 `WorkProcess` 历史的前提下安全释放空闲 Worktree（验证方式：unit）
- AC2 — `WorkDetailsPanel` 展示 `WorkWorktreeSection`（含「创建 PR」按钮、PR 链接展示与不可用时的 Worker 回填降级），点击文件打开停靠式 `LazyDiffReviewPanel` 并支持行级评论回填输入框，合入冲突时提供一键派回 Worker Rebase（验证方式：renderer）
- AC3 — `PlanCardData` 确定性投影最多 5 条 `recentRuns` 回执与 `notifyDuringQuietHours`，`PlanCard` 展示一行可展开回执及编辑勾选项；`/pa/event-subscriptions` 提供事件订阅列表、一行回执、「免打扰时段仍立即通知」开关、取消订阅以及对话流一键静音（验证方式：unit, renderer）
- AC4 — `PaSettings.quietHours` 在免打扰时段缓冲自动计划与事件通知（尊重 `notifyDuringQuietHours` 且永不缓冲手动运行或主动对话），结束后排空为单条 `AssistantEntry`（`briefItems`）并在对话流渲染单行卡片、点击于侧栏展开（验证方式：unit, renderer）
- AC5 — `SharedAssistantSettings` 挂载「记忆」（`<AgentMemoryPanel>`）与极简「免打扰」Tab，`CoordinatorTimeline` 在单工作区场景隐藏 `WorkRow` 冗余工作区标签、多工作区场景保留区分（验证方式：renderer）

## 风险

- 本地合入操作会修改用户主分支工作区；通过双端干净检查与冲突立即 `git merge --abort` 保证无破坏性副作用。
- 释放 Worktree 前对 `work.sessionId` 解除 `environmentId` 绑定必须在遇到未确认风险或报错时完整回滚，避免工作区记录失联。
- 免打扰判断依赖本地或计划时区；通过 `PaQuietHoursSchema` 校验时间格式，并在读取会话与关闭免打扰时同步排空缓冲，确保不会漏发已暂存动态。
