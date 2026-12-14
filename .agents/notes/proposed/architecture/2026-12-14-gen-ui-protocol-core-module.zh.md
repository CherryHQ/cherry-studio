# Agent Note: 协议包收成一个核心模块，`render_ui` 的提供规则收到一处

Status: proposed

[English](2026-12-14-gen-ui-protocol-core-module.md) | 中文

部分取代 [对话中的生成式界面](../../implemented/feature/2026-12-06-generative-ui.md)：其中的 Button 规则，以及协议包导出的那一组渲染辅助函数，改为四个入口和更窄的 Button 规则。`render_ui` 工具、组件清单、宽松读取、永久可读、提供规则、json-render 渲染和全局开关仍按那篇 note 的决定。

## Problem

生成式界面随 v2.2.8（2026-12-10）以 `render_ui` 函数工具的形式发布。工具方案保留：它让界面有自己的消息部件，所有读回复文本的地方不需要了解界面也不会出错；它的结构检查还能让模型在同一轮里改正界面。在这个方案之内还剩三处代价。

构建界面的逻辑散在应用、两个包和主进程里。应用用 partial-json 解析不完整的工具参数。协议包负责宽松读取，再建一层中间视图。`packages/ui` 里的 `toRenderSpec` 决定 Tab 标签、Image 是否还在写、Table 单元格的顺序，而这些都与平台无关。桌面端组件自己调用 `genUiMetricTone`、`composeGenUiMessage` 和 `genUiImageSource`，主进程又在包外加了一条本地图片规则。包导出了大约二十个辅助函数，每个读取方都得自己正确组合，所以第二个读取方（比如移动端）会把同样的决定再实现一遍。

一个 Button 要等界面里所有必填字段都有值才可点，哪怕它的消息一个都没引用。于是"跳过这个问题"的按钮，要等它想跳过的表单填完才可点。

每个运行时各自接入 `render_ui`。主进程在七处各自读取 `chat.gen_ui.enabled`（`agentMcpServers.ts`、`agentPromptPreview.ts`、`buildAgentParams.ts`、`agentSessionWarmup.ts`、`settingsBuilder.ts`、`durableDesktop.ts` 和 `piConnectionSignature.ts`）。Claude Code 和 Pi Durable 各自推导工具在运行时里的名字、各自判断要不要加 Inline UI 段落（`settingsBuilder.ts`、`piPrompt.ts`），也各自拦截子代理的调用（`guardRules.ts`、`piApprovalFacts.ts`）。改一条"谁能画界面"的规则，就得在每个运行时里各改一遍。

## Proposal

### 核心模块

`@cherrystudio/gen-ui-protocol` 成为一个深模块。对外接口只有四个入口，其余全部是内部实现。

| 入口 | 输入 | 输出 | 收拢的逻辑 |
| --- | --- | --- | --- |
| 读取 | 工具参数（流式输出中的不完整字符串，或已存储的输入对象）以及是否已写完 | 一份已解析文档；在有元素能渲染之前什么也不返回 | partial-json 解析、宽松读取、建树、Stack 和 Card 包裹、Tabs 修剪，以及最后写的元素 |
| 表单 | 一份文档和当前字段值 | 每个字段的实际值，以及每个 Button 是否可点、点了发什么消息 | 占位符解析、值格式化、默认值和必填规则 |
| 文本 | 一份文档 | Markdown | 画不出界面时使用的文本形式 |
| 校验 | 一份工具输入，以及对话能显示什么（例如本地图片） | 结构问题列表 | 严格 schema、结构检查，以及现在放在主进程的本地图片规则 |

已解析文档是普通数据：一个根，按 ID 存放、默认值已填好的节点，子节点，字段，以及每个节点已经做好的平台无关决定。Tabs 节点带着各个 Tab 的标签。Image 节点带着来源类别（URL、文件或被拒绝）以及是否要等地址写完。Table 节点带着按列排好的单元格。Metric 节点带着变化值的颜色。Icon 节点带着对应的 Lucide 名称。

表单入口是纯函数：适配器自己保存字段值，每次变化后向它查询 Button 状态。只有当 Button 消息引用到的每个必填字段都有值时，这个 Button 才可点；所以不引用任何字段的 Button 始终可点。占位符仍用 `{name}` 指代字段。

