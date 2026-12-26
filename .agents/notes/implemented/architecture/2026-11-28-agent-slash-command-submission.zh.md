# Agent Note: Agent 斜杠命令不进入 Cherry 会话历史

Status: implemented

[English](2026-11-28-agent-slash-command-submission.md) | 中文

## 问题

Agent 输入框目前把大多数斜杠命令作为普通聊天输入发送。runtime 还未报告命令执行结果，主进程就已经预留了用户消息和助手回复，输入框也会记住命令，按 ↑ 时可以调出。现有的直连压缩路径可以跳过这些写入。runtime 的 `locally-handled` 回执在写入之后才到，无法用来统一这项策略。

## 决策

根据当前会话的命令目录识别 Agent 输入框里提交的斜杠命令。手输命令和从快捷面板选择的命令使用同一套匹配规则。未匹配的文本和路径继续走普通消息链路。执行前，主进程重新校验命令和选中的会话上下文。已识别的命令失效时，反馈失败并保留草稿。

在普通消息接收和输入历史记录之前分流。命令原文不进入 Cherry 用户消息、输入框历史和会话参考历史。用命令请求标识关联本次执行和可能出现的原生输入回显。实际回复继续使用现有的消息树。

具体 runtime 负责执行。Pi 和 Pi Durable 保留目标行为，Codex 使用原生控制或回合，Claude 和 ACP 可以用原生用户输入传递命令。调用这个输入接口本身无法证明已经执行模型回合。同一个命令的结果可能随参数或 runtime 状态变化，因此用实际执行证据判断，省去静态回合标记。保留现有的[目标策略](../feature/2026-10-11-agent-runtime-goal.md)和[原生压缩契约](../simplification/2026-11-12-native-agent-compaction.md)。

本地命令结果通过操作反馈呈现。命令启动模型工作时，在所选分支保留真实回复及其运行生命周期，无需为命令调用新增用户消息。重新打开会话后仍能查看回复，Cherry 的会话投影排除原生命令回显。原生记录的保留方式由 harness 协议决定。

带具体任务的已识别 `/plan` 按普通用户消息处理，并保留输入原文。裸 `/plan` 及 Codex `/plan off` 等已声明的控制参数走命令分发。输入框以本地化名称显示规划操作，补全时插入原生命令。空会话拒绝 `/compact`，显示提示并保留草稿。

保留已确认的原生上下文切换，包括在会话的同一位置连续重置。上下文边界可以承载原生绑定标识，无需保存命令原文或生成虚构回复。

复用 Agent 输入框的快捷面板，补全草稿开头的命令名。命令可以在会话目录中声明结构化的 `subcommands` 列表。准确匹配命令名后，用目录条目补全第一个参数，开始输入后续自由文本参数时结束子命令补全。命令所属的 runtime 提供候选。Pi 和 Pi Durable 提供各自能解析的目标操作，Codex 提供自己的目标操作和 `/plan off`。原生目录没有结构化候选时，仍可补全命令名。

按 Tab、在高亮候选上按 Enter 或点击候选，都会将候选填入草稿。用户通过现有发送动作提交。补全只替换当前词，保留词外的文本和附件，并沿用输入法和关闭面板的现有行为。

打开或重新激活普通 ACP、Claude Agent、本地 Claude Code 或 Codex 会话时，沿现有连接路径刷新命令目录。Main 复用可用连接，或等待正在进行的打开或恢复操作。Claude 读取 SDK 目录，已连接的 Codex 重新读取 Skill 列表。历史页、已归档会话或非活跃标签不会为了读取命令启动 runtime。Pi 和 Pi Durable 使用内置目录。

Pi 和 Pi Durable 也从会话可用的托管与工作区 Skill 中提供 `/skill:<name>` 补全，沿用现有 Skill 生效规则。Cursor 为其文档列出的用户和项目 Skill 目录提供相同语法。Cherry 从 Skill 描述文件读取候选名称和说明，再请 Cursor agent 按现有工具权限读取选中的描述文件。Cursor SDK 没有公开原生 Skill 发现和调用能力。ACP 命令目录仍由各 harness 提供。

提交 `/skill:<name>` 会创建一条普通用户消息，输入历史保留原文。Pi、Pi Durable 和 Cursor 在提交给模型时按当前会话解析 Skill，并传入描述文件引用和参数。Skill 不可用时，模型收到原始用户文本。

