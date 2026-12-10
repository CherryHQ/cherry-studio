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

连接 homeserver 前先检查 OS 安全存储。密码登录时，先检查 `GET /_matrix/client/v3/login` 是否通告 `m.login.password`，用密码一次性换取会话（`ownedSession: true`）后立即丢弃密码。粘贴的 access token 通过 `/account/whoami` 验证（`ownedSession: false`）。两种方式均使用权威 Matrix `user_id`。

主进程使用 Electron `safeStorage` 加密可复用的 access token，并将加密凭据以 `0o600` 权限原子写入 `feature.agents.channels/matrix_cred_<channelId>.enc`。读取时核对加密凭据中的 homeserver URL 和用户 ID 是否与配置一致。若 `safeStorage` 不可用或 Linux 使用 `basic_text`，则拒绝操作并报错，不创建任何凭据文件，保留已有密文。SQLite `agent_channel.config` 只允许 `homeserver_url`、`user_id` 和 `room_id`，合并 `configPatch` 后同样适用。凭据仅作为一次性登录入参经过 IPC。

同一 homeserver 和用户重新认证时，保留房间绑定和启用状态，随后重新协调运行时。任一标识变化时，原子清除旧 `room_id` 并设为 `isActive: false`。停用渠道时保留凭据。通过 `channel.delete` 删除渠道时先停止运行时，仅对自有会话作有界登出尝试。即使服务端离线或凭据文件无法解密，也要删除该文件。

### 房间绑定与资格校验

每个 Matrix 渠道只绑定一个显式 `room_id`。未绑定时没有投递目的地，且无法启用。Matrix 专属 IPC 路由为 `channel.matrix.login`、`channel.matrix.list_rooms` 和 `channel.matrix.create_room`。用户从已加入的房间中选择，或新建私有房间。主进程复核新房已加入且未加密后才返回房间，随后通过既有 `channel.update` 的 `configPatch` 绑定。房间选择器禁用加密房间，且不提供手动输入房间 ID 的入口。智能体创建向导中的草稿保持未启用，并提示用户先保存智能体再登录。

使用 `state_key === ''` 的 `m.room.encryption` 在选房、建房、启动和运行期同步时执行资格校验。对绑定的已加入房间同时检查 `state.events` 和 `timeline.events`。增量同步还检查 `rooms.leave[roomId]` 和渠道账号的 `m.room.member` 状态，以发现退房或被踢。当同步发现加密或丧失成员资格时，在派发本批事件前将房间标为不可用，清空通知目的地，停止轮询并将渠道标为断开。仅允许向仍符合资格的绑定房间发送消息，且投递目标必须匹配其 ID。此限制同时拦截智能体回复和定时通知。

### 运行时与错误呈现

沿用 `ChannelAdapter` 和 `ChannelRuntime` 的生命周期。继承默认 `checkReady()`，使启动失败进入运行时从 1 秒到 60 秒的重试策略。初始 `/sync` 检查房间资格并保存 `next_batch`，丢弃历史消息。单个可取消的增量轮询只在处理完整批次后推进内存游标。网络瞬时故障、超时、5xx 和 429 在适配器内退避，并保留上次成功的 `next_batch`。收到 401、`M_UNKNOWN_TOKEN` 或 `M_USER_DEACTIVATED` 时停止轮询并提示重新认证。系统恢复时在同一循环内刷新长轮询。断开连接时取消轮询和退避，等待循环退出。

处理绑定房间中非空白的新 `m.text` 消息，过滤自身回显、编辑和重复事件 ID。最终纯文本通过 `splitMessage(text, 16000)` 分片投递，每片重试时复用同一事务 ID 和消息体。遇到 429 时优先使用 HTTP `Retry-After`，其次使用 `retry_after_ms`，延迟最多 10 秒。输入状态提示不执行任何操作。设置弹窗通过 `role="alert"` 内联展示本地化的设置期和运行期错误。主进程错误使用静态 i18next 字面量键，渲染层展示对应的消息。

### 非目标

端到端加密（E2EE）、联邦管理、bridge 与 webhook、`r0`、SSO/OIDC、媒体与文件、富文本、流式编辑、离线补发、多房间管理、邀请管理，以及通过 LLM 工具写入凭据。

## Alternatives considered

- **引入 `matrix-js-sdk` 或 `matrix-bot-sdk`。** 首版只需少量 v3 接口，适配 SDK 的传输和存储以接入 Electron 会增加依赖和集成工作。
- **沿用其他渠道的做法，将 token 明文存入 `agent_channel.config`。** Matrix token 可以复用，存入公开渠道配置会使其通过 SQLite 和 DataApi 暴露。
- **采用报告人建议的通用 webhook 或桥接作为过渡。** 产品决定要求首版直接配置 homeserver 并支持双向收发。
- **采用报告人建议的首版只读房间监听。** 产品决定要求首版即能将回复送达房间。

## Acceptance criteria

下列验证所有者对应模块职责。证据待实现层运行所列检查后取得。

