# Agent Note: 在输入框内实时显示听写文字

Status: implemented

[English](2026-12-29-live-dictation-preview.md) | 中文

## 问题

过去，用户在对话或智能体输入框里听写时，停下来之前输入框里什么都没有。macOS 默认的 Apple 系统语音识别要等整段录音转写完，文字才出现。Qwen3-ASR 在说话过程中确实有文字，但只显示在麦克风按钮旁一个被截断的小标签里，不在文字最终落下的位置。

用户期望说出的话像系统听写那样边说边出现在输入框里。没有这一点，他们当时无法判断是否被听到，也要等整句说完才发现识别错了。

## 现状与证据

改动之前：

| 识别器 | 中间文字 | 显示位置 |
| --- | --- | --- |
| Apple 系统语音识别 | 没有。`apple.ts` 当时只声明了转写完整录音的操作，渲染端录成 WebM 后再转写。 | 无 |
| Qwen3-ASR | 由 PCM 流得到的全文修订 | `ComposerDictationButton` 里的 `role="status"` 标签，宽度上限 `max-w-64` |
| Windows 系统语音识别、FunASR Nano | 没有 | 无 |

`DictationService.complete()` 通过 `voiceTargetManager.insert()` 把最终文字插入一次，现在仍然如此。[统一语音执行决定](../architecture/2026-10-18-unified-voice-execution.md)确立了本笔记继续遵守的规则：文字只在 `completed` 之后插入一次；预览替换上一次预览，不追加；失败或取消的听写不提交部分文字；没有中间结果的后端不得伪造。

macOS 26 SDK 提供带 `progressiveTranscription` 预设的 `SpeechTranscriber`，音频还在输入时就会报告未定稿的结果。原生助手此前已经用同一个模块的 `transcription` 预设处理完整文件。

## 限界上下文与领域模型

- **修订** — 到目前为止的全文，加上 `provisionalStart`，即从哪个 UTF-16 偏移开始文字仍可能变化。它已经以 `TranscriptRevision` 的形式存在。
- **实时文字** — 最新修订，画在发起听写的输入框的光标处。它只用于显示，不属于草稿。
- **定稿文字** — 最终转写结果，听写完成时插入一次。
- **听写目标** — 听写绑定的输入框。目标可能有能力画出实时文字，也可能没有。

修订从识别器经 `VoiceSessionService` 到 `DictationService`，再交给绑定的目标。目标画出它或拒绝；拒绝时由现有标签显示。

## 所有权与边界

| 关注点 | 所有者 | 边界 |
| --- | --- | --- |
| 产生修订 | 主进程里的识别器适配器。Apple 一侧是[原生助手](../../../../native/system-speech/README.md)的 `transcribe_stream` 命令 | 只输出识别器报告的内容 |
| 哪个目标收到实时文字 | `VoiceTargetManager` | 只有发起听写的那次绑定；过期的绑定收不到 |
| 实时文字何时出现和消失 | `DictationService` | 每次修订时显示；在最终插入之前和每条退出路径上清除 |
| 画出实时文字 | 输入框编辑器，使用 ProseMirror 的 widget 装饰 | 永远不是文档修改；不被序列化、发送、存为草稿或进入撤销历史 |
| 草稿及其一次定稿编辑 | 输入框，与现在相同 | 不变；见[输入草稿所有权提案](../../proposed/architecture/2026-12-27-composer-draft-ownership.md) |

## 不变量

- 实时文字永远不属于文档。序列化、发送、保存草稿、撤销和标记解析看到的都是用户输入的草稿原样。
- 最终文字通过现有插入路径在光标处只插入一次。一次撤销恰好移除这段文字。
- 只有发起听写的绑定显示其实时文字。目标重新绑定或卸载时移除它。
- 每条退出路径都移除实时文字：完成、取消、失败、超时、输入框卸载和服务销毁。
- 只读输入框里和输入法组词期间不显示实时文字。
- 不报告修订的识别器不显示实时文字。不根据音量或时长伪造任何内容。
- Apple 流式命令从不安装语言资源。缺少资源时报告 `asset_required`。
- 助手不把音频或转写文字写入磁盘或日志，并在被取消或超时的调用方继续之前退出。