Antigravity 在同一个 ACP 目录中以 `/<name>` 发布 Skill 和控制命令。其 adapter 将已确认的原生控制命令保留在命令链路，并将其余条目标记为普通消息。Main 核对当前目录条目和连接后返回发送路径，Cherry 保存用户原文并交由 Antigravity 原生展开。

Runtime 目录从 harness 元数据、独立 Skill 目录或保留的原生语法确认 Skill 条目。在快捷面板选中 Skill 时，候选使用 Skill 图标，输入框插入以原生调用为提交文本的 token。草稿保留原生 Skill 标识，无需绑定 Cherry 托管的 Skill。Main 将确认的 Skill 按普通用户消息接收。没有 Skill 标识的条目继续走命令分发。 每个本地预设都声明 Skill 来源和调用形式，或记录目录不可用的原因。OpenCode 和 Amp 根据原生 Skill 目录提供 `/skill:<name>`，并在普通消息轮次中通过运行时的 Skill 工具加载选中的条目。

Runtime 包通过统一契约声明如何发现和执行命令。各包提供原生命令元数据，并声明自身支持的离线查询、实时推送或实时查询方式。Pi 和 Pi Durable 与 goal 解析器共用元数据，通用 ACP adapter 共用协议中的命令推送。Main 解析当前连接、分支和允许使用的 Skill 来源。离线目录接收显式的工作区和 Skill 输入。原生推送和查询结果更新当前连接的目录，Composer 和 Channel 帮助读取已发布的快照时无需启动 runtime。

Composer 在草稿中保留已选中或已识别命令的标识。目录变化或命令被移除时，草稿仍可保留。Main 在分发前校验命令标识、会话以及当前分支或连接。

Main 统一协调命令执行。Runtime 回执确认本地命令已处理，或确认 runtime 已接收提交。实际模型回复和回合结束继续通过 runtime 事件传递。Pi 的连接和目录共用 Skill 来源解析，Cursor 自己负责兼容发现。

## 备选方案

- 只在渲染进程过滤命令文本。命令行仍留在产品消息树和输入历史中，也可能改变后续回放时被视作会话输入的内容。
- 给每个命令添加静态回合标记。它无法描述 Codex `/plan` 这类行为取决于参数的命令，也无法证明动态发现的命令实际做了什么。
- 从原生参数提示字符串提取子命令。提示可以描述任意文本或 runtime 专属语法，解析它可能会推荐 runtime 从未声明的调用。

## 验证

