# Agent Note: Cloud voice via unified providers and full-duplex Realtime

Status: proposed

English | [中文](2026-12-10-cloud-voice-and-realtime.zh.md)

## Problem

Cherry Studio's local voice pipeline (`VoiceSessionService`, `VoiceStream`, `PcmPlayback`, `PcmCapture`) supports on-device speech and dictation, but lacks cloud Batch STT, streaming cloud TTS, and native full-duplex Realtime conversation (#15578, #21662). Meanwhile, `src/main/ai/provider/listModels.ts` filters out audio, TTS, whisper/transcription, and realtime models from providers such as OpenAI and Gemini, and Cherry Mobile needs the same curated voice protocol adapters without duplicating code.

Adding a parallel voice-provider credential screen or duplicating protocol clients between Desktop and Mobile would split provider management and drift across releases.

## Proposal

### Provider-first model pull and credential reuse

Reuse Desktop's existing `Provider` and `Model` configuration instead of introducing a separate voice-provider registry or parallel credential store:

- Add `MODEL_CAPABILITY.REALTIME` in `packages/provider-registry` and `src/shared/data/types/model.ts`.
- Allow `listModels.ts` to retain and classify cloud STT (`AUDIO_TRANSCRIPT`), TTS (`AUDIO_GENERATION`), and Realtime (`REALTIME`) models on existing providers (`openai`, `gemini`, `minimax`, `minimax-global`, OpenAI-compatible) while keeping `isNonChatModel` / `isGatewayRoutableModel` guards intact so audio/realtime models never pollute chat pickers or the API gateway.
- Add dedicated provider presets (`elevenlabs`, `volcengine-speech`) within the existing Provider framework so users configure keys, hosts, and model lists in one place.
- Long-lived API keys remain in the Main process and are read exclusively through existing `providerService` resolution.

### Shared `@cherrystudio/voice-runtime` package

Introduce `packages/voice-runtime` (`@cherrystudio/voice-runtime`) in the Desktop monorepo and publish it via `.github/workflows/release-packages.yml` and Changesets so Cherry Mobile consumes the exact same versioned npm package:

- Zero runtime dependencies (`react`, `electron`, `node:*`, `Buffer`, `process` forbidden; enforced by `check:boundaries`).
- Four focused entrypoints built with `tsdown`: `./contracts`, `./catalog`, `./discovery`, and `./adapters`.
- Six curated vendor protocols: `openai`, `gemini`, `volcengine`, `minimax`, `elevenlabs`, and `openai-compatible` covering Batch STT, streaming/batch TTS, and native full-duplex audio S2S Realtime (`openai` GA Realtime, `gemini` Live, `volcengine` Doubao Realtime).

### Integration with existing voice infrastructure and Realtime (#15578, #21662)

Reuse existing Main services. In the Renderer, `RealtimeVoiceService` owns the active call lifecycle.

