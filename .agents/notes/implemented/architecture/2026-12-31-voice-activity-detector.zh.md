# Agent Note: 主进程共享语音活动检测器

Status: implemented

[English](2026-12-31-voice-activity-detector.md) | 中文

## Problem

听写自动发送（#30200）和同声传译都需要在主进程中对 16 kHz 单声道 PCM 做连续语音边界检测。检测器必须按调用方的音频时钟给出语音开始与结束时间戳、输出实时概率和电平读数、允许调用方配置阈值与时长、支持多小时连续运行下的干净暂停与恢复且不增长内存，并在所有平台和识别器上无需额外下载原生运行库即可使用。

## Current behavior and evidence

现有语音代码没有可直接复用的流式 VAD：

- FunASR 仅在录音结束后执行离线 VAD。
- Apple `SpeechDetector` 要求 macOS 26+，不能脱离 Apple 转写器独立运行，文档说明其 `results` 目前只上报错误，且不提供连续概率、电平、阈值或暂停/恢复控制。
- 旧版 `SFSpeechRecognizer` 没有实时 VAD，并有 1 分钟上限。
- `onnxruntime-node` 和 `sherpa-onnx` 原生运行库均在首次使用时下载，未随安装包内置，因此只使用 Apple 听写的用户本地没有它们。

使用头戴式麦克风人声叠加风扇、键盘、晃动和翻纸噪声（-48 dB 与 -38 dB）以及 10 分钟纯噪声（-48 / -38 / -30 dB）做的离线对比表明：WebRTC VAD 模式 3 在键盘、晃动和翻纸纯噪声下产生 13–36 次误触发，并在键盘与翻纸场景卡住未结束 5–7 次；而纯 TypeScript 版 Silero VAD v6.3 在阈值 0.5 下对键盘、晃动和翻纸纯噪声为 0 次误触发（风扇 0–1 次），上述场景卡住次数为 0（风扇 -38 dB 为 1 次）。

## Bounded context and domain model

- **PCM 输入分块（`SpeechPcmChunk`）** — 16 kHz 单声道 `Float32Array` 音频，附带调用方时钟上单调递增的 `startFrame`。
- **分析窗口** — 512 帧（16 kHz 下 32 ms），匹配 16 kHz Silero VAD v6.3 输入契约，并保留 64 帧滚动上下文。
- **活动事件（`VoiceActivityEvent`）** — `{ type: 'speech-started' | 'speech-ended', atMs }`，其中 `atMs` 表示 `startFrame / 16` 时钟上语音实际开始或停止的时刻，而非 `minSpeechMs` 或 `minSilenceMs` 确认的时刻。
- **实时读数（`VoiceActivityReading`）** — 最近一个已完成 32 ms 窗口的 `{ speaking, silenceMs, probability, levelDb }`，电平下限为 `-100` dBFS。
- **检测器生命周期（`VoiceActivityDetector`）** — `push(chunk)`、`pause()` 和 `resume()`，仅持有固定大小的类型化数组缓冲，无需显式释放资源。

## Ownership and boundaries

| 职责 | 归属 | 边界 |
| --- | --- | --- |
| Silero v6.3 前向推理与 safetensors 解析 | [SileroVad.ts](../../../../src/main/ai/voice/SileroVad.ts) | 纯 TypeScript 与预分配 `Float32Array` 缓冲；校验文件头与张量偏移 |
| 分帧窗口、滞回、确认时长、中断重置与实时读数 | [VoiceActivityDetector.ts](../../../../src/main/ai/voice/VoiceActivityDetector.ts) | 导出 `createVoiceActivityDetector` 与公开类型；与听写及 `VoiceSessionService` 解耦 |
| 内置模型权重与许可证 | [resources/voice/silero-vad/README.md](../../../../resources/voice/silero-vad/README.md) | 只读 16 kHz Silero VAD v6.3 safetensors（1,239,740 字节，MIT），随 `resources/**` 解包 |
| 模型文件路径解析 | [pathRegistry.ts](../../../../src/main/core/paths/pathRegistry.ts) | 注册为 `feature.voice.activity_model_file` 并加入 `NO_ENSURE` |
| 音频采集、lookback 环形缓冲、`maxSpeechMs` 强制切分与 IPC/会话归属 | 调用方（听写、同声传译） | 传入 `SpeechPcmChunk`，消费 `VoiceActivityEvent` 与 `reading`，并调用 `pause()` / `resume()` |

