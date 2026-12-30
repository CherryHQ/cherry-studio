# Agent Note: 在宿主控件内组合 GenUI 布局

Status: proposed

[English](2026-12-30-gen-ui-layout-composition.md) | 中文

## 问题

用户浏览概览时，点击拉取请求的图标、标题、检查状态或它们之间的空白，都应该打开同一个 PR。长标题需要换行，编号和检查结果仍要一起显示在下面。键盘用户按一次 Tab 就能聚焦整行，激活后打开眼前这条评审。

插件作者应该能在 TSX 中调整行内布局，随插件更新交付。带截止日期的任务也需要这样的排版。两者都能用通用控件表达，无需在 Cherry 中添加业务组件、插槽或独立页面。

## 现状与证据

在 `72357f38ee79` 上，把两个 `Text` 并列放进 `Button` 能通过[写入格式校验](../../../../packages/gen-ui-protocol/src/schema.ts)和[组合校验](../../../../packages/gen-ui-protocol/src/checks.ts)。用 `Stack` 或 `Grid` 包住它们后，写入格式仍然合法，组合校验却返回 `invalid_composition`，原因是 `buttonContent`。[读取器](../../../../packages/gen-ui-protocol/src/document.ts)会丢弃整棵子树。[组件目录](../../../../packages/gen-ui-protocol/src/catalog.ts)支持单行截断，会拒绝 `lineClamp={2}`。

对于每一行，[GitHub 服务端](../../../../plugins/github/src/server/surfaces.tsx)构造行内按钮，传给 [Worker](../../../../plugins/github/src/worker/ReviewSummary.tsx) 的只有条目 ID、标签、引用和检查失败标记。[SDK](../../../../packages/plugin-sdk/src/worker/index.ts) 禁止给已绑定按钮传入子节点。[宿主](../../../../src/renderer/services/SurfaceWorker.ts)拒绝传入的子节点，只从降级文档复制按钮的直接子节点。这保护了用户看到的操作目标。仅放宽组件目录，这条路径仍会丢失嵌套内容。

## 限界上下文与领域模型

| 概念 | 身份与生命周期 | 可以变化的部分 |
| --- | --- | --- |
| 文档 | 一份回答或一次发布的版本，元素 ID 只在文档内有效 | 作者决定阅读顺序与分组，宿主按可用宽度计算实际尺寸。 |
| 动作 | 一个控件 ID、一个完整的无障碍标签和一种效果 | 一行可以换行或换位置，身份和可见事实始终对应。 |
| 视图 | 一次挂载展示一份文档，实时视图还有当前帧 | 本地筛选、字段编辑、滚动、焦点和打开的浮层归这个视图所有。 |
| 展示位置 | 承载文档的宿主扩展项 | 宿主决定可用空间、扩展项之间的顺序和允许的操作。 |

对 PR 42 来说，标题、编号和检查状态描述同一个动作。列表旁的筛选是另一个动作。相邻的分支选择器和变更区可以来自其他扩展项，由[概览](../../../../src/renderer/components/plugins/AgentOverviewSlots.tsx)统一排列。插件可以在自己的子树中排版，无需导入或移动其他扩展项。

## 所有权与边界

- [插件服务端](../../../../packages/plugin-sdk/src/server/genUi.ts)从同一次读取中提供本地化事实、静态降级文档和当前动作绑定。主进程保管目标并校验每次选择。
- 获准运行的 Worker 用常规 React 和 TSX 决定显示哪些行、行内如何布局。服务端和 Worker 的 SDK 在传输前将类型安全的属性和插件自定义组件展开为目录节点。Worker 拿不到 DOM 句柄，也不能导入渲染进程组件。
- [协议](../../../../packages/gen-ui-protocol/README.md)负责可移植的值、合法的子节点角色、阅读顺序和文本投影。对话负责保存原始 `render_ui` 输入和提交消息。
- [渲染器](../../../../packages/ui/src/components/composites/gen-ui/registry.tsx)把节点映射成 Cherry 控件，负责测量、换行、应用[设计令牌](../../../../DESIGN.md)、键盘操作和浮层定位。[宿主扩展协议](../../implemented/architecture/2026-12-28-plugin-host-extensions.md)继续负责展示位置和权限。

## 不变式

1. 完整树中 ID 唯一，所有子节点引用都能解析，每个非根节点只有一个父节点，树中无环。对投影完成的文档执行现有的 1,024 个元素和 48 层深度限制，恢复的内容也计入预算。
2. 一个动作只有一个焦点目标和一种效果。纯布局不能引入第二个控件、伪装操作目标或拦截手势。仅悬停、重排或聚焦不会触发动作。
3. 一次激活只通往当前本地回调、已绑定的插件选择或显式的对话提交。绑定缺失或过期时不能转往其他路径。外观和元素 ID 不授予权限。
4. 调整尺寸、切换主题和打开菜单都不改变本次读取、其他挂载实例、插件注册或已保存的输入。文档不能自行占用分配区域以外的空间。

