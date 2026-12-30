# Agent Note: 对话与插件共用的 GenUI 组合与交互

Status: implemented

[English](2026-12-27-gen-ui-composition.md) | 中文

## 问题

昨天的回答列出三项失败检查，今天实时侧栏只剩一项。用户离线筛选昨天的回答，仍应看到当时的三项。用户点击实时列表中的行，即使列表刚刚重排，也应该打开原来选中的 PR。两个视图需要同一种表格，却有不同的更新规则和操作权限。

协议要在流式生成、历史回放和跨端展示时保留原义。第一项验证用一张带伸缩标题、状态徽标、筛选器和行操作的表格。

## 现状与证据

[协议核心](2026-12-14-gen-ui-protocol-core-module.md) 着重解决回答跨端可读和表单发消息。在 `18b96e454b4e` 上用[写入模式](../../../../packages/gen-ui-protocol/src/schema.ts) 验证了三处限制。

| 原有对照 | 在 `18b96e454b4e` 上被拒绝的改动 | 当时的原因 |
| --- | --- | --- |
| 独立的 `Badge`、标量 `Table` | 把徽标放进单元格或 `List` 条目 | 单元格只收字符串、数字或空值，条目只收字符串。两个叶节点都无法引用子节点。 |
| `Grid` 两列等宽 | 加入 `widths` 表达内容宽度与剩余空间 | 列数没有表达尺寸分配意图。 |
| 带标签和消息的 `Button` | 用 `actionRef` 替换消息 | 唯一已定义的效果是发送文字。 |

当时的[组件清单](../../../../packages/gen-ui-protocol/src/catalog.ts) 限定了各组件的属性。[桌面适配器](../../../../packages/ui/src/components/composites/gen-ui/registry.tsx) 把单元格转成标量，按位置识别标签页，把按钮消息交给聊天。[表单状态](../../../../packages/gen-ui-protocol/src/form.ts) 只解析占位符，字段和可见行之间没有关联。单独放宽校验，读取、适配和文本导出仍然不知道如何处理新结构。

### 为什么加组件仍会遇到相同的限制

原有清单用 `container` 区分叶节点与有序子节点。普通容器知道顺序，却没有表达子节点承担什么角色。表格把列和行编码成属性，标签页则在检查器中单独识别父子关系。模型即使知道要画哪些内容，也找不到合法位置组合它们。提示词可以帮助选对已有组件，无法增加协议能表示的结构。

另一个限制来自数据本身。`Chart` 使用分类和等长数列，无法无损描述每个点有独立横坐标的散点图。即使把图表放进任意容器，缺失的坐标语义仍然存在。

## 限界上下文与领域模型

### 回答记录与用户操作

对话领域记录当时的回答。插件领域提供当前业务事实。GenUI 定义如何阅读和操作其中一个版本。仓库名和 PR 编号在这里是展示数据，只有[插件宿主](2026-12-27-plugin-ui-surfaces.md)知道如何据此导航。

| 领域概念 | 身份与一致性边界 |
| --- | --- |
| 文档 | 来源标识一条消息中的一个部件或一项插件贡献。每个完整版本都是由根、元素和引用构成的不可变快照。整版校验通过后一起发布。 |
| 元素 | 文档内的 ID 跨版本标识同一个语义对象。父节点决定它承担行、单元格等角色。位置只决定显示顺序。 |
| 视图实例 | 每次挂载独立拥有实例身份、已接纳版本、字段编辑值和选择。同一文档在两个窗口中可以有不同的筛选条件。 |
| 操作意图 | 表达本地编辑、提交消息或请求外部操作的值。接收方决定是否接受。动作引用本身没有权限。 |

文档和视图实例是两个独立聚合。排序只改变视图，不回写文档。视图接纳新版本时按仍然有效的身份保留状态。划分聚合无需增设服务或数据库表。

## 所有权与边界

