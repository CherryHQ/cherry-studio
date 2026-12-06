# Agent Note: 会话浏览器页面的独立窗口

Status: proposed

[English](2026-12-06-browser-popout-window.md) | 中文

## 问题

会话侧栏中的浏览器页面与会话共用一个窗口。用户需要把网页与会话并排查看，也需要把页面放到不同显示器上。现有标签页右键菜单可以在新窗口打开页面副本，原始页面留在侧栏，新窗口中的导航结果也无法回到侧栏。

## 方案

在会话浏览器工具栏添加弹出操作，复用原生 SubWindow 和独立浏览器路由。在原安全分区中重建 guest，以保留 Cookie 和本地存储。只有新窗口成功打开，且点击时捕获的 guest 仍属于原页面，才移除该页面。移除最后一页时关闭浏览器面板。内嵌页面及其控制绑定继续遵循[会话浏览器标签页](2026-11-14-session-browser-tabs.md)的 AC1、AC4 和 AC5。

按窗口 ID 跟踪每个弹窗。窗口存活期间记录最新 URL、标题、安全配置和正常态窗口几何。销毁时保存几何，并将页面至多一次恢复到来源智能体会话或聊天话题。显式重新停靠时将来源窗口带到前台。原生关闭时静默恢复，应用退出时只保存几何。如果原会话已无归属标签，则用相应的安全配置打开顶栏浏览器标签页。

按显示器记忆正常态外框和最大化状态。优先使用上次使用且仍连接的显示器，其次使用来源窗口所在的显示器。将恢复矩形限制在显示器工作区内，没有该屏记录时采用居中的默认尺寸。

仅当来源窗口的活动输入框属于原对话时，才发送标注、选区文字和截图。编辑标注会更新已有的引用条目。网页截图和区域截图共用现有的附件确认与媒体释放流程。从弹窗启动区域截图时保持该窗口可见。如果来源输入框不可用，区域截图浮层以无对话接收者的模式打开。

## 考虑过的替代方案

- 在窗口间移动存活的 guest。在同一分区重建 guest，使 guest 生命周期和控制绑定各自归原宿主管理。
- 复用标签页返回来重新停靠。会话页面有独立身份，需要恢复到所属会话的浏览器面板。
- 自动切换当前会话以投递内容。这样会打断用户正在进行的操作，因此只有来源输入框处于活动状态时才投递。

## 验收条件

- AC1 — 在内嵌浏览器面板点击弹出可打开独立原生 BrowserWindow，保留当前 URL 与基于 Cookie 的登录会话，无需重新登录；仅把登录令牌存放在页面级 sessionStorage 的站点，可能需要在重新弹出的窗口中重新登录。 (verification: unit, renderer, and Electron; owner: browser lifecycle)
- AC2 — 多个独立浏览器弹窗可同时打开，各自的页面和状态互不覆盖。 (verification: unit, renderer, and Electron; owner: browser lifecycle)
- AC3 — 关闭弹窗或点击重新停靠可将最新 URL 与基于 Cookie 的登录会话恢复至原内嵌面板。重建后的页面状态仅限安全分区持久化的部分：滚动位置、未提交的表单输入和页面级 sessionStorage 不会保留，因此仅把登录令牌存放在页面级 sessionStorage 的站点，可能需要在重新停靠后重新登录。 (verification: unit, renderer, and Electron; owner: browser lifecycle)
- AC4 — 弹窗位置与尺寸按显示器持久化，下次弹出时恢复到可见工作区内，显示器断开时可以回落。 (verification: unit and Electron; owner: window geometry)
- AC5 — 从弹窗发出的网页标注、选区文字与截图只送达来源对话的活动输入框，其他对话收不到这些内容。来源窗口已切换到其他对话时不投递，原对话与被切换到的对话的输入框都不会收到。标注相关检查覆盖智能体会话的浏览器面板；聊天话题的浏览器面板没有标注回调。 (verification: unit, renderer, and Electron; owner: composer integration)
- AC6 — 现有 MCP/CDP 独立浏览器窗口、工具操作、网页弹窗和浏览历史重开保持原有行为，并有共存回归测试覆盖。 (verification: unit and integration; owner: browser control)

## 风险

重建 guest 会丢失滚动位置、未提交的表单输入和标签页级 sessionStorage。窗口坐标与最大化取决于操作系统和合成器。在 Electron 中验证原生关闭、重新停靠、分区连续性、guest 键盘快捷键、标注更新与截图确认。有相应设备时，在 macOS 外接显示器、Windows 混合 DPI 和 Linux X11 与 Wayland 下验证几何恢复。
