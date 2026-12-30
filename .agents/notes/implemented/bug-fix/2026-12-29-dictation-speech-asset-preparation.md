# Agent Note: Prepare missing speech resources when dictation starts

Status: implemented

English | [中文](2026-12-29-dictation-speech-asset-preparation.zh.md)

## Problem

On macOS, automatic recognition resolves to Apple System Speech Recognition, which needs per-language speech resources. When they were missing, `DictationService` admitted a recording session, received `asset_required` from `resolveTranscriptionPreferences`, and failed. `DictationControls` (Translate and Notes) showed the generic "Transcription failed" label with only "Open Voice Settings", where the download sits inside the language dropdown ([#30975](https://github.com/CherryHQ/cherry-studio/issues/30975)). A recoverable setup state looked like broken dictation.

The native helper also failed the install when nothing had to be downloaded. macOS returns no installation request when a language's assets are already on disk and only this app's locale reservation is missing, for example `zh-TW` beside an installed `zh-CN`. `AppleAsr.installAssets` reported that as `asset_installation_failed`.

## Decision

Starting dictation is the user's request for voice input, so it also installs the resources that request needs.

- `VoiceService.findInstallableTranscriptionAsset` resolves the selection and returns the model and locale to install only when the status reason is `asset_required` and the model declares `VoiceResourceOperation.InstallLocale`. It returns `'ready'` when the selection needs nothing any more, for example after a download that was already running; dictation then admits once more without installing.
- `DictationService.admit` handles `asset_required` once per run: it discards the admitted recording session, installs the locale through the existing `ai.transcription.asset.install` route with `source: 'dictation'`, then admits and resolves again. The snapshot stays in `starting` with `preparing: true`, so every phase-based consumer keeps its cancel behavior.
- Cancelling, an interruption, switching recognition off, or a newer start discards the install session. A failed install publishes `failed` with `preparation_failed`; a selection the app cannot install keeps `asset_required`.
- When macOS refuses another reserved locale, the helper reports `locale_limit_reached` instead of `asset_installation_failed`. Main and the IPC reason carry it unchanged, and dictation publishes it as its own category.
- `AppleAsr.installAssets` treats a missing installation request as nothing to download. It still requires the installed status and reserves the locale before it reports success.
- `DictationControls` names the failure reason and offers Retry in place for these categories. The locale limit also keeps "Open Voice Settings", where an installed language can be chosen, and a failed preparation with an unknown cause gives no network advice. The composer and Quick Assistant show the same preparing label and failure text.

## Alternatives considered

- Showing a clearer message only would still send first-time users to Settings for a download they already asked for by clicking Dictate.
- Asking for confirmation before the download adds a step for a system-managed resource that the click already requests. The Voice Settings dropdown remains the explicit path.
- Installing inside the admitted recording session would require main to run an install under a recording lease. `VoiceSessionService.installAsset` rejects that as `busy`; releasing and re-admitting keeps the session model and IPC contracts unchanged.
- Downloading in the background before first use starts a network download without any user action. It needs a product decision on timing and is not part of this fix.
- Releasing a reserved locale to make room for the new one would silently drop a language the user chose earlier.
- A new `preparing` phase would force every phase switch (shortcuts, mouse hold, three surfaces) to add a case with the same behavior as `starting`.

## Consequences

The first dictation in a language without resources waits for a system download before the microphone opens; "Recording" still marks the moment capture starts. Cancelling during preparation aborts the install, so releasing a hold-to-talk trigger early restarts it on the next attempt. Systems that cannot install locales from the app (macOS before 26) keep the settings path, now with the reason shown. macOS lets an app reserve a limited number of locales (`AssetInventory.maximumReservedLocales`). The limit depends on the device and was five on the verification Mac. The helper never releases a reservation, so an install beyond the limit still fails; it is shown as the locale limit, not as a failed preparation.

## Verification

- Regression — `src/renderer/services/voice/__tests__/DictationService.test.ts`: the recording session is released before the install, recording starts without a second start request, a failed install is reported as `preparation_failed` and the locale limit as `locale_limit_reached`, one install per run, a selection that became ready is admitted once more without an install, and cancel discards the install session.
- Regression — `src/renderer/services/voice/__tests__/VoiceService.test.ts`: an install target is offered only for `asset_required` on a model that supports locale installation, and a ready selection is reported as `'ready'`.
- Regression — `src/renderer/pages/translate/components/__tests__/TranslateInputPane.test.tsx`: one click prepares and then opens the microphone, missing resources are named instead of "Transcription failed", Retry restarts in place, and the locale limit is named with both Retry and "Open Voice Settings".
- Regression — `src/main/ai/voice/localAdapters/__tests__/apple.test.ts` and `native/system-speech/tests/SystemSpeechNativeClient.test.ts`: the helper's `locale_limit_reached` reaches main as its own reason, apart from other installation failures.
- Regression — `pnpm debug` on macOS 27 with recognition language `zh-TW` and its assets on disk: the helper returned `asset_installation_failed` before the change; afterwards one click on Translate goes from "Preparing voice input…" to "Recording". With five locales reserved on the same Mac, the helper answered a sixth `install_asr_assets` with `locale_limit_reached`. `AssetInventory` has no test seam, so these helper paths have no automated test.
