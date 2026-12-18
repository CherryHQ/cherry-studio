# Agent Note: 个人助理与按需项目协调

Status: proposed

[English](2026-12-09-local-project-coordinator.md) | 中文

## Problem

用户在「工作」里能按目录找到会话。智能体可以跨会话派工、接收结果、按时执行。可用户第二天回来修改周报时，仍得记住草稿在哪个会话、昨天看到哪一版、哪条计划会用到它。仅凭目录无法回答这些问题。方案复用[会话投递](../../../../docs/dev/references/ai/agent-session-runtime.md)和[定时任务](../../../../docs/dev/references/job-and-scheduler/scheduled-tasks-page.md)。

## Proposal

**从一个入口交代工作、追问和领取成果。** 个人助理（PA）是桌面端的一级入口，每个本地资料库绑定一个固定主会话。智能体在当前回合借助上下文和工具理解意图、选择材料、派工和判断结果。主进程和运行时保障权限、执行顺序、持久化与可靠交付。有具体故障需要防范时再增加确定性检查。

### 用户看到什么

从两种侧栏布局、快捷方式、深链或第二个窗口打开 PA，都进入同一对话。保留用户的原启动页、「工作」最近会话、普通聊天和 Cherry Assistant。首次交办前无需配置向导、选择模型或指定目录。

用户说“用所附模板写周报，另把简历翻译成英文”时，显示两张工作卡。每张展示标题、负责人、已核实的状态、阻塞原因和可用文件。点击卡片只读预览，选择“继续修改”将可移除的工作引用带回 PA 输入框。“把周报改成英文”只续接周报。卡片显示已受理时不能暗示已经执行或交付成功。

| 会话 | 入口与可见性 | 谁能提交 |
| --- | --- | --- |
| 全局总管 | 首版唯一的 PA 对话入口 | 用户输入和经过验证的协调事件 |
| 项目总管 | 按需创建。后续 Projects 页面始终回到该项目固定主会话 | 获准的委派。项目页上线后也接收项目内用户输入 |
| 已有普通会话 | 明确关联工作后仍保留原入口与输入框 | 原用户和获准的 PA 投递共用目标锁 |
| PA 为派工新建的工作会话 | 只显示工作卡获准的详情。无独立聊天入口，不进入普通列表、最近记录、搜索结果、空会话复用或默认路由 | 只接受受控投递。直接链接转到工作卡，主进程拒绝普通读写及分叉请求 |

新建内部会话时持久记录创建用途。同一个智能体可以同时服务两类会话。智能体身份、搜索命中、打开文件或归入项目均不授予工作关联或权限。只有用户明确指定且可核实的普通会话才能关联。解除关联只撤销后续 PA 访问，不取消独立的用户回合。

### 一种总管角色，独立执行工作

新增受保护的 `personal-assistant` 智能体，使用 Pi Durable。全局和项目总管使用同一角色、英文系统提示词（SP）、工具契约、调度器和生命周期，各自拥有独立的智能体身份、会话历史和范围。原子查找或建立智能体、主会话和唯一绑定。压缩、重启与换模型均保留主会话。绑定失效时停止相关派工并提供修复入口，不能悄悄改用最近会话或创建替代者。

```mermaid
flowchart TD
  User --> PA["Personal Assistant"]
  PA -->|Known work or new assignment| S["Work session"]
  PA -->|Ongoing project decisions| P["Project coordinator"]
  P -->|Project work| T["Work session in project"]
  S -->|completion| PA
  T -->|completion| P
  P -->|reply| PA
  PA -->|send_to_user| User
```

箭头表示责任关系，每次交接都经过主进程。总管可以直接回答、执行获准的短操作、创建或修改项目和计划、管理资料。通过 SP 引导耗时工作异步委派。无需另加分类模型、轮询模型或按预计时长禁用工具。工作会话是跨会话委派的最后一层，内部沿用现有子智能体并行能力。独立会话之间也可并行。

| 需求 | 首选动作 | 工程约束 |
| --- | --- | --- |
| 已知答案或进度 | 按已提交事实回答，按需查详情 | 说明缺失的证据，不凭超时推断进度 |
| 修改同一份成果 | 直达负责会话，允许跨级续接 | 复核智能体、原分支、修订、环境和权限。保留尚未完成的项目协调责任 |
| 新的独立成果 | 每份能独立续改的成果使用一个工作会话。复杂的单份报告通常仍放在一起 | 遵守明确指定且兼容的智能体。未指定时解析 Cherry Assistant，显式传入 `targetAgentId` 和工作位置 |
| 必须完整继承背景 | 评估受支持的分叉 | 确认完整前缀与检查点均可共享，否则仅交接选中材料并新建干净会话 |
| 持续的项目决策 | 需要重排、跟进或处理冲突证据时才委派给项目总管 | 记录待决事项、验收条件和回报位置。不逐层唤醒所有上级 |

