# Agent Note: Personal Assistant SOTA L2 编排与策略控制

Status: proposed

[English](2026-12-28-pa-sota-l2-orchestration.md) | 中文

## Problem

在 L1 稳定收口之后，对 Personal Assistant（PA）代码栈的逐项审计定位了七类仍需补齐的工程短板：

1. `GET /pa/conversation` 每次都会无上限扫描并序列化全部历史用户输入与声明，且 `CoordinatorConversation` 将右侧任务面板耦合在同一响应中；发生原生 compaction 或 `/clear` 上下文轮换后，未完成 `assistant_work` 的 ID 可能滑出协调器的活跃窗口。
2. 无头 PA Worker 在单轮内重复触发被拒绝或不可用的工具审批时缺少熔断机制，且协调器提示词缺少多源冲突时中立并列汇报的约束。
3. `list_work` 未标明活跃项目是否存在已保存规则（`has_instructions`）或优先排序项目，且已有工作区的新用户在 PA 欢迎页缺少可跳过的轻量化项目接入引导。
4. 同属 `(ownerSessionId, sourceId, parentDeliveryId)` 的多个并行 Worker 中，首个成功回执会立刻唤醒协调器发起一轮完整 LLM 调用，且已被 `covered_delivery_ids` 覆盖的兄弟 `accepted` 回执仍会触发多余的第二轮调用。
5. 虽然 Pi Durable、Claude SDK、Codex 与 ACP 驱动均已实现 `threadInput.steer`，但本地驱动与 `AgentSessionRuntimeService` 中的 `headless` 门控阻断了 PA 在运行中纠偏 Worker（`steer_work`），且运行中卡片缺少连续 5 分钟无运行时活动的卡死（`stalled`）提示。
6. 当普通前台会话或其他 Worker 正在同一工作区目录执行活跃回合时，协调器在提示词与 `list_work` 中均看不到并发活跃信息。
7. `assistant_project` 仅支持覆盖说明与状态，无法按项目覆盖全局 PA 权限与工具策略。

## Proposal

在保留 L1 既有能力（`GET /pa/works`、单跳 `dispatch_work({ workspace_id })`、`/clear` 上下文轮换及各驱动 `threadInput.steer`）的前提下，按七项精准增量补齐 L2 编排能力：

1. **会话分页与独立任务面板**：为 `GET /pa/conversation` 增加向后兼容的 `limit`/`before` 游标分页（返回 `hasMore`、`nextBefore`），让 `CoordinatorConversation` 独立订阅 `/pa/works`，并在上下文轮换或 compaction 后的首次交互输入中将未完成公开任务的 `<active_work />` 事实冻结写入 `$.paReminder`。
2. **Worker 审批风暴熔断与中立冲突护栏**：在 `piToolGate` / `piCoordinatorApproval` 中按 `(sessionId, turnRef)` 统计无头 PA Worker 被拒绝或不可用的审批次数，达到 3 次后直接短路后续需审批调用并要求汇报阻塞项；在 `personal-assistant/agent.json` 中补充中立冲突汇报、`steer_work` 与单跳 `dispatch_work` 引导。
3. **项目发现优化与可跳过引导**：在 `list_work().workspaces` 中为项目补充 `has_instructions` 并优先排序活跃项目；在 PA 空白欢迎页且存在用户工作区、尚无活跃项目时提供可一键启用或跳过的项目选择卡片。
4. **交互式多 Worker 扇入合并屏障**：对 `outcome === 'success'` 的 Worker 回执，在同属 `(ownerSessionId, sourceId, parentDeliveryId)` 仍有未阻塞兄弟任务运行时最多等待 `15_000` ms（失败与 `needs_attention` 始终立即唤醒）；在 `readCoordinatorFacts` 中为就绪兄弟注入 `<sibling_result />`；协调器回执轮结束后，仅将已被实际交付（`covered_delivery_ids` / 回答声明覆盖）的兄弟 `accepted` 回执自动结算为 `consumed`。
5. **多 Harness `steer_work` 与 5 分钟卡死信号**：对底层会话支持无头纠偏的运行时（`Pi Durable`、`Claude SDK`、`ACP`、`Cursor`）放开无头模式 `threadInput.steer`，无头 `Codex` 因基线 `packages/agent-runtime-codex` 拒绝 headless steer 而如实返回 `unsupported` 以便回退到 `dispatch_work` / `cancel_work`，新增 `AgentSessionRuntimeService.steerDelivery` 与 `mcp__workspace__steer_work`，并追踪每轮最后运行时活动时间，在运行中且无待处理审批/提问满 5 分钟时于 `WorkCard` 与 `list_work` 标出 `stalled: true`。
6. **同目录并发活跃感知**：由 `AgentSessionRuntimeService` 统计同一工作区的活跃普通/Worker 回合数，在 `list_work().workspaces` 暴露 `active_turns`，并在 `$.paReminder` 中冻结注入 `<active_workspace />`，保持 KV-cache 前缀稳定。
7. **项目级策略覆盖**：为 `assistant_project` 新增可空 JSON 列 `policy_override`（`0068_pa_project_policy.sql`），在 `paSettings` 中按“项目覆盖 > 全局默认”合并，在向项目派发受支持运行时的 Worker 时传递 `permissionModeOverride`，并在 `WorkspaceProjectSettings` 中提供权限模式覆盖选择器。

