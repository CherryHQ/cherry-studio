# Agent Note: 桌面 agent 只读查看手机屏幕

Status: proposed

[English](2026-12-05-phone-screen-view.md) | 中文

## Problem

用户照着 agent 的指导在手机上操作时，每做一步都要截屏、把图片传到电脑、再附进对话。最需要指导的时候恰恰最慢：agent 说了点哪里，但在用户再传一次截图之前，它看不到点完的结果。

桌面 agent 应该能在需要时看到用户手机的整个屏幕，不限于哪个 App。手机上还有银行 App、聊天记录和验证码，所以权限控制和如实的隐私说明是硬性要求，不是锦上添花。

现有能力覆盖不了这个场景：

- 已配对设备的连接是手机发起的 JSON-RPC。桌面没有请求客户端，只会发 `agent.events`、`agent.uploads.ack` 这类单向通知（`packages/remote-transport/src/rpc.ts`、`src/main/services/remoteAccess/RemoteAccessService.ts`）。
- 设备授权只有 `configuration` 和 `agent` 两种，已发布的 `packages/remote-protocol/src/authorization.ts` 用 `.max(2)` 写死了上限。设置里只能删除整台设备，`revokeRemoteCapability` 会把 `agent` 以外的所有类型都当成 configuration 授权来撤销。
- 桌面 60 秒收不到消息就会断开连接。手机 App 的连接在 App 自身的运行时里，iOS 会把后台 App 挂起，而用户在别的 App 里操作时，Cherry 正好在后台。
- ADB、iOS 开发者服务这类开发者途径能读屏幕，但必须开启开发者模式。

## Proposal

### 已经确定

- 只要图像，不提取无障碍树或屏幕上的文字。
- 只读。agent 告诉用户该点哪里，自己从不模拟输入。
- 手机端由 Cherry 手机 App 的系统托管组件响应截图请求，既不是 App 的前台运行时，也不是纯系统镜像。下文的本地原型已在 iOS 上验证了这一点。
- iOS 在手机锁屏（包括自动锁屏）时会结束共享。这一点可以接受：手机 App 和工具的错误信息都会提醒用户保持屏幕常亮、重新开始共享。
- 第一版只走直连，经局域网或 VPN。Cherry Relay 推迟到后续迭代：官方 Relay 每次建立连接都要一份 Cherry Cloud 访问授权，扩展没有 App 的 Cloud 登录状态，拿不到授权。在那之前，处在其他网络的手机（比如用移动数据，或连着隔离客户端的 Wi-Fi）无法共享。
- 授权沿用与 runtime 无关的内置工具策略，登记为 `required` 加 `bypassApproval: 'lift'`。完全访问模式跳过询问，无人值守的定时任务也一样。每次都问的 `enforce` 因为太麻烦被否决了。
- 权限控制和隐私说明是下面所有选择的红线。

### 手机端（cherry-studio-app）

截图由系统托管、在用户使用其他 App 时仍持续运行的组件完成，而不是 App 的前台运行时：

- iOS：ReplayKit 屏幕广播扩展（broadcast upload extension）。用户从控制中心或 App 内的选择器开始共享，系统会一直显示提示，并让扩展一直运行到共享停止，不管 App 本身有没有被挂起。扩展自己维持到桌面局域网或 VPN 地址的直连，通过共享的 App Group 和钥匙串读取设备的配对身份。
- Android：`mediaProjection` 类型的前台服务，在用户同意系统授权弹窗后启动，带常驻通知和「停止」按钮。

共享期间，组件对每个截图请求返回当前画面，缩放到和浏览器截图工具相同的上限（每边最多 1440 px，总共最多 1.6 MP）。没被请求时什么都不发。停止共享会立刻关闭屏幕通道，恢复必须由用户重新开始。由于 iOS 在锁屏时也会结束共享，开始共享的界面会提醒用户共享期间保持屏幕常亮。

### 协议（`packages/remote-protocol`、`packages/remote-transport`）

