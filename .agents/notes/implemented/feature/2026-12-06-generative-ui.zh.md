# Agent Note: 对话中的生成式界面

Status: implemented

[English](2026-12-06-generative-ui.md) | 中文

部分被 [协议包收成一个核心模块，`render_ui` 的提供规则收到一处](../../implemented/architecture/2026-12-14-gen-ui-protocol-core-module.md) 取代：协议包现在通过四个入口把界面读成一份已经做好所有平台无关决定的文档，json-render 把这份文档映射成组件，Button 也只等它的消息引用到的必填字段。本 note 的其余内容仍然成立。

## Problem

模型用 Markdown 回复。Markdown 能很好地展示文字、列表和表格，但需要一眼看清的数字（比如占比、趋势和进度）以及由几部分组成的状态总览，用它写出来都不好读。要用户在几个选项里挑一个，用户还得自己打字回一轮。Cherry Studio 在 `@cherrystudio/ui` 里有一套设计系统，但模型没法在回复里用它。

相邻的两个功能都不覆盖这件事。HTML 代码块预览运行的是模型自己写的标记，不在设计系统之内。[MCP Apps](../../implemented/feature/2026-11-24-desktop-mcp-apps.md) 承载的是第三方 MCP 服务器自带的界面。两者都不能让模型拼装 Cherry Studio 自己的组件。

Cherry Studio 移动端通过远程访问显示智能体会话的工具调用，并带有完整输入。所以回复里存下的内容在移动端也必须能渲染，包括比生成它的桌面端更旧或更新的 app 版本。

## Decision

### 协议

模型调用 `render_ui` 工具。输入是 `{ elements }`，即一个扁平的 `{ id, type, props, children? }` 列表，`children` 按显示顺序列出元素 ID。没有被任何元素列为子元素的元素是顶层元素，按顺序纵向排列。模型先列父元素再列子元素，所以流式输出的界面是自上而下长出来的。在每个组件里，决定样式的 token 排在内容前面，工具输入也要求模型按这个顺序写 props，这样用户开始读之后，文字不会再变样式。

组件清单由一份 Zod 定义拥有，工具的输入 schema、结构检查和渲染都由它派生。它作为 `@cherrystudio/gen-ui-protocol` 发布，放在 `packages/` 下，发布方式和 `remote-protocol` 一样，因为移动端要渲染同样的存储输入：配对的手机会收到智能体的 `render_ui` 调用。桌面端的主进程和渲染进程引用这个包，移动端从 npm 安装。包里放组件清单、两份 schema、结构检查和下文所说的平台无关逻辑，包括解析还在流式输出的输入。它依赖 Zod 和 partial-json，不依赖 React 或 json-render。工具说明和提示词文本留在主进程，桌面端渲染放在 `packages/ui`。json-render 的 Spec 只是桌面端渲染内部用的格式，从不存储，也不传输。只有工具叫 `render_ui`；包、目录和文档都用功能名 gen-ui。

清单有 21 个组件：

| 分组 | 组件 |
|---|---|
| 布局 | Stack、Grid、Card、Tabs、Tab |
| 展示 | Text、Icon、Image、Metric、Badge、Progress、Alert、Table、List、Divider、Chart |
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
| Image | **`src`**, **`alt`** | `aspect`: **auto** · square · landscape; `size`: thumbnail · **full** |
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

Image 的 `src` 是 http(s) URL 或图片文件的路径。文件路径用在智能体会话里，由桌面端按工作区解析；助手话题没有可解析的文件，所以在那里工具会返回错误。其他来源在模型写入时和读取方绘制时都会被拒绝：包括其他协议，以及 `\\host\share` 这样的网络路径，因为 Windows 一绘制它，就会把用户的登录凭据发给那台主机。图片被拒绝或加载不了时，读取方在原位显示 `alt` 文字。与桌面端配对的手机拿不到电脑上的文件，所以对这些图片显示 `alt` 文字。`aspect` 把图片裁成同一种形状，让它们在 Grid 里对齐。`thumbnail` 用来在水平 Stack 里和文字并排。

