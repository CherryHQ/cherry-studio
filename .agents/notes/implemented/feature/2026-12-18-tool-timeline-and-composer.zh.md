# Agent Note: 对话中的工具活动与输入区的用户请求

Status: implemented

[English](2026-12-18-tool-timeline-and-composer.md) | 中文

## 问题

用户想核对一次修改，可能要先展开读取结果，在参数表里找路径，再猜差异对应这次编辑还是整个回合。命令返回句柄后，进程可能仍在运行。订阅事件到达时，甚至可能没有工具在运行。重复的输入输出面板掩盖了这些区别。嵌套文本框和弹窗又让用户难以判断下一次输入会发给谁。

## 决策

工具活动留在对话里。只有存在需要用户回答的有效请求时，现有输入区才切换到明确且唯一的接收方。范围涵盖普通聊天和智能体共用的工具、嵌套活动、恢复的历史及对话截图。保留模型上下文、已存结果、权限策略、工作区访问边界和运行时能力。

### 评审示例

修复超时问题时，用户依次看到读取 `src/net/download.ts:18`、修改 `src/net/download.ts` 及增删数 `+3 −1`，还有命令 `pnpm test download`。点击路径可看最新文件。即使随后又改了一次，点击第一条的增删数仍能看到第一次修改。测试转到后台时，用户可以继续写草稿。只有另行发来的“超时设为多久？”这类用户请求才会改变编辑区的提交目标。

### 阅读一个回合

折叠组显示进度、失败和待决事项。单次调用的意图留在对应步骤。[工具分组决策](../../implemented/feature/2026-12-18-tool-process-groups.md)进一步区分整段工作的状态标题与组内具体操作的摘要。沿用普通聊天与智能体各自的展开偏好和用户手动选择。只有一条含义明确的调用时省去外层标题。仅在原回合和任务内合并连续探索，遇到写入、错误、用户请求或正文就分隔。折叠详情不能藏起待处理操作。

每行以一个位置固定的 14 px 单色图标开头。读取、修改、写入、命令、搜索和抓取分别使用文件、铅笔、保存、终端、放大镜和地球图标。随后按需显示弱化的动词、可辨认的对象、简短结果和展开入口。本提案仅调整[工具意图展示](../../archived/feature/2026-11-12-tool-call-intent.md)中的标题规则。已有的 `intent` 在当前可见层级只显示一次，工具行用真实命令或对象替代推测的活动标题。保留意图采集与推理内容的可见性规则。

用文字替代骨架屏、装饰性表情、彩底头像、嵌套卡片和常规成功徽标。保留用户身份与真实媒体。区分参数准备、等待决定、运行、成功、失败、拒绝、取消及回合结束但结果未知。读屏只播报关键转换。失败时保留类型图标，提供简短原因和可用的恢复操作。

按[设计系统](../../../../DESIGN.md)使用 `@cherrystudio/ui`、语义色、本地化文案和减少动效设置。展开、文件、变更和终端各有独立键盘焦点，选择文字或打开上下文菜单不会触发操作。次要操作在聚焦和悬停时均可见。窄栏保留可区分的路径片段、错误和主操作。装饰图标不进入焦点顺序。

### 各类工具留下的记录

| 操作 | 对话内 | 按需查看 |
| --- | --- | --- |
| Bash、PowerShell 与终端内容块 | 单层等宽排版，直接显示真实命令。首段输出前用文字说明运行中，随后展示有界尾部，初版取六行。区分无输出成功、退出码、失败与源记录截断。 | 在同一滚动区展开已记录的命令和日志，保留换行与复制语义。按原终端代次打开，不重跑、不接管、不创建 PTY。资源失效仍保留已记录输出。 |
| Read | 文件图标、动作、路径和可靠的行号或范围。文本、大文件和延迟 Read 省略正文、统计、占位及展开入口；图片 Read 通过轻量化媒体链接直接在对话流内渲染紧凑缩略图，并保留可点击的文件导航。 | 在右侧打开或复用文件标签并定位请求首行。保留复制和错误反馈。禁止把远端路径映射到同名本地文件。 |
| Edit、MultiEdit、Write、笔记本和补丁 | 每个受影响的文件列一次路径，增删数或查看变更独立可点。省略参数、回执与替换正文。 | 路径打开当前文件，增删数打开本次调用对该文件的历史差异。多文件分组，保留多段修改，删除项只提供差异。没有侧栏时仅原位展开差异。 |
| Grep 与 Glob | 模式、范围和已知命中数。 | 展开去重路径和短匹配行，直接定位原文，不重复搜索。 |
| WebSearch | 查询词与已知来源数。 | 按原排名显示标题、域名和短摘要。合并重复网址时保留原引用目标。 |
| WebFetch | 单页显示标题和域名，多页逐页说明结果。 | 沿用既有策略打开原链接或查看有界摘录。保留部分成功和错误。省略全文、敏感网址参数及额外的元数据请求。 |
| 知识库、记忆、技能与发现工具 | 动作、资源和可靠数量。 | 保留引用、文档定位及权限。内部句柄不能当成本地路径。 |
| 创建、配置、定时任务、通知与诊断 | 动作、具名对象和相关结果。 | 保留身份、下次运行时间、变更管理、撤销、下载和现有导航。敏感字段脱敏。 |
| 生成媒体、转换、二维码与交互产物 | 实际内容只展示一次。 | 保留预览、保存、认证和专用交互。内部隐藏调用继续隐藏。 |

