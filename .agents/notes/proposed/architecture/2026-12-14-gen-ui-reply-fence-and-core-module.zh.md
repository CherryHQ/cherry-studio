# Agent Note: 生成式界面改为回复中的代码块，由协议包的一个核心模块读取

Status: proposed

[English](2026-12-14-gen-ui-reply-fence-and-core-module.md) | 中文

部分取代 [对话中的生成式界面](../../implemented/feature/2026-12-06-generative-ui.md)：`render_ui` 工具、它的提供规则、借工具错误让模型修正、Button 规则和 json-render 渲染，改为回复里的 `gen-ui` 代码块加一个核心模块。组件清单、只暴露 token 的属性、宽松读取、永久可读、fixtures、Image、Button 消息和全局开关仍按那篇 note 的决定。本提案还把 `render_ui` 从 [Pi Durable MCP 工具搜索发现](../../implemented/bug-fix/2026-11-13-pi-durable-mcp-tool-search-discovery.md) 中移除，那里的 always-load 机制保留给其他 `cherry-tools` 工具。

## Problem

生成式界面随 v2.2.8（2026-12-10）以 `render_ui` 函数工具的形式发布，默认开启。界面是回答的一部分，却走工具通道送出。下面这些代价都来自这个选择，而不是来自协议本身：

- 每次提供这个工具的请求都带上它的 schema 和说明，实测分别为 13,872 和 1,034 个字符，再加 960 个字符的提示词段落，合计约 15,900 个字符，不管这次回复画不画界面。
- 请求里一旦有函数工具，3.1 之前的 Gemini 模型在 Gemini 和 Vertex 服务商上就会失去 Google 搜索，因为它们不能混用原生工具和函数工具。输入框只按 MCP 预测路由，所以搜索按钮仍显示可用。
- 这个工具有 `execute`，又没有停止条件，所以每画一次界面就要带完整上下文多跑一轮模型；工具结果里还得专门告诉模型不要复述界面、结束本轮。
- 只有能使用工具的模型才拿得到它。每个运行时都要单独接入：AI SDK 工具、`cherry-tools` MCP 注册、Pi 工具搜索里的 always-load 例外、防 codemode 调用的 `callers: ['model']`、Claude Code 子智能体守卫、Pi 子线程拒绝、隔离子任务排除，以及一条审批策略。主进程里有 21 个文件为它服务。
- 界面放在工具部件里，不在回复文本里。复制、导出、话题命名、存入知识库和消息引用都只读文本部件，所以拿不到它的任何内容。

构建界面的逻辑也散在应用、两个包和主进程里。应用用 partial-json 解析不完整的工具参数。协议包做宽松读取，建出一个中间视图。`packages/ui` 里的 `toRenderSpec` 决定 Tab 标签、Image 是否还在写、Table 单元格顺序，这些本来与平台无关。桌面组件自己调用 `genUiMetricTone`、`composeGenUiMessage` 和 `genUiImageSource`，主进程还在包外另加了本地图片规则。协议包导出约二十个辅助函数，每个读取方都得自己把它们正确组合，于是 Mobile 这样的第二个读取方会把同样的决定再实现一遍。json-render 钉在 0.23，只负责遍历树和隔离单个元素的错误，代价却是第二种 spec 格式、一次 `as unknown as` 的清单强转，以及对它 `$` 表达式解析的专门防护。

有两个事实降低了转向的成本。移动端还没有接入这个包：`cherry-studio-app` 不依赖 `@cherrystudio/gen-ui-protocol`。工具适配层没有设置 `strict` 模式，所以工具通道也不约束解码，它的校验本来就发生在模型写完输入之后。

## Proposal

### 交付：回复里的代码块

模型在 Markdown 回答的任意位置写一个语言为 `gen-ui` 的代码块来画界面。代码块内容就是原来工具接收的 JSON，`{"elements": [...]}`，所以同一个读取器既读新的代码块，也读已存储的 `render_ui` 输入。读取方也接受裸的元素数组。一条回复可以有多个代码块，每个都是独立的界面，字段名各管各的。