本模块不修改 `VoiceSessionService`、`PcmCapture`、`src/main/ai/localModel/` 或 `src/main/ai/voice/localAdapters/`。

## Invariants

- 输入同一帧序列时，无论分块大小如何，输出事件与 `reading` 完全一致。
- `atMs` 始终按 `startFrame / 16` 时钟报告语音开始或结束时刻，而不是更晚的确认时刻。
- 只要概率不低于 `endThreshold`，正在进行的语音段就会延续。默认值比 `threshold` 低 `0.15`，不低于 `0.01`，但绝不高于 `threshold`。
- 检测器不保存音频。调用方如需 `speech-started` 之前的声音，应自行缓冲所需的回看时长、按 32 毫秒的倍数向上取整（至少 32 毫秒）的 `minSpeechMs`，以及一个分块，并从 `atMs - lookBackMs` 处开始读取。
- 非有限采样值或无效 `startFrame`（负数、非整数、非安全整数或 `NaN`）会抛出 `VoiceRuntimeError('invalid_audio')`，且不破坏模型或窗口内部状态。
- 无效配置（`threshold` 不在 `(0, 1]` 内，`endThreshold` 不在 `(0, threshold]` 内，或 `minSpeechMs` / `minSilenceMs` 为负数或非有限值）会在创建时抛出 `RangeError`。
- `pause()` 在正在说话时于最后有声帧发出 `speech-ended`，重置 RNN 与窗口缓冲，将 `reading` 重置为空闲状态，并在 `resume()` 前忽略所有音频。
- 在 `onEvent` 回调中同步调用 `pause()`（包括由帧号跳跃中断触发的回调）会停止处理当前分块的剩余采样。
- `startFrame` 出现任何不连续跳跃时都会结束当前语音段、重置状态，并按新帧时钟干净重新开始。
- 所有缓冲区均为固定大小的类型化数组，连续数小时输入不会保留历史音频或导致内存增长。
- 权重加载会拒绝截断的文件头、越界张量偏移以及未按 4 字节对齐的张量区间。

## Lifecycle, failure, and recovery

| 条件 | 行为 | 恢复 |
| --- | --- | --- |
| 正常流式输入 | 将任意分块累积为 512 帧窗口，更新 `reading`，确认后发出开始/结束事件 | 无需处理 |
| 帧号跳跃（`startFrame !== nextFrame`） | 调用 `interrupt()`，若正在说话则发出 `speech-ended`，重置模型与半窗口，从 `startFrame` 重置时钟 | 自动恢复 |
| `pause()` / `resume()` | 立即结束开放语音段，重置状态与 `reading`，在 `resume()` 前忽略后续分块 | 调用方调用 `resume()` 开始新分段 |
| `onEvent` 内调用 `pause()` | 停止处理当前分块剩余数据，包括帧号跳跃中断引发的回调 | 调用方就绪后调用 `resume()` |
| 非有限采样或无效 `startFrame` | 在修改模型或窗口状态前抛出 `VoiceRuntimeError('invalid_audio')` | 调用方丢弃坏分块并继续推送有效音频 |
| 无效配置项 | 构造阶段抛出 `RangeError` | 调用方传入合法参数 |
| 权重文件缺失或截断 | 创建阶段由 `readFile` 或 `readSafetensors` 抛错 | 调用方处理失败，不会留下损坏状态 |

## Falsifiable assumptions and revisit conditions

- **纯 TypeScript 推理在主进程上的 CPU 开销可忽略**（16 kHz 单声道）。若并发会话分析表明主进程事件循环出现争用，再迁移到 worker 或 utility 进程。
- **桌面安装包增加 1.24 MB safetensors 权重是可接受的。** 若安装包体积预算收紧，再重新评估。
- **没有一个结束阈值适合所有调用方。** 开始阈值为 `0.2` 时，默认结束阈值是 `0.05`，概率每次回升到它以上，停顿都会重新计时。在带自动增益的会议录音上，使用会议室麦克风时，1 秒以上的停顿有 23% 没有结束；结束阈值设为 `0.2` 后降到 9%，每 100 句被切掉开头的句子从 0.3 句增加到 0.8 句。因此由调用方选择，默认值沿用上游做法。如果多数调用方都改用其他值，则重新评估默认值。
- **Silero v6.3 权重拓扑保持不变。** 更新权重时需同步更新 SHA-256 说明，并从匹配的官方 ONNX 文件重新生成单元测试黄金概率值。

