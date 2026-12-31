# Agent Note: 在后台准备识别语言

Status: proposed

[English](2026-12-29-recognition-language-preparation.md) | 中文

## Problem

在 macOS 26 及以上版本，Apple 系统语音识别需要为每种识别语言安装语音资源。在 `main` 上，Cherry Studio 只有在用户打开「设置 → 语音」、展开语言下拉并点击某个「下载」项时才会安装。因此，所有语音设置都保持默认的新用户点击听写后会直接失败，因为没有任何流程为其自身语言安装过资源。

[Issue #30975](https://github.com/CherryHQ/cherry-studio/issues/30975) 提出了两点：用户点击听写时安装资源，以及在首次使用前于后台准备好资源。点击时安装由 [PR #31088](https://github.com/CherryHQ/cherry-studio/pull/31088) 处理：听写开始时安装缺失的资源，随后录音。有了它，第一次听写不再失败，但需要等待下载。本 Spec 负责后一半，用来消除这段等待。

## Current behavior and evidence

- 在基线分支上，`voiceService.installTranscriptionAsset` 有两个调用方：`VoiceSettings.tsx` 中的语言下拉，以及听写开始时发现资源缺失的 `DictationService`（PR #31088）。启动、新手引导和模型下载流程都不会调用它。
- `VoiceSessionService.installAsset` 以语音会话的形式执行安装。安装期间朗读会被拒绝并返回 `busy`，而开始录音会关闭该会话并中止安装。
- 只有 macOS 26 及以上版本的 Apple 系统语音识别声明了 `VoiceResourceOperation.InstallLocale`。FunASR Nano 和 Qwen3-ASR 是单个多语言模型，没有按语言划分的资源。Windows 系统语音识别以及 macOS 13–25 上的 Apple 系统语音识别使用由操作系统管理的语言资源。
- [原生助手](../../../../native/system-speech/README.md)只在收到带有 `confirmDownload: true` 的显式 `install_asr_assets` 请求时安装资源。`capabilities` 和 `transcribe` 从不安装。
- 界面语言区域在渲染进程中解析（`VoiceService.readTranscriptionPreferenceInput`），主进程在每次请求中接收它。

## Bounded context and domain model

- **识别目标** — 当前设置解析出的识别器和语言区域。识别器是所选模型，或自动选择挑中的模型。语言区域是所选的识别语言；设置为跟随界面时则是界面语言。
- **语言资源** — 识别器处理某个语言区域所需的、由系统管理的语音数据。
- **准备** — 为一个识别目标在后台安装一次语言资源。其标识是模型 ID 和语言区域。
- **准备状态** — `installing`，或带有原因的 `failed`。没有条目表示既没有进行中的准备，也没有失败记录。

一次请求依次经过：设置、识别目标、状态检查；只有在资源缺失且可安装时才进入一次准备，其状态显示在语音设置页。

## Ownership and boundaries

| 关注点 | 所有者 | 边界 |
| --- | --- | --- |
| 识别目标的输入 | 渲染进程中的 `VoiceService.readTranscriptionPreferenceInput` | 与听写发送的输入相同：偏好设置加上界面语言。IpcApi 路由接受任意模型和语言区域，因此遵循偏好设置（包括关闭识别）是渲染进程的责任 |
| 何时发起 | 仅挂载在主窗口的 `useRecognitionLanguagePreparation` | 只决定时机，不决定安装什么 |
| 是否安装、去重、状态 | 主进程中的 `VoiceSessionService.prepareTranscriptionLocale` | 将输入解析为受支持的模型，检查其语言资源能否安装，并对安装去重；不会将请求与已保存的偏好设置比对 |
| 安装 | Apple 适配器和原生助手的 `install_asr_assets` | 不变 |
| 准备状态 | `VoiceSessionService` 写入共享缓存键 `feature.voice.recognition.locale_preparations` | 仅在本次运行期间有效；渲染进程只读 |
| 显示与重试 | 语音设置中的语言行 | 读取状态；重试发送与该 hook 相同的请求 |

[统一语音执行决定](../../implemented/architecture/2026-10-18-unified-voice-execution.md)规定 `VoiceSessionService` 是语音会话的唯一所有者。准备不是会话：它不产生音频、文本或播放，因此不参与会话准入。

## Invariants

- 一次请求最多准备一个语言区域，即识别目标指定的那一个。不支持的语言区域不安装任何内容，也不会用其他语言替代。
- 只有当解析出的状态为 `not_installed`、原因为 `asset_required`，并且模型声明了 `VoiceResourceOperation.InstallLocale` 时，才会开始准备。
- 识别设置为关闭时不发送请求。
- 准备从不占用语音会话租约或活动操作。准备进行期间，录音、转写和播放照常准入，且都不会中止它。
- 同一模型和语言区域最多只有一次安装在进行。针对同一组合的显式 `installAsset` 会等待该准备完成，而不是再启动一个助手进程。
- 助手仍然只在收到显式 `install_asr_assets` 请求时安装。改变的是调用方的策略：应用现在无需点击就会为解析出的语言区域发送该请求。

## Lifecycle, failure, and recovery

| 事件 | 结果 | 恢复 |
| --- | --- | --- |
| 资源缺失且可安装 | 状态变为 `installing`；助手在后台安装 | 无需处理 |
| 安装成功 | 移除状态条目；识别器解析为就绪 | 无需处理 |
| 安装失败，例如离线 | 状态变为带有原因的 `failed` | 下一次触发或在设置中点击重试会重新开始；没有定时器 |
| 资源已安装、语言区域不受支持、模型未声明 `InstallLocale`，或自动选择已解析到就绪的模型 | 不安装任何内容；移除该组合的过期条目 | 无需处理 |
| 安装期间再次请求同一组合 | 请求返回 `preparing`，不启动任何操作 | 无需处理 |
| 安装期间用户开始朗读 | 朗读照常进行；安装继续 | 无需处理 |
| 安装期间用户开始听写 | PR #31088 的开始时安装会等待正在进行的准备，而不是再启动一次；随后听写开始录音 | 无需处理 |
| 安装期间应用退出 | 停止助手并等待其结束 | 下次启动时再次发起 |

触发时机（均在主窗口）：新手引导完成后的第一个空闲时刻、之后的每次启动、识别模型或识别语言或界面语言发生变化、本地 ASR 模型的状态发生变化，以及网络恢复在线。新手引导期间不触发，因为用户可能仍在那里选择界面语言。

## Falsifiable assumptions and revisit conditions

- **静默下载一种语言是可以接受的。** 维护者要求在首次使用前完成准备。如果用户反馈流量或磁盘方面的顾虑，则重新评估；退路是等到出现第一个使用语音的迹象再准备。
- **不带百分比的进度已经足够。** 助手对每个请求只返回一次响应，因此页面只显示「下载中」而没有百分比。如果安装慢到用户需要百分比，则重新评估。
- **需要准备时主窗口总是存在。** 如果经常只打开快捷助手窗口使用听写，则重新评估。
- **用户很少超出 Apple 的保留语言区域上限。** `AssetInventory.maximumReservedLocales` 限制了单个应用可保留的语言区域数量。如果切换语言导致失败，则重新评估。上限取决于设备（在验证 PR #31088 的 Mac 上为 5 个），且助手从不释放语言区域。一次准备只保留解析出的那一个语言区域，也就是第一次听写本来就要保留的那个。

## Alternatives considered

- **只在点击时安装。** PR #31088 已实现这一点，在准备失败或被打断时仍然需要。但只靠它，第一次听写就必须等待下载。
- **在后台运行现有的基于会话的 `installAsset`。** 它会让朗读在数分钟内被拒绝，而第一次听写会中止它正在等待的安装。
- **只由主进程触发。** 「跟随界面」解析出的界面语言区域是在渲染进程中计算的。在主进程中重新计算会产生第二个解析器，可能与听写的结果不一致。
- **安装所有语言，或回退到英语。** 两者都会下载用户没有选择的语言。
- **定时重试。** 离线的机器会反复启动助手进程而毫无收益。`online` 事件和下次启动已经覆盖了恢复。

## Proposal

- 新增 IpcApi 路由 `ai.transcription.asset.prepare`。其输入与 `ai.voice.transcription.resolve` 相同，返回 `ready`、`preparing` 或 `unavailable`，不等待安装完成。
- `VoiceSessionService.prepareTranscriptionLocale` 解析目标、应用上述不变量、启动或加入安装，并发布状态。
- `useRecognitionLanguagePreparation` 在主窗口中运行，并在上述触发时机发送请求。
- 语音设置中的语言行显示该语言正在下载，或下载失败并提供重试按钮。对应的下拉项显示「下载中」而不是「下载」。手动下载项照常可用。

不在范围内：下载百分比（需要原生助手提供进度帧）；移除不再选用的语言的资源；以及语言资源由操作系统管理的识别器。

## Compatibility and migration

不改变任何已存储的数据。新的缓存键仅在本次运行期间有效，默认值为空。现有的 `ai.transcription.asset.install` 路由和手动下载项的行为与之前相同，只是显式安装会等待同一语言区域的准备完成，而不是重复安装。在 macOS 13–25、Windows 和 Linux 上没有识别器声明 `InstallLocale`，因此不会安装任何内容。

## Acceptance criteria

- AC1 — 在 macOS 26 及以上版本，语音设置保持默认且界面语言的资源缺失时，新手引导结束后无需用户打开语言下拉，资源即完成安装 (verification: Electron)
- AC2 — 一次请求只安装解析出的语言区域；当资源已就绪、语言区域不受支持、模型未声明 `InstallLocale`，或自动选择已解析到就绪的模型时，不安装任何内容 (verification: unit)
- AC3 — 准备进行期间可以开始录音，且准备不会被中止 (verification: unit)
- AC4 — 针对同一模型和语言区域的重复请求以及显式安装只运行一次安装 (verification: unit)
- AC5 — 准备失败时发布带有原因的 `failed`，下一次请求会启动新的安装 (verification: unit)
- AC6 — 该 hook 在新手引导完成后发送请求，并在识别模型、识别语言、界面语言或本地 ASR 模型状态变化以及网络恢复时再次发送；在新手引导期间或识别关闭时不发送 (verification: renderer)
- AC7 — 语音设置中的语言行在准备期间显示下载中状态，在失败后显示失败信息和可用的重试 (verification: renderer)

## Risks

- **未经请求的网络和磁盘占用。** 每位语言资源缺失的 macOS 26 用户都会下载一次，即使从不使用听写。将识别设置为关闭可以避免。
- **保留语言区域上限。** 经常更换语言的用户可能达到 Apple 的上限，此后安装会失败，直到系统释放某个语言区域。手动下载本来就受此限制。
- **自动选择优先 Apple。** Apple 资源就绪后，即使用户之后下载了 FunASR Nano 或 Qwen3-ASR，自动选择仍会解析到 Apple 系统语音识别。用户需要像现在一样显式选择该模型。
- **叠在 PR #31088 之上。** 本改动基于该分支：需要其中让助手接受「资源已在磁盘上」的修复，且那里的开始时安装会加入正在进行的准备。该 PR 合并后需要 rebase 到 `main`。