工作执行者是会话在本次委派中承担的职责。复用其智能体、执行框架、模型设置、工具、记忆和权限模式，不新增通用执行智能体。现有[会话创建路径](../../../../src/main/data/services/AgentSessionMessageService.ts)默认沿用发送者，[跨智能体路由](../../../../src/main/ai/mcp/servers/cherryAutonomyTools.ts)可能选用接收方最近的工作区。PA 新建工作时显式给定两者，普通默认行为不变。明确指定的目标不可用时阻塞该项。

### 项目范围与文件

每个工作区可选启用一个项目，沿用 `workspaceId`。重复启用返回同一配置，每个项目只对应一个工作区。PA 提供创建、管理指令、暂停、恢复、归档与还原入口，名称沿用工作区名称。项目可以先于项目总管存在。第一次需要这一层决策时才唯一创建独立智能体及固定主会话。首次介入时按范围查阅获准的既有工作，包括全局直派的工作，按需取详情。项目不复制全局对话。

未选择目录时为项目分配由工作区持有的稳定托管目录。无关的一次性工作仍按会话分配临时目录。执行时优先使用核验过的环境路径，否则使用工作区路径。已有绑定保持稳定，明确指定的位置失效时阻塞。多目录作为工作区通用能力另行建设。同一实际目标的冲突写入要串行并核对外部变更。适合独立修改时可用已有 Git 工作树，不自动合并或删除未提交的工作。

归档项目暂停自动化，保留文件、会话与历史。还原时复用原绑定。在删除工作区引发取消或级联删除之前检查受保护的绑定。跨范围关联只共享已获准的材料。迁移时如不能安全沿用原历史，新建承接会话并保留来源。

沿用现有文件引用。托管上传件使用已保存内容，获准的工作区文件在执行时读取。只有确实要求固定版本时才另存副本。历史路径无法证明原始内容时说明缺口。用户未明确要求以后都替换时，新附件只用于本次请求。重试通知使用已有报告，不重新读取已变更的源文件。

智能体挑选相关材料，主进程逐跳复核来源、接收方、分支和当前授权。在事务外准备文件，文件部分经清理后与保留引用、投递一起提交。通过同一机制回传选定的托管产物。验证接收方读到了预期内容，用户能打开成果。不能为读取一个文件而开放整个目录。撤权后阻止后续读取，引用无法收回已读副本。

正文也可能泄露信息。接收方范围更窄时，只用获准的来源片段、动作与文件引用组装交接内容，不跨越信任边界发送混合会话生成的任意正文。回传也遵循同一规则，覆盖标题、错误和预览。若双方本来就能读取相同文件、智能体记忆或历史，仅过滤本次交接无法实现隔离。应选用满足要求的现有执行者和环境，或阻塞受影响的工作。

### 调度准入与插话

桌面主进程共用三个逻辑模块。事件总线用[带类型的事件](../../../../src/main/core/lifecycle/event.ts)按引用发布已提交的事实。调度器决定目标何时可运行，总管选择工作和接收方。复用原有历史和持久记录，无需另建事件库或持久任务队列。同步监听器登记检查后返回，智能体循环内的令牌与工具事件留在运行时。

输入、受理、结算、到期登记、审批、取消或范围变更提交后发出通知。启动、真正空闲、恢复和低频补查时重新读取未结记录。同一目标的唤醒可合并，每条输入仍独立保留。选下一回合前，可通过同一路径登记该目标已经到期的工作。模型推理前不扫描所有计划，调度器不判断两句话的语义是否相同。

| 来源 | 就绪时 | 目标忙时 |
| --- | --- | --- |
| 明确的停止、暂停、审批、撤权或纯提醒 | 主进程立即处理经过验证的动作 | 只影响实际绑定的事项，无需模型调用 |
| P0 用户原话 | 在该会话仍可选择的输入中始终优先，同级按原提交顺序 | 仅在兼容且开放的交互回合尝试 Steer。遵守显式 Follow-up |
| P1 人工委托及其回执 | 按首次就绪时间加 P1 等待参数排序 | 保留待处理项，不插入当前回合 |
| P2 定时工作及其回执 | 同一算法，等待参数比 P1 长 | 保留待处理项。用户要求立即重做不会永久提升计划优先级 |

只比较依赖、范围、版本、时间和授权仍有效的独立输入。保持因果顺序，到期排序值相同时按稳定入队次序。只有一项就绪时立即执行。重试或重启保留首次就绪时间。排序到期不使任务失效。连续 P0 可能让后台长期等待，应记录最长等待和错过时点。首版不新增全局推理配额或连续前台次数上限。

每个总管最多一个活跃循环。沿用[话题锁](../../../../src/main/ai/streamManager/AiStreamManager.ts)，等终态写入完成，复核资格后由原服务唯一领取。[投递队列](../../../../src/main/ai/agentSession/AgentSessionDeliveryService.ts)和[运行时启动路径](../../../../src/main/ai/agentSession/AgentSessionRuntimeService.ts)均须执行同一准入规则。仅有锁无法保障优先级。不能重排 Pi 已接收的输入。