## Alternatives considered

- **Apple `SpeechDetector` / `SFSpeechRecognizer`。** `SpeechDetector` 仅支持 macOS 26+，不能脱离 Apple 转写器运行，文档明确 `results` 目前仅上报错误，且缺乏连续概率/电平/阈值/暂停恢复控制；`SFSpeechRecognizer` 无实时 VAD 且有 1 分钟上限。
- **WebRTC VAD（`@echogarden/fvad-wasm`）。** WASM 体积小，但在对比基准的 10 分钟键盘、晃动与翻纸纯噪声下产生 13–36 次误触发，并有 5–7 次卡住未结束。
- **通过 `onnxruntime-node` 或 `sherpa-onnx` 运行 Silero。** 两个原生运行库都是首次使用下载，离线用户和只用 Apple 听写的用户无法在不改 `localModel` 的前提下依赖它们。
- **将 VAD 放进听写或识别适配器内部。** 会在听写自动发送和同声传译之间重复实现检测逻辑，并使调用方与识别引擎耦合。

## Decision

在 `src/main/ai/voice/` 下提供独立的纯 TypeScript Silero VAD v6.3 实现：

- 将未修改的 16 kHz Silero VAD v6.3 权重、MIT 许可证与说明文件随 `resources/voice/silero-vad/` 打包（SHA-256 `64cf7fecff23d5f1c4053940a94290b21959efae78b32b6e535f69758591797d`），复用 `electron-builder.yml` 现有的 `resources/**` 解包规则。
- 在 `src/main/core/paths/pathRegistry.ts` 中将路径注册为 `feature.voice.activity_model_file`，并列入 `NO_ENSURE`。
- 从 `src/main/ai/voice/VoiceActivityDetector.ts` 导出 `createVoiceActivityDetector`、`VoiceActivityDetector`、`VoiceActivityDetectorOptions`（`onEvent` 可选）、`VoiceActivityEvent` 和 `VoiceActivityReading`。
- 将 lookback 环形缓冲、`maxSpeechMs` 强制切分（可通过 `pause()` / `resume()` 或调用方计时器实现）与会话归属留在检测器外部，方便听写自动发送与同声传译基于 `startFrame / 16` 时钟组合使用。

## Compatibility and migration

本次改动为纯增量变更。不修改任何 IPC 路由、偏好键、数据库结构、`VoiceSessionService` 方法、`PcmCapture` 接口或 `localModel` 资源包。旧版本安装不受影响；新构建在 `resources/voice/silero-vad/` 下携带 1.24 MB 权重文件。

## Consequences

- 所有桌面平台和识别器都能立即可用一致的 Silero VAD v6.3 检测，无需首次使用下载。
- 安装包因内置 MIT 权重增加约 1.24 MB。
- `VoiceActivityDetector` 提供同步的 `push`、`pause`、`resume` 和 `reading`，无需显式销毁钩子。
- 外层调用方负责麦克风采集、lookback 缓冲、`maxSpeechMs` 切分与 IPC 暴露。

## Verification

- AC1 — `pnpm test:main src/main/ai/voice/__tests__/VoiceActivityDetector.test.ts src/main/core/paths/__tests__/pathRegistry.test.ts`：22 个 VAD 测试与 90 个路径注册表测试全部通过，覆盖 ONNX 黄金值对齐、开始/结束时间戳、开始与结束阈值、分块大小无关性、暂停/恢复（含普通与帧号跳跃回调中的重入暂停）、无效音频/帧号/参数拒绝、无回调读数模式、强制切分时钟对齐、截断/越界 safetensors 拒绝、内存稳定性以及 `NO_ENSURE` 路径注册。
- AC2 — 对 5 个改动 TypeScript 文件执行 `pnpm typecheck:node` 和 `pnpm exec oxlint`：0 错误、0 警告。
- AC3 — 故障证据与 6 小时持续运行基准测试：刻意注入的 28 个故障（其中 7 个针对结束阈值）全部在 `VoiceActivityDetector.test.ts` 的预期断言处失败；在 `--expose-gc` 下使用 `SileroVad` 处理 21,565 秒（5.99 小时，2,160 个分块）合成 16 kHz 音频，基线内存为 14.99 MB，第 1–6 小时保持在 14.75–14.78 MB（差值 -0.21 MB，2,160/2,160 分块结果完全一致），CPU 占用为单核 1.54%（333.11 秒 CPU）。