| 决策 | 所有者 | 输入与可观察结果 |
| --- | --- | --- |
| 保留或刷新 | 对话或插件 | 对话保存原始输入，实时来源提供有序版本。重开历史记录不能隐式拉取插件新数据。 |
| 接纳内容 | 协议 | 检查角色、引用和值，产出预览、有效快照或诊断。同一内容产生相同阅读顺序和文本降级结果。 |
| 处理手势 | 视图实例 | 根据已接纳的数据和本地选择计算可见行。平台负责尺寸测量、焦点和无障碍。 |
| 执行外部操作 | 对话或插件宿主 | 对话提交显式消息。实时宿主先核对发起实例、版本和动作引用对应的绑定，再分发操作。 |

## 不变量

1. 子节点角色与数量必须匹配。每个被引用的子节点只属于一个父节点。完成时 ID 唯一、引用完整且无环。
2. 同一个 ID 不能悄悄更换目标。仅兼容的字段类型能保留编辑值。筛选隐藏行，不删除行。
3. 一次手势只有一种效果。本地变化不能发送消息。缺少绑定不能转为聊天提交。形似表达式的字符串按数据处理。
4. 保存的快照不能恢复实时权限。旧视图不能覆盖已接纳的新版本。

## 生命周期、故障与恢复

```mermaid
stateDiagram-v2
  [*] --> Preview
  Preview --> Preview: append
  Preview --> Ready: validate complete input
  Preview --> Readable: interrupted or invalid
  Ready --> Ready: edit or accept newer snapshot
  Ready --> Readable: source retired
  Readable --> [*]: unmount
  Ready --> [*]: unmount
```

流式期间显示可读子树。完整的本地筛选器可以更新预览。未完成的控件不能分发操作。中断时保留可读内容。工具输入完成后若校验失败，把错误反馈给生成方修正。实时刷新时若新版本校验失败，保留上一份有效快照。

假设第 7 版的第二行是 PR 42，用户选中只看失败项。第 8 版把 PR 42 移到了第一行。按 ID 保留筛选和展开状态。宿主拒绝携带第 7 版的迟到点击。只有完整替换后才释放消失的控件。卸载时释放实例状态。重开历史时从保存的内容开始，不携带实时绑定。

## 可证伪假设与重审条件

PR 表格和任务列表应共用行组合、筛选和排序。若协议必须引入业务名称，先检查缺失的角色或值类型。若第二个渲染端不能用相同快照和编辑值复现相同顺序，先将该决策收回协议，再扩充清单。

## 考虑过的替代方案

