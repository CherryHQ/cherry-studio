# Agent Note: 基于统一服务商的云端语音与全双工 Realtime 方案

Status: proposed

[English](2026-12-10-cloud-voice-and-realtime.md) | 中文

## 问题

Cherry Studio 本地的语音链路（`VoiceSessionService`、`VoiceStream`、`PcmPlayback`、`PcmCapture`）已支持离线朗读与听写，但尚不支持云端 Batch STT、流式云端 TTS 以及原生全双工 Realtime 对话（#15578、#21662）。同时，`src/main/ai/provider/listModels.ts` 当前过滤了 OpenAI、Gemini 等服务商下的音频、TTS、Whisper 与 Realtime 模型；移动端也面临复用同一套云端语音协议适配器的需求，避免双端重复造轮子。

如果单独在语音模块维护一套平行的服务商凭证体系，或在桌面端与移动端各自维护一份协议代码，将割裂配置体验并增加长期维护成本。

## 提案

### 基于现有服务商直接拉取模型并复用凭证

直接复用桌面端现有的 `Provider` 与 `Model` 体系，不新增平行的语音服务商配置入口或独立凭证库：

- 在 `packages/provider-registry` 与 `src/shared/data/types/model.ts` 中补充 `MODEL_CAPABILITY.REALTIME`。
- 放开 `listModels.ts` 对现有服务商（`openai`、`gemini`、`minimax`、`minimax-global` 及 OpenAI 兼容服务商）中云端 STT（`AUDIO_TRANSCRIPT`）、TTS（`AUDIO_GENERATION`）和 Realtime（`REALTIME`）模型的拉取与分类，同时保持 `isNonChatModel` / `isGatewayRoutableModel` 守卫，确保语音与实时模型不会混入普通对话选框或 API 网关路由。
- 在现有服务商体系内补充专用服务商预设（`elevenlabs`、`volcengine-speech`），使用户在同一个服务商界面完成密钥、地址和模型管理。
- 长效 API Key 始终留在 Main 进程，仅通过现有 `providerService` 读取。

### 共享包 `@cherrystudio/voice-runtime`

在桌面端 Monorepo 中落地 `packages/voice-runtime`（`@cherrystudio/voice-runtime`），并通过 `.github/workflows/release-packages.yml` 与 Changesets 发布到 npm 供移动端复用：

- 保持零运行时依赖（禁止引入 `react`、`electron`、`node:*`、`Buffer`、`process`，由 `check:boundaries` 强制校验）。
- 使用 `tsdown` 构建 4 个精简导出入口：`./contracts`、`./catalog`、`./discovery`、`./adapters`。
- 收敛支持 6 个精选厂商协议（`openai`、`gemini`、`volcengine`、`minimax`、`elevenlabs`、`openai-compatible`），覆盖 Batch STT、流式/批量 TTS 与纯音频原生全双工 S2S Realtime（OpenAI GA Realtime、Gemini Live、豆包 Realtime）。

### 接入现有语音基础设施与全双工架构（#15578、#21662）

主进程复用现有服务，渲染进程由 `RealtimeVoiceService` 管理当前通话生命周期。

- 将云端 Batch STT 与流式/批量 TTS 接入 `src/main/ai/voice/execution.ts`，直接复用 `VoiceSessionService`、`VoiceStream`、`PcmPlayback` 与 `AutoReadService`。
- 为 `VoiceSessionService` 增加互斥的 `realtime` 会话租约，与录音/朗读互斥，并在结束、窗口关闭或电源休眠时完整清理。
- OpenAI Realtime 在 Main 申请短效 `client_secret` 后交由 Renderer `RTCPeerConnection` 直连（失败自动降级至 Main WebSocket PCM 代理）；Gemini Live 与豆包 Realtime 由 Main 代理 WebSocket，通过现有 `PcmCapture` 采集上行 PCM，并将解码后的下行 PCM 经 `ai.voice.realtime_event` 流式送回渲染进程的 `RealtimeAudioOutput` 播放。
- 鉴于旧版 Chat 即将收敛至 `pi-durable`，Realtime 统一并仅挂载于 `AgentComposer`（`agent-session:<sessionId>`），采用前台语音 + 后台执行「双脑解耦」（不保留旧版 Chat 入口与 `messageService.create` `<details>` 写库路径；摄像头/屏幕流与 #15578 中非实时聊天的 `AudioBlock` 渲染不纳入本组 Stack 范围）：
  - 前台语音直接回答日常问题。仅在需要执行任务且协议支持工具时，模型才可通过 `submit_work`（`follow-up` / `steer`）委派给后台智能体，用 `get_work_status` / `stop_work` 查询或停止。任务经 `AiStreamManager` 进入原会话，`onTurnTerminal` 通知执行结果，挂断不取消任务。

