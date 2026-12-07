# Agent Note: 对话中的生成式界面

Status: proposed

[English](2026-12-06-generative-ui.md) | 中文

## Problem

模型用 Markdown 回复。Markdown 能很好地展示文字、列表和表格，但需要一眼看清的数字（比如占比、趋势和进度）以及由几部分组成的状态总览，用它写出来都不好读。要用户在几个选项里挑一个，用户还得自己打字回一轮。Cherry Studio 在 `@cherrystudio/ui` 里有一套设计系统，但模型没法在回复里用它。

相邻的两个功能都不覆盖这件事。HTML 代码块预览运行的是模型自己写的标记，不在设计系统之内。[MCP Apps](2026-11-24-desktop-mcp-apps.md) 承载的是第三方 MCP 服务器自带的界面。两者都不能让模型拼装 Cherry Studio 自己的组件。

Cherry Studio 移动端通过远程访问显示智能体会话的工具调用，并带有完整输入。所以回复里存下的内容在移动端也必须能渲染，包括比生成它的桌面端更旧或更新的 app 版本。

## Proposal

### 协议

模型调用 `render_ui` 工具。输入是 `{ elements }`，即一个扁平的 `{ id, type, props, children? }` 列表，`children` 按显示顺序列出元素 ID。没有被任何元素列为子元素的元素是顶层元素，按顺序纵向排列。模型先列父元素再列子元素，所以流式输出的界面是自上而下长出来的。

组件清单由一份 Zod 定义拥有，工具的输入 schema、结构检查和渲染都由它派生。它作为 `@cherrystudio/gen-ui-protocol` 发布，放在 `packages/` 下，发布方式和 `remote-protocol` 一样，因为移动端要渲染同样的存储输入：工具一上线，配对的手机就会收到智能体的 `render_ui` 调用。桌面端的主进程和渲染进程引用这个包，移动端从 npm 安装。包里放组件清单、两份 schema、结构检查和下文所说的平台无关逻辑。它只依赖 Zod，不依赖 React 或 json-render。工具说明和提示词文本留在主进程，桌面端渲染放在 `packages/ui`。json-render 的 Spec 只是桌面端渲染内部用的格式，从不存储，也不传输。只有工具叫 `render_ui`；包、目录和文档都用功能名 gen-ui。

第一版清单有 20 个组件：

| 分组 | 组件 |
|---|---|
| 布局 | Stack、Grid、Card、Tabs、Tab |
| 展示 | Text、Icon、Metric、Badge、Progress、Alert、Table、List、Divider、Chart |
| 输入 | Input、Select、RadioGroup、CheckboxGroup、Button |

各组件的 props 如下。加粗的 prop 必填，加粗的 token 取值是默认值。没有加粗取值的 token，不设置时按组件本身的布局或所选 variant 显示。

| 组件 | Props | Tokens |
|---|---|---|
| Stack | `wrap` | `direction`: **vertical** · horizontal; `gap`: none · xs · sm · **md** · lg; `align`: start · center · end · stretch; `justify`: start · center · end · between |
| Grid | **`columns`** (1–4) | `gap`: none · xs · sm · **md** · lg |
| Card | `title`, `description` | `padding`: sm · **md** · lg |
| Tabs | — | — |
| Tab | **`label`** | — |
| Text | **`text`** | `variant`: title · heading · **body** · caption · code; `tone`: **default** · muted · info · success · warning · error; `weight`: regular · medium · semibold · bold; `align`: start · center · end |
| Icon | **`name`**（59 个图标名） | `size`: sm · **md** · lg; `tone`: **default** · muted · info · success · warning · error |
| Metric | **`label`**, **`value`**, `delta` | `trend`: up · down · flat; `tone`: neutral · success · warning · error |
| Badge | **`label`** | `tone`: **neutral** · info · success · warning · error |
| Progress | **`value`** (0–100), `label` | — |
| Alert | **`text`**, `title` | `tone`: **info** · success · warning · error |
| Table | **`columns`** (`key`, `label`), **`rows`** | 列的 `align`: start · end |
| List | **`items`**, `ordered` | — |
| Divider | — | — |
| Chart | **`categories`**, **`series`** (`name`, `values`), `title`, `stacked`, `horizontal` | **`type`**: bar · line · pie; `height`: sm · **md** · lg |
| Input | **`name`**, `label`, `required`, `placeholder`, `multiline`, `defaultValue` | — |
| Select | **`name`**, **`options`**, `label`, `required`, `placeholder`, `defaultValue` | — |
| RadioGroup | **`name`**, **`options`**, `label`, `required`, `defaultValue` | `direction`: **vertical** · horizontal |
| CheckboxGroup | **`name`**, **`options`**, `label`, `required`, `defaultValue` | — |
| Button | **`label`**, **`message`** | `variant`: **primary** · secondary · outline |

