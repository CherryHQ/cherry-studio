# Agent Note: Astra native audio and video

Status: proposed

English | [中文](2026-12-12-astra-native-media.zh.md)

## Problem

GPT-6.3 Astra is catalogued as text/image input. Cherry's Responses attachment gate and pinned OpenAI adapter reject native audio/video. Passing catalogue tests does not establish media support.

## Proposal

Use upstream `@ai-sdk/openai@3.0.149` on the existing AI SDK 6 line, preserving the repository's remaining compatibility patches. Enable native audio and video only where both the model and executable adapter support them. Subscription Codex routes retain their existing media restrictions until their backend supports these inputs.

Send audio through the upstream Responses converter. For video, upload to the resolved provider's Files API with `purpose=user_data`, then use the upstream server-executed `videoRead` tool. Use the same resolved credentials and transport as the request. Uploads are request-scoped, reused across loop steps and retries, and expire server-side; stored local attachments remain the source for subsequent turns. Never replace persisted attachments with remote file IDs. Upload failure or cancellation must stop the model call rather than silently send extracted text as if the video had been understood.

## Alternatives considered

- Enable catalogue flags only: the existing converter and routing gate still reject media.
- Upgrade the whole AI SDK major version: unnecessary because upstream backported both capabilities.
- Implement local video sampling: duplicates the native tool and adds media-processing ownership beyond this repair.

## Acceptance criteria

- AC1 — A supported audio attachment reaches Responses as native audio; older models and unsupported routes retain their restrictions (verification: unit)
- AC2 — A video attachment produces a Files upload, a video reference, and a server video tool; subsequent loop steps reuse the upload (verification: unit)
- AC3 — Upload failure/cancellation prevents generation, credentials remain scoped to the configured provider, and the original attachment survives request preparation (verification: unit)
- AC4 — Existing OpenAI patch contracts and affected attachment consumers pass focused regressions; actual UI and live-provider validation are reported separately (verification: unit)

## Risks

API-key OpenAI and subscription Codex do not share every capability. Compatible gateways may not implement Files or native video tools. Server expiry bounds abandoned uploads, but remote upload and inference still incur provider costs. Mock transport tests establish wire compatibility, not live model perception quality.