工具行、回合汇总与变更面板共用同一份证据。优先使用可信补丁或前后文本。只有片段时按片段呈现，尤其是 `replace_all`。确认新建才可全算新增，覆盖写入需要基线。仅有新正文无法证明其中任何一种。区分基线缺失、空文本、无变化和删除。合计排除未知数量并标明不完整。禁止根据后来的磁盘内容、不完整的读取或整个工作区差异重建历史修改。若适配层能提供可选的新建证据，先评审再改持久化契约。

提供商执行的搜索、打开页面、页内查找及延迟结果都要区分明确为空与来源不可用。纯文本限长，密文不直接展示，错误提供可读原因。未知工具保留可辨认的身份、有界详情和复制能力。

### 用同一个输入区处理用户决定

居中和底部停靠都沿用正文宽度与单层边框。编辑区向上增高，到达上限后仅编辑内容滚动。文件、选区和引用按需出现在上方，可逐项移除。左侧保留添加、模式和固定工具，右侧按能力显示平铺的模型选择、推理强度、用量、听写、发送或停止。窄屏先收起次要操作。保留粘贴、拖放、历史、提及、斜杠命令、队列与上下文提示。

问题、命令、权限范围、差异和 Markdown 正文留在消息流。滚离请求时提供返回入口。用户在原编辑位置回应，输入区标明接收方。无需文字的决定只显示操作栏。按会话和请求隔离日常草稿、引用、选区和焦点。新请求排队并提示来源与数量，不抢焦点。提交前复核归属、版本和有效性。失败时保留草稿供重试。处理完只留一条只读记录，敏感答案不回显。

| 请求 | 行为 |
| --- | --- |
| AskUserQuestion | 按请求支持单选、多选、必答、回退、跳过和复核。直接在主编辑区填写答案或补充内容，去掉内嵌的“其他”输入框。通过校验后才前进。 |
| 工具审批 | 展示完整命令和工作目录、文件变更或连接器及目标，保留风险与实际授权范围。只提供受支持的选项。输入拒绝理由后收起允许操作，回车不得误批准。保留计算机操作的专用审查。授权不代表执行成功。 |
| 计划 | 模式切换、Markdown 正文、进度和审批分别处理。运行时可自动进入和退出。切换时更新模式指示并留下简短记录。计划随消息流排版，标题、列表、代码、表格、引用和链接只呈现一次。最新任务进度独立显示。仅有效评审请求提供针对该版本的批准或反馈。输入意见后以发送反馈替代批准。 |
| MCP 信息补充 | 即时表单、网址请求、结构化问题和后台问题在所属输入区处理，移除相应弹窗。保留字段约束、选项与校验错误。自由文本只用一个编辑区。打开外部网址不能视为已完成。区分接受、拒绝、取消本次请求和停止任务。 |

沿用 `ComposerCore` 背后的编辑器和回调。即时请求保留窗口、话题和请求身份。回答后台问题前重新读取任务，核对 `taskId`、`questionDigest` 及每个问题的键，再回传答案。支持网址和表单混合请求。拒绝过期、跨窗口或已处理的提交。返回否定结果时不得显示成功。禁止重跑工具或把日常草稿发给服务。

### 智能体通信与子智能体控制

会话创建、搜索、读取、改名、消息投递和委派都留在工具行。标明收发双方，区分同名对象，可打开相应会话或子任务流。仅展开允许展示的消息和附件。委派展示任务、工作区和结果。工作流步骤和待办进度沿用已有投影。