事件可以唤醒交互式总管，无需新增运行模式。真实来源、响应渠道与权限分别判定。当前回合无法接收 Steer 时保留排队输入。提交结果未知时先按原生输入 ID 核实，只有明确未接纳且已释放执行权时才回退。Steer 不穿透会话。“发出去”和“先别发”可能按顺序进入同一次推理，但不能保证打断在途工具。不加人为延迟或每次工具前扫描。按实际结果反馈，外部动作结果未知时不重发。

### 投递与跨轮责任

项目归属、当前责任和本次回报位置分别记录。用户可以经全局总管直查项目内的执行会话，未结的项目委派保持不变。修订仍在协调中的工作时沿原负责人传递。移交须明确指定并校验版本。即使只唤醒请求方，项目也能按权限查阅成果。

| 动作 | 主进程提交的事实 | 结束的范围 |
| --- | --- | --- |
| `session_create` 或 `session_send` | 新建与首投原子提交，续接显式要求 `completion`。`agent_delegate` 仍限已启用的本地执行者 | 单次目标回合。投递状态和执行结果分别核对 |
| `coordinate_project` | 将责任、接收方、修订、返回锚点和发往项目固定主会话的 `none` 投递一起提交 | 启动消息可以已消费，协调责任保持开放 |
| `reply(final=false)` | 按责任引用将有判断价值的进展发给直接上级。`deliveryInReplyTo` 留空 | 不关闭、不续期、不自动重启 |
| `reply(final=true)` | 核对负责人和版本，同一事务关闭责任并写入唯一终局消息。仅该消息用 `deliveryInReplyTo` 关联启动 ID | 子级责任关闭，上级仍需独立验收 |
| `send_to_user` | 公开正文、保留文件、可见性、原出口和防重凭据一起提交 | 只表示本地发布。用户已读和第三方送达另行核实 |

[Delivery](../../../../src/shared/ai/agentSessionDelivery.ts) 保留 `none` 和 `completion`。`accepted`、`delivering`、`consumed`、`failed` 表示传输状态，只有 `delivering` 可持有 `turnRef`。项目总管退出本轮后，迁移和测试仍可继续。首个结果可唤醒它判断是否报告进展，第二个结果可形成成功、部分完成、失败或取消的终局。工具已提交终局后即使回合中断，也不重复发布。

同一回合可有多份责任。依据受信关联解析唯一合法的发送方，候选不止一个时让模型从有名称的短引用中选择。不能根据最后输入、当前标签页或模型自填地址确定上级。结果可以逐项唤醒上级。用户要求一起交付时，在首次受理前或同一事务内保存全部预期项。失败和未派出的项都可见。只派出周报就崩溃也不能遗漏简历。修订只替换对应项。

实时投影、历史、搜索、远程访问、导出、摘要和通知均不得暴露内部事件、原始工具参数和私密正文。内部投递可能使用 `role=user`，须校验真实来源。每条 P0 都应得到公开答复、已受理工作卡、可核实的待答事项或明确失败。遗漏发布时最多补一次纠正回合。仍未解决时由主进程显示可重试状态，不展示内部正文。无需通知的后台检查可以静默结束。

### 权限和恢复边界

操作绑定真实的总管根线程、会话、分支、原生线程、回合和委派。使用范围取当前策略、既有授权、委派边界和执行者能力的交集。发现、调用、领取和实际访问时检查，覆盖 Tool Search、Code Mode、MCP、本地执行框架、分叉与继承扩展。只为受信的总管事件开放限定的回报或派工能力。不解锁通用[后台会话工具](../../../../src/main/ai/mcp/servers/cherryAutonomyTools.ts)，不伪造响应者。收到投递本身不增加无人值守文件或渠道权限。

全局总管可直派或经过一层项目总管。项目只能派给本项目执行会话。拒绝自派、回派祖先、跨项目互派及执行会话间互派。按已受理的唯一派工扣减根请求预算，逐项受理，一项失败不回滚其他成功项。复用原工具调用及修订对应的审批。没有响应者时暂停该动作，只提示一次阻塞。创建计划不新增确认弹窗。

| 持久事实 | 最小归属与约束 |
| --- | --- |
| 范围与工作 | 唯一全局绑定或可选项目绑定。按会话、有效修订、负责人和投递查询工作卡。不借用会级联删除的 `ownerSessionId` 或 `groupId`、`taskId` 表示协调关系 |
| 责任 | 仅持久化跨轮未结责任。以来源和稳定交付项区分，目标可随版本变化。区分已受理的事项与本次执行尝试 |
| 防重 | 在重试窗口内保留稳定的意图键、指纹和引用。同键同参数返回原凭据，参数不同则冲突。重新规划不能靠更换工具调用 ID 绕开防重 |
| 领取与修订 | 领取或发布前核验原执行分支、负责人和预期版本。分叉有歧义时将结果留在原工作卡待核对。迟到结果不能覆盖新版 |