- 新增独立的 `screen` 授权。配对审批里作为单独选项列出，默认不勾选，`agent` 或 `configuration` 授权都不隐含它。撤销按授权类型分别进行，设置里可以单独撤销 `screen`，不用取消整台设备的配对。
- 在 `connection.hello` 的返回里声明是否支持，沿用远程交互表单的做法。不支持的一方把功能报告为不可用。
- 采用拉取，而不是推送。桌面发一条带请求 id 的 `screen.captureRequested` 通知，手机用一个 `screen.frame` 请求回复，图像放在二进制记录里传输：分块方式和上传相同，但属于独立的 `screen` 授权域，只保存在内存里，从不存成上传文件。

### 电脑端

- 新增 Cherry 自有 MCP server `phone`，只有一个工具 `screenshot`，有多台手机在共享时可选传 `device`。策略登记为 `tool('phone', 'screenshot', 'required')`。
- 只挂载到 Pi 和 Claude Code 的 agent 会话。不挂到 ACP runtime（它们的授权逻辑不读内置策略表），也不挂到普通助手对话（那里没有完全访问模式）。
- 返回 MCP 图像内容，外加一段包含设备名和截图时间的文字，做法同 `src/main/features/browser/mcp/tools/screenshot.ts`，这样工具卡片显示的就是模型收到的那份数据。
- 联系手机之前，以下情况工具直接拒绝：桌面总开关关闭、没有设备在共享、设备没有 `screen` 授权、当前会话的模型不支持图像输入。模型看不到的图一律不截。
- 一个桌面级总开关，默认关闭，再加上现有的按 agent 开关工具。

对照 Claude Code 的 guard 规则和 Pi 的 `decideApproval` 核对后，授权行为如下：

| 回合 | 默认、acceptEdits、auto | 完全访问 |
|---|---|---|
| 有人在场 | 每次截图前询问 | 直接截图 |
| 无人值守（定时任务、委派） | 拒绝 | 直接截图 |

Pi 在计划模式下会拦截这个工具，计划进行中时完全访问也一样。Claude Code 在计划模式下对这个工具的行为还没核实。在 iOS 上，锁着的手机不会处于共享状态，所以定时任务只有在用户让手机保持解锁并共享时才能截到图。

### 隐私说明

桌面总开关、`screen` 配对选项和手机端开始共享时，都要毫不弱化地说明：

- 截的是整个屏幕：任何 App、通知、验证码和聊天。
- 截图会发给发起请求的那个会话所用的模型服务商。
- 截图会留在数据库里的对话记录中，因此会进入每一份备份，包括精简备份以及 WebDAV、S3、坚果云等备份目标；该对话后续的回合也会再次发送这些截图。
- 完全访问模式下的 agent，包括它们的定时任务，截图时不会询问。

每张授权卡都写明设备，以及接收截图的服务商和模型。

## Prototype findings

2026-12-05 用一个放在仓库之外的本地原型完整跑通了整条链路：一个带 ReplayKit 屏幕广播扩展的最简 iOS App，一个跑在 Mac 上的 Node 中转服务，中转服务作为 Streamable HTTP MCP server 加进 Cherry，由 agent 会话调用。原型在局域网里用明文 WebSocket 通信，没有配对和加密。

| 指标 | iPhone 17、iOS 27.2.1 上的结果 |
|---|---|
| demo App 在后台、前台是别的 App 时截图 | 正常 |
| 从发出请求到收到 JPEG 的往返时间 | 33–265 ms |
| 编码耗时 | 约 6 ms，第一帧 68 ms |
| 画面 | 663×1440 的 JPEG，约 67 KB |
| 扩展剩余内存（`os_proc_available_memory`） | 260–291 MB |
| 手动锁屏或自动锁屏 | 系统调用 `broadcastFinished`，没有暂停和恢复；必须重新开始共享 |

尚未测量：来电、切换 Wi-Fi、敏感内容是否被涂黑、iOS 27 之前的版本，以及 Android。

## Open questions

1. 截图留存：按本稿只做说明，还是把手机截图排除在备份之外、并在后续回合里替换掉？目前没有任何脱敏、过期或排除备份的机制。
2. 外部发起的无人值守回合：IM 渠道的回合使用渠道自己的权限模式（`src/main/ai/channels/ChannelMessageHandler.ts`）。如果渠道开了完全访问，任何能给它发消息的人都能触发截图并拿到结果。是否在渠道回合里不提供这个工具？
3. Pi 对需要审批的工具给出的拒绝文案说该工具「不能在无人值守时运行」，对完全访问下的 `lift` 工具来说并不成立（`packages/agent-behavior/src/core/approval/approval.ts`）。在这次一起改，还是单独处理？
4. iOS 扩展内原生连接实现的负责人和排期。