`session_send` 区分已受理、投递中、已处理和投递失败。已处理的消息仍可能执行失败或中断。仅在通过 `inReplyTo` 关联后才显示反向回复。未要求回信时不显示等待。子智能体启动、发消息、列举、等待、中断、恢复、停止与取消委派分别记录。等待超时不能说明任务结果。这些事件不能切换输入区、指定接收方、拦截发送键或增加控制面板。只有另行发给用户的明确请求才进入应答流程，保留 `originSessionId`、`requestId` 和适用的 `approvalId` 并通过 `ai.agent.delegation.respond` 回传。

### 跨回合的长调用

任务可以直接在后台启动，也可以由运行时通知转入后台，或在手动转入得到确认后切换。保留原行和展开状态。运行期间智能体可继续处理其他工作。展示实测进度或简短状态，仅在可用时提供日志及跳转。手动转入只对符合条件的资源开放，例如正在运行、由当前回合保留的 Bash 管道。关闭预览、结束回合和停止任务分别处理。

连接级活动任务快照整份替换，逐任务生命周期事件沿用各自的身份规则。更新原调用必须有驱动提供的明确关联。禁止按命令、顺序、时间或碰巧相同的编号匹配。Claude Code 和 Grok ACP 可能提供任务关联，Pi Durable 可能返回运行中的执行记录和游标。尊重各驱动的能力。无法关联的任务单独显示为轻量行。每个已知任务只计一次。断开或消失时移出实时计数，若无终态则保留最后一次观测并标明结果未知。恢复时不重跑、不改变滚动位置。

### MCP 身份、任务和事件

拒绝、取消或失败时仍展示服务器实例和真实工具名。宿主能确认的第一方连接器或维护中的预设使用随应用提供的单色 `currentColor` 标志。集中映射稳定的服务身份，区分同一插件下的不同服务。改名保留标志，安装来源变更后重新判断，按调用当时的身份展示。新增标志要提供获准使用的素材、来源和主题示例。禁止根据名称、输出、域名子串或任意图标网址推断品牌。无法确认的历史、缺失素材或多个服务器混合时回退到 `McpLogo`。无品牌内置工具保留语义图标。标志不代表信任或授权。

依据 `ToolCallView.identity.mcp` 路由。第三方同名 Read 或 Bash 保留服务器信息，不能获得特权本地操作。展开优先展示有意义的文本、结构化条目、混合媒体或资源。参数和原始复制放入按需展开的详情，沿用脱敏规则。MCP Apps 保留隔离和来源确认，同一调用只挂载一次，失败可恢复。

| 信号 | 展示位置 |
| --- | --- |
| 进度 | 依据 `callId` 更新原调用。只有进度时不创建任务。 |
| [MCP 任务](2026-12-16-mcp-tasks-agent-native.md) | 快速完成直接展示结果。服务返回分离句柄后跟踪本地任务并核对服务器和会话归属。当前会话快速等待窗口默认 15 秒，需要交互时也可分离。禁止把该计时规则套用到普通聊天或其他运行时。 |
| 任务状态 | 区分运行、等待输入、完成、失败和取消。仅有效的用户问题提供应答入口。提交后等待权威状态，取消得到确认前显示取消中。主动调用的列举、查询或取消工具各有一行，内部轮询不生成工具行。 |
| 任务唤醒 | 仅真实投递的通知按到达顺序留下简短回报。可定位时链接原调用。避免重复大段结果或提供第二个提交按钮。后续更新不改写历史通知。 |
| [事件订阅](2026-12-16-mcp-events-agent-native.md) | 发现、订阅、退订分别记录。动态创建订阅保留显式审批。建立成功即结束该次调用。暂停、恢复和删除留在自动化管理。 |
| 事件批次 | 仅在接收会话展示来源、种类、范围、时间、数量及截断提示。会话订阅唤醒原会话，智能体订阅可新建或复用会话，不抢焦点。按实际投递身份去重。只读载荷与指令分开显示。后续每次工具调用独立记录和授权。 |

### 职责和交付顺序

沿用[工具渲染](../../implemented/architecture/2026-12-14-tool-render-unification.md)和[结果存储](../../implemented/architecture/2026-11-09-tool-result-projection-boundaries.md)的边界。共用 `projectToolCall`、`resolveToolRoute` 和 `ToolPartRenderer`，标题保持轻量，正文按需挂载。每迁移一类就移除对应的重复外壳。[终端](../architecture/2026-11-14-shared-agent-terminal.md)与[差异审阅](../architecture/2026-12-15-host-diff-surface.md)仍由宿主负责。复用会话任务视图、`McpTaskService` 和 `McpEventSubscriptionService`。不新增渲染端调度器、逐行服务器目录订阅、持久化 SVG、提前读取结果或第二套路由。