Tabs 里只放 Tab。每个 Tab 自带标签，它的子元素组成面板内容。Chart 根据类别和数据系列画柱状图、折线图和饼图。

图标名描述含义而不是图形，例如 `location`、`success`，取自固定的 59 个名字。协议包把每个名字映射到一个 Lucide 图标，桌面端和移动端都用它绘制；使用其他图标库的读取方自己映射这些名字。图标只作装饰：读取方让读屏软件跳过它，图标要表达的意思由模型用文字写出来。图标和文字并排时，两者放在一个水平 Stack 里；其他组件都没有图标参数。

props 只开放设计 token：tone、gap、padding、variant、height 这类枚举，每个值映射到一个预编译的类。没有任何 prop 接受颜色、CSS 或类名。Tailwind v4 在构建时收集类名，模型写出的类名不会生效。随意的样式也会破坏主题一致性。语义色（info、success、warning、error）只出现在承载状态的组件上：Alert、Badge、Text、Icon 和 Metric。结构类组件保持中性。

Metric 的箭头和变化值在所有界面语言里都是绿涨红跌。上升不一定是好事，所以模型可以设置 Metric 的 `tone`，改为按含义上色，例如开销上升时设为 `error`。

红涨绿跌是中文里股票、基金这类行情场景的习惯，所以中文用户看行情报价时，配色和习惯相反。一个可能的扩展是新增 `market` tone，按读者所在地区的行情习惯上色。它不在本 Spec 范围内。不认识这个值的旧版读取方会忽略它，回到默认配色。

### 存储与兼容

存下的记录就是模型发出的原始工具输入，从不迁移。每个已发布的组件、prop 和 token 取值，在桌面端和移动端都必须一直能读。

- 写入严格。工具的输入 schema 只接受当前清单，模型写错时会收到一个它能自己修正的错误。
- 读取宽松。渲染存储的输入时，用的是从同一份清单派生的 schema。它忽略不认识的 prop。不认识或无效的可选 token 按默认值处理。不认识的容器照常渲染它的子元素，不认识的叶子元素直接跳过。缺了关键 prop 的组件按自己的方式退化：例如读取端不认识某个 Button 的动作时，这个 Button 显示为禁用。一个读不懂的元素绝不会让界面的其他部分变成空白。
- 清单只增不改。新 prop 都是可选的，默认值复现旧行为。不兼容的改动要用新的组件名。协议没有版本字段。
- 退役成本低。提供给模型的清单和读取端认识的清单可以不同，所以退役的组件或 prop 从工具 schema 中撤下，读取端继续渲染它。
- 协议改动由桌面端和移动端协同发版。旧版移动端遇到读不懂的界面怎么展示，由移动端决定，本 Spec 不设计这部分兜底。

存储格式的回归测试数据覆盖每个组件和每个 token 取值。测试数据里有元素没渲染出来时测试失败；某个组件或 token 取值不在任何测试数据里时，测试也会失败。这些测试数据随包发布，移动端用同一套数据测试。

