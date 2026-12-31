---
description: 跨共享定义、渲染进程与主进程处理器、快捷键与菜单的现行命令驱动动作模型
sources:
  - src/shared/types/command.ts
  - src/shared/types/shortcut.ts
  - src/shared/utils/command
  - src/shared/utils/shortcut.ts
  - src/main/services/CommandService.ts
  - src/main/services/ShortcutService.ts
  - src/main/services/AppMenuService.ts
  - src/main/services/nativePopupMenu.ts
  - src/renderer/components/command
  - src/renderer/hooks/command
  - src/renderer/services/command
  - src/renderer/utils/command.ts
---

# 命令系统

[English](README.md) | 中文

命令系统用于协调需要在快捷键、菜单或命令感知控件之间保持稳定标识的应用动作。这些动作注册为 `CommandId`，并派发给由主进程或渲染窗口拥有的处理器。

组件局部键盘行为（文本编辑、列表导航、关闭临时浮层）保持局部处理；当多个触发入口或可配置快捷键需要调用同一行为时，该动作才应纳入命令系统。调用方 API 与新增命令步骤见[命令系统 — 使用指南](./command-usage.md)。

## 所有权与防腐层（Ownership & ACL）

- **共享定义与解析**（`src/shared/types/command.ts`、`src/shared/utils/command/`）：纯共享代码（不依赖 Electron 或 React），拥有 `COMMAND_DEFINITIONS`、`KEYBINDING_RULES` 与 `ContextKeyService`；持久化默认值归属生成的 `shortcut.<commandId>` 用户偏好（`scripts/data-classify/data/target-key-definitions.json`）。
- **主进程运行时**（`CommandService`、`ShortcutService`、`AppMenuService`、`nativePopupMenu.ts`）：拥有主进程处理器执行、`enablement` 校验、窗口局部与系统全局快捷键、macOS `app.menu` 以及原生弹出菜单模型校验。
- **渲染进程运行时**（`@renderer/components/command`、`@renderer/hooks/command`、`src/renderer/services/command/`）：拥有按窗口维护的 `CommandFocusScope` 派发、`MenuRegistryService` 以及由 `UiPluginRegistry` 发布的插件贡献索引；`packages/ui` 暴露 `KeyboardLayerProvider` 且不依赖渲染进程命令服务。
- **界面归属边界**：业务界面保留自身状态，并通过 `useCommandHandler` 或 `CommandService` 注册处理器；组件局部编辑与列表导航不进入命令注册表。

## 不变量

- `INV-COMMAND-01` — 每个带快捷键的内置命令都必须维护与之匹配的 `shortcut.<commandId>` 用户偏好 Schema 默认值，并与 `COMMAND_DEFINITIONS` 保持一致。（执行保障：`src/shared/utils/command/__tests__/keybindings.test.ts`、`src/shared/utils/command/__tests__/definitions.i18n.test.ts`）
- `INV-COMMAND-02` — 渲染进程键盘派发仅通过事件路径上最近的活跃 `CommandFocusScope` 路由；声明拥有某命令但无已启用处理器的作用域会阻断向祖先回退，且对话框与菜单会隔离键盘层，除非根处理器通过 `allowInKeyboardLayer: true` 显式加入。（执行保障：`src/renderer/components/command/__tests__/CommandFocusScope.test.tsx`、`src/renderer/components/command/__tests__/CommandFocusLayers.test.tsx`）
- `INV-COMMAND-03` — 插件的命令、菜单与快捷键贡献在校验后作为单个窗口索引原子发布；仅允许在派发前执行替换超时回退，防止已启动的处理器重复触发副作用。（执行保障：`src/renderer/services/command/__tests__/contributions.test.ts`）
- `INV-COMMAND-04` — 主进程命令执行在调用处理器前强制检查 `enablement` 上下文谓词，并在渲染前校验渲染进程提交的原生弹出菜单模型。（执行保障：`src/main/services/__tests__/CommandService.test.ts`、`src/main/services/__tests__/nativePopupMenu.test.ts`）

## 已废弃与反模式（Deprecated & Anti-patterns）

- **禁止手改 `preferenceSchemas.ts`**：须在 `scripts/data-classify/data/target-key-definitions.json` 中声明 `shortcut.<commandId>`，并通过 `pnpm data:generate` 重新生成。
- **禁止深层内部导入或手工格式化快捷键**：统一从 `@renderer/components/command` 与 `@renderer/hooks/command` 桶文件导入；使用 `CommandTooltip`、`CommandHint` 或 `useResolvedCommand`，不要在业务组件中直接读取快捷键用户偏好。
- **禁止将业务状态迁入命令运行时或通过扫描 DOM 推断焦点**：状态留在归属界面；隐藏但保持挂载的作用域必须传入 `active={false}`，不要全局扫描对话框/菜单 DOM 或祖先样式。
- **禁止默认保留的 `MenuLocation` 已接入界面**：扩展 `builtinMenus` 前必须核查实际调用点，且插件替换处理器启动后绝不再回退执行内置实现。

