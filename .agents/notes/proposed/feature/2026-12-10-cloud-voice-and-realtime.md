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

Extend the existing voice boundaries without adding new global singleton `*Service` classes:

- Plug cloud Batch STT and Streaming/Batch TTS execution into `src/main/ai/voice/execution.ts`, reusing `VoiceSessionService`, `VoiceStream`, `PcmPlayback`, and `AutoReadService`.
- Extend `VoiceSessionService` with a mutually exclusive `realtime` lease (displacing or rejecting conflicting recording/playback, released cleanly on end, window close, or power suspend).
- Execute OpenAI Realtime in the Renderer over `RTCPeerConnection` using short-lived `client_secret` tokens minted in Main (with Main WebSocket PCM fallback), and proxy Gemini Live / Volcengine Realtime WebSockets in Main over existing `PcmCapture`, `VoiceStream`, and `PcmPlayback`.
- Since legacy Chat is being retired in favor of `pi-durable`, mount Realtime exclusively on `AgentComposer` (`agent-session:<sessionId>`) using dual-brain decoupling (without Chat-only composer triggers or legacy `messageService.create` `<details>` transcript writes; camera/screen frame streaming and non-realtime `AudioBlock` rendering from #15578 remain out of scope for this stack):
  - Keep `AgentSessionRuntimeService` / Durable as the single turn authority (never writing raw rows into `agent_session_message` on hang-up). Realtime S2S serves as the low-latency voice foreground exposing non-blocking async session-control primitives (`submit_work` with `follow-up`/`steer`, `get_work_status`, `stop_work`) backed by `AiStreamManager.dispatchCommand` and `AgentSessionRuntimeService`, plus explicit transcript hand-off ("Send to session"), and subscribes to `onTurnTerminal` for live status updates so background work survives hang-up and renders natively in the Work timeline.
- Expose voice settings (dictation, speech model/voice preview, realtime call preferences, audio input/output devices) and the Realtime conversation surface (live waveform/orb, dual transcripts, mic controls with OS permission primers, shortcuts, reconnect recovery, and Agent session work controls) in the Renderer.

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
- AC6 — Native S2S Realtime connects via OpenAI WebRTC (Main ephemeral token with Main WebSocket fallback) and Gemini Live / Volcengine Realtime (Main WebSocket proxy), supporting barge-in playback flush, mid-call text, and non-blocking async `submit_work` (`follow-up`/`steer`), `get_work_status`, and `stop_work` tool calls plus `onTurnTerminal` status streaming on `agent-session:<sessionId>` topics (verification: unit | Electron)
- AC7 — On hang-up (or unexpected teardown), non-empty `agent-session:<sessionId>` Realtime calls automatically append a collapsible voice-conversation transcript message to the Agent message list and passively sync the transcript into `pi-durable` via `cherry.reference-context` (`type: 'write'`, without triggering an extra text reply; cold sessions without prior native turns inherit it via `readSessionHistory`), without storing raw audio; background `pi-durable` work continues independently and explicit mid-call "Send to session" submissions enter natively via `AiStreamManager` (verification: unit | Electron)
- AC8 — The Desktop Realtime UI mounts on `AgentComposer`, providing a live waveform/orb, dual live transcripts, mic controls with OS permission primers, audio device pickers, shortcuts, reconnect restoration, and Agent session work status / stop / hand-off controls (verification: renderer | Electron)

## Risks

Unblocking audio and realtime models in `listModels.ts` could affect chat model pickers or API gateway model routing if any consumer misses `isNonChatModel` / `endpointImpliedCapability` guards. OpenAI WebRTC ephemeral tokens, OS microphone permissions across macOS/Windows/Linux, and real-device AEC require Electron runtime verification in addition to mocked unit tests. Camera/screen frame streaming (which should reuse existing `ScreenshotOverlayService` / `ComputerUseService` if needed later) and non-realtime chat `AudioBlock` chunk rendering from #15578 are intentionally left out of scope for this stack and tracked as separate follow-ups.
