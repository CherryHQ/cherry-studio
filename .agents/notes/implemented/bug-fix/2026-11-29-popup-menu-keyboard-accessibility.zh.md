# Agent Note:弹出菜单与弹出选择的键盘可访问性

Status: implemented

[English](2026-11-29-popup-menu-keyboard-accessibility.md) | 中文

## 问题

由 `Popover` + `MenuList` 构建的弹出菜单在 v2 UI 迁移中丢失了键盘行为([#25724](https://github.com/CherryHQ/cherry-studio/issues/25724))。`MenuList` 只是一个带样式的 `div`,`MenuItem` 只是普通 `button`:没有 `menu`/`menuitem` 角色,没有方向键、Home/End 或首字符定位导航,也没有漫游焦点。只能用 Tab 在条目间移动。其中一些菜单在迁移前通过 antd `Dropdown`/`Menu` 是可以用键盘操作的(rc-menu 提供角色与导航),所以这部分属于回归(#15186、#14940、#14567)。该 issue 列举了当前 main 上的受影响位置:十二个 `PopoverContent` 内的 `MenuList` 菜单、三个使用普通按钮的 `PopoverContent` 菜单、一个手工渲染的浮动菜单,以及在列表框(listbox)模式下存在同样键盘缺陷的六个弹出选择器。`DataSourcePanelHeader.tsx` 比缺失更糟:它手工设置了 `aria-haspopup="menu"` 和菜单角色,辅助技术会播报一个键盘行为并不存在的菜单,同时它还取消了 Popover 的自动焦点处理。`CompactMenu` story 把无语义的 `Popover` + `MenuList` 组合作为推荐写法展示,这正是该模式不断扩散的原因。

## 决定

先修基础组件,再迁移例外。菜单和选择器是不同的模式,保持分开:菜单采用 WAI-ARIA 菜单模式,选择器采用列表框模式。

1. 为 `MenuList`/`MenuItem`(`packages/ui/src/components/composites/menu-list/`)增加可选的菜单模式。菜单模式下,列表渲染 `role="menu"` 与 `menuitem` 子项,管理漫游 tabindex,并处理 ArrowUp/ArrowDown、Home/End 与单字符定位。默认渲染保持普通的页内列表:设置侧边栏、DataSettings、ChannelsSettings 和 FileSidebar 把 `MenuList` 用作页内列表,绝不能获得菜单语义。弹出调用点显式开启。Escape、点击外部关闭以及焦点返回触发器仍由 Popover(Radix)负责,这些本来就能用。仅此一处修改即可同时修复所有 `Popover` + `MenuList` 弹出菜单,包括回归位置。
2. 把三个普通按钮的 `PopoverContent` 菜单迁移到修复后的基础组件:`UserProfileEditor.tsx` 的头像操作菜单使用菜单模式的 `MenuList`,表情选择器作为独立的对话框界面(`UserAccountPanel.tsx` 在第 3 步迁移到 `DropdownMenu`);`YamlFrontMatterNodeView.tsx` 改为通过 `CommandPopupMenu` 复用 `buildPropertyMenuItems`,不再保留第二份手写拷贝,使点击菜单与右键菜单共用一个模型。`EnvironmentDependencies.tsx`(`UrlPresetField`)已基于 `SelectDropdown` 构建,改由第 5 步的列表框工作覆盖,不在本步处理。手工渲染的 `ActionMenu.tsx`(指针锚定)在其现有 portal 内改用菜单模式的 `MenuList`。
3. 从另一个菜单内部打开的菜单迁移到 `DropdownMenu`(`packages/ui/src/components/primitives/dropdown-menu.tsx`,Radix Menu):`UserAccountPanel` 账户菜单改为 `DropdownMenu`(根与各行),`AppearanceMenu` 和 `HelpMenu` 成为其 `DropdownMenuSub`,`HeaderNavbar.tsx` 的嵌套条目映射为 `DropdownMenuSub`。嵌套焦点与首字符定位由 Radix 提供。单选的过滤与排序菜单(NotesSidebarHeader、McpServersList 过滤)使用 `DropdownMenuRadioGroup`/`DropdownMenuRadioItem`,或使用带 `menuitemradio` 的菜单模式 `MenuList`,与控件所播报的语义保持一致。
4. 修复 `DataSourcePanelHeader.tsx`,使其行为与播报一致:采用菜单模式行为并停止取消 Popover 的自动焦点,或者去掉手工设置的角色。本 Spec 选择前者,即采用该行为。
5. 弹出选择器按控件逐一采用列表框模式:`Selector.tsx`(combobox + listbox + option,配合 aria-activedescendant、ArrowUp/Down、Home/End、首字符定位;一次修复全部 15 个调用点)、`SelectDropdown`(列表框角色、aria-selected、方向键)、`LanguagePicker.tsx` 与 `VertexAiSettings.tsx`(在现有列表框标记上接入方向键)、`TerminalConfigPanel.tsx` 历史行(列表框角色加方向键导航),以及 `TranslateSettings.tsx` 中的 `EmojiPicker` 网格(`role="grid"`,二维方向键导航,当前表情加 `aria-selected`)。
6. 更新 `CompactMenu` story,展示带语义的菜单模式组合,使被复制的写法就是可访问的写法。

所有键盘行为都用带 jsdom 焦点断言的单元测试覆盖;本 Spec 不要求 Electron 交互检查,但建议发布前对一个菜单和一个选择器做一次人工抽查。

## 已考虑的替代方案

- 把所有弹出菜单直接迁移到 `DropdownMenu`:不作为唯一策略。它会改写 22 个调用点,而其中十二个的差距一次基础组件升级即可闭合,还会同时改变每个站点的菜单样式与行为(portal、首字符定位超时)。DropdownMenu 仍是嵌套菜单的正确工具(第 3 步)。
- 保留仅 Tab 的导航并写进文档:否决。这相对 antd 行为属于回归,而且 `DataSourcePanelHeader` 已经向辅助技术承诺了菜单语义。
- 无条件地为 `MenuList` 添加菜单行为:否决。页内列表必须保持普通列表语义;无条件加角色会把设置侧边栏错误播报成菜单。

## 验证

- AC1 — `MenuList`/`MenuItem` 的菜单模式提供 `menu`/`menuitem` 角色、漫游 tabindex、ArrowUp/ArrowDown、Home/End 与首字符定位,并有单元测试;默认页内渲染不变(验证:单元) (验证证据: `packages/ui/src/components/composites/menu-list/__tests__`: roles, roving tabindex, arrows, Home/End, typeahead, editable guard, and the real-Popover `aria-controls` pairing; default rendering unchanged)
- AC2 — issue 列出的每个 `Popover` + `MenuList` 弹出菜单都开启菜单模式,其触发器声明 `aria-haspopup="menu"`,且任何 `aria-controls` 指向具有 `role="menu"` 的元素而不是对话框包装层(捕获菜单、会话过滤、添加来源、服务器过滤、添加端点、CherryIn 设置;代码工具栏、打开方式与笔记侧栏排序菜单已使用 `DropdownMenu`,无需迁移)(验证:单元、渲染层) (验证证据: `HtmlArtifacts` real-Popover test asserts `aria-controls` resolves to the `role=menu` element; the five call sites use `PopoverContent asChild`)
- AC3 — 其余两个普通按钮弹出菜单(头像操作、YAML 前置元数据)与 `ActionMenu` 使用修复后的基础组件,头像触发器声明并控制该菜单,表情选择器保持自己的对话框语义;`YamlFrontMatterNodeView` 与右键菜单共享 `buildPropertyMenuItems`(验证:单元、渲染层) (验证证据: `UserProfileEditor` real-UI test (avatar menu plus separate emoji dialog), `ActionMenu` Escape/Tab tests)
- AC4 — 账户菜单的根与各行是 `DropdownMenu`,`AppearanceMenu`/`HelpMenu` 是其 `DropdownMenuSub`;`HeaderNavbar` 嵌套条目使用 `DropdownMenuSub`;单选菜单以单选菜单项播报并行为一致(验证:单元、渲染层) (验证证据: account-menu, `HelpMenu` and `NotificationCenter` tests; Sidebar tests cannot load in the sandbox (missing `og-crd`) and run in CI only)
- AC5 — `DataSourcePanelHeader` 的键盘行为与其播报的角色一致(验证:单元、渲染层) (验证证据: `DataSourcePanelHeader` tests assert menu roles, auto-focus and `aria-controls`)
- AC6 — `Selector` 与 `SelectDropdown` 实现列表框模式(角色、aria-selected/activedescendant、方向键、Home/End、首字符定位);其调用点(包括基于 `SelectDropdown` 的 `EnvironmentDependencies.tsx` 之 `UrlPresetField`)无需改动(验证:单元) (验证证据: `Selector` and `SelectDropdown` listbox tests: Delete/Backspace removes the active row; the Remove button is aria-hidden and unfocusable)
- AC7 — `LanguagePicker`、`VertexAiSettings`、`TerminalConfigPanel` 历史与 `EmojiPicker` 网格支持方向键导航并具有正确角色(验证:单元、渲染层) (验证证据: `LanguagePicker`, `VertexAiSettings` (combobox), `TerminalConfigPanel`, `TranslateSettings` grid boundaries and `useEmojiGridA11y` tests. The shared emoji-picker-react grid keeps native buttons with `aria-pressed`, a single visible Tab stop and bounded row/column keys instead of grid roles it cannot own)
- AC8 — `CompactMenu` story 展示带角色与键盘支持的菜单模式,并适用 AC2 的触发器与控制目标检查:触发器声明 `aria-haspopup="menu"`,其 `aria-controls` 指向带有 `role="menu"` 的元素,而非对话框包装层(验证:单元) (验证证据: `packages/ui/stories/components/primitives/__tests__/compact-menu.story.test.tsx`: `aria-controls` resolves to the menu element, radio semantics for the Filter example)

## 后果

- 焦点回归:Popover 的打开/关闭自动焦点会与漫游 tabindex 相互影响。菜单模式不得与 Radix 的焦点返回冲突;AC2 的渲染层检查覆盖打开、导航、选择、Escape。
- 首字符定位与搜索输入冲突:内嵌搜索框的过滤菜单(如服务器过滤)不得被可打印字符定位抢走输入。焦点位于可编辑元素时,菜单模式跳过首字符定位。
- 跨 25 个文件的范围膨胀:基础组件优先的顺序把大部分修复集中在两个组件内;逐站点的迁移(第 3-5 步)相互独立,若评审倾向更小的 diff,可以作为堆叠的后续 PR 落地。