## 核心模型

```text
command definition ──┬── optional keybinding ──▶ main or renderer dispatcher
                     ├── optional menu entry ──▶ main or renderer menu adapter
                     └── command-aware UI ─────▶ main or renderer handler
```

- `COMMAND_DEFINITIONS` 声明每个命令的标识、翻译键、进程作用域、可选启用条件表达式以及可选快捷键。
- `KEYBINDING_RULES` 与已注册命令/快捷键查找表均由这些定义派生。
- 渲染进程界面在其最近的 `CommandFocusScope` 中通过 `useCommandHandler` 注册处理器；主进程处理器位于 `CommandService` 中，并委托给拥有该行为的服务。
- `MenuRegistryService` 统一分组并排序内置、视图与插件条目。窗口宿主在发布统一[索引](../../../../src/renderer/services/command/contributions.ts)前校验插件的命令、菜单与快捷键（含初始化期间的 `ctx.commands.register()` 调用）。仅窗口的 `UiPluginRegistry` 可替换该索引；读取方无法单独注册条目。命名为 `plugin.<pluginId>.<id>` 的命令可在首次派发时激活其处理器；替换超时回退仅允许发生在派发前，因为处理器一旦启动再执行内置实现可能造成重复副作用。

注册表拥有命令元数据，而快捷键持久化由生成的用户偏好条目承载。因此每个带快捷键的内置命令均有两处刻意分离的声明：

| 职责 | 归属方 |
| --- | --- |
| 标识、作用域、上下文规则、平台覆盖与附加绑定 | `src/shared/utils/command/definitions.ts` |
| 持久化的默认快捷键与启用状态 | `src/shared/data/preference/preferenceSchemas.ts` 中的 `shortcut.<commandId>` |