每个场景增加专用组件会扩大工具模式并重复实现行为。自由 HTML 会失去跨端渲染保证。[OpenAI Intelligent UI](https://openai.com/index/how-we-built-intelligent-ui/) 展示了沙箱程序如何支持流式交互。现在就要求每个客户端具备编译器和运行时，还要额外定义执行与回放契约。

## 决策

共用契约是文档及其允许的状态转换。继续使用 Cherry 协议和桌面渲染器。OpenUI 用作编写和求值方式的对照。

下图描述对话和服务端 TSX 路径。[实时视图](2026-12-27-gen-ui-live-views.md)让获准的插件在 Web Worker 中维护 React 状态和局部回调。可移植文档、对话历史与宿主控件的职责保持不变。

### 输入语法、执行与部署

对话首选现有 `render_ui` 结构化输入。插件作者可用 TSX 编写同一棵树。两条路径共享协议文档与组件映射，无需新建编译服务、HTTP 端口或常驻进程。模型请求仍走原有提供方。已有回答的本地交互不要求模型在线。

```mermaid
flowchart TD
  JSON[Model tool arguments] --> Check[Schema and structural checks]
  TSX[Plugin TSX] --> Build[Plugin build JSX transform]
  Build --> Producer[Authorized plugin runtime]
  Producer -->|serializable nodes| Check
  Check --> Doc[GenUiDocument]
  Doc --> Adapter[toRenderSpec]
  Adapter --> Registry[json-render registry]
  Registry --> UI[Cherry components]
  UI -->|local event| State[Instance state]
  State --> Adapter
  UI -->|explicit action| Dispatch[Host checks binding]
```

- 插件构建工具解析 TSX，将标签转换为调用 [SDK 节点构造函数](../../../../packages/plugin-sdk/src/server/genUi.ts)的代码。构建时只转换语法。已获执行许可的插件在运行时用实际数据构造节点。没有执行权时只接受静态数据。构建工具的抽象语法树（AST）留在构建阶段。运行时传输的是协议数据，不能传 React 元素、闭包或模块路径。
- 模型给出的结构化输入已具备树的关系，无需再转成 JSX。生成中，客户端用 `readGenUi` 宽松预览，只开放已完整且可验证的本地控件。完成时，[工具入口](../../../../src/main/ai/tools/adapters/aiSdk/builtin/GenUiTool.ts) 严格校验并返回结构错误。历史记录保持原输入，不持久化编译器 AST 或活的动作绑定。
- 桌面端的[适配器和组件注册表](../../../../packages/ui/src/components/composites/gen-ui/registry.tsx)把校验后的节点映射到 [json-render](https://github.com/vercel-labs/json-render)。适配器按列排列单元格，传递显示值与子节点 ID。模型对象不能提供表达式。各次挂载独立保管字段值、选中标签的 ID 和排序方式。[协议](../../../../packages/gen-ui-protocol/src/table.ts)决定可见行顺序。

### 什么时候需要 AST 或沙箱

[OpenUI 的流式解析器](https://github.com/thesysdev/openui/blob/10e7c709c56425341a3282514c44bc8997c6b161/packages/lang-core/src/parser/parser.ts) 将紧凑语言解析为语句与表达式，再由[运行时](https://github.com/thesysdev/openui/blob/10e7c709c56425341a3282514c44bc8997c6b161/packages/lang-core/src/runtime/renderer/runtime.ts) 求值。[A2UI](https://github.com/google/A2UI/blob/dcc9f1820f6daacb2b8cd78ef2aa630c7f517651/specification/v0_9/docs/a2ui_protocol.md) 分开发送组件更新和数据更新。两者都允许宿主掌握组件实现。

若模型生成长 JSON 的成本或错误率过高，用同一批任务比较结构化输入、OpenUI Lang 和受限 JSX。记录首个可用控件的延迟、输出 token、最终结构通过率、交互正确率和中断恢复结果。受限 JSX 可在客户端解析为 AST，只允许清单标签、字面量和声明过的引用，再转换为相同的节点。拒绝导入、函数、任意调用和未知标签。解析失败时保留可读文本，绝不回退到执行源码。

用筛选器隐藏成功行只需本地状态。若用户希望模型现场编写新的算法，例如拖动参数实时模拟排队并同步更新多张图，才需要评估可编程执行。即使有 AST，任意回调仍需要执行环境。未来沙箱只接收本次回答的数据和事件，只输出受校验的界面更新。没有直接网络、文件、宿主 DOM 或插件权限。超时终止并保留最后可读快照。该执行路径不属于本期交付。

### 如何选择扩展方式

[布局提案](../../proposed/architecture/2026-12-30-gen-ui-layout-composition.md)拟允许在按钮内用纯布局节点分组。交付前仍只支持行内子节点。本文的文档结构、单一效果规则和回放契约继续适用。

1. 先组合。沿用扁平元素和 `children` 引用，按父节点声明合法子类型和数量。富表格的子节点是行，行的直接子节点按列序各占一格。多个控件共用一格时包在一个 `Stack` 内。富列表的每项也由一个子树表示。结构校验、宽松读取和文本导出共用这份角色定义。
2. 若缺少跨场景的数据语义或原生交互，再添加原语。新增图表类型须定义坐标、单位、缺失值和文本替代。业务名词留在数据里，不增加 PR 专用节点。
3. 若作者需要自有 CSS、持续拖选、虚拟滚动和编辑器生命周期，使用插件 WebView。固定尺寸的微型插槽只接受宿主声明的属性子集。

**组合。** 一张 `Table` 可以传标量 `rows`，也可以引用 `TableRow` 子节点，两种表示互斥。`List` 支持字符串或子树。插件可以隐藏列表标记，指定预览条数和展开、收起文案。`Button` 可以组合 `Icon`、`Text` 和 `Badge`，完整的 `label` 供屏幕阅读器和旧版读取器使用。校验会拒绝悬空引用、环、重复归属和单元格数量与列数不一致的行。网格和表格支持按内容定宽和分配剩余宽度。窄表格让控件换行，文字截断时仍保留完整的无障碍标签。

例如，行 `pr-42` 可以按列序引用 `title-42`、`status-42` 和 `open-42`，对应文本、徽标和按钮。按钮只能声明消息或 `actionRef` 之一。绑定缺失时动作禁用。复制到聊天里的引用不会触发消息发送。

**本地交互。** 筛选器将字段选项与声明的数据键对应的值进行比较。文字与数字排序都保留相同值的原顺序，缺失值排在最后。两种操作都不改写快照。插件 SDK 从 TSX 构造同一份数据，不序列化回调。

**执行边界。** 执行模型提供的程序仍留待调研。当前读取器不引入表达式语言、网络访问或脚本执行。

## 兼容性与迁移

聊天工具拒绝仅供插件使用的动作引用，也拒绝会隐藏自身控件的筛选器。历史记录保留原输入。遇到超出结构限制的已保存文档，读取器最多保留 65,536 个字符的展示文本，不启用动作。无法读取的单元格引用在原列留空。复制和 Markdown 导出保留富单元格的列序。嵌套表格先转为文本，再由外层表格对单元格转义一次。

[内容表达协议](2026-12-28-gen-ui-content-protocol.md)将插件入口图标与文档图标目录解耦，明确紧凑插槽如何使用现有节点。本决策继续约束内容组合、局部编辑、聊天回放和文本导出。

## 后果

可移植文档无须了解业务领域就能表达一行。增加值类型或子节点角色仍需同步调整校验、读取、渲染和导出。节点数与深度上限控制处理量。更大模式的生成成本与无效输出率仍需与紧凑输入对照测量。

## 验证

- AC1 — `packages/gen-ui-protocol/tests/composition.test.ts` 验证富单元格和按钮内容，拒绝嵌套交互控件、悬空引用、角色错误和混用表示。
- AC2 — `packages/ui/src/components/composites/gen-ui/__tests__/composition.test.tsx` 验证流式分块与重排后保留输入和标签选择，也覆盖本地展开列表和用键盘触发组合按钮。380 像素宽的 Electron 视图中，完整标题仍可读，操作仍可触达。
- AC3 — `packages/ui/src/components/composites/gen-ui/__tests__` 覆盖本地筛选与排序、无绑定控件禁用，以及旧按钮仅提交一次填值消息。`GenUiTool.test.ts` 和 `MessageGenUi.test.tsx` 验证从聊天校验、修正表格到用户明确点击后发送一次消息的流程。
- AC4 — `packages/gen-ui-protocol/tests/fixtures.test.ts` 与 `composition.test.ts` 验证宽松回放、原值、可读同级节点与 Markdown 单元格顺序。`messageMenuBarActions.test.tsx` 和 `find.test.ts` 验证复制和导出保留任务状态，省略动作绑定。
- AC5 — `packages/plugin-sdk/tests/genUi.test.tsx` 对比 TSX 产物和共用的 `tasks.json` 样例。`src/renderer/components/plugins/__tests__/PluginSurface.test.tsx` 验证实时绑定可用，回放时失效。
- AC6 — `packages/plugin-cli/tests/vite.test.ts` 构建并运行插件产物，无需编译服务。相同任务样例在离线 Electron 中仍可筛选，未绑定的按钮无法触发操作。
- AC7 — `src/renderer/components/plugins/__tests__/PluginSurface.test.tsx` 用两次独立挂载模拟两个窗口。实时失败数降至一项后，历史仍有三项。刷新失败时保留上次读数并禁用动作。