- 不再提供工具。请求里不再有 `render_ui` 的 schema，画完界面后也不再多一轮，上面列出的各运行时注册、守卫和拒绝全部去掉。
- Inline UI 提示词段落改为教模型写代码块：什么时候画、格式、由 Zod 清单生成的组件索引（每个组件一行），以及一个示例。整段不超过 8,000 个字符。智能体会话仍把提问交给 AskUserQuestion。
- 满足以下条件时才加这一段：全局开关打开；对话能绘制也能发消息（有话题，不是一次性窗口）；会话没有关联渠道；请求不是隔离子任务，也不是 Doctor 智能体；模型不在 Inline UI 黑名单里。不再要求模型支持函数调用。
- 黑名单和提示词组装放在一起，位于主进程，初始内容来自 AC14 的评测。模型在那里的回复达不到要求，就列入黑名单。
- `chat.gen_ui.enabled` 含义不变，只是现在只控制这一段提示词，默认仍开启。
- 消息的 Markdown 代码块分流（`src/renderer/components/chat/messages/markdown/CodeBlock.tsx`）把 `gen-ui` 代码块交给 gen-ui 视图。代码块还没闭合时界面流式生长；最后写的那个元素的值可能还没写完。写完后，如果代码块解析不了，或者一个元素都渲染不出来，就按普通代码块显示。
- 未发送的字段值按消息 ID 和代码块在消息中的序号缓存。
- 已存储的 `render_ui` 部件通过同一个核心模块继续以内联、可交互的形式渲染，永远如此。只是新请求不再提供这个工具。

### 核心模块

`@cherrystudio/gen-ui-protocol` 成为一个深模块。对外接口只有四个入口，其余全部是内部实现。

| 入口 | 输入 | 输出 | 收拢的逻辑 |
| --- | --- | --- | --- |
| 读取 | 来源（字符串形式的代码块内容或不完整的工具参数，或已存储的输入对象）以及是否已写完 | 一份已解析文档；在有元素能渲染之前什么也不返回 | partial-json 解析、宽松读取、建树、Stack 和 Card 包裹、Tabs 修剪，以及最后写的元素 |
| 表单 | 一份文档和当前字段值 | 每个字段的实际值，以及每个 Button 是否可点、点了发什么消息 | 占位符解析、值格式化、默认值和必填规则 |
| 文本 | 一份文档 | Markdown | 画不出界面时使用的文本形式 |
| 校验 | 一份输入，以及对话能显示什么（例如本地图片） | 结构问题列表 | 严格 schema、结构检查，以及现在放在主进程的本地图片规则 |

已解析文档是普通数据：一个根，按 ID 存放、默认值已填好的节点，子节点，字段，以及每个节点已经做好的平台无关决定。Tabs 节点带着各个 Tab 的标签。Image 节点带着来源类别（URL、文件或被拒绝）以及是否要等地址写完。Table 节点带着按列排好的单元格。Metric 节点带着变化值的颜色。Icon 节点带着对应的 Lucide 名称。

表单入口是纯函数：适配器自己保存字段值，每次变化后向它查询 Button 状态。只有当 Button 消息引用到的每个必填字段都有值时，这个 Button 才可点；所以不引用任何字段的 Button（比如跳过这个问题的按钮）始终可点。占位符仍用 `{name}` 指代字段。

文本入口先把 Card 和 Tab 的标题加粗，再写内容。Text、Metric（`label: value (delta)`）、Progress（`label: N%`）、Alert（引用块）、Table 和 List 转成各自的 Markdown 形式。Chart 转成「类目 × 系列」的表格。来源是 URL 的 Image 写成带 alt 文字的 Markdown 图片，其他 Image 只写它的 alt 文字。字段、Button、Icon 和 Divider 省略。文本由同一个读取器按需推导，不另存一份。

包仍然导出组件清单（Storybook 的控件读它的 Zod schema）、提示词用的组件索引、代码块语言名、识别已存储部件用的工具名判断，以及类型。严格的输入 schema 在第 4 层去掉 `render_ui` 工具之前继续导出给工具使用。其他辅助函数不再公开。这是一次破坏性的 0.x 发布；目前唯一的使用方是桌面端。

### 适配器

适配器把已解析节点的类型映射成组件，并保存字段值；凡是核心模块能做的决定，它都不做。

- 桌面端（`packages/ui`）用 `@cherrystudio/ui` 递归渲染文档，给每个元素各包一个错误边界，并去掉 `@json-render/core` 和 `@json-render/react`。Storybook 仍是每个组件一页，fixtures 仍作为示例。
- 移动端接入生成式界面时，用自己的 UI 包渲染同样的文档，也用同样的方式读取代码块和已存储的 `render_ui` 部件。
- 渲染端的文本出口使用文本入口：`getRenderableTextContent` 把文本部件里的每个 `gen-ui` 代码块替换成它的 Markdown，并为已存储的 `render_ui` 部件给出它的 Markdown。复制、导出、话题命名、存入知识库和消息引用都经过这里。解析不了的代码块保持原样。