## Alternatives considered

- **硬性目录写锁或自动创建 Git worktree**：自动 worktree 在未安装 `node_modules` 或缓存的仓库中容易失效，硬写锁又会误伤并发只读任务；通过 `<active_workspace />` 提醒模型仅在存在写冲突时再协调或显式请求 `new_worktree: true` 成本更低、效果更稳。
- **将多条回执共同绑定到同一个 `deliveryTurnRef`**：`verifyReceiptTx` 要求 `delivering` 回执与回合一一对应；采用 `<sibling_result />` 提示加“仅自动结算已交付兄弟回执”的方案，即使模型漏写 `covered_delivery_ids` 也不会静默丢弃任何回执。
- **进入 PA 前强制弹窗选择项目**：通用问答应保持零摩擦，因此项目引导仅在空白欢迎态出现且支持一键跳过。

## Acceptance criteria

- AC1 — `GET /pa/conversation` 支持向后兼容的 `limit` 与 `before` 分页并返回 `hasMore` 与 `nextBefore`，`CoordinatorConversation` 独立通过 `/pa/works` 渲染任务面板，且上下文轮换或 compaction 后的请求在存在未完成公开任务时冻结包含 `<active_work />` 提醒（验证：unit、renderer）
- AC2 — 无头 PA Worker 单轮内累计 3 次工具审批被拒绝或不可用后，后续需审批调用被立即短路阻断并提示汇报阻塞项，不再循环轰炸（验证：unit）
- AC3 — `list_work().workspaces` 将活跃项目排在前面并附带 `has_instructions`，且存在用户工作区但尚无活跃项目时，PA 空白欢迎页展示可跳过的项目启用引导卡（验证：unit、renderer）
- AC4 — 同属 `(ownerSessionId, sourceId, parentDeliveryId)` 的成功兄弟回执在存在未阻塞运行中兄弟时最多合并等待 15 秒，就绪时注入 `<sibling_result />`，并在协调器已交付覆盖后自动结算避免多余轮次，未覆盖或失败回执不受影响（验证：unit）
- AC5 — `mcp__workspace__steer_work` 可通过 `threadInput.steer` 向支持无头纠偏的运行中 Worker 注入中途纠偏（无头 Codex 返回 `unsupported` 供回退到 `dispatch_work`/`cancel_work`），且运行满 5 分钟无运行时活动且无待处理审批的任务在 `WorkCard` 与 `list_work` 中标示 `stalled: true`（验证：unit、renderer）
- AC6 — 同一工作区的并发活跃回合会出现在 `list_work().workspaces[].active_turns`，并在协调器输入的 `$.paReminder` 中冻结写入 `<active_workspace />`（验证：unit）
- AC7 — `assistant_project.policy_override` 可通过 `PUT /pa/projects/:workspaceId` 持久化，对项目协调器及受支持项目 Worker 覆盖共享 PA 策略，并可在 `WorkspaceProjectSettings` 中编辑（验证：unit、renderer）

## Risks

- 15 秒扇入等待会在快任务先完成而慢兄弟超过 15 秒时引入有界延迟；失败回执与 `needs_attention` 告警直接绕过等待，避免延误紧急反馈。
- 放开本地 Harness 无头模式的 `threadInput.steer` 后，必须由 `AgentSessionRuntimeService.steerDelivery` 严格校验 `(sessionId, turnRef)` 归属，防止过期纠偏误注入后续回合。
- 项目 `policy_override` 仅作用于协调器策略及受支持的 Worker 权限覆盖；协调器回执校验（`hasOtherDeliveryAuthority`）仍继续拒绝回执上的未授权权限字段。