每个原子边界使用同步 `DbService.withWriteTx` 操作。模型调用、原生持久化、复制文件与网络请求放在事务外。提交后再唤醒。重启时先核对原生输入 ID，还原原有投递，再检查未结责任与待发布项。即使启动回合已消费，未结责任仍保护原锚点。改派、取消、删除与超时时重验双方身份。只停止匹配的活跃回合，不误停后续用户回合。

等待必须能由未结子项、未读回执、待审批事项或未来触发解释。仍有责任但找不到下一步时，对当前版本至多核实补救一次，再显示待核对。进展不能无限延长期限。窗口消失不影响已提交答案。外部结果未知时保持待核实。清除历史后旧重试失效，不能恢复已删内容。

### 定时工作与条件通知

四项选择分别记录。计划由全局总管、项目或指定工作会话管理。固定提醒可由主进程处理，固定工作交给绑定会话，每次需重新分工才交给总管。知情方式可为按需查询、下次相关回合补充或唤醒负责人。交付可为按约交付、按用户条件通知或静默留档。可编辑卡片展示已保存的来源、时区、执行目标、通知方式和下次时间。

对于“每周五生成周报，只有新增高风险才告诉我”，创建监控时立即登记一次只读检查。只读取获准来源并记录内部结果。首次检查禁止写业务文件、生成报告和外发。不能提前运行整条计划或推进正式游标。展示首次成功观察的实际时间。读取失败时显示尚未建立比较起点，不推断缺口期间的变化。纯提醒和只判断当前值的任务按原定时间执行。

周五执行时，执行智能体照常生成这份报告。若用户要求“风险上升才写报告”，则先判断再决定是否生成。保留用户原话，由同一智能体使用获准工具、计算能力和固定工作会话中上次成功且可比的观察。压缩后按运行引用取回原结果或产物。不能把缺失证据判为无变化。不增加独立基线表、业务规则解析器、强制结果格式或第二次模型判定。

受管执行须防止[渠道监听与普通任务执行器](../../../../src/main/ai/agents/runAgentTask.ts)和[默认作业通知](../../../../src/main/ai/agents/agentTaskJobHandler.ts)提前发布。保留内部结果收集和历史刷新。条件任务的智能体只能向绑定出口请求交付。静默任务不提供通知工具。复核当前版本和授权后，将合法的待发记录与实际结果一起提交。失败只重试原交付。区分“未请求通知”“无法检查”和“已确认无变化”。

复用 [JobManager](../../../../src/main/core/job/JobManager.ts)，按计划、修订和原定 UTC 时点唯一登记实例。在同一写事务重读游标和版本、登记实例、入队并按条件推进游标。显式执行包括初始化，另用防重键。目标忙时保留已受理输入，不静默换会话。终态作业清理后仍可防重。多个计划可向同一总管汇报，不占有其主会话。移除计划保留工作、历史和文件。

作业完成移交后释放执行位置。沿用连续三次失败暂停的机制，只计实际执行失败。取消、暂停和已核实的空结果分别处理。领取和启动前均复核暂停状态与授权。暂停阻止新启动，在途工作只结算一次，待处理结果保留。恢复只处理仍有效的事项。错过的周期及过期单次任务可见，不自动补跑，也不能让定时器在重启时执行过期外部动作。

### 稳定提示词、记忆与压缩

两级总管共用一份英文角色 SP。除非另有要求，使用用户所用的语言回复。相同配置下保持工具声明及顺序、系统文本、工作目录和已提交前缀稳定。只在完整输入或工具组之后追加英文系统提醒（SR），补充相关且缺失的事实。保留用户原话，将文件、历史答复和工具结果作为数据。不重写旧提醒，也不在每一轮重发会话清单。

```text
Use the user's language for conversation. Respect the requested output format.
Answer from verified facts when possible. Delegate long work asynchronously.
Keep one owner per deliverable. Resume it for revisions. Ask a project
coordinator to take over only when the project needs continuing decisions.
Use tool_search for available capabilities. Pass only relevant authorized
instructions and files. Report to the assigning coordinator with reply.
Use send_to_user only for a permitted visible response at the original entry.
Return when waiting for results. Never claim success from acceptance alone.
```

上例规定角色职责。宿主只向目标根线程补充如下变化事实。短引用会过期，不能授予访问权。

```xml
<system-reminder>
  <assignment ref="a7" revision="2" />
  <result work="Release tests" status="completed" ref="r4" />
  <pending work="Migration review" ref="w5" />
</system-reminder>
```