## 生命周期、故障与恢复

| 事件 | 结果 | 恢复 |
| --- | --- | --- |
| 收到一次修订 | 目标用新修订替换实时文字 | 无需处理 |
| 识别器撤回已报告的全部文字 | 空修订移除实时文字；录音继续 | 无需处理 |
| 用户边说边打字或移动光标 | 草稿照常变化；实时文字跟随光标 | 无需处理 |
| 用户停止 | 先移除实时文字，再在光标处插入一次最终文字 | 撤销可移除听写文字 |
| 用户取消，或听写失败、超时 | 移除实时文字；草稿保持原样 | 重新开始。流式听写不保留录音，所以没有可重新转写的内容 |
| 目标无法画出实时文字 | 控件旁的现有标签显示修订 | 无需处理 |
| 输入框卸载或重新绑定 | 移除其实时文字；现有恢复流程提供最终文字 | 从恢复入口插入或复制 |
| 缺少语言资源 | 助手在发送任何音频之前返回 `asset_required` | 在「设置 → 语音」里安装该语言 |
| 助手退出或输出格式错误 | 听写以稳定的原因失败；不提交部分文字 | 重新开始 |

## 可证伪假设与重审条件

- **画在光标处就算「在输入框里」。** 文字出现在它将落下的位置，定稿前用较淡的颜色。如果用户希望在说完之前就能编辑这些文字，需要重审。
- **macOS 26 上失去「重新转写」可以接受。** 流式不保留录音，Qwen3-ASR 已经如此。如果 Apple 听写失败变得常见，用户需要找回录音，需要重审。
- **大约每秒一次修订足够实时。** 这是 Apple 识别器在真实运行中的节奏。如果和系统听写相比显得迟钝，需要重审。
- **纯文本框可以以后再做。** 快捷助手和翻译继续使用标签。当它们改用输入框编辑器，或用户提出需求时重审。

## 考虑过的替代方案

- **把每次修订插入文档，下一次再替换。** 这些文字会成为真实内容：可能在半句话时被发送或保存，会塞满撤销历史，会和听写期间的打字互相干扰，取消时还要再撤回。这也违反「失败或取消的听写不提交部分文字」的规则。
- **保留标签，只是加宽。** 它仍然不在文字落下的位置，对 Apple 系统语音识别也没有任何帮助。
- **为没有修订的识别器模拟修订**，即反复转写不断变长的录音片段。识别成本成倍增加，并违反不得伪造中间结果的规则。
- **在所有 macOS 版本上使用旧的 `SFSpeechRecognizer` 部分结果。** 这能覆盖 macOS 13–25，但那是另一个识别器，隐私和授权行为不同，而且这台机器无法测试。留作后续工作。

## 决定

1. 听写目标有可选的预览能力。`VoiceTargetManager.preview(binding, revision | null)` 把修订转给绑定的目标，并返回 `shown` 或 `unavailable`。
2. 输入框编辑器用光标处的 widget 装饰画出预览：已稳定的部分用正常文字颜色，未定稿的尾部用较淡的颜色。预览显示时隐藏空输入框的占位提示。
3. `DictationService` 把每次修订转给目标，在最终插入之前和会话清理时清除预览，并在目标已显示转写文字时在快照上做标记，使控件旁的标签只保留给辅助技术。
4. Apple 助手在 macOS 26 及以上提供 `transcribe_stream` 命令。stdin 的第一行是请求，之后是 NDJSON 形式的单声道 Float32 PCM；stdout 依次输出 `ready`、每当转写变化时的 `revision`，最后是结果。
5. Apple 系统语音识别在 macOS 26 及以上声明「PCM 流到修订」操作。操作表感知运行环境，只在可用的系统上提供该能力。渲染端已经按能力选择流式。