```text
model reply (Markdown text) ──► text part ── gen-ui fence body ─┐
stored render_ui part (v2.2.8) ── tool input ───────────────────┤
                                                                ▼
                         @cherrystudio/gen-ui-protocol: Read ─► document
                                                                   │
                 ┌─────────────────────────────┬───────────────────┴───┐
                 ▼                             ▼                       ▼
   Desktop adapter (@cherrystudio/ui)   Mobile adapter (own UI)       Text ─► copy · export · naming · knowledge · references
                 │                             │
                 └──── field values ──► Form ◄─┘ ──► Button states
```

### 兼容规则

组件清单仍然只增不减，已存储的输入和代码块永远可读。另有两条限制现在写进包的 README：

- 必填的枚举和必填的数值范围不能扩大。旧读取方会拒绝不认识的值，并丢掉整个元素；比如给 Chart 加一个新的 `type`，旧读取方上整张图都会消失。要扩大选择范围，只能加一个可选属性，或者换一个新组件。
- Button 消息里不能出现字面的 `{…}`：读取方会把它当成占位符，而且无法加入旧读取方也认的转义写法。

### 交付

1. 本 Spec。
2. 核心模块和桌面端适配器：四个入口、已解析文档、新的 Button 规则、改为通过入口断言的协议测试，以及桌面端渲染器去掉 json-render。应用里的 `render_ui` 路径改为经读取入口读取。用一个 minor changeset 记录这次破坏性的 0.x 发布，并按新的渲染方式和 Button 规则更新生成式界面那篇 note。覆盖 AC1–AC5 和 AC8。
3. 代码块渲染和文本出口：消息里的 `gen-ui` 代码块连同草稿一起渲染，`getRenderableTextContent` 对代码块和已存储部件使用文本入口。覆盖 AC6 和 AC7。
4. 切换交付方式：Inline UI 段落用生成的索引教模型写代码块，请求不再提供 `render_ui`，删除各运行时的工具接入，Gemini 联网路由信号里去掉 `genUiEnabled`，黑名单按评测初始化。这一层同时按新的交付方式更新被部分取代的 note，并把本 note 移到 implemented。覆盖 AC9–AC15。

## Alternatives considered

- **保留工具，逐个修症状。** 让工具给 Gemini 搜索让路、加文本兜底、收窄 Button 规则，单独看都能成立；但请求仍要每次带 schema，每画一次界面仍多一轮，各运行时的接入也仍在，下一个服务商限制或运行时还得再付一次代价。
- **像 LobeChat 那样工具和代码块两条路都保留。** LobeChat 需要工具把卡片发到渠道里，并按模型决定是否开放内联代码块。Cherry Studio 不往渠道发卡片，两条交付路径会让提示词和测试组合翻倍。LobeChat 的 activator 提示词本身就要求：能用内联可视化时，不要加载卡片工具。
- **按需加载工具。** 上一次评测记录到：`render_ui` 延迟加载时，Pi Durable 在五个结构化提示里一次都没调用；改为一开始就提供后调用了四次。
- **采用 A2UI。** 它的价值在于和应用外的智能体互通，而 Cherry Studio 没有外部的界面生产方；第三方界面由 MCP Apps 承担。它的数据绑定和函数更费 token，Cherry Studio 支持的弱模型和本地模型也更难写好；LobeChat 自己的内联路径也把 A2UI 的消息外壳换成了普通的组件数组。旧 note 给出的理由，即 A2UI 让模型做不了任何视觉决定，对 LobeChat 这样的清单并不成立。以后如果在读取入口加一个 A2UI 输入适配器，所有读取方都不用改。
- **保留 json-render。** 它提供的是遍历树和按元素隔离错误。桌面端适配器可以直接做到这两点，同时去掉第二种 spec 格式、清单强转、`$` 表达式防护，以及一个钉死版本的 1.0 前依赖。
- **像 LobeChat 存 `fallback` 那样给每个界面存一份文本兜底。** 由同一个读取器按需推导文本，就不会有第二份数据走样，而且所有文本出口本来就依赖这个包。
- **像 LobeChat 那样提交一次后锁定界面。** 不采用：旧 note 的决定仍然成立，每个界面都保持可交互，可以再次提交。
- **依靠约束解码来保留工具。** 工具适配层目前没有设置 `strict` 模式，所以工具通道同样不能保证输入有效。

## Acceptance criteria