- AC1 — 已识别斜杠命令绕过普通用户消息准入与 ArrowUp 历史、未识别斜杠文本按普通消息发送由 `src/shared/ai/agentSessionSlashCommands.ts` 与 `src/renderer/components/composer/variants/AgentComposer.tsx` 实现，并由 `src/renderer/components/composer/variants/__tests__/AgentComposer.test.tsx` 与 `src/renderer/components/composer/tools/__tests__/slashCommandsTool.test.tsx` 验证。
- AC2 — Pi/Pi Durable 目标控制、`/clear`/`/compact` 与 Codex 控制命令本地执行且不生成伪造对话回复由 `src/main/ai/runtime/piDurable/piCommandCatalog.test.ts` 与 `src/main/ai/runtime/taskCompaction.ts` 实现/覆盖，并由 `src/main/ai/runtime/piDurable/piCommandCatalog.test.ts` 与 `src/main/ai/runtime/acp/__tests__/acpCommandRouting.test.ts` 验证。
- AC3 — Claude 与 ACP 命令进入原生输入接口、保留真实回复并从 Cherry 历史排除命令回显由 `src/main/ai/runtime/acp/__tests__/acpCommandRouting.test.ts` 与 `src/main/ai/runtime/claudeCode/__tests__/desktopRuntime.integration.test.ts` 验证。
- AC4 — 主进程复核命令身份、会话与分支且拒绝时保留草稿由 `src/main/ai/agentSession/AgentSessionRuntimeService.ts` 实现，并由 `src/renderer/hooks/agent/__tests__/useAgentSessionSlashCommands.test.ts` 与 `src/main/ai/runtime/acp/__tests__/acpCommandRouting.test.ts` 验证。
- AC5 — 连续原生重置在无普通消息间隔时仍保留最新上下文绑定由 `src/main/ai/runtime/claudeCode/__tests__/desktopRuntime.integration.test.ts` 与 `src/main/ai/agentSession/__tests__/threadOwnershipCutover.test.ts` 验证。
- AC6 — Quick Panel 命令前缀补全仅替换活跃 token 并保留其余文本与附件由 `src/renderer/components/composer/tools/definitions/slashCommandsTool.tsx` 实现，并由 `src/renderer/components/composer/tools/definitions/__tests__/slashCommandsTool.test.tsx` 验证。
- AC7 — 结构化 `subcommands` 补全（含按运行时区分 `/goal` 候选、Codex 排除 Pi 专属子命令）由 `src/renderer/components/composer/tools/definitions/agentSlashCommands.ts` 实现，并由 `src/renderer/components/composer/tools/definitions/__tests__/slashCommandsTool.test.tsx` 与 `src/main/ai/runtime/piDurable/piCommandCatalog.test.ts` 验证。
- AC8 — 未知斜杠文本、后续参数与无子命令元数据命令不弹出子命令补全且 Escape 保留草稿由 `src/renderer/components/composer/tools/definitions/__tests__/slashCommandsTool.test.tsx` 验证。
- AC9 — 激活普通 Claude/Codex 会话时刷新实时命令与技能目录、只读历史与非活跃视图不启动连接由 `src/renderer/hooks/agent/useAgentSessionSlashCommands.ts` 实现，并由 `src/renderer/hooks/agent/__tests__/useAgentSessionSlashCommands.test.ts` 验证。
- AC10 — Pi Durable 与 Cursor 的 `/skill:<name>` 补全、普通用户消息准入、描述文件解析及不可用时回退原文由 `src/main/ai/runtime/skillCommands.ts` 实现，并由 `src/main/ai/runtime/__tests__/skillCommands.test.ts` 与 `src/main/ai/runtime/piDurable/piCommandCatalog.test.ts` 验证。
- AC11 — 快照读取（含 Channel 帮助）不开启空闲运行时且丢弃退役连接晚到刷新由 `src/main/ai/channels/__tests__/channelCommands.test.ts` 与 `src/renderer/hooks/agent/__tests__/useAgentSessionSlashCommands.test.ts` 验证。
- AC12 — 已选/已识别命令在目录更新后保持命令身份、失效时保留草稿不误发聊天由 `src/renderer/components/composer/variants/__tests__/AgentComposer.test.tsx` 与 `src/renderer/components/composer/variants/__tests__/agentComposerTokens.test.ts` 验证。
- AC13 — 技能回复走普通消息结算并在截断时保留错误且让排队追问获得独立回复由 `src/main/ai/runtime/__tests__/skillCommands.test.ts` 与 `packages/agent-runtime-pi-durable/tests/followups.test.ts` 验证。
- AC14 — 包导出的运行时命令发现与本地分发由主进程注入宿主参数消费，由 `packages/agent-runtime-claude-code/src/commands.ts` 与 `packages/agent-runtime-amp-acp/src/adapter.ts` 实现，并由 `src/main/ai/runtime/acp/__tests__/acpCommandRouting.test.ts` 与 `tests/e2e/smoke/agentSlashCommandLocalization.test.ts` 验证。
- AC15 — Antigravity ACP 技能走普通用户消息而 `/compact` 等控制项保持命令路由由 `src/main/ai/runtime/acp/` 实现，并由 `src/main/ai/runtime/acp/__tests__/acpCommandRouting.test.ts` 验证。
- AC16 — 通过 Tab/Enter/点击插入可删除技能 token 并在重挂载间保留调用与参数由 `src/renderer/components/composer/variants/agentComposerTokens.ts` 与 `src/renderer/utils/composerTokenPolicy.ts` 实现，并由 `src/renderer/components/composer/variants/__tests__/agentComposerTokens.test.ts` 验证。
- AC17 — 运行时特定技能标记跨目录刷新保留、精确命令名优先于别名、ZCode `/$name` 与 Codex 类型化技能输入由 `src/main/ai/runtime/acp/__tests__/acpCommandRouting.test.ts`、`src/main/ai/runtime/__tests__/skillCommands.test.ts` 与 `src/shared/data/presets/localAgents.ts` 验证。

## 影响

普通回合接收和原生输入恢复目前都关联一条已保存的用户消息。命令执行需要在没有该消息的情况下保留回复归属、取消、分支定位和恢复。原生传输接受输入时，可能还未将其放入回合。连接在分发中关闭时应保留不确定状态，避免自动重复执行。

有些子命令只在特定 runtime 状态下有效。候选反映支持的语法，执行时仍会校验当前状态。