## 生命周期、故障与恢复

```mermaid
flowchart TD
  S[Server reading] -->|Server SDK resolves TSX| F[Validated fallback and bindings]
  S -->|Display props| W[Approved Worker]
  W -->|Worker SDK emits complete catalog frame| V[Check layout and bind actions]
  F --> V
  V -->|Accepted| P[Portable reader]
  V -->|Invalid current frame| D[Retire Worker and use current fallback]
  F --> D
  F -->|Initial or static view| P
  D --> P
  C[Chat or history] --> P
  P --> R[Host renderer]
  R -->|Resize, hover, focus, overlay| R
  R -->|Current local click| W
  R -->|Bound selection| M[Main checks target]
  R -->|Explicit message| A[Chat checks submission]
```

用户在版本 7 打开菜单，版本 8 调换了 PR 42 和 17 的顺序。接纳下一次选择前，先撤销旧事件并关闭旧菜单。同一次挂载保留筛选条件。原触发器仍在时按 ID 恢复焦点，否则把焦点交给当前视图的安全控件。不能选中刚移到原位置的新条目。

Worker 未获批准时，渲染当前降级文档。丢弃迟到的旧帧。当前帧格式错误、超时或崩溃时，按 [Worker 恢复规则](../../implemented/architecture/2026-12-27-plugin-slot-web-worker.md)处理，不重放手势。读取失败后保留的内容只能阅读。撤销或卸载时关闭浮层并释放处理函数。重新挂载时浮层默认关闭。

## 可证伪假设与重审条件

窄评审行和任务行应该能用同一套基础组件展示不同数据。若必须把任一业务名称写进注册表，先找出缺失的布局约束。若调整宽度需要和 Worker 往返通信，将测量交还渲染器。只有在现有预算内用代表性文档实际测出交互或焦点问题，才重新评估完整帧。

## 考虑过的替代方案

Tailwind 子集能让作者沿用熟悉的写法，但 SDK 需要解析类名、处理变体和冲突。例如，[渲染器](../../../../packages/ui/src/components/composites/gen-ui/registry.tsx)已经将 `gap="sm"` 映射为 `gap-2`。把这个类名再翻译回令牌不会增加布局能力。Tailwind 和 DOM 组件留在渲染器和自带样式的 WebView 页面中。

为每个插件预设宿主模板能还原当前评审行，但此后调整排版都依赖桌面端发版。另建布局树会重复文档的父子引用和校验。原始 CSS 和任意组件路径会绕过宿主的尺寸约束，影响可移植性。引入 Shopify Remote UI 或 Remote DOM 会改变同步和事件机制，仍需决定哪些内容能绑定到一次点击。

## 提案

### 一棵树表达四类能力

保留 `elements`、有序的 `children` ID、[React 适配器](../../../../packages/plugin-sdk/src/worker/renderer.ts)、完整帧和现有事件表。服务端 TSX、Worker TSX 和模型文档使用同一套布局能力。SDK 将便捷写法展开为普通目录节点，模型对每种能力只需要学习一种写法。

| 能力 | 作者决定什么 | 宿主保证什么 |
| --- | --- | --- |
| 布局 | `Box` 分组，`Row` 横排，`Stack` 和 `Grid` 组织行列，`Spacer` 占用剩余空间，`Scroll` 限定溢出区域。 | 用零间距的 `Stack` 表达 `Box`，用横向的 `Stack` 表达 `Row`。占位符是可伸展的空容器。复用 `content` 和 `fill` 列宽。高度受限的纵向滚动区要让键盘焦点始终可见。 |
| 外观 | 间距、内外边距、尺寸及上下限、伸缩、基准尺寸、对齐、换行、背景、边框、圆角、文字角色、字重和语义色。 | 在适用节点上提供有限的可选令牌，宿主根据可用空间与主题解析。不接受原始 CSS、类名、任意颜色、负偏移、重叠或改变视觉顺序的指令。 |
| 交互 | 用一个 `Button` 承载整行动作，`Popover` 展开内容，`Menu` 展示操作。悬停和聚焦沿用宿主状态。 | 按钮高度随内容变化，整行只有一个焦点。每个浮层都由宿主提供带标签的触发器。浮层内容在触发器外渲染。菜单接收带标签的按钮。Escape 可以关闭这两种浮层并归还焦点。 |
| 内容 | 复用 `Text`、`Icon`、`Image`、`Badge`、`Input` 和 `Progress`。用可选的 `Text.lineClamp` 将文字限制在一、二或三行。 | 保留图片策略、字段状态和值语义。`truncate` 仍表示单行截断。拒绝与其冲突的行数限制。截断显示不缩短无障碍标签和原始文字。 |