- AC1 — 包的公开接口是读取、表单、文本、校验四个入口，加上组件清单、组件索引、代码块语言名、工具名判断和类型，以及在第 4 层之前保留的工具输入 schema；已存储的 `render_ui` 输入、完整的代码块内容和不完整的代码块内容都通过读取入口得到文档，其中 Tab 标签、Image 来源类别和等待状态、Table 单元格、Metric 颜色和 Icon 的 Lucide 名称都已决定好 (verification: unit)
- AC2 — 每个 fixture 通过读取入口都能把每个元素按原样渲染出来；不认识的属性、不认识的可选 token、不认识的容器和不认识的叶子元素，都只让受影响的那个元素降级 (verification: unit)
- AC3 — Button 可点，当且仅当它的消息引用到的每个必填字段都有值；消息不引用任何字段的 Button，在另一个必填字段为空时仍可点 (verification: unit)
- AC4 — 文本入口把每个 fixture 转成 Markdown，其中包含每个 Text、Metric、Progress、Alert、Table、List 和 Chart 的值，并省略字段、Button、Icon 和 Divider (verification: unit)
- AC5 — `packages/ui` 不再依赖 `@json-render/core` 或 `@json-render/react`；某个组件渲染时抛错，只让它自己的元素变空 (verification: renderer)
- AC6 — `gen-ui` 代码块在流式输出时和写完后都在回复中的原位置内联渲染；卸载后按消息和代码块序号保留未发送的值；写完后解析不了时按普通代码块显示 (verification: renderer and Electron)
- AC7 — 复制、导出、话题命名、存入知识库和引用消息时，消息里的 `gen-ui` 代码块和已存储的 `render_ui` 部件都以各自的 Markdown 文本出现 (verification: renderer)
- AC8 — v2.2.8 存下的 `render_ui` 部件仍然内联渲染，它的 Button 仍能发出消息 (verification: renderer and Electron)
- AC9 — 开关打开时，助手话题和智能体会话的请求不带 `render_ui` 工具，带一段不超过 8,000 个字符的 Inline UI 段落；开关关闭时两者都不带 (verification: unit and Electron)
- AC10 — 画了界面的回复在一轮模型调用内完成，而工具路径要两轮 (verification: Electron request capture)
- AC11 — Gemini 服务商上的 Gemini 2.5 Flash 在打开联网搜索、没有其他函数工具时，同时发送 Google 搜索和 Inline UI 段落 (verification: unit and Electron)
- AC12 — 不支持函数调用的模型也会收到 Inline UI 段落，并且它的回复能画出界面 (verification: unit and Electron)
- AC13 — 关联渠道的会话、Doctor 智能体、一次性窗口、隔离子任务和黑名单里的模型都收不到 Inline UI 段落 (verification: unit)
- AC14 — 用旧 note 的五个可视化提示和五个 Markdown 提示，在助手话题和 Pi Durable 会话里测 DeepSeek V4.1 Flash 和 Gemini 2.5 Flash，并在助手话题里测验证者的本地模型；进入名单的模型在可视化提示上至少四次画出界面、在 Markdown 提示上一次都不画，证据里报告每个模型代码块解析失败的比例，达不到要求的模型列入黑名单 (verification: Electron evaluation)
- AC15 — 包的 README 和生成式界面相关的 note 写明：必填枚举或数值范围不能扩大，Button 消息里不能出现字面的 `{…}` (verification: docs gate)

## Risks

- **最脆弱的假设：没有 schema、也没有同一轮修正，模型也能写出有效的代码块 JSON。** 如果做不到，界面会降级或显示成代码。逐元素宽松读取把损害限制在出错的元素上；解析不了的代码块仍以代码形式可见，不会消失；AC14 通过黑名单把达不到要求的模型挡在外面。回滚就是 revert 第 4 层：期间写下的代码块仍由第 2、3 层渲染，已存储的数据也没有任何变化。
- **结构问题不再反馈给模型。** 写错的地方表现为降级的元素，而不是模型能在同一轮改正的错误。校验入口保留给测试和评测使用。
- **继承来的提示词。** 继承父级提示词的 Claude Code 子智能体，或派生出来的 Pi Durable 子任务，可能把代码块写进父级要读的文本里。现在没有任何东西拒绝它；段落里写明只在用户会读的回复里画界面。
- **早于代码块的读取方。** 接入之前发布的移动端版本，以及其他 Markdown 读取方，会把代码块显示成一段 JSON 代码。
- **讲解格式本身。** 回复里展示的 `gen-ui` 示例会被渲染成界面；只想当代码展示的示例需要换一个代码块语言。
- **破坏性的包发布。** 公开接口变小了。桌面端是唯一的使用方，并在同一层一起改；移动端还没有接入这个包。
- **固定的提示词成本。** 开关打开时，每次请求仍带这一段，最多约为现在工具成本的一半。