props 只开放设计 token：tone、gap、padding、variant、height 这类枚举，每个值映射到一个预编译的类。没有任何 prop 接受颜色、CSS 或类名。Tailwind v4 在构建时收集类名，模型写出的类名不会生效。随意的样式也会破坏主题一致性。语义色（info、success、warning、error）只出现在承载状态的组件上：Alert、Badge、Text、Icon 和 Metric。结构类组件保持中性。

Metric 的箭头和变化值在所有界面语言里都是绿涨红跌。上升不一定是好事，所以模型可以设置 Metric 的 `tone`，改为按含义上色，例如开销上升时设为 `error`。

红涨绿跌是中文里股票、基金这类行情场景的习惯，所以中文用户看行情报价时，配色和习惯相反。一个可能的扩展是新增 `market` tone，按读者所在地区的行情习惯上色。它不在本文范围内。不认识这个值的旧版读取方会忽略它，回到默认配色。

### 存储与兼容

存下的记录就是模型发出的原始工具输入，从不迁移。每个已发布的组件、prop 和 token 取值，在桌面端和移动端都必须一直能读。

- 写入严格。工具的输入 schema 只接受当前清单，模型写错时会收到一个它能自己修正的错误。
- 读取宽松。渲染存储的输入时，用的是从同一份清单派生的 schema。它忽略不认识的 prop。不认识或无效的可选 token 按默认值处理。不认识的容器照常渲染它的子元素，不认识的叶子元素直接跳过。缺了关键 prop 的组件按自己的方式退化：例如读取端不认识某个 Button 的动作时，这个 Button 显示为禁用。一个读不懂的元素绝不会让界面的其他部分变成空白。
- 清单只增不改。新 prop 都是可选的，默认值复现旧行为。不兼容的改动要用新的组件名。协议没有版本字段。
- 必填的枚举和必填的数值范围不能扩大。旧读取端会拒绝不认识的值，并丢掉整个元素，比如给 Chart 加一个新的 `type`，旧读取端上整张图都会消失。要扩大选择范围，只能加一个可选 prop，或者换一个新组件。
- Button 消息里不能出现字面的 `{…}`。读取端会把它当成占位符，而且无法加入旧读取端也认的转义写法。
- 退役成本低。提供给模型的清单和读取端认识的清单可以不同，所以退役的组件或 prop 从工具 schema 中撤下，读取端继续渲染它。
- 协议改动由桌面端和移动端协同发版。旧版移动端遇到读不懂的界面怎么展示，由移动端决定，本文不设计这部分兜底。

存储格式的回归测试数据覆盖每个组件和每个 token 取值。测试数据里有元素没渲染出来时测试失败；某个组件或 token 取值不在任何测试数据里时，测试也会失败。这些测试数据随包发布，移动端用同一套数据测试。

### 提供工具

