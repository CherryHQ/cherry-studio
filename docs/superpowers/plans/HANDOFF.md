# Personal Assistant 项目交接

**目标是让用户在一个地方交办、追问、纠正和收取成果。** Cherry 已经能在会话间通信。PA 负责在用户离开或切换项目后，仍能定位负责这件工作的会话、保存未完责任、把结果送回原入口。用户不需要自己跟踪每条会话。详见[原始方向评审](https://github.com/CherryHQ/cherry-studio/pull/28345#pullrequestreview-6393469564)和[产品答复](https://github.com/CherryHQ/cherry-studio/pull/28345#issuecomment-7841836712)。

当前唯一评审入口为 10 层实现 Stack（底层 [#31093](https://github.com/CherryHQ/cherry-studio/pull/31093) 至栈顶 [#31100](https://github.com/CherryHQ/cherry-studio/pull/31100)，对应 Spec PR [#28345](https://github.com/CherryHQ/cherry-studio/pull/28345)；旧集成栈 [#29973](https://github.com/CherryHQ/cherry-studio/pull/29973)–[#30701](https://github.com/CherryHQ/cherry-studio/pull/30701) 仅保留作历史基线追溯）。先读[三项工程职责](2026-12-16-personal-assistant-technical-design.md#pa-engineering-principles)和[M3 执行边界](2026-12-16-personal-assistant-technical-design.md#pa-agent-owned-comparison)。文件入口和引用以[方案 C](2026-12-16-personal-assistant-technical-design.md#pa-composer-files)为准，其他范围与待验项见[合并前复核](2026-12-16-personal-assistant-technical-design.md#pa-premerge-review)。下文历次集成记录保留各自的验证基线。

本轮[职责审计与 Composer 调研](2026-12-25-personal-assistant-engineering-review.md)列出三项已复现的非 M3 问题。输入框按[方案 B](2026-12-16-personal-assistant-technical-design.md#pa-agent-composer)推进，普通会话和 PA 共用 AgentComposer，保留各自的提交、配置与命令边界。

## 从哪里开始

- 原分层链顶端为 [#29019](https://github.com/CherryHQ/cherry-studio/pull/29019) 的 `codex/pa-delivery-facts`。直接基线是 [#28653](https://github.com/CherryHQ/cherry-studio/pull/28653) 的 `codex/pa-projects-entry`。交接时，21 个 Draft PR 从 [#28345](https://github.com/CherryHQ/cherry-studio/pull/28345) 逐层叠加。保留原有评审入口。累计功能以汇总 PR 为准，旧链用于追溯，避免两条路径重复合入。
- [技术方案](2026-12-16-personal-assistant-technical-design.md) 第 9–14 节记录后续决定。前八节包括历史比较与候选方案。以同分支的[中文 Spec](../../../.agents/notes/proposed/feature/2026-12-09-local-project-coordinator.zh.md#acceptance-criteria) 和 [English Spec](../../../.agents/notes/proposed/feature/2026-12-09-local-project-coordinator.md#acceptance-criteria) 核对 AC1–26。Spec 仍在 proposed 阶段。
- [路线图](2026-12-17-personal-assistant-roadmap.md)及 [M1](2026-12-17-personal-assistant-m1.md)、[M2](2026-12-17-personal-assistant-m2.md)、[M3](2026-12-17-personal-assistant-m3.md)、[M4](2026-12-17-personal-assistant-m4.md) 是分阶段计划。当前分支包括全局入口、项目协调和定时任务。原有独立 Projects 入口已退役。M4B 多目录单独规划。旧清单的勾选状态和旧 PR 描述可能落后于后续改动。

优先读同分支最新确认的决定，按 Spec 的验收条件核对用户承诺，再看源码与真实执行证据。三者不一致时记录具体差异。早期研究、历史评审或单条通过的测试都不能单独决定现行行为。

## 分阶段看完整功能

| 首次引入的层 | 当前能力与入口 | 仍需关注 |
| --- | --- | --- |
| M1 · [#28346](https://github.com/CherryHQ/cherry-studio/pull/28346) 至 [#28432](https://github.com/CherryHQ/cherry-studio/pull/28432) | [固定总管与受管会话](../../../src/main/data/services/PersonalAssistantService.ts)、[输入仲裁](../../../src/main/ai/agentSession/CoordinatorService.ts)、[派工与续改](../../../src/main/ai/agentSession/coordinatorDispatch.ts)、附件、公开结果、全局入口 | 区分已受理、已执行、已汇报、已向用户交付。核对多输入、忙时追问、撤权与跨重启去重。 |
| M2 · [#28433](https://github.com/CherryHQ/cherry-studio/pull/28433) 至 [#28453](https://github.com/CherryHQ/cherry-studio/pull/28453) | [项目归属](../../../src/main/ai/agentSession/coordinatorProjects.ts)、[按需项目委派](../../../src/main/ai/agentSession/coordinatorAssignments.ts)、[上行汇报](../../../src/main/ai/agentSession/coordinatorReply.ts)、工作树、暂停与恢复 | 首次项目接手、并发终报、分支变更、未知外部结果与修复失效绑定。 |
| M3 · [#28457](https://github.com/CherryHQ/cherry-studio/pull/28457) 至 [#28504](https://github.com/CherryHQ/cherry-studio/pull/28504) | [计划](../../../src/main/ai/agents/paSchedulePlans.ts)、[运行登记](../../../src/main/ai/agents/paScheduleRuns.ts)、[结算](../../../src/main/ai/agents/paScheduleSettlement.ts)、[知情](../../../src/main/ai/agents/paScheduleAwareness.ts)和管理 | 在集成版本用自然到期验证静默、条件变化、读取失败、跨周末暂停、重启和唯一交付。 |
| 跨阶段修正 · [#28506](https://github.com/CherryHQ/cherry-studio/pull/28506)、[#28534](https://github.com/CherryHQ/cherry-studio/pull/28534)、[#28546](https://github.com/CherryHQ/cherry-studio/pull/28546)、[#28547](https://github.com/CherryHQ/cherry-studio/pull/28547) | 错参在审批前返回、跨轮终局防重、Job 交接恢复、显式下一轮及附件隔离 | 回归时覆盖普通 Session、后台路径及改口期间的副作用。 |
| M4A · [#28653](https://github.com/CherryHQ/cherry-studio/pull/28653) | 原独立 Projects 入口与顶栏项目范围选择器已移除，工作列表、工作详情、计划与共享助理设置统一收敛在[个人助理页](../../../src/renderer/pages/personalAssistant/PersonalAssistantPage.tsx)右侧工作台内，保留主进程按需项目协调与恢复能力 | 原身份可核验时支持恢复软删除的主会话，其他情形提供诊断和备份入口。多资料目录归 M4B。 |
| 整合 · [#29019](https://github.com/CherryHQ/cherry-studio/pull/29019) | 共同模型、批量委派、事件、稳定 ID、原生历史投影、Worker 交互与共享 UI 横跨前面各层 | 以顶层最终代码复核。比如 `a1103160b7` 曾让派工成功强制结束回合，后续已经改为自然收尾。 |

## 一次交办怎样走完

1. **确定原入口。** 全局与每个项目各有固定主会话。一个项目以一个 Workspace 为基础，未指定目录可使用托管工作目录。每次执行只有一个实际工作位置。工作归属、这次委派的请求者和最终用户入口分别记录。切换标签页不会改变收件人。
2. **按会话选择下一条输入。** [共享事件](../../../src/main/ai/agentSession/coordinatorEvents.ts)在持久记录提交后发出引用。[投递服务](../../../src/main/ai/agentSession/AgentSessionDeliveryService.ts)重新查事实与资格。[排序](../../../src/main/ai/agentSession/coordinatorScheduler.ts)只比较同一目标尚可选的输入。P0 用户优先，其余按首次就绪时间加等待参数排序，用户工作回执 5 秒、计划及计划回执 30 秒，平局按入队顺序。这两个数用于比较，不需要等满。持续 P0 下不承诺后台最大等待时长。
3. **明确谁接着做。** 总管能直接答、续接已知工作、批量交给 Session，或请项目总管持续协调。一个可独立验收的周报通常由一个 Worker 负责，内部是否使用 Subagent 交给它判断。多个不相干成果可分开。同一总管的忙时追加仍由它处理，遵守 Pi Steer 与显式 Follow-up。跨会话仍是独立投递。
4. **保留上下文和责任。** 工具通过 `input_id` 消歧，工作修改携带 `work_id` 与观察到的 `expected_revision`，多项上行责任用 `assignment_id` 定位。附件标签只在对应输入下选择。需补前情时用 `list_work`、[受权的会话查询](../../../src/main/ai/mcp/servers/coordinatorHistoryTools.ts)或 Pi 的 `vcc_recall`。实际操作仍核验分支、目标、修订和授权。
5. **分开结算。** 批量 `items` 允许部分受理。中断后按原请求和 `list_work` 的实际项号核对。总管根据最新指令决定等待、分开发或汇总。文本通过 `covered_delivery_ids` 标明同一请求的成功结果，文件按选中的派工和文件 ID 核验。只在 Pi 提交后确认覆盖范围。已受理的子项和待处理的回执仍保护父委派，详见[交付边界](2026-12-16-personal-assistant-technical-design.md#pa-result-coverage)。
6. **回复与控制。** 业务结果自动回到请求者。项目例行进度保留在工作详情，只有显式求助才请求上级立即处理。见[回传与唤醒](2026-12-16-personal-assistant-technical-design.md#pa-recursive-return)。Worker 提问卡、工具审批沿原委派找到可处理它的入口，决定回原调用。工具受理、普通正文、内部回执都不能冒充正式答复。公开消息来自已确认的声明，仅在直接用户输入缺少公开回应且没有受理过委派时允许补答一次。来源消息的 `paCorrected` 表示领取机会，不能证明补答成功。回执不触发强制补答。对外操作结果未知时先核实，不能因一句“先等等”就承诺拦截成功或自动重发。

## 已确认的行为

| 主题 | 后续修改需要守住的约束 |
| --- | --- |
| 总管 | 全局与项目各有固定主会话，每个总管只有一个活跃循环，共享总管模型配置。[内置 PA](../../../resources/builtin-agents/personal-assistant/agent.json) 在 Cherry Assistant 通用能力上增量配置，新建默认 Auto。沿用现有记忆、权限和 Pi Durable。普通会话保留原入口及配置，PA 管理的内部会话不额外开放。 |
| 委派 | [工具契约](2026-12-16-personal-assistant-technical-design.md#pa-id-contract) 使用稳定 ID。可直派、续接、批量派工，按需请项目总管协调。原始输入由全局交给项目总管，Worker 收到任务指令和所选附件。Main 校验来源、版本与权限。没有手动关联或原文逐字匹配。 |
| 回合与结果 | 受理结果随工具返回，不额外唤醒。总管[自然结束回合](2026-12-16-personal-assistant-technical-design.md#pa-dispatch-release)，能继续回答同轮问题或安排第二项。下级主动汇报，上级按需查询。上行用 `reply`，公开文本用 `send_to_user`，交互视图用 `render_ui`，文件用 `report_artifacts`。普通正文只可作为符合条件的临时进度。 |
| 用户参与 | 已授权的内部派工不另行审批。真实工具操作遵循 Cherry 原有策略。总管通过公开消息澄清。符合条件的 Pi Worker 提问和审批由 [Main](../../../src/main/ai/toolApproval/ToolApprovalRegistry.ts) 路由到原发起入口，用户在[对话卡片](../../../src/renderer/pages/personalAssistant/PersonalAssistantApprovals.tsx)上响应，答案直回原调用。中间总管无需推理。 |
| 提示词和事件 | 固定英文 SP、增量英文 SR，回复使用用户语言。保留历史 SR 的位置和内容，同配置下不按当前事件动态删改工具集。模型判断语义，工程校验事实。沿用[现有调度与投递](2026-12-16-personal-assistant-technical-design.md#pa-m3-review)，状态可查、下轮提示、唤醒检查与真正发起协调各有不同语义。仅显式观察计划保留必要比较。 |
| 数据 | 未发布的 PA 中间迁移（含已退役的 `assistant_link`、`assistant_publication` 及 `$.paHistorical` 过渡代码）已合并收敛为单条 [0067_personal_assistant.sql](../../../migrations/sqlite-drizzle/0067_personal_assistant.sql)。[声明投影](../../../src/main/data/services/assistantDeclarations.ts) 复用源消息和已确认工具结果。旧服务名仍在，勿据此推断存在独立发布表。升级验证见[已有会话](../../../src/main/data/services/__tests__/PersonalAssistantService.test.ts)、[已有工作区](../../../src/main/ai/agentSession/__tests__/coordinatorProjects.test.ts)及[受管计划运行](../../../src/main/ai/agents/__tests__/paScheduleRuns.test.ts)。 |

### 已确认的设计取舍

- **总管和模型。** [协调模型](../../../src/main/data/services/coordinatorModel.ts)统一配置，聊天默认模型独立。[工作详情](../../../src/renderer/pages/personalAssistant/WorkModelPanel.tsx)可调整支持的直派私有 Pi 会话后续模型，当前运行不重启。普通会话沿用原配置，外部运行时管理的模型与项目转派子项在此只读。无须复制 Cherry Assistant 的私人会话或授权。
- **只有一个用户输入负责人。** 固定双 Agent 和忙时自动 Query Fork 都引入连续输入的归属、状态同步及交接竞态。当前按需委派，保留原生 Subagent 能力，不另建全局 Goal 台账。派工后自然收尾，混合请求先回答即时问题，再完成委派。一条输入的最终答复和当前用户委派的成功终报可带 `end_turn: true`。只有单个工具成功交付时才通过 Pi 结束回合。排队输入继续由 Pi 处理。见[收尾对照](2026-12-16-personal-assistant-technical-design.md#pa-round-release-review)。
- **历史和能力。** [历史 SR](../../../src/main/ai/runtime/piDurable/coordinatorReminderHooks.ts)保留当时已提交的内容，事实变化增量追加。避免每轮改写前缀或按事件删工具。显式配置、压缩和现有 Tool Search 的变化单独统计。全局可发起项目委派，项目总管不再横向递归。不要靠匹配用户字符串决定意图、路由或权限。
- **附件。** 复用会话运行时的内容处理。PA 只处理[选择、跨会话交接与访问](../../../src/main/ai/messages/coordinatorAttachments.ts)。上传快照、项目路径、获准的原件与成果文件各有生命周期。读取一个授权附件不等于访问整个目录。只有明确保存到工作目录才成为项目文件。
- **计划。** 归属、执行、知情和交付各自独立。Job 负责可靠登记和交接，运行结束再结算。自然到期按计划、修订与预定时点防重。`lookup` 供查询，`next_turn` 在下轮知情，`wake` 立即重查队列，无实质工作就不触发额外推理。需要模型协调时使用 `coordinate`。普通路径可直接按授权读取。显式 `observeOnCreate` 只请求首次只读检查，比较依据和通知判断归执行 Agent。
- **已做与可扩展。** [总管 cron](../../../src/main/ai/mcp/servers/coordinatorTools.ts)通过 `runs` 查询状态、交付和原因码。工作挂载计划由接收报告的总管知情，执行会话只获取本次任务所需材料。[计划编辑](../../../src/main/ai/agents/paScheduleManagement.ts)支持指令、条件、交付、时间及其时区。更改执行者、归属或材料，增加计划卡的明细、任意文件自动唤醒以及新渠道都要单独判断需求。

<a id="pa-integration-plan"></a>

## 主线集成与开发顺序

**第二次集成。** `integration/pa-main` 在 `8f5047f36c` 上合入主线 `6a83bf5894`。沿用上游消息框架、启动台和任务时间格式，保留 PA 的公开投影、重试诊断和工作树回滚保护。默认委派仍使用 Cherry Assistant。普通会话按会话覆盖和智能体默认值检查模型，外部运行时仍自行管理。

**首次集成（`09bc91edae`）。** 两级总管的[共享配置](2026-12-16-personal-assistant-technical-design.md#pa-shared-settings)和[固定主会话恢复](2026-12-16-personal-assistant-technical-design.md#pa-fixed-session-recovery)已接入。PA 保持桌面一级入口，Extensions 管理可选能力。原有 PR 仍指向此前的开发链。

独立分支 `integration/pa-main` 在 PA `fbae5d7e0f` 上合入 [main `f302386e44`](https://github.com/CherryHQ/cherry-studio/commit/f302386e440ba0d44f4ca117e60cf3908ac39988)，共同祖先为 `c80cb33b71`。实际合并涉及 74 个冲突文件，包含生成文件和已废弃的包。保留原 PR 链及评审记录。主线前移时重跑预演，分别记录 PA、主线和集成提交。

### 1. 先确认集成前的基线

原 PA 提交上，五个服务与恢复测试文件通过 89/90，Pi 原生上下文连续性定向测试通过 7/7。[恢复用例](../../../src/main/ai/agentSession/__tests__/recoverCoordinatorInput.test.ts#L62)没有启用测试提供商。[模型选择](../../../src/main/data/services/coordinatorModel.ts#L20-L27)按现有规则拒绝它，导致恢复已完成输入后下一条用户消息无法启动。本地提交 `5e07c9b60c` 启用测试提供商，保留禁用提供商时的拒绝用例和生产校验。合并前按下列命令验证，服务测试 90/90、原生定向测试 7/7，旧输入没有重放，下一条输入只启动一次。

```sh
CHERRY_RELEASE_JS_ONLY=true pnpm test:main src/main/data/services/__tests__/PersonalAssistantService.test.ts src/main/ai/agentSession/__tests__/{coordinatorProjects,recoverCoordinatorInput,coordinatorAdmission,coordinatorRecovery}.test.ts --no-cache
CHERRY_RELEASE_JS_ONLY=true pnpm test:main src/main/ai/runtime/piDurable/PiDurableRuntimeConnection.native.test.ts -t 'continues from product history after losing the native|does not detach or rebuild a healthy durable context' --no-cache
```

### 2. 按模块并行接入主线

| 负责范围 | 接入方式 | 合流前验证 |
| --- | --- | --- |
| 数据与迁移 | 主线已占用至 `0066`。PA 未发布迁移已合并收敛为单条 [0067_personal_assistant.sql](../../../migrations/sqlite-drizzle/0067_personal_assistant.sql)，仅保留净表与列，移除 `assistant_link`、`assistant_publication` 及 `$.paHistorical` 过渡逻辑 | 空库和带数据的主线库分别验证。核对绑定、工作区、已有会话与计划运行记录及外键完整性，不改用户库 |
| Pi、审批与工具 | 沿用 [Main 审批](https://github.com/CherryHQ/cherry-studio/pull/29029)，不恢复 `agent-behavior`。按 [Extensions](https://github.com/CherryHQ/cherry-studio/pull/28717) 注册能力，核对工具名、角色、SP 与 SR，避免重复注册 | 普通会话行为不变。内部派工免审批。工作会话的提问和真实工具审批仅出现在原入口，拒绝、撤权和过期响应均生效 |
| 会话与定时交付 | 复用 [后台 Bash 完成后续接原会话](https://github.com/CherryHQ/cherry-studio/pull/29631)、Delivery 和 JobManager。比对 [独立修复](https://github.com/CherryHQ/cherry-studio/pull/29693) 与分支兼容提交 `fa08f1b411`，上游覆盖同一行为后再移除重复部分 | 冷启动、重复事件和乱序回报下，已完成操作不重做，定时触发只结算一次。静默计划不唤醒无关会话 |
| 消息与桌面 UI | 在普通 Session 组件上保留 PA 增量，核对新旧工具结果中 `send_to_user` 和 `report_artifacts` 的数据、顺序与历史兼容性 | 普通会话、全局与项目入口对照。文本、文件和 GenUI 按原顺序出现，问题和审批在消息流内独立响应，不抢输入焦点 |

每个共享文件由一人合入。迁移、偏好、路由和文档索引按主线工具生成。合流后用同一构建从桌面发起一次带附件的交办，先直派 Worker，再经项目总管转派。两条路径都要能追问、处理工具请求、收到一次结果，重启后能查回原记录。失败时先对照原 PA 和主线基线，定位在哪个环节发生变化。

**迁移验证。** 主线 `0000–0066` 保持原样，PA 未发布迁移已合并为单条 `0067_personal_assistant.sql`。空库和带数据的主线库可以升级。使用旧 PA 分叉迁移日志的开发库不能直接打开，隔离验证中会因表已存在而回滚。使用新的隔离资料库验收，保留旧分支和原资料库，勿手工改写迁移日志。

### 3. 两项新增能力与验证

- **配置共享（AC8）。** 模型已有共享来源。设置入口和安装工具统一读写全局 PA 的外部 MCP、技能选择、禁用工具和默认权限模式。执行仍使用实际总管身份，沿用受管保护和当前授权。覆盖先开项目、后改设置、新旧连接、撤权及重启。项目记忆、本地技能、普通会话和 Worker 各自独立。
- **固定主会话恢复（AC7）。** 普通续聊复用 Pi 的原生上下文重建。受管绑定异常时只阻塞受影响范围。全局和项目入口共用原身份核验，无法核实时展示诊断与兼容备份入口，说明恢复范围。覆盖软删除、记录缺失、归属冲突和执行结果未知。不得自动换主会话或重放状态未知的操作。

### 4. 集成验收与范围

本轮在 macOS 独立资料库用本地脚本模型完成 19 项 Electron 验收。三组入口分别覆盖[全局会话、审批与重启](../../../tests/e2e/smoke/personalAssistant.test.ts)、[项目、工作树及配置共享](../../../tests/e2e/smoke/personalAssistantProjects.test.ts)和[定时任务](../../../tests/e2e/smoke/personalAssistantSchedules.test.ts)。工作树用例显式启用 VCS 插件。共享设置用例保留原项目的会话 ID，重启前后均实际调用本地 MCP。服务测试与渲染测试另行验证原会话软删除、归属变化和备份提示，未在桌面资料库中制造损坏或执行整库还原。

```sh
pnpm playwright test tests/e2e/smoke/personalAssistant.test.ts tests/e2e/smoke/personalAssistantProjects.test.ts tests/e2e/smoke/personalAssistantSchedules.test.ts --workers=1
```

**发布前继续验证。**

按双语 Spec 核对 AC1–26。桌面回归包含证据冲突、忙时改口、跨项目接手、多窗口响应、两次压缩后重启、前缀和撤权。真实模型用 DeepSeek 验证批量派工、按需递归、历史回查和自然收尾，单独记录供应商缓存统计。分别保留工具受理、执行、最终用户可见结果和防重复证据。发布前同步底层提案、PR 描述、CI 和跨平台结果。

按[Workspace 与按需项目配置](2026-12-16-personal-assistant-technical-design.md#pa-workspace-lifecycle)推进。Work 负责工作区管理，全局 PA 只使用一份系统工作区，不提供选址或改绑。项目配置按需创建。删除复用 Work 的确认与取消流程，按归属清理 PA 记录，归档仍可恢复。上轮发现无项目配置的已完成 Worker 也能阻止删除，验收必须对照复用已有会话与新建 Worker 两条路径。对话式项目管理、M4B 多目录和新增交付渠道单独排期，不阻塞主线集成。不引入 PA 总停用开关、自动轮换主会话或第二份权限与记忆系统。

### 其他上游跟踪项

| 领域 | 集成时保护什么 |
| --- | --- |
| 计划与会话 | 已有 [运行审计](https://github.com/CherryHQ/cherry-studio/pull/27956)、[交付](https://github.com/CherryHQ/cherry-studio/pull/27961)和[会话关系](https://github.com/CherryHQ/cherry-studio/pull/28234)。确保有且仅有一次报告。跨会话 Steer [#24545](https://github.com/CherryHQ/cherry-studio/pull/24545) 和会话统一 [#27166](https://github.com/CherryHQ/cherry-studio/pull/27166) 单独跟进。 |
| 记忆和目录 | [共享记忆提案](https://github.com/CherryHQ/cherry-studio/pull/23035)与实现分开核对。先用现有机制。M4B 单独推进，不以某个 PR 合并为前提。跟踪 [#21520](https://github.com/CherryHQ/cherry-studio/pull/21520) 与 [#28727](https://github.com/CherryHQ/cherry-studio/pull/28727)，附加资料目录要能撤权，仍只用一个执行目录。 |

## 当前 UI 边界

**工作区回归。** [项目测试](../../../tests/e2e/smoke/projects.test.ts)覆盖从 Work 保存首条指令、跨窗改名、暂停和恢复、首次项目计划、按需派发、删除确认与重启。直派到普通工作区不建立项目配置。删除后用户可打开全局已交付的文件，不能向已删除的执行会话追发。归档保留原绑定，删除不会将项目计划改投全局。

**上轮桌面回归。** 基于 `8de91eab05` 和本轮测试修订，在 macOS 的隔离 Electron 上使用本地脚本模型验证了 [10 项项目委派与设置](../../../tests/e2e/smoke/personalAssistantProjects.test.ts)、[7 项项目归属与恢复](../../../tests/e2e/smoke/projects.test.ts)和[4 项计划行为](../../../tests/e2e/smoke/personalAssistantSchedules.test.ts)。旧用例会等待已移除的启动台 Projects 或 Project scope。新版经 Work 创建工作区并改名，经全局 PA 交办。部分用例通过 IPC 或 DataApi 准备项目配置、动态文件来源或变更项目状态。没有验证尚未接入的自动创建或项目管理 UI。

| 路径 | 现有实现 |
| --- | --- |
| 普通 Agent Session | [AgentChatMain](../../../src/renderer/pages/agents/AgentChatMain.tsx) → [AgentSessionMessages](../../../src/renderer/pages/agents/components/AgentSessionMessages.tsx) → [消息适配器](../../../src/renderer/pages/agents/messages/agentMessageListAdapter.tsx) 与 [MessageList](../../../src/renderer/components/chat/messages/MessageList.tsx) → [MessageGroup](../../../src/renderer/components/chat/messages/list/MessageGroup.tsx) → [MessageFrame](../../../src/renderer/components/chat/messages/frame/MessageFrame.tsx)。输入经 [AgentComposerSlot](../../../src/renderer/pages/agents/AgentComposerSlot.tsx)。 |
| PA 全局对话 | [CoordinatorConversation](../../../src/renderer/pages/personalAssistant/CoordinatorConversation.tsx) 通过 [PersonalAssistantComposer](../../../src/renderer/pages/personalAssistant/PersonalAssistantComposer.tsx) 直接使用 [AgentComposer](../../../src/renderer/components/composer/variants/AgentComposer.tsx)。[CoordinatorTimeline](../../../src/renderer/pages/personalAssistant/CoordinatorTimeline.tsx) 管理公开答复、工作和待处理请求的混排。 |
| 消息行方案 C、输入框方案 B | 共用普通 Session 的输入控件（[AgentComposer](../../../src/renderer/components/composer/variants/AgentComposer.tsx)），公开内容、工作续接与总管发送由 PA 提供。 |

分组、历史模型、公开操作和三入口对照要求见[对话界面方案 C](2026-12-16-personal-assistant-technical-design.md#pa-worker-questions)。交接快照中的早期截图只能作为改造前基线。

**保留的数据边界。** PA 使用 [公开投影](../../../src/main/data/services/AssistantPublicationService.ts) 和 PA 的发送、作答及审批接口。受管会话的原始记录继续遵循[会话可见性](../../../src/main/data/services/__tests__/AgentSessionVisibility.test.ts)。工作卡、问题和审批随对话滚动。多个请求默认展开、各自折叠、保留草稿、不抢焦点。底部输入只发给当前总管，失效请求不能复用。

## 历史交接核验

代码基准为 `25b3dde9bf`。从 `a9a2d71116` 起依次核对总管能力、稳定 ID、历史投影、Worker 交互和 Session UI 五组改动。macOS 上定向测试通过 1,967 项 Main、407 项 Renderer、40 项 Pi Durable。另有一项 Windows 专用 PowerShell 用例按平台跳过。隔离 Electron 开发构建使用本机脚本模型，11 项通过。迁移一致性、Node、Web 和 E2E 类型检查通过。未运行完整 CI、真实供应商或其他操作系统。

### 对话界面的回归场景

1. 用同一开发构建、同一窗口宽度、主题、用户输入和脚本回答并排看普通 Session、全局 PA、项目 PA。记录消息身份、正文、可用操作、输入和附件。上次 1440 × 900 比较中，改造后 PA 与普通 Session 输入框上沿均为 787 px，普通 Session 另有侧栏。只看输入框位置无法证明消息行复用。
2. 通过[桌面场景](../../../tests/e2e/smoke/personalAssistant.test.ts)复测两个 Worker 提问和一次审批并发、跨窗口响应、离屏与回底、焦点和草稿、文本与 GenUI 顺序、重启恢复。复测[项目续接](../../../tests/e2e/smoke/personalAssistantProjects.test.ts)与普通 Session。回底截图在点击前后分别采集，并校验实际滚动位置。
3. 分开记录脚本模型与真实供应商的结果。当前只证明定向场景。极长历史仍需量化，列表虚拟化未解决全量取回。真实模型的批量派工、按需递归、历史回查、自然收尾以及供应商缓存命中率仍需独立验证。固定主会话失效时阻塞相关派工，不自动替换。该历史版本尚未接入原身份核验和备份入口，现状见[已确认的恢复边界](2026-12-16-personal-assistant-technical-design.md#pa-fixed-session-recovery)。