文本入口先把 Card 和 Tab 的标题加粗，再写内容。Text、Metric（`label: value (delta)`）、Progress（`label: N%`）、Alert（引用块）、Table 和 List 转成各自的 Markdown 形式。Chart 转成「类目 × 系列」的表格。来源是 URL 的 Image 写成带 alt 文字的 Markdown 图片，其他 Image 只写它的 alt 文字。字段、Button、Icon 和 Divider 省略。文本按需推导，不另存一份。复制和导出对已存储的 `render_ui` 部件使用它，这部分放在针对 [#26798](https://github.com/CherryHQ/cherry-studio/issues/26798) 的单独改动里，并与 [#27146](https://github.com/CherryHQ/cherry-studio/pull/27146) 协调。

`render_ui` 工具通过校验入口检查输入，仍然返回逐条列出问题的工具错误，让模型能在同一轮里改正界面。

包仍然导出组件清单（Storybook 的控件读它的 Zod schema）、严格的工具输入 schema、工具名判断，以及类型。其他辅助函数不再公开。这是一次破坏性的 0.x 发布；目前唯一的使用方是桌面端。

### 适配器

适配器把已解析节点的类型映射成组件，并保存字段值；凡是核心模块能做的决定，它都不做。

- 桌面端（`packages/ui`）继续通过 json-render 渲染。`toRenderSpec` 变成从已解析文档直接映射，组件不再调用协议包的辅助函数。是否保留 json-render 另行讨论。
- 移动端接入生成式界面时，用自己的 UI 包渲染同样的文档。

```text
render_ui tool arguments (streaming or stored)
            │
            ▼
@cherrystudio/gen-ui-protocol: Read ─► document ─┬─► Desktop adapter (json-render + @cherrystudio/ui)
                                                 ├─► Mobile adapter (own UI)
                                                 └─► Text ─► copy · export (#26798)
field values ─► Form ─► Button states
tool input ─► Check ─► tool error for the model
```

### 主进程里一处提供规则

由主进程里的一个模块决定一次请求是否提供 `render_ui`、要告诉模型什么：

- 每次构建请求或会话时，它读取一次 `chat.gen_ui.enabled`；上面七处读取都改为经过它。
- 它根据各运行时传入的事实，决定工具和 Inline UI 段落是否适用：对话能画界面也能发消息，会话没有关联渠道，请求不是划词操作窗口、隔离的子任务或 Doctor Agent。
- 它用运行时给工具起的名字生成 Inline UI 段落，Claude Code 和 Pi Durable 不再自己决定这一段。
- 它负责子代理拦截及其理由。`guardRules.ts` 和 `piApprovalFacts.ts` 改为询问它，不再各自匹配工具名。

各运行时只保留彼此真正不同的部分：怎样给 MCP 工具命名、怎样注册。提供规则本身不变。

### 保留的决定

请求里一旦有函数工具，3.1 之前的 Gemini 模型在 Gemini 和 Vertex 服务商上就会失去 Google 搜索，因为它们不能同时使用原生工具和函数工具。这是刻意的取舍：这些模型已经足够老，不为它们做兼容。生成式界面那篇 note 补上这一句。

### 兼容规则

组件清单仍然只增不减，已存储的输入永远可读。另有两条限制现在写进包的 README：

- 必填的枚举和必填的数值范围不能扩大。旧读取方会拒绝不认识的值，并丢掉整个元素；比如给 Chart 加一个新的 `type`，旧读取方上整张图都会消失。要扩大选择范围，只能加一个可选属性，或者换一个新组件。
- Button 消息里不能出现字面的 `{…}`：读取方会把它当成占位符，而且无法加入旧读取方也认的转义写法。

### 交付

1. 本 Spec。
2. 核心模块：四个入口、已解析文档、新的 Button 规则、改为通过入口断言的协议测试、`render_ui` 工具改经校验入口检查，以及桌面端适配器把文档映射到 json-render。用一个 minor changeset 记录这次破坏性的 0.x 发布，并按四个入口和 Button 规则更新生成式界面那篇 note。覆盖 AC1–AC6 和 AC9。
3. 提供规则：主进程里一个模块负责开关、提供条件、Inline UI 段落和子代理拦截，供 Assistant 话题、Claude Code 和 Pi Durable 使用。这一层给生成式界面那篇 note 补上 Gemini 那一句，并把本 note 移到 implemented。覆盖 AC7 和 AC8。

## Alternatives considered

- **把界面作为回复文本里的 `gen-ui` 代码块交付。** 本 Spec 的早先版本提出过这个方案，想去掉工具 schema（扣除提示词段落后每次请求约省 1,500 token）、画完界面后多出的一轮模型调用，以及对函数调用能力的要求。评审否决了它。所有读回复文本的地方都会拿到原始 JSON，除非各自剥掉代码块：订阅了渠道的定时任务会把回复文本发到聊天里（`runAgentTask.ts`），完成通知、话题命名和消息搜索索引也都直接读文本部件。以后每新增一个读文本的地方，都得记得这么做。代码块还丢掉了让模型在同一轮改正界面的工具错误。在 Electron 里用 DeepSeek V4.1 Flash 测试，Assistant 话题中代码块对五个视觉类问题都画了界面，对五个 Markdown 类问题都没画，和工具方案一样，行为上没有换来改进。
- **现在就移除 json-render。** 它提供的是树遍历和逐元素的错误边界，桌面端适配器可以直接做到。这次不纳入，单独讨论。
- **继续公开辅助函数。** 每个读取方仍要自己组合二十来个辅助函数，移动端会把桌面端在 `toRenderSpec` 里做的决定再做一遍。
- **每个界面另存一份文本兜底。** 由同一个读取器按需推导文本，就不会有第二份内容与之不同步。

## Acceptance criteria

- AC1 — 包的公开接口是读取、表单、文本、校验四个入口，加上组件清单、工具输入 schema、工具名判断和类型；已存储的 `render_ui` 输入和不完整的工具参数经读取入口得到的文档里，Tab 标签、Image 来源类别和等待状态、Table 单元格、Metric 颜色和 Icon 的 Lucide 名称都已确定（verification: unit）
- AC2 — 每个 fixture 经读取入口都按原样渲染出每个元素；未知属性、未知的可选 token、未知容器和未知叶子元素都只影响该元素本身（verification: unit）
- AC3 — 当且仅当 Button 消息引用的每个必填字段都有值时，Button 可点；不引用任何字段的 Button 在其他必填字段为空时也可点（verification: unit and renderer）
- AC4 — 文本入口把每个 fixture 转成 Markdown，保留每个 Text、Metric、Progress、Alert、Table、List 和 Chart 的值，省略字段、Button、Icon 和 Divider（verification: unit）
- AC5 — `render_ui` 返回的工具错误逐条列出校验入口报告的问题，包括对话无法显示的本地图片；没有问题的输入照常画出（verification: unit）
- AC6 — v2.2.8 存下的 `render_ui` 部件仍通过 json-render 内联渲染，它的 Button 仍能发送消息（verification: renderer and Electron）
- AC7 — 主进程只在一处读取 `chat.gen_ui.enabled`；Assistant 话题、Claude Code 和 Pi Durable 从同一个模块得到工具和 Inline UI 段落，规则不变：开关打开时提供；开关关闭时、关联渠道的会话、划词操作窗口、隔离的子任务和 Doctor Agent 都不提供（verification: unit and Electron）
- AC8 — Claude Code 子代理和继承上下文的 Pi Durable 子任务调用 `render_ui` 时，由同一条规则以同样的理由拒绝（verification: unit）
- AC9 — 包的 README 和生成式界面那篇 note 写明：必填的枚举或数值范围不能扩大，Button 消息里不能出现字面的 `{…}`（verification: docs gate）

## Risks

- **破坏性的包发布。** 公开接口变小。桌面端是唯一的使用方，在同一层里一起修改；移动端还没有接入这个包。
- **移动的决定可能改变用户看到的界面。** 把 Tab 标签、Image 等待状态和 Table 单元格从 `toRenderSpec` 挪进读取器，可能改变渲染结果。AC2 让每个 fixture 都走新路径渲染，AC6 在 Electron 里检查已存储的部件。
- **一个模块成为所有运行时的依赖。** 提供规则出错会同时影响所有运行时。规则的测试在同一处覆盖每个运行时的事实，这也正是让错误容易被发现的地方。