- **开关：** 设置里「内置工具」分组下单独一页「界面组件」，上面有一个全局开关，同时管助手话题和智能体会话里的 `render_ui`，默认开启。关掉后，助手话题从下一次请求起、智能体会话从下一轮起，不再提供这个工具和它的提示词段落。对话里已有的界面照常渲染，也照常可以交互。智能体会话里，智能体编辑弹窗的内置工具列表还提供一个存在 `disabledTools` 中的 per-Agent `render_ui` 开关；关掉后只对那个智能体撤下工具和提示词段落，全局开关保持不变（[内置插件工具目录](../architecture/2026-12-24-agent-builtin-plugin-tool-catalog.md)）。
- **助手话题：** `render_ui` 是内置工具。开关打开时，每次请求都提供，从不延迟加载，自动批准。
- **智能体会话：** 进程内的 `cherry-tools` MCP 服务器注册 `render_ui`，并带上 MCP 的 `_meta['anthropic/alwaysLoad']` 键。Claude Agent SDK 原生读取这个键。Pi Durable 只读取 `cherry-tools` 工具上的这个键。这些工具不进工具搜索，一开始就提供，让模型能看到。这修改了 [Pi Durable MCP 工具搜索发现](../../archived/bug-fix/2026-11-13-pi-durable-mcp-tool-search-discovery.md) 中的延迟加载规则，那篇 note 记录了这个例外。第三方服务器不能借这个键常驻 Pi 的提示词，它们的工具仍然延迟加载。Claude Agent SDK 对所有服务器都认这个键，与本次改动无关。[#26591](https://github.com/CherryHQ/cherry-studio/issues/26591) 跟进其他应该一开始就提供的 `cherry-tools` 工具。在 Pi Durable 里，`render_ui` 只能由模型直接调用，codemode 脚本调用不了：消息直接根据这次工具调用绘制界面，从脚本调用时屏幕上什么也不会出现。内置的 Doctor 智能体不提供 `render_ui`，因为它运行时没有消息列表。
- **渠道：** 接了微信、Telegram 等渠道的会话不提供 `render_ui`，因为通过渠道看消息的人只能收到文字。没接渠道的会话照常提供，包括定时任务。接入或解除渠道都会重建会话的 MCP 连接，所以工具集跟随渠道状态。
- **子代理：** Claude Code 的子代理和 Pi Durable 的子任务都是给父 agent 干活，父 agent 只读它们最后的文字，看不到画出来的界面，所以两者都不能用 `render_ui`。不继承父级上下文的 Pi Durable 子任务只拿到工作区上下文和工作目录，工具里也没有 `render_ui`。Claude Code 的子代理，以及 fork 出来或 Agent 设为继承上下文的 Pi Durable 子任务，保留父级的工具和提示词（包括 Inline UI 段落），对它们在调用时拒绝，并在理由里让模型改用文字回答。Claude Code 靠钩子输入里的 `agent_id` 认出子代理的调用；Pi Durable 靠调用所在线程不是会话的根线程认出子任务的调用。`agent_delegate` 委派出去的会话是人能打开的普通会话，照常提供。
- **划词动作窗口：** 划词工具栏的动作会打开一个只显示一条回复、不能再发消息的窗口，所以它的请求不提供 `render_ui`。快捷助手和划词智能体窗口可以继续发消息，所以照常提供，Button 也通过它们发出；快捷助手里 Button 发出的消息使用窗口当前设置的模型。

执行时只检查 schema 表达不了的部分：重复的元素 ID 或字段名、缺失的子元素、一个元素被多次列为子元素或嵌套在自己里面、Tabs 里放了 Tab 以外的子元素、Tab 不在 Tabs 里、Button 占位符引用了不存在的字段、字段的默认值不在它的选项里、Chart 的某个 series 没有做到每个类别恰好一个值、饼图有不止一个 series、饼图里有负值，以及 Image 的来源没有读取方会加载。存储的输入即使违反这些规则，读取方也只把每个元素渲染一次。失败时工具返回错误，逐条列出问题。成功时模型收到一段简短说明：界面已经显示，不要再复述内容；界面有 Button 时结束本轮。

### 提示词指引

单靠工具说明，模型很少会主动用这个工具。提供 `render_ui` 时，系统提示词会加一段 Inline UI。它要求模型在排版、视觉层次或可点击的内容能让回答更容易看懂、比较或操作时主动使用，并且判断哪种形式对用户更好，而不是 Markdown 够不够用。它列出了适合的场景：需要一眼看清的数字、状态总览、少量选项的比较或推荐、由几部分组成的计划和汇总，以及各自带图片和详情的几个条目。单独的普通表格或列表用 Markdown 读起来差不多，所以这一段倾向用 Markdown。这是倾向，不是禁令：如果模型判断用界面呈现更好，例如套一层 Card，仍然可以画；组件清单里 Table 和 List 的说明只写组件是什么。界面可以是长回答的一部分，前后按需要写 Markdown。智能体会话里，提问交给运行时的 AskUserQuestion 工具，不用字段和 Button。助手话题用 Card 里的字段和 Button 收集选择。

图片单独占一段，因为多数图片不需要排版，用 Markdown 放在正文里就够了。这一段要求模型自己判断配图有没有帮助；对象的样子值得一看时，先找一到三张图再回答，把几个条目排成 Card 时则每个条目找一张。几个条目各有图片、模型又有画界面的工具时，这一段要求用 Card；其他情况图片放在正文里。这条规则必须写在这里：只写在 Inline UI 段落时，模型照着这一段的 Markdown 写法做，推荐三部电影时没有画 Card。对动物、建筑风格或人物提出的“X 是什么”就算，代码、数学和抽象概念不算。它要求模型把图片放在一起查，缺的再找一次，但不要为了一张一直找不到的图迟迟不回答。它写明了带 `https://` 地址的 Markdown 写法；不许用 HTML，因为 HTML 预览会拦截远程图片；还要求模型逐字照抄地址，没有真实地址就不放图。措辞宽松时，DeepSeek V4.1 Flash 即使拿到了真实地址，也会写成占位路径。这一段不受 Inline UI 开关影响，只在模型能查到图片、回复也能显示图片的地方出现：打开了联网搜索的助手话题，以及能调用 `web_search` 或 `web_fetch`、没有关联渠道的智能体会话。渠道能不能显示 Markdown 图片取决于各自的平台，所以关联渠道的会话不加。智能体可以像替换其他提示词区块一样替换这一段。

### 渲染

消息列表把 `render_ui` 调用显示为回复的一部分，而不是工具卡片。调用流式输出时，渲染端解析不完整的输入，每个元素一解析成功就画出来。不流式输出工具输入的运行时，在调用完成时渲染界面。失败的调用显示为普通工具卡片，列出模型收到的问题。

没写完的元素只显示不会再变的部分：

- 在 Stack 以外的元素能渲染之前，用占位块撑住空间，因为 Stack 自己不画任何东西。
- Grid 用占位格补满正在写的那一行，因为父元素会先列出还没到达的子元素。
- Text、Alert、Table、List 和表单字段边写边显示。
- Metric、Progress、Badge、Button 和 Icon 写完才出现。只写了一半时，数字是错的，标签也没有样式。
- Image 和 Chart 写完之前显示最终尺寸的占位块。半个地址加载不出图片，Chart 则会每来一个值就重播一次入场动画。

平台无关的渲染逻辑也由这个包负责，保证桌面端和移动端表现一致：

- 识别工具名，包括智能体会话里带 MCP 前缀的名字；
- 建树，多个顶层元素时外面包一个 Stack；
- 判断没写完的界面哪些部分可以显示；
- 界面有表单字段却没有任何 Card 时，外面包一个 Card；
- 格式化字段值、检查必填项；
- 决定 Metric 变化值的颜色；
- 每个图标名用哪个 Lucide 图标绘制；
- 区分 Image 的 URL 和文件路径，并拒绝其他来源。

桌面端渲染放在 `packages/ui`，紧挨着它映射到的组件。json-render 把协议包给出的文档渲染成 `@cherrystudio/ui` 组件，并跟随当前主题。这个包只有桌面应用在用，移动端有自己的 UI 包，所以它引入 json-render 和协议包不会影响其他使用方。出于同样的原因，基于 ECharts 的 Chart 从应用移进 `packages/ui`，用量统计页改从那里引用。应用里只留下接入对话的部分：传递流式输入、保存草稿、发送消息和消息列表。

### 文档

`packages/ui` 的 Storybook 新增一个 Gen UI 分区，组件清单里的每个组件一页。

- story 的参数就是该组件在协议里的 props。token 和其他枚举的控件由协议的 Zod schema 生成，所以文档里的取值始终和模型能发送的一致。
- story 通过正式的渲染器渲染，每一页显示的就是用户在对话里看到的样子。
- 页面说明取自组件清单里的 description，不另写一份。
- 页面可以切换浅色和深色主题。
- 存储格式的测试数据作为完整界面的示例展示。

### 交互

字段和 Button 组成一个轻量表单。点击 Button 时，把它的 `message` 作为用户的下一条消息发出，其中每个 `{name}` 替换为对应字段的值。在助手话题里，它和手打的消息一样发给顶栏选中的模型。CheckboxGroup 的值是选中项用「, 」连起来的文字。点击可能发生在几轮之后，所以工具说明要求消息本身能独立读懂。

- 对话里的所有界面一直可交互。只有在界面还在流式输出、回复正在生成，或者所在界面不能发消息（例如只读历史和嵌入式消息列表）时，控件才禁用。
- Button 消息引用到的必填字段都有值、且填好后的消息不是空白之前，Button 保持禁用；所以不引用任何字段的 Button（比如跳过这个问题的按钮）在表单还空着时就可点。同一个界面可以提交任意多次。
- 未提交的输入按消息 ID 和工具调用 ID 存在渲染进程的内存缓存里，因为有些服务商在每条回复里各自给工具调用编号。滚走、折叠和切换对话后都还在，重启 app 后丢失。

### 交付

1. [#26601](https://github.com/CherryHQ/cherry-studio/pull/26601)：当时作为 Spec 的本文、协议包和桌面端渲染：组件清单、严格与宽松两份 schema、结构检查、平台无关逻辑、测试数据和发布配置；`packages/ui` 里的渲染，包括 Chart 的迁移；以及 Storybook 文档。
2. 接入层：助手话题和智能体会话里的工具、全局开关、Pi Durable 的直接加载规则、渠道开关、提示词段落、渲染和交互。这一层同时更新了 Pi Durable 工具搜索那篇 note。
3. Image 组件，以及提示词里关于图片的指引。

## Alternatives considered

- **A2UI。** 它把所有视觉决定都挡在模型之外。设计 token 让模型对布局和强调有足够的控制，同时不离开设计系统。
- **OpenUI（Thesys）。** 模型输出的是一门自定义的行式语言，它声称体积约为 JSON 的一半。主流模型专门训练过写 JSON 工具参数。自定义语言只能从提示词现学，而文档没有给出较弱模型或本地模型的数据，Cherry Studio 恰恰要支持这些模型。它是为写在回复正文里设计的，不是工具参数。它内置的界面直接调工具会绕过模型循环和工具审批。最终放弃了对比实验，采用本方案。
- **把界面放在 Markdown 代码块里，而不是工具调用。** 工具调用带来 schema 校验、模型能在同一轮修正的结构错误、流式参数，以及助手话题和智能体会话共用的同一条路径。
- **单独一张表格也用 `render_ui` 画。** 用 DeepSeek V4.1 Flash 评测时，41 次调用中有 17 次基本只画了一张表格，产品对比每次都是这样。Cherry Studio 本来就能渲染 Markdown 表格，它更省 token，复制和导出时也是文字。所以指引对单独的表格或列表倾向用 Markdown，最后由模型决定。
- **只有 Markdown 展示不了的内容才用界面。** 最初发布的指引就是这个标准，还要求选项比较留在 Markdown，界面前后最多加一句话。Markdown 几乎什么都能展示，所以模型总觉得它够用，很少画界面：问去欧洲旅行要准备什么时，它的思考是 “Could use render_ui? Not necessary — Markdown list is fine”。
- **找图最多用三次工具调用。** 图片段落的第一版这样要求。三次并行搜索就把它用完了，四道菜里有一道没有配图。
- **图片只交给 Markdown。** Markdown 能显示图片，但没法把几张图和各自的详情排在一起。让 DeepSeek V4.1 Flash 推荐三个庭院时，它在段落之间插入整宽的图片，再把具体信息挪到末尾的表格里。
- **用生成图片的 ID 作为 Image 来源。** `generate_image` 已经把结果显示在回复里，同一张图会出现两次。以后可以让 `src` 多接受 ID 这一种写法，旧版读取方会显示 `alt` 文字。
- **让模型先写完所有容器，再写内容。** 布局会更早完整，但第一个内容出现得更晚：在四份主要的测试数据里，光是容器就占 22%～39% 的 token，而现在第一个内容之前只有 0%～22%。模型还得更久地记住每个 ID。在 19 次已存储的调用里（18 次来自 DeepSeek V4.1 Flash），有 18 次是写完一个分支再写下一个。
- **给 Grid 的每一行都补占位格。** 单元格到达之前不知道行高，所以卡片每长高一点，下面的占位格就被往下推。
- **数值边到边画 Chart。** 每来一批数值，折线就清空，入场动画从头播放。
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
- **按助手和按智能体的开关，或全局开关加单个覆盖。** 成本是每次请求都一样的固定开销，而内联界面是一种呈现偏好，不是每个对话要单独决定的事。一个全局开关就够用，不必在输入框里再加开关。智能体设置里的 per-Agent 关闭选项后来通过内置插件工具目录补上了（[Agent Note](../architecture/2026-12-24-agent-builtin-plugin-tool-catalog.md)）；全局开关仍然同时管助手话题和智能体会话。

## Consequences

- **永久性。** 每个已发布的组件、prop 和取值都必须在桌面端和移动端一直能渲染，所以第一版清单有意做得很小。Card 的 padding、Text 的 weight 和 tone 仍在观察。以后从工具 schema 里撤掉它们的代价很小，因为读取端会继续接受。
- **请求体积。** 工具 schema 和说明会让每个提供该工具的请求多出约 14,900 个字符，约 3,600 个 token；Inline UI 段落再多约 1,400 个字符。这份指引也会让模型更常画界面，画界面的回复输出 token 更多：在下面的对照里是原来的 1.2 到 4.6 倍。开关打开时，助手话题的每次请求都要付出这部分。支持提示词缓存的服务商可以抵消这部分成本，不想付出这部分成本的用户可以关掉开关。能联网搜索的请求还会多出图片段落，约 1,200 个字符，与这个开关无关；模型凭记忆就能回答的问题，也会因为找图多几次工具调用、多等一会儿。
- **模型差异。** 评测只测了一个模型。较弱的模型可能写出无效结构，或者滥用界面。结构错误会返回给模型，宽松读取让有效部分照常显示。
- **远程图片。** 绘制 Image 会向地址里的主机发出请求，回复里的 Markdown 图片本来就是这样。那台主机会知道用户的 IP 地址，误导模型的网页也可能把数据藏进地址里。
- **依赖成熟度。** json-render 0.23 还没到 1.0，版本精确锁定。它的 API 变动只影响 `packages/ui` 里的桌面端渲染，因为存储格式和移动端都不依赖它。
- **Claude Code 运行时。** 这个运行时正在退役。它通过 SDK 原生的 always-load 支持拿到这个工具，除此之外没有专门为它做的工作。它的系统提示词里有 Claude Code 自己的指令，新建的智能体还有初始设定引导。评测里它画界面的次数比另外两个运行时少，所以 AC5 只记录它的结果，不设门槛。
- **参数格式错误。** 在智能体会话里，只要工具调用的参数不是合法 JSON，API 网关就会结束这一轮，所有工具都一样（[#25237](https://github.com/CherryHQ/cherry-studio/issues/25237)）。结构检查和同一轮内修正只覆盖能解析的输入。`render_ui` 的输入又长又嵌套，更容易遇到：评测里 Pi Durable 约 6 次调用中有 1 次就是这样失败的。本功能对这种情况不做保证，等网关修复。

## Verification

- AC1 — 在 Electron 里用 DeepSeek V4.1 Flash，在助手话题里问「我这个月花销：房租 5200，餐饮 2300，交通 600，娱乐 900，购物 1500。帮我看看结构合不合理。」，模型调用了 `render_ui`，画出环形 Chart、三个 Metric 和一张追问表单；调用还在流式输出时，Card 的标题和合计已经显示出来，结果在亮色和暗色主题下都用 Cherry Studio 组件渲染。
- AC2 — `pnpm exec vitest run --project main src/main/ai/runtime/piDurable/durableMcp.test.ts src/main/ai/mcp/servers/__tests__/cherryBuiltinTools.test.ts src/main/ai/agents/prompt/buildAgentPrompt.test.ts`：只有会话启用时，`cherry-tools` 才注册带直接加载标记的 `render_ui`；Pi Durable 只把 `cherry-tools` 里带直接加载标记的工具提前提供，`cherry-tools` 的其他工具和第三方带直接加载标记的工具仍然延迟加载，`render_ui` 的 `callers` 是 `['model']`；每种运行时的提示词都写出它实际调用的工具名。在 Electron 里，Pi Durable 和 Claude Code 会话调用 `render_ui` 之前没有经过工具搜索，界面直接显示在回复里。
- AC3 — `pnpm exec vitest run --project main src/main/ai/agents/builtin/__tests__/builtinAgentCapabilities.test.ts src/main/ai/agents/prompt/buildAgentPrompt.test.ts`：在每种 Agent 类型上，绑定了渠道的会话、Doctor Agent 和开关关闭的会话都拿不到 `render_ui`，没绑渠道的会话能拿到，提示词段落随工具出现，开关关闭或工具被禁用时不出现；`guardRules.test.ts` 验证任何权限模式下 Claude Code 子代理都调不了 `render_ui`，`bashOutcomeRecording.test.ts` 验证钩子会标出子代理的调用，`piApprovalFacts.test.ts` 验证 Pi Durable 子任务线程上的调用被拦下、根线程上的照常执行，`durableDesktop.test.ts` 验证不继承上下文的子任务工具里没有它、会话本身仍有。绑定渠道的会话和 Doctor Agent 的提示词段落按构造跟着工具走，因为提示词和 MCP 服务器读的是同一个 `resolveAgentMcpToolExposure`；定时任务的会话走同一条路径，因为是否绑定渠道看的是会话本身绑的渠道，没有单独针对任务会话的测试。
- AC4 — `pnpm exec vitest run --project main src/main/ai/tools/adapters/aiSdk/builtin/__tests__/GenUiTool.test.ts src/main/ai/mcp/servers/__tests__/cherryBuiltinTools.test.ts` 加上 `gen-ui-protocol` 里覆盖错误清单的 `write.test.ts`：在助手话题和智能体会话里，每个结构问题都作为工具错误返回；`pnpm exec vitest run --project renderer src/renderer/components/chat/messages/tools/genUi src/renderer/components/chat/messages/blocks/__tests__/messagePartLayouts.test.ts`：失败的调用显示为普通工具卡片，名字前没有空的服务器前缀，并且和其他工具调用放在一起；在 Electron 里，助手话题的一次调用把五个元素各列了两次，返回了这五个问题，模型在同一轮里的下一次调用渲染成功。
- AC5 — 在 Electron 里用 DeepSeek V4.1 Flash 和最初发布的提示词：助手话题对 5 道画图题都调用了 `render_ui`，5 道 Markdown 题跑了两轮都没有调用；Pi Durable 对花销拆分、团队进度和项目状态画了界面，购物题用 AskUserQuestion 提问，计 4/5，体重趋势那一轮先通过 Bash 运行 Python 计算，评测换题时还在等用户批准（同一道题重跑后正常渲染），Markdown 题都没有调用 `render_ui`；Claude Code 不设门槛，4 道画图题画了界面，购物题用 AskUserQuestion 提问，Markdown 题都没有画界面。
- AC6 — `pnpm exec vitest run --project renderer src/renderer/components/chat/messages/tools/genUi` 和 `packages/ui` 的渲染测试：必填字段都有值后，Button 才发出填好的消息；回复生成期间、点击还在发送时或列表不能发消息时，所有控件都禁用；`ChatContent.test.tsx` 验证 Button 的消息发给顶栏选中的模型，`QuickAssistantView.test.tsx` 和 `SelectionAgentConversation.test.tsx` 验证这两个窗口能发出 Button 的消息，`buildAgentParams.test.ts` 和 `ActionGeneral.test.tsx` 验证划词动作窗口的请求不带 `render_ui`。在 Electron 里，「帮我挑一台笔记本电脑。」得到一张有四个必填字段的表单，四个都有值之前 Button 一直禁用；点击后，填好的消息作为用户消息发出，回复生成期间所有控件都禁用，生成结束后再点一次又发出了一次。
- AC7 — 在 Electron 里，表单滚出列表、被卸载后，填过的值重新出现；切到另一个话题再切回来，值也还在（切换话题时隐藏的话题保持挂载，所以真正从缓存读的是滚动这一种）；消息列表里没有哪种折叠会卸载已渲染的界面，因为结果部件不进过程分组，fold 布局也只是用 CSS 隐藏其他回复；重启 app 后，同一张表单回到空白，Button 禁用； `MessageGenUi.test.tsx` 验证消息重新挂载时会恢复未提交的草稿，两条消息复用同一个工具调用 ID 时草稿互不串。
- AC8 — [#26601](https://github.com/CherryHQ/cherry-studio/pull/26601)：`pnpm exec vitest run --project gen-ui-protocol`（54 个测试）和 `pnpm exec vitest run --project ui packages/ui/src/components/composites/gen-ui`（89 个测试）：测试数据合起来用到了每个组件和每个 token 取值，每个元素都能渲染出来；不认识的 prop、不认识的可选 token、不认识的容器和不认识的叶子元素，各自只影响该元素。
- AC9 — `chat.gen_ui.enabled` 默认是 `true`，`buildAgentParams.test.ts`、`builtinAgentCapabilities.test.ts` 和 `buildAgentPrompt.test.ts` 验证开关关闭后既不提供工具也不加提示词段落；在 Electron 里，在服务商入口截获的请求显示，开关打开时请求带 `render_ui` 和 Inline UI 段落，关掉后的下一次请求两样都没有，助手话题、Pi Durable 会话和 Claude Code 会话都是这样；开关关闭时，话题里已有的图表和表单照常渲染。
- AC10 — [#26601](https://github.com/CherryHQ/cherry-studio/pull/26601)：协议测试里，没有 `tone` 的 Metric 上升趋势用 success、下降趋势用 error，计算时不读语言，设置了 `tone` 时以它为准；渲染测试检查最终的 `text-success` 和 `text-error` 类名。
- AC11 — [#26601](https://github.com/CherryHQ/cherry-studio/pull/26601)：`packages/ui` 的测试检查每个组件各有一个 Storybook 页面，控件和默认值与 schema 一致；静态 Storybook 构建在亮色和暗色主题下截图，没有页面错误。
- AC12 — [#26601](https://github.com/CherryHQ/cherry-studio/pull/26601)：59 个图标名各自画出 `GEN_UI_LUCIDE_ICONS` 映射到的 Lucide 图标，渲染测试检查 Icon 的色调以及读屏软件会跳过它，Storybook 截图展示了各个尺寸。
- 图片 — 在 Electron 里用 DeepSeek V4.1 Flash、打开联网搜索、使用这一段的第一版，问了四个都没提到图片的问题：“想去京都看几个安静的庭院，帮我推荐三个。”“川菜有哪些代表菜？介绍四道。”“水豚是什么？”和“榫卯是什么？”。30 条回复共有 79 张图，78 张能加载。其中 20 条用默认的搜索设置，10 条用应用自己的搜索工具。两条庭院回复画出了 Grid，每张 Card 带一张 Image，其余都用 Markdown。没加载出来的那张，地址是模型自己拼的。有一条回复没有配图；还有一条是空的，因为模型调用了 DeepSeek Flash 不支持的搜索工具，这个问题在加入这一段之前就有。“闭包是什么？”在之前几版措辞下都没有配图。请智能体把工作区里的三版封面摆在一起对比时，它用文件路径通过 Image 画了出来。`gen-ui-protocol` 的 `image.test.ts` 和 `write.test.ts` 覆盖接受哪些来源，`gen-ui-renderer.test.tsx` 和 `MessageGenUi.test.tsx` 覆盖占位块、替代文字和工作区路径，`assembleSystemPrompt.test.ts` 和 `buildAgentPrompt.test.ts` 覆盖图片段落在哪些地方出现。
- 调整后的指引 — 在 Electron 里用 DeepSeek V4.1 Flash、打开联网搜索，把六个没有提到界面的问题分别发给最初发布的指引和现在的指引，各一次。最初的指引一次都没有画界面。现在的指引画了五次：“想去欧洲旅行需要准备什么？”在长回答末尾画了一张表单；“欧洲有什么值得去的地方吗？”（九个地方）、“推荐三部电影”、“川菜有哪些代表菜？介绍四道。”和“为我推荐一部电影吧。”都画了每张带一张 Image 的 Card，其中最后一题给了三部电影，并写明首推哪一部。“闭包是什么？”仍用 Markdown。有一张电影海报没有加载出来，因为工具已经给了真实地址，模型却凭记忆写了另一个。每个问题只跑了一次，所以结果说明的是方向，不是比例。智能体会话用的是同样两段提示词，但没有实测，其他模型也没有测。
