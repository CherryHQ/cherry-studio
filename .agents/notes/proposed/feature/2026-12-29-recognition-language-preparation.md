# Agent Note: Prepare the recognition language in the background

Status: proposed

English | [中文](2026-12-29-recognition-language-preparation.zh.md)

## Problem

On macOS 26 or later, Apple System ASR needs a speech asset for each recognition language. On `main`, Cherry Studio installs one only when the user opens Settings → Voice, opens the Language dropdown and picks a "Download" entry. A new user who leaves every voice setting at its default therefore clicks Dictation and gets a failure, because nothing has installed the asset for their own language.

[Issue #30975](https://github.com/CherryHQ/cherry-studio/issues/30975) asks for two things: install the asset when the user clicks Dictation, and prepare it in the background before first use. [PR #31088](https://github.com/CherryHQ/cherry-studio/pull/31088) handles the click: it installs the missing asset when dictation starts, then records. With it the first dictation no longer fails, but it waits for the download. This Spec covers the second half, which removes that wait.

## Current behavior and evidence

- `voiceService.installTranscriptionAsset` has two callers on the base branch: the Language dropdown in `VoiceSettings.tsx`, and `DictationService` when dictation starts with a missing asset (PR #31088). No startup, onboarding or model-download flow calls it.
- `VoiceSessionService.installAsset` runs the installation as a voice session. While it runs, read-aloud is refused as `busy`, and starting a recording closes the session and aborts the installation.
- Only Apple System ASR on macOS 26 or later declares `VoiceResourceOperation.InstallLocale`. FunASR Nano and Qwen3-ASR are single multilingual models with no per-language asset. Windows System ASR and Apple System ASR on macOS 13–25 use language resources the operating system manages.
- The [native helper](../../../../native/system-speech/README.md) installs an asset only for an explicit `install_asr_assets` request with `confirmDownload: true`. `capabilities` and `transcribe` never install.
- The interface locale is resolved in the renderer (`VoiceService.readTranscriptionPreferenceInput`). The main process receives it with each request.

## Bounded context and domain model

- **Recognition target** — the recogniser and locale the current settings resolve to. The recogniser is the selected model, or the one automatic selection picks. The locale is the selected recognition language, or the interface language when the setting follows the interface.
- **Locale asset** — the system-managed speech data a recogniser needs for one locale.
- **Preparation** — one background installation of the locale asset for one recognition target. Its identity is the model ID and the locale.
- **Preparation state** — `installing`, or `failed` with a reason. No entry means nothing is in progress and nothing has failed.

A request flows from the settings to a recognition target, to a status check, and then, only when the asset is missing and installable, to one preparation whose state the Voice settings page displays.

## Ownership and boundaries

| Concern | Owner | Boundary |
| --- | --- | --- |
| Recognition target input | `VoiceService.readTranscriptionPreferenceInput` in the renderer | The same input dictation sends; preferences plus the interface language. The IpcApi route accepts any model and locale, so following the preference, including Off, is the renderer's responsibility |
| When to ask | `useRecognitionLanguagePreparation`, mounted only in the main window | Decides timing; never decides what to install |
| Whether to install, deduplication, state | `VoiceSessionService.prepareTranscriptionLocale` in the main process | Resolves the input to a supported model, checks that its locale asset can be installed, and deduplicates installations; it does not compare the request with the saved preference |
| Installation | The Apple adapter and the native helper's `install_asr_assets` | Unchanged |
| Preparation state | `VoiceSessionService` writes the shared cache key `feature.voice.recognition.locale_preparations` | Session-only; renderers read it |
| Display and Retry | The Language row in Voice settings | Reads the state; Retry sends the same request as the hook |

The [unified voice execution decision](../../implemented/architecture/2026-10-18-unified-voice-execution.md) keeps `VoiceSessionService` as the only owner of voice sessions. A preparation is not a session: it produces no audio, text or playback, so it does not join session admission.

## Invariants

- A request prepares at most one locale: the one the recognition target names. An unsupported locale installs nothing; no other language is substituted.
- A preparation starts only when the resolved status is `not_installed` with reason `asset_required` and the model declares `VoiceResourceOperation.InstallLocale`.
- Recognition set to Off sends no request.
- A preparation never holds the voice session lease or the active operation. Recording, transcription and playback are admitted while it runs, and none of them aborts it.
- One model and locale have at most one installation in flight. An explicit `installAsset` for the same pair waits for the preparation instead of starting a second helper.
- The helper still installs only for an explicit `install_asr_assets` request. What changes is the caller's policy: the application now sends that request for the resolved locale without a click.

## Lifecycle, failure, and recovery

| Event | Result | Recovery |
| --- | --- | --- |
| Asset missing and installable | State becomes `installing`; the helper installs in the background | None needed |
| Installation succeeds | The state entry is removed; the recogniser resolves as ready | None needed |
| Installation fails, for example offline | State becomes `failed` with the reason | The next trigger or Retry in settings starts again; there is no timer |
| Asset already installed, locale unsupported, model without `InstallLocale`, or automatic selection already resolved to a ready model | Nothing is installed; a stale entry for that pair is removed | None needed |
| The same pair is requested while installing | The request reports `preparing` and starts nothing | None needed |
| The user starts read-aloud while installing | Read-aloud proceeds; the installation continues | None needed |
| The user starts dictation while installing | The start-time installation from PR #31088 waits for the running preparation instead of starting a second one, then dictation records | None needed |
| The application quits while installing | The helper is stopped and awaited | The next launch asks again |

Triggers, all in the main window: the first idle moment after onboarding completes, every later launch, a change of recognition model, recognition language or interface language, a change in a local ASR model's status, and the network coming back online. Onboarding is excluded because the user may still be choosing the interface language there.

## Falsifiable assumptions and revisit conditions

- **A silent download of one language is acceptable.** The maintainers asked for preparation before first use. Revisit if users report bandwidth or disk concerns; the fallback is to wait for the first sign of voice use.
- **Indeterminate progress is enough.** The helper returns one response per request, so the page shows "downloading" without a percentage. Revisit if installations are slow enough that users need one.
- **The main window exists whenever preparation matters.** Revisit if dictation is commonly used with only the Quick Assistant window open.
- **Users rarely exceed Apple's reserved-locale limit.** `AssetInventory.maximumReservedLocales` caps the locales one application may keep. Revisit if switching languages produces failures. The limit depends on the device (five on the Mac used to verify PR #31088), and the helper never releases a locale. A preparation reserves only the resolved locale, which the first dictation would reserve anyway.

## Alternatives considered

- **Install only on click.** PR #31088 does this, and it is still needed for a failed or interrupted preparation. Alone, it makes the first dictation wait for a download.
- **Run the existing session-based `installAsset` in the background.** It would refuse read-aloud for minutes, and the first dictation would abort the installation it is waiting for.
- **Trigger from the main process only.** The interface locale that "Follow app language" resolves to is computed in the renderer. Recomputing it in the main process would create a second resolver that can disagree with dictation.
- **Install every language, or fall back to English.** Both download languages the user did not choose.
- **Retry on a timer.** An offline machine would start a helper process repeatedly for no benefit. The `online` event and the next launch cover recovery.

## Proposal

- Add the IpcApi route `ai.transcription.asset.prepare`. It takes the same input as `ai.voice.transcription.resolve` and returns `ready`, `preparing` or `unavailable` without waiting for the installation.
- `VoiceSessionService.prepareTranscriptionLocale` resolves the target, applies the invariants, starts or joins the installation, and publishes the state.
- `useRecognitionLanguagePreparation` runs in the main window and sends the request on the triggers above.
- The Language row in Voice settings shows that the language is downloading, or that the download failed with a Retry button. The matching dropdown entry reads "Downloading" instead of "Download". The manual download entries keep working.

Out of scope: a download percentage, which needs progress frames from the native helper; removing assets for languages no longer selected; and recognisers whose language resources the operating system manages.

## Compatibility and migration

No stored data changes. The new cache key is session-only and defaults to empty. The existing `ai.transcription.asset.install` route and the manual download entries behave as before, except that an explicit installation waits for a preparation of the same locale instead of duplicating it. On macOS 13–25, Windows and Linux no recogniser declares `InstallLocale`, so nothing is installed.

## Acceptance criteria

- AC1 — On macOS 26 or later, with default voice settings and a missing asset for the interface language, the asset installs after onboarding without the user opening the Language dropdown (verification: Electron)
- AC2 — A request installs only the resolved locale, and installs nothing when the asset is ready, the locale is unsupported, the model lacks `InstallLocale`, or automatic selection resolved to a ready model (verification: unit)
- AC3 — While a preparation is in flight, a recording starts and the preparation is not aborted (verification: unit)
- AC4 — Repeated requests and an explicit installation for the same model and locale run one installation (verification: unit)
- AC5 — A failed preparation publishes `failed` with its reason, and the next request starts a new installation (verification: unit)
- AC6 — The hook sends a request after onboarding completes and again when the recognition model, recognition language, interface language or a local ASR model status changes or the network returns, and sends none during onboarding or while recognition is Off (verification: renderer)
- AC7 — The Language row in Voice settings shows the downloading state during a preparation, and the failure with a working Retry after one fails (verification: renderer)

## Risks

- **Unrequested network and disk use.** Every macOS 26 user whose language asset is missing downloads it once, even if they never dictate. Turning recognition Off prevents it.
- **Reserved-locale limit.** A user who changes languages often may reach Apple's limit, after which installations fail until the system releases a locale. Manual downloads already have this limit.
- **Automatic selection prefers Apple.** Once the Apple asset is ready, automatic selection resolves to Apple System ASR even if the user later downloads FunASR Nano or Qwen3-ASR. They must select that model explicitly, as today.
- **Stacked on PR #31088.** This change builds on that branch: it needs the helper fix that accepts an asset already on disk, and the start-time installation there joins a running preparation. It needs a rebase onto `main` when that PR merges.
