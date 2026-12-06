# Agent Note: 键盘焦点使用 ring 色边框加半透明外圈

Status: implemented

[English](2026-11-28-focus-visible-outer-indicator.md) | 中文

## 问题

[#17436](https://github.com/CherryHQ/cherry-studio/pull/17436)（2026-08-01 合并）规定键盘焦点复用控件自身的边框、填充或内嵌指示，`DESIGN.md` § Focus 禁止外圈和正向的 outline 偏移。这个 PR 正确地删除了指针和展开态的反馈（`focus:ring-*`、`aria-expanded:` 和 `data-[state=open]:` 的光圈与边框），同时也删掉了约 80 处只对键盘生效的 `focus-visible:ring-*`。

只画在控件内部的焦点要和状态争夺同一块位置，因为状态也表现在边框、填充和内嵌区域上（[#24947](https://github.com/CherryHQ/cherry-studio/issues/24947)）：

- Tailwind v4 把 `data-*`、`aria-*` 和自定义的 `dark:` 变体排在 `focus-visible:` 之后，且特异性相同，所以同一属性上状态规则胜出。勾选后的 `Checkbox` 会用 `border-foreground` 覆盖 `focus-visible:border-primary`，智能体永久删除弹窗里的复选框勾选后就看不到焦点。
- 状态和焦点取值或色相相同时，变化看不出来：选中的单选项本来就是 `border-primary`；`Switch` 开启时，内嵌光圈叠在轨道上，焦点前后对比度只有 1.16:1。
- 原先的 `--ring` 是 40% 透明度的主题色，所以 #25041 尝试的内嵌光圈只有约 1.3:1。
- `SelectItem` 在 shadcn 的 `focus:bg-accent` 之上加了 `data-[state=checked]:bg-primary/10`（0b3cefb125），聚焦已选中的选项时没有任何变化。
- `src/renderer/assets/styles/index.css` 声明过 `@layer app { *:focus { outline-style: none } }`。`app` 层排在 `utilities` 之后，所以在所有引入这个文件的窗口里，它会压掉一切 outline 工具类。

## 决策

键盘焦点沿用 shadcn 的两段式设计：不透明的 `--ring` 边框负责对比度，控件外的半透明外圈负责在状态占用边框时依然标出焦点。`DESIGN.md` § Focus 为新代码写明了这些规则。

1. `packages/ui/src/styles/tokens/colors/providers.css` 里的 `--cs-ring` 是一种独立的蓝色，既不从品牌色派生，也不跟随用户主题色，所以任何主题色都不会让焦点消失，焦点也不会和报错红混淆。它是不透明的，两种主题相同：`oklch(0.666 0.15 255)`，对白色为 3:1（3.06:1），对 `#181818` 为 5.85:1。`--ring` 在自定义 CSS 文档和小程序 `/__cherry/theme.css` 约定里的含义不变，仍是焦点颜色，只改了它的值。
2. packages/ui 的 base 层（由 `packages/ui/scripts/build-theme-css.ts` 生成）在每个 `:focus-visible` 元素上绘制外圈：一圈 3px 的 `--ring` 实线 outline，透明度 40%（暗色主题下 70%），不偏移。外圈用 outline 而不是 `box-shadow`，因此不会和 `shadow-*` 工具类互相影响，强制颜色模式也会保留它。app 层的 `*:focus` 重置已删除。所有渲染进程窗口都通过 `@cherrystudio/ui/styles/theme.css` 获得这条规则，包括只引入 `tailwind.css` 的截图、划词工具栏和划词胶囊窗口。
3. 有可见边框的控件用 `focus-visible:border-ring` 把边框换成 `--ring`：Input、Textarea、Select 触发器、Checkbox、RadioGroup 选项、outline 样式的 Button，以及渲染进程里自带边框的输入控件。状态占用边框时（例如勾选、无效），状态胜出，只剩外圈标出焦点。
4. 没有可见边框的控件保留其聚焦填充、文字或下划线变化，并显示外圈：填充和幽灵样式的按钮、标签页、`menu-list` 的按钮和列表行。`Switch` 的内嵌光圈已删除。文字链接（包括链接样式的按钮和 Markdown 链接）聚焦时显示下划线、不画外圈，和悬停时一样。用于跳转的纯文字控件也这样处理：会定位到对应消息的 token 数，以及历史记录标题。执行操作的文字样式控件（例如翻译设置里的“重置”）属于无边框按钮，保留外圈。平时就带下划线的链接保留外圈，Markdown 里的引用角标和脚注标记也保留外圈。Markdown 图片链接把外圈画在图片上，因为行内链接包着块级图片时，Chromium 不画链接的 outline。网页引用链接把外圈画在角标上，因为链接的框比上浮的角标高。保留外圈但没有自身圆角的纯文字控件（例如 line 或 underline 样式的标签页触发器、平时就带下划线的链接）加上 `rounded-sm`，避免外圈是直角。
5. 渲染进程调用点去掉了隐藏或替代外圈的 `outline-none`、`outline-hidden`，以及逐处添加的光圈、outline 和阴影，以下情况除外：
   - 由另一个元素替获得焦点的元素显示焦点时，那个元素用 `has-[…:focus-visible]` 变体画边框和外圈，获得焦点的元素退出。包括包住输入框的搜索栏和输入组、API 密钥输入框、包住预览按钮的卡片、包住 CodeMirror 编辑器的带边框外框，以及包住 `aria-activedescendant` 树的 trace 树外框。资源列表（话题和会话列表）自己持有焦点，由当前选项画外圈；没有当前选项时（例如该选项所在分组被折叠），列表自己画外圈。
   - 作为临时界面里唯一控件的文本框（弹出搜索、查找浮层、快捷助手输入框）、原地编辑的文本框（原地重命名、属性编辑）以及编辑器画布（聊天输入框、Tiptap、CodeMirror）用 `outline-none` 退出，由光标表示焦点，与 shadcn 的 `CommandInput` 一致。共享的代码编辑器主题还去掉了 CodeMirror 的 `.cm-focused` 虚线 outline。
   - 其他隐藏外圈的控件用 `focus-visible:outline-hidden`，强制颜色模式会把它变成可见的 outline。不带状态前缀的 `outline-hidden` 在该模式下会一直画出来，所以新代码不使用。自带焦点提示是边框的控件可以用 `focus-visible:outline-none`，因为强制颜色模式会保留边框。
6. Radix 当作焦点落脚点来聚焦的弹出容器不画外圈：Radix Menu 每次打开都会聚焦内容容器，而 Chromium 在键盘输入之后或尚无任何输入时，会把脚本聚焦标记为 `:focus-visible`。菜单、右键菜单、Dialog、Drawer 和 Select 的内容容器在各自的 packages/ui primitive 里用 `outline-none` 退出；Popover 和 HoverCard 的内容容器保留 shadcn 的 `outline-hidden`。
7. 在弹出列表内获得焦点的条目沿用 shadcn。菜单项、Select 选项、Command 条目和 `SelectDropdown` 选项用 accent 背景表示当前项，不画外圈。`SelectItem` 删除了 `data-[state=checked]:bg-primary/10`，已选中的选项只显示对勾。由 `aria-activedescendant` 驱动的列表里焦点停在输入框上，所以当前行加上 `forced-colors:outline-2`（强制颜色模式会去掉背景），`CommandItem` 只给选中项画 outline。
8. 外圈不会被裁切或遮挡：
   - 只用于截断文字的容器去掉 `overflow-hidden` 并保留 `min-w-0`；从不滚动的容器改用 `overflow-clip` 加 `[overflow-clip-margin:3px]`，例如截断的标题、`AccordionContent` 和工具卡片。
   - 滚动容器，以及裁切一排固定尺寸控件的容器，保留裁切，靠一对内边距和负外边距（`p-[3px] -m-[3px]`）多出 3px 空间，布局不会移动。
   - 共享 `ScrollArea` 的视口设置了 `scroll-padding: 3px`，聚焦时被滚入视野的控件也能保留外圈。消息列表区域内缩 3px。
   - `SegmentedControl` 里获得焦点的分段和获得焦点的表情格，会提升到其后的兄弟元素之上。
   - Markdown 链接的预览卡片在链接下方 4px 处弹出，不再紧贴链接，因此不会盖住聚焦下划线。
9. 相关的焦点行为：
   - 悬停才显示的控件在键盘聚焦时也会显示，例如用 `focus-within:opacity-100`。
   - 划词工具栏的按钮从不获得焦点（`tabIndex={-1}`，并在 `mousedown` 时 `preventDefault`），因为划词是指针操作。
   - 鼠标点击消息列表不画外圈：`pointerdown` 时由原生焦点取代脚本聚焦，滚轮移动焦点时传入 `focusVisible: false`。
   - `TabsContent` 不再加 `outline-none`，也不再自带 Tab 停靠点。Chromium 因可滚动而使其可聚焦的面板，用 `rounded-lg` 显示外圈。
   - 可排序的行保留两个 Tab 停靠点，即行本身和它的拖拽包装层，包装层沿用行的圆角。

[#25682](https://github.com/CherryHQ/cherry-studio/pull/25682) 合入了 token、全局规则和 primitive，随后 main 回滚了它（e268ca7ece）。[#25706](https://github.com/CherryHQ/cherry-studio/pull/25706) 把它们连同渲染进程调用点和裁切修正一起重新合入。

## 考虑过的替代方案

- 不透明外圈（2px，偏移 2px）对所有控件、所有状态都能达到 3:1，包括没有边框的控件和状态占用边框的情况。维护者更喜欢半透明外圈的观感；接受的代价列在“后果”中。
- 只靠半透明外圈撑不起对比度：40% 透明度下，即使是纯黑，对白色背景也只有 2.85:1。
- 只复用边框或填充，也就是 `DESIGN.md` 以前的规则：状态变体会覆盖同一属性，或者本来就用同一个值，而且没有边框的控件无边框可用，因此不可行。
- 内嵌光圈（#25041，已关闭）不会被覆盖，但会和填充混在一起：勾选的复选框和单选项约 1.3:1，开启的 Switch 1.16:1。
- 恢复 #17436 之前逐个调用点的 `focus-visible:ring-*`：约 80 处调用点，每处都画一圈 `box-shadow`，而 MDN 记载强制颜色模式会去掉 `box-shadow`。一条全局 outline 规则能让外圈保持一致。
- shadcn 新版的 Radix、Base UI 和 React Aria 样式用 `:where()` 定义 `data-checked` 和 `data-selected`，让焦点边框胜过这些状态。本次不采用，因为边框被状态占用是可以接受的。按 vega 样式实测，在那套实现里无效状态的复选框聚焦时仍然没有任何变化。
- 另设 `--primary-focus` token 会和 `--ring` 重复，而自定义 CSS 文档和小程序约定已经把 `--ring` 定义为焦点颜色。
- 从用户主题色派生并按亮度夹紧（亮色主题为 `oklch(from var(--primary) min(l, 0.55) c h)`）在 38 色扫描中都能达到 3:1。没有采用，因为设计 token 体系让焦点色独立于运行时主题色，维护者选择保留这个边界。
- 亮色 `--ring` 直接用现有的品牌色阶被否决。`var(--cs-brand-700)` 能达到 4.37:1，但维护者觉得它太暗沉，它 40% 的外圈叠在白色上也会发灰。更浅的色阶达不到 3:1：brand-600 为 2.78:1，brand-500 为 1.92:1。保留半透明的 `--ring`（brand-500 叠 40%）时，外圈太淡，聚焦边框也只有约 1.3:1。暗色主题中，去掉透明度的现有青柠绿（`oklch(0.76 0.204 131)`，8.79:1）显得太亮。
- 焦点色最初从品牌色派生，取品牌色相：`oklch(0.645 0.195 146)`（绿色）。之后 [#26278](https://github.com/CherryHQ/cherry-studio/pull/26278) 把默认品牌色换成 Muted Cherry（`#ba4b61`，色相 11），和报错红（色相 25）只差 14°。照同样方法派生的焦点色，或 brand-400 这样的品牌色阶，会让“报错且聚焦”的输入框看起来和“正常聚焦”一样。在绿色盲和红色盲模拟下，绿色焦点色也会和红色报错边框一起变成黄褐色。维护者决定让焦点色脱离品牌色，选了蓝色，它在两种模拟下都和报错红分得开；离所有状态色相都更远的紫色（色相约 300）也作为选项提过。
- 在两种主题的真实控件上比较了三种蓝色：`oklch(0.666 0.15 255)`、`oklch(0.663 0.182 255)` 和 `oklch(0.6 0.219 258)`。前两种看起来一样，维护者选了第一种。第三种对白色可达 4.07:1，但暗色外圈会降到 2.72:1。只在亮色主题用它，数值更好，但看不出区别，所以两种主题用同一个值。
- 接近 3:1 的暗色焦点色（`oklch(0.49 0.145 146)`，对 `#181818` 3.02:1）最初在 #25682 中使用，后被替换。它 40% 的外圈只有 1.45:1，只靠外圈标出焦点的控件很难看清；加大外圈透明度也解决不了，这个颜色即使完全不透明也只有 3.02:1。改用更亮的焦点色后，在真实控件上比较了暗色外圈 50%、60%、65% 和 70% 的效果，维护者选定 70%。
- 全局 `:not([tabindex="-1"])` 排除被否决，因为 `tabindex` 并不能说明元素是不是落脚点。Select 选项和 roving 组里未获焦的条目同样带 `tabindex="-1"`。知道自己的容器是落脚点的，是弹出组件的 primitive。
- 给弹出列表条目画外圈，会被滚动视口裁切，也会压到相邻条目。由 `aria-activedescendant` 驱动的列表从不把 DOM 焦点移到条目上（cmdk `Command`、`EntitySelector`），那里只能靠高亮。
- 给所有文本框都画外圈，包括临时界面里和原地编辑的文本框，被否决：这些文本框本来就设计成没有可见的框，光标已经表示了焦点。
- 对所有裁切容器都改用 `overflow: clip` 加 `overflow-clip-margin`，对会滚动的容器被否决。clip 容器不能滚动，Tab 到被裁出视野的控件时焦点会看不见。
- 用外圈替换 CodeMirror 的虚线 outline 试过后被否决：编辑器框是直角的，在笔记源码视图和代码块里外圈只露出零碎几段。放在外框里的编辑器由外框表示焦点，其余的靠光标。
- 用拖拽手柄或移动菜单代替可排序包装层的 Tab 停靠点，被维护者否决。
- 通过记录最近一次输入、用 `focus({ focusVisible: false })` 重新聚焦来去掉 Radix 流程在鼠标操作后留下的外圈（见“后果”），试过后被否决。它需要先 blur 再聚焦一次，会多触发一轮焦点事件，在不支持这个选项的环境里还会死循环；而且其他基于 Radix 的网站也是同样的表现。

## 后果

- 状态占用边框时，以及在没有边框的控件上，焦点只靠外圈和已有的填充变化。亮色主题下外圈在这些地方低于 3:1（白色背景上约 1.5:1），因此这些情况不满足 WCAG 1.4.11 对焦点指示的要求。这是为观感有意接受的。暗色主题下外圈对 `#181818` 为 3.48:1，对卡片（`#232323`）为 3.23:1。
- 读取 `--ring` 的用户自定义 CSS 和小程序会拿到不透明颜色，而不是 40% 透明度。发布说明里会提示这项变更。
- 文本输入控件在指针点击后也会匹配 `:focus-visible`，所以编辑时会显示边框和外圈。
- 焦点停在某个元素上时，任何按键（包括单按 Shift）都会让 Chromium 把它标记为 `:focus-visible`，所以用鼠标点过的控件在按快捷键后会显示外圈。这是规范规定的判断方式，予以保留。
- Radix 菜单和 Select 的触发器会取消 `pointerdown`，所以 Chromium 不会把在那里的鼠标操作记为指针输入（见 [tooltip 指针焦点 note](2026-11-19-tooltip-pointer-focus-restore.md)）。鼠标操作之后，菜单或 Select 关闭时重新聚焦的触发器、从菜单项打开的对话框里的第一个控件，可能显示外圈，取决于此前的焦点状态，例如刚在输入框里打过字。这一点予以接受。
- 聊天输入框里的行内 chip，以及 Markdown 里的引用角标和脚注标记，画出的 3px outline 可能压到相邻行，因为 outline 不占布局空间。
- 聚焦的文字链接和悬停的文字链接看起来一样。下划线是给键盘用户看的，他们很少同时用鼠标指着另一个链接。
- 由于 `scroll-padding`，`ScrollArea` 内按起始位置对齐的 `scrollIntoView` 会落在低 3px 的位置。
- 强制颜色模式保留 outline 和光标。这一点已在 macOS 上的 Electron 里用 Chromium 的强制颜色模拟验证，尚未在 Windows 上验证。菜单、右键菜单和 Select 的条目仍用裸写的 `outline-hidden` 给每一项都画框，并在该模式下失去 accent 高亮；这在本次改动之前就存在，和其他强制颜色问题一起在 #25842 跟踪。
- 暗色主题的对比度是按 `#181818` 叠加半透明背景 token 计算的。macOS 开启透明窗口时，侧边栏、标签栏和设置页不画自己的背景，直接叠在系统侧边栏材质上，那里的焦点是画在这层材质上的。这一点尚未在真实窗口里检查。

## 验证

- AC1 — 通过 CDP 和焦点模拟在 Electron 里做键盘走查，每个停靠点都截图：亮色主题下每组组件改动前后各走一遍，随后由维护者亲手测试；暗色主题走查了常规（62 个停靠点）、外观（85）、划词助手（64）、模型服务（90）、聊天（70）和智能体（40）页面。智能体永久删除弹窗里勾选后的复选框在两种主题下都显示外圈。有两个被标记的停靠点不是外圈缺陷：自定义 CSS 编辑器外框比视口还高；溢出的标签栏里部分被滚出视野的标签，聚焦时仍有一部分被遮住。划词工具栏窗口按设计没有 Tab 停靠点，它的 7 个按钮都是 `tabIndex={-1}`。
- AC2 — 同一次走查报告：边框未被状态占用的有边框控件显示 `--ring` 边框；截图显示没有边框的控件保留了其填充、文字或下划线变化。对模拟模型返回的 Markdown 回复做探测：文字链接显示下划线、不画外圈，脚注标记显示外圈，图片链接的图片显示外圈（图片在两种主题下都检查过）；链接预览卡片弹出后下划线仍然可见。链接样式的 `Button` 显示下划线、不画外圈。
- AC3 — 在 Electron 里用 CDP 鼠标输入做指针探测，每次点击后确认焦点落在被点的控件上：按钮、选中的单选项、开启后再关闭的 Switch、标签页，以及永久删除弹窗里的复选框，都不匹配 `:focus-visible`，不显示外圈和 `--ring` 边框；弹出层打开时，触发器上也不出现这两者。“后果”中列出的 Radix 流程在鼠标操作后仍可能在触发器或对话框的第一个控件上留下外圈。真实划词工具栏窗口里的指针点击尚未检查。
- AC4 — 在 Electron 里分别用指针和键盘各打开一次每种弹出层：Select、Popover、combobox、下拉菜单、单选菜单、Dialog、Drawer 和右键菜单（只用指针，因为 macOS 上 Shift+F10 打不开右键菜单）的容器都没有 outline，包括匹配 `:focus-visible` 的菜单容器。渲染进程代码里没有用到 Sheet。
- AC5 — 同一次探测：高亮项带 accent 背景，已选中时也一样（Select、服务商筛选单选菜单和回复语言 combobox）；未高亮的已选中项只显示对勾。
- AC6 — 在 Electron 渲染进程里根据实时 token 计算：亮色主题下 `--ring` 对 `--background` 为 3.06:1，暗色主题下（半透明背景叠在 `#181818` 上）为 5.85:1；把 `--cs-theme-primary` 改成其他颜色后 `--ring` 不变。暗色主题在 macOS 上的 Electron 里关闭透明窗口走查过。
- AC7 — 键盘走查对每个停靠点的外圈检查了裁切它的祖先元素，并用命中测试检查了盖在它上面的兄弟元素，每处标记都在截图里确认。裁切修正之后，除 AC1 中的两个停靠点外，走查路线上没有外圈被裁切或遮挡。
- AC8 — `DESIGN.md` § Focus 写明了 `--ring` 边框、外圈、替控件显示焦点的外框、嵌入式文本框、弹出容器和弹出列表条目，不再禁止外圈；`pnpm docs:check` 通过。
- AC9 — 在 Electron 里逐个确认焦点落在输入框上后探测：快捷助手输入框（只查计算样式，因为它的窗口是隐藏的）、笔记树的原地重命名输入框和 combobox 搜索框都没有 outline；知识库召回测试的搜索栏在其输入框获得焦点时，四边显示 `--ring` 边框，外框上显示外圈。
