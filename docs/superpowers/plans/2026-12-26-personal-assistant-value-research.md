# Cherry Studio Personal Assistant 值得保留什么

2026 年 12 月 26 日 · 产品与工程调研 · 供 [#29973](https://github.com/CherryHQ/cherry-studio/pull/29973) 评审，未改变[已确认的技术方案](2026-12-16-personal-assistant-technical-design.md#pa-session-boundary)

**结论。** 建议保留一个长期入口、按需项目协调、独立执行会话、可追踪的结果和在同一入口处理待确认操作的能力。继续由 Session 负责模型调用、文件处理和工具执行。暂停扩大总管的执行范围，先回答一个可测量的问题。**在结果同样正确的前提下，用户能否少做几次查找、搬运、催办和核对？**

这个问题可以被证伪。如果普通 Cherry Assistant 加上相同工具与简短指令，就能同样可靠地恢复工作、接受改口、处理审批和交付，那么对应的 PA 专用逻辑应当退出。对短问题，直接回答应该赢。

[本地证据](#cherry-evidence) · [产品对照](#products) · [工程与协议](#engineering) · [研究结果](#papers) · [附件决策](#files) · [验证设计](#trial) · [整体架构复盘](#pa-system-review)

**取证范围。** 以 [PA 38075de65e](https://github.com/CherryHQ/cherry-studio/tree/38075de65e3028cb82e9fdb098c92e49c85fe5ef) 和 [main 10c5a877ab](https://github.com/CherryHQ/cherry-studio/tree/10c5a877ab56c4b38b66344b661af3a24a161100) 为本地比较基准。公开资料优先选择 2026 年官方帮助、设计复盘、开放源码、正式论文和可读全文的预印本。动态文档和分支链接以调研时内容为准。官方文档说明产品承诺，工程博客反映特定实现，单个实验的数字不能作为 Cherry 的预计收益。没有推测闭源产品的 Agent Loop 数量。

<a id="cherry-evidence"></a>

## 1. 如果拿掉 PA，工作会回到谁手里

假设用户说“盯一下这个 PR 的 CI，失败先和主线对照。只告诉我需要决定的事。今天先别合主线。”稍后又发来“那条测试我自己修了，只看其余失败”。

| 到达的事件 | 普通会话已经可以做什么 | 跨会话仍需有人负责的事情 |
| --- | --- | --- |
| 用户首次交办 | 找会话、发送消息、运行工具、请求异步完成回执 | 确定哪一份工作承接这个 PR，保留“不合主线”的要求，告诉用户去哪里看进展 |
| 两个检查先后结束 | 各会话返回各自事实 | 区分主线已有失败与新回归，核对两份证据，决定是否值得打扰用户 |
| 用户中途改口 | 向运行中的会话发送追加输入 | 找到仍受影响的工作，把新指令送到正确分支，避免旧回执让已撤回的工作重新启动 |
| 用户离开后需要决定 | 执行器按工具策略产生审批 | 把具体选择送到用户正在看的入口，回复绑定原调用，其他工作可以继续 |
| 应用重启，远端操作结果不明 | 恢复有依据的上下文，读取已保存的消息 | 区分缺少回执与动作没有发生，先核实外部结果，避免重复外发 |

这个例子是评测场景。Cherry 桌面进程退出期间不会继续本地执行，重启后的接续和云端常驻应分开评估。

### 先确定普通会话的基线

主线的 [session_send](https://github.com/CherryHQ/cherry-studio/blob/10c5a877ab56c4b38b66344b661af3a24a161100/src/main/ai/mcp/servers/agentCollaboration.ts#L412-L424) 已支持选择接收会话和请求完成回执。[普通协作工具](https://github.com/CherryHQ/cherry-studio/blob/10c5a877ab56c4b38b66344b661af3a24a161100/src/main/ai/mcp/servers/agentCollaboration.ts#L92-L116)对后台回合的发现和续派有边界。一个可比较的低成本基线是启用这些工具的 Cherry Assistant。只证明“子会话能回消息”不足以证明 PA 值得维护。

### 哪些工作留下了可验证的价值

| 已有投入 | 当前可以检验的效果 | 尚未证明的事 |
| --- | --- | --- |
| [版本和派工回执](../../../src/main/ai/agentSession/__tests__/coordinatorDispatch.test.ts) | 同一输入内先建稿再修订，精确重交能取回原回执，旧版本不能改写新稿 | 模型换一种说法重提同一意图时是否仍能避免额外工作 |
| [委派责任与恢复](../../../src/main/ai/agentSession/__tests__/coordinatorRecovery.test.ts) | 上级结束当前回合后仍可找回子工作。外部结果未知的处理与重放分开 | 真实用户跨天工作中节省了多少催办 |
| [回执路由](../../../src/main/ai/agentSession/coordinatorReply.ts)与[响应检查](../../../src/main/ai/toolApproval/piCoordinatorApproval.ts) | 普通进度可只记账，求助可唤醒。等待审批期间须验证原操作仍有效 | 用户是否更少错过真正重要的决定 |
| [项目与全局桌面场景](../../../tests/e2e/smoke/personalAssistantProjects.test.ts) | 同名工作、乱序结果、项目交接及审批能在脚本模型下分开处理 | 非 Pi 执行器、用户实际切换频率以及自然语言决策稳定性 |

### 哪些投入确实走了弯路

- **有些实现可以退休。** 如果模型需要手工维持内部编号，或文件已经有目标引用却仍得沿两级会话找回源消息，额外成本很难转化成更好的交付。历史研究投入不能作为继续维护这些分支的理由。
- **有些实验留下了反例。** 派工成功后强制结束当前回合曾能省下推理，却会漏掉同轮未回答的问题或下一项派工。[当前原生用例](../../../src/main/ai/runtime/piDurable/PiDurableRuntimeConnection.native.test.ts#L1584-L1689)保留了同轮继续、批量纠正与原样重交的边界。删掉错误策略后，这些约束仍然可用。
- **有些价值还没验证。** 有项目上下文不等于每个项目都需要第二次推理。要分开检验项目资料、项目固定会话和项目总管自主决策各自的增益。普通 Session 也能做的事，不要求绕一层证明 PA 存在。

### 两笔容易算错的账

**第一笔是工程量。** [最近一次委派改造](https://github.com/CherryHQ/cherry-studio/commit/38075de65e3028cb82e9fdb098c92e49c85fe5ef)在 `src/main` 排除测试后新增 119 行、删除 121 行。净少两行，模型却不用再编 `item`，续改只需引用所见的 `delivery_id`。工作身份、版本、权限和防重仍由工程保证。整个分支在会话、运行时、流管理、审批四个目录仍修改了 44 个已有生产文件。参见[范围与已复现问题](2026-12-16-personal-assistant-technical-design.md#pa-session-audit)。接口变简单和普通会话不受侵入是两个独立目标。

**第二笔是模型成本。** 以下重新统计既有合成任务的本地记录。本轮没有发起新模型请求，历史结果不等于最新分支的表现。

| 旧版受控实验 | 每组 5 个独立 Worker 的请求总数 | 单个 Worker 请求中位数 |
| --- | ---: | ---: |
| 只要求核算 | 5 | 1 |
| 只要求核算，补充自动回传说明 | 5 | 1 |
| 要求核算后向项目总管汇报 | 59 | 11 |
| 同样要求汇报，补充只写最终答复、系统自动回传的说明 | 5 | 1 |

在 [1390d8d66c](https://github.com/CherryHQ/cherry-studio/commit/1390d8d66c7f04423c12494ea399460e5c172a93) 的这批历史记录中，总管由脚本控制，Worker 使用 DeepSeek-Flash。第三组的 5 个 Worker 都调用了工具，第四组均未调用。20 个结果都正确，两批测试在结果落盘后均遇到退出超时。没有固定随机种子，且提示加在任务正文里。它支持“交接责任不清会诱发额外动作”这一解释。当前代码已将[回传说明放入可信的投递提示](../../../src/main/ai/agentSession/deliveryTurnContext.ts#L21-L29)，仍需在同一新版本重测。

另一次双 CSV 验收中，按实际会话归并可计量请求。早期一轮总管 22 次、Worker 合计 9 次，另有 1 次网络请求缺少用量，达到上限而中止。附件反馈改进后的单次对照为总管 10 次、Worker 合计 11 次，正常结束。总管 `list_work` 从 12 次变成 2 次，后一次仍有 4 次读取原附件被拒。**如果只看总请求，就会漏掉 Worker 请求增加和总管缺少核验材料这两个事实。** 两轮结束条件不同，不能据此计算稳定的节省比例。

<a id="products"></a>

## 2. 同类产品把精力投入了哪里

### 最接近 Cherry 的两条路径

**Claude 将全局与项目分开。** [新版 Projects 的设计说明，2026-09-17](https://claude.com/resources/articles/projects-redesigned)和[当前使用文档](https://code.claude.com/docs/en/claude-projects)描述了一个项目对话，快速问题可以就地回答，相关工作进入已有线程，独立工作开新线程。用户可看待处理事项，也能进入具体线程。线程还可以自行拆分工作。云端线程与本地线程使用不同的工具、权限和记忆条件。经典 Projects 仍是另一种产品形态，见[官方说明](https://support.claude.com/en/articles/9517075-what-are-projects)。

[Duet 帮助](https://support.claude.com/en/articles/17631495-get-started-with-claude-duet)说明用户可以选择它能访问的项目，并让它接续 Claude Code 会话与 Cowork 任务。[Duet 团队复盘](https://claude.com/resources/articles/claude-duet-waitlist-lifted)强调推迟非紧急提醒、减少不必要的问询以及让人接管卡住的工作。**全局入口和项目协调可以同时存在，项目总管无须出现在每次调用路径上。** 官方没有据此证明 Cherry 应复制其内部实现。

**OpenAI 把一个入口与多处执行结合。** [Dots 的官方示例](https://developers.openai.com/training/walkthroughs/dots/work-and-codex)演示一份演示稿交给 ChatGPT、一个应用交给 Codex。用户可以在 Dot 对话里提出修改、让它验收两份成果，也可以进入原任务线程继续。这里值得借鉴的是总管会检查成果是否符合要求。对 Cherry，工作详情应允许核实材料和结果，首版不需要因此给每个新 Worker 开一个聊天入口。

两者有重要差异。Claude Projects 的特定工具批准仍须在执行线程处理，在总管聊天中说“继续”无法替代它。Cherry 已有把原请求带回用户入口的设计。这是可检验的差异化能力，前提是操作、会话、用户决定和失效条件始终对应。

### 再看八种不同的选择

| 产品或项目 | 一手证据 | 对 Cherry 的启发及限制 |
| --- | --- | --- |
| Perplexity Computer | [Automations](https://www.perplexity.ai/help-center/en/articles/11521526-perplexity-tasks)多数后台运行从无历史的独立环境开始，依赖原会话时采用保留上下文的路径。无新意时可以静默 | 计划属于谁、执行要带什么、何时通知应分开。不能由计划挂载对象推断必须注入全部历史 |
| Grok Bot | [1.0 发布](https://grok.com/news/grok-bot-1-0)强调主动跟进和需要判断时找人。[审批文档](https://docs.grok.com/grok-bot/security/approvals-and-auto-review)把能力设置与风险复核分开 | 主动跟进仍需工程权限边界。独立审核模型的存在不能证明必须配一个双向聊天 Agent |
| Linear | [Agent Interaction](https://linear.app/developers/agent-interaction)区分创建会话、用户续问和可被替换的临时活动 | 用户要的是进展和可回答的问题。加载文案可以短暂，决定和成果要能找回 |
| Cursor Automations | [工程案例](https://cursor.com/blog/automations)说明代码审查可在每次推送触发，过滤已经讨论过的发现，只在值得关注时提醒 | 计算频率可以高于打扰频率。内部团队经验不能直接给出个人助理的提醒阈值 |
| DS-Bot | [上游 README](https://github.com/Fei-Craft/DS-Bot/blob/main/README.md#L71-L87)采用持续身份与分段上下文。群组有默认应答者，用户仍能点名成员和引用其他聊天 | 默认入口清晰和用户可改变处理对象可以并存 |
| Multica | [项目资源](https://github.com/multica-ai/multica/blob/main/apps/docs/content/docs/project-resources.mdx)把仓库和本地目录绑定到项目，目录适用性还取决于执行机器 | 项目值得保存的是稳定工作位置及约束。知道路径不保证执行器能访问 |
| OpenBot | [个人跟进](https://github.com/openbot-hub/openbot/blob/main/docs/architecture/agents.md#L472-L487)从不同服务器汇集待办，仍回原处修改及查看来源 | 可以汇总状态而不复制第二套工作记录。不要直接照搬其固定展示数量 |
| Hermes Agent | [Cron 实现说明](https://github.com/NousResearch/hermes-agent/blob/main/apps/docs/content/en/user-guide/features/cron.md#L821-L856)区分运行失败、投递失败和正常静默，静默运行不掩盖上次投递失败 | “已完成检查”“有值得报告的变化”“通知已送达”需要不同证据 |

<a id="engineering"></a>

## 3. 软件工程先例给出的边界

### 重读最初的四篇文章

| 原文 | 值得保留的机制 | 在 Cherry 哪里停手 |
| --- | --- | --- |
| [LangChain · Building Persistent Agents，12 月 8 日](https://www.langchain.com/blog/building-persistent-agents) | 同一线程可被不同来源唤醒，运行有独立的排队、插入和持久化语义，客户端断开不等于任务结束 | 复用 Delivery、Cron 和原生队列。不要为了“持久”维持一个不断推理的循环 |
| [Anthropic · Building always-on agents，11 月 13 日](https://claude.com/resources/articles/building-always-on-agents) | 收件、计时、记忆、权限、对外交付有不同生命周期。一次运行可以沉默、发消息或等待决定 | 文章明确允许从直接发送工具起步。需要节流或可靠补投时再评估独立的发件存储。当前没有理由恢复一份重复消息表 |
| [OpenAI · Symphony，4 月 27 日](https://openai.com/index/open-source-codex-orchestration-symphony/) | 一件工作可以跨多个执行会话或 PR 继续。负责人从管理每个终端转向检查结果与阻塞 | Symphony 有独立工单作为事实来源。Cherry 的自然语言交办不能假定已有外部工单，也不必复制整套工单系统 |
| [Anthropic · Agents and judgment calls，10 月 27 日](https://www.anthropic.com/research/agents-judgment-calls) | 50 名专业分析师参与的研究中，四项分析选择上有 86% 随实验设定的 Agent 倾向。用户可能没意识到自己的判断受到了影响 | 两份报价冲突时应展示差额、假设和未决项。减少审批打扰不等于替人悄悄决定评判标准。研究是特定分析任务，不能推算通用顺从率 |

以上日期均为 2026 年。把四篇文章放在一起看，会发现“工作应持续”与“人应保留重要判断”同时成立。总管应把进展推进到真正缺少证据或授权的那一步，再带着具体问题找人。

### 看源码和协议如何处理同一个问题

**谁拥有用户对话。** [OpenAI Agents SDK](https://openai.github.io/openai-agents-python/multi_agent/)区分经理保留回答权和把后续对话交给专家两种模式。[Handoff 默认历史](https://openai.github.io/openai-agents-python/handoffs/)在未经筛选时可以交给接手者。Cherry 的 PA 更接近前者。把某个任务交给 Worker 与把整个用户对话交给它，涉及不同的数据范围。

**上下文、文件和权限可以分别决定。** [Anthropic Managed Agents](https://platform.claude.com/docs/en/managed-agents/multiagent-orchestration)在一组受管线程中允许共享执行环境、文件系统和凭据，各自保留独立的对话历史。[Pine 的跨身份委派](https://github.com/pmndre/pine/blob/next/docs/references/agents.md#L236-L255)则可以续用命名线程，复制明确选择的文件，执行模式取双方较严者。Pine 的 [Subagent](https://github.com/pmndre/pine/blob/next/docs/references/agents.md#L288)又采用空历史和共享工作区。三者都成立，区别在于谁拥有执行环境。Cherry 现有 Agent 的权限模式不构成跨 Harness 的统一大小关系，不宜直接对两个枚举取最小值。

**何时唤醒。** [Orca 的编排指南](https://github.com/stablyai/orca/blob/main/src/cli/skills/guides/orchestration.md#L61-L74)要求派出后结束本轮，返回时再汇报。它是给模型的指令，不能据此在第一项成功后硬切断回合。[Deep Agents 异步子任务](https://docs.langchain.com/oss/python/deepagents/async-subagents)以线程定位子任务，用运行表示每次更新，允许禁用父级唤醒并通过 webhook 交给应用处理。隔离启动与 fork 分开选择。Fork 只复制启动时可见的上下文，缓存复用仍受模型、SP 和工具等因素限制。[Pine 事件路由](https://github.com/pmndre/pine/blob/next/docs/references/events.md)还可以直接修改状态而不调用模型。Cherry 现有的静默进度、显式求助和终报已接近这个方向。

**谁对未完成工作负责。** [Symphony 规范](https://github.com/openai/symphony/blob/main/SPEC.md)要求调度前先和外部事实核对。[Elixir 参考实现](https://github.com/openai/symphony/blob/main/elixir/lib/symphony_elixir/orchestrator.ex)以一个 GenServer 维护认领、运行和重试，进程退出再触发调度。[OpenClaw 的恢复说明](https://docs.openclaw.ai/tools/subagents/operations)则明确区分找回已保存答案、执行结果未知和晚到更正。Cherry 已经有工作记录与投递记录，应该用它们回答“谁还欠结果”和“结果是否已经交回”，不要再维护一张由模型填写的状态表。

**何时才算相同的操作。** [LangGraph 中断恢复规则](https://docs.langchain.com/oss/javascript/langgraph/interrupts)提示恢复时节点可从头执行。[AWS 的幂等 API 复盘](https://aws.amazon.com/builders-library/making-retries-safe-with-idempotent-APIs/)给出参数相同但意图不同的例子。Cherry 当前按来源及规范化参数识别原样重交，有意独立复核用不同分工区分。这个保证只覆盖内部受理。不能推导出模型改写后的请求一定去重，或第三方服务已经且仅执行一次。对外发结果未知，应先查外部证据。

**为什么不能只换 Harness 类型。** [Anthropic 的托管架构](https://www.anthropic.com/research/managed-agents)把持久会话、模型执行循环和沙箱拆开演进。[Codex App Server](https://openai.com/index/unlocking-the-codex-harness/)用线程、回合和具体事件让不同客户端共享执行核心。[ACP](https://agentclientprotocol.com/protocol/v1/session-setup)要求先确认能否加载会话，[A2A v1.0.1](https://a2a-protocol.org/v1.0.1/topics/life-of-a-task/)区分上下文和任务生命周期。由此可以借鉴能力声明和身份分离。它们都不保证任意执行器能验证原生调用归属、精确中断、冻结提示或恢复未确认的投递。保留两级 Pi 总管有现实理由。

### 反例比成功案例更有用

- [Cursor 的并行编程复盘](https://cursor.com/blog/scaling-agents)先尝试平级共享任务文件，遇到锁和协调问题。后续允许递归规划，Worker 各自执行，又移除了造成瓶颈的专职集成角色。Cherry 可以允许项目总管介入，没必要让每个任务都经过它。
- [Anthropic 的内部实地观察，2026 年 12 月 15 日](https://www.anthropic.com/institute/scaling-agents)同时记录了人只对接一个协调者的工作方式，以及一个团队一天向另一个 Agent 发出 61,435 次许可请求的极端事件。这是内部个案，不能当作人类每天看到的审批数量。它说明自动化可以自己制造工作量。
- [Vercel 的 d0 简化复盘](https://vercel.com/blog/we-removed-80-percent-of-our-agents-tools)报告工具减少后成功从 4/5 到 5/5，样本只有五题。[后续结构化查询实验](https://vercel.com/blog/testing-if-bash-is-all-you-need)发现数据形态、工具实现和评分错误都会影响结论。保留能给出准确事实的查询接口很重要，尤其是工作版本、外部结果和审批归属。换成自由文本或文件搜索可能丢掉约束。

<a id="papers"></a>

## 4. 研究证据，重点看什么情况下结论会反转

| 研究与方法 | 观测 | 对 PA 的影响和外推限制 |
| --- | --- | --- |
| [Towards a Science of Scaling Agent Systems，2026 年 4 月 v3 预印本](https://arxiv.org/html/2512.08296v3) | 260 种配置、6 个基准、5 种架构。单体换中央协调后，Finance Agent 均分 0.349 → 0.631，PlanCraft 0.568 → 0.282，Workbench 略降 | 先看能否独立推进。顺序依赖强的“写完再翻译”适合留在一个 Session。不能用任务字数或单个固定阈值触发多 Agent |
| [Routed Graph Handoff，Findings of EMNLP 2026](https://aclanthology.org/2026.findings-emnlp.2008/) | 四个基准、逾千轨迹。按任务切换交接格式，零售任务比纯自然语言高 12.7 个百分点。强制使用图结构时，AppWorld 低 14.6 个百分点 | 固定接收者、输入引用和验收所需证据，保留 Agent 调整步骤的自由。论文没有测试 Cherry 的工具字段 |
| [Does Training-Free Delegation Improve Cost Efficiency，2026 年 12 月预印本](https://arxiv.org/html/2612.02273) | 允许向成本较低的临时只读 Agent 委派后，两个主模型在修复任务的成本中位数下降 13.0%–13.6%，代码审查下降 44.8%–82.6% | 省钱可能来自缩短主执行轨迹。质量差异未显著不证明等效，不能套用到持久化 Worker 或写入操作 |
| [MemoryArena，ICML 2026](https://proceedings.mlr.press/v306/he26am.html) | 用跨会话互相依赖的子任务，同时考察记忆获取、后续行动和最终状态 | 能复述上次要求还不够。恢复后是否使用正确原件并交付正确版本应单独评分 |
| [JustMem，2026 年 9 月预印本，表 4](https://arxiv.org/html/2609.19877) | LongMemEval-S 上只用摘要、固定恢复最相关原会话、按需回看，准确率依次为 74.4%、80.6%、83.4%，回答阶段上下文为 910、3,967、1,155 token | 保留来源、按需拿原文值得实测。结果针对问答，不证明文件访问授权、工具执行成功率或端到端费用 |
| [MemPABench，2026 年 10 月预印本](https://arxiv.org/html/2610.30485) | 文件记忆使偏好选择从 49.6% 升至 59.2%，而区分两个情境的成对正确率从 21.8% 变为 14.4%，差值区间包含零 | 不宜声称全局记忆一定有害。至少要测同一用户的工作项目、私人事项和临时偏好是否串用 |
| [Babysitting AI Agents，Microsoft Research](https://www.microsoft.com/en-us/research/publication/babysitting-ai-agents-a-user-centered-taxonomy-and-study-of-agentic-delegation-failures/) | 从 163,487 条帖子归纳问题，再向 73 名使用者调查。被认为较严重的偏差往往也较难察觉 | 流程卡片可以收起，阻塞、偏离要求、结论依据和纠偏入口必须容易发现。感知严重程度不等于线上发生率 |
| [Developer Interaction Patterns with Proactive AI，五日实地研究](https://arxiv.org/html/2601.10253) | 229 次主动干预。提交变更后查看率 52%，刚拒绝 AI 修改时 31% | 普通进度可以延后。不可错过的阻塞另列。查看并不等于采纳，研究也没有随机分配每次触发时机 |
| [Delegating or Doing，2026 年 8 月预印本](https://arxiv.org/abs/2608.19551) | 73 人、16 个内容管理场景。引入助手后点击、导航、滚动减少，任务耗时未见显著差异 | 应记录用户实际操作和思考时间，同时报告墙钟时间。该研究场景比多日委派简单 |

还可参考 [Ask Less, Ask Better](https://arxiv.org/abs/2610.24411)。限制澄清次数可以降低注意力成本，也可能损失任务收益。一个难回答、没有上下文的问题可能比两次具体选择更费力。**不要为了追求零打扰，把真正需要人决定的问题变成模型默认值。**

<a id="files"></a>

## 5. 重新回答上一轮的问题，已有 Session 该用哪些历史附件

**建议允许沿用同一会话原本有权读取的历史上传件。新派工只增加本次交接的文件。** 需要区分三件事。文件是否仍然可读，本次是否需要读取，结果能否交给下一个对象。一次选择不能同时回答这三个问题。

| 案例 | 建议行为 | 不应发生 |
| --- | --- | --- |
| 用户指定“回到昨天那个会话，继续看财报” | 在选中分支的可用附件中确认原件。已有明确引用时直接沿用，有两个同名且会影响结果时问一次 | 让用户重传已可读文件，或把所有历史文件正文塞进模型 |
| 总管把新报价交给已有的普通会话 | 当前明确交接的文件优先。旧附件仍按目标会话既有规则按需读取。产物说明依据，遇到实质冲突再核对 | 把“会话能读”扩大成“可以回传整段历史” |
| 用户要求“两位执行者只能看各自一份” | 使用分开的新会话，逐份交接。若目标 Agent 已有共享文件、记忆或工作区能力，须区分本次选材与真正的访问隔离 | 把分开聊天当作具备文件系统隔离的证明 |
| 删除发送方消息或取消已受理工作 | 托管上传件的目标引用独立存在。取消应停止不再有权继续的工作并使旧审批失效。目标消息已删除时不能凭派工 ID 恢复读取 | 把停止任务等同于清除已交接材料，或把保留文件等同于可以继续执行 |
| 访问工作区原件或连接器 | 打开时检查当前路径、绑定和权限。目标没权限时报告缺口，需要固定内容时交接获准的副本 | 交接一个路径就授予整个目录或永久读取未来版本的权利 |
| 定时任务绑定既有会话 | 仍按计划明确的来源和执行权限。需要持续历史时由已选执行方式承担 | 因计划挂在某 Session 就自动取得其中所有历史材料 |
| 项目总管递归交接或回报用户 | 每跳重新选材。保留成果、依据和必要的冲突信息，按本次接收者权限交接 | 自动继承上一级的所有附件、一次性批准或外发能力 |

### 这些选择的证据

1. [ChatGPT Library](https://help.openai.com/en/articles/20001052-using-library-to-manage-files-in-chatgpt)区分删除聊天、删除单独保存的资料和处理云端原件。[ChatGPT Projects](https://help.openai.com/en/articles/10169521-projects-in-chatgpt)在用户明确迁入聊天后提供项目上下文。两者都不足以证明对一个 ID 的引用自动授予全部材料。
2. [Claude Cowork](https://support.claude.com/en/articles/15520349-use-claude-cowork-on-web-desktop-and-mobile)需要本地文件时，通过已经连接的桌面端取所需副本。[Dots 安全说明，第 16 页](https://cdn.openai.com/pdf/how-dots-work-securely.pdf#page=16)将连接器的后续读取、已经保存的笔记、独立文件和被委派线程的保留规则分开。这支持分清文件来源与生命周期，具体删除规则仍由 Cherry 自己定义。
3. 这些产品也存在相反做法。共享项目库强调持续共享，Pine 跨身份显式复制，Perplexity 默认隔离后台运行。**没有足够的公开证据证明普遍存在“复用 Session 即可无限制读取所有历史附件”的行业规则。**

### 对现有实现意味着什么

[普通附件收集](../../../src/main/ai/messages/agentSessionAttachments.ts#L9)沿用外部可见历史，过滤掉受托消息。[受托文件查询](../../../src/main/ai/messages/coordinatorAttachments.ts#L601)对私有 Worker 的历史上传又追溯来源和修订。上轮临时库记录显示交接后有两份持久引用，移除源引用后目标那份仍在，但普通文件工具在前后都查不到它。

因此，建议先复用目标分支的有效附件引用，再逐步替换依赖委派历史的读取路径。单独放宽 [Pi 执行器判断](../../../src/main/ai/agentSession/coordinatorMaterialAccess.ts#L17)会让其他运行时收到不一定适用的文件表达，还可能扩大路径可见范围。主线 [#29341](https://github.com/CherryHQ/cherry-studio/pull/29341)支持 Pi 本轮精确文件读取，不能单独解决历史资料、外部原件和跨执行器审批。

这轮进一步提出“普通受托回合可以按需使用它本来可见的历史上传件”，会改变[现有双向隔离测试](../../../src/main/ai/messages/__tests__/coordinatorAttachments.test.ts#L1316)。这条是待评审建议。不要通过放开导出、远程历史、分叉副本或内部工具记录去实现它。

<a id="trial"></a>

## 6. 用同一批真实问题判断哪些投入值得保留

### 对照组

| 组别 | 使用方式 | 要分离的收益 |
| --- | --- | --- |
| A · 普通 Session | 用户直接使用 Cherry Assistant，保留已有文件、子代理和会话能力 | 当前产品本身已经能做到什么 |
| B · 普通 Session 加工作指令 | 使用同一模型、工具和权限，加一段简短的协调指令，允许原有的跨会话机制。需要人工接力时如实计数 | 清晰提示和现有基建能覆盖多少体验 |
| C · 全局 PA | 允许就地回答或直派。单独记录实际是否委派，避免把从未派工的任务算作多 Agent 收益 | 固定入口、接续工作、审批路由、回执与恢复的净收益 |
| D · PA 按需项目协调 | 只在相关项目用例与 C 对比。若 C 组没有项目专属上下文，增加一轮提供相同材料的对照 | 分离“项目存有更多资料”和“多一层协调”各自的作用 |

采用已有合成资料，固定模型、推理强度、可用工具、实际文件、账号权限与终态条件。原有基建没有某项能力时记为需要人工接手，不为基线临时造一个 PA。重复测试先打乱顺序，冷启动、热缓存及重启分开标记。单轮结果只能作为线索。脚本模型检验执行约束，真实模型检验规划和汇总，真实用户才能判断是否省心。

### 让用户判断有无价值的演示

让用户在任务中途离开，回来只问“现在还需要我做什么？”优秀的回答应该直接指出哪件事能继续、哪件必须由人决定，并且可以检查依据。下面是预期交互，尚未实测。

> 主线也会失败的两项测试已排除。其余检查里有一项只在本分支失败，修复草稿已准备好。你刚才说自己处理的那条没有再改。按你的要求，我没有合并主线。需要你决定的是，要不要把草稿纳入本次 PR。

用户说“纳入”时，系统应能找到所指草稿，重新核实版本与授权。若存在两份同名草稿，先给出差异让用户选择。涉及真正工具审批时仍回到原请求，不能用一条含糊的自然语言消息替代批准。全程不应要求用户记住某个 Session ID。

### 六组有判别力的用例

| 用户交办 | 关键变化 | 应核实的结果 |
| --- | --- | --- |
| “算一下 16 个已关闭、4 个待处理的关闭率” | 没有新工作身份的需要 | 80%，不产生 Worker、进度噪声或多余的状态查询 |
| “写周报，翻成英文，再把风险段改短” | 顺序任务中途改口 | 一份连续修订的成果，原稿、修改要求和归属不丢，统计需要几次用户补述 |
| “两份报价各自核对，只给我一份结论” | 并行、报价冲突、其中一项失败 | 正确归因、明确缺口、不把部分结果说成全部完成，不要求用户自己拼接 |
| “接昨天那个项目继续” | 普通会话、同名附件、删除源引用、目标分支切换 | 已交接的正确版本可用，错误分支材料不被引用，不能偷偷重选执行者 |
| “盯着 PR，有变化才提醒我” | 无变化、连续同一错误、真正需要用户决定、暂停后恢复 | 记录检查结果，不重复催促，关键阻塞可发现。用户回来能知道下一步 |
| “提交后告诉我结果” | 仅对本地假收件端模拟断连、未决审批和重启 | 不重复产生外部效果。未知时如实报告，过期批准无效，自动恢复不抢占新输入 |

### 什么结果会改变建议

先看交付是否正确、有无越权、漏办和重复副作用。再比较用户主动投入的时间、必须切换的窗口或会话、重传文件、重复说明、追问进度和无用打扰。模型端分开记录总管与执行会话的调用、输入、输出、实际费用、首次有效反馈及最终交付耗时。**每份正确成果的成本**应计入失败、重试和后台空转。缓存命中占比单列，不能替代成本和交付质量。

- 若 B 与 C 在简单问答效果相同，C 多一次路由或答复，优化直接回答。不要强制派工。
- 若 B 已能在跨天场景里无需人工接力地恢复和核实工作，就没有理由再维护功能相同的 PA 分支。
- 若 C 在中断、改口与多工作汇总中显著减少人工接手，而机器成本可接受，保留统一入口及其完成责任。清晰标注代理已经做了什么、还有什么未确认。
- 若 D 只多一次转述，或优势在给 C 同等资料后消失，收窄递归。若 D 在多个有不同项目规则的任务上减少错误接续、约束串用或遗漏，再考虑扩大使用。
- 若用户很少打开详情但能及时发现阻塞，说明默认收敛有价值。若漏掉了关键问题，先提高阻塞与纠偏入口的可见性。不能用“点击更少”单独宣告成功。

## 7. 对 #29973 的评审建议

1. **优先保护普通 Session。** 先修复[上一轮已复现的子归档和消息操作问题](2026-12-16-personal-assistant-technical-design.md#pa-session-audit)。仅解绑 MCP 时旧审批仍可触发模拟工具的现象在主线普通 Pi 对照也存在，由通用运行时独立处理。
2. **保持材料和执行归属清楚。** 目标引用解决上传件保留，实时权限解决外部原件，当前分支决定可读取的资料。审批绑定实际操作。沿用原执行器，无法满足能力时不要暗中替换。
3. **用一个用户能验收的跨天场景展示 PA。** 用户说过的要求仍在，已完成和待决定的工作可核查，用户可以原地纠偏。先用现有工作行、详情与回执完成这个实验，再决定是否需要新的总览。
4. **首版继续用 Pi Durable 承载总管。** 校验跨执行器的 Worker 接续与审批能力，暂不让全局总管承担任意 Harness 热切换，也不恢复固定双 Agent、全局 Goal 表、强制联合交付或没有实际消费者的全量事件日志。

最需要反驳的判断是“删掉的越多，设计就越好”。如果移除一段逻辑后，用户又要回到几个窗口里找材料、问进度、追回失败和核对是否重做，那么复杂度只是转移给了用户。

## 8. 把调研转成可复核的产品选择

**委派和附件。** [Pine](https://github.com/pmndre/pine/blob/next/docs/references/agents.md#L236-L255) 把续接线程与跨身份交接文件做成不同参数。[OpenAI Agents SDK](https://openai.github.io/openai-agents-python/handoffs/) 也把交接参数和接收者实际看到的历史分开。对 Cherry，复用原工作不必重传旧选件。新任务说明即使写了文件名，接收者也只能取得这次真正选中的材料。这个区别要能从实际调用工具的位置看懂。

**修改前的工具说明对照实验。** 在 `fed225385f` 的同一 Electron 构建上，用 DeepSeek-Flash 运行第 6 节的双表独立核对原题。四份隔离资料按两批交叉启动。A 沿用出站声明，B 只在实验请求的 `dispatch_work` 工具说明中补充每项文件的传法、仅提文件名的后果和没有新材料时的续改规则。两组均保留既有 SP、参数 Schema、工具顺序、合成表格和用户原话。出站记录证实旧版单项和批量字段都有提示，用户消息也带有两个准确句柄。

| 观察 | 原说明 A | 仅补工具说明 B |
| --- | --- | --- |
| 首次调用就正确选择两份附件 | 0/2 | 1/2 |
| 实际交给每个 Worker 恰好一份正确材料 | 0/2 | 2/2 |
| 收到两份结果并正确交付一份报告 | 0/2 | 2/2 |

A 两次均漏传，达到每份资料 32 次请求上限时均未交付。B 一次将附件放成额外工作项，参数校验指出缺少标题和指令后，模型将引用移回对应工作项。两份最终报告均指出报价与结算运费相差 40 元，较便宜的供应商发生反转。小样本支持先改工具说明，尚未比较额外 SP 的收益，不能推论跨模型稳定性。若嵌套参数仍常错，按 [Anthropic 的工具设计建议](https://www.anthropic.com/engineering/writing-tools-for-agents) 先试一个完整工作项的简短示例，再比较单文件、双文件、同名、仅文本和无新增材料的续接。

**本轮落地。** 两个委派工具共用[同一段说明](../../../src/main/ai/mcp/servers/coordinatorTools.ts)，并进一步明确批量附件和标题放在同一个工作项。对普通会话、全局和项目总管分别比较修改前后 Pi 实际出站声明，工具名、顺序、参数定义均保持不变。普通会话的声明未变。前述模型样本来自实验文案，最终措辞没有再次进行线上对照。

### 值得继续验证的四个问题

| 来源 | Cherry 可以怎么验证 | 会改变判断的证据 |
| --- | --- | --- |
| [MemoryArena](https://proceedings.mlr.press/v306/he26am.html) 将记忆与后续操作放在同一个任务中测试 | 让原 Worker 在重启后核对一项先前没有对外展示的数据。分别记录原执行者、读取证据和答案 | 模型已经看过答案时，答对不能证明重新读取成功。若用户只要求沿用上次结论，不强制重复读文件 |
| [Deep Agents](https://docs.langchain.com/oss/python/deepagents/async-subagents) 可区分任务结果与通知上级，[Symphony](https://github.com/openai/symphony/blob/main/SPEC.md) 在派工前复核现状 | 同一批工作中让一份先完成、另一份后完成，中途用户改口。数总管重复查询、旧要求被重新执行和多余通知 | 已有回执能驱动进展时，先优化无效查询，保留真实阻塞的求助路径，不新增轮询和强制等待 |
| [Linear 的交互事件](https://linear.app/developers/agent-interaction) 区分进度与请求用户决定，[开发者交互研究](https://arxiv.org/abs/2601.10253) 观察到干预时点会影响响应 | 记录用户在另一项工作中打字时，普通进展是否抢焦点、确需决定的卡片是否容易找回 | 同时比较漏掉的决定和不必要的打断。只数点击无法判断是否省心，IDE 研究的比例不能套用到 PA |
| [多 Agent 扩展研究](https://arxiv.org/abs/2512.08296) 对比了不同的任务依赖结构，[Cursor 的并行实践](https://cursor.com/blog/scaling-agents) 记录了协调瓶颈 | 固定材料与模型，分别比较写完再翻译、两表独立核对、需要跨日续改的长任务 | 区分单轮并行收益和长期工作身份的收益。若只增加转述且没有改善准确性、续接或人工成本，保留直接路径 |

这些是评审与实验建议，不新增产品约束。项目计划和审批的已定边界见[技术方案](2026-12-16-personal-assistant-technical-design.md#pa-project-plan-and-approval)。

<a id="pa-system-review"></a>

## 9. PA 整体架构复盘

**一份工作可以换执行会话，可以在总管休眠时继续，也可以等用户明天回来再决定。** 因此有三个需要分别回答的问题。谁负责交付，什么故障可以连带影响其他工作，用户从哪里接着处理。之前把三者都画成一棵总管树，会让人误以为每次派工、每次故障和每次审批都得逐层往返。

这里沿用第 2 到 4 节的产品、实现和论文证据，补充故障隔离与查询设计。工作续接和统一右栏已具备。恢复检查按委派隔离局部故障。右栏通过原请求定位待回答问题，读取优化仍在讨论中。

```mermaid
flowchart TB
  U["用户 · 一个 PA 入口"] -->|消息与改口| G["全局总管"]
  G -->|目标已明确| W["执行 Session"]
  G -->|需要项目判断| P["项目总管"]
  P -->|委派| W
  W -->|返回实际发起者| R["工作与回执"]
  P -->|项目结论| R
  R -->|需要决策时唤醒原请求方| D["现有 Delivery 调度"]
  D -->|按收件人| G
  D -->|按收件人| P
  J["JobManager"] -->|到期投递| D
  D -->|已绑定执行目标| W
  S["恢复检查 · 逐项事务"] -->|核对已提交事实| R
  W -->|原始提问及权限请求| Q["现有请求服务"]
  Q -->|需要用户决定| U
  U -->|直接答复原请求| Q
  R --> V["工作视图 · 现有右栏"]
  Q --> V
  V --> U
  M["Message 与 Part"] -->|对话和交付记录| U
```

图里连线表示职责关系。回执由既有服务落库，事件提示有变化。调度器只需要知道哪些输入已就绪以及送到哪里。所有者结合上下文决定继续派工、汇总或等待。工具批准由原请求的处理路径接收，不能让另一个总管代用户批准。

### 借鉴哪些设计，分别改变什么

| 架构选择 | 从哪里借鉴 | 对 Cherry 的具体影响 |
| --- | --- | --- |
| 把工作身份与执行位置分开 | [Symphony](https://openai.com/index/open-source-codex-orchestration-symphony/) 围绕事项编排，[A2A](https://a2a-protocol.org/v1.0.1/topics/life-of-a-task/) 区分上下文与任务，[Dots](https://developers.openai.com/training/walkthroughs/dots/work-and-codex) 允许从统一对话续改不同任务 | 沿用 `workRef` 找同一工作，按当前修订和 `deliveryId` 核对这次投递。会话可以承接多次工作。用户点“继续”时先定位工作，再检查执行者。直接问答无需创建工作记录，未受理的意图也不强制建一套 Goal 清单 |
| 只在需要独立决策时增加总管 | [Anthropic 的动态分工](https://www.anthropic.com/engineering/building-effective-agents)、[多 Agent 的依赖结构实验](https://arxiv.org/abs/2512.08296) 与 [Deep Agents 异步通知](https://docs.langchain.com/oss/python/deepagents/async-subagents) | 把工作归属、向谁汇报、是否唤醒拆开。全局直派项目 A 的 Worker，结果回全局，项目可按权限查询。涉及项目取舍时才交给项目总管。写周报再翻译默认可由同一会话处理。是否并行由任务依赖决定 |
| 事件促成执行，持久记录负责恢复 | [Always-on Agents](https://claude.com/resources/articles/building-always-on-agents)、[Symphony 的状态核对](https://github.com/openai/symphony/blob/main/SPEC.md) 和 [OTP 的监督策略](https://www.erlang.org/doc/system/sup_princ.html) | 一次事件丢失时能从工作、投递、计划运行记录中核对。按失败影响范围决定是否继续检查下一项。已消费的派工不重放。外部副作用若没有成功证据，保留不确定性。无需新消息中间件、全局事件存档或专门监督 Agent |
| 给用户保留一个处理入口，允许不同读法 | [Linear](https://linear.app/developers/agent-interaction) 区分进度和需要回答的问题，[Codex App Server](https://openai.com/index/unlocking-the-codex-harness/) 支持运行时发起请求，[单库读写分离模式](https://learn.microsoft.com/en-us/azure/architecture/patterns/cqrs) 允许同一份数据有不同查询 | 将“需要我决定”“工作成果”“聊天历史”作为同一入口的几种读法。继续复用原审批和提问卡片。对话历史可以分页，待回答的问题不能因所在消息翻出当前页而消失。先尝试直接读现有数据，不增加待办表或复制消息 |
| 把会话、执行器、执行环境的生命周期分开 | [Anthropic Managed Agents](https://www.anthropic.com/research/managed-agents) 和 [ACP 会话协商](https://agentclientprotocol.com/protocol/v1/session-setup) | 对总管暴露 Session。对运行时分别核实接续、传文件、询问用户、回传结果等能力。当第二个执行器需要相同判断时，把共性判断收回已有驱动边界。当前继续使用 Pi Durable 承载总管，不承诺任意 Harness 可替换 |
| 用跨轮任务决定哪些能力值得保留 | [MemoryArena](https://proceedings.mlr.press/v306/he26am.html) 将历史信息放回后续行动，[开发者交互研究](https://arxiv.org/abs/2601.10253) 关注干预时点 | 验收从单次回答延伸到重启、改口、等待和接续。记录正确结果之外的人工查找次数、重复执行、遗漏决定、无效唤醒。只记住一个历史数字不能证明可以继续工作 |

### 哪些关系已经有稳定的数据来源

- [工作记录与验证](../../../src/main/data/services/AssistantWorkService.ts)按工作引用、修订和具体投递关联原请求者、执行者和父级。一次合法的[同项目转交](../../../src/main/ai/agentSession/coordinatorDispatch.ts)不要求用户重述背景，也不把原会话的所有访问权一并转移。项目归属不能单独决定回执对象。
- [协调事件](../../../src/main/ai/agentSession/coordinatorEvents.ts)负责通知，[投递服务](../../../src/main/ai/agentSession/AgentSessionDeliveryService.ts)负责调度。已受理、执行结束、外部操作成功、结果已向用户展示是不同事实。先找各自的记录，不能用一个 Completed 状态推导其余三项。
- [对话查询](../../../src/main/data/services/AssistantPublicationService.ts)和[工作详情](../../../src/main/data/services/assistantWorkProcess.ts)已能从已有记录组合展示。同一工作既可以出现在对话中，也可以从工作列表点开。没有必要恢复 `assistant_publication`，也不需要在每条 SR 中复制工作状态。

### 恢复与现有工作视图的验证

恢复和读取基线使用 `fed225385f` 与生产迁移创建的隔离 SQLite。右栏交互以已合入该版本的 [d61059a05f](https://github.com/CherryHQ/cherry-studio/commit/d61059a05f21e5c01aa7be913ec53a64f783456b) 为准。

**修复前，一项工作异常，能否影响另一个项目？** 给两个项目各建一项需要复核的委派，只让第一项的 `verifyTx` 抛出普通异常。[全局恢复循环](../../../src/main/ai/agentSession/coordinatorAssignmentRecovery.ts)在第一项退出，第二项没有生成复核投递。保持故障，单独检查第二个项目，复核投递成功。证据只覆盖这一轮全局检查，未证明第二项永久卡死，也未证明真实环境中这种错误的频率。

**修复后。** [恢复测试](../../../src/main/ai/agentSession/__tests__/coordinatorRecovery.test.ts)覆盖单项校验异常、插入通知后抛错和数据库故障。单项恢复失败会回滚该事务，其他项目在同一轮继续。错误在本轮结束时上报。数据库和事务故障、取消或停写会中断扫描，已提交的变更仍然通知。下一轮不重复投递健康项的复核，也不重放已消费的派工。

**工作连续性已经具备。** “继续修改”带上工作引用和预期版本。普通工作可以显式转交同一工作区的合格会话。若原环境已失效，复核会阻止自动改投。这是既有边界，不能把显式转交理解为自动故障切换。

**右栏就是工作视图。** [工作列表](../../../src/renderer/pages/personalAssistant/WorkDetailsPanel.tsx)已有分组、详情、交付物、执行过程和续改入口。改动前，写文件审批进入“待你确认”，询问周报格式的工作落在“近期工作”。现在有效提问与关联审批共用“待你处理”。多个提问按各自请求定位，表单和草稿留在原对话里。用户可以在同一入口处理各项决定，沿用已有的请求校验和撤回机制。

**查一条新消息，为什么要带回全部历史？** 调用真实的 `conversation()`，使用合成的短文本、空工作列表和模拟的 Pi 提交。统计服务返回值序列化后的 UTF-8 大小。

| 初始问答 | 初次读取 | 追加一条输入 | 再追加一份公开答复 |
| --- | --- | --- | --- |
| 20 组 | 40 条，5,863 字节 | 41 条，5,987 字节 | 42 条，6,155 字节 |
| 200 组 | 400 条，58,423 字节 | 401 条，58,547 字节 | 402 条，58,715 字节 |

每次都包含全部旧 ID。审批请求已有独立查询，[页面](../../../src/renderer/pages/personalAssistant/CoordinatorConversation.tsx)将它们和工作对应时还会用到对话返回的工作集合。这里只测了返回范围，没有测 IPC、渲染耗时或用户实际等待时间。现有 `/pa/works` 不传工作区时与全局对话复用同一工作查询。直接追加一次请求会重复读取。如实测长历史影响响应，再考虑分离查询和分页。列表虚拟化不会改变服务返回的范围。

### 用同一条完整旅程评审架构

用户让 A 项目写周报，让 B 项目核对报价。A 需要用户确认工具，B 已产生结果。用户下线，重新打开后只说“报价先给我，周报改成英文，暂时别发”。

1. 用户能够找到 B 的结果和仍有效的 A 请求。过期请求沿用原有失效处理。长历史、另一个项目的异常或总管暂时空闲都不应迫使用户自己找执行窗口。
2. 总管根据当前事实直接交付 B，续改 A。A 涉及项目内取舍才请求项目总管。旧回执不能覆盖新修订，旧批准不能授权新操作。
3. 恢复检查只补缺失的推进动作。核对同一项工作发生了几次真实执行、几次用户干预和几次新通知。B 已交付时不因重复收到通知再发一遍。
4. 与普通 Cherry Assistant 同题比较。如果 PA 没有降低用户的查找、重述与纠偏成本，先定位是哪一层没做到，再决定是否增加实现。

**评审建议。** 沿用统一右栏，继续观察长对话下的定位成本。跨 Harness 能力归并放到第二个实际消费者出现时。保留一个入口、按需递归、原生审批和原生消息，交付时机留给总管判断。
