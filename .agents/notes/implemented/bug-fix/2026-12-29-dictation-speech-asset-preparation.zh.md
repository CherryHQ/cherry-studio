# Agent Note: 开始听写时自动准备缺失的语音资源

Status: implemented

[English](2026-12-29-dictation-speech-asset-preparation.md) | 中文

## Problem

在 macOS 上，自动选择的识别模型会落到 Apple 系统语音识别，它需要按语言安装语音资源。资源缺失时，`DictationService` 先占用录音会话，随后从 `resolveTranscriptionPreferences` 收到 `asset_required` 并失败。`DictationControls`（翻译页和笔记页）只显示笼统的「转写失败」和「打开语音设置」，而下载入口藏在设置的语言下拉里（[#30975](https://github.com/CherryHQ/cherry-studio/issues/30975)）。一个可以恢复的准备状态，看起来像听写坏了。

原生 helper 在无需下载时也会让安装失败。当某个语言的资源已经在磁盘上、只缺本应用的语言保留名额时（例如已安装 `zh-CN` 时的 `zh-TW`），macOS 不返回安装请求。`AppleAsr.installAssets` 把这种情况报告为 `asset_installation_failed`。

## Decision

用户点击听写就是在请求语音输入，所以这次请求所需的资源也由它来安装。

- `VoiceService.findInstallableTranscriptionAsset` 解析当前选择，仅当状态原因为 `asset_required` 且模型声明了 `VoiceResourceOperation.InstallLocale` 时，返回要安装的模型和语言。当前选择已不再缺任何资源时（例如原本就在进行的下载刚好完成），它返回 `'ready'`；听写随即重新占用一次，不再安装。
- `DictationService.admit` 每次运行只处理一次 `asset_required`：丢弃已占用的录音会话，通过现有的 `ai.transcription.asset.install` 路由以 `source: 'dictation'` 安装该语言，然后重新占用并解析。快照保持 `starting` 并带 `preparing: true`，所有按阶段判断的调用方保留原有的取消行为。
- 取消、中断、关闭识别或发起新的听写都会丢弃安装会话。安装失败时发布 `failed` 和 `preparation_failed`；应用内无法安装的选择保持 `asset_required`。
- macOS 拒绝再保留一个语言时，helper 报告 `locale_limit_reached` 而不是 `asset_installation_failed`。主进程和 IPC 原因原样传递，听写把它作为独立的类别发布。
- `AppleAsr.installAssets` 把没有安装请求视为无需下载。它仍然要求状态为已安装，并在保留该语言后才报告成功。
- `DictationControls` 显示具体失败原因，并对这几类失败就地提供「重试」。语言名额已满时还保留「打开语音设置」，可在那里改选已安装的语言；原因不明的准备失败不再提示检查网络。聊天输入框和快捷助手显示相同的准备文案和失败文案。

## Alternatives considered

- 只把提示写清楚，首次使用的用户仍要去设置里找下载，而他们点击听写时已经提出了这个需求。
- 下载前再弹确认，会给一个由系统管理、且点击已经请求的资源多加一步。语音设置里的下拉仍是显式入口。
- 在已占用的录音会话里安装，需要主进程在录音租约下执行安装。`VoiceSessionService.installAsset` 会以 `busy` 拒绝；先释放再重新占用可以保持会话模型和 IPC 契约不变。
- 在首次使用前后台下载，会在用户没有任何操作时发起网络下载。触发时机需要产品决定，不属于本次修复。
- 释放一个已保留的语言来给新语言腾位置，会悄悄去掉用户之前选过的语言。
- 新增 `preparing` 阶段会迫使每个阶段分支（快捷键、鼠标长按、三个入口）都加一个与 `starting` 行为相同的分支。

## Consequences

在缺少资源的语言下第一次听写，会先等待系统下载，再打开麦克风；「正在录音」仍然标记开始采集的时刻。准备期间取消会中止安装，所以按住说话时过早松开，下次会重新开始安装。无法在应用内安装语言资源的系统（macOS 26 之前）保留设置入口，但现在会显示原因。macOS 允许每个应用保留的语言数量有限（`AssetInventory.maximumReservedLocales`）。这个上限因设备而异，在验证用的 Mac 上是五个。helper 从不释放已保留的语言，所以超出上限的安装仍会失败；它显示为语言名额已满，而不是准备失败。

## Verification

- Regression — `src/renderer/services/voice/__tests__/DictationService.test.ts`：安装前释放录音会话、无需再次发起即可开始录音、安装失败报告为 `preparation_failed`、语言名额已满报告为 `locale_limit_reached`、每次运行只安装一次、已变为就绪的选择会重新占用一次且不安装、取消会丢弃安装会话。
- Regression — `src/renderer/services/voice/__tests__/VoiceService.test.ts`：仅在 `asset_required` 且模型支持安装语言资源时提供安装目标，已就绪的选择报告为 `'ready'`。
- Regression — `src/renderer/pages/translate/components/__tests__/TranslateInputPane.test.tsx`：点击一次即准备并随后打开麦克风、显示缺失资源而不是「转写失败」、「重试」可就地重新开始、语言名额已满时显示原因并同时提供「重试」和「打开语音设置」。
- Regression — `src/main/ai/voice/localAdapters/__tests__/apple.test.ts` 和 `native/system-speech/tests/SystemSpeechNativeClient.test.ts`：helper 的 `locale_limit_reached` 作为独立原因到达主进程，与其他安装失败区分开。
- Regression — 在 macOS 27 上运行 `pnpm debug`，识别语言为 `zh-TW` 且其资源已在磁盘上：修改前 helper 返回 `asset_installation_failed`；修改后在翻译页点击一次，从「正在准备语音输入…」进入「正在录音」。在同一台 Mac 上已保留五个语言时，helper 对第六个 `install_asr_assets` 返回 `locale_limit_reached`。`AssetInventory` 没有测试接缝，所以 helper 的这些路径没有自动化测试。
