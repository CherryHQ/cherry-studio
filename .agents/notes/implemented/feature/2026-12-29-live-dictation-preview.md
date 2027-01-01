# Agent Note: Show live dictation text inside the composer

Status: implemented

English | [中文](2026-12-29-live-dictation-preview.zh.md)

## Problem

A person who dictated into the chat or Agent composer saw nothing in the input until they stopped. With Apple System ASR, the default recogniser on macOS, the words appeared only after the whole recording had been transcribed. With Qwen3-ASR the words did arrive while speaking, but in a small truncated label beside the microphone button, not where the text would land.

People expect dictated words to appear in the input as they speak, the way system dictation does. Without that they could not tell whether they were being heard, and they noticed a wrong word only after the sentence was over.

## Current behavior and evidence

Before this change:

| Recogniser | Intermediate text | Where it showed |
| --- | --- | --- |
| Apple System ASR | None. `apple.ts` declared only the finished-recording operation, so the renderer recorded WebM and transcribed it afterwards. | Nowhere |
| Qwen3-ASR | Full-text revisions from a PCM stream | The `role="status"` label in `ComposerDictationButton`, capped at `max-w-64` |
| Windows System ASR, FunASR Nano | None | Nowhere |

`DictationService.complete()` inserted the final text once, and still does, through `voiceTargetManager.insert()`. The [unified voice execution decision](../architecture/2026-10-18-unified-voice-execution.md) fixes the rules this note keeps: text is inserted exactly once after `completed`, a preview replaces the previous one instead of appending, a failed or cancelled dictation submits no partial text, and a backend without updates must not fabricate them.

The macOS 26 SDK offers `SpeechTranscriber` with the `progressiveTranscription` preset, which reports volatile results while audio is still arriving. The native helper already used the same module with the `transcription` preset on a finished file.

## Bounded context and domain model

- **Revision** — the whole transcript so far, plus `provisionalStart`, the UTF-16 offset from which the text may still change. It already exists as `TranscriptRevision`.
- **Live text** — the latest revision drawn at the caret of the input that started the dictation. It is display only: it is not part of the draft.
- **Committed text** — the final transcript, inserted once when the dictation completes.
- **Dictation target** — the input a dictation is bound to. A target may or may not be able to draw live text.

A revision flows from the recogniser through `VoiceSessionService` to `DictationService`, which hands it to the bound target. The target draws it or declines; when it declines, the existing label shows it instead.

## Ownership and boundaries

| Concern | Owner | Boundary |
| --- | --- | --- |
| Producing revisions | The recogniser adapter in the main process. For Apple, the [native helper](../../../../native/system-speech/README.md)'s `transcribe_stream` command | Emits only what the recogniser reported |
| Which target receives live text | `VoiceTargetManager` | Only the binding that started the dictation; a stale binding receives nothing |
| When live text appears and disappears | `DictationService` | Shows on each revision; clears before the final insert and on every exit path |
| Drawing live text | The composer editor, as a ProseMirror widget decoration | Never a document change; never serialized, sent, saved as a draft or added to undo history |
| The draft and its one committed edit | The composer, as today | Unchanged; see the [composer draft ownership proposal](../../proposed/architecture/2026-12-27-composer-draft-ownership.md) |

## Invariants

- Live text is never part of the document. Serializing, sending, saving the draft, undo and token parsing see the draft exactly as the user typed it.
- The final text is inserted exactly once, at the caret, through the existing insert path. One undo removes exactly that text.
- Only the binding that started a dictation shows its live text. Rebinding or unmounting a target removes it.
- Every exit removes live text: completion, cancel, failure, timeout, composer unmount and service teardown.
- Live text never appears in a read-only composer or during IME composition.
- A recogniser that reports no revisions shows no live text. Nothing is fabricated from audio level or elapsed time.
- The Apple streaming command never installs a language asset. A missing asset is reported as `asset_required`.
- The helper writes no audio or transcript to disk or logs, and exits before a cancelled or timed-out caller continues.

## Lifecycle, failure, and recovery

| Event | Result | Recovery |
| --- | --- | --- |
| A revision arrives | The target replaces its live text with the new revision | None needed |
| The recogniser revokes everything it reported | An empty revision removes the live text; recording goes on | None needed |
| The user types or moves the caret while speaking | The draft changes as usual; live text follows the caret | None needed |
| The user stops | Live text is removed, then the final text is inserted once at the caret | Undo removes the dictated text |
| The user cancels, or dictation fails or times out | Live text is removed; the draft is as it was | Start again. A streamed dictation keeps no recording, so there is nothing to transcribe again |
| The target cannot draw live text | The existing label beside the control shows the revision | None needed |
| The composer unmounts or is rebound | Its live text is removed; the existing recovery flow offers the final text | Insert or copy from recovery |
| The language asset is missing | The helper answers `asset_required` before any audio is sent | Install the language from Settings → Voice |
| The helper exits or its output is malformed | The dictation fails with a stable reason; no partial text is committed | Start again |

## Falsifiable assumptions and revisit conditions

- **Drawing at the caret reads as "in the input".** The words appear where they will land, in muted colour until committed. Revisit if users expect to edit the words before they stop speaking.
- **Losing "transcribe again" on macOS 26 is acceptable.** Streaming keeps no recording, as Qwen3-ASR already does. Revisit if failed Apple dictations become common enough that people need the recording back.
- **Revisions about once a second are live enough.** That is the cadence the Apple recogniser showed in a real run. Revisit if it feels laggy next to system dictation.
- **Plain textareas can wait.** Quick Assistant and Translate keep the label. Revisit when either moves to the composer editor or users ask for it there.

