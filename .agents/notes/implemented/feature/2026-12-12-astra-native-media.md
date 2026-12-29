# Agent Note: Astra native audio and video

Status: implemented

English | [中文](2026-12-12-astra-native-media.zh.md)

## Problem

GPT-6.3 Astra is catalogued as text/image input. Cherry's Responses attachment gate and pinned OpenAI adapter reject native audio/video. Passing catalogue tests does not establish media support.

## Decision

Use upstream `@ai-sdk/openai@3.0.149` on the existing AI SDK 6 line, preserving the repository's remaining compatibility patches. Enable native audio and video only where both the model and executable adapter support them. Subscription Codex routes retain their existing media restrictions until their backend supports these inputs.

Send audio through the upstream Responses converter. For video, upload to the resolved provider's Files API with `purpose=user_data`, then use the upstream server-executed `videoRead` tool. Use the same resolved credentials and transport as the request. Uploads are request-scoped, reused across loop steps and retries, and expire server-side; stored local attachments remain the source for subsequent turns. Never replace persisted attachments with remote file IDs. Upload failure or cancellation must stop the model call rather than silently send extracted text as if the video had been understood.

## Alternatives considered

- Enable catalogue flags only: the existing converter and routing gate still reject media.
- Upgrade the whole AI SDK major version: unnecessary because upstream backported both capabilities.
- Implement local video sampling: duplicates the native tool and adds media-processing ownership beyond this repair.

## Consequences

API-key OpenAI and subscription Codex do not share every capability. Compatible gateways may not implement Files or native video tools. Server expiry bounds abandoned uploads, but remote upload and inference still incur provider costs. Mock transport tests establish wire compatibility, not live model perception quality.

## Verification

- AC1 — `src/shared/ai/nativeAudio.ts`, `src/main/ai/messages/attachmentRouting.ts`, `src/main/ai/messages/__tests__/attachmentRouting.test.ts`, `src/main/ai/runtime/aiSdk/params/nativeFileSupport.ts`, `src/main/ai/runtime/aiSdk/params/__tests__/nativeFileSupport.test.ts`, and `src/main/ai/runtime/aiSdk/params/__tests__/buildAgentParams.test.ts` route supported audio natively on Responses while preserving restrictions on older models and unsupported routes.
- AC2 — `src/main/ai/runtime/aiSdk/params/features/openaiVideo.ts`, `src/main/ai/runtime/aiSdk/params/__tests__/openaiVideo.test.ts`, and `src/main/ai/runtime/aiSdk/params/__tests__/buildAgentParams.test.ts` verify Files API `purpose=user_data` uploads, video references, server `videoRead` tool attachment, and upload reuse across loop steps.
- AC3 — `src/main/ai/runtime/aiSdk/params/features/openaiVideo.ts` and `src/main/ai/runtime/aiSdk/params/__tests__/openaiVideo.test.ts` verify that upload failure or cancellation aborts generation, keeps credentials scoped to the resolved provider, and leaves persisted local attachments unmodified.
- AC4 — `patches/@ai-sdk__openai@3.0.150.patch`, `src/main/ai/provider/__tests__/openaiImageRequest.test.ts`, `src/main/ai/provider/__tests__/openaiResponsesMessageIdPrefix.test.ts`, `src/main/ai/provider/__tests__/openaiResponsesReasoningPatch.test.ts`, `src/renderer/components/composer/variants/__tests__/ChatComposer.test.tsx`, and `src/renderer/components/composer/variants/shared/__tests__/useComposerFileCapabilities.test.ts` cover OpenAI patch contracts and affected composer/attachment consumers.
