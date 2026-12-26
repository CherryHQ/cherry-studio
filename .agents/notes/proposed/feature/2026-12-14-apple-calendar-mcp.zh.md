# Agent Note: 内置 Apple 日历 MCP 服务器

Status: proposed

[English](2026-12-14-apple-calendar-mcp.md) | 中文

## Problem

macOS 用户想让智能体读取并安排日程，却没有能直接用的日历接入：要自己找第三方 MCP 服务器、装运行环境、填命令，还要应付可能记在别的 App 名下的系统隐私授权。直接的场景是每天运行的定时任务：根据真实日程给出安排方案，用户同意之前什么都不写。

## Proposal

新增内置 MCP 预设 `@cherry/apple-calendar`，只在 macOS 14 及以上可用。用户已在开发对话中认可这个方向、交互流程和下面的决定。

- **辅助程序。** `native/apple-calendar/` 下的 Swift 可执行文件 `cherry-apple-calendar` 按架构分别构建，没有第三方依赖，本身就是 stdio 上的 MCP 服务器。日历逻辑移植自 iMCP 1.9.1（MIT，保留版权声明）：`calendars_list`、`events_fetch`、`events_create`、`events_update`、`events_delete`，包括重复日程的范围和脱离出来的单次。自己写的最小 JSON-RPC 层实现 `initialize`、`tools/list`、`tools/call` 和 `ping`。整个进程只用一个 `EKEventStore`，请求按到达顺序逐条处理，EventKit 调用不会并发，输出普通 JSON。每次工具调用都读取授权状态；不是完全访问时返回引导文字，不发起授权请求。`status` 和 `request-access` 子命令各输出一行 JSON，供主进程使用。
- **启动。** 预设行里存的是占位命令。`resolveBuiltinExternalMcpServer` 用路径注册表里的辅助程序路径替换它（打包版是 `Contents/Helpers/`，开发期是构建产物），由现有的 stdio 运行时从主进程拉起，所以系统把日历访问记在 Cherry Studio 名下。诊断的启动命令检查对内置行也先经过同一个函数解析。
- **确认。** 预设在 `disabledAutoApproveTools` 里预填三个写工具。写入沿用现有的确认卡片、「自动批准」开关和无人值守时的拒绝，不另做日历专用的确认。这份名单在安装时复制进已安装的行，升级不会刷新；以后新增或改名的写工具，要配一个 seeder 把它补进已安装的行。
- **平台可用性。** 一个共享的纯函数根据平台和 macOS 主版本号判断内置预设是否可用。主进程在三处使用它：安装预设时；`McpCatalogService`、`McpRuntimeService`、技能发现和智能体配置目录现有的「未启用」闸门旁边（不可用的服务器按未启用处理：不连接、没有工具、不进入错误状态、不重试）；解析时。界面在现有隐藏浏览器服务器的几处同样隐藏不可用的预设和已装行，不可用的名单由主进程经 IpcApi 提供。
- **授权。** `system.mac.*` 下的 IpcApi 路由读取状态、请求授权，以及打开 `x-apple.systempreferences:com.apple.preference.security?Privacy_Calendars`，照录屏权限的路由来写。主进程运行辅助程序的子命令，不链接 EventKit。授权框只由用户的两种点击触发：服务器设置页上的授权按钮，以及在未决定状态下打开服务器开关。运行中的辅助程序看不到授权变化，授权和撤销两个方向都是，撤销后还能读到真实数据。所以服务器启用时，主进程只要读到的状态和上次不同，就重启服务器；运行时每次拉起辅助程序，主进程都会读一次状态，因为新进程会一直沿用这个状态；服务器启用时，每次窗口获得焦点也再读，同一时间只读一次。
- **界面。** 「扩展 › 发现 › MCP」列出这个预设，添加后打开它在「我的扩展 › MCP」下的设置页。在 macOS 14 及以上，它也作为推荐项出现在助手和智能体的 MCP 列表里：打开开关即安装并启用，自动创建也可能选中它。只有开关会请求授权，因为是用户自己选了它；[自动创建 note](2026-11-12-resource-auto-create.md) 的 AC20 把这一点记为「不弹任何对话框」规则唯一的例外。设置页新增一行日历权限，有五种状态（未决定、完全访问、已拒绝、只能添加、受限制），窗口重新获得焦点时重新读取。它的「常规」标签只留这一行、只读的名称和超时：命令和参数由主进程替换，辅助程序也不读环境变量，显示这些字段只会让用户改了却不生效。其他地方不新增文案。
- **打包。** macOS 上由 `electron-builder` 把辅助程序复制到 `Contents/Helpers/`。`mac-sign.js` 用一份只含 `com.apple.security.personal-information.calendars` 的权限声明给它签名，`before-pack` 负责构建。开发期照 `system-speech` 在 `dev` 命令链里构建。
- **开发期授权。** `pnpm dev` 从终端拉起 Electron，不经过 LaunchServices，所以 macOS 把日历访问记在这个终端名下。开发版 `Electron.app` 不打补丁；授权框的署名在打包版上验证。