### 转写、上下文与资源边界

- WebSocket（主进程代理）由主进程确认轮次；WebRTC（渲染进程直连）由渲染进程按稳定标识和顺序增量同步（超过 20,000 字符的单轮按序分片传输而不截断）。已确认轮次以带 `voiceTurn` 元数据的消息增量写入时间线，并由开始/结束 `data-voice-session` 分隔条框定，不保存原始音频；挂断时仅补写未落库轮次并追加结束分隔条，避免重复写入。
- 语音轮次与通话分隔条严格不进入 `pi-durable` 模型上下文：`sessionHistory.ts` 在拼装智能体历史前按 `isVoiceOnlyMessageParts` 抽离纯语音消息，`AgentSessionMessageService` 也将其作为不绑定原生上下文的纯时间线参考消息入库。`AgentSessionRuntimeService` 按通话绑定时选中的分支与 `expectedContextId` 校验写入，`/clear` 或切换分支后跳过过期记录；挂断立即释放媒体租约，失败时最多保留最近五份待重试归档并保证幂等不重插。
- 打开模型管理抽屉只发现模型，新增时才应用语音分类。`VoiceSettings` 按模型维度的 `realtimeCapabilities` 展示语言、语音活动检测灵敏度和降噪选项，隐藏选项保留偏好值。主进程在读取密钥前校验短效令牌地址，只允许 HTTPS 或本机回环 HTTP。

## 已考虑的替代方案

- 在 设置 -> 语音 中另建语音服务商凭证页面会与现有模型服务商重复配置且无法直接使用已有拉模型能力；改为直接复用现有服务商体系。
- 在桌面端与移动端分别维护语音适配器会导致协议分叉；改为由桌面端通过现有 npm 流水线统一发布 `@cherrystudio/voice-runtime`。
- 使用流式 STT + LLM + 流式 TTS 级联作为全双工模式延迟更高且打断状态脆弱；统一采用原生端到端 S2S。若在语音回合内阻塞调用孤立的文本子智能体或挂断时直接强写 `agent_session_message`，会破坏 `pi-durable` 轮次权威并导致重启恢复不一致；因此改为基于 `AiStreamManager` 与 `AgentSessionRuntimeService` 的非阻塞异步 `submit_work` / `get_work_status` / `stop_work` 原语。

## 验收标准

