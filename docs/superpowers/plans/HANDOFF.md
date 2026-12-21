# Personal Assistant 项目交接

**目标是让用户在一个地方交办、追问、纠正和收取成果。** Cherry 已经能在会话间通信。PA 负责在用户离开或切换项目后，仍能定位负责这件工作的会话、保存未完责任、把结果送回原入口。用户不需要自己跟踪每条会话。详见[原始方向评审](https://github.com/CherryHQ/cherry-studio/pull/28345#pullrequestreview-6393469564)和[产品答复](https://github.com/CherryHQ/cherry-studio/pull/28345#issuecomment-7841836712)。

这份交接覆盖整组变更。实现快照为 `25b3dde9bf`，首次交接为 `22c78421da`。**首要集成风险是迁移链和审批宿主。** 产品上仍需核实最终交付、故障恢复及普通 Session 的可见交互。下文将当前实现、待验收行为、扩展选项分开。

## 从哪里开始

- 代码在 [#29019](https://github.com/CherryHQ/cherry-studio/pull/29019) 的 `codex/pa-delivery-facts`。直接基线是 [#28653](https://github.com/CherryHQ/cherry-studio/pull/28653) 的 `codex/pa-projects-entry`。交接时，21 个 Draft PR 从 [#28345](https://github.com/CherryHQ/cherry-studio/pull/28345) 逐层叠加。保留原有评审入口。核对累计功能要读顶层分支，查看本层差异要用直接基线。
- [技术方案](2026-12-16-personal-assistant-technical-design.md) 第 9–11 节记录后续决定。前八节包括历史比较与候选方案。以同分支的[中文 Spec](../../../.agents/notes/proposed/feature/2026-12-09-local-project-coordinator.zh.md#acceptance-criteria) 和 [English Spec](../../../.agents/notes/proposed/feature/2026-12-09-local-project-coordinator.md#acceptance-criteria) 核对 AC1–26。Spec 仍在 proposed 阶段。
- [路线图](2026-12-17-personal-assistant-roadmap.md)及 [M1](2026-12-17-personal-assistant-m1.md)、[M2](2026-12-17-personal-assistant-m2.md)、[M3](2026-12-17-personal-assistant-m3.md)、[M4](2026-12-17-personal-assistant-m4.md) 是分阶段计划。当前分支包括全局入口、项目协调、定时任务与 M4A 的 Projects 入口。M4B 多目录单独规划。旧清单的勾选状态和旧 PR 描述可能落后于后续改动。

优先读同分支最新确认的决定，按 Spec 的验收条件核对用户承诺，再看源码与真实执行证据。三者不一致时记录具体差异。早期研究、历史评审或单条通过的测试都不能单独决定现行行为。

## 分阶段看完整功能

| 首次引入的层 | 当前能力与入口 | 仍需关注 |
| --- | --- | --- |
| M1 · [#28346](https://github.com/CherryHQ/cherry-studio/pull/28346) 至 [#28432](https://github.com/CherryHQ/cherry-studio/pull/28432) | [固定总管与受管会话](../../../src/main/data/services/PersonalAssistantService.ts)、[输入仲裁](../../../src/main/ai/agentSession/CoordinatorService.ts)、[派工与续改](../../../src/main/ai/agentSession/coordinatorDispatch.ts)、附件、公开结果、全局入口 | 区分已受理、已执行、已汇报、已向用户交付。核对多输入、忙时追问、撤权与跨重启去重。 |
| M2 · [#28433](https://github.com/CherryHQ/cherry-studio/pull/28433) 至 [#28453](https://github.com/CherryHQ/cherry-studio/pull/28453) | [项目归属](../../../src/main/ai/agentSession/coordinatorProjects.ts)、[按需项目委派](../../../src/main/ai/agentSession/coordinatorAssignments.ts)、[上行汇报](../../../src/main/ai/agentSession/coordinatorReply.ts)、工作树、暂停与恢复 | 首次项目接手、并发终报、分支变更、未知外部结果与修复失效绑定。 |
| M3 · [#28457](https://github.com/CherryHQ/cherry-studio/pull/28457) 至 [#28504](https://github.com/CherryHQ/cherry-studio/pull/28504) | [计划](../../../src/main/ai/agents/paSchedulePlans.ts)、[运行登记](../../../src/main/ai/agents/paScheduleRuns.ts)、[结算](../../../src/main/ai/agents/paScheduleSettlement.ts)、[知情](../../../src/main/ai/agents/paScheduleAwareness.ts)和管理 | 在集成版本用自然到期验证静默、条件变化、读取失败、跨周末暂停、重启和唯一交付。 |
| 跨阶段修正 · [#28506](https://github.com/CherryHQ/cherry-studio/pull/28506)、[#28534](https://github.com/CherryHQ/cherry-studio/pull/28534)、[#28546](https://github.com/CherryHQ/cherry-studio/pull/28546)、[#28547](https://github.com/CherryHQ/cherry-studio/pull/28547) | 错参在审批前返回、跨轮终局防重、Job 交接恢复、显式下一轮及附件隔离 | 回归时覆盖普通 Session、后台路径及改口期间的副作用。 |
| M4A · [#28653](https://github.com/CherryHQ/cherry-studio/pull/28653) | [Projects](../../../src/renderer/pages/personalAssistant/ProjectsPage.tsx) 打开固定项目主会话，与全局入口共用对话，支持概览、深链和工作续接 | 失效绑定已有阻断，缺少用户能完成的修复流程。多资料目录归 M4B。 |
| 整合 · [#29019](https://github.com/CherryHQ/cherry-studio/pull/29019) | 共同模型、批量委派、事件、稳定 ID、原生历史投影、Worker 交互与共享 UI 横跨前面各层 | 以顶层最终代码复核。比如 `a1103160b7` 曾让派工成功强制结束回合，后续已经改为自然收尾。 |

## 一次交办怎样走完

1. **确定原入口。** 全局与每个项目各有固定主会话。一个项目以一个 Workspace 为基础，未指定目录可使用托管工作目录。每次执行只有一个实际工作位置。工作归属、这次委派的请求者和最终用户入口分别记录。切换标签页不会改变收件人。
2. **按会话选择下一条输入。** [共享事件](../../../src/main/ai/agentSession/coordinatorEvents.ts)在持久记录提交后发出引用。[投递服务](../../../src/main/ai/agentSession/AgentSessionDeliveryService.ts)重新查事实与资格。[排序](../../../src/main/ai/agentSession/coordinatorScheduler.ts)只比较同一目标尚可选的输入。P0 用户优先，其余按首次就绪时间加等待参数排序，用户工作回执 5 秒、计划及计划回执 30 秒，平局按入队顺序。这两个数用于比较，不需要等满。持续 P0 下不承诺后台最大等待时长。
3. **明确谁接着做。** 总管能直接答、续接已知工作、批量交给 Session，或请项目总管持续协调。一个可独立验收的周报通常由一个 Worker 负责，内部是否使用 Subagent 交给它判断。多个不相干成果可分开。同一总管的忙时追加仍由它处理，遵守 Pi Steer 与显式 Follow-up。跨会话仍是独立投递。
4. **保留上下文和责任。** 工具通过 `input_id` 消歧，工作修改携带 `work_id` 与观察到的 `expected_revision`，多项上行责任用 `assignment_id` 定位。附件标签只在对应输入下选择。需补前情时用 `list_work`、[受权的会话查询](../../../src/main/ai/mcp/servers/coordinatorHistoryTools.ts)或 Pi 的 `vcc_recall`。实际操作仍核验分支、目标、修订和授权。
5. **分开结算。** 批量 `items` 允许部分受理。只有显式承诺合交才使用 `group.items`。现有实现仍保存对应的 `jointItems`，用于中断后找回未发项。部分失败要能说明，不将“所有子项都成功”设为普遍交付条件。项目总管可报进度或一次终局。模型回合结束、投递消费和用户收到结果应分别举证。
6. **回复与控制。** 业务结果回到请求者。Worker 提问卡、工具审批沿原委派找到可处理它的入口，决定回原调用。工具受理、普通正文、内部回执都不能冒充正式答复。公开消息来自已确认的声明，来源消息的 `paCorrected` 只允许领取一次补答，不能证明补答已成功。对外操作结果未知时先核实，不能因一句“先等等”就承诺拦截成功或自动重发。

## 已确认的行为

| 主题 | 后续修改需要守住的约束 |
| --- | --- |
| 总管 | 全局与项目各有固定主会话，每个总管只有一个活跃循环，共享总管模型配置。[内置 PA](../../../resources/builtin-agents/personal-assistant/agent.json) 在 Cherry Assistant 通用能力上增量配置，新建默认 Auto。沿用现有记忆、权限和 Pi Durable。普通会话保留原入口及配置，PA 管理的内部会话不额外开放。 |
| 委派 | [工具契约](2026-12-16-personal-assistant-technical-design.md#pa-id-contract) 使用稳定 ID。可直派、续接、批量派工，按需请项目总管协调。原始输入由全局交给项目总管，Worker 收到任务指令和所选附件。Main 校验来源、版本与权限。没有手动关联或原文逐字匹配。 |
| 回合与结果 | 受理结果随工具返回，不额外唤醒。总管[自然结束回合](2026-12-16-personal-assistant-technical-design.md#pa-dispatch-release)，能继续回答同轮问题或安排第二项。下级主动汇报，上级按需查询。上行用 `reply`，公开文本用 `send_to_user`，交互视图用 `render_ui`，文件用 `report_artifacts`。普通正文只可作为符合条件的临时进度。 |
| 用户参与 | 已授权的内部派工不另行审批。真实工具操作遵循 Cherry 原有策略。总管通过公开消息澄清。符合条件的 Pi Worker 提问和审批由 [Main](../../../src/main/ai/toolApproval/ToolApprovalRegistry.ts) 路由到原发起入口，用户在[对话卡片](../../../src/renderer/pages/personalAssistant/PersonalAssistantApprovals.tsx)上响应，答案直回原调用。中间总管无需推理。 |
| 提示词和事件 | 固定英文 SP、增量英文 SR，回复使用用户语言。保留历史 SR 的位置和内容，同配置下不按当前事件动态删改工具集。模型判断语义，工程校验事实。沿用[现有调度与投递](2026-12-16-personal-assistant-technical-design.md#pa-m3-review)，状态可查、下轮提示、唤醒检查与真正发起协调各有不同语义。仅显式观察计划保留必要比较。 |
| 数据 | 0071 退役手动关联，0072 迁回历史、纠正标记和计划通知，0073 删除 `assistant_publication` 表。[声明投影](../../../src/main/data/services/assistantDeclarations.ts) 复用源消息和已确认工具结果。旧服务名仍在，勿据此推断存在独立发布表。升级验证见[已有会话](../../../src/main/data/db/__tests__/personalAssistantSessionMigration.test.ts)及[历史回填](../../../src/main/ai/agentSession/__tests__/coordinatorProjects.test.ts)。 |

### 影响下一步设计的取舍

- **总管和模型。** [协调模型](../../../src/main/data/services/coordinatorModel.ts)统一配置，聊天默认模型独立。[工作详情](../../../src/renderer/pages/personalAssistant/WorkModelPanel.tsx)可调整支持的直派私有 Pi 会话后续模型，当前运行不重启。普通会话沿用原配置，外部运行时管理的模型与项目转派子项在此只读。无须复制 Cherry Assistant 的私人会话或授权。
- **只有一个用户输入负责人。** 固定双 Agent 和忙时自动 Query Fork 都引入连续输入的归属、状态同步及交接竞态。当前按需委派，保留原生 Subagent 能力，不另建全局 Goal 台账。总管自然收尾允许继续回答同一条消息中的即时问题，代价是纯派工可能多一次推理。见[收尾对照](2026-12-16-personal-assistant-technical-design.md#pa-round-release-review)。
- **历史和能力。** [历史 SR](../../../src/main/ai/runtime/piDurable/coordinatorReminderHooks.ts)保留当时已提交的内容，事实变化增量追加。避免每轮改写前缀或按事件删工具。显式配置、压缩和现有 Tool Search 的变化单独统计。全局可发起项目委派，项目总管不再横向递归。不要靠匹配用户字符串决定意图、路由或权限。
- **附件。** 复用会话运行时的内容处理。PA 只处理[选择、跨会话交接与访问](../../../src/main/ai/messages/coordinatorAttachments.ts)。上传快照、项目路径、获准的原件与成果文件各有生命周期。读取一个授权附件不等于访问整个目录。只有明确保存到工作目录才成为项目文件。
- **计划。** 归属、执行、知情和交付各自独立。Job 负责可靠登记和交接，运行结束再结算。自然到期按计划、修订与预定时点防重。`lookup` 供查询，`next_turn` 在下轮知情，`wake` 立即重查队列，无实质工作就不触发额外推理。需要模型协调时使用 `coordinate`。普通路径可直接按授权读取。显式 `observeOnCreate` 仍保留只读初始化与可比较的上次成功结果。
- **已做与可扩展。** [运行查询](../../../src/main/ai/runtime/piDurable/paScheduleStatusTool.ts)已有状态、交付和原因码。[计划编辑](../../../src/main/ai/agents/paScheduleManagement.ts)支持指令、条件、交付、时间及其时区。更改执行者、归属或材料，增加计划卡的明细、任意文件自动唤醒以及新渠道都要单独判断需求。

## 如何继续推进

1. **集成先行，保留评审入口。** 在隔离分支验证主线兼容性，先处理迁移、审批和 Pi/MCP 接口，再验收同一集成版本。即使顶层对直接基线无冲突，也不能证明整组可以合入最新 main。不要为改名重开整条链。
2. **以实际交付核实 AC。** 在已通过定向回归的版本，用固定输入验证报价翻转与来源冲突（AC13）、项目接手与乱序回报（AC4/18/25）、忙时追问与改口（AC16/19/22）、两次压缩加应用进程重启、撤权及前缀（AC20/21/24）。分别保留工具受理、正在执行、最终用户可见结果和是否重复执行的证据。记录模型路由及缓存用量，不用模拟请求数替代供应商统计。
3. **产品工作可独立评审。** 补失效绑定的修复路径（AC7/8）。对照普通 Agent Session 评审消息分组、身份、操作、附件与输入。观察长历史和多窗口订阅开销。项目对话式管理、更多计划字段和新的交付渠道仍需明确范围。
4. **发布前核对。** 用当前提交更新 AC 覆盖、PR 描述和验收证据，检查 CI、迁移与跨平台结果。历史评审、分层开发计划和单次绿色日志不等于发布结论。

### 与上游的分工

| 领域 | 集成时保护什么 |
| --- | --- |
| 数据库 | 在交接提交 `22c78421da` 与 main `0059576fd2` 的预演中，主线的 `0064_agent_session_completed_at` 与 PA 的 `0064_personal_assistant_identity` 序号冲突。依[迁移冲突流程](../../dev/references/data/database-construction.md#regenerate-never-rename)重新生成未发布的 PA 序列，核实手写的数据回填和升级顺序。保留已发布迁移与用户库。 |
| 审批与 Pi | [#29029](https://github.com/CherryHQ/cherry-studio/pull/29029) 已把工具审批移到 Main。分支仍有旧 [Pi 宿主](../../../src/main/ai/runtime/piDurable/piBehaviorHost.ts)依赖。接入主线审批与 MCP 任务接口时保留调用身份、原入口路由和后台限制。回归普通会话、前台 Subagent、拒绝、撤权、静默任务和失效回答。 |
| 计划与会话 | 已有 [运行审计](https://github.com/CherryHQ/cherry-studio/pull/27956)、[交付](https://github.com/CherryHQ/cherry-studio/pull/27961)和[会话关系](https://github.com/CherryHQ/cherry-studio/pull/28234)。确保有且仅有一次报告。跨会话 Steer [#24545](https://github.com/CherryHQ/cherry-studio/pull/24545) 和会话统一 [#27166](https://github.com/CherryHQ/cherry-studio/pull/27166) 单独跟进。 |
| 记忆和目录 | [共享记忆提案](https://github.com/CherryHQ/cherry-studio/pull/23035)与实现分开核对。先用现有机制。M4B 跟踪 [#21520](https://github.com/CherryHQ/cherry-studio/pull/21520) 与 [#28727](https://github.com/CherryHQ/cherry-studio/pull/28727)，附加资料目录要能撤权，仍只用一个执行目录。 |

## 当前 UI 边界

| 路径 | 现有实现 |
| --- | --- |
| 普通 Agent Session | [AgentChatMain](../../../src/renderer/pages/agents/AgentChatMain.tsx) → [AgentSessionMessages](../../../src/renderer/pages/agents/components/AgentSessionMessages.tsx) → [消息适配器](../../../src/renderer/pages/agents/messages/agentMessageListAdapter.tsx) 与 [MessageList](../../../src/renderer/components/chat/messages/MessageList.tsx) → [MessageGroup](../../../src/renderer/components/chat/messages/list/MessageGroup.tsx) → [MessageFrame](../../../src/renderer/components/chat/messages/frame/MessageFrame.tsx)。输入经 [AgentComposerSlot](../../../src/renderer/pages/agents/AgentComposerSlot.tsx)。 |
| PA 全局与项目 | [CoordinatorConversation](../../../src/renderer/pages/personalAssistant/CoordinatorConversation.tsx) 复用会话外壳、舞台与空状态。[CoordinatorTimeline](../../../src/renderer/pages/personalAssistant/CoordinatorTimeline.tsx) 用共享虚拟列表、宽度、正文、长文展开和 GenUI 组件，在自己的 `PublicMessage` 里渲染公开条目。[PA 输入框](../../../src/renderer/pages/personalAssistant/PersonalAssistantComposer.tsx) 共用编辑器，保留模型、项目、附件和工作续改操作。 |
| 用户可见的差距 | PA 尚未接入完整的普通消息行。先比较 [MessageHeader](../../../src/renderer/components/chat/messages/frame/MessageHeader.tsx)、[MessageMenuBar](../../../src/renderer/components/chat/messages/frame/MessageMenuBar.tsx)、附件和输入区。每项操作都要核实公开条目是否具备相应数据及执行入口。 |

**待评审。** 一次答复可以有文字、GenUI、再一段文字等多条公开记录。先核实能可靠分组的来源，避免重复显示三次身份和操作栏。纯提醒可能没有模型身份。 对照两条路径，比较给普通消息列表增加 PA 适配器与直接共享消息行组件两种做法。画出同一条用户输入、文本答复、附件、交互视图和一张待答卡分别如何显示。列出能直接共享、需要适配、仅适用于普通会话的操作。尚未选定方案。不要因为复用组件而拼造工具历史或默认开放编辑、分支、Fork 等能力。

**保留的数据边界。** PA 使用 [公开投影](../../../src/main/data/services/AssistantPublicationService.ts) 和 PA 的发送、作答及审批接口。受管会话的原始记录继续遵循[会话可见性](../../../src/main/data/services/__tests__/AgentSessionVisibility.test.ts)。工作卡、问题和审批随对话滚动。多个请求默认展开、各自折叠、保留草稿、不抢焦点。底部输入只发给当前总管，失效请求不能复用。

## 本次交接核验

代码基准为 `25b3dde9bf`。从 `a9a2d71116` 起依次核对总管能力、稳定 ID、历史投影、Worker 交互和 Session UI 五组改动。macOS 上定向测试通过 1,967 项 Main、407 项 Renderer、40 项 Pi Durable。另有一项 Windows 专用 PowerShell 用例按平台跳过。隔离 Electron 开发构建使用本机脚本模型，11 项通过。迁移一致性、Node、Web 和 E2E 类型检查通过。未运行完整 CI、真实供应商或其他操作系统。

### 对话界面的回归场景

1. 用同一开发构建、同一窗口宽度、主题、用户输入和脚本回答并排看普通 Session、全局 PA、项目 PA。记录消息身份、正文、可用操作、输入和附件。上次 1440 × 900 比较中，改造后 PA 与普通 Session 输入框上沿均为 787 px，普通 Session 另有侧栏。只看输入框位置无法证明消息行复用。
2. 通过[桌面场景](../../../tests/e2e/smoke/personalAssistant.test.ts)复测两个 Worker 提问和一次审批并发、跨窗口响应、离屏与回底、焦点和草稿、文本与 GenUI 顺序、重启恢复。复测[项目续接](../../../tests/e2e/smoke/personalAssistantProjects.test.ts)与普通 Session。回底截图在点击前后分别采集，并校验实际滚动位置。
3. 分开记录脚本模型与真实供应商的结果。当前只证明定向场景。极长历史仍需量化，列表虚拟化未解决全量取回。真实模型的批量派工、按需递归、历史回查、自然收尾以及供应商缓存命中率仍需独立验证。固定会话失效时应阻塞，修复入口另行确认，不自动替换主会话。