## Alternatives considered

- 对接第三方 iMCP App：要另装 App、复制凭据、要求 macOS 15.3，授权也记在 iMCP 名下。
- 主进程 Node-API 扩展能用，但原生代码出错会让整个 App 崩溃。
- TypeScript MCP 服务器加 utility process 原生层：要翻译移植来的逻辑，还多一层 Node-API 和进程协议。
- MCP Swift SDK 会带进 swift-nio 等一串包；1.0 的候选版要求 macOS 15，支持 macOS 13 的 0.12 系列又依赖 `swift-docc-plugin` 的分支。
- 在不支持的平台上让解析抛错：对话不会失败，但服务器会进入错误状态，留下错误日志并不断重试。
- 给开发版 `Electron.app` 打补丁并重签名：在 `pnpm dev` 下改变不了授权归属，还会让开发者已有的其他隐私授权失效。

## Acceptance criteria

- AC1 — 在 macOS 14 及以上，「扩展 › 发现 › MCP」里有 Apple 日历；添加后打开它在「我的扩展 › MCP」下的设置页，启用它并在智能体或助手里勾选，全程不需要终端、安装运行环境或填写配置字段（verification: renderer and packaged artifact）
- AC2 — 第一次访问日历时，系统授权框写的是 Cherry Studio，之后「系统设置 › 隐私与安全性 › 日历」里列出 Cherry Studio（verification: packaged artifact）
- AC3 — 服务器设置页显示授权状态：未决定时点授权按钮弹出系统授权框，已拒绝或只能添加时点「打开系统设置」打开日历面板，回到窗口后不用重启就显示新状态；服务器开着时，日历工具调用也按新状态返回，不用重启 Cherry（verification: main unit, renderer, and packaged artifact）
- AC4 — 未决定时，在设置页或助手、智能体 MCP 列表的推荐项上打开开关，先请求授权；不论用户怎么选，服务器都保持启用。自动创建安装它时不请求授权，之后工具调用给出 AC6 的引导（verification: renderer）
- AC5 — 除了 AC3、AC4 里的点击，不会弹出日历授权框：启动 App、自动创建、工具调用、定时运行都不会弹（verification: packaged artifact；结构上只有 `request-access` 子命令能请求授权）
- AC6 — 没有读取权限时，工具调用返回引导文字，说明去哪里开启：未决定时去 Cherry「我的扩展 › MCP」下它的设置页，已拒绝或只能添加时去系统设置，受限制时联系管理员；智能体如实转告，不编造日程（verification: native unit and packaged artifact）
- AC7 — 有完全访问权限时，智能体报出的某一天的日程和日历 App 一致，包括同步进系统的 iCloud、Google、Exchange 账户（verification: packaged artifact）
- AC8 — 工具保持默认设置、智能体既不在完全访问模式也不在计划模式时，新建、修改、删除日程之前先弹确认卡片，计划模式下则直接拦下写入；拒绝后日历不变；只读日历、不可修改的邀请等失败如实报告，不声称已完成（verification: packaged artifact）
- AC9 — 工具保持默认设置、智能体既不在完全访问模式也不在计划模式时，无人值守的 Pi Durable 定时运行留下安排方案、不写入，并说明写入被拒的原因和去哪里调整；之后在这次运行的会话里同意方案，经确认卡片写入（verification: packaged artifact）
- AC10 — 给某个日历写工具打开「自动批准」后，在助手对话里，以及权限模式会自动执行工具（如智能批准）的智能体会话里，交互调用直接写入，不再询问（verification: packaged artifact）
- AC11 — 在 Windows、Linux 和 macOS 13 上，「发现」页、推荐项和服务器列表里都没有这个预设，也装不上；数据里带过来的行不会启动、不提供工具，也不会进入错误状态或向用户和模型报错（verification: unit, renderer, and static review）
- AC12 — 开发期和 macOS 打包都按目标架构构建辅助程序；打包版的辅助程序以 hardened runtime 签名，权限声明只有日历一项（verification: scripts and packaged artifact）

## Risks

macOS 没有公开怎样把辅助程序的访问归到负责的 App 名下，所以 AC2 只在签名的打包版上验证。EventKit 没有说明修改或删除带参会人的日程是否会通知参会人，用测试账户实测。有二手报告说 macOS 15.4 起修改脱离出来的单次会失败，这类失败如实报错。移植的代码不会自动跟上 iMCP 上游的修复。PR 的 CI 没有 macOS 运行器，Swift 代码只在本机测，只有发版和 nightly 打包时才会编译。完全访问模式下「自动批准」开关不生效，归 #18898。Claude Code 智能体在无人值守运行时会直接执行需要确认的工具，所以 Claude Code 的定时运行可以不经确认就新建、修改、删除日程；这一点接受，AC9 只覆盖 Pi Durable。用户在系统设置里撤销授权后，运行中的服务器仍能读日历，定时任务也一样，直到 Cherry 的窗口获得焦点或 Cherry 重启。