生成的用户偏好 Schema 必须与命令定义保持同步，见[新增命令](./command-usage.md#adding-a-command)。

## 代码布局

实现遵循仓库按类型分域的目录约定，而非单个 `command/` 功能目录。

### 共享契约与逻辑

| 路径 | 职责 |
| --- | --- |
| `src/shared/types/command.ts` | 命令、快捷键、上下文表达式与菜单契约 |
| `src/shared/types/shortcut.ts` | 共享快捷键偏好与结果类型 |
| `src/shared/utils/command/definitions.ts` | 命令定义及派生注册表 |
| `src/shared/utils/command/keybindings.ts` | 生效快捷键解析、匹配、加速器转换与冲突检测 |
| `src/shared/utils/command/contextExpr.ts` | 上下文表达式解析/求值与 `ContextKeyService` |
| `src/shared/utils/shortcut.ts` | 快捷键令牌规范化、事件转换与展示格式化 |

这些模块是纯共享代码，既不导入 Electron 也不导入 React。

### 主进程运行时

| 路径 | 职责 |
| --- | --- |
| `CommandService.ts` | 主进程处理器注册表、启用检查、执行以及原生弹出菜单 IPC 注册 |
| `ShortcutService.ts` | 窗口局部主进程快捷键与系统全局快捷键，均委托给 `CommandService` |
| `AppMenuService.ts` | macOS 应用菜单；命令驱动条目与 Electron 角色及自定义动作共存 |
| `nativePopupMenu.ts` | 校验并渲染渲染进程提供的原生弹出菜单模型 |
| `menu/adapters/nativeMenuAdapter.ts` | 将解析后的命令与自定义菜单项转换为 Electron 菜单模板 |

### 渲染进程运行时

| 路径 | 职责 |
| --- | --- |
| `src/renderer/components/command/` | Provider、命令感知控件、右键菜单与弹出菜单 |
| `src/renderer/hooks/command/` | 焦点作用域注册表、处理器注册、上下文键、解析后命令状态与快捷键设置数据 |
| `src/renderer/services/command/` | 按窗口维护的命令、快捷键与菜单注册、上下文键订阅与叠加层 |
| `src/renderer/utils/command.ts` | 纯渲染进程展示状态与快捷键标签辅助函数 |
| `packages/ui/src/components/primitives/keyboard-layer.tsx` | 适配到渲染进程命令边界的通用 UI 交互层生命周期 |

`CommandContextKeyProvider` 与 `CommandProvider` 挂载在主窗口和子窗口根节点中；其他渲染窗口目前不承载渲染进程命令运行时。

## 快捷键与上下文

`CommandScope` 支持 `main`、`renderer` 与 `both`：

- 渲染进程快捷键由窗口级 `CommandProvider` 处理，仅当事件所在的活跃焦点作用域能找到已启用处理器时才解析生效。
- 非全局主进程快捷键通过主窗口及关联 webview 的 `before-input-event` 处理。
- 标记为 `global: true` 的主进程快捷键注册到 Electron 的 `globalShortcut`，可在应用未聚焦时触发。

`enablement` 门控命令本身，而快捷键的 `when` 表达式仅门控该触发器。上下文表达式依据所在进程求值：主进程读取基于用户偏好的功能标志，渲染进程读取事件作用域的局部、继承与窗口根上下文值。`CommandFocusScope` 是渲染进程焦点边界，区别于进程级别的 `CommandScope`。

每个内置快捷键解析其 `shortcut.<commandId>` 用户偏好并可回退到声明的默认值；平台特定默认值与 `additionalBindings` 来自命令定义。设置页列出已配置绑定并将 `editable: false` 的规则视为固定不可改。仅限键盘的 `when` 条件不会将已配置快捷键从设置页隐藏，也不会隐藏其在菜单中的标签；平台支持、命令启用状态与用户快捷键总开关仍照常生效。

渲染进程规则可以用 `yieldSharedDefaultTo` 把自身的出厂主快捷键与另一条渲染进程命令共享。若两者都能处理该按键，则由被指定的命令优先。不同的重绑定仍然生效，其他绑定上的冲突仍会在设置中报告。

## 派发流程

### 渲染进程键盘

`keydown` → 事件路径上最近的已注册焦点作用域 → 作用域上下文与快捷键规范化 → 匹配的命令与作用域处理器 → 执行同一处理器。

渲染进程按注册顺序匹配内置与插件绑定，但显式声明共享的默认快捷键除外。当内置绑定的生效快捷键匹配且作用域存在已启用处理器时，内置绑定优先；被禁用或重映射的绑定会把按键留给后续候选。若选中的处理器拒绝该事件，渲染进程保持事件原样不拦截。

同级作用域绝不按注册顺序竞争。拥有某命令但无已启用处理器的作用域会阻断向祖先注册回退。未激活或已卸载的作用域不能执行；未被声明拥有的命令可沿父作用域回退解析到窗口根作用域。

在 input、textarea、select 或继承 contenteditable 区域内，无修饰键快捷键会被忽略。带修饰键快捷键仍可解析，并向 `when` 条件提供 `input.focused`。资源删除排除可编辑焦点。只有在某个可执行候选及其事件谓词均接受事件后，才会阻止默认事件。

对话框与菜单通过真实的打开/关闭生命周期（含焦点恢复）注册键盘层。其作用域继承窗口根上下文而非触发列表的上下文，除非根处理器显式声明 `allowInKeyboardLayer: true`，否则不继承根处理器；其自身作用域内的命令仍可用，且嵌套层彼此独立释放。原生弹出菜单遵循相同的边界策略，无需依赖 DOM 节点。

组件内的编程式调用使用其绑定的运行时作用域，窗口根调用保持根作用域，且均不应用仅限键盘的 `when` 条件或事件谓词。界面集成与保留标签页激活见[焦点作用域与生命周期](./command-usage.md#focus-scopes-and-lifecycle)。

### 主进程键盘

- 窗口局部：主窗口或关联 webview 的 `before-input-event` → `ShortcutService` → `CommandService.execute`。
- 系统全局：Electron `globalShortcut` → `ShortcutService` → 已注册主进程处理器。

### 菜单

- 在 macOS 上，`AppMenuService` 拥有应用菜单模板，包含命令标签、快捷键加速器、Electron 角色与自定义条目。
- `CommandContextMenu` 与 `CommandPopupMenu` 合并解析后的命令贡献与调用方提供的自定义项。
- `menu.presentation_mode` 为符合条件的渲染进程菜单选择 Cherry 或原生渲染；`app.menu` 与 `tray.menu` 始终解析为原生模式。
- 对于原生弹出菜单，主进程命令在 `CommandService` 中执行，而渲染进程命令与自定义项 ID 返回给渲染进程调用方。渲染进程适配器在异步弹出期间保留触发作用域、目标元素与渲染进程处理器，拒绝已分离/未激活来源、已禁用处理器或已变更/已释放的注册，而不会在菜单关闭时改选当前碰巧获焦的列表。

`MenuLocation` 类型包含保留位置。某个位置出现在类型或 `builtinMenus` 中本身并不代表当前产品界面已消费该位置；扩展前请先检查调用点。