- AC1 — `@cherrystudio/voice-runtime` 使用 `tsdown` 构建成功，导出 `./contracts`、`./catalog`、`./discovery` 与 `./adapters`，并通过单元测试、零运行时依赖边界检查与 Changesets 校验 (verification: unit)
- AC2 — 现有桌面端服务商（`openai`、`gemini`、`minimax`、`minimax-global`、`elevenlabs`、`volcengine-speech` 与 OpenAI 兼容服务商）可正常拉取并分类 `AUDIO_TRANSCRIPT`、`AUDIO_GENERATION` 与 `REALTIME` 模型，且不进入普通对话选框或 API 网关 (verification: unit)
- AC3 — 云端 Batch STT 与流式/批量 TTS 通过 `VoiceSessionService`、`execution.ts`、`VoiceStream` 与 `PcmPlayback` 链路执行，并由 Main 持有服务商凭证 (verification: unit | Electron)
- AC4 — `VoiceSettings` 按能力直接从本地及已启用服务商模型中选择听写、朗读（含音色拉取与试听）与 Realtime 通话模型，不再单独维护语音服务商凭证页 (verification: renderer)
- AC5 — `VoiceSessionService` 强制执行 `realtime` 会话租约互斥，并在停止、窗口关闭与系统休眠中断时完成连接与资源清理 (verification: unit)
- AC6 — 原生 S2S Realtime 支持 OpenAI WebRTC（Main 签发短效令牌并支持 WebSocket 降级）以及 Gemini Live / 豆包 Realtime（Main WebSocket 代理），支持打断清队列、通话中文本插话，并在供应商支持工具时为 `agent-session:<sessionId>` 会话提供非阻塞异步 `submit_work`（`follow-up`/`steer`）、`get_work_status`、`stop_work` 工具调用及 `onTurnTerminal` 实时状态推送 (verification: unit | Electron)
- AC7 — 正常或异常挂断后，原会话在同一分支上以消息流内联方式保留语音轮次与开始/结束分隔条，不保存原始音频；纯语音消息与通话分隔条在投递给 `pi-durable` 前经 `sessionHistory.ts` 抽离，不污染后台智能体上下文。切换上下文后跳过旧通话，失败可幂等重试 (verification: unit | Electron)
- AC8 — 桌面端在 `AgentComposer` 呈现对齐 Codex 的双脑交互：实时语音轮次直接内联进入消息列表，底部保留可用的文字输入框及内联扬声器/静音/挂断按钮，输入框上方渲染扁平 WebGL 蓝天白云声场圆球（含连接加载弧、语音响应动态与点击打断）。保留麦克风权限引导、全局静音快捷键、断线重连，以及离开会话或进入多选时可拖拽的全局悬浮球接管控制。后台任务通过按需 `submit_work` 留在智能体时间线，通话起止由时间线分隔条标示 (verification: renderer | Electron)

## 风险

在 `listModels.ts` 中放开音频与实时模型后，若个别消费者未检查 `isNonChatModel` 或 `endpointImpliedCapability`，可能影响对话模型列表或 API 网关选型。OpenAI WebRTC 短效令牌、跨 macOS/Windows/Linux 的麦克风权限以及真实设备硬件回声消除均需在 Electron 实机环境补齐运行验证。摄像头与屏幕流传输（如后续需要应复用现有 `ScreenshotOverlayService` / `ComputerUseService`）以及 #15578 中的非实时聊天 `AudioBlock` 渲染均不在本组 Stack 范围内，后续单独评估拆出。

## 证据

- **AC1** — voice-runtime 包通过单元测试、依赖边界检查和以 `voice/spec` 为基线的 Changesets 校验。现有 `dist` 产物的四个公开入口均可导入。
- **AC2–AC3** — 主进程单元测试覆盖模型拉取、API 网关排除规则、基于提供商的云端语音识别和合成选型以及语音执行链路。模型选择器和提供商模型列表的渲染测试覆盖受影响的展示入口。
- **AC4** — 两套 `VoiceSettings` 渲染测试覆盖提供商的语音模型设置，包括实时通话选项。
- **AC5–AC7** — 主进程语音会话、`pi-durable` 运行时及实时对话测试覆盖租约、资源释放、传输连接、`agent-session:<sessionId>` 校验（拒绝旧版 UUID 与子线程）、双脑控制桥接（`submit_work` / `get_work_status` / `stop_work` 与 `onTurnTerminal` 状态推送）、增量内联入库（`recordVoiceTurn` / `recordVoiceSessionMarker`，挂断不重复写已落库轮次）、分支/上下文过期跳过，以及 `sessionHistory.ts` 将纯语音轮次排除在 `pi-durable` 历史之外。渲染进程控制器测试覆盖 WebRTC 协商、WebSocket 降级、断线重连、打断播放、文本插话、音频电平采集、麦克风异常恢复、工作状态广播与 WebRTC 增量同步。
- **AC8** — 渲染测试覆盖 `AgentComposer` 内联语音控制、`RealtimeVoiceDock` 圆球/权限/错误态、`RealtimeVoiceFloatingPill` 接管与返回会话、`useRealtimeVoiceMessages` 实时消息投影与去重、`VoiceSessionMarker` 分隔条、全局静音快捷键及 `SubWindowApp` 独立窗口控制。macOS Electron 实机已完成 OpenAI Realtime、Gemini Live、豆包 Realtime 及内置/蓝牙麦克风验证。

Windows/Linux 平台权限弹窗与实机回声消除仍待后续验证。共享包已在本地重新构建并通过边界检查与单元测试。