### 提供工具

- **开关：** 设置里「内置工具」分组下单独一页「界面组件」，上面有一个全局开关，同时管助手话题和智能体会话里的 `render_ui`，默认开启。关掉后，助手话题从下一次请求起、智能体会话从下一轮起，不再提供这个工具和它的提示词段落。对话里已有的界面照常渲染，也照常可以交互。
- **助手话题：** `render_ui` 是内置工具。开关打开时，每次请求都提供，从不延迟加载，自动批准。
- **智能体会话：** 进程内的 `cherry-tools` MCP 服务器注册 `render_ui`，并带上 MCP 的 `_meta['anthropic/alwaysLoad']` 键。Claude Agent SDK 原生读取这个键。Pi Durable 只读取 `cherry-tools` 工具上的这个键。这些工具不进工具搜索，一开始就提供，让模型能看到。这修改了 [Pi Durable MCP 工具搜索发现](../../implemented/bug-fix/2026-11-13-pi-durable-mcp-tool-search-discovery.md) 中的延迟加载规则，实现时会一并更新那篇 note。第三方服务器不能借这个键常驻 Pi 的提示词，它们的工具仍然延迟加载。Claude Agent SDK 对所有服务器都认这个键，与本次改动无关。[#26591](https://github.com/CherryHQ/cherry-studio/issues/26591) 跟进其他应该一开始就提供的 `cherry-tools` 工具。在 Pi Durable 里，`render_ui` 只能由模型直接调用，codemode 脚本调用不了：消息直接根据这次工具调用绘制界面，从脚本调用时屏幕上什么也不会出现。内置的 Doctor 智能体不提供 `render_ui`，因为它运行时没有消息列表。
- **渠道：** 接了微信、Telegram 等渠道的会话不提供 `render_ui`，因为通过渠道看消息的人只能收到文字。没接渠道的会话照常提供，包括定时任务。接入或解除渠道都会重建会话的 MCP 连接，所以工具集跟随渠道状态。

执行时只检查 schema 表达不了的部分：重复的元素 ID 或字段名、缺失的子元素、一个元素被多次列为子元素或嵌套在自己里面、Tabs 里放了 Tab 以外的子元素、Tab 不在 Tabs 里、Button 占位符引用了不存在的字段、字段的默认值不在它的选项里、Chart 的某个 series 没有做到每个类别恰好一个值、饼图有不止一个 series，以及饼图里有负值。存储的输入即使违反这些规则，读取方也只把每个元素渲染一次。失败时工具返回错误，逐条列出问题。成功时模型收到一段简短说明：界面已经显示，不要再复述内容；界面有 Button 时结束本轮。

### 提示词指引

单靠工具说明，模型很少会主动用这个工具。提供 `render_ui` 时，系统提示词会加一段 Inline UI。它要求模型在回答需要 Markdown 展示不了的内容时主动使用：需要一眼看清的数字，以及由几部分组成的状态总览。Markdown 单独就能展示的表格、列表和文字仍用 Markdown，包括选项之间的比较；Table 和 List 只出现在更大的界面里，组件清单里它们的说明也重复了这一点。解释、观点、简短回答和代码仍用文字，界面前后最多加一句话。智能体会话里，提问交给运行时的 AskUserQuestion 工具，不用字段和 Button。助手话题用 Card 里的字段和 Button 收集选择。

### 渲染

消息列表把 `render_ui` 调用显示为回复的一部分，而不是工具卡片。调用流式输出时，渲染端解析不完整的输入，每个元素一解析成功就画出来。第一个元素到达前用占位块撑住空间。不流式输出工具输入的运行时，在调用完成时渲染界面。失败的调用显示为普通工具卡片，列出模型收到的问题。

平台无关的渲染逻辑也由这个包负责，保证桌面端和移动端表现一致：

- 识别工具名，包括智能体会话里带 MCP 前缀的名字；
- 建树，多个顶层元素时外面包一个 Stack；
- 界面有表单字段却没有任何 Card 时，外面包一个 Card；
- 格式化字段值、检查必填项；
- 决定 Metric 变化值的颜色；
- 每个图标名用哪个 Lucide 图标绘制。

桌面端渲染放在 `packages/ui`，紧挨着它映射到的组件。json-render 把协议元素渲染成 `@cherrystudio/ui` 组件，并跟随当前主题。这个包只有桌面应用在用，移动端有自己的 UI 包，所以它引入 json-render 和协议包不会影响其他使用方。出于同样的原因，基于 ECharts 的 Chart 从应用移进 `packages/ui`，用量统计页改从那里引用。应用里只留下接入对话的部分：解析流式输入、保存草稿、发送消息和消息列表。

### 文档

`packages/ui` 的 Storybook 新增一个 Gen UI 分区，组件清单里的每个组件一页。

- story 的参数就是该组件在协议里的 props。token 和其他枚举的控件由协议的 Zod schema 生成，所以文档里的取值始终和模型能发送的一致。
- story 通过正式的渲染器渲染，每一页显示的就是用户在对话里看到的样子。
- 页面说明取自组件清单里的 description，不另写一份。
- 页面可以切换浅色和深色主题。
- 存储格式的测试数据作为完整界面的示例展示。

### 交互

字段和 Button 组成一个轻量表单。点击 Button 时，把它的 `message` 作为用户的下一条消息发出，其中每个 `{name}` 替换为对应字段的值。CheckboxGroup 的值是选中项用「, 」连起来的文字。点击可能发生在几轮之后，所以工具说明要求消息本身能独立读懂。

- 对话里的所有界面一直可交互。只有在界面还在流式输出、回复正在生成，或者所在界面不能发消息（例如只读历史和嵌入式消息列表）时，控件才禁用。
- 必填字段都有值之前，Button 保持禁用。同一个界面可以提交任意多次。
- 未提交的输入按工具调用 ID 存在渲染进程的内存缓存里。滚走、折叠和切换对话后都还在，重启 app 后丢失。

### 交付

1. 本 Spec、协议包和桌面端渲染：组件清单、严格与宽松两份 schema、结构检查、平台无关逻辑、测试数据和发布配置；`packages/ui` 里的渲染，包括 Chart 的迁移；以及 Storybook 文档。
2. 接入实现：助手话题和智能体会话里的工具、全局开关、Pi Durable 的直接加载规则、渠道开关、提示词段落、渲染和交互。这一层同时更新 Pi Durable 工具搜索那篇 note。

## Alternatives considered

- **A2UI。** 它把所有视觉决定都挡在模型之外。设计 token 让模型对布局和强调有足够的控制，同时不离开设计系统。
- **OpenUI（Thesys）。** 模型输出的是一门自定义的行式语言，它声称体积约为 JSON 的一半。主流模型专门训练过写 JSON 工具参数。自定义语言只能从提示词现学，而文档没有给出较弱模型或本地模型的数据，Cherry Studio 恰恰要支持这些模型。它是为写在回复正文里设计的，不是工具参数。它内置的界面直接调工具会绕过模型循环和工具审批。最终放弃了对比实验，采用本方案。
- **把界面放在 Markdown 代码块里，而不是工具调用。** 工具调用带来 schema 校验、模型能在同一轮修正的结构错误、流式参数，以及助手话题和智能体会话共用的同一条路径。
- **单独一张表格也用 `render_ui` 画。** 用 DeepSeek V4.1 Flash 评测时，41 次调用中有 17 次基本只画了一张表格，产品对比每次都是这样。Cherry Studio 本来就能渲染 Markdown 表格，它更省 token，复制和导出时也是文字。
- **开放 HTML、CSS 或类名。** 模型写的类名在构建产物里不存在。任意标记会破坏主题一致性，而且这正是 HTML 预览和 MCP Apps 已经覆盖的场景。
- **存储 json-render 的 Spec。** json-render 还没到 1.0。移动端不应该依赖桌面端渲染器的格式。
- **为桌面端渲染单独建一个 private 包，或者在应用里另开一套 Storybook。** `packages/ui` 只有桌面应用在用，渲染可以放在它用到的组件旁边，共用同一套 Storybook。应用层的 Storybook 需要另外配置渲染进程的别名和样式。
- **移动端开工前先把组件清单放在 `src/shared`。** `src/shared` 只放主进程和渲染进程共用的代码，移动端也引用不到它。配对的手机从第一个版本起就会收到智能体的 `render_ui` 调用。宽松读取是已安装的 app 永远没法更新的部分，所以两端应该从一开始就运行同一份代码。
- **协议版本字段。** 只增不改加上宽松读取，已经不需要它。版本号只会多出一个每个读取端都得处理的分支。
- **只有最新的界面可交互。** 用户经常先追问几句，再翻回前面的界面；控件变灰会让他们困惑。
- **在 Pi Durable 里让 `render_ui` 留在工具搜索后面。** demo 用 DeepSeek V4.1 Flash 评测时，工具被延迟加载的情况下，Pi Durable 在 5 个结构化提示里一次都没调用它；改成一开始就提供后，调用了 4 次。
- **Pi 对所有 MCP 服务器都认 always-load 键。** 那样任何第三方服务器都能永久占用上下文。Pi 默认仍是延迟加载，只有 Cherry Studio 自己的服务器可以例外。
- **涨跌配色跟随界面语言，中文红涨绿跌。** 这是中文行情场景的习惯。其他中文界面和其他语言一样，用绿色表示好、红色表示坏。
- **用翻译成界面语言的图标名朗读图标。** Cherry Studio 里没有其他图标用名字对照表：装饰性图标被隐藏，单独表达意思的图标由调用方按场景命名。对照表要在每种界面语言里维护 59 条文案，而且图标旁边的文字意思相同时会被读两遍。以后如果需要让图标单独表达意思，可以像 Progress 那样加一个由模型填写的可选标签，不影响已存储的输入。
- **按助手和按智能体的开关，或全局开关加单个覆盖。** 成本是每次请求都一样的固定开销，而内联界面是一种呈现偏好，不是每个对话要单独决定的事。一个全局开关就够用，不必在输入框和智能体设置里再加开关。

## Acceptance criteria

- AC1 — 在助手话题里要求拆解一组数字（比如按类别拆解月度开销），会产生一次 `render_ui` 调用，并以 Cherry Studio 组件内联渲染，浅色和深色主题下都正常，调用流式输出时元素陆续出现。 (verification: Electron)
- AC2 — Pi Durable 和 Claude Code 智能体会话不经工具搜索就提供 `render_ui`，并内联渲染其结果。在 Pi Durable 里，其他 `cherry-tools` 工具，以及带 always-load 键的第三方工具，仍然延迟加载，codemode 脚本也调用不了 `render_ui`。 (verification: unit | Electron)
- AC3 — 接了渠道的智能体会话和内置的 Doctor 智能体既不提供 `render_ui`，也没有 Inline UI 提示词段落。没接渠道的会话，包括定时任务，两者都有。 (verification: unit)
- AC4 — 重复的元素 ID 或字段名、缺失的子元素、被列了两次或嵌套在自己里面的元素、放错位置的 Tab 或 Tabs 子元素、引用了不存在字段的 Button 占位符、不在字段选项里的默认值、没有做到每个类别恰好一个值的 Chart series、有不止一个 series 的饼图，以及饼图里的负值，都会返回列出该问题的工具错误，调用显示为普通工具卡片。 (verification: unit | renderer)
- AC5 — 使用 DeepSeek V4.1 Flash 时，助手话题和 Pi Durable 智能体会话在 5 个可视化提示（开销结构、团队进度总结、半年体重趋势、项目状态总览、需要用户先给出需求的购买选择）中至少有 4 个调用 `render_ui`，在 5 个 Markdown 提示（产品对比、职业取舍、概念解释、代码片段、翻译）中最多有 1 个调用。智能体会话里，购买选择的提示改为通过 AskUserQuestion 提问，这也计入那 4 个。Claude Code 智能体会话跑同样的提示，结果如实记录，不设门槛。 (verification: Electron)
- AC6 — 点击 Button 会把填好值的消息作为用户消息发出。必填字段都有值之前 Button 保持禁用。对话里的每个界面都保持可用，回复生成期间禁用，并且可以重复提交。不能发消息的界面里，控件显示为禁用。 (verification: renderer | Electron)
- AC7 — 未提交的输入在滚走、折叠和切换对话后仍然保留，重启 app 后消失。 (verification: Electron)
- AC8 — 覆盖每个组件和每个 token 取值的测试数据，每个元素都能渲染出来。存储的输入里出现不认识的 prop、不认识的可选 token、不认识的容器和不认识的叶子元素时，各自只影响该元素，其余部分照常渲染。 (verification: unit | renderer)
- AC9 — 开关默认开启。关掉后，助手话题和智能体会话从下一次请求或下一轮起，既不提供 `render_ui`，也没有 Inline UI 提示词段落；对话里已有的界面照常渲染。 (verification: unit | Electron)
- AC10 — 没设 `tone` 时，无论界面语言如何，Metric 上升显示绿色、下降显示红色。设了 `tone` 时，变化显示该 tone 的颜色。 (verification: unit | renderer)
- AC11 — Storybook 里组件清单的每个组件都有一个 Gen UI 页面。页面控件提供的取值和默认值与 schema 完全一致，并且能在浅色和深色主题下渲染。 (verification: unit | Storybook)
- AC12 — Icon 用协议映射的 Lucide 图标绘制，大小和 tone 与设置一致，读屏软件跳过它。 (verification: unit | renderer)

## Risks

- **永久性。** 每个已发布的组件、prop 和取值都必须在桌面端和移动端一直能渲染，所以第一版清单有意做得很小。Card 的 padding、Text 的 weight 和 tone 在发布前还在观察。以后从工具 schema 里撤掉它们的代价很小，因为读取端会继续接受。
- **请求体积。** 工具 schema 和说明会让每个提供该工具的请求多出约 13,000 个字符，约 3,300 个 token；提示词段落再多约 730 个字符。开关打开时，助手话题的每次请求都要付出这部分。支持提示词缓存的服务商可以抵消这部分成本，不想付出这部分成本的用户可以关掉开关。
- **模型差异。** 评测只测了一个模型。较弱的模型可能写出无效结构，或者滥用界面。结构错误会返回给模型，宽松读取让有效部分照常显示。
- **依赖成熟度。** json-render 0.23 还没到 1.0，版本精确锁定。它的 API 变动只影响 `packages/ui` 里的桌面端渲染，因为存储格式和移动端都不依赖它。
- **Claude Code 运行时。** 这个运行时正在退役。它通过 SDK 原生的 always-load 支持拿到这个工具，除此之外没有专门为它做的工作。它的系统提示词里有 Claude Code 自己的指令，新建的智能体还有初始设定引导。评测里它画界面的次数比另外两个运行时少，所以 AC5 只记录它的结果，不设门槛。
- **参数格式错误。** 在智能体会话里，只要工具调用的参数不是合法 JSON，API 网关就会结束这一轮，所有工具都一样（[#25237](https://github.com/CherryHQ/cherry-studio/issues/25237)）。结构检查和同一轮内修正只覆盖能解析的输入。`render_ui` 的输入又长又嵌套，更容易遇到：评测里 Pi Durable 约 6 次调用中有 1 次就是这样失败的。本功能对这种情况不做保证，等网关修复。