识别器覆盖情况：macOS 26 及以上的 Apple 系统语音识别和 Qwen3-ASR 显示实时文字。macOS 13–25 的 Apple、Windows 系统语音识别和 FunASR Nano 不变。快捷助手、翻译和笔记继续使用标签。

## 兼容性与迁移

存储数据、偏好设置和 IPC 路由都没有变化。助手增加一个命令；现有命令仍然读取完整输入。在 macOS 26 及以上，Apple 听写变为流式听写，因此不再保留录音，失败后不能重新转写。

## 影响

- 使用 macOS 26 及以上的 Apple 系统语音识别或 Qwen3-ASR 时，用户说话的同时就能在对话和智能体输入框的光标处看到文字。
- macOS 26 及以上的 Apple 听写是流式听写：不保留录音，失败后不能重新转写。macOS 13–25 仍走转写完整录音的路径。
- 每次 Apple 流式听写启动一个助手进程，真实运行中约三分之一秒就绪。修订大约每秒到达一次。
- Apple 识别器流式输出的文字格式可能与转写完整录音时略有不同，例如句末标点。最终文字始终来自已定稿的结果，从不来自预览。
- 快捷助手、翻译和笔记继续使用标签。macOS 13–25 的 Apple、Windows 系统语音识别和 FunASR Nano 不报告修订，也不显示实时文字。这些留作后续工作。
- `transcriptionOperations` 是运行环境的函数，今后的识别器可以只在部分系统上提供某项能力。

## 验证

- AC1 — `pnpm test:renderer src/renderer/components/composer/__tests__/dictationPreview.test.ts`：能发现预览改动了序列化草稿、选区或撤销历史，或保留了旧修订。
- AC2 — `pnpm test:renderer src/renderer/components/composer/__tests__/dictationPreview.test.ts src/renderer/services/voice/__tests__/DictationService.streaming.test.ts`：能发现最终插入与预览重复、丢失已输入的文字，或发生在预览清除之前。
- AC3 — `pnpm test:renderer src/renderer/services/voice/__tests__/DictationService.streaming.test.ts src/renderer/services/voice/__tests__/VoiceTargetManager.test.ts`：能发现取消、失败、重新绑定或卸载后残留的实时文字。
- AC4 — `pnpm test:renderer src/renderer/services/voice/__tests__/VoiceTargetManager.test.ts src/renderer/components/composer/variants/shared/__tests__/ComposerDictationButton.test.tsx src/renderer/components/composer/__tests__/dictationPreview.test.ts`：能发现目标什么都没显示时标签却被隐藏，以及只读输入框里出现预览。
- AC5 — `pnpm test:main src/main/ai/voice/localAdapters/__tests__/apple.test.ts`：能发现在 macOS 26 之前就提供流式能力、助手就绪前发送音频，以及修订丢失。
- AC6 — `pnpm --filter @cherrystudio/system-speech test` 与 `pnpm test:main src/main/ai/voice/localAdapters/__tests__/apple.test.ts`：能发现隐式安装、接受了格式错误或乱序的输出、丢失助手的错误，以及调用方在助手退出前继续执行。
- AC7 — `pnpm --filter @cherrystudio/system-speech test:native`：能发现 PCM 分块被跳过或乱序、请求在 LF 以外的分隔符处被切分，以及已稳定前缀按字符而不是 UTF-16 单位计数。
- AC8 — 在 macOS 27.0.1 上用隔离配置和 `zh-CN` 的 Apple 系统语音识别运行 Electron：通过替身 `getUserMedia` 播放的合成语音在音频仍在输入时就出现在已有文字之间的光标处，停止后只留下一份最终文字，一次撤销将其移除，取消则保留原有文字。同一个助手构建在直接运行 `transcribe_stream` 时大约每秒返回一次修订。