## Alternatives considered

- ADB 或 iOS 开发者服务，也就是 `iph` 这类开发者工具的做法：能力更强，能读屏幕文字、能输入，但需要开发者模式和配对，普通用户用不了。
- 系统镜像（AirPlay 投到 Mac、iPhone 镜像、Windows 的手机连接）：手机端不用写代码，但受平台限制，而且 iPhone 镜像期间手机保持锁屏，用户没法照着指导在手机上操作。
- 手机持续向桌面推送画面：延迟更低，也不需要桌面向手机发信号，但没人要的画面也会离开手机。
- 复用手机上传通道：会把屏幕访问绑到 `agent` 授权上，还会把画面存成上传文件。
- 用 Android 无障碍服务读取屏幕文字：图像已经够用，没有必要，而且用户对这个权限的不信任是有道理的。
- `enforce`，即完全访问下也每次询问：太麻烦，已否决。
- 按会话授权的「本会话都允许」：没有通用基础设施，而且完全访问已经提供了低打扰的路径。
- 在手机上运行、直接操作手机的 agent：是另一个产品。本提案保持只读、由桌面驱动。

## Acceptance criteria

- AC1 — 配对审批把 `screen` 作为单独选项提供且默认关闭；`agent` 和 `configuration` 授权都不能截图；单独撤销 `screen` 就能停止截图，不需要取消设备配对 (verification: shared protocol, main service and renderer tests)
- AC2 — 非完全访问时，有人在场的回合每次截图前都询问，无人值守的回合被拒绝；完全访问时，有人在场的回合和定时任务都直接截图，Pi 和 Claude Code 均如此 (verification: runtime guard unit tests)
- AC3 — `phone` server 从不挂载到 ACP runtime 或普通助手对话 (verification: unit)
- AC4 — 桌面总开关关闭、没有设备在共享、没有 `screen` 授权或模型不支持图像输入时，工具返回说明原因的错误，手机收不到任何截图请求；没有设备在共享时，错误信息会让 agent 提醒用户保持屏幕常亮并重新开始共享 (verification: main unit tests)
- AC5 — 工具卡片显示模型收到的那张图，并附设备名和截图时间 (verification: renderer)
- AC6 — Cherry App 在后台、用户正在用别的 App 时，在 iOS 和 Android 上截图都能得到那个 App 的画面 (verification: device acceptance)
- AC7 — 用户停止共享或手机锁屏后，下一次截图失败，且不经用户重新开始就不会恢复 (verification: device acceptance)
- AC8 — 桌面总开关、`screen` 配对选项和手机端开始共享时都展示本 Spec 列出的隐私说明，授权卡写明设备、服务商和模型 (verification: renderer and device acceptance)
- AC9 — 不支持该功能的桌面或手机把它报告为不可用，而不是让连接失败 (verification: shared protocol tests)
- AC10 — 手机直连不上桌面时，手机告诉用户手机和桌面需要在同一网络或同一 VPN 下 (verification: device acceptance)

## Risks

- iOS 扩展是独立进程，没有 React Native 运行时，所以 Noise 通道、记录分帧和 JSON-RPC 都要在扩展里用原生代码重新实现。在 iOS 27.2.1 上内存不是瓶颈，剩余约 290 MB；更早的 iOS 版本没有测过，普遍报告广播扩展的上限在 50 MB 左右。
- 每次锁屏都会结束共享。用户让手机休眠后，截图会一直失败，直到重新开始共享；提醒能减少这种情况，但无法杜绝。
- 截图会留在 SQLite 和每一份备份里，并在后续回合重发给服务商。如实说明并不能减少暴露。
- 屏幕上的文字会成为模型输入。只读能限制注入指令在手机上造成的影响，但 agent 还有其他工具。
- 修改已发布的授权枚举和上限，需要手机端和桌面端协调发版。
- 为了写代码方便开启完全访问的用户，同时也允许了无人值守的手机截图。隐私说明必须把这一点讲明白。
