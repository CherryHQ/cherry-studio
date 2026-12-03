# Agent Note：文件面板内的 Ctrl+W 关闭文档标签，而不是会话标签

Status: implemented

[English](2026-12-03-preview-file-tab-shortcuts.md) | 中文

## 问题

智能体会话的文件面板用自己的标签栏展示被预览的文档，但它既没有声明命令焦点作用域，也没有注册 `tab.close` 处理器。因此 `Ctrl+W`（macOS 上为 `Cmd+W`）会落到 `AppShell` 外层标签栏的处理器上：会话标签被关掉，用户正在阅读的文档标签却还开着。文档标签过去只能通过标签上的叉号或右键菜单关闭，这些关闭动作也无法绑定快捷键。

仅添加焦点作用域还无法处理独立文档中的 HTML 正文。工作区 HTML 的 webview 在宿主窗口重放按键，事件的组合路径没有经过文件面板根元素。受限附件 iframe 缺少到宿主的桥接，因此焦点在该帧内时，文件面板收不到关闭快捷键。
桌面实测还发现，webview 持有焦点时，宿主 keydown 可能以文档的 body 为目标，事件路径绕过文件面板根元素。受限 iframe 的按键转发后，原始输入也会抵达宿主 body。

## 决定

`ArtifactPaneView` 现在用一个 `<CommandFocusScope rootRef>` 根节点同时覆盖空状态与有内容两种状态，面板在该作用域内注册自己的关闭动作：

- 存在活动文档标签时注册 `tab.close`，通过与标签栏相同的 reducer 路径关闭该文档。没有文档时该处理器会被卸载，快捷键因此回到外层标签栏，与面板外的行为一致。
- `preview.tab.close`、`preview.tab.close_others`、`preview.tab.close_all` 是面板自己的命令，对应既有的 `Close file`、`Close others`、`Close all` 菜单动作。关闭文件需要有活动文件，关闭其他文件还需要文件数大于 1，关闭全部文件需要至少有 1 个文件。会话输入框位于面板作用域外。在面板内，`when: '!input.focused'` 阻止这三个快捷键在实时编辑器的可编辑节点上生效，包括开放 Shadow Root 内的可编辑节点。已绑定的快捷键可以从只读渲染正文或文件标签栏触发。共享的 `tab.close` 仍可从实时编辑器进入既有的关闭流程。
- 既有的 webview 桥接在窗口上重放按键，并以当前聚焦的 guest 元素作为事件目标。事件路径没有宿主元素时，作用域解析沿已连接宿主目标的 `parentElement` 链向上查找。事件路径未命中已注册的根且宿主 keydown 的目标为 document、body 或 documentElement 时，可以从已连接且聚焦的 webview 或 iframe 开始查找。两种查找都沿用普通按键的键盘边界、非活动作用域和根作用域回退规则。
- 受限附件优先处理主进程快捷键。宿主只转发匹配已启用绑定的 `tab.close` 和三个文件关闭命令。按键须为非输入法组合状态下的 keydown，焦点须位于主帧下以附件名称标记的直接子帧或其后代，且 DevTools 未聚焦。确认所属窗口后，`ShortcutService` 在转发前调用 `preventDefault()`，防止原始输入再次抵达宿主。文件预览仅在名称匹配、iframe 仍连接且在所属活动面板内保持焦点时重放。

四个处理器共用既有的关闭辅助函数，`Close file`、`Close others`、`Close all` 的现有行为（包括未保存草稿的确认与关闭后的标签回退）保持不变。

## 考虑过的替代方案

- 把面板命令注册到 `TabRouteSlot` 的作用域上。该作用域同时承载输入框，用户把 `Close all files` 绑到快捷键后会在输入框里误触发。
- 用 `overlaySelection !== null` 判断活动文档。它是预览状态而不是关闭辅助函数所需的标签身份，且在空工作区渲染时仍可能为真。
- 让面板自己实现关闭逻辑。标签栏已经负责关闭后的标签排空，再写一份会在「最后一个标签」和「未保存草稿」规则上产生偏差。

## 后果

文档标签内的 `Ctrl+W` 现在关闭该标签，并可连续关闭。面板没有文档后，快捷键重新落到外层标签栏。`Close file`、`Close others`、`Close all` 在「设置 → 快捷键 → 通用」中变为可绑定命令，默认不绑定。受限 iframe 保留禁用脚本的沙箱和 CSP。作用域与可编辑焦点检测覆盖宿主文档及其开放 Shadow Root。guest 文档内部的可编辑控件超出本契约范围，iframe 桥接仅适用于文件面板内的 HTML 附件。

## 验证

- Regression — `CommandFocusScope.test.tsx` 和 `ArtifactPaneContextMenu.integration.test.tsx` 覆盖窗口重放的作用域解析、键盘层边界、连续关闭、可编辑焦点与保留 guest 查找归属的 WebviewHost 重放。
- Regression — `keybindings.test.ts`、`ShortcutService.test.ts` 和 `HtmlFilePreview.shortcutBridge.test.tsx` 覆盖快捷键偏好匹配、命名帧和命令过滤、定向发送、焦点变化后的迟到事件以及订阅清理。macOS 附件真实按键的原生菜单行为仍需通过桌面验证确认。