- Plug cloud Batch STT and Streaming/Batch TTS execution into `src/main/ai/voice/execution.ts`, reusing `VoiceSessionService`, `VoiceStream`, `PcmPlayback`, and `AutoReadService`.
- Extend `VoiceSessionService` with a mutually exclusive `realtime` lease (displacing or rejecting conflicting recording/playback, released cleanly on end, window close, or power suspend).
- Execute OpenAI Realtime in the Renderer over `RTCPeerConnection` using short-lived `client_secret` tokens minted in Main (with Main WebSocket PCM fallback), and proxy Gemini Live / Volcengine Realtime WebSockets in Main — capturing microphone PCM through `PcmCapture` and streaming decoded output PCM back over `ai.voice.realtime_event` into the Renderer's `RealtimeAudioOutput`.
- Since legacy Chat is being retired in favor of `pi-durable`, mount Realtime exclusively on `AgentComposer` (`agent-session:<sessionId>`) using dual-brain decoupling (without Chat-only composer triggers or legacy `messageService.create` `<details>` transcript writes; camera/screen frame streaming and non-realtime `AudioBlock` rendering from #15578 remain out of scope for this stack):
  - Voice answers ordinary questions directly. Only when execution is needed and the protocol supports tools may the model delegate via `submit_work` (`follow-up` / `steer`), inspect with `get_work_status`, or cancel with `stop_work`. Work enters the original session via `AiStreamManager`, reports results through `onTurnTerminal`, and survives hang-up.

### Transcript, context and resource boundaries

- Main owns confirmed WebSocket turns. For direct WebRTC calls the Renderer incrementally sends stable turn IDs and order to Main (splitting turns longer than 20,000 characters into ordered IPC chunks so nothing is truncated). Confirmed turns are persisted incrementally as voice-tagged timeline messages (`voiceTurn` metadata) framed by start/end `data-voice-session` dividers, without storing raw audio. Hang-up flushes only unpersisted turns and writes the stop divider without duplicating already-saved turns.
- Voice turns and session markers stay strictly out of `pi-durable` model context: `sessionHistory.ts` filters voice-only messages (`isVoiceOnlyMessageParts`) before building agent history, and `AgentSessionMessageService` stores them as timeline-only reference messages unbound to a native context. `AgentSessionRuntimeService` checks the selected branch and `expectedContextId` captured at call binding and skips stale records after `/clear` or a branch switch. Hang-up releases the media lease immediately, retains up to the five latest failed archives for idempotent retry, and never duplicates messages on replay.
- Model management discovers models on open and applies voice classification on creation. `VoiceSettings` resolves model-aware `realtimeCapabilities` to show language, voice activity sensitivity, and noise reduction while preserving hidden preference values. Main validates the token endpoint before reading credentials, allowing only HTTPS or loopback HTTP.

## Alternatives considered

- Adding a separate Voice Providers credentials store in Settings -> Voice creates duplicate API key management and diverges from existing Provider model pulling; reuse Desktop Providers directly.
- Duplicating Realtime/TTS/STT adapters in `cherry-studio` and `cherry-studio-app` causes protocol drift; publish `@cherrystudio/voice-runtime` from the Desktop npm release pipeline instead.
- Implementing a custom STT+LLM+TTS cascade loop adds latency and fragile barge-in state; standardize on native S2S endpoints. Running blocking one-off sub-agent calls inside voice turns or writing raw transcript rows directly into `agent_session_message` would bypass `pi-durable` turn authority and break restart recovery; use non-blocking async `submit_work` / `get_work_status` / `stop_work` primitives over `AiStreamManager` and `AgentSessionRuntimeService` instead.

## Acceptance criteria

- AC1 — `@cherrystudio/voice-runtime` builds with `tsdown`, exposes `./contracts`, `./catalog`, `./discovery`, and `./adapters`, and passes unit tests, zero-runtime-dep boundary checks, and Changesets validation (verification: unit)
- AC2 — Existing Desktop Providers (`openai`, `gemini`, `minimax`, `minimax-global`, `elevenlabs`, `volcengine-speech`, OpenAI-compatible) fetch and classify `AUDIO_TRANSCRIPT`, `AUDIO_GENERATION`, and `REALTIME` models without leaking them into chat pickers or the API gateway (verification: unit)
- AC3 — Cloud Batch STT and Streaming/Batch TTS execute through `VoiceSessionService`, `execution.ts`, `VoiceStream`, and `PcmPlayback` using Main-owned Provider credentials (verification: unit | Electron)
- AC4 — `VoiceSettings` selects local or enabled Provider cloud models by capability for dictation, speech (with voice discovery and audition preview), and realtime calls without a separate voice-provider credentials panel (verification: renderer)
- AC5 — `VoiceSessionService` enforces `realtime` session lease mutual exclusion and cleans up active connections on stop, window close, and power interruption (verification: unit)
- AC6 — Native S2S Realtime connects via OpenAI WebRTC (Main ephemeral token with Main WebSocket fallback) and Gemini Live / Volcengine Realtime (Main WebSocket proxy), supporting barge-in playback flush, mid-call text and, where tools are supported, non-blocking async `submit_work` (`follow-up`/`steer`), `get_work_status`, and `stop_work` tool calls plus `onTurnTerminal` status streaming on `agent-session:<sessionId>` topics (verification: unit | Electron)
- AC7 — Normal and unexpected hang-up persist voice turns inline on the original session branch framed by start and end dividers, without storing raw audio. Voice-only messages and session markers are stripped before `pi-durable` model context dispatch (`sessionHistory.ts`) so casual voice dialogue never pollutes agent runs. Changed contexts skip stale calls and failed persistence can be retried idempotently (verification: unit | Electron)
- AC8 — Desktop presents a Codex-aligned dual-brain experience on `AgentComposer`. Live voice turns render inline in the message list while keeping the text input usable alongside inline speaker, mute, and end-call controls. A flat WebGL blue-sky voice orb sits above the composer with a connecting progress arc, speech-reactive motion, and click-to-interrupt. Keep microphone permission guidance, global mute shortcut, reconnect, and a draggable global floating pill when away from the session or in multi-select. Background work stays in the Agent timeline via on-demand `submit_work`, and start/end dividers frame each call in the timeline (verification: renderer | Electron)

## Risks

Unblocking audio and realtime models in `listModels.ts` could affect chat model pickers or API gateway model routing if any consumer misses `isNonChatModel` / `endpointImpliedCapability` guards. OpenAI WebRTC ephemeral tokens, OS microphone permissions across macOS/Windows/Linux, and real-device AEC require Electron runtime verification in addition to mocked unit tests. Camera/screen frame streaming (which should reuse existing `ScreenshotOverlayService` / `ComputerUseService` if needed later) and non-realtime chat `AudioBlock` chunk rendering from #15578 are intentionally left out of scope for this stack and tracked as separate follow-ups.

## Evidence

- **AC1** — The voice-runtime package passed unit tests, its dependency boundary check, and Changesets validation against `voice/spec`. The four public entry points imported from the existing `dist` artifacts.
- **AC2–AC3** — Main unit suites covered model pull and gateway exclusion, provider-backed cloud STT/TTS selection, and the voice execution path. Model selector and provider list renderer suites covered the affected display consumers.
- **AC4** — The two `VoiceSettings` renderer suites covered settings for provider voice models, including realtime options.
- **AC5–AC7** — Main voice session, `pi-durable` runtime, and realtime suites covered leases, teardown, transport setup, `agent-session:<sessionId>` validation (rejecting legacy UUIDs and subthreads), dual-brain control (`submit_work` / `get_work_status` / `stop_work` and `onTurnTerminal` status forwarding), incremental inline persistence (`recordVoiceTurn` / `recordVoiceSessionMarker` without double-writing already persisted turns), branch/context staleness checks, and excluding voice-only turns from `pi-durable` history (`sessionHistory.ts`). Renderer controller tests covered WebRTC negotiation, WebSocket fallback, reconnect, playback interruption, text forwarding, audio metering, live microphone recovery, work status announcements, and incremental WebRTC turn sync.
- **AC8** — Renderer suites covered `AgentComposer` inline controls, `RealtimeVoiceDock` orb/permission/error states, `RealtimeVoiceFloatingPill` takeover and return-to-session, `useRealtimeVoiceMessages` inline projection/deduplication, `VoiceSessionMarker` dividers, mute shortcut, and `SubWindowApp` detached controls. Manual Electron verification on macOS covered OpenAI Realtime, Gemini Live, and Volcengine Realtime across built-in and Bluetooth microphones.

Cross-platform Windows/Linux operating-system permission prompts and real-device AEC remain to be verified outside macOS. The shared package was rebuilt locally before boundary and unit checks.