1. 采集相同场景的基线。用 Read 确立公共行，迁移其他类型前检查延迟挂载、分组和焦点。
2. 覆盖日常输入、明确的用户决定及只读历史。使用两个会话独立验证智能体通信。
3. 接入命令输出和跨回合任务。分别验证可手动转后台的终端和不支持转入的运行时。
4. 统一本次调用与回合差异的证据，再迁移搜索、网页抓取及引用。
5. 覆盖品牌和未验证的连接器、任务、事件投递及应用。完成其余内置工具与扩展。确认消费者后再删除旧路径，每类工具均能独立回退。

## 考虑过的替代方案

通用输入输出卡片重复展示数据，容易引入提前加载。每条消息再挂一个实时终端会重复管理进程。用当前磁盘猜历史改动、用显示名称猜身份，都可能给出看似可信的错误结论。独立审批弹窗和内嵌应答框会与当前草稿争夺焦点。把所有唤醒都当作工具完成，会丢失主动推送事件的来源和目标。

## 影响

历史数据稀疏时只能保守展示。缺少基线时可核实的行数可能减少，无法确认的连接器也可能失去品牌标志。明确提示这些缺口，新增元数据另行评审。长回合中决策入口与待审内容相距较远，容易忽略风险。保持来源与返回入口可见，提交时复核具体请求。否则迟到的事件可能覆盖更新的任务或草稿。

## 验证

