# Personal Assistant 开发交接

**下一步先评审用户能看到的 Session UI。** 全局和项目总管已经共用对话外壳、虚拟列表和编辑器，但 PA 的助手消息仍由自己排版。两版 PA 截图看起来接近，普通 Session 的身份、模型和消息操作仍然缺席。先对照同一条对话，再决定共享到哪一层。

## 从哪里开始

- 代码在 [#29019](https://github.com/CherryHQ/cherry-studio/pull/29019) 的 `codex/pa-delivery-facts`。直接基线是 [#28653](https://github.com/CherryHQ/cherry-studio/pull/28653) 的 `codex/pa-projects-entry`。交接时，21 个 Draft PR 从 [#28345](https://github.com/CherryHQ/cherry-studio/pull/28345) 逐层叠加。保留原有评审入口。核对累计功能要读顶层分支，查看本层差异要用直接基线。
- [技术方案](2026-12-16-personal-assistant-technical-design.md) 第 9–11 节记录后续决定。前八节包括历史比较与候选方案。以同分支的[中文 Spec](../../../.agents/notes/proposed/feature/2026-12-09-local-project-coordinator.zh.md#acceptance-criteria) 和 [English Spec](../../../.agents/notes/proposed/feature/2026-12-09-local-project-coordinator.md#acceptance-criteria) 核对 AC1–26。Spec 仍在 proposed 阶段。
- [路线图](2026-12-17-personal-assistant-roadmap.md)及 [M1](2026-12-17-personal-assistant-m1.md)、[M2](2026-12-17-personal-assistant-m2.md)、[M3](2026-12-17-personal-assistant-m3.md)、[M4](2026-12-17-personal-assistant-m4.md) 是分阶段计划。当前分支包括全局入口、项目协调、定时任务与 M4A 的 Projects 入口。M4B 多目录单独规划。旧清单的勾选状态和旧 PR 描述可能落后于后续改动。

## 当前 UI 边界

| 路径 | 现有实现 |
| --- | --- |
| 普通 Agent Session | [AgentChatMain](../../../src/renderer/pages/agents/AgentChatMain.tsx) → [AgentSessionMessages](../../../src/renderer/pages/agents/components/AgentSessionMessages.tsx) → [消息适配器](../../../src/renderer/pages/agents/messages/agentMessageListAdapter.tsx) 与 [MessageList](../../../src/renderer/components/chat/messages/MessageList.tsx) → [MessageGroup](../../../src/renderer/components/chat/messages/list/MessageGroup.tsx) → [MessageFrame](../../../src/renderer/components/chat/messages/frame/MessageFrame.tsx)。输入经 [AgentComposerSlot](../../../src/renderer/pages/agents/AgentComposerSlot.tsx)。 |
| PA 全局与项目 | [CoordinatorConversation](../../../src/renderer/pages/personalAssistant/CoordinatorConversation.tsx) 复用会话外壳、舞台与空状态。[CoordinatorTimeline](../../../src/renderer/pages/personalAssistant/CoordinatorTimeline.tsx) 用共享虚拟列表、宽度、正文、长文展开和 GenUI 组件，在自己的 `PublicMessage` 里渲染公开条目。[PA 输入框](../../../src/renderer/pages/personalAssistant/PersonalAssistantComposer.tsx) 共用编辑器，保留模型、项目、附件和工作续改操作。 |
| 用户可见的差距 | PA 尚未接入完整的普通消息行。先比较 [MessageHeader](../../../src/renderer/components/chat/messages/frame/MessageHeader.tsx)、[MessageMenuBar](../../../src/renderer/components/chat/messages/frame/MessageMenuBar.tsx)、附件和输入区。每项操作都要核实公开条目是否具备相应数据及执行入口。 |

**下一轮待评审。** 对照两条路径，比较给普通消息列表增加 PA 适配器与直接共享消息行组件两种做法。先画出同一条用户输入、文本答复、附件、交互视图和一张待答卡分别如何显示。列出能直接共享、需要适配、仅适用于普通会话的操作。尚未选定方案。不要因为复用组件而拼造工具历史或默认开放编辑、分支、Fork 等能力。

**保留的数据边界。** PA 使用 [公开投影](../../../src/main/data/services/AssistantPublicationService.ts) 和 PA 的发送、作答及审批接口。受管会话的原始记录继续遵循[会话可见性](../../../src/main/data/services/__tests__/AgentSessionVisibility.test.ts)。工作卡、问题和审批随对话滚动。多个请求默认展开、各自折叠、保留草稿、不抢焦点。底部输入只发给当前总管，失效请求不能复用。

## 已确认的行为

| 主题 | 后续修改需要守住的约束 |
| --- | --- |
| 总管 | 全局与项目各有固定主会话，每个总管只有一个活跃循环，共享总管模型配置。[内置 PA](../../../resources/builtin-agents/personal-assistant/agent.json) 在 Cherry Assistant 通用能力上增量配置，新建默认 Auto。沿用现有记忆、权限和 Pi Durable。普通会话保留原入口及配置，PA 管理的内部会话不额外开放。 |
| 委派 | [工具契约](2026-12-16-personal-assistant-technical-design.md#pa-id-contract) 使用稳定 ID。可直派、续接、批量派工，按需请项目总管协调。原始输入由全局交给项目总管，Worker 收到任务指令和所选附件。Main 校验来源、版本与权限。没有手动关联或原文逐字匹配。 |
| 回合与结果 | 受理结果随工具返回，不额外唤醒。总管[自然结束回合](2026-12-16-personal-assistant-technical-design.md#pa-dispatch-release)，能继续回答同轮问题或安排第二项。下级主动汇报，上级按需查询。上行用 `reply`，公开文本用 `send_to_user`，交互视图用 `render_ui`，文件用 `report_artifacts`。普通正文只可作为符合条件的临时进度。 |
| 用户参与 | 已授权的内部派工不另行审批。真实工具操作遵循 Cherry 原有策略。总管通过公开消息澄清。符合条件的 Pi Worker 提问和审批由 [Main](../../../src/main/ai/toolApproval/ToolApprovalRegistry.ts) 路由到原发起入口，用户在[对话卡片](../../../src/renderer/pages/personalAssistant/PersonalAssistantApprovals.tsx)上响应，答案直回原调用。中间总管无需推理。 |
| 提示词和事件 | 固定英文 SP、增量英文 SR，回复使用用户语言。保留历史 SR 的位置和内容，同配置下不按当前事件动态删改工具集。模型判断语义，工程校验事实。沿用[现有调度与投递](2026-12-16-personal-assistant-technical-design.md#pa-m3-review)，状态可查、下轮提示、唤醒检查与真正发起协调各有不同语义。仅显式观察计划保留必要比较。 |
| 数据 | 0071 退役手动关联，0072 迁回历史、纠正标记和计划通知，0073 删除 `assistant_publication` 表。[声明投影](../../../src/main/data/services/assistantDeclarations.ts) 复用源消息和已确认工具结果。旧服务名仍在，勿据此推断存在独立发布表。升级验证见[已有会话](../../../src/main/data/db/__tests__/personalAssistantSessionMigration.test.ts)及[历史回填](../../../src/main/ai/agentSession/__tests__/coordinatorProjects.test.ts)。 |

## 本次交接核验

代码基准为 `25b3dde9bf`。从 `a9a2d71116` 起依次核对总管能力、稳定 ID、历史投影、Worker 交互和 Session UI 五组改动。macOS 上定向测试通过 1,967 项 Main、407 项 Renderer、40 项 Pi Durable。另有一项 Windows 专用 PowerShell 用例按平台跳过。隔离 Electron 开发构建使用本机脚本模型，11 项通过。迁移一致性、Node、Web 和 E2E 类型检查通过。未运行完整 CI、真实供应商或其他操作系统。

## 如何验收下一步

1. 用同一开发构建、同一窗口宽度、主题、用户输入和脚本回答并排看普通 Session、全局 PA、项目 PA。记录消息身份、正文、可用操作、输入和附件。上次 1440 × 900 比较中，改造后 PA 与普通 Session 输入框上沿均为 787 px，普通 Session 另有侧栏。只看输入框位置无法证明消息行复用。
2. 通过[桌面场景](../../../tests/e2e/smoke/personalAssistant.test.ts)复测两个 Worker 提问和一次审批并发、跨窗口响应、离屏与回底、焦点和草稿、文本与 GenUI 顺序、重启恢复。复测[项目续接](../../../tests/e2e/smoke/personalAssistantProjects.test.ts)与普通 Session。回底截图在点击前后分别采集，并校验实际滚动位置。
3. 分开记录脚本模型与真实供应商的结果。当前只证明定向场景。极长历史仍需量化，列表虚拟化未解决全量取回。真实模型的批量派工、按需递归、历史回查、自然收尾以及供应商缓存命中率仍需独立验证。固定会话失效时应阻塞，修复入口另行确认，不自动替换主会话。
