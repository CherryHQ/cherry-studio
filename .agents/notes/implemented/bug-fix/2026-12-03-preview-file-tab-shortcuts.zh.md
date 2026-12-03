# Agent Note：文件面板内的 Ctrl+W 关闭文档标签，而不是会话标签

Status: implemented

[English](2026-12-03-preview-file-tab-shortcuts.md) | 中文

## 问题

智能体会话的文件面板用自己的标签栏展示被预览的文档，但它既没有声明命令焦点作用域，也没有注册 `tab.close` 处理器。因此 `Ctrl+W`（macOS 上为 `Cmd+W`）会落到 `AppShell` 外层标签栏的处理器上：会话标签被关掉，用户正在阅读的文档标签却还开着。文档标签过去只能通过标签上的叉号或右键菜单关闭，这些关闭动作也无法绑定快捷键。

## 决定

`ArtifactPaneView` 现在用一个 `<CommandFocusScope rootRef>` 根节点同时覆盖空状态与有内容两种状态，面板在该作用域内注册自己的关闭动作：

- 存在活动文档标签时注册 `tab.close`，通过与标签栏相同的 reducer 路径关闭该文档。没有文档时该处理器会被卸载，快捷键因此回到外层标签栏，与面板外的行为一致。
- `preview.tab.close`、`preview.tab.close_others`、`preview.tab.close_all` 是面板自己的命令，对应既有的 `Close file`、`Close others`、`Close all` 菜单动作。只有当面板持有焦点作用域时才可用（后两者还要求至少两个文档），且要求当前文档有效；因此焦点在输入框、编辑器或渲染出的预览里时不会误触发。

四个处理器共用既有的关闭辅助函数，`Close file`、`Close others`、`Close all` 的现有行为（包括未保存草稿的确认与关闭后的标签回退）保持不变。

## 考虑过的替代方案

- 把面板命令注册到 `TabRouteSlot` 的作用域上。该作用域同时承载输入框，用户把 `Close all files` 绑到快捷键后会在输入框里误触发。
- 用 `overlaySelection !== null` 判断活动文档。它是预览状态而不是关闭辅助函数所需的标签身份，且在空工作区渲染时仍可能为真。
- 让面板自己实现关闭逻辑。标签栏已经负责关闭后的标签排空，再写一份会在「最后一个标签」和「未保存草稿」规则上产生偏差。

## 后果

文档标签内的 `Ctrl+W` 现在关闭该标签，并可连续关闭；面板没有文档后，快捷键重新落到外层标签栏。`Close file`、`Close others`、`Close all` 在「设置 → 快捷键 → 通用」中变为可绑定命令，默认不绑定。面板根元素、分栏布局与 `ResizeObserver` 的阈值保持不变，只是把空状态移进了共用根节点，使焦点作用域覆盖到它。

## 验证

- Regression — 对面板与命令相关套件运行 `pnpm test:renderer`（9 个文件、262 个用例）：快捷键关闭当前文档、连续关闭直到面板为空后落到外层标签栏、`Close others`/`Close all` 的可用条件、输入框与编辑器的排除，以及无文档时回到外层处理器均有覆盖。
- Regression — 本次未采集 Windows（`Ctrl+W`）的手动桌面回放：开发版应用在本机可以启动，但无法通过 CDP 驱动面板的多标签场景，手动步骤记录在 PR 中。
