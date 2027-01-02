# Agent Note: 在后台准备识别语言

Status: implemented

[English](2026-12-29-recognition-language-preparation.md) | 中文

## Problem

在 macOS 26 及以上版本，Apple 系统语音识别需要为每种识别语言安装语音资源。此前 Cherry Studio 只有在用户打开「设置 → 语音」、展开语言下拉并点击某个「下载」项时才会安装。因此，所有语音设置都保持默认的新用户点击听写后会直接失败，因为没有任何流程为其自身语言安装过资源。

[Issue #30975](https://github.com/CherryHQ/cherry-studio/issues/30975) 提出了两点：用户点击听写时安装资源，以及在首次使用前于后台准备好资源。点击时安装由已在 `main` 上的 [PR #31088](https://github.com/CherryHQ/cherry-studio/pull/31088) 处理：听写开始时安装缺失的资源，随后录音。本记录对应后一半。

## Bounded context and domain model

- **识别目标** — 当前设置解析出的识别器和语言区域。识别器是所选模型，或自动选择挑中的模型。语言区域是所选的识别语言；设置为跟随界面时则是界面语言。
- **语言资源** — 识别器处理某个语言区域所需的、由系统管理的语音数据。
- **准备** — 为一个识别目标在后台安装一次语言资源。其标识是模型 ID 和语言区域。
- **准备状态** — `installing`，或带有原因的 `failed`。没有条目表示既没有进行中的准备，也没有失败记录。

一次请求依次经过：设置、识别目标、状态检查；只有在资源缺失且可安装时才进入一次准备，其状态显示在语音设置页。

只有 macOS 26 及以上版本的 Apple 系统语音识别声明了 `VoiceResourceOperation.InstallLocale`。FunASR Nano 和 Qwen3-ASR 是单个多语言模型，没有按语言划分的资源。Windows 系统语音识别以及 macOS 13–25 上的 Apple 系统语音识别使用由操作系统管理的语言资源。

## Ownership and boundaries

| 关注点 | 所有者 | 边界 |
| --- | --- | --- |
| 识别目标的输入 | 渲染进程中的 `VoiceService.readTranscriptionPreferenceInput` | 与听写发送的输入相同：偏好设置加上界面语言。IpcApi 路由接受任意模型和语言区域，因此遵循偏好设置（包括关闭识别）是渲染进程的责任 |
| 何时发起 | 仅挂载在主窗口的 `useRecognitionLanguagePreparation` | 只决定时机，不决定安装什么 |
| 是否安装、去重、状态 | 主进程中的 `VoiceSessionService.prepareTranscriptionLocale` | 将输入解析为受支持的模型，检查其语言资源能否安装，并对安装去重；不会将请求与已保存的偏好设置比对 |
| 安装 | Apple 适配器和[原生助手](../../../../native/system-speech/README.md)的 `install_asr_assets` | 不变；助手只在收到带有 `confirmDownload: true` 的显式请求时安装 |
| 准备状态 | `VoiceSessionService` 写入共享缓存键 `feature.voice.recognition.locale_preparations` | 仅在本次运行期间有效；渲染进程只读 |
| 显示与重试 | 语音设置中的语言行 | 读取状态；重试发送与该 hook 相同的请求 |

[统一语音执行决定](../architecture/2026-10-18-unified-voice-execution.md)规定 `VoiceSessionService` 是语音会话的唯一所有者。准备不是会话：它不产生音频、文本或播放，因此不参与会话准入。

## Invariants

- 一次请求最多准备一个语言区域，即识别目标指定的那一个。不支持的语言区域不安装任何内容，也不会用其他语言替代。
- 只有当解析出的状态为 `not_installed`、原因为 `asset_required`，并且模型声明了 `VoiceResourceOperation.InstallLocale` 时，才会开始准备。
- 识别设置为关闭时不发送请求。
- 如果没有候选识别器声明 `VoiceResourceOperation.InstallLocale`，请求会在检查状态之前结束，因此 Windows 和 Linux 不会为此启动系统识别器。
- 准备从不占用语音会话租约或活动操作，也不属于检查操作。准备进行期间，录音、转写和播放照常准入，且都不会中止它。
- 同一模型和语言区域最多只有一次安装在进行。针对同一组合的显式 `installAsset` 会等待该准备完成，而不是再启动一个助手进程；显式安装进行期间发来的请求不会启动任何操作。
- 助手仍然只在收到显式 `install_asr_assets` 请求时安装。改变的是调用方的策略：应用无需点击就会为解析出的语言区域发送该请求。

## Lifecycle, failure, and recovery

| 事件 | 结果 | 恢复 |
| --- | --- | --- |
| 资源缺失且可安装 | 状态变为 `installing`；助手在后台安装 | 无需处理 |
| 安装成功 | 移除状态条目；识别器解析为就绪 | 无需处理 |
| 安装失败，例如离线 | 状态变为带有原因的 `failed`；之后的显式安装如果也失败，会替换该原因 | 下一次触发或在设置中点击重试会重新开始；没有定时器 |
| 资源已安装、语言区域不受支持、模型未声明 `InstallLocale`，或自动选择已解析到就绪的模型 | 不安装任何内容；移除该组合的过期条目 | 无需处理 |
| 安装期间再次请求同一组合 | 请求返回 `preparing`，不启动任何操作 | 无需处理 |
| 安装期间用户开始朗读 | 朗读照常进行；安装继续 | 无需处理 |
| 安装期间用户开始听写 | PR #31088 的开始时安装会等待正在进行的准备，而不是再启动一次；随后听写开始录音 | 无需处理 |
| 安装期间应用退出 | 停止助手并等待其结束；移除状态条目 | 下次启动时再次发起 |

触发时机（均在主窗口）：新手引导状态离开 `pending`、之后的每次启动、识别模型或识别语言或界面语言发生变化、本地 ASR 模型的状态发生变化，以及 `online` 事件。每次触发都会等待三秒，新的触发会取代仍在等待的那一次。新手引导期间不触发，因为用户可能仍在那里选择界面语言。

## Falsifiable assumptions and revisit conditions

- **静默下载一种语言是可以接受的。** 维护者要求在首次使用前完成准备。如果用户反馈流量或磁盘方面的顾虑，则重新评估；退路是等到出现第一个使用语音的迹象再准备。
- **不带百分比的进度已经足够。** 助手对每个请求只返回一次响应，因此页面只显示「下载中」而没有百分比。如果安装慢到用户需要百分比，则重新评估。
- **需要准备时主窗口总是存在。** 如果经常只打开快捷助手窗口使用听写，则重新评估。
- **用户很少超出 Apple 的保留语言区域上限。** `AssetInventory.maximumReservedLocales` 限制了单个应用可保留的语言区域数量。如果切换语言导致失败，则重新评估。上限因设备而异（验证 AC1 的 Mac 上为 5 个），且助手从不释放语言区域（由 PR #31088 发现）。一次准备只保留解析出的那一个语言区域，也就是第一次听写本来就要保留的那个。

## Alternatives considered

- **只在点击时安装。** PR #31088 已实现这一点，在准备失败或被打断时仍然需要。但只靠它，第一次听写就必须等待下载。
- **在后台运行现有的基于会话的 `installAsset`。** 它会让朗读在数分钟内被拒绝，而第一次听写会中止它正在等待的安装。
- **只由主进程触发。** 「跟随界面」解析出的界面语言区域是在渲染进程中计算的。在主进程中重新计算会产生第二个解析器，可能与听写的结果不一致。
- **安装所有语言，或回退到英语。** 两者都会下载用户没有选择的语言。
- **定时重试。** 离线的机器会反复启动助手进程而毫无收益。`online` 事件和下次启动已经覆盖了恢复。

## Decision

- IpcApi 路由 `ai.transcription.asset.prepare` 的输入与 `ai.voice.transcription.resolve` 相同，返回 `ready`、`preparing` 或 `unavailable`，不等待安装完成。
- `VoiceSessionService.prepareTranscriptionLocale` 解析目标、应用上述不变量、启动安装或报告已在进行的那一次，并发布状态。它有自己的登记表和中止控制器，独立于会话、检查操作和租约。
- 共享缓存键 `feature.voice.recognition.locale_preparations` 把 `<模型 ID>:<小写语言区域>` 映射到 `{ status: 'installing' }` 或 `{ status: 'failed', reason }`。`src/shared/ai/localVoice.ts` 中的 `voiceLocalePreparationKey` 为两个进程生成该键。
- 渲染进程中的 `VoiceService.prepareTranscriptionLanguage` 用 `readTranscriptionPreferenceInput` 组装请求，识别关闭时不发送任何内容。
- `useRecognitionLanguagePreparation` 在 `MainWindowRuntime` 中运行，并在上述触发时机发送请求。
- 语音设置中的语言行在正在准备当前语言时显示「正在下载语音资源…」，失败后显示「语音资源下载失败。」和重试按钮。原因为 `locale_limit_reached` 时，语言行和手动下载都会改为说明已达上限，并提示改用已安装的语言。对应的下拉项显示「下载中…」而不是「下载」。当前语言的状态变化时，页面会刷新识别状态；任何准备的状态变化时，页面都会刷新已安装的语言，因为用户可能在准备完成前已切换到其他语言。主进程在生成语音或转写期间会拒绝这些刷新，因此页面保留同一模型上一次的语言列表，并在本窗口的语音停下后补上被拒绝的刷新。手动下载项照常可用。

不在范围内：下载百分比（需要原生助手提供进度帧）；移除不再选用的语言的资源；以及语言资源由操作系统管理的识别器。

## Compatibility and migration

没有改变任何已存储的数据。该缓存键仅在本次运行期间有效，默认值为空。现有的 `ai.transcription.asset.install` 路由和手动下载项的行为与之前相同，只是显式安装会等待同一语言区域的准备完成，而不是重复安装；显式安装成功后会清除该语言区域此前的失败记录。在 macOS 13–25、Windows 和 Linux 上没有识别器声明 `InstallLocale`，因此不会安装任何内容。

## Consequences

- **未经请求的网络和磁盘占用。** 每位语言资源缺失的 macOS 26 用户都会下载一次，即使从不使用听写。将识别设置为关闭可以避免。
- **保留语言区域上限。** 经常更换语言的用户可能达到 Apple 的上限，此后安装会失败，直到系统释放某个语言区域。手动下载本来就受此限制。
- **自动选择优先 Apple。** Apple 资源就绪后，即使用户之后下载了 FunASR Nano 或 Qwen3-ASR，自动选择仍会解析到 Apple 系统语音识别。用户需要像以前一样显式选择该模型。
- **没有百分比，只有一种原因说明。** 语言行只显示正在下载或下载失败，不显示进度。只有保留语言区域上限有专门的说明；其他原因记录在共享状态和主进程日志中。
- **点击时安装仍然需要。** 准备失败或因退出而中断后，在下一次触发之前资源仍然缺失。PR #31088 覆盖这段时间内开始的听写。

## Verification

- AC1 — 在 macOS 26 上用 `cherry-electron-dev` 启动，使用全新的用户数据目录且界面语言的资源尚未安装：新手引导结束后语言行显示下载中状态，无需打开语言下拉，识别状态变为就绪；可发现 hook 未挂载或主进程拒绝请求。
- AC2 — `pnpm test:main src/main/ai/voice/__tests__/VoiceSessionService.test.ts`（"installs the one missing language that recognition resolves to"、"installs nothing for %s"、"does not probe the recogniser for %s"）：可发现安装的是请求的而不是解析出的语言区域，为已就绪、不受支持或不可安装的目标执行安装，以及在没有可安装内容时启动系统识别器。
- AC3 — `pnpm test:main src/main/ai/voice/__tests__/VoiceSessionService.test.ts`（"leaves recording and transcription admission open and survives a recording start"）：可发现准备被登记为检查操作或会话，这会让转写返回 `busy`，并让开始录音中止准备。
- AC4 — `pnpm test:main src/main/ai/voice/__tests__/VoiceSessionService.test.ts`（"runs one installation for repeated requests and a joining explicit installation"、"does not start a second installation while an explicit one is running"、"keeps reporting a running installation once the system reports the download itself"）：可发现同一模型和语言区域启动了第二次助手安装，以及把正在进行的安装报告为不可用。
- AC5 — `pnpm test:main src/main/ai/voice/__tests__/VoiceSessionService.test.ts`（"publishes a failed preparation with its reason and installs again on the next request"、"replaces an earlier failure with the reason a later explicit installation failed for"、"forgets a failure once the language no longer needs installing"）：可发现失败没有发布、失败阻止了下一次尝试、显示过时的原因，或语言就绪后失败记录仍然保留。
- AC6 — `pnpm test:renderer src/renderer/hooks/__tests__/useRecognitionLanguagePreparation.test.ts`：可发现在新手引导期间或识别关闭时发送了请求，以及五种触发中任何一种之后没有发送请求。
- AC7 — `pnpm test:renderer src/renderer/pages/settings/VoiceSettings/__tests__/VoiceSettings.test.tsx`（"shows a background language download and refreshes the status when it finishes"、"offers a language as installed after its background download finished while another one was selected"、"keeps the language menu usable when speech blocks its refresh, and catches up once speech settles"、"shows the recognition status once speech that blocked its refresh settles"、"reports a failed background language download and retries it on request"、"names the device language limit when it stops the background download"、"names the device language limit when a chosen language cannot be added"）：可发现语言行没有显示下载或失败、把达到上限说成下载失败、重试按钮没有发送请求，下载结束后状态或下拉项没有刷新，以及因当时正在播放语音而一直不可用的语言下拉。
