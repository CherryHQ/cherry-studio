# Agent Note: 原生附件 base64 内联前的体积预检与降级

Status: implemented

[English](2026-12-23-native-attachment-inline-cap.md) | 中文

## Problem

在 [#19706](https://github.com/CherryHQ/cherry-studio/issues/19706) 中，向支持原生 PDF 的模型（如 `gemini-3.7-flash`）发送约 238 MiB 的 PDF 时，Electron 主进程会触发 V8 堆 OOM（`SIGTRAP`）并直接崩溃。`materializeNativeFilePart` 在未检查磁盘文件大小的情况下将整文件读入 base64，在 `Buffer`、base64 字符串、`data:` URL 和 JSON 序列化之间产生约 3.7×–4.5× 的内存放大。同一条无保护读取路径同样覆盖原生图片、音频、视频、历史 `file://` 附件以及本地 Agent 运行时。

## Decision

`src/main/ai/messages/fileProcessor.ts` 新增 `materializeNativeFilePartResult` 与 `resolveNativeInlineMaxRawBytes`，在将任何文件字节读入 base64 内存前先执行体积预检（托管条目调用 `FileManager.getVersion`，`file://` URL 调用 `fs.stat`）：

- 默认原始字节上限按 `v8.getHeapStatistics().heap_size_limit` 分档：堆上限 `<= 2.5 GiB` 时为 `20 MiB`（覆盖 8 GB 机器上 V8 报告约 2096 MiB 的场景），其余为 `50 MiB`。
- 托管条目超出上限时直接返回 `{ kind: 'oversized', size, limit }`，绝不调用 `FileManager.read`，也不回退到 `file://` 救援分支。
- `src/main/ai/messages/attachmentRouting.ts` 对超限的托管原生 PDF 自动降级为有界文本提取（`extractDocumentText` + `read_file` 分页），并在文本前附加模型可见的降级说明；对超限的原生图片、音频、视频及 `file://` 历史附件输出明确的体积省略提示。
- `src/main/ai/runtime/localContent.ts` 遇到 `oversized` 结果时立即跳过写入中重试退避，直接回退为向本地 Agent 转发本地文件路径。
- `materializeNativeFilePart` 保持原有的 `FileUIPart | null` 签名以兼容现有调用方（`ClaudeSdkConnection.ts` 在返回 `null` 时回退为本地路径）。

## Alternatives considered

- 等待 AI SDK v7 升级或接入 Provider Files API 后再加体积上限：未采用，因为上游原生 PDF 消费本身存在硬限制（Gemini 50 MB / 1,000 页、OpenAI ~50 MB、Anthropic 32 MB、Bedrock 4.5 MB），238 MiB PDF 即使走 Files API 也会被拒，且 OOM 发生在进入 AI SDK 之前的 Cherry base64 读取阶段。
- 对超限 PDF 直接报错阻断发送：未采用，因为非原生路径（如 `qwen`）已能通过 `extractDocumentText` 正常处理同一 PDF，降级为文本提取既能消除崩溃又能保持可用性。
- 在本次 hotfix 中一并实施 worker 隔离 PDF 提取、先裁剪后物化、路径直出图片缩放、输入框预检提示与流式 Files API：延后至架构跟进任务 [#29728](https://github.com/CherryHQ/cherry-studio/issues/29728)，以控制本次止血修复的范围与风险。

## Consequences

- 超大原生附件不再在 base64 物化阶段触发主进程 V8 堆 OOM；正常大小附件保持原有原生内联行为不变。
- 超限托管 PDF 降级为文本提取后会丢失版面视觉信息与内嵌图片；纯扫描件 PDF 会连同超限说明一起输出既有的无可提取文本提示。
- 后续架构演进（先裁剪后物化、worker 隔离 PDF 提取、输入框预检提示及流式 Provider Files API）由 [#29728](https://github.com/CherryHQ/cherry-studio/issues/29728) 跟踪。

## Verification

- Regression — `pnpm test:main src/main/ai/messages/__tests__/fileProcessor.test.ts`：验证 `getVersion`/`stat` 预检在超限时阻止 `FileManager.read` 与 `file://` 救援、精确边界值判定，以及 2096 MiB / 4144 MiB 堆分档上限。
- Regression — `pnpm test:main src/main/ai/messages/__tests__/attachmentRouting.test.ts`：验证超限原生 PDF 降级为带说明和 `read_file` 分页提示的有界提取文本、纯扫描超限 PDF 输出空文本提示，以及超限图片/音频/视频/legacy 附件输出明确省略说明。
- Regression — `pnpm test:main src/main/ai/runtime/__tests__/localContent.test.ts`：验证超限托管图片在不调用 `FileManager.read` 且不等待写入重试的情况下立即回退为本地路径。
- Regression — `pnpm test:main src/main/ai/messages/__tests__/corruptImageRouting.test.ts`、`cherryInImageCompression.test.ts`、`desktopRuntime.integration.test.ts` 与 `buildAgentParams.test.ts`：验证既有图片校验、CherryIN 压缩、Claude Code 运行时与 Astra 视频路径无回归。
