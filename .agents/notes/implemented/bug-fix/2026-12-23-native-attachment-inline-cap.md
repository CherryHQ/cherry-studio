# Agent Note: Pre-check native attachment size before base64 inlining

Status: implemented

English | [中文](2026-12-23-native-attachment-inline-cap.zh.md)

## Problem

In [#19706](https://github.com/CherryHQ/cherry-studio/issues/19706), sending a ~238 MiB PDF to a native-PDF model such as `gemini-3.7-flash` crashed the Electron main process with V8 heap OOM (`SIGTRAP`). `materializeNativeFilePart` read the entire file into base64 without checking on-disk size, amplifying memory usage ~3.7x–4.5x across `Buffer`, base64 string, `data:` URL, and JSON serialization. The same unguarded read path also covered native images, audio, video, legacy `file://` parts, and local agent runtimes.

## Decision

`src/main/ai/messages/fileProcessor.ts` now exposes `materializeNativeFilePartResult` and `resolveNativeInlineMaxRawBytes`, enforcing a synchronous size pre-check (`FileManager.getVersion` for managed entries, `fs.stat` for `file://` URLs) before reading any file bytes into base64 memory:

- The default raw-byte cap scales from `v8.getHeapStatistics().heap_size_limit`: `20 MiB` when the heap ceiling is `<= 2.5 GiB` (covering 8 GB hosts where V8 reports ~2096 MiB) and `50 MiB` otherwise.
- When a managed entry exceeds the cap, materialization returns `{ kind: 'oversized', size, limit }` without calling `FileManager.read` and without falling through to `file://` rescue.
- `src/main/ai/messages/attachmentRouting.ts` degrades oversized native managed PDFs to capped extracted text (`extractDocumentText` + `read_file` paging) prefixed with a model-visible degradation notice, and emits explicit size-omission notes for oversized native images, audio, video, and legacy `file://` parts.
- `src/main/ai/runtime/localContent.ts` short-circuits its in-flight write retry loop on `oversized` results so local agent runtimes immediately fall back to forwarding the local file path.
- `materializeNativeFilePart` retains its `FileUIPart | null` signature for existing callers (`ClaudeSdkConnection.ts` falls back to local file paths when `null`).

## Alternatives considered

- Waiting for an AI SDK v7 upgrade or Provider Files API integration before landing a cap: rejected because upstream native PDF limits (Gemini 50 MB / 1,000 pages, OpenAI ~50 MB, Anthropic 32 MB, Bedrock 4.5 MB) still reject ~238 MiB PDFs and the OOM occurs in Cherry's pre-SDK base64 read.
- Hard-rejecting oversized PDFs with a send error: rejected because non-native routes (`qwen`, etc.) already handle the same PDF via `extractDocumentText`, so degrading to extracted text preserves usability while stopping the crash.
- Bundling worker-isolated PDF extraction, prune-before-materialize, path-based image downscaling, composer preflight badges, and streaming Files API into the same hotfix: deferred to [#29728](https://github.com/CherryHQ/cherry-studio/issues/29728) to keep this crash fix small and low-risk.

## Consequences

- Oversized native attachments no longer trigger main-process V8 heap OOM during base64 materialization; existing small attachments keep identical native inline behavior.
- Oversized managed PDFs lose visual layout and embedded images when degraded to extracted text; scanned image-only PDFs yield the existing empty-text note alongside the size notice.
- Follow-up architectural work (prune-before-materialize, worker-isolated PDF extraction, composer preflight UX, and streaming Provider Files API) is tracked in [#29728](https://github.com/CherryHQ/cherry-studio/issues/29728).

## Verification

- Regression — `pnpm test:main src/main/ai/messages/__tests__/fileProcessor.test.ts`: verifies `getVersion`/`stat` pre-check blocks `FileManager.read` and `file://` rescue above `maxRawBytes`, exact boundary enforcement, and 2096 MiB / 4144 MiB heap-tier cap selection.
- Regression — `pnpm test:main src/main/ai/messages/__tests__/attachmentRouting.test.ts`: verifies oversized native PDFs degrade to capped extracted text with notice and `read_file` overflow pointer, scanned oversized PDFs emit the empty-text note, and oversized image/audio/video/legacy parts emit explicit size-omission notes.
- Regression — `pnpm test:main src/main/ai/runtime/__tests__/localContent.test.ts`: verifies oversized managed images fall back immediately to local paths without calling `FileManager.read` or waiting for write-in-flight retries.
- Regression — `pnpm test:main src/main/ai/messages/__tests__/corruptImageRouting.test.ts`, `cherryInImageCompression.test.ts`, `desktopRuntime.integration.test.ts`, and `buildAgentParams.test.ts`: verifies existing image validation, CherryIN compression, Claude Code runtime, and Astra video paths pass without regression.
