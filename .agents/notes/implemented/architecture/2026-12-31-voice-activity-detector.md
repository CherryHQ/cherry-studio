# Agent Note: Shared main-process voice activity detector

Status: implemented

English | [中文](2026-12-31-voice-activity-detector.zh.md)

## Problem

Dictation auto-send (#30200) and live interpretation both need continuous speech-boundary detection over 16 kHz mono PCM in the main process. The detector must expose voice onset and offset timestamps on the caller's audio clock, report live probability and level readings, allow per-caller threshold and duration tuning, support clean pause and resume across multi-hour sessions without growing memory, and work across every platform and recogniser without downloading a native runtime.

## Current behavior and evidence

Existing voice code offers no reusable streaming VAD:

- FunASR runs offline VAD only after a recording finishes.
- Apple `SpeechDetector` requires macOS 26+, cannot run independently of Apple's transcriber, documents that its `results` currently report only errors, and exposes no continuous probability, level, threshold, or pause/resume controls.
- Legacy `SFSpeechRecognizer` provides no real-time VAD and enforces a one-minute limit.
- Both `onnxruntime-node` and `sherpa-onnx` native binaries are downloaded on first use rather than bundled with the app, so Apple dictation users do not have them installed.

Offline evaluation against headset speech mixed with fan, keyboard, movement, and paper noise at -48 dB and -38 dB (plus 10 minutes of noise-only audio at -48 / -38 / -30 dB) showed WebRTC VAD mode 3 produced 13–36 false starts on keyboard, movement, and paper noise and stayed stuck open 5–7 times on keyboard and paper noise, while Silero VAD v6.3 in pure TypeScript at threshold 0.5 produced 0 false starts on keyboard, movement, and paper noise (0–1 on fan) and stayed stuck 0 times across those noise conditions (1 time at fan -38 dB).

## Bounded context and domain model

- **PCM input chunk (`SpeechPcmChunk`)** — 16 kHz mono `Float32Array` audio paired with its monotonically advancing `startFrame` on the caller's clock.
- **Analysis window** — 512 frames (32 ms at 16 kHz), matching the 16 kHz Silero VAD v6.3 input contract with 64-frame rolling context.
- **Activity event (`VoiceActivityEvent`)** — `{ type: 'speech-started' | 'speech-ended', atMs }`, where `atMs` reports when the voice actually began or stopped on the `startFrame / 16` clock rather than when `minSpeechMs` or `minSilenceMs` confirmed it.
- **Live reading (`VoiceActivityReading`)** — `{ speaking, silenceMs, probability, levelDb }` for the latest completed 32 ms window, floored at `-100` dBFS.
- **Detector lifecycle (`VoiceActivityDetector`)** — `push(chunk)`, `pause()`, and `resume()`, holding fixed-size typed-array buffers with nothing that requires explicit disposal.

## Ownership and boundaries

| Concern | Owner | Boundary |
| --- | --- | --- |
| Silero v6.3 forward pass and safetensors parsing | [SileroVad.ts](../../../../src/main/ai/voice/SileroVad.ts) | Pure TypeScript over preallocated `Float32Array` buffers; validates header and tensor offsets |
| Window framing, hysteresis, confirmation timers, interruption reset, and live readings | [VoiceActivityDetector.ts](../../../../src/main/ai/voice/VoiceActivityDetector.ts) | Exports `createVoiceActivityDetector` and public types; decoupled from dictation and `VoiceSessionService` |
| Bundled model weights and license | [resources/voice/silero-vad/README.md](../../../../resources/voice/silero-vad/README.md) | Read-only 16 kHz Silero VAD v6.3 safetensors (1,239,740 bytes, MIT), unpacked under `resources/**` |
| Model file path resolution | [pathRegistry.ts](../../../../src/main/core/paths/pathRegistry.ts) | Registered as `feature.voice.activity_model_file` in `NO_ENSURE` |
| Audio capture, lookback ring buffers, `maxSpeechMs` forced splitting, and IPC/session ownership | Callers (dictation, live interpretation) | Feed `SpeechPcmChunk` values, consume `VoiceActivityEvent` and `reading`, and call `pause()` / `resume()` |

This module does not modify `VoiceSessionService`, `PcmCapture`, `src/main/ai/localModel/`, or `src/main/ai/voice/localAdapters/`.

## Invariants

- Output events and `reading` are identical regardless of input chunk size once the same stream of frames is pushed.
- `atMs` reports voice onset or offset on the `startFrame / 16` clock, never the later confirmation timestamp.
- Open speech continues while the probability stays at or above `endThreshold`. By default that is `0.15` below `threshold` and at least `0.01`, but never above `threshold`.
- The detector keeps no audio. A caller that needs the sound before `speech-started` buffers its own look-back, `minSpeechMs` rounded up to a multiple of 32 ms (at least 32), and one chunk, and reads from `atMs - lookBackMs`.
- Non-finite samples or invalid `startFrame` values (negative, non-integer, unsafe integer, or `NaN`) throw `VoiceRuntimeError('invalid_audio')` without mutating internal model or window state.
- Invalid configuration (`threshold` outside `(0, 1]`, `endThreshold` outside `(0, threshold]`, or negative / non-finite `minSpeechMs` or `minSilenceMs`) rejects with `RangeError`.
- `pause()` emits `speech-ended` at the last voiced frame if speech is open, resets RNN and window buffers, resets `reading` to idle, and ignores incoming audio until `resume()`.
- Calling `pause()` synchronously from `onEvent` — including during a frame-jump interruption — stops processing the remainder of the triggering chunk.
- Any discontinuity in `startFrame` ends open speech, resets state, and resumes cleanly from the new frame clock.
- All buffers are fixed-size typed arrays, so continuous multi-hour audio does not retain history or grow memory.
- Weight loading rejects truncated headers, out-of-bounds tensor offsets, and non-4-byte-aligned tensor spans.

## Lifecycle, failure, and recovery

| Condition | Behavior | Recovery |
| --- | --- | --- |
| Normal streaming | Accumulates arbitrary chunks into 512-frame windows, updates `reading`, emits onset/offset events after confirmation | None needed |
| Frame jump (`startFrame !== nextFrame`) | Calls `interrupt()`, emits `speech-ended` if speaking, resets model and partial window, restarts clock at `startFrame` | Automatic |
| `pause()` / `resume()` | Ends open speech immediately, resets state and `reading`, ignores chunks until `resume()` | Caller calls `resume()` to start a clean segment |
| `pause()` inside `onEvent` | Halts further processing of the current chunk, including when triggered by a frame-jump interruption | Caller calls `resume()` when ready |
| Non-finite sample or invalid `startFrame` | Throws `VoiceRuntimeError('invalid_audio')` before mutating model or window state | Caller drops the bad chunk and continues pushing valid audio |
| Invalid options | Rejects with `RangeError` during construction | Caller supplies valid options |
| Missing or truncated weights file | `readFile` or `readSafetensors` throws during creation | Caller handles creation failure without leaving corrupted state |

## Falsifiable assumptions and revisit conditions

- **Pure TypeScript CPU cost is negligible on the main process** for 16 kHz mono streams. Revisit by moving execution to a worker or utility process if profiling shows main-process event-loop contention under concurrent sessions.
- **Bundling 1.24 MB of safetensors weights is acceptable** in the desktop installer. Revisit if asset size budgets tighten.
- **No single end threshold fits every caller.** At a start threshold of `0.2` the default end threshold is `0.05`, and the pause is counted anew whenever the probability rises above it. On meeting recordings with automatic gain, that left 23% of pauses over 1 second open with a room microphone; an end threshold of `0.2` left 9% open and cut 0.8 instead of 0.3 sentence starts per 100. Callers therefore choose, and the default stays what upstream uses. Revisit the default if most callers override it.
- **Silero v6.3 weights remain unchanged in topology.** If weights are upgraded, update the SHA-256 note and regenerate the official ONNX golden probabilities in the unit test.

## Alternatives considered

- **Apple `SpeechDetector` / `SFSpeechRecognizer`.** `SpeechDetector` requires macOS 26+, cannot run detached from Apple's transcriber, documents error-only `results`, and lacks continuous probability/level/threshold/pause-resume controls. `SFSpeechRecognizer` has no real-time VAD and caps sessions at one minute.
- **WebRTC VAD (`@echogarden/fvad-wasm`).** Small WASM binary, but triggered 13–36 false starts per 10 minutes of keyboard, movement, and paper noise and stayed stuck open 5–7 times in the comparative benchmark.
- **Silero via `onnxruntime-node` or `sherpa-onnx`.** Both native runtimes are downloaded on first use, so offline users and Apple dictation users cannot rely on them without modifying `localModel`.
- **Putting VAD inside dictation or recognition adapters.** Duplicates detection across dictation auto-send and live interpretation and couples callers to engine internals.

## Decision

Add a standalone, engine-owned Silero VAD v6.3 implementation in pure TypeScript under `src/main/ai/voice/`:

- Bundle the unchanged 16 kHz Silero VAD v6.3 weights, MIT license, and README under `resources/voice/silero-vad/` (SHA-256 `64cf7fecff23d5f1c4053940a94290b21959efae78b32b6e535f69758591797d`), already covered by `electron-builder.yml` `resources/**` unpacking.
- Register `feature.voice.activity_model_file` in `src/main/core/paths/pathRegistry.ts` under `NO_ENSURE`.
- Export `createVoiceActivityDetector`, `VoiceActivityDetector`, `VoiceActivityDetectorOptions` (with optional `onEvent`), `VoiceActivityEvent`, and `VoiceActivityReading` from `src/main/ai/voice/VoiceActivityDetector.ts`.
- Keep lookback ring buffers, `maxSpeechMs` forced segmentation (via `pause()` / `resume()` or caller timers), and session ownership outside the detector so both dictation auto-send and live interpretation can compose them cleanly on the `startFrame / 16` clock.

## Compatibility and migration

This change is purely additive. No IPC route, preference key, database schema, `VoiceSessionService` method, `PcmCapture` interface, or `localModel` bundle changes. Existing installers keep working unchanged; new builds include the 1.24 MB weights under `resources/voice/silero-vad/`.

## Consequences

- Every desktop platform and recogniser can run identical Silero VAD v6.3 detection immediately with zero first-use download.
- The installer grows by approximately 1.24 MB for the bundled MIT weights.
- `VoiceActivityDetector` exposes synchronous `push`, `pause`, `resume`, and `reading` with no disposal hook needed.
- Outer callers remain responsible for microphone capture, lookback buffering, `maxSpeechMs` splitting, and IPC exposure.

## Verification

- AC1 — `pnpm test:main src/main/ai/voice/__tests__/VoiceActivityDetector.test.ts src/main/core/paths/__tests__/pathRegistry.test.ts`: 22 VAD tests and 90 path registry tests pass, including ONNX golden parity, onset/offset timestamps, start and end thresholds, chunk-size invariance, pause/resume (including re-entrant pause during normal and frame-jump events), invalid audio/frame/options rejection, reading-only usage, forced segmentation clock alignment, truncated/invalid safetensors rejection, memory stability, and `NO_ENSURE` path registration.
- AC2 — `pnpm typecheck:node` and `pnpm exec oxlint` on the five changed TypeScript files: 0 errors and 0 warnings.
- AC3 — Fault evidence and 6-hour endurance benchmark: all 28 deliberate mutations, seven of them on the end threshold, failed at their intended assertions in `VoiceActivityDetector.test.ts`; running `SileroVad` over 21,565 s (5.99 h, 2,160 blocks) of synthetic 16 kHz audio with `--expose-gc` measured 14.99 MB baseline and 14.75–14.78 MB across hours 1–6 (delta -0.21 MB, 2,160/2,160 blocks identical) at 1.54% of one CPU core (333.11 s CPU).