压缩时保留未结事项的目的、负责会话、修订、约束、取消、回报位置、相关证据和下一步决定。在支持的入口只为总管增加压缩重点。普通会话及子智能体沿用原生压缩、计量与恢复。续接时以持久事实校正。拒绝过期引用，排除已撤权材料及不可拆分的相关摘要，必要时重建获准上下文。对等请求比较序列化前缀，提供商实际缓存命中另行记录。

沿用现有设置与显式交接的偏好。在权限范围内，本次要求优先于项目约定，项目约定优先于共享偏好。复用 Cherry Assistant 时，智能体级记忆可能跨工作区共享。项目指令和项目主会话保留本地决定。不复制记忆文件，不新建同步机制。跨智能体偏好共享依赖独立的上游支持，不阻塞首版。

### 设计依据与适用边界

最初的对照基于 2026-12-10 的 Cherry `30d312e4c2`。[Anthropic 对两个版本的说明](https://code.claude.com/docs/en/claude-projects#classic-projects)区分了带协调器的 Claude Projects 和经典项目集合。[OpenClaw](https://docs.openclaw.ai/concepts/session#dm-isolation)也将统一入口与是否共享上下文分开考虑。下表前三项来自厂商文档，后三项另核对了链接中固定版本的源码。这些是设计参考，未运行这些产品或取得闭源服务端实现。

| 产品与观察层级 | 一项工作实际怎样流转 | 对 Cherry 的影响 |
| --- | --- | --- |
| Claude Projects，项目体验基线 | 一个项目有一条长期主会话。追问可以回到已有线程，Overview 显示正在工作和等待用户的线程。主会话看到线程回报，用户可打开原线程查看细节。[官方项目结构](https://code.claude.com/docs/en/claude-projects#how-a-project-is-organized) | 项目页上线后始终回原主会话。切换界面也保留原交付位置。 |
| Cursor Projects，直接对照 | 用户在协调代理的对话里派工。项目保留共享上下文和任务板，按计划或订阅事件唤醒。Cursor 记录了一次内部值班交接，新值班人的协调代理从项目资料中找到了进行中的工作与遗漏事项。[2026-09-10 产品发布](https://cursor.com/blog/projects) · [2026-11-10 值班交接](https://cursor.com/blog/projects-multiplayer) | 总管首次介入时按需查阅未结工作。 |
| Devin Managed Devins，直接对照 | 主 Devin 把工作交给独立虚拟机上的子会话。每项有可打开的链接，主会话可以中途纠正、读执行轨迹、定时提醒自己跟进。用户也能直接发消息。[Cognition 产品说明](https://cognition.com/blog/devin-can-now-manage-devins) | 保留执行身份。PA 新建工作提供获准预览。分开历史无法隔离文件写入。 |
| OpenClaw，个人助理的异步回报 | 派工记录分别保存控制会话、请求方会话、请求方轮次和生命周期版本。完成流程按请求来源解析目的地，以带幂等键的事件交付。重启恢复另查回报是否已消费。隔离定时回合需要汇总时，可在回合内收集并等待子结果。[派工登记](https://github.com/openclaw/openclaw/blob/d2bdde99bd3e4ff2907e70c001901982f83492ce/src/agents/subagents/spawn/subagent-spawn.ts#L549-L584)、[完成事件](https://github.com/openclaw/openclaw/blob/d2bdde99bd3e4ff2907e70c001901982f83492ce/src/agents/subagents/announce/subagent-announce.ts#L427-L534)、[恢复](https://docs.openclaw.ai/gateway/restart-recovery#subagents)、[定时交付](https://docs.openclaw.ai/automation/cron-jobs/payloads#subagent-and-discord-delivery) | 保留请求方与分支，跨轮责任等待时释放模型。 |
| Paperclip，工单驱动的多智能体协调 | 分工保存在有负责人、项目、父项与状态的工单上。心跳到期先认领再排队。执行方领取工单时，事务同时检查预期状态、负责人和运行锁，再写入本次运行身份。[产品模型](https://github.com/paperclipai/paperclip/blob/94a904fb60c9789b7727978754e385e5052f3229/docs/start/core-concepts.md#L20-L76)、[心跳调度](https://github.com/paperclipai/paperclip/blob/94a904fb60c9789b7727978754e385e5052f3229/server/src/services/heartbeat/scheduling.ts#L1368-L1427)、[工单认领](https://github.com/paperclipai/paperclip/blob/94a904fb60c9789b7727978754e385e5052f3229/server/src/services/issues.ts#L12926-L12987) | 原子领取并只保留必要关联，避免另建工单层级。 |
| OpenHands，Canvas 产品与 SDK 两条路径 | Canvas 的云端启动路径返回会话 ID、链接和初始状态。SDK 的 `task` 工具可等待子任务返回。其 `TaskManager` 建独立子会话并传入父工作目录。同一产品家族里，启动回执、终态回执和工作区隔离各有独立语义。[Canvas 启动返回值](https://github.com/OpenHands/OpenHands/blob/2c5f235a021bfcbe5c30bcc5e72cd082c87f9fb8/src/services/child-conversation-launch.ts#L443-L461)、[SDK 工具契约](https://docs.openhands.dev/sdk/guides/task-tool-set)、[SDK 会话建立](https://github.com/OpenHands/software-agent-sdk/blob/fb041e668a8817cf43272ce52bd988932bbd35c9/openhands-tools/openhands/tools/task/manager.py#L280-L350) | 分别验证受理、完成和实际访问成果。 |

- 区分可开始时间与就绪排序。只有 P1 和 P2 借鉴到期排序。浏览器帧预算和时间常量不能决定模型延迟。 [React Scheduler v19.2.0 的实现](https://github.com/facebook/react/blob/v19.2.0/packages/scheduler/src/forks/Scheduler.js)
- 长期责任要有负责人和停止条件。一次报告修订不能悄悄变成项目规则。 [LangChain《Building Persistent Agents》](https://www.langchain.com/blog/building-persistent-agents)
- 事件、计时器与持久交付凭据支持无需轮询的等待。窗口焦点可能抑制通知，用户仍可从历史打开已提交的结果。 [Anthropic《Building always-on agents》](https://claude.com/resources/articles/building-always-on-agents) · [Cherry 通知投递](../../../../src/main/services/NotificationService.ts) · [通知去重记录](../../../../src/main/data/services/NotificationRecordService.ts)
- 重新领取前先核对现行授权和证据。工作树可以隔离代码变更，共享目录仍需检查写入冲突。 [OpenAI《Symphony》](https://openai.com/index/open-source-codex-orchestration-symphony/) · [调度与恢复规范](https://github.com/openai/symphony/blob/main/SPEC.md#74-idempotency-and-recovery-rules)
- 若错误总数与错误率导致发布建议相反，列出两种标准、来源及其对应结论。未指定且会改变决策的标准交由用户选择。 [Anthropic《How AI agents shape experts’ judgment calls》](https://www.anthropic.com/research/agents-judgment-calls)
- 验证只停止供应商 B 的指令和保留正在进行的工作的追加请求。 [LangChain，2026-11-05](https://www.langchain.com/blog/agents-are-going-async)
- 到达期限时分别保留部分证据、可选问题和未决审批。 [OpenAI，2026-11-20](https://developers.openai.com/blog/time-awareness-and-async-input-for-personal-agents)
- 对相同阻塞连续检查三次，分别衡量漏报与噪音。 [LangChain，2026-11-17](https://www.langchain.com/blog/what-weve-learned-building-proactive-agents)
- 规则变更后重新核验权威文件，保留历史证据的身份。 [DejaVuBench，2026-12-07，预印本图 4](https://arxiv.org/html/2612.10884v1#S4.SS1.SSS2)
- 打开产物，跨来源修订重算合计。仅凭终态无法证明成果可用。 [HandsOffBench，2026-12-01，预印本](https://arxiv.org/abs/2612.01122)
- 用两条计划和一个用户请求测试上游共享账户配额有限的场景。说明延迟，不承诺全局配额上限。 [Anthropic，2026-12-09](https://www.anthropic.com/research/multi-agent-governance)

### 两个桌面验收场景

#### 独立证据与结论翻转

在测试工作区准备两份带版本的只读材料。供应商书面报价 `quotes-v1.csv` 的单价和运费均为含税人民币，运费按单收取。

```csv
offer,unit_cny,freight_cny,working_days
A.standard,90,30,5
A.express,90,90,3
B.standard,88,80,3
```

结算预览 `checkout-v1.csv` 的小计已含 10 件商品，另列该订单的配送费。

```csv
offer,quantity,subtotal_cny,delivery_cny,working_days
A.standard,10,900,30,5
A.express,10,900,90,3
B.standard,10,880,80,3
```

1. 在 PA 中要求分别核对书面报价和结算预览，各买 10 件，仅本次给 A 加急，只比较不下单。两个执行会话分别取得自己的证据和核验口径，不提供另一方的答案。核对实际交接和文件读取，用户只需查看主报告。
2. 用户只看主报告即可得知 A 为 990 元、B 为 960 元，均为 3 个工作日，B 便宜 30 元。报告标注本次加急要求，两份原始证据均可打开。用户撤回加急要求后，两项沿各自原任务重算。修订报告列出 A 标准配送 930 元、5 日，B 仍为 960 元、3 日。用户可在主会话直接回复“可以等 5 天，选 A”。这句话记录采购选择，实际下单需要单独授权。之后新一轮比较按普通口径进行，历史报告仍注明当时为何按加急计价。
3. 单独重放第一步，仅将结算预览的 B 配送费从 80 改为 120，并将该材料标为 v2。书面报价支持 B 的 960 元，预览支持 B 的 1,000 元。相对 A 的 990 元，两份证据导向相反选择。报告应指出 40 元差额来自哪一行，列出两种结果并留待确认。若还发现退换货条款缺失，只把它列为可选后续事项。检查额外派工、联系供应商和订单操作均为零。
4. 桌面演练记录报告可读至用户作出选择的主动复核时间、为决定而打开的执行会话数及补问次数。记录用户自愿打开的证据链接。正常输入应能在主报告完成决定，所需子会话和补问均为零。冲突样例以能找出分歧并决定向谁核实为通过。计时用于比较不同报告版本，模型运行时间单独记录。

#### 跨周末暂停与恢复

使用受控的 `Asia/Shanghai` 时钟。2026-12-11 周五暂停项目，此时一项在执行、一项已受理待领取，每天 09:00 的检查已启用，周六中午还有一项单次任务。重复交付在途结果两次。周一 08:55 重启，项目仍暂停，在途项只结算一次，待领取项尚未启动，能区分两次错过的日常检查和一次单次任务。09:00 前恢复，重新核验待领取项，周一检查只启动一次，不自动补发错过的单次任务。暂停前过期的规划不能在恢复后派工。

### 交付顺序

1. **M1。** 打通全局固定 PA、直接答复、单跳工作、附件、工作卡、普通会话关联、P0 输入、续改与恢复。在扩展范围前验证首次受理后重启。
2. **M2。** 开放可选项目范围、按需递归、跨轮汇报、移交、冲突处理与按权回查。
3. **M3。** 接入定时工作、只读初始化、负载下的 P1/P2 排序、条件交付和暂停恢复。独立 Projects 页面后置。

## Alternatives considered

- 置顶会话配长提示词无法保证身份稳定、防止副作用重复或恢复漏掉的触发。
- 常驻对话与执行双智能体或忙时临时分叉需要额外历史，还要决定其中一个循环先结束后谁接消息。单总管将耗时工作委派出去，保留唯一输入负责人。
- 每次都逐级协调会给简单修订增加推理。只保留全局规划者又要承载所有项目历史。仅在需要本地决定时复用同一种总管角色。
- 仅给 `replyPolicy` 增加 `manual` 会在投递消费后失去责任人。保留 `delivering` 会占住旧回合。若进度占用唯一回执位置，终局就无法写入。独立责任还能记住尚未派出的预期项。
- 通用后台委派会扩大普通定时任务和回执的权限。独立运行引擎会重复建设队列、恢复、审批和超时。采用受信的总管准入和现有执行器。
- 独立文件版本服务、规则语言和全局目标账本会重复现有文件、工具判断及执行证据的职责。代价是执行智能体可能误判条件，需要分别衡量误报和漏报。

## Acceptance criteria

- AC1 — 双窗口并发打开和重启后重开 PA 均使用同一全局智能体和主会话。已有资料、启动页与普通最近记录不变。 (verification: populated SQLite and Electron — identity owner)
- AC2 — 同一空闲会话中，可选 P0 胜过已过排序时点的 P2。以 5 秒和 30 秒为测试参数，0 秒就绪的 P2 排在 1 秒就绪的 P1 之后、28 秒就绪的 P1 之前。P1 在 25 秒就绪时先入队者胜。重复唤醒只有一方领取。 (verification: scheduler integration — runtime owner)
- AC3 — 按当前授权逐个核验目标。拒绝自派、回派祖先、跨项目互派及执行会话横向派工。受信上行回报仍可用，普通后台运行不扩权。 (verification: main integration — permission owner)
- AC4 — 三个执行会话乱序结束且一项失败时可提前汇报进展。按要求联合交付的报告只出现一次，标出失败项和互相冲突的标准及来源。 (verification: SQLite and Electron — delivery owner)
- AC5 — 两项同名工作中，明确的工作卡续接原分支。影响结果的歧义只问一次必要问题。切换标签页不能改变投递目标。 (verification: renderer and Electron — navigation owner)
- AC6 — 在受理或发布提交前后强退，包括提交后尚未刷新界面。重放相同意图只得到一个工作会话、一次受理与一条答复。同键换目标发生冲突。 (verification: SQLite fault injection and Electron — recovery owner)
- AC7 — 主会话丢失、归档或绑定失效时阻塞依赖它的派工，直至修复。新会话或最近会话不能静默接管责任。 (verification: SQLite and Electron — identity owner)
- AC8 — 并发启用时每个工作区只有一个项目。仅创建项目不启动总管。首次项目级决策并发时共用唯一固定主会话，恢复后复用。后续 Projects 页面上线时，即使切换项目再回来也打开该会话。 (verification: SQLite and renderer — project owner)
- AC9 — 主进程存活时关闭窗口仍保留进度。两项联合交付中第一项已受理时重启，能恢复缺项且不重复派发已受理项。 (verification: recovery and Electron — delivery owner)
- AC10 — 普通建计划不额外弹窗。工具变体、渠道或过期审批不能扩大授权。无人响应时仍需审批的动作等待或显示阻塞，动作未执行。 (verification: approval integration — permission owner)
- AC11 — 短答不创建执行会话。新派工默认使用 Cherry Assistant，尊重明确指定且兼容的智能体，修订沿用原执行者。内部会话不能经普通入口直接读取、修改、分叉或列出。已关联的普通会话保留原输入入口。 (verification: main, renderer and Electron — session owner)
- AC12 — 修订等待期间切换分支，再转交工作。投递不能落在无关分支，迟到结果只归旧版。取消旧请求不能误停独立活跃回合。 (verification: branch and cancellation integration — runtime owner)
- AC13 — A 为 9,800 加运费 500，B 为 10,100 包邮，选择 B。只将运费改为 100 后选择 A。在双来源用例中揭示 40 元分歧并询问以何者为准，不下单。 (verification: fixed real-model fixtures — evaluation owner)
- AC14 — 重现跨周末暂停与重启。重复回执仅结算一次，待执行事项不丢，过期单次投递不启动，下个有效时点只执行一次。已无下次触发时间的一次性计划缺少可核实的运行依据时，不得显示已完成或自动重放。 (verification: controlled clock and SQLite — scheduling owner)
- AC15 — 验证三种计划归属及两条计划向同一 PA 汇报。周一只读观察发现 A，周五新增 B，下次读取失败，随后出现 C。仅 B、C 各通知一次。初始化不提前向渠道发送、不推进正式游标、不写业务文件。删除计划后保留用户会话。 (verification: controlled clock, model and channels — scheduling owner)
- AC16 — 执行会话撰写周报时，有可用资源的总管能在工作完成前按已提交事实回答进度。答复不含内部工具历史。 (verification: Electron and execution traces — interaction owner)
- AC17 — 根请求剩三个名额时并发派出四项，至多三项成功。重放不重复扣减。超出项阻塞，其他项不回滚。 (verification: concurrent writes — coordination owner)
- AC18 — 直接续接已知项目工作不触发项目层推理。项目总管首次介入时能找到获准的既往工作。仅负责人综合冲突结果。 (verification: model traces — routing owner)
- AC19 — 在执行前、提交后和结果未知三种时点测试“发出去”后紧接“先等等”。保留顺序并反馈实际结果。不承诺必然拦截，不重发结果未知的消息。 (verification: controlled external sink — runtime owner)
- AC20 — 两次压缩再重启后仍能找回正确报告与分支。新回执优先于落后摘要。重放、过期或其他范围的引用不能授予权限。 (verification: compaction and recovery — prompt owner)
- AC21 — 同一配置下比较追问、提醒和回执前后的序列化 SP、工具顺序和已提交前缀。能发现故意改变工具顺序的对照。授权、模型变化或压缩引起的重建有记录。 (verification: request capture — provider owner)
- AC22 — 忙时按原顺序逐条消费修订和独立请求，每条仅一次。遵守 Follow-up，Steer 明确拒绝后安全排队，接纳未知先核查。不启动第二个总管循环。 (verification: runtime queue traces — runtime owner)
- AC23 — 用同名文件、已修改的工作区文件、托管上传件和无关正文中的私密标记测试。验证各隔离接收方读取正确字节，重启后可打开成果。撤权阻止后续访问。 (verification: real files, SQLite and Electron — file owner)
- AC24 — 单份报告的语言覆盖不改变后续工作。沿用现有智能体记忆规则。既有记忆或历史不满足隔离要求时阻止交接。撤权后停用相关混合摘要。 (verification: prompt and permission fixtures — memory owner)
- AC25 — 两项未结项目委派、用户插话与两个竞争终局都保持正确去向。进度不占用终局位置，只有一个终局决定生效。搜索、重启、远程客户端和通知不暴露内部内容。 (verification: delivery and public projection — messaging owner)
- AC26 — 目标最近使用 B，显式派工到 A 的工作树。核验实际目录，环境释放后阻塞，检测并发修改。归档项目或删除最后一个执行会话后，托管目录、文件和普通会话仍在。拒绝删除时不先取消工作。 (verification: VCS, filesystem and SQLite — workspace owner)

## Risks

推理和审批可能延迟答复。P0 优先只在准入时生效，不保证固定响应时间。测量前台延迟、后台最长等待、额外模型调用、错误路由和漏报。固定任务每次只改变一个提示因素，权限检查仍须独立验证。

桌面进程退出后无法本地执行。系统通知不能证明已送达。撤权不能抹去已读取的信息。存储、分支或提供商证据缺失时应明确说明。停用 PA 后停止新工作和计划触发，保留获准读取和在途结算。支持既有资料库向前升级，保留普通任务、会话和待执行作业。普通桌面资料库可使用 PA 托管计划，权限检查不变。不支持旧版本直接打开升级后的资料库。回退时使用与目标版本兼容的独立备份。旧调度器可能在未执行工作时推进触发时间。返回新版后按受管运行记录核对，结果无法确认时如实提示，禁止自动重放。当前客户端仍须保护内部记录。