父容器设置 `gap`、对齐和换行方式。子节点可指定 `grow`、`shrink`、`basis` 和 `alignSelf`。网格为 `content` 列保留内容所需的宽度，让 `fill` 列优先收缩。渲染器在宿主分配的区域内应用尺寸上下限。调整宽度时，同一棵树直接重排，无需生成新帧。

只有 `Scroll`、`Popover` 和 `Menu` 需要新增节点类型。弹出框接收标签和内容子节点。菜单接收标签，直接子节点为一个或多个 `Button`。悬停、焦点、键盘导航、浮层定位和关闭都由宿主处理。菜单项沿用现有点击路径。`Input` 保留[本地表单状态](../../../../packages/ui/src/components/composites/gen-ui/gen-ui-renderer.tsx)。若将来确有场景需要 Worker 控制输入值，再单独定义带类型的变更事件。本提案不新增此类事件、通用 RPC、DOM 代理、服务或插件包权限。

### 用类型安全的 TSX 属性编写布局

两个 SDK 入口都从[组件目录](../../../../packages/gen-ui-protocol/src/catalog.ts)推导属性类型。每种节点只暴露适用的令牌。两套 TSX 接口和写入格式均不接受 `className`、原始 `style` 或 HTML 元素。宿主可以调整主题或 CSS，无需改动插件文档。

- 将 `Row` 展开为带 `direction="horizontal"` 的 `Stack`，方向冲突时拒绝写入。表中其他便捷写法也在校验前展开。传输时只使用目录中的节点名。
- `Text` 和 `Badge` 可以直接接收字符串子节点，分别简写 `text` 和 `label`。原有显式属性继续有效。两种写法不能并用，这两种叶节点里也不能嵌套元素。SDK 在渲染器创建文本节点之前将字符串转换为属性。
- 只有纯布局容器（`Box`、`Row`、`Stack`、`Grid`、`Spacer`）可以省略 `id`。SDK 先保留显式 ID，再为这些容器分配文档内唯一的 ID。显式 ID 保持原值，重复时校验失败。动作、有状态控件和已绑定动作中获批的叶节点在筛选和重新分组后都要保留稳定的显式 ID。数组位置和 React `key` 都不能充当这些 ID。

在下面拟支持的 Worker 写法中，实时行和降级文档从同一次读取中取得动作、稳定的叶节点 ID 和本地化值。作者可以把编号和检查状态移到另一组，无需更改它们的 ID。

```tsx
<ui.Button id={id} label={label} actionRef={openRef} variant="ghost" width="fill" align="start">
  <ui.Grid columns={2} widths={['content', 'fill']} gap="sm">
    <ui.Icon id={iconId} name="code" symbol="pull-request" />
    <ui.Stack gap="xs">
      <ui.Text id={titleId} lineClamp={2}>{title}</ui.Text>
      <ui.Row gap="sm" align="center" wrap>
        <ui.Text id={numberId} tone="muted">{numberLabel}</ui.Text>
        <ui.Badge id={checksId}>{checkLabel}</ui.Badge>
      </ui.Row>
    </ui.Stack>
  </ui.Grid>
</ui.Button>
```

将[组合规则](../../implemented/architecture/2026-12-27-gen-ui-composition.md)扩展到整棵子树。按钮内允许用纯布局的 `Stack` 和 `Grid` 组合 `Text`、`Icon` 和 `Badge`。任何深度都不能嵌套动作、字段、滚动区或浮层。只渲染一个真实按钮，内部使用合法的行内容器，通过样式完成布局。整行都可点击，Enter 和空格也能激活。同一行的独立菜单放在按钮旁边。

### 保证用户看到的内容与激活的动作一致

对[实时视图中的动作](../../implemented/architecture/2026-12-27-gen-ui-live-views.md)，先核对当前插槽、ID、完整标签和精确的 `actionRef`。[可见事实仍由服务端提供](../../implemented/architecture/2026-12-28-gen-ui-content-protocol.md)。

- Worker 省略子节点时，递归恢复完整的已批准子树。静态包和只筛选行的 Worker 只需定义一次布局。
- Worker 提供子节点时，允许用纯布局节点重新分组。按阅读顺序核对叶节点的 ID、种类和值，必须与降级文档中的同一动作逐一对应，每个恰好出现一次。宿主恢复已批准的文字、图标和状态色。只有布局提示可以不同。若有事实缺失、来自其他动作、重复或被篡改，就拒绝该帧。动作内部的容器不能裁剪内容或设定固定高度。只有服务端已标记可截断的叶节点才能在批准范围内缩短显示。渲染器无需识别哪段文字是标题。
- 发布前一起校验投影后的树与事件表。本地回调不能取得 `actionRef`。激活时主进程再次校验绑定。布局合法本身不能授权动作。

