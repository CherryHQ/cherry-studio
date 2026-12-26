# Agent Note: Test an OpenAI-compatible transcription provider before dictation

Status: proposed

English | [中文](2026-12-13-external-asr-check.zh.md)

## Problem

A working chat connection tells users little about dictation. A gateway can list a model yet reject multipart audio, use a different transcription model, or return an incompatible response. Users who already run speech recognition on another machine need a way to verify that route without recording private speech or downloading a local model.

## Proposal

Add an explicit external option to voice recognition settings alongside the existing [Off and Automatic choices](../../implemented/feature/2026-11-14-voice-recognition-off-selection.md). Pick a configured OpenAI-compatible provider and enter a transcription model ID even when model discovery omits it. Keep the current selection until the user applies the change. Automatic stays local.

Show the destination host, model and a **Test transcription** action. Before sending, explain that the provider will receive a short bundled synthetic speech sample and may charge for it. Never request microphone access for the check. Show the sample phrase next to the returned text so users can judge quality across languages. Report a successful request separately from recognition accuracy.

Use the same main-process adapter for the check and completed dictation via [voice execution](../architecture/2026-10-18-unified-voice-execution.md). Resolve credentials and the API base from the selected provider in main. Preserve custom path prefixes, append `audio/transcriptions` once and follow existing network policy. Send one authenticated multipart POST with a WAV `file`, `model` and `response_format=json`. Reject redirects. Require a bounded JSON object with a nonempty string `text` for the speech sample. Silence during real dictation can still yield no text.

Distinguish authentication, missing route or model, unsupported media, rate limits, timeout and invalid responses. Offer a manual retry. Abort on cancellation or settings changes and discard stale results. Keep credentials, recordings, transcripts and raw error bodies out of diagnostics. Only send completed recordings after explicit external selection. Never switch providers or replay audio on failure.

## Alternatives considered

- Probing the model list is cheap but cannot establish transcription compatibility.
- Recording a test phrase can help assess microphone quality but unnecessarily exposes personal audio during setup.
- Requiring Realtime or SSE would exclude file-only servers. Test those capabilities independently if added later.

## Acceptance criteria

- AC1 — Off blocks recording and Automatic never sends audio externally, including after upgrade. (verification: Electron, owner: dictation)
- AC2 — Testing shows the destination and billing warning, requires explicit action, leaves the current selection intact and never opens the microphone. (verification: renderer, owner: voice settings)
- AC3 — A mock server under a custom API prefix receives one authenticated multipart request with the chosen model and decodable synthetic WAV. A valid transcript appears beside the sample phrase. (verification: integration, owner: voice adapter)
- AC4 — A redirect, 401, 404, 415, 429, timeout, malformed JSON or blank sample transcript cannot pass the check, cause a second upload or leak sensitive data into logs. (verification: integration, owner: voice adapter)
- AC5 — Applied external dictation inserts the final text once. Cancellation, switching provider or choosing Off prevents late insertion and stale test results. (verification: Electron, owner: dictation)

## Risks

A short check can incur a minimum charge and cannot establish accuracy for other languages or long recordings. Use a redistributable synthetic sample with documented provenance. A cancelled request may already have reached the provider. Keep external processing visible at recording time.