## Alternatives considered

- **Insert each revision into the document and replace it on the next one.** The text would be real content: it could be sent or saved mid-sentence, it would fill the undo history, it would fight with typing during dictation, and a cancel would have to undo it. It also contradicts the rule that failed or cancelled dictations submit no partial text.
- **Keep the label and only widen it.** It stays away from where the text lands and does nothing for Apple System ASR.
- **Simulate revisions for recognisers that have none** by transcribing growing slices of the recording. It multiplies recognition cost and breaks the rule against fabricated updates.
- **Use the legacy `SFSpeechRecognizer` partial results for Apple on every macOS version.** It would cover macOS 13–25, but it is a second recogniser with different privacy and authorisation behaviour, and this machine cannot test it. Left as a follow-up.

## Decision

1. Dictation targets have an optional preview capability to dictation targets. `VoiceTargetManager.preview(binding, revision | null)` forwards a revision to the bound target and reports `shown` or `unavailable`.
2. The composer editor draws the preview with a widget decoration at the caret: the stable part in the normal text colour and the provisional tail muted. Hide the empty-composer placeholder while it shows.
3. `DictationService` forwards every revision to the target, clears the preview before the final insert and in session cleanup, and marks its snapshot when the target shows the transcript, so the label beside the control is kept for assistive technology only.
4. The Apple helper has a `transcribe_stream` command on macOS 26 or later. The first stdin line is the request; mono Float32 PCM follows as NDJSON; stdout carries `ready`, a `revision` whenever the transcript changes, then the result.
5. Apple System ASR declares a PCM-stream-to-revisions operation on macOS 26 or later. Operation tables are environment-aware so the capability is offered only where it works. The renderer already picks streaming from the capability.

Recogniser coverage: Apple System ASR on macOS 26 or later and Qwen3-ASR show live text. Apple on macOS 13–25, Windows System ASR and FunASR Nano are unchanged. Quick Assistant, Translate and Notes keep the label.

## Compatibility and migration

No stored data, preference or IPC route changes. The helper gains one command; every existing command keeps reading its whole input. On macOS 26 or later Apple dictation becomes a streamed dictation, so it no longer keeps a recording and cannot be transcribed again after a failure.

## Consequences

- People see their words at the caret of the chat and Agent composer while they speak, with Apple System ASR on macOS 26 or later and with Qwen3-ASR.
- Apple dictation on macOS 26 or later is a streamed dictation: it keeps no recording, so a failed one cannot be transcribed again. macOS 13–25 keeps the finished-recording path.
- Each streamed Apple dictation starts one helper process, which was ready in about a third of a second in a real run. Revisions arrived about once a second.
- The Apple recogniser may format streamed text slightly differently from a finished recording, for example in punctuation at the end. The final text always comes from finalized results, never from a preview.
- Quick Assistant, Translate and Notes keep the label. Apple on macOS 13–25, Windows System ASR and FunASR Nano report no revisions and show no live text. These remain follow-ups.
- `transcriptionOperations` is a function of the environment, so a future recogniser can offer a capability on some systems only.

## Verification

- AC1 — `pnpm test:renderer src/renderer/components/composer/__tests__/dictationPreview.test.ts`: catches a preview that changes the serialized draft, the selection or the undo history, or that keeps an older revision.
- AC2 — `pnpm test:renderer src/renderer/components/composer/__tests__/dictationPreview.test.ts src/renderer/services/voice/__tests__/DictationService.streaming.test.ts`: catches a final insert that duplicates the preview, drops typed text, or happens before the preview is cleared.
- AC3 — `pnpm test:renderer src/renderer/services/voice/__tests__/DictationService.streaming.test.ts src/renderer/services/voice/__tests__/VoiceTargetManager.test.ts`: catches live text left behind after cancel, failure, rebinding or unmount.
- AC4 — `pnpm test:renderer src/renderer/services/voice/__tests__/VoiceTargetManager.test.ts src/renderer/components/composer/variants/shared/__tests__/ComposerDictationButton.test.tsx src/renderer/components/composer/__tests__/dictationPreview.test.ts`: catches a hidden label when the target shows nothing, and a preview in a read-only composer.
- AC5 — `pnpm test:main src/main/ai/voice/localAdapters/__tests__/apple.test.ts`: catches a streaming capability offered before macOS 26, audio sent before the helper is ready, and dropped revisions.
- AC6 — `pnpm --filter @cherrystudio/system-speech test` and `pnpm test:main src/main/ai/voice/localAdapters/__tests__/apple.test.ts`: catches an implicit install, accepted malformed or out-of-order output, a lost helper error, and a caller that continues before the helper exits.
- AC7 — `pnpm --filter @cherrystudio/system-speech test:native`: catches skipped or reordered PCM chunks, a request split at a separator other than LF, and a stable prefix counted in characters instead of UTF-16 units.
- AC8 — Electron run on macOS 27.0.1 with an isolated profile and Apple System ASR for `zh-CN`: synthesized speech played through a stand-in `getUserMedia` grew at the caret between existing text while audio was still arriving, stopping left one copy of the final text, one undo removed it, and cancelling left the original text. The same helper build returned revisions about once a second in a direct `transcribe_stream` run.
