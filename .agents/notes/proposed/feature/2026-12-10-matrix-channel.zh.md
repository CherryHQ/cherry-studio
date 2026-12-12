# Agent Note: 支持自建 homeserver 的 Matrix 渠道

Status: proposed

[English](2026-12-10-matrix-channel.md) | 中文

## Problem

运行自建 Matrix homeserver 的用户，包括已通过 Matrix 桥接其他网络的团队，无法在 Cherry Studio 的渠道中管理这些会话，必须同时打开另一个客户端。报告人希望「将自己的 Matrix homeserver 接入渠道」，填写其 URL，使用账号凭据或 access token 登录，然后选择或创建房间以收发消息。[Issue #27114](https://github.com/CherryHQ/cherry-studio/issues/27114)

## Proposal

新增 Matrix 作为第九种渠道，**首版支持双向文本收发**，该产品范围于 2026-12-10 的产品分诊中确定。

### 协议与传输

在主进程使用 `electron.net.fetch` 实现 Matrix Client-Server API v3 客户端，不引入 Matrix SDK。要求 `/_matrix/client/versions` 通告 `v1.1` 或更高版本，拒绝仅支持 `r0` 的服务端。接受 `https:`，仅当归一化的主机名为 `localhost`、`127.0.0.1` 或 `[::1]` 时允许 `http:`。拒绝带 userinfo、查询字符串或片段的 URL，保留有效的部署路径前缀，拒绝重定向，并使用标准 TLS 证书校验。

### 认证与凭据

连接 homeserver 前先检查 OS 安全存储。密码登录时，先检查 `GET /_matrix/client/v3/login` 是否通告 `m.login.password`，用密码一次性换取新的设备会话（`ownedSession: true`）后立即丢弃密码。使用 token 登录时（`ownedSession: false`），提示用户提供此渠道专用的设备会话，重启后也须保持专用。与其他客户端或渠道共享该会话可能导致对方漏收 `to_device` 消息。在保存粘贴的 token 或使用它进行同步之前，要求 `/account/whoami` 返回 `device_id`，并拒绝在 `POST /_matrix/client/v3/keys/query` 查询中有已发布密钥的设备。两种方式均使用权威 Matrix `user_id`。

主进程使用 Electron `safeStorage` 加密可复用的 access token，并将加密凭据以 `0o600` 权限原子写入 `feature.agents.channels/matrix_cred_<channelId>.enc`。读取时核对加密凭据中的 homeserver URL 和用户 ID 是否与配置一致。若 `safeStorage` 不可用或 Linux 使用 `basic_text`，则拒绝操作并报错，不创建任何凭据文件，保留已有密文。SQLite `agent_channel.config` 只允许 `homeserver_url`、`user_id` 和 `room_id`，合并 `configPatch` 后同样适用。凭据仅作为一次性登录入参经过 IPC。

同一 homeserver 和用户重新认证时，保留房间绑定和启用状态，随后重新协调运行时。任一标识变化时，原子清除旧 `room_id` 并设为 `isActive: false`。停用渠道时保留凭据。通过 `channel.delete` 删除渠道时先停止运行时，仅对自有会话作有界登出尝试。即使服务端离线或凭据文件无法解密，也要删除该文件。

### 房间绑定与资格校验

每个 Matrix 渠道只绑定一个显式 `room_id`。未绑定时没有投递目的地，且无法启用。Matrix 专属 IPC 路由为 `channel.matrix.login`、`channel.matrix.list_rooms` 和 `channel.matrix.create_room`。用户从已加入的房间中选择，或新建私有房间。主进程复核新房已加入且未加密后才返回房间，并在 `channel.update` 持久化前校验任何变更后的非空 `room_id`；若校验失败，则保留原有房间绑定且不触发重新协调。房间选择器禁用加密房间，且不提供手动输入房间 ID 的入口。设置时可绑定任何已加入且未加密的房间，发送权限由 homeserver 判定。智能体创建向导中的草稿保持未启用，并提示用户先保存智能体再登录。

使用 `state_key === ''` 的 `m.room.encryption` 在选房、建房、启动和运行期同步时执行资格校验。对绑定的已加入房间同时检查 `state.events` 和 `timeline.events`。增量同步还检查 `rooms.leave[roomId]` 和渠道账号的 `m.room.member` 状态，以发现退房或被踢。当同步发现加密或丧失成员资格时，在派发本批事件前将房间标为不可用，清空通知目的地，停止轮询，将渠道标为断开，并停止向该房间发起新的发送请求。适配器在出站请求发起时执行资格校验，覆盖智能体回复、定时通知、分片和重试。仅当绑定房间符合资格且投递目标匹配其 ID 时，才允许出站请求。在同步退避或系统恢复后的刷新期间，拒绝所有出站尝试，直到一次成功的同步确认绑定房间符合资格。

### 运行时与错误呈现

沿用 `ChannelAdapter` 和 `ChannelRuntime` 的生命周期。继承默认 `checkReady()`，使启动失败进入运行时从 1 秒到 60 秒的重试策略。启动、重连和系统恢复时应用房间状态并建立 `next_batch` 游标，不派发该基线同步的时间线事件。单个可取消的增量轮询只在处理完整批次后推进内存游标。若符合资格的绑定房间在实时增量轮询中返回 `timeline.limited: true` 并带有 `prev_batch`，则通过 `GET /_matrix/client/v3/rooms/{roomId}/messages`（`dir=b`）从 `prev_batch` 向上一个 `next_batch` 反向分页，最多到固定上限，并按时间顺序将补回和轮询返回的事件各派发一次。遇到瞬时故障时保留游标。达到上限时，警告较早的事件已跳过，并在派发后推进游标。网络瞬时故障、超时、5xx 和 429 在适配器内退避，并保留上次成功的 `next_batch`。收到 401、`M_UNKNOWN_TOKEN` 或 `M_USER_DEACTIVATED` 时停止轮询并提示重新认证。系统恢复时通过基线同步刷新轮询循环。断开连接时取消轮询和退避，等待循环退出。

对绑定房间中用于实时派发的事件，在消息与斜杠命令派发前静默过滤自身回显、编辑、线程回复（`m.thread`）、`m.notice` 和重复事件 ID，同时保留普通 `m.in_reply_to` 回复，按时间顺序通过既有的 `ChannelRuntime` 和 `ChannelMessageHandler` 流程逐个发出符合资格、非空白且互不重复的 `m.text` 事件，保留共享的按发送者防抖批处理。最终纯文本输出按分片发送，不改动共享的 `splitMessage`，每片完整序列化后的 `content` 以 UTF-8 编码最多 32 KiB，为 homeserver 添加的事件元数据留出空间。重试时复用该分片的事务 ID 和消息体。收到 `429` 时，遵循有效的 `Retry-After`，否则回退到 `retry_after_ms`，仅对本地计算的退避时长设上限，且等待可取消。出站发送收到 HTTP `403`（`M_FORBIDDEN`）时，将其视为不可重试的房间权限错误，与认证失败和瞬时错误分别处理，并显示本地化的权限错误。输入状态提示不执行任何操作。设置弹窗通过 `role="alert"` 内联展示本地化的设置期和运行期错误。主进程错误使用静态 i18next 字面量键，渲染层展示对应的消息。

### 非目标

端到端加密（E2EE）、联邦管理、bridge 与 webhook、`r0`、SSO/OIDC、媒体与文件、富文本、流式编辑、线程回复、离线补发、多房间管理、邀请管理，以及通过 LLM 工具写入凭据。

## Alternatives considered

- **引入 `matrix-js-sdk` 或 `matrix-bot-sdk`。** 首版只需少量 v3 接口，适配 SDK 的传输和存储以接入 Electron 会增加依赖和集成工作。
- **沿用其他渠道的做法，将 token 明文存入 `agent_channel.config`。** Matrix token 可以复用，存入公开渠道配置会使其通过 SQLite 和 DataApi 暴露。
- **采用报告人建议的通用 webhook 或桥接作为过渡。** 产品决定要求首版直接配置 homeserver 并支持双向收发。
- **采用报告人建议的首版只读房间监听。** 产品决定要求首版即能将回复送达房间。

## Acceptance criteria

下列验证所有者对应模块职责。证据待实现层运行所列检查后取得。

- AC1 — `Settings → Channels → Add`（及空态入口、Agent 详情/创建向导）在既有 8 个平台之后唯一展示 `Matrix`；点击后创建处于未启用态（`isActive: false`）的 Matrix 渠道并打开其配置弹窗；Agent 创建向导中的 Matrix 草稿保持未启用、不可拨开且提示先保存 Agent 再登录。（verification: 渲染层单测（`ChannelsSettings.test.tsx`、`AgentProfilePane.test.tsx`、`MatrixForm.test.tsx`）+ Electron 实机基线/候选菜单对比截图，所有者为渠道与智能体配置界面）
- AC2 — 在符合 CS API v3 的自建 homeserver 上，密码登录（`m.login.password`，创建新的设备会话）和使用用户提供的渠道专用设备会话进行 token 登录（`/account/whoami` 返回 `device_id`，且该设备在 `POST /_matrix/client/v3/keys/query` 查询中没有已发布的密钥）均能解析出权威 Matrix `user_id`。OS 安全存储可用时，重启 Cherry Studio 后已配置的渠道自动解密凭据并重连，无需再次输入密码或 token。 (verification: 主进程单测（`MatrixClient.test.ts`、`MatrixCredentialStore.test.ts`）覆盖缺少 `device_id` 和设备已发布密钥时的拒绝行为，加上 Electron 实机连接本地 Synapse，验证密码与专用 token 两条路径及使用同一 profile 重启，所有者为 Matrix 认证与凭据存储)
- AC3 — 用户可在设置弹窗选择已加入的**未加密**房间，或新建私有房间并确认其未加密后绑定到该渠道；切换到未通过实时加入或加密校验的房间时返回本地化错误、保留原有绑定且不触发重新协调。适配器按时间顺序发出为实时派发而补回或由轮询返回的、符合资格且互不重复的事件。遇到受限的实时轮询时，从 `prev_batch` 向上一个 `next_batch` 反向分页，最多到固定上限，再推进 `next_batch`。启动、重连和系统恢复时丢弃基线同步的时间线。另一账号单独发送一条文本消息时，绑定房间收到一条回复。每片完整序列化后的 `content` 以 UTF-8 编码最多 32 KiB，重试时复用该分片的事务 ID 和消息体。同一房间、同一同步批次中来自同一发送者的两条消息经 `ChannelMessageHandler` 防抖批处理，按顺序在一个回合内送达智能体。其他已加入房间、加密房间、自身回显、编辑事件（`m.replace`）、线程回复（`m.thread`，在消息与斜杠命令派发前静默排除，同时保留普通 `m.in_reply_to` 回复）、`m.notice`、重复的 `event_id` 值，以及连接前或系统恢复时的基线时间线均不触发智能体回合。一旦同步发现房间加密或丧失成员资格，就不再向该房间发起新的发送请求，包括定时通知。同步退避或系统恢复后的刷新期间，拒绝所有出站尝试，直到一次成功的同步确认绑定房间符合资格。 (verification: 主进程单测（`MatrixAdapter.test.ts`、`MatrixClient.test.ts`、`channel.test.ts` 和既有的 `ChannelMessageHandler.test.ts`）覆盖失效选房拒绝并保留原绑定、消息与命令双路径静默排除 `m.thread` 及普通 `m.in_reply_to` 对照、同一同步批次中两个符合资格的事件 ID 按顺序到达处理器、实时缺口的有界恢复与超过上限时的警告、启动和系统恢复时丢弃基线时间线、同步状态过期时拒绝发送、含转义字符的文本分片序列化后小于 32 KiB 且解码拼接后还原原文，以及`429` `Retry-After` 跨 60 秒与 30 天等待无提前重试，加上渲染层单测 `MatrixForm.test.tsx` 和 Electron–Synapse 真实双账号双向往返与负向对照，所有者为 Matrix 适配器、渠道 IPC 与渠道设置界面)
- AC4 — 无效 homeserver URL（含非 loopback 的 `http://`、带 userinfo 或缺少协议方案）、凭据错误或失效、粘贴的 token 缺少 `device_id` 或属于已发布密钥的设备、homeserver 不可达或 TLS 失败、不支持 CS v3 或密码登录流程、房间加密、缺少房间发送权限（`403` `M_FORBIDDEN`），以及 OS 安全存储不可用，均在渠道设置弹窗内联展示可区分、可操作的本地化错误（`role="alert"`）。修正输入、授予发送权限或绑定可发送消息的房间后，用户可在同一渠道上成功重试或发送。 (verification: 主进程单测（`MatrixClient.test.ts`、`MatrixAdapter.test.ts` 和 `channel.test.ts`）、渲染层单测 `MatrixForm.test.tsx`，以及 Electron 实机负向对照截图，所有者为 Matrix 客户端、适配器、渠道 IPC 与设置界面)
- AC5 — 既有 8 种渠道（`wechat`、`feishu`、`wecom`、`dingtalk`、`qq`、`telegram`、`discord`、`slack`）的菜单顺序、已存配置解释、表单行为、QR/注册激活流程、适配器派发与消息收发零回归；Matrix 专属限制仅作用于 Matrix。（verification: 既有 8 个适配器单测全跑 + `AgentChannelService.test.ts` + `ChannelsSettings.test.tsx` + `AgentProfilePane.test.tsx`，所有者为渠道适配器、服务与设置界面）
- AC6 — 登录密码仅用于一次性换取会话并立即丢弃，绝不落盘；可复用 access token 仅经 Electron `safeStorage` 加密后原子写入 `0o600` 凭据文件；密码与 token 均不出现在 SQLite `agent_channel.config`、DataApi/IPC 响应、渠道日志、应用日志与验收附件中；`safeStorage` 不可用或 Linux `basic_text` 时 fail-closed 报错且不创建明文/新凭据文件、不破坏已有密文。（verification: 主进程单测（`MatrixCredentialStore.test.ts`、`AgentChannelService.test.ts`、`channel.test.ts`）+ 实机隔离 profile SQLite/文件权限/`rg` 秘密扫描，所有者为Matrix 凭据存储、渠道服务与 IPC）
- AC7 — 所有新增用户可见文案均通过 i18next 接入，并在 `src/main/i18n/locales/*.json`（18 文件）与 `src/renderer/i18n/locales/*.json`（18 文件）完成全语种翻译（含 `tr-tr`），无动态 main key、无冗余双目录重复、无未翻译占位符。（verification: `pnpm i18n:check` + `pnpm i18n:unused:check`（按需）+ Electron `tr-tr` 语言下 Matrix 配置弹窗实机截图，所有者为主进程与渲染层本地化）

## Risks

- 报告人所用 homeserver 的版本、反向代理配置、私有 CA、密码登录策略和默认加密策略均未知。实现阶段的 QA 使用本地 Synapse 验证受支持的流程。实际部署可由报告人或 QA 复验。
- 仅提供 `r0` 的旧 homeserver 与只支持 v3 的客户端不兼容。
- 缺少可用桌面钥匙环的 Linux 系统可能无法使用 Matrix，因为凭据存储会拒绝继续。单测覆盖确定性的 `basic_text` 拒绝行为。Linux 原生钥匙环加解密与重启验证取决于 Linux VM 是否就绪。
- 首版无法接入加密房、投递媒体或补发离线期间错过的消息。
- 打包产物体积增量和 CI 时长尚未测量，待实现完成后实测。
- 明文发送与房间加密状态变更同时发生时，homeserver 可能接受该发送请求。设备密钥查询结果为空也无法证明粘贴的 token 所属设备会话未被其他客户端或渠道使用，因此用户仍须避免共享非 E2EE 设备。