- AC1 — `src/renderer/components/chat/messages/tools/frame/ToolPartRenderer.tsx`、`src/renderer/components/chat/messages/tools/frame/__tests__/ToolPartRenderer.test.tsx`、`src/renderer/components/chat/messages/tools/shared/ToolIdentity.tsx` 与 `src/renderer/components/chat/messages/blocks/MessageProcessGroup.tsx` 保持稳定前置图标、单层意图展示、尊重手动折叠并保留失败与待审批可见性。
- AC2 — `src/renderer/components/chat/messages/tools/model/projectToolCall.ts`、`src/renderer/components/chat/messages/tools/model/__tests__/projectToolCall.test.ts` 与 `src/renderer/components/chat/messages/tools/__tests__/AgentToolRenderer.test.tsx` 验证了参数准备、执行、待审批、完成、失败、拒绝、取消及回合结束但未知状态。
- AC3 — `src/renderer/components/chat/messages/tools/agent/__tests__/ReadTool.test.tsx` 与 `src/renderer/components/chat/messages/tools/__tests__/ClickableFilePath.test.tsx` 验证了无正文文本 Read 行、图片 Read 以轻量化媒体链接渲染紧凑缩略图且不携带 raw base64、相对路径/Windows 路径/空格路径与行号定位及文件失效反馈。
- AC4 — `src/renderer/components/chat/messages/tools/agent/__tests__/TerminalOutput.test.tsx` 与 `src/renderer/components/chat/messages/tools/agent/__tests__/BashOutputTool.test.tsx` 验证了有界命令输出、无输出成功、失败、截断、后台与历史命令及不重跑、不接管地打开原终端。
- AC5 — `src/renderer/components/chat/messages/tools/agent/__tests__/AgentFileDiffView.test.tsx` 与 `src/renderer/components/chat/messages/tools/agent/__tests__/CoreToolPresenters.test.tsx` 验证了路径打开当前文件与增删数打开本次历史差异、多文件、删除、空文本与多段修改。
- AC6 — `packages/agent-runtime-acp/src/filePatches.ts`、`packages/agent-runtime-acp/tests/tools.test.ts`、`src/main/ai/runtime/acp/__tests__/harnessTools.test.ts` 与 `src/renderer/components/chat/messages/tools/agent/__tests__/AgentFileDiffView.test.tsx` 验证了已核实写入统计、未知基线如实呈现及行内/回合/Changes 一致性。
- AC7 — `src/renderer/components/chat/messages/tools/agent/WebFetchTool.tsx`、`src/renderer/components/chat/messages/tools/webSearch/MessageWebSearch.tsx`、`src/renderer/components/chat/messages/tools/webSearch/__tests__/MessageWebSearch.test.tsx` 与 `src/renderer/components/chat/messages/tools/frame/__tests__/ToolPartRenderer.test.tsx` 验证了单页/批量/重复/部分/空/错误搜索与抓取结果及原引用目标保留。
- AC8 — `src/renderer/components/chat/messages/tools/agent/__tests__/CoreToolPresenters.test.tsx`、`src/renderer/components/chat/messages/tools/agent/__tests__/ScheduledTaskTool.test.tsx`、`src/renderer/components/chat/messages/tools/agent/__tests__/ToMarkdownTool.test.tsx`、`src/renderer/components/chat/messages/tools/knowledge/__tests__/MessageKnowledgeSearch.test.tsx`、`src/renderer/components/chat/messages/tools/painting/__tests__/MessageGenerateImage.test.tsx` 与 `src/renderer/components/chat/messages/tools/genUi/__tests__/MessageGenUi.test.tsx` 覆盖了内置工具族与第三方同名隔离。
- AC9 — `src/renderer/components/chat/messages/tools/frame/__tests__/ToolPartRenderer.test.tsx` 与 `src/renderer/components/chat/messages/tools/agent/__tests__/ReadTool.test.tsx` 验证了折叠态延迟挂载、文本 Read 不触发结果详情请求，以及图片 Read 通过轻量化媒体资源链接展示且不流式输出 raw base64。
- AC10 — `src/renderer/components/chat/messages/tools/frame/__tests__/ToolPartRenderer.test.tsx`、`src/renderer/components/chat/messages/tools/__tests__/toolRenderBoundary.test.ts` 与 `src/renderer/components/chat/messages/blocks/__tests__/MessagePartsRenderer.test.tsx` 验证了键盘焦点、本地化文案、窄栏截断与恢复边界。
- AC11 — `src/renderer/components/chat/messages/tools/mcp/MessageMcpTool.tsx`、`src/renderer/components/chat/messages/tools/__tests__/MessageMcpTool.test.tsx` 与 `src/renderer/components/chat/messages/tools/registry/__tests__/resolveToolRoute.test.ts` 保留了拒绝/取消时的 MCP 身份、第三方同名隔离以及文本/结构化/延迟/原始复制路径。
- AC12 — `src/renderer/components/chat/messages/tools/__tests__/MessageMcpTool.test.tsx`、`src/renderer/components/mcp/McpTaskRespondDialog.tsx` 与 `src/renderer/components/mcp/__tests__/McpTaskRespondDialog.test.tsx` 覆盖了后台任务响应与取消不重跑以及 MCP App 单次隔离挂载。
- AC13 — `src/renderer/components/chat/messages/tools/shared/ProviderMark.tsx`、`src/renderer/components/chat/messages/tools/shared/ToolIdentity.tsx` 与 `src/renderer/components/chat/messages/tools/__tests__/MessageMcpTool.test.tsx` 验证了本地单色第一方品牌标志、改名稳定性及未验证连接器的 `McpLogo` 回退。
- AC14 — `src/renderer/components/composer/ComposerCore.tsx`、`src/renderer/components/composer/__tests__/ComposerCore.test.tsx`、`src/renderer/components/composer/variants/__tests__/ChatComposer.test.tsx` 与 `src/renderer/components/composer/variants/__tests__/AgentComposer.test.tsx` 覆盖了居中与停靠布局、多行输入、附件、固定工具、排队、模型选择及发送/停止控件。
- AC15 — `src/renderer/components/composer/variants/AskUserQuestionComposer.tsx`、`src/renderer/components/composer/variants/__tests__/AskUserQuestionComposer.test.tsx`、`src/renderer/components/composer/variants/__tests__/askUserQuestionComposerRequest.test.ts` 与 `src/renderer/components/composer/variants/__tests__/askUserQuestionDraftCache.test.ts` 验证了单选/多选、补充文本、回退/跳过、校验、失败保稿与只读历史。
- AC16 — `src/renderer/components/composer/variants/PermissionRequestComposer.tsx`、`src/renderer/components/composer/variants/__tests__/PermissionRequestComposer.test.tsx`、`src/renderer/components/composer/variants/__tests__/permissionRequestComposerRequest.test.ts` 与 `src/renderer/components/composer/__tests__/ComputerUseApprovalComposer.test.tsx` 验证了完整审批目标与范围、输入拒绝理由禁用允许以及 Computer Use 专用审查。
- AC17 — `src/renderer/components/chat/messages/tools/agent/ExitPlanModeTool.tsx`、`src/renderer/components/chat/messages/tools/agent/__tests__/agentPanelMarkdown.test.tsx` 与 `src/renderer/components/composer/variants/__tests__/PermissionRequestComposer.test.tsx` 区分了普通计划正文与有效计划评审的批准/反馈。
- AC18 — `src/renderer/components/composer/useToolApprovalComposerOverrides.ts`、`src/renderer/components/composer/__tests__/useToolApprovalComposerOverrides.test.ts`、`src/renderer/components/composer/variants/__tests__/agentDraftCache.test.ts` 与 `src/renderer/components/composer/__tests__/ComposerCore.test.tsx` 验证了多请求排队、会话切换、IME、过期及原草稿与焦点恢复下仅有一个可操作输入区。
- AC19 — `src/renderer/components/chat/messages/tools/agent/ExitPlanModeTool.tsx`、`src/renderer/components/chat/messages/tools/agent/__tests__/agentPanelMarkdown.test.tsx` 与 `src/renderer/components/chat/messages/tools/__tests__/AgentToolRenderer.test.tsx` 覆盖了计划模式自动进出、纯 Markdown 排版与显式评审反馈。
- AC20 — `src/renderer/components/McpInteractionHost.tsx`、`src/renderer/components/__tests__/McpInteractionHost.test.tsx`、`src/renderer/components/mcp/McpRequestSurface.tsx`、`src/renderer/components/mcp/McpTaskRespondDialog.tsx` 与 `src/renderer/components/mcp/__tests__/McpTaskRespondDialog.test.tsx` 将即时表单、外部 URL 授权与后台任务问题收敛到所属输入区，并执行新鲜度与 `questionDigest` 校验。
- AC21 — `src/renderer/components/chat/messages/tools/agent/__tests__/SessionSendTool.test.tsx`、`src/renderer/components/chat/messages/tools/agent/__tests__/SessionCreateTool.test.tsx`、`src/renderer/components/chat/messages/tools/agent/__tests__/SessionResultCards.test.tsx` 与 `src/renderer/components/chat/messages/tools/agent/__tests__/AgentDelegationCard.test.tsx` 区分了投递/回复状态与子任务控制且不切换输入区。
- AC22 — `src/renderer/components/composer/variants/__tests__/AskUserQuestionComposer.test.tsx`、`src/renderer/components/composer/variants/__tests__/PermissionRequestComposer.test.tsx` 与 `src/renderer/components/composer/__tests__/ComposerCore.test.tsx` 验证了提问/反馈/审批共用单一主编辑区、无内嵌“其他回答”框及按会话恢复原草稿。
- AC23 — `src/renderer/components/chat/messages/blocks/BackgroundShellContext.tsx`、`src/renderer/components/chat/messages/tools/agent/__tests__/TerminalOutput.test.tsx` 与 `src/renderer/components/chat/messages/tools/agent/__tests__/BashOutputTool.test.tsx` 验证了后台转入保持单行、按能力控制操作以及回合结束与任务结束分离。
- AC24 — `src/renderer/components/chat/messages/tools/agent/__tests__/AgentExecutionTimeline.test.tsx` 与 `src/renderer/components/chat/messages/blocks/BackgroundShellContext.tsx` 验证了显式驱动关联、未关联任务隔离、快照全量替换与断连处理不产生误关联或重复计数。
- AC25 — `src/renderer/components/chat/messages/blocks/McpWakeupMessageCard.tsx`、`src/renderer/components/chat/messages/blocks/__tests__/McpWakeupMessageCard.test.tsx` 与 `src/renderer/components/chat/messages/tools/__tests__/MessageMcpTool.test.tsx` 验证了快速返回、仅进度、分离任务、输入/取消态与真实唤醒回报。
- AC26 — `src/renderer/components/chat/messages/blocks/__tests__/McpWakeupMessageCard.test.tsx`、`src/renderer/pages/agents/components/AgentRightPane/__tests__/SessionMcpConnectorsSection.test.tsx` 与 `src/main/ai/mcp/events/__tests__/McpEventSubscriptionService.test.ts` 验证了已完成订阅不计入运行数及批次仅在所属会话投递一次。
- AC27 — `src/renderer/components/chat/messages/blocks/McpWakeupMessageCard.tsx` 与 `src/renderer/components/chat/messages/blocks/__tests__/McpWakeupMessageCard.test.tsx` 提示截断批次，并将不可信事件数据作为只读展示而不触发远端请求、授权、输入区切换或自动发送。
