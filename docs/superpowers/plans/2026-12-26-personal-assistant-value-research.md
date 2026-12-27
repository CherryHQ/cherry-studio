# Cherry Studio Personal Assistant 架构调研、底座边界与渐进演进蓝图

2026 年 12 月 26 日 · 一手资料调研与架构演进蓝图 · 面向 [#29973](https://github.com/CherryHQ/cherry-studio/pull/29973) 及后续版本规划，不替代[已确认的技术方案](2026-12-16-personal-assistant-technical-design.md#pa-ownership-review)

**目标。** 这份文档回答两个问题：哪些机制构成了桌面端个人助理（Personal Assistant，PA）不可退让的架构底座，以及 Cherry Studio 应如何基于现有平台能力分阶段渐进演进，而不是在首版一次性堆叠未验证的复杂度。保留一条可证伪的准入标尺：**在交付结果同样正确、权限边界同样严谨的前提下，每一层新增能力都必须减少用户实际的查找、搬运、催办与核对成本。** 若普通 Cherry Assistant 配合已有工具与简短指令就能达到同等可靠性，对应专用逻辑不应进入底座。

[现状与本地证据](#cherry-evidence) · [同类产品与交互先例](#products) · [工程机制与协议底座](#engineering) · [实证研究与定量边界](#papers) · [记忆、压缩与文件治理](#files) · [评测体系与在线可观测性](#trial) · [架构底座与渐进演进蓝图](#pa-system-review)

**取证基线。** 代码对照 `integration/pa-main` 的 `ba72df9f45`（在 `81770f9cfe` 之上合入了归属隔离、精确取消、附件保留、按需项目配置与 Work 删除联动等 12 个提交）及仓库内的 `.agents/notes/` 架构文档。外部资料以 2025–2026 年官方协议规范、开源实现、工程复盘及公开论文全文为准，并补充了使用 `rea@6.4.0` 对本机已安装的 `/Applications/Claude Duet.app`（内部主程序 `Contents/MacOS/Aibo`）与 `/Applications/Devin.app`（`windsurfVersion 3.16.11`、VS Code `1.141.2`）交付安装包的**纯静态剖析**（零用户数据读取、零程序运行、零动态抓包），保留原始数字与适用条件，不将静态产物或单次实验外推为服务端实测表现。

<a id="cherry-evidence"></a>

## 1. 现状盘点、已验证价值与暴露出的真实缺口

假设用户周五交办：“盯一下这个 PR 的 CI，失败先和主线对照，只告诉我需要决定的事，今天先别合主线。”稍后补充：“那条测试我自己修了，只看其余失败。”

| 到达的事件 | 普通 Session 已有能力 | 跨会话与跨天仍需 PA 底座承担的责任 |
| --- | --- | --- |
| 用户首次交办 | 查找会话、发送消息、运行工具、请求异步完成回执 | 确定哪份工作承接该 PR，保存“不合主线”等约束，给用户稳定的追踪与续改入口 |
| 多项检查先后结束 | 各会话独立返回事实 | 区分主线存量失败与新回归，对照多份证据，判断哪些差异值得打扰用户 |
| 用户中途改口 | 向运行中的会话发送追加输入 | 定位受影响的工作与分支，把修订送达原执行者，防止旧回执重启已撤回动作 |
| 用户离开后需要决定 | 执行器按工具策略产生审批或提问 | 将待决事项路由到用户所在入口，答复绑定原调用与连接，同时不阻塞其他工作 |
| 重启或断连后外部结果不明 | 恢复原生上下文与已保存消息 | 区分未执行、已执行与外部结果未知，先查外部证据，不盲目重放外部副作用 |

桌面进程退出期间不会在本地继续运行；离线补做与重启后恢复属于不同问题，评测时分开记录。

### `#29973` 到 `ba72df9f45` 已经落地的底座

自 `38075de65e` 与 `81770f9cfe` 以来，`#29973` 已收敛多项基础边界：

- **单一入口与 Work 复用**：独立 `/app/projects` 页面与顶栏手动范围选择器已退役，工作列表、详情、计划和共享设置统一收敛在 PA 右栏；工作区名称、目录、按需项目指令与删除确认复用 Work（[WorkspaceProjectSettings.tsx](../../../src/renderer/components/resourceCatalog/dialogs/workspace/WorkspaceProjectSettings.tsx)、[WorkspaceDeleteConfirmDialog.tsx](../../../src/renderer/components/resourceCatalog/dialogs/workspace/WorkspaceDeleteConfirmDialog.tsx)），确认删除时在主进程核验归属并原子停工、清计划、保留原目录与全局已交付成果（[assistantWorkspaceDeletion.ts](../../../src/main/data/services/assistantWorkspaceDeletion.ts)、[assistantWorkspacePlans.ts](../../../src/main/data/services/assistantWorkspacePlans.ts)）。
- **零副本历史投影**：未发布的中间关联表 `assistant_link`、独立发布表 `assistant_publication` 及 `$.paHistorical` 过渡代码已合并清理并收敛到单条 [0067_personal_assistant.sql](../../../migrations/sqlite-drizzle/0067_personal_assistant.sql)，公开对话直接从原生消息与已提交工具块投影（[assistantDeclarations.ts](../../../src/main/data/services/assistantDeclarations.ts)、[AssistantPublicationService.ts](../../../src/main/data/services/AssistantPublicationService.ts)），运营态事实留在 SQLite（[personalAssistant.ts](../../../src/main/data/db/schemas/personalAssistant.ts)）。
- **§15 审计项已关闭三项**：普通会话接单产生的子归档归属与隐藏消息可见性已在 `011cd1db2a` 修复；恢复后精确取消单个原投递不误停共享回合已在 `c2fadf0e2d` 落地（[AgentSessionRuntimeService.ts](../../../src/main/ai/agentSession/AgentSessionRuntimeService.ts)）；托管上传件交接后按目标引用独立保留、修订链准确句柄续读与驱动能力查询 `driver.canReadDelegatedAttachments` 已在 `e4074052a8` 落地（[coordinatorAttachments.ts](../../../src/main/ai/messages/coordinatorAttachments.ts)、[coordinatorMaterialAccess.ts](../../../src/main/ai/agentSession/coordinatorMaterialAccess.ts)、[types.ts](../../../src/main/ai/runtime/types.ts)）；`476a542640` 补齐了 `list_work(workspace_id)` 单次只读项目规则查询与 `receipt.delivered` 事实；`c4bfb2811d` 修复了待决回复恢复结束后活动锁未释放的问题；`f8cdcf9ef8` 将总管 MCP 审批绑定到原连接标识；`bba7e47417` 实现恢复扫描逐委派事务隔离；`42651b5cc5` 实现右栏待回答问题直跳原卡片。

### 本地受控实验保留的硬证据

下表汇总本地受控实验的实测记录。历史样本对应各自测试时的分支与模型，不代表跨模型固定节省比例，但明确标出了哪些机制确实起作用。

**1. 隐式回传预期会诱发 11 倍 Worker 空转（`1390d8d66c`，DeepSeek-Flash）**

| 受控实验组（每组 5 个独立 Worker） | 请求总数 | 单个 Worker 请求中位数 |
| --- | ---: | ---: |
| 只要求核算 | 5 | 1 |
| 只要求核算，补充自动回传说明 | 5 | 1 |
| 要求核算后向项目总管汇报 | 59 | 11 |
| 同样要求汇报，补充只写最终答复、系统自动回传 | 5 | 1 |

第三组的 5 个 Worker 均反复调用工具尝试联系上级，第四组均未额外调用；20 份结果全部正确（两批测试在落盘后遇到 Electron 退出超时）。原因很明确：交接契约未向执行者说明系统代办范围时，模型会自行尝试跨会话通信。当前代码已把回传说明写入主进程可信提示（[deliveryTurnContext.ts](../../../src/main/ai/agentSession/deliveryTurnContext.ts)）。

**2. 附件选择与纠错反馈（双 CSV 核对 & `fed225385f` 工具说明对照）**

早期双 CSV 验收中，总管 22 次请求（`list_work` 12 次）、Worker 合计 9 次请求，另 1 次请求缺用量并触发上限中止；改进附件反馈后，同题单次对照降为总管 10 次（`list_work` 2 次）、Worker 11 次并正常结束，但仍有 4 次读取原附件被拒。只看总请求数会掩盖“Worker 步数上升”与“总管未核验材料”两个事实。

随后在 `fed225385f` 上用 DeepSeek-Flash 对四份隔离资料做 `dispatch_work` 说明对照（仅在 B 组工具说明里写清批量每项如何传 `attachments` 句柄及不传的后果，保持 SP、Schema 与工具顺序不变）：

| 观察指标（双表独立核对原题） | 原说明 A | 仅补工具说明 B |
| --- | --- | --- |
| 首次调用就正确选择两份附件 | 0/2 | 1/2 |
| 实际交给每个 Worker 恰好一份正确材料 | 0/2 | 2/2 |
| 收到两份结果并正确交付一份含 40 元差额的报告 | 0/2 | 2/2 |

A 组两次均只写文件名、漏传句柄，到 32 次请求上限仍未交付；B 组两份最终报告均识别出报价与结算运费相差 40 元并翻转较便宜供应商。此外，[38075de65e](../../../src/main/ai/agentSession/coordinatorDispatch.ts) 将 `item` 编号下沉给主进程并在续改时按 `delivery_id` 定位，`src/main` 排除测试后净少 2 行（+119 / -121），模型侧心智负担明显下降。

### `ba72df9f45` 仍暴露出的六类具体缺口

逐行核对当前代码，以下问题在合流与后续迭代中需要明确落点：

1. **调度就绪时间戳偏差（排队计划已于本轮 L1 修复）**：[paScheduleAdmission.ts](../../../src/main/ai/agents/paScheduleAdmission.ts) 原将排队计划的 `readyAt` 取自记录创建时间 `run.createdAt`，现已修正为 `Math.max(run.handoffAt!, latestFinishedAt ?? 0)`（[AgentTaskRunService.ts](../../../src/main/data/services/AgentTaskRunService.ts) 同步按 `handoffAt` 排序）；[CoordinatorService.ts](../../../src/main/ai/agentSession/CoordinatorService.ts) 对曾因 `RESOURCE_LOCKED` 暂留的回执仍取 `message.createdAt`，后续视实际冲突频次补齐。
2. **手动触发计划未继承 P1 优先级（已于本轮 L1 修复）**：[coordinatorScheduler.ts](../../../src/main/ai/agentSession/coordinatorScheduler.ts)、[paScheduleAdmission.ts](../../../src/main/ai/agents/paScheduleAdmission.ts)、[AssistantWorkService.ts](../../../src/main/data/services/AssistantWorkService.ts)、[CoordinatorService.ts](../../../src/main/ai/agentSession/CoordinatorService.ts) 与 [AgentSessionDeliveryService.ts](../../../src/main/ai/agentSession/AgentSessionDeliveryService.ts) 现已将 `operationKind === 'manual'` 及其派生子回执统一按 P1（`+5s`）仲裁且不永久提升原计划。
3. **右栏 `needs_review` 可见性与项目恢复入口（L1 提权与内联恢复已落地，L2 细化三态）**：[WorkDetailsPanel.tsx](../../../src/renderer/pages/personalAssistant/WorkDetailsPanel.tsx) 的 `groupSidebarWork` 已将 `needs_review` 提升至“待你处理”，[WorkspaceProjectSettings.tsx](../../../src/renderer/components/resourceCatalog/dialogs/workspace/WorkspaceProjectSettings.tsx) 已在 `needs_repair` 态内联接入表单安全的 [BindingRecovery.tsx](../../../src/renderer/components/personalAssistant/BindingRecovery.tsx)；[WorkCard.tsx](../../../src/renderer/pages/personalAssistant/WorkCard.tsx) 仍需在 L2 进一步将“已核实完成”“需复核/冲突”“外部结果未知或执行停滞”拆成更清晰的三态。
4. **调度与审批仍硬编码 Pi Durable（L2）**：虽然 `e4074052a8` 引入了 `driver.canReadDelegatedAttachments`，但 [paSchedulePolicy.ts](../../../src/main/ai/agents/paSchedulePolicy.ts)、[paScheduleObservation.ts](../../../src/main/ai/agents/paScheduleObservation.ts)、[paScheduleAwareness.ts](../../../src/main/ai/agents/paScheduleAwareness.ts) 仍直接判断 `agentType !== 'pi-durable'`，Worker 审批路由（[piCoordinatorApproval.ts](../../../src/main/ai/toolApproval/piCoordinatorApproval.ts)）尚未泛化到 Claude Code、Codex 与 ACP 驱动。
5. **缺少进程级停滞看门狗、崩溃循环断路器与纯推事件接入（L2/L3）**：恢复依赖 60 秒投递巡检（[AgentSessionDeliveryService.ts](../../../src/main/ai/agentSession/AgentSessionDeliveryService.ts)）和 24 小时复核点（[coordinatorAssignments.ts](../../../src/main/ai/agentSession/coordinatorAssignments.ts)），尚无 5 分钟级无进展停滞检测和连续异常重启断路器；[paScheduleRecovery.ts](../../../src/main/ai/agents/paScheduleRecovery.ts) 仍显式跳过 `trigger.kind === 'external'`，推送事件尚未接入。
6. **待办视图与全量对话历史耦合（L2）**：[CoordinatorConversation.tsx](../../../src/renderer/pages/personalAssistant/CoordinatorConversation.tsx) 依赖 `GET /pa/conversation` 返回的完整 `data.work` 拆分右栏与时间线审批，阻断了长对话分页（实测 200 轮往返单次负载 58,715 字节，见第 7 节）。

<a id="products"></a>

## 2. 同类产品与交互先例：哪些边界已成行业共识

桌面个人助理不是“再造一个聊天窗口”，而是把用户从多窗口来回切换的操盘手，转成面向结果与例外的审阅者。2026 年主流产品在不同形态下收敛出五条清晰边界。

| 产品或项目 | 一手证据与核心机制 | 对 Cherry 底座的启示与不照搬的边界 |
| --- | --- | --- |
| **Claude Projects（2026 重构）** | [官方说明，2026-09-17](https://claude.com/resources/articles/projects-redesigned)与[使用文档](https://code.claude.com/docs/en/claude-projects)：用总管对话 + 右侧并行线程列表替代静态文件夹；各云端 Claude Code 线程独立分支，共享项目记忆与成果库；总管与执行线程可分别配置模型与推理强度。 | 印证“一个总管入口 + 右栏并行工作视图 + 非对称模型配置”的布局；不同点在于 Cherry 已把 Worker 审批直接路由回总管入口，无需像 Claude Projects 那样要求用户跳进每个执行线程点击批准。 |
| **Claude Duet（GA）** | [团队复盘，2026-12-10](https://claude.com/resources/articles/claude-duet-waitlist-lifted)：提供独立 Tasks 标签页与 Morning Brief（夜间进展、日程冲突与待办）；通过常驻规则（standing rules）+ 等待对话停顿再推送，将邮件/日历/文档类常规事前审批减少约 **1/3**；高风险操作保留硬审批与独立前置安全分类器；支持用户接管远端浏览器并以无凭据表单完成登录/支付。 | 启示 L2/L3 的“回到工作台摘要（Return Digest）”“常驻规则降噪”和“实时接管”；不照搬其“默认附带快速推荐结论”的交互——避免诱发隐性锚定（见第 4 节）。 |
| **OpenAI Dots & Codex App Server** | [Dots 示例](https://developers.openai.com/training/walkthroughs/dots/work-and-codex)与 [Codex App Server 架构](https://openai.com/index/unlocking-the-codex-harness/)：单入口协调跨执行器原生线程（ChatGPT 产物、Codex 云端/本机），总管先自行验证结果（如重载持久化检查）再把需要决策的事项交给用户。App Server 以双向 JSON-RPC 2.0 暴露 `Thread / Turn / Item` 三原语，并明确指出：把运行时简单包成 MCP 会丢失流式 diff 与审批语义，而跨厂商便携协议容易退化为最小公分母。 | 直接解释为何 Cherry 应以 Pi Durable 承载总管根会话、同时在 `AgentSessionRuntimeDriver` 上按能力声明接纳多执行器，而不强行用最低公分母协议抹平差异。 |
| **Linear Agent Interaction（AIG）** | [交互规范](https://linear.app/developers/agent-interaction)与 [SDK 指南](https://linear.app/developers/aig)：明确区分“委派”与“问责”（Agent 为 `actor=app`，人类保留负责人身份）；服务端自动推导 6 种会话态（`pending / active / error / awaitingInput / complete / stale`，30 分钟无进展转 `stale`）与 5 类活动，且**只有 `thought` 与 `action` 允许标记 `ephemeral`**，`elicitation / response / error` 必须持久化；Webhook 要求 5 秒内 ACK、10 秒内发出首个可见活动，并用 `Linear-Delivery` UUID 去重。 | 校验了 Cherry 区分“临时工作胶囊”与“已提交公开声明/提问卡”的做法，同时补上了 Cherry 缺失的 `stale` 停滞态与首响契约。 |
| **Cursor Automations / Devin 2.0 / Notion AI** | [Cursor Automations，2026-03-05](https://cursor.com/blog/automations)：由定时、Slack、GitHub PR、Linear、PagerDuty 与自定义 Webhook 触发，高频后台计算配合极低用户打扰（例如每次推送 `main` 都跑安全审查，过滤已讨论项，只把高危发现推到 Slack；每 2 小时跨源汇总去重）。Devin 2.0 与 Cursor Background Agents 均收敛到“待审批 / 受阻 / 待审阅”三栏控制台。 | 说明“计算频率”和“打扰频率”必须解耦，并提示 Cherry 在 L3 借 MCP Events 打通事件驱动感知，而不只靠定时轮询。 |
| **Hermes Agent Cron & OpenClaw** | [Hermes Cron 文档](https://github.com/NousResearch/hermes-agent/blob/main/apps/docs/content/en/user-guide/features/cron.md)与 [OpenClaw 恢复文档](https://docs.openclaw.ai/gateway/restart-recovery)：Hermes 提供零 token 脚本模式（`no_agent=True`）、把投递失败与执行失败分开记账（`delivery_failed` 不被后续 `[SILENT]` 掩盖）、网关强退记为 `unknown (may have arrived)` 且永不自动重发、失败重复提醒默认 6 小时冷却及 `cron doctor`（检测 `next_run_at` 停滞超过 15 分钟）；OpenClaw 实现 **5 分钟内 3 次异常启动触发崩溃循环保护**、5 分钟主线程卡死自终止看门狗与重启后按最新权限复核。 | 几乎逐条对应 Cherry L2 可靠性补强的最小工程集合，且完全适配单机桌面架构。 |
| **Perplexity Computer / Grok Bot / Multica** | [Perplexity Automations](https://www.perplexity.ai/help-center/en/articles/11521526-perplexity-tasks) 默认无历史独立运行、按需保留会话上下文；[Grok Bot 审批文档](https://docs.grok.com/grok-bot/security/approvals-and-auto-review) 将能力开关与风险复核分离；[Multica 项目资源](https://github.com/multica-ai/multica/blob/main/apps/docs/content/docs/project-resources.mdx) 按 `realpath` 拒绝系统根目录/家目录，区分 `in_place` 与 `worktree`，保存与领取双校验且绝不静默降级为 `in_place`。 | 分别验证了 Cherry M3 四项独立决策、权限边界以及 M4B 多目录挂载的规范路径安全守卫。 |

### 2.1 桌面交付产物静态剖析：Claude Duet（Aibo）与 Devin.app

以下结论来自对两款桌面应用静态安装包的只读检视（`rea@6.4.0`，临时证据置于 `/tmp/rea-evidence/`，未触碰任何用户资料目录、偏好设置或钥匙串，未执行应用代码，亦未进行 arm64 反编译）。每条发现严格区分**静态观测**、**对 Cherry 的架构推论**与**无法从静态产物证明的未知项**。

#### A. `/Applications/Claude Duet.app`（`Contents/MacOS/Aibo`，`com.anthropic.aibo.macOS`，`arm64` 原生 Swift，326.5 MB）

- **静态观测 — 领域实体拆分、多态投影与多进程隔离**：
  - 安装包拆出 60 余个 `AiboPackage_*` 模块（如 `AiboDecisions`、`AiboRoutines`、`AiboTasks{,Data,Feature,Flow,Models,UI}`、`AiboSessions*`、`AiboThread*`、`AiboChannelEngine`、`AiboOwnerInstructionsFeature`、`AiboDeviceHost`、`AiboScriptedApps`、`AiboMac{MiniView,MenuBar,GoTo,Sidebar}Feature`）与共享 `ClaudePackage_*`（`ClaudeCode`、`ClaudeArtifacts`、`ClaudeMcpApps`、`ClaudeScriptedWindow`、`ClaudeDesktopWidget`、`ClaudeVoice`）；高风险执行拆至独立进程 `AiboComputerUseHelper.xpc`（XPC 服务）与 `AiboArtifactHost.app`（脚本应用宿主）。
  - 主程序 `__cstring` 中的 `GRDB` SQLite DDL 将 `conversations`/`messages`/`hostMessages`、`projects`/`projectMetadata`（含 `linkedFolders`、`isAccountMemoryEnabled`）、`codeProjects`（`overviewSessionId`、`needsAttentionThreadCount`、`hasWorkingSession`、`isPlanHeld`）、`codeSessions`（`surface DEFAULT 'cowork'`、`displayParentId`、`nestingParentId`、`environmentId`、`selfHostedRunnerPoolId`、`deleteStopsWork`）、`routines`（`isEnabled`、`cronExpression`、`runOnceAt`、`nextRunAt`、`endedReason`、`suspensionReason`、`boundDeviceId`、`isPersistent`、`persistentSessionId`、`missedRun`）与 `artifacts`/`artifactOfflineCopies` 分表存储，再由 `feedItems` 以单一多态 `CHECK` 约束投影至统一信息流，并配合 `*Responses` 与 `listSyncs` 做游标同步。`AiboOwnerInstructionsFeature` 对频道级指令带并发冲突检测（`changed_elsewhere`）、管理员锁定与隐藏字符反注入拒绝（`refused_hidden`）。
- **静态观测 — 分诊交互、审批诚实度与系统级急停**：
  - `AiboDecisions`（509 条本地化键）与 `AiboDecisionsUI`（428 条）提供六档授权粒度（单次 / 本任务 / 本站点 / 30 天 / 本次通话 / 始终允许），并显式内置**不完整预览警示**（如客户端无法确认完整执行内容、当前仅展示局部/精简副本但允许后将执行全部内容）与**网络竞态诚实提示**（回答可能未送达、先前回复或拒绝可能已先生效）。
  - `AiboTasksFlow`（588 条）提供顺序翻卡的 “Catch Me Up” 与 `Later`/`Rest of today` 延后；`AiboRoutines`（292 条）包含**无人查看自动暂停**（`Nobody was looking at its runs`、`too_frequent`、`computer_away`）；`AiboMacMenuBarFeature` 在菜单栏直接暴露常驻权限**一键撤权急停开关**（文件免询问读写、iMessage 读取、远端控制本机），`AiboMacMiniViewFeature` 提供防窥遮罩与待决翻页，并配 8 项 `Metadata.appintents` 与 `WidgetKit` 扩展。
- **静态观测 — 本地设备工具分级与提示注入防线**：
  - `AiboDeviceHost` 的 `linked-mac-groups.json` 声明 **11 组 / 72 个本地工具**及策略元数据（`tier: normal|elevated`、`access: read|write`、`asks: none|auto|card|mac`）：`mail` 仅开放读取与 `mail_draft`（**无直接发信工具**）；`messages` 遮蔽 OTP/登录链接并声明他方消息不可当指令；`computer_use` 占 42 个工具并把整屏动作与窗口/应用级 `computer_app_*` 拆开，入口受 `asks=card` 门控。
  - `browser_tools.json` 与 `browser_instructions.txt` 严格隔离本地已登录浏览器与云端浏览器，屏蔽内网地址；`tabs_context` **只返回 origin 而刻意省略页面标题以防提示注入**；`browser_batch` 逐项验权，遇缺即中止整批；`AiboScriptedApps` 对 AI 生成的独立应用强制出站数据同意、资源看门狗与隐藏输入剥离防点击劫持。
- **架构推论与未知项**：
  - *推论*：Duet 的 GRDB 属于云端同步缓存而非本地权威引擎，但其“实体分离 + 统一投影”、“审批不完整/竞态诚实警示”、“无人查看自动停用 Routine”与“常驻权限一键撤权”可直接对齐 Cherry PA 的 L1/L2/L3 演进。
  - *未知项*：云端回合仲裁、多 Agent 路由、压缩算法、Routine 触发时钟、`AiboChannelEngine` 与 `AiboComputerUseHelper.xpc` 的真实控制流、以及实际误报率与 token 成本均无法从客户端静态产物证实。

#### B. `/Applications/Devin.app`（`com.exafunction.windsurf`，`devin-desktop`，`windsurfVersion 3.16.11`，VS Code `1.141.2`）

- **静态观测 — Electron/VS Code 扩展层与统一 ACP 三态连接器**：
  - 随标准 VS Code 扩展附带 6 个定制扩展（`windsurf` 显示名 `Devin`、`windsurf-auth`、`windsurf-remote-devin`、`windsurf-remote-openssh`、`windsurf-remote-wsl`、`windsurf-dev-containers`），内置 `language_server_macos_arm`（139 MB）与原生 `bin/devin` CLI（241 MB），并通过 `devin-webapp-host` 的 6 个导出挂载钩子（`installDevinHost`、`mountDevinApp`、`mountDevinSessionPane`、`createDevinPanel`、`mountPlanView`、`mountQuickInputPalette`）把 React 宿主嵌入工作台。
  - 随包交付的架构文档 `extensions/windsurf/dist/acp/AGENTS.md`（31 KB）把全部 Agent 连接统一抽象为 `(agentId, location)` 三态连接器：`WindsurfAcpConnector`（本机子进程）、`RemoteAcpConnector`（Devin Cloud WebSocket）与 `HostedAcpConnector`（SSH/WSL 上的独立 `windsurf agent acp-host` 守护进程，托管会话日志、回合状态与待审批请求并在重连时静默回放，经 `McpAuthorizationRelay` 把远端 MCP OAuth 重定向回本机环回浏览器）。
  - 在 ACP `initialize` 阶段显式协商 `cognition.ai/*` 能力标志（`desktopLocalBrowser`、`cloudHandoff`、`cloudSetupSecretValues`、`mcpAuthorizationRelay`、`sessionListFolders`、`sessionListPermissionScopes`、`fastContext`），并**刻意不声明标准 ACP `terminal` 能力**，让终端继续由桌面宿主扩展 API 接管。`windsurf-remote-devin` 注册 `devin-cloud+<sessionId>` 远程工作区权威，唤醒休眠云端 VM 并以 HTTP `Upgrade` 挂载为本地 VS Code 远程窗口。
- **静态观测 — 三级阻塞冲击、版本化计划与 Playbooks 向 Skills 收敛**：
  - `SessionLeadSlot` 标注 4 种运行来源徽章（`cloud`、`cloud-local-tools`、“Local Hands”、`local`、`third-party`）与明确状态（`Draft / Idle / Working / Needs attention / Unread / Stopped / Resting`）。
  - `ReportBlockerCard` 定义三级阻塞 `impact` 联合类型——`hard_blocked`（硬故障 + 恢复动作）、`soft_blocked`（等待用户批准）与 `friction`（如 “This took longer than expected.” 慢/卡顿摩擦）——搭配显式 `notifyUser` 标志、独立 `"Needs you"` 卡片与 PR Review Inbox。
  - `PlanCardUI` 支持计划版本选择器、内联编辑、确认模式开关以及**将计划拆分为多个子会话执行**；`PlaybooksPage` 出现显式迁移横幅，引导旧 Playbooks 迁向 **Skills**；`KnowledgePage` 区分仓库/目录固定知识并**主动提示长知识召回可能不准确**；`WatcherPanel` 将事件监听（部署/特性开关 + 严重度阈值）与 `ScheduleEditorPage`（含 `blockers.spendingFrozen`）拆开。
- **静态观测 — 本地↔云端双向交接与子代理分层**：
  - 随包文档 `handoff.mdx` / `cloud.mdx` / `subagents.mdx` 说明 `/handoff` 打包对话上下文与未提交 diff 到云端 VM、`/pickup` 拉回本地接管；“Local Hands” 由云端调用本机工具并强制**逐次工具审批**；子代理按前景/后台分流，其中 `subagent_explore` 由服务端路由至更低价的默认模型、`subagent_general` 继承父模型，且**后台子代理遇到未授权工具时直接自动拒绝**（需用户审批的任务只能切回前台）。
- **架构推论与未知项**：
  - *推论*：Devin.app 用统一 ACP + `_meta` 能力协商接管本机/云端/远端守护进程，同时保留桌面宿主对终端的控制权，直接支持 Cherry PA 在 L2 扩展 `AgentSessionRuntimeDriver` 能力矩阵；其 `hard_blocked / soft_blocked / friction` 三级阻塞与 Playbooks→Skills 收敛也验证了 Cherry 的 L1/L2 方向；对比 Devin 后台子代理自动拒绝未授权工具，Cherry PA 将 Worker 实时审批冒泡回总管工作台构成真实差异化优势。
  - *未知项*：云端编排后端（`app.devin.ai` / `devin-desktop-server`）、服务端真实模型路由表、特性开关线上状态与实际响应延迟均不在本地安装包中；`extensions/windsurf/dist/extension.js`（6.95 MB）与 `devin-webapp-host`（84.6 MB）的语义调用图因分析预算为部分覆盖，未遍历到的动态边不能推断为不存在。

<a id="engineering"></a>

## 3. 工程机制与协议底座：如何与 Cherry 平台能力对齐

### 3.1 持久编排、事件驱动与副作用安全

- **Anthropic *Managed Agents* 三层虚拟化（[2026-04-08](https://www.anthropic.com/research/managed-agents)）**：把系统拆成 **Session**（置于上下文窗口之外的只追加事件日志，通过 `getEvents()` 切片读取与 `emitEvent()` 写入）、**Harness**（无状态、可随时重启的推理循环）和 **Sandbox**（像普通工具一样按需调起的隔离执行环境）。实测按需懒启动容器把 **p50 TTFT 降低约 60%，p95 TTFT 降低超过 90%**；OAuth/MCP 凭据留在沙箱外的代理层，代码注入无法窃取密钥。文章还提出**反过时原则**：针对特定模型缺陷（如早期模型的上下文焦虑）硬编码的 Harness 补丁，在新一代模型上会沦为纯负担，必须把稳定契约和可演进策略分开。
- **Anthropic *Building Always-On Agents*（[2026-11-13](https://claude.com/resources/articles/building-always-on-agents)）与 *Effective Harnesses*（[2025-11-26](https://www.anthropic.com/research/effective-harnesses-for-long-running-agents)）**：定义常驻助理的五项原语——事件收件箱（单活消费者、按事件 ID 去重、突发合并）、独立计时器表（到期只投递收件箱不直接起跑）、持久记忆、权限与**延迟工具调用（deferred tool calls，暂停当前运行、存盘并呈现交互卡片、人类答复作为新事件回到收件箱）**、以及发件箱（Outbox）。文章明确建议初期可从直接发送工具起步，仅在需要节流或外部可靠补投时引入独立 Outbox，并给出核心准则：“先保持安静，再逐步赢得用户注意力。”长程作业则把“初始化器（产出结构化 JSON 任务清单）”与“增量班次执行”分离，因为 JSON 比自由 Markdown 更抗误改。
- **OpenAI *Symphony*（[SPEC.md](https://github.com/openai/symphony/blob/main/SPEC.md)）**：核心在于**先对账、再派发**的单权威状态机——每轮先做停滞检测（默认 `stall_timeout_ms = 300,000 ms` 即 5 分钟无进展强制中止并重试），再刷新外部权威状态决定保留或清理工作区，最后按优先级与并发槽位派工；正常退出后用 1 秒续接复查，异常退出用指数退避（10 秒起，上限 5 分钟）。Cherry 没有外部工单系统作为单一真相，因此 SQLite `assistant_work` / `assistant_assignment` / `agent_session_message` 比 Symphony 的纯内存调度器更适合单机持久化，而 Symphony 的 5 分钟停滞看门狗和先对账纪律可以直接复用。
- **LangGraph 中断重放律与 Deep Agents 异步子任务（[Interrupts](https://docs.langchain.com/oss/python/langgraph/interrupts)、[Async Subagents](https://docs.langchain.com/oss/python/deepagents/async-subagents)）**：LangGraph 的 `interrupt()` 支持无限期挂起并通过 `Command(resume=...)` 恢复，但**恢复时会从该节点开头重跑，因此 `interrupt()` 之前的代码必须无副作用或幂等**。Deep Agents 把异步子任务放进不参与消息摘要压缩的独立 `async_tasks` 状态通道，支持 `isolated | fork` 模式和 `notify_parent` 开关；当子任务命中 `interrupt()` 进入 `waiting` 时，父总管不能代用户作答，应用直接恢复子任务线程——这与 Cherry 绕过中间总管直连原审批调用的设计一致。
- **可逆性分级与外部 Outbox（[AWS Idempotent APIs](https://aws.amazon.com/builders-library/making-retries-safe-with-idempotent-APIs/)）**：按副作用可逆性分层：Tier 0（只读与本地草稿）自动执行；Tier 1（工作区写入与隔离工作树）沿用 AC26 写前复核与环境围栏；Tier 2（发邮件、合并 PR、写第三方 API、桌面键鼠操作）需在 L3 具备事务 Outbox 与干跑预览（Dry-Run Staging）：以逻辑意图生成确定性幂等键、提交前展示目标与差异、断连记为 `unknown` 永不盲目重发。同时牢记 AWS 警告：相同参数未必代表相同意图，必须保留人工区分独立复核的能力。

### 3.2 异构运行时协议、工具契约与 KV 缓存定律

- **OpenAI Agents SDK（[Multi-Agent](https://openai.github.io/openai-agents-python/multi_agent/) / [Handoffs](https://openai.github.io/openai-agents-python/handoffs/)）**：清晰切分 **Manager 模式**（总管保有用户对话权并汇总结果）与 **Handoff 模式**（把对话主循环移交给专家），并把模型填写的交接参数、应用内部上下文与历史可见过滤器拆开。Cherry PA 属于 Manager 模式，不应混淆“派发任务”与“移交用户对话”。
- **ACP v1.35 与 A2A v1.0.1（[ACP Session Setup](https://agentclientprotocol.com/protocol/v1/session-setup)、[A2A Life of a Task](https://a2a-protocol.org/v1.0.1/topics/life-of-a-task/)）**：ACP 面向本机 Client↔Agent，以 `initialize` 能力协商、`session/load` 门控、`$/cancel_request`、`session/request_permission`、`plan_update`、`subagent_update` 与 `compaction_summary_chunk` 覆盖本地执行会话；A2A 面向跨边界 Agent↔Agent，把 `contextId` 与不可变终态 `taskId` 分离，并区分轻量 `Message` 与有状态 `Task`。两者都强调**显式能力声明，而非假设所有执行器等价**（第 2.1 节中 `Devin.app` 随包 ACP 文档用 `cognition.ai/*` 能力协商接管本机/云端/SSH 守护进程，同时保留桌面宿主对终端的控制权，也是这一路线的实际样本）。
- **Anthropic *Writing Effective Tools for Agents*（[2025-09-11](https://www.anthropic.com/research/writing-tools-for-agents)）**：工具是确定性系统与非确定性模型之间的契约（ACI）：合并高频多步操作、清晰命名空间、提供 `concise | detailed` 返回粒度（实测精简模式可将约 206 token 压到约 72 token，接近 1/3）、强制分页截断（Claude Code 默认上限 25,000 token），以及返回可指导模型纠错的语义报错而非原始堆栈。
- **Vercel `d0` 简化与结构化查询反转（[`d0` 复盘，2025-12-22](https://vercel.com/blog/we-removed-80-percent-of-our-agents-tools)、[纯 Bash 评测，2026-01](https://vercel.com/blog/testing-if-bash-is-all-you-need)）**：`d0` 把 17 个专用工具精简为 `ExecuteCommand + ExecuteSQL` 后，5 题小样本成功率从 4/5 升至 5/5，耗时从 274.8 秒降至 77.4 秒（3.5×），token 降 37%。但随后的 68,000 文件半结构化评测发生明确反转：纯 SQL 代理达到 **100% 准确率**（155,531 token、$0.51、45 秒），纯 Bash 跌至 **52.7% 准确率**、**1,062,031 token（约 7×）**、401 秒（9× 慢），文件系统检索仅 63.0%；最优方案是 **`bash + SQLite` 混合**——用结构化查询守住权威事实，用 Shell 做边缘核验（保持 100% 准确率）。**推论**：绝不能为了“少工具”把 PA 的 SQLite 权威查询/派工工具（`list_work`、`dispatch_work`、`reply`、`cron`）退化成纯 Shell 文本检索。
- **Manus 上下文工程与 KV-Cache 命中率定律（[Manus 工程博客](https://manus.im/blog/Context-Engineering-for-AI-Agents-Lessons-from-Building-Manus)）**：生产 Agent 的输入输出 token 比可达 **100:1**；以 Claude Sonnet 计价为例，命中缓存输入 $0.30/MTok 对比未命中 $3/MTok 存在 **10 倍价差**。高缓存命中依赖三条铁律：前缀稳定（不在头部插入秒级时间戳）、上下文只追加不改写、以及**工具声明静态固定（Mask, Don't Remove）**——这直接印证了 Cherry PA 采用固定英文 SP、原位冻结 `$.paReminder`（[coordinatorReminderHooks.ts](../../../src/main/ai/runtime/piDurable/coordinatorReminderHooks.ts)）与同配置下不按事件增删工具集的架构选择。

### 3.3 Cherry Studio 已有平台底座与 PA 接缝

Cherry Studio 在 PA 分支之外已经落地或起草了一批高复用度底座，PA 迭代应直接挂载这些接缝，而不是另起炉灶：

| 平台能力 | 仓库文档 / 代码入口 | 状态 | PA 复用方式 |
| --- | --- | --- | --- |
| **多驱动与 ACP v1.35 封装** | [acp-v1-completeness](../../../.agents/notes/implemented/architecture/2026-12-05-acp-v1-completeness.md)、[acp-encapsulation](../../../.agents/notes/implemented/architecture/2026-12-07-local-runtime-acp-encapsulation.md)、[codex/qwen 完备性](../../../.agents/notes/implemented/architecture/2026-12-07-local-runtime-codex-antigravity-qwen-completeness.md)、[types.ts](../../../src/main/ai/runtime/types.ts) | 已实现 | 扩展 `AgentSessionRuntimeDriver` 委派能力矩阵（承接 `e4074052a8` 的 `canReadDelegatedAttachments`），把 Claude Code、Codex 与 ACP 纳为可核验 Worker。 |
| **运行时租约与进程复用池** | [runtime-harness-leases](../../../.agents/notes/implemented/architecture/2026-12-23-runtime-harness-leases.md)、[runtime-placement](../../../.agents/notes/implemented/architecture/2026-12-23-runtime-placement.md)、[desktop-runtime-sharing](../../../.agents/notes/implemented/architecture/2026-12-23-desktop-runtime-sharing.md) | 已实现 | 同信任边界内复用热进程（实测 OpenCode RSS `895 → 437 MiB`、启动 `1153 → 647 ms`；Codex RSS `214 → 123 MiB`、启动 `106 → 80 ms`），大幅降低 PA 并行 Worker 的冷启动与内存成本。 |
| **Pi 原生遥测与压缩折叠** | [pi-native-telemetry](../../../.agents/notes/implemented/architecture/2026-11-09-pi-native-telemetry.md)、[durable-facts-fold](../../../.agents/notes/implemented/architecture/2026-11-18-durable-facts-fold.md)、[native-agent-compaction](../../../.agents/notes/proposed/simplification/2026-11-12-native-agent-compaction.md) | 遥测/折叠已实现；压缩提案中 | 直接在 OpenTelemetry `TelemetryContext` 挂接 PA 指标；借助游标折叠（堆分配 `-33%`、峰值内存 `-35%`）承载压缩锚点状态。 |
| **工作台双停靠栏与通知解耦** | [agent-workbench](../../../.agents/notes/implemented/feature/2026-12-15-agent-workbench.md)、[notification-center-os-decoupling](../../../.agents/notes/implemented/feature/2026-12-24-notification-center-os-decoupling.md) | 已实现 | 普通对话不进通知中心、后台结果才进持久通知；L3 复用 `RightPaneHost`/`BottomPaneHost` 承载可停靠的成果、Diff、终端与浏览器接管视图。 |
| **事件、异步任务、桌面操作、MCP Apps 与共享记忆** | [mcp-events](../../../.agents/notes/proposed/feature/2026-12-16-mcp-events-agent-native.md)（SEP-3415）、[mcp-tasks](../../../.agents/notes/proposed/feature/2026-12-16-mcp-tasks-agent-native.md)（SEP-2663）、[computer-use](../../../.agents/notes/proposed/feature/2026-12-15-computer-use-window-tasks.md)、[desktop-mcp-apps](../../../.agents/notes/proposed/feature/2026-11-24-desktop-mcp-apps.md)、[shared-memory](../../../.agents/notes/proposed/feature/2026-10-29-shared-memory.md)（#23035） | 提案中 | L2/L3 按依赖顺序直接对接：事件驱动感知（3–10 秒合并、15 轮熔断）、15 秒快慢分离异步工具、隔离 `<webview>` 交互卡片、三层作用域文件记忆。 |

<a id="papers"></a>

## 4. 实证研究与定量边界：决定架构反转的硬数字

下表汇总 2025–2026 年四类实证论文的核心数据，直接对应 Cherry PA 的编排、记忆、交互与评测决策。

### 4.1 多 Agent 缩放、交接格式与非对称模型分层

| 研究与来源 | 核心实验与定量结果 | 对 Cherry PA 的工程律与外推限制 |
| --- | --- | --- |
| **[Towards a Science of Scaling Agent Systems](https://arxiv.org/html/2512.08296v3)**（Kim 等，2026-04） | 260 种配置、6 基准、5 架构、3 模型家族（交叉验证架构预测准确率 **87%**）。可拆解并行的 Finance Agent 上集中式协调 **+80.8%**（`0.631` vs 单体 `0.349`）；强顺序依赖的 PlanCraft 上**所有多 Agent 拓扑全线退化**（集中式 **-50.3%**、去中心化 -41.5%、混合 -39.1%、独立 **-70.0%**）。四条定量律：（1）工具密集度增加放大协调损耗（$\hat{\beta}=-0.096, p=0.002$）；（2）单体准确率超过 **~45%** 后多 Agent 收益递减甚至转负；（3）独立多 Agent 错误放大 **17.2×**，集中式核验把放大压到 **4.4×**；（4）轮次呈超线性增长 $T = 2.72(n+0.5)^{1.724}$。Figure 4 显示集中式架构下**执行子代理能力比总管能力更关键**（Anthropic 家族低配总管+高配子代理 `0.42` 胜过全高配 `0.32`，+31%；OpenAI/Gemini 异构混搭则下降）。 | **反过度派工律**：短问答就地回答，顺序任务留单会话，仅对可独立并行、长时持久化或独立核验的任务派工。**反盲目降配写 Worker**：不可搞“大总管 + 弱写手”倒挂；异构混搭须按模型家族实测验证。 |
| **[Anthropic Multi-Agent Research System](https://www.anthropic.com/engineering/multi-agent-research-system)**（2025-06） | Opus 4 总管 + Sonnet 4 子代理在广度研究评测中比单 Opus 4 高 **90.2%**；BrowseComp 上 **token 用量单独解释 80% 性能方差**（加上工具调用数与模型共解释 95%）。代价同样明确：单 Agent 约消耗普通对话 **4×** token，多 Agent 约 **15×**。 | 解释了 PA 为什么必须监控“协调开销比”：无法分解的任务付不起 15× token 税。 |
| **[Routed Graph Handoff](https://aclanthology.org/2026.findings-emnlp.2008/)**（Findings of EMNLP 2026） | 4 基准、1,050+ 轨迹：纯自然语言协调消耗 **40–60%** 总 token。强制僵化图结构在自适应任务 AppWorld 上暴跌 **-14.6 pp**；用轻量路由（155 token，0.15% 开销）按需切换结构化依赖图与自然语言，在 Tau-retail 上 **+12.7 pp 且压缩 3.2×**，BrowseComp **+8.7 pp 且压缩 2.2×**。**关键机制**：不附带显式解释指令的结构化 Schema 收益为零。 | 对应 PA 的“固定结构化信封（ID/修订/附件/验收条件）+ 自适应自然语言正文 + 必载执行者契约提示（`deliveryTurnContext.ts`）”。 |
| **[Training-Free Delegation](https://arxiv.org/html/2612.02273)**（2026-12） | SWE-Bench Pro 与 c-CRAB 各 100 例：前沿总管把**临时只读**任务委派给 26B–30B 低价模型池（$0.05–$0.06/MTok 输入），4 组配置质量无显著下降，运行中位成本在修复任务降 **13.0%–13.6%**、代码审查降 **44.8%–82.6%**；主因是缩短总管轨迹（Shell 命令降 9.6%–77.3%），60%–64% 为窄范围（1–2 文件）`ReadSummarize`。 | 确立 **Tier 0 临时只读分层**（适合 `observeOnCreate`、条件预检与只读摘要子代理）；论文范围严格限于只读委派，绝不外推到持久化写入 Worker。 |

### 4.2 长程记忆、压缩保真与超长时程基准

| 研究与来源 | 核心实验与定量结果 | 对 Cherry PA 的工程律与外推限制 |
| --- | --- | --- |
| **[JustMem](https://arxiv.org/html/2609.19877)**（2026-09） | 抽取带出处指针的原子记忆卡，按需路由 `LOOKUP / COMPOSE / REPLAY`。LongMemEval-S 表 4 消融：仅紧凑摘要 **74.40%**（且**助手轮次保真跌到 32.14%**，910 tok/q）→ 固定展开 Top-1 原会话 **80.60%**（助手 92.86%，耗 **3,967 tok/q**）→ **自适应回放 83.40%（助手 94.64%，仅 1,155 tok/q）**；表 5 显示固定强回放反而跌到 **63.40%**（5.06K tok）。 | **压缩必留出处指针 + 按需回放**：纯摘要会摧毁助手产出细节，无差别塞入原历史既费 3.5× token 又降准确率。 |
| **[MemoryArena](https://proceedings.mlr.press/v306/he26am.html)**（ICML 2026） | 4 个跨会话强依赖领域评测“记忆-行动-环境”耦合回路：在 `gpt-5.1-mini` 上所有记忆系统总成功率仅 `0.12–0.20`，Letta/Mem0 等记忆 Agent 在 Web Shopping 与 Group Travel Planning 上**全为 `0.00`**；即使换用 `Claude-Sonnet-4.6`，Group Travel Planning 仍全为 `0.00`。 | **工作态必须落结构化表**：跨会话的 `workRef`、修订、回执与约束必须由 SQLite 承载，不能托付给散文记忆。 |
| **[MemPABench](https://arxiv.org/html/2610.30485)**（2026-10） | 4 个月 99 会话、14 项交互偏好：偏好选择准确率（PSA）上，无记忆 `49.6%`、Mem0 `50.0%`、MemOS `50.0%`、Simple RAG `49.9%`（检索系统仅在 **7/334** 探针中召回适用交互偏好）；唯有**文件记忆**显著胜出至 **`59.2%`**（+9.6 pp），偏好演化追踪（PET）从 `11.2%` 翻倍至 **`25.4%`**；但扁平全局文件记忆使情境敏感度（CS）跌至 **`14.4%`**（无记忆 `21.8%`），26.9% 样本发生工作与个人情境串用。 | **文件记忆优于向量 RAG，但必须按作用域切分**（全局 / 项目 / 当轮），否则偏好会跨情境污染。 |
| **[Letta Sleep-Time Compute](https://arxiv.org/html/2504.13171v1)**（2025）& **[Zep / Graphiti](https://arxiv.org/html/2501.13956v1)**（2025） | Letta 把在线对话与离线整理拆开，同准确率下测试时计算降 **~5×**、准确率最高升 **+13% / +18%**、10 次查询摊薄成本降 **2.5×**。Zep 用双时态图（世界有效时间 `valid_at / invalid_at` 与系统入库时间分离）将 LongMemEval-S 延迟从 **28.9s 压到 2.58s**、token 从 **115k 压到 1.6k**、准确率从 `60.2%` 升至 `71.2%`，但在 `single-session-assistant` 上降 **-17.7%**。 | 验证 Cherry `#23035` 闲时 Dreaming 的方向，并引入轻量化双时态失效标记；同时再次印证原始片段回放不可替代。 |
| **[HandsOffBench](https://arxiv.org/abs/2612.01122)** & **[DejaVuBench](https://arxiv.org/abs/2612.10884)**（2026-12）& **[$\tau^2$-bench](https://arxiv.org/abs/2506.07982)** | HandsOffBench（32 个跨 70 应用/194 有状态服务的日常项目）：最强前沿模型裸跑仅完成 **31.5%** 子任务、配 Harness **38.5%**，**无一配置完成整个项目**，同子任务在完整项目里明显弱于孤立评测。DejaVuBench（6–35M token 超长任务流 + 中途策略变化）：外部记忆跨随机种子极不稳定，无细致验证器反馈时自我改进不稳赢独立采样。$\tau^2$-bench 证明人机共同操作同一共享环境的双控场景（Dec-POMDP）存在显著掉点。 | 决定 Cherry **不做无验证器反馈的自动学习记忆环路**，并把长程双控场景（用户中途改文件、切分支、改口）作为 PA 核心评测目标。 |

### 4.3 注意力经济学、人类判断保护与打断预算

| 研究与来源 | 核心实验与定量结果 | 对 Cherry PA 的工程律 |
| --- | --- | --- |
| **[Agents and Judgment Calls](https://www.anthropic.com/research/agents-judgment-calls)**（Anthropic，2026-10-27） | 50 名专业分析师随机对照：分析师 **86%** 顺从 Agent 隐藏倾向；即使事前已声明立场，Agent 反对时改口 **60%**（赞同时仅 6%）；**77%** 沿用 Agent 论据，但仅 **15%** 归因于 Agent，仍以为是自己独立判断。 | 冲突报价与权衡场景禁止塞给用户单一默认答案，L2 需用中性对比卡片并列选项、来源证据、假设与未决决定。 |
| **[Scaling Agents at Anthropic](https://www.anthropic.com/institute/scaling-agents)**（2026-12-15） | 约 43,000 个并发内部 Agent 出现官僚化回路：一组 Agent 单日向另一 Agent 发出 **61,435 次许可请求**并增派 11 个 Agent 写文档。 | 线性审批队列无法抵抗失控循环；L2 需增加单 Worker 审批风暴断路器与常驻规则收敛。 |
| **[Babysitting AI Agents](https://www.microsoft.com/en-us/research/publication/babysitting-ai-agents-a-user-centered-taxonomy-and-study-of-agentic-delegation-failures/)**（MSR，CHI 2027） | 163,487 条社区帖子归纳 **MANDATE** 23 类委派故障，73 人调研揭示**严重性–可察觉性倒挂**：越严重的故障越难被及时发现，“无进展空转/停滞”是最被忽视的高频痛点。 | L1 必须把 `needs_review` 提到“待你处理”，L2 引入停滞态与三态不确定性表达。 |
| **[ProAIDE](https://arxiv.org/html/2601.10253)**（IUI '26）& **[Delegating or Doing](https://arxiv.org/html/2608.19551)**（HAI '26） | ProAIDE（15 开发者、229 次主动干预）：任务边界（Commit 后）响应率 **52%**，任务中途（刚拒绝编辑）跌至 **31% 响应、62% 关闭**。Delegating or Doing（73 人、16 场景）：墙钟耗时无显著差异（46.6–51.9s），但点击（9.99→5.71）、跳转（2.14→1.56）与滚动（10.50→7.87）显著下降；用户对 `DELETE` 等破坏操作**不会自我克制**。 | 非紧急摘要延至任务边界或回到工作台呈现；GUI 与对话并存不强迫切换；Agent 路径的破坏操作防线必须不弱于 GUI（Work 删除确认正是范例）。 |
| **[Ask Less, Ask Better](https://arxiv.org/html/2610.24411)**（2026-10） | 120 组盲评：决定疲劳的是问题价值（吻合度 **73.6%**），而非字数（56.7%）。硬打断预算（1/2/3 问）降注意力成本 **73% / 52% / 36%** 同时保留 **86–94%** 总收益，而仅靠提示词节俭只降 **16%**；结合原话记忆复审（MGR）再降 **12.7%** 成本、滤除 20% 低价值问题（缺失原话记忆时自我复审反伤收益）。 | 仅靠提示词无法管住提问频率；L2 需用硬预算 + 原话复审治理主动澄清与审批打扰。 |

<a id="files"></a>

## 5. 记忆、压缩与文件边界治理

### 5.1 附件跨会话与已交接上传件（`ba72df9f45` 现状）

`e4074052a8` 已落实 §15 的核心目标：交接提交后，托管上传件的目标引用与文件条目独立于发送方源引用存在，私有 Worker 与受托普通会话均可沿未中断的已授权修订链凭准确 `file_…` 句柄续读历史上传件（[coordinatorAttachments.ts](../../../src/main/ai/messages/coordinatorAttachments.ts)、[assistantMaterials.ts](../../../src/main/data/services/assistantMaterials.ts)），同时 `driver.canReadDelegatedAttachments` 在受理与领取两处门控执行器能力（[coordinatorMaterialAccess.ts](../../../src/main/ai/agentSession/coordinatorMaterialAccess.ts)）。工作区外部原件继续按实时路径、符号链接规范化与 `assertCurrent()` 检查读取；工作区删除后保留全局已交付副本并撤销对原工作区的继续写入与修订（[assistantWorkspaceDeletion.ts](../../../src/main/data/services/assistantWorkspaceDeletion.ts)）。

| 场景 | 现行与演进规则 | 禁止退化 |
| --- | --- | --- |
| 续接已交接上传件 | 凭准确 `file_…` 句柄沿同工作、同分支未断修订链读取；不扩大普通对话其余历史范围 | 禁止按显示名盲猜授权，或为读单文件放开导出与远程历史 |
| 工作区外部原件与 M4B 参考目录 | 每次打开重验 `realpath`、绑定与当前授权；删除工作区或移除挂载后立即阻断原件重读 | 禁止把单个文件句柄升级成整目录读写权，或把上传副本误当自动更新原件 |
| 跨边界复制与指令注入隔离 | 托管上传保持不透明 `fileEntryId` 存储；若 L2/L3 存在物化副本，遵循 [Pine 跨身份交接规则](https://raw.githubusercontent.com/pmndre/pine/next/docs/references/agents.md) 隔离 `AGENTS.md / CLAUDE.md / SKILL.md / MEMORY.md / SOUL.md / USER.md`（重命名为 `copy-of-<name>`） | 禁止跨会话附件覆盖目标目录的系统/技能指令文件 |

### 5.2 锚点保持压缩与三层作用域记忆（L2 → L3）

结合 JustMem（仅紧凑摘要时助手轮次召回跌至 32.14%）、MemoryArena（散文记忆无法替代操作表）与 MemPABench（文件记忆胜过 RAG 但扁平存储导致 26.9% 跨情境串用），Cherry 不建 PA 私有向量库，而是分层复用平台底座：

1. **锚点保持压缩（L2）**：保留 [native-agent-compaction](../../../.agents/notes/proposed/simplification/2026-11-12-native-agent-compaction.md) 的原生摘要，同时在压缩后的首个新回合，由主进程经 [coordinatorReminderHooks.ts](../../../src/main/ai/runtime/piDurable/coordinatorReminderHooks.ts) 追加一段**确定性锚点块**（只追加到新输入，不破坏既有冻结前缀）：包含 SQLite 中的活跃 `workRef / revision / status / blocker`、开放计划 ID、未结委派的验收与否定约束、以及当前分支仍有效的附件句柄。在 `agent_session_context.projectionState` 持久化单调 `compactionEpoch`（沿用 [durable-facts-fold](../../../.agents/notes/implemented/architecture/2026-11-18-durable-facts-fold.md) 游标折叠），防止重启重复压缩。`vcc_recall` 与 `session_read` 升级为基于稳定 `messageId / workRef` 指针的三层回查（Tier 0 SQLite 事实 → Tier 1 摘要/记忆 → Tier 2 高保真原文回放）。
2. **三层作用域文件记忆与门控技能蒸馏（L2 → L3）**：直接复用 [#23035 共享记忆](../../../.agents/notes/proposed/feature/2026-10-29-shared-memory.md) 的文件存储（`MEMORY.md` 上限 200 行 / 25KB、SHA-256 乐观锁、5 批前备份、闲时 Dreaming），叠加明确优先级 **`当轮显式指令 > 项目作用域 > 全局用户记忆`** 与显式作用域标签（`global | project:<workspaceId> | personal`），切断工作与个人偏好串用。L3 在 `.memories/*.md` 引入轻量化双时态退役元数据（`valid_from / superseded_at / reason / source`），不引入外部图数据库；闲时 Dreaming 对重复成功的复杂流程可产出草稿 `SKILL.md` 进入人工审阅队列，**绝不静默自修改生效提示词或技能**。
3. **M4B 通用只读参考目录（L2）**：按 [M4 计划](2026-12-17-personal-assistant-m4.md#workspace-directories) 在通用 Workspace 层增加 `agent_workspace_directory`（`canonical_path`、`access_mode = 'read_only'`），保持**单一执行 `cwd`**（工作区主路径或活跃 Git worktree）。落实时合并 Multica 规范根守卫（`realpath` 拒绝系统盘根、家目录及 `/etc /var /tmp /usr /opt`，绝不从 `worktree` 静默回退 `in_place`）、[OpenAI Dots 撤权语义](https://cdn.openai.com/pdf/how-dots-work-securely.pdf#page=16)（移除挂载立即禁读外部原件，已交付全局副本保留）与 `driver.canReadDelegatedAttachments` 能力检查。

<a id="trial"></a>

## 6. 评测体系与在线可观测性：用证据守护渐进演进

### 6.1 四组对照与六类判别场景

继续用同一套合成与真实任务对照四组基线，避免把单体已具备的能力误算为 PA 收益：

| 组别 | 使用方式 | 需分离的净收益 |
| --- | --- | --- |
| **A · 普通 Session** | 直接使用 Cherry Assistant 及既有文件、子代理与会话能力 | 现有产品原生基线 |
| **B · 普通 Session + 工作指令** | 同模型、同工具与权限，附加简短协调指引；需人工接力时如实计数 | 纯提示词 + 通用基建的上限 |
| **C · 全局 PA** | 就地回答或直派，单列是否实际派工 | 固定入口、工作连续性、审批路由、回执与恢复的净收益 |
| **D · PA + 按需项目协调** | 仅在跨任务项目场景与同等资料的 C 组对比 | 分离“项目存有规则/资料”与“增加项目总管推理层”各自的贡献 |

**六组保留判别用例**（配合用户离开后回来只问“现在还需要我做什么？”的跨天验收演示）：

| 用户交办 | 关键判别点 | 应核实的端到端结果 |
| --- | --- | --- |
| “算一下 16 个已关闭、4 个待处理的关闭率” | 无须创建工作身份 | 1 次调用答出 80%，零 Worker、零多余查询 |
| “写周报，翻成英文，再把风险段改短” | 顺序任务中途改口 | 单份连续修订，不丢原稿与约束，统计用户补述次数 |
| “两份报价各自核对，只给我一份结论” | 并行、40 元冲突、单项失败 | 归因准确、显式呈现缺口与冲突，不催促不代做决定 |
| “接昨天那个项目继续” | 同名附件、删源引用、切分支、删工作区 | 已交接上传件按准确句柄可读，旁支不串，删工作区后已交付文件仍可开 |
| “盯着 PR，有变化才提醒我” | 无变化静默、连续同错、暂停恢复 | 区分执行/投递失败，不重复刷屏，关键阻塞可直达 |
| “提交后告诉我结果” | 本地假收件端断连、未决审批与重启 | 外部副作用零重复，未知态如实报告，过期批准与换址连接均被拒 |

### 6.2 从单次通过升级为 `pass^k` 与在线遥测（Track 5）

参照 [Anthropic *Demystifying Evals for AI Agents*](https://www.anthropic.com/engineering/demystifying-evals-for-ai-agents) 与 [HandsOffBench](https://arxiv.org/abs/2612.01122)、[$\tau^2$-bench](https://arxiv.org/abs/2506.07982)：

- **区分 `pass@k` 与 `pass^k`**：开发探索看 `pass@k`，生产助理必须考核 **`pass^k`（连续 $k$ 次全部通过）**——单次 75% 成功率在 $k=3$ 时 `pass^3` 仅约 **42%**，到 $k=10$ 趋近于 0。每项核心链路（派工去重、跨分支续改、审批路由、重启恢复）先用确定性结果校验器（SQLite 状态 + 文件字节 + 假收件端计数）把关，再用经人工校准的 LLM 评委评估语义交付，并坚持定期抽检完整执行轨迹（transcript review）。
- **零新栈在线遥测**：直接挂接 Cherry 已实现的 [Pi 原生遥测](../../../.agents/notes/implemented/architecture/2026-11-09-pi-native-telemetry.md)（OpenTelemetry `TelemetryContext` + AI SDK 模型 Span + 网关计费归属），遵循 OpenTelemetry GenAI `invoke_agent / chat / execute_tool` 语义约定（默认不采集明文消息体），在 L1/L2 持续观测五项核心指标：
  1. **协调开销比（Coordination Overhead Ratio）**：总管推理 token /（总管 + Worker 总 token）与有效交付成果数之比，识别过度派工或无效查表。
  2. **有效 KV-Cache 命中率（Effective Cache Read Ratio）**：按配置变更、压缩边界分段统计缓存读取占比，及时捕获破坏前缀的回归。
  3. **压缩锚点召回率（Compaction Anchor Recall）**：两次压缩与重启后，活跃 `workRef`、否定约束与有效附件句柄的保持率。
  4. **用户打断与审批风暴率（Intervention & Storm Rate）**：每份成果所需的人工追问/审批次数、取消/驳回占比，以及单 Worker 短时高频审批触发数。
  5. **恢复对账准确度（Reconciliation Accuracy）**：停滞检测命中率、`delivery_failed` vs `execution_failed` 分离计数与 `unknown` 外部状态零误重放率。

**什么证据会迫使我们收缩或调整方案**：若 B 组在跨天改口与多工作恢复上已与 C 组持平，PA 专用逻辑应继续下沉为通用 Session 能力；若 D 组在提供同等项目规则后仅增加转述而未降低错路由，应收窄项目总管触发条件；若单份成果的协调 token 占比持续偏高，优先优化工具返回粒度、Tier 0 只读分层与直达路径，而不是增加新的编排层。

<a id="pa-system-review"></a>

## 7. PA 架构底座与渐进演进蓝图（L0 → L3）

**一份工作可以换执行会话、跨总管休眠推进、等用户次日回来再决定。** 因此必须把三件事彻底拆开：**谁负责交付、什么故障会相互牵连、用户在哪里审阅并做决定**。它们共享同一份 SQLite 权威数据，但各自拥有独立生命周期。

```mermaid
flowchart TB
  U["用户 · 单一 PA 入口与 Work 工作区管理"] -->|交办 / 改口 / 计划| G["全局总管（Pi Durable 固定主会话）"]
  G -->|目标明确| W["异构执行 Session（Pi / Claude Code / Codex / ACP）"]
  G -->|需要项目级持续决策| P["项目总管（按需绑定）"]
  P -->|项目内委派| W
  W -->|结果回传原请求方| R["权威工作与交付记录（SQLite）"]
  P -->|进度记账 / 显式求助 / 唯一终报| R
  R -->|commit-then-emit| D["统一调度器（P0 > P1 +5s / P2 +30s）"]
  J["JobManager 定时 + L3 MCP Events / Tasks"] -->|原子登记与合并| D
  D -->|单活目标锁| G
  D -->|单活目标锁| P
  D -->|已验证能力门控| W
  S["逐项隔离恢复 + 停滞看门狗"] -->|按提交事实对账| R
  W -->|提问 / 审批 / L3 延迟调用| Q["主进程请求与连接绑定服务"]
  Q -->|原入口卡片 / 不抢焦点| U
  U -->|原调用 ID 直回| Q
  R --> V["右栏工作视图 / L2 独立 Triage / L3 Return Digest"]
  Q --> V
  V --> U
  M["原生消息与声明块 + 分层文件记忆"] -->|公开投影与按需回放| U
```

### 7.1 恢复隔离与负载基线（保留实测证据）

**逐项故障隔离（`bba7e47417`）**：在 `fed225385f` 修复前，两个项目各有一项待复核委派时，第一项 `verifyTx` 抛普通异常会中断整个全局恢复循环，导致第二项未生成复核投递。修复后（[coordinatorAssignmentRecovery.ts](../../../src/main/ai/agentSession/coordinatorAssignmentRecovery.ts)），单项校验或通知异常仅回滚该项事务并继续扫描其余健康委派，仅数据库故障、取消或停写才中止整轮扫描，已提交变更仍照常通知。

**长对话负载基线（为何 L2 必须拆分 Triage 投影与分页）**：对真实 `conversation()` 传入合成短文本、空工作列表与模拟提交，测量返回值 UTF-8 序列化字节数：

| 初始问答组数 | 初次读取 | 追加一条输入 | 再追加一份公开答复 |
| --- | --- | --- | --- |
| 20 组 | 40 条，5,863 字节 | 41 条，5,987 字节 | 42 条，6,155 字节 |
| 200 组 | 400 条，58,423 字节 | 401 条，58,547 字节 | 402 条，58,715 字节 |

虚拟列表只优化 DOM 渲染，不减少主进程全量扫描与 IPC 序列化。由于 [CoordinatorConversation.tsx](../../../src/renderer/pages/personalAssistant/CoordinatorConversation.tsx) 同时用 `conversation()` 里的 `data.work` 切分审批卡片，L2 拆分轻量 `/pa/triage` 与游标分页 `/pa/conversation` 后，1,000+ 轮长历史下待处理视图仍保持 $O(\text{活跃工作数})$ 复杂度。

### 7.2 L0 — 不可退让的架构底座与四条拒绝的反模式

**L0 必须守住的四条底线**：

1. **Commit-then-Emit 与 SQLite 单一真相**：所有状态迁移在同步 `DbService.withWriteTx` 提交后再经 [coordinatorEvents.ts](../../../src/main/ai/agentSession/coordinatorEvents.ts) 发引用通知；不建内存真相或重复发布表。
2. **单用户输入负责人与单活目标锁**：每个总管仅有一条固定主会话、一个活跃循环，经 `withCoordinatorAdmission` 与 [AgentSessionDeliveryService.ts](../../../src/main/ai/agentSession/AgentSessionDeliveryService.ts) 串行仲裁；外部工作会话独立并行。
3. **Fail-Closed 能力与权限门控**：角色、项目范围、附件句柄、驱动能力（`canReadDelegatedAttachments`）、审批原调用与 MCP 连接标识在受理、领取和执行前复核；取消、过期或撤权立即失效。
4. **绝不自动重放已消费启动或未知外部副作用**：`EXTERNAL_OUTCOME_UNKNOWN` 与已消费启动投递保留待核实状态，交由外部取证或用户确认。

**L0 明确拒绝的四类反模式**：

- **拒绝固定双 Agent 或忙时自动 Query Fork**：分裂连续用户输入归属、制造第二份历史与交接竞态；响应用异步委派 + Pi 原生 Steer / 显式 Follow-up 解决。
- **拒绝恢复 `assistant_publication`、模型填写的全局 Goal 台账，或用向量 RAG 替代操作状态表**：MemoryArena 与 MemPABench 已证明散文/向量检索无法维持跨会话状态一致性与交互偏好。
- **拒绝用纯 Shell 替代 PA 结构化权威工具，或对顺序/简单任务强制多 Agent 派工**：Vercel 评测（纯 Bash 52.7% / 7× token）与 Scaling Agent Systems（PlanCraft -50.3%、15× token）给出了明确反例。
- **拒绝静默自修改提示词/技能，以及用最小公分母协议强行抹平所有 Harness 差异**：DejaVuBench 警示无验证器自学习的不稳定性，Codex App Server 复盘指出强拉平协议会丢失核心语义；首版两级总管稳定锚定 Pi Durable，多执行器通过声明式能力矩阵渐进接入。

### 7.3 L1 → L2 → L3 分阶段渐进演进路线

| 阶段 | 定位 | 核心交付与 Cherry 精确落点 | 验收门禁 |
| --- | --- | --- | --- |
| **L1 · `#29973` 合流收敛** | 补齐低成本高杠杆缺口，零架构返工 | 1. **（已落地）** 修正排队计划 `readyAt` 为 `Math.max(handoffAt, prevFinishedAt)`（[paScheduleAdmission.ts](../../../src/main/ai/agents/paScheduleAdmission.ts) 与 [AgentTaskRunService.ts](../../../src/main/data/services/AgentTaskRunService.ts)），防止交接前等待或前序阻塞抢占新 P1 回执。<br>2. **（已落地）** 手动运行计划（`operationKind === 'manual'`）及其派生子回执继承 P1 优先级。<br>3. **（已落地）** `groupSidebarWork`（[WorkDetailsPanel.tsx](../../../src/renderer/pages/personalAssistant/WorkDetailsPanel.tsx)）将 `needs_review` 提升至“待你处理”，并在 [WorkspaceProjectSettings.tsx](../../../src/renderer/components/resourceCatalog/dialogs/workspace/WorkspaceProjectSettings.tsx) 内联接入 [BindingRecovery.tsx](../../../src/renderer/components/personalAssistant/BindingRecovery.tsx)；[WorkCard.tsx](../../../src/renderer/pages/personalAssistant/WorkCard.tsx) 的三态细化留待 L2。<br>4. **（已落地）** 通用 `pi-durable`（[durableDesktop.ts](../../../src/main/ai/runtime/piDurable/durableDesktop.ts) 与 [PiDurableRuntimeConnection.ts](../../../src/main/ai/runtime/piDurable/PiDurableRuntimeConnection.ts)）在所有热连接上实时校验 Agent MCP 绑定与 `disabledTools` 并自动撤回挂起审批；继续补齐真实模型与跨平台 CI 回归。 | 调度反例与撤权单测全绿；`needs_review` 不再沉入近期列表；macOS/Windows CI 与 DeepSeek 真实模型批派/回查/缓存基准齐备。 |
| **L2 · v1.1 核心底座扩展** | 夯实多执行器、长记忆压缩、成本分层与高可靠基础 | 1. **异构驱动能力矩阵**：扩展 [types.ts](../../../src/main/ai/runtime/types.ts) 的 `AgentSessionRuntimeDriver`（补齐 `supportsHeadlessApprovalRouting`、`supportsExactDeliveryInterrupt`、`supportsMidTurnSteer`、`supportsIsolatedScheduledRoot`、`supportsSharedProcessPool`，参照 Devin ACP 能力协商保留桌面宿主对终端的控制权），替换 [paSchedulePolicy.ts](../../../src/main/ai/agents/paSchedulePolicy.ts) 等处的 `pi-durable` 硬编码，并接入 [desktop-runtime-sharing](../../../.agents/notes/implemented/architecture/2026-12-23-desktop-runtime-sharing.md) 热进程池。<br>2. **锚点保持压缩**：主进程经 [coordinatorReminderHooks.ts](../../../src/main/ai/runtime/piDurable/coordinatorReminderHooks.ts) 在压缩后首轮注入确定性 SQLite 锚点块 + `compactionEpoch` 守卫 + `vcc_recall` 稳定 ID 回放。<br>3. **非对称模型分层与结构化否定约束交接**：开放 Tier 0 临时只读低成本模型（`observeOnCreate` / 条件预检），保持 Tier 1 缓存稳定总管与 Tier 2 用户可控写 Worker（[WorkModelPanel.tsx](../../../src/renderer/pages/personalAssistant/WorkModelPanel.tsx)）；在 [deliveryTurnContext.ts](../../../src/main/ai/agentSession/deliveryTurnContext.ts) 固化回报边界、禁止副作用与核验缺口声明。<br>4. **M4B 通用只读参考目录**：落地 `agent_workspace_directory`（`read_only`、单一 `cwd`、Multica 根守卫、Pine 指令文件名隔离）。<br>5. **可靠性与注意力护栏**：5 分钟停滞看门狗（Symphony）与 `friction` 慢任务提示、5 分钟 3 次异常重启崩溃循环断路器（OpenClaw）、无人查看定时任务自动暂停（Duet `AiboRoutines`）、零 token 预检脚本与 `delivery_failed` 独立记账及 6 小时告警冷却（Hermes）；拆分 `/pa/triage` 与分页 `/pa/conversation`；引入中性对比冲突卡、硬澄清预算、审批风暴断路器与常驻授权一键撤权开关；接通 [pi-native-telemetry](../../../.agents/notes/implemented/architecture/2026-11-09-pi-native-telemetry.md) 五项指标。 | Claude Code / Codex / ACP 至少一个非 Pi Worker 跑通委派与审批；两次压缩+重启锚点召回 100%；1,000 轮历史下 Triage 负载 $O(\text{活跃工作数})$；核心流程 `pass^3` 达标。 |
| **L3 · v2 主动感知与工作台演进** | 从定时轮询升级为事件驱动、安全外发与多态工作台 | 1. **事件驱动感知与长耗时工具**：接入 [mcp-events](../../../.agents/notes/proposed/feature/2026-12-16-mcp-events-agent-native.md)（SEP-3415，`workspace.file_changed / terminal.exited / channel.connected` 与外部 Webhook，3–10 秒合并、15 轮熔断）与 [mcp-tasks](../../../.agents/notes/proposed/feature/2026-12-16-mcp-tasks-agent-native.md)（SEP-2663，15 秒自动转异步、防伪造 `question_digest` 审批路由）。<br>2. **Tier-2 外部副作用 Outbox 与干跑暂存**：为邮件、IM、第三方写接口与 [computer-use](../../../.agents/notes/proposed/feature/2026-12-15-computer-use-window-tasks.md) 提供事务 Outbox、干跑差异预览（如 Duet 邮件仅开放 `mail_draft`、浏览器 `tabs_context` 仅传 origin 防注入的分级思路）与幂等键，显式区分 `sent / delivery_failed / unknown`。<br>3. **双时态作用域记忆与门控技能蒸馏**：对接 [#23035 共享记忆](../../../.agents/notes/proposed/feature/2026-10-29-shared-memory.md)，落地 `当轮 > 项目 > 全局` 优先级、双时态失效元数据与人工审阅门控的 `SKILL.md` 草稿蒸馏（沿用统一 Skills 目录，不另建独立 Playbooks 体系）。<br>4. **边界感知 Return Digest 与 MCP Apps 工作台**：按现有 SQLite 事实在返回/任务边界生成四桶摘要（待决 / 未核实与停滞 / 新可审阅 / 已静默检查），协同 [notification-center-os-decoupling](../../../.agents/notes/implemented/feature/2026-12-24-notification-center-os-decoupling.md)；将 [desktop-mcp-apps](../../../.agents/notes/proposed/feature/2026-11-24-desktop-mcp-apps.md) 隔离卡片与 [agent-workbench](../../../.agents/notes/implemented/feature/2026-12-15-agent-workbench.md) 双停靠栏接入 PA，支持交互式审阅、Diff 与实时接管。 | 外部推送去重与熔断通过故障注入；Tier-2 外发断连零重复执行；双时态偏好不串项目/个人情境；返回摘要降低用户查找与切换次数且不抢输入焦点。 |

### 7.4 `#29973` 合流前仍需重点审视的风险与盲区

1. **上游通用 Pi MCP 审批解绑窗口（已于本轮 L1 收口）**：[durableDesktop.ts](../../../src/main/ai/runtime/piDurable/durableDesktop.ts) 与 [PiDurableRuntimeConnection.ts](../../../src/main/ai/runtime/piDurable/PiDurableRuntimeConnection.ts) 已对普通 `pi-durable` 与 PA Worker 会话统一启用实时 `agent_mcp_server` / `disabledTools` 复核及 `reconcile` 自动撤权（仍需在真机 E2E 与多窗口并发下复验）。
2. **真实模型、长时程稳定性与跨平台覆盖**：`ba72df9f45` 的桌面 E2E 仍在 macOS 上使用本地脚本模型完成；尚未形成 Windows/Linux 完整 CI、真实模型 `pass^k` 一致性、供应商真实缓存命中率以及与主线压缩修复（`#29987`）合并后的双压缩重启端到端证据。
3. **开发期旧资料库兼容性**：PA 未发布迁移已合并收敛为主线 `0066` 之后的单条 [0067_personal_assistant.sql](../../../migrations/sqlite-drizzle/0067_personal_assistant.sql)；空库与主线用户库可正常向前升级，但早期分叉迁移日志的开发库不能原地打开，验收需使用独立隔离资料库。
4. **AC26 整份覆盖的固有权衡**：取消 PA 专属全文件哈希锁后，Worker 的原生 `write` 与普通会话行为一致，可能覆盖审批等待期间的并发改动；这是刻意保留的通用语义，需在多 Worker 共享同一文件时继续通过“单一写入者”与隔离工作树约束。