GitHub 从现有读取结果中分别提供原始标题、编号和本地化检查状态。选择目标留在服务端。只有一条评审时，概览仅显示一个紧凑行，去掉多余的筛选和重复展示。激活整行后在右侧打开详情，概览本身只展示摘要。长列表保留筛选和展开。保留独立的顶部操作，包括适用场景中的创建入口。徽标计数和其他插件保持原样。

## 兼容性与迁移

1. 以增量方式扩展[可移植协议核心](../../implemented/architecture/2026-12-14-gen-ui-protocol-core-module.md)。保留现有样例，另加新样例。保留原有默认值、标量形式、对话校验，以及流式和历史读取的容错行为。读取器无法呈现按钮内容时，退回完整标签。输入损坏或不完整时，不能用内部动作替代外层动作。未完成的动作保持禁用。纯文本和 Markdown 继续按源码顺序导出，沿用现有控件省略规则。
2. 同步更新宿主渲染器、SDK 编写类型、投影校验和[插件编写指南](../../../../packages/plugin-sdk/README.md)。紧凑的[只读插槽](../../../../src/shared/utils/pluginSurfaces.ts)继续执行原有限制并保留文本降级。模型文档不能提供插件引用、事件表或代码。先让读取端支持新能力，再向写入端开放。
3. 通过现有的[插件包兼容性检查](../../implemented/architecture/2026-12-29-official-plugin-online-updates.md)，仅向兼容的宿主交付使用新节点或新属性的 GitHub 布局。首次发布保留 `engines.cherry` 的 `>=2.2.12 <3`。开发中的宿主仍使用这个版本号，已发布的 `v2.2.12` 没有用于这些插槽的 Worker 运行时。以后若新布局依赖已发布宿主不具备的能力，先提高最低版本。所有符合条件的宿主都必须能渲染静态版本。此后，在这套能力内重新排版可以随插件更新交付。无需迁移已保存的回答或另设兼容渲染器。

## 验收标准

- AC1 — 评审行和带截止日期的任务行，无论用含消息的模型 JSON 还是带绑定的服务端 TSX 表达，均能通过校验。无效令牌、按钮中嵌套的控件、损坏的树和超预算的投影内容在激活前被拒绝。 (verification: protocol and SDK unit tests)
- AC2 — 在 260 和 420 CSS 像素宽、浅色和深色主题下，中英文长标题最多占两行。编号与检查状态可读，焦点可见，整行不横向溢出，无障碍树中只有一个行操作。 (verification: renderer and packaged Electron screenshots)
- AC3 — 分别通过指针、Enter 或空格激活当前行，每次只打开一次 PR 42。重排后的过期点击无效。对已批准叶节点重新分组可以通过，交换目标、篡改标签或在任意深度替换内容都不能触发动作。 (verification: Worker, renderer and main integration tests)
- AC4 — 两个挂载实例并存时，调整尺寸、滚动、编辑字段、筛选和开关浮层只影响当前视图，插件额外读取次数为零。调整尺寸无需新的 Worker 帧。Escape 恢复焦点。已失效的菜单项不能触发动作。 (verification: renderer and Electron)
- AC5 — 采用默认展示位置时，单条 PR 在概览中仅展示一次。实时长列表中的筛选和展开不会改变徽标。Worker 未获批准或当前帧被拒绝时，完整静态行仍能打开正确的 PR。读取失败时禁用动作。 (verification: packaged GitHub trial with before and after captures)
- AC6 — 已保存的回答和中断的流无需插件代码即可阅读。原有样例、对话显式发送、文本导出和紧凑只读内容降级保留原行为。异常历史数据中的嵌套按钮不能触发动作。已保存的引用或模型提供的引用均不能触发导航。 (verification: protocol fixtures, tool and renderer tests)
- AC7 — 缺少新布局能力的宿主排除依赖它的插件包。兼容宿主可以安装后续仅调整布局的插件更新，无需升级客户端即可显示新布局。 (verification: package compatibility tests and isolated update trial)
- AC8 — 除自动生成的容器 ID 外，服务端和 Worker 的 TSX 与显式目录节点产生相同的树。新增容器不会与显式 ID 冲突，也不会改变动作和叶节点的 ID。两个 SDK 入口都拒绝属性冲突、缺少动作 ID、`className` 和原始 `style`。即使绕过类型检查，写入校验也会拒绝注入类名和样式。 (verification: SDK type tests, emitted documents and Worker frames, protocol tests)

## 风险

额外的容器会占用帧预算。提高上限前先检查投影后的数量和长标签。无限制的样式可能隐藏动作身份或裁掉焦点指示。最小点击区域、对比度和溢出处理由宿主决定。验收新布局前，在两种宽度下记录相同样例，包含键盘聚焦状态。