- AC1 — `Settings → Channels → Add`（及空态入口、Agent 详情/创建向导）在既有 8 个平台之后唯一展示 `Matrix`；点击后创建处于未启用态（`isActive: false`）的 Matrix 渠道并打开其配置弹窗；Agent 创建向导中的 Matrix 草稿保持未启用、不可拨开且提示先保存 Agent 再登录。（verification: 渲染层单测（`ChannelsSettings.test.tsx`、`AgentProfilePane.test.tsx`、`MatrixForm.test.tsx`）+ Electron 实机基线/候选菜单对比截图，所有者为渠道与智能体配置界面）
- AC2 — 对符合 CS API v3 的自建 homeserver，账号密码登录（`m.login.password`）与独立粘贴 access token（`/account/whoami`）均能解析出权威 Matrix `user_id`；在 OS 安全存储可用环境下，重启 Cherry Studio 后已配置渠道自动解密凭据并重连，无需再次输入密码或 token。（verification: 主进程单测（`MatrixClient.test.ts`、`MatrixCredentialStore.test.ts`）+ Electron 实机连接本地 Synapse（密码与 token 双路径 + 同 profile 重启验证），所有者为Matrix 认证与凭据存储）
- AC3 — 用户可在设置弹窗选择已加入的**未加密**房间，或新建私有房间并确认其未加密后绑定到该渠道；另一账号在绑定房间发送新文本消息后，Agent 产生且仅产生 1 条回复并送达同一房间；其他已加入房间、已加密房间、自身回显、编辑事件（`m.replace`）、`m.notice`、重复 `event_id` 与连接前历史消息均不触发 Agent 回合，且运行期一旦房间启用加密或丧失成员资格即停止投递（含定时通知）。（verification: 主进程单测（`MatrixAdapter.test.ts`、`MatrixClient.test.ts`）+ 渲染层单测（`MatrixForm.test.tsx`）+ Electron–Synapse 真实双账号双向往返与负向对照，所有者为Matrix 适配器与渠道设置界面）
- AC4 — 无效 homeserver URL（含非 loopback 的 `http://`、userinfo、缺协议等）、凭据错误/失效、homeserver 不可达/TLS 失败、不支持 CS v3/密码流、房间加密、OS 安全存储不可用，均在渠道设置弹窗内联（`role="alert"`）展示可区分、可操作的本地化错误；修正输入后可在同一渠道上重试成功。（verification: 主进程单测（`MatrixClient.test.ts`、`channel.test.ts`）+ 渲染层单测（`MatrixForm.test.tsx`）+ Electron 实机负向对照截图，所有者为Matrix 客户端、渠道 IPC 与设置界面）
- AC5 — 既有 8 种渠道（`wechat`、`feishu`、`wecom`、`dingtalk`、`qq`、`telegram`、`discord`、`slack`）的菜单顺序、已存配置解释、表单行为、QR/注册激活流程、适配器派发与消息收发零回归；Matrix 专属限制仅作用于 Matrix。（verification: 既有 8 个适配器单测全跑 + `AgentChannelService.test.ts` + `ChannelsSettings.test.tsx` + `AgentProfilePane.test.tsx`，所有者为渠道适配器、服务与设置界面）
- AC6 — 登录密码仅用于一次性换取会话并立即丢弃，绝不落盘；可复用 access token 仅经 Electron `safeStorage` 加密后原子写入 `0o600` 凭据文件；密码与 token 均不出现在 SQLite `agent_channel.config`、DataApi/IPC 响应、渠道日志、应用日志与验收附件中；`safeStorage` 不可用或 Linux `basic_text` 时 fail-closed 报错且不创建明文/新凭据文件、不破坏已有密文。（verification: 主进程单测（`MatrixCredentialStore.test.ts`、`AgentChannelService.test.ts`、`channel.test.ts`）+ 实机隔离 profile SQLite/文件权限/`rg` 秘密扫描，所有者为Matrix 凭据存储、渠道服务与 IPC）
- AC7 — 所有新增用户可见文案均通过 i18next 接入，并在 `src/main/i18n/locales/*.json`（18 文件）与 `src/renderer/i18n/locales/*.json`（18 文件）完成全语种翻译（含 `tr-tr`），无动态 main key、无冗余双目录重复、无未翻译占位符。（verification: `pnpm i18n:check` + `pnpm i18n:unused:check`（按需）+ Electron `tr-tr` 语言下 Matrix 配置弹窗实机截图，所有者为主进程与渲染层本地化）

## Risks

- 报告人所用 homeserver 的版本、反向代理配置、私有 CA、密码登录策略和默认加密策略均未知。实现阶段的 QA 使用本地 Synapse 验证受支持的流程。实际部署可由报告人或 QA 复验。
- 仅提供 `r0` 的旧 homeserver 与只支持 v3 的客户端不兼容。
- 缺少可用桌面钥匙环的 Linux 系统可能无法使用 Matrix，因为凭据存储会拒绝继续。单测覆盖确定性的 `basic_text` 拒绝行为。Linux 原生钥匙环加解密与重启验证取决于 Linux VM 是否就绪。
- 首版无法接入加密房、投递媒体或补发离线期间错过的消息。
- 打包产物体积增量和 CI 时长尚未测量，待实现完成后实测。
