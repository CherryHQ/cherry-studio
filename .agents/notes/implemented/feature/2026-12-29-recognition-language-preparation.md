# Agent Note: Prepare the recognition language in the background

Status: implemented

English | [中文](2026-12-29-recognition-language-preparation.zh.md)

## Problem

On macOS 26 or later, Apple System ASR needs a speech asset for each recognition language. Cherry Studio used to install one only when the user opened Settings → Voice, opened the Language dropdown and picked a "Download" entry. A new user who left every voice setting at its default therefore clicked Dictation and got a failure, because nothing had installed the asset for their own language.

[Issue #30975](https://github.com/CherryHQ/cherry-studio/issues/30975) asks for two things: install the asset when the user clicks Dictation, and prepare it in the background before first use. [PR #31088](https://github.com/CherryHQ/cherry-studio/pull/31088), now on `main`, handles the click: it installs the missing asset when dictation starts, then records. This note records the second half.

## Bounded context and domain model

- **Recognition target** — the recogniser and locale the current settings resolve to. The recogniser is the selected model, or the one automatic selection picks. The locale is the selected recognition language, or the interface language when the setting follows the interface.
- **Locale asset** — the system-managed speech data a recogniser needs for one locale.
- **Preparation** — one background installation of the locale asset for one recognition target. Its identity is the model ID and the locale.
- **Preparation state** — `installing`, or `failed` with a reason. No entry means nothing is in progress and nothing has failed.

A request flows from the settings to a recognition target, to a status check, and then, only when the asset is missing and installable, to one preparation whose state the Voice settings page displays.

Only Apple System ASR on macOS 26 or later declares `VoiceResourceOperation.InstallLocale`. FunASR Nano and Qwen3-ASR are single multilingual models with no per-language asset. Windows System ASR and Apple System ASR on macOS 13–25 use language resources the operating system manages.

## Ownership and boundaries

| Concern | Owner | Boundary |
| --- | --- | --- |
| Recognition target input | `VoiceService.readTranscriptionPreferenceInput` in the renderer | The same input dictation sends; preferences plus the interface language. The IpcApi route accepts any model and locale, so following the preference, including Off, is the renderer's responsibility |
| When to ask | `useRecognitionLanguagePreparation`, mounted only in the main window | Decides timing; never decides what to install |
| Whether to install, deduplication, state | `VoiceSessionService.prepareTranscriptionLocale` in the main process | Resolves the input to a supported model, checks that its locale asset can be installed, and deduplicates installations; it does not compare the request with the saved preference |
| Installation | The Apple adapter and the [native helper](../../../../native/system-speech/README.md)'s `install_asr_assets` | Unchanged; the helper installs only for an explicit request with `confirmDownload: true` |
| Preparation state | `VoiceSessionService` writes the shared cache key `feature.voice.recognition.locale_preparations` | Session-only; renderers read it |
| Display and Retry | The Language row in Voice settings | Reads the state; Retry sends the same request as the hook |

The [unified voice execution decision](../architecture/2026-10-18-unified-voice-execution.md) keeps `VoiceSessionService` as the only owner of voice sessions. A preparation is not a session: it produces no audio, text or playback, so it does not join session admission.

## Invariants

- A request prepares at most one locale: the one the recognition target names. An unsupported locale installs nothing; no other language is substituted.
- A preparation starts only when the resolved status is `not_installed` with reason `asset_required` and the model declares `VoiceResourceOperation.InstallLocale`.
- Recognition set to Off sends no request.
- When no candidate recogniser declares `VoiceResourceOperation.InstallLocale`, a request ends before the status check, so Windows and Linux never start the system recogniser for it.
- A preparation never holds the voice session lease or the active operation, and is not an inspection. Recording, transcription and playback are admitted while it runs, and none of them aborts it.
- One model and locale have at most one installation in flight. An explicit `installAsset` for the same pair waits for the preparation instead of starting a second helper, and a request made during an explicit installation starts nothing.
- The helper still installs only for an explicit `install_asr_assets` request. What changed is the caller's policy: the application sends that request for the resolved locale without a click.

## Lifecycle, failure, and recovery

| Event | Result | Recovery |
| --- | --- | --- |
| Asset missing and installable | State becomes `installing`; the helper installs in the background | None needed |
| Installation succeeds | The state entry is removed; the recogniser resolves as ready | None needed |
| Installation fails, for example offline | State becomes `failed` with the reason; a later explicit installation that fails too replaces that reason | The next trigger or Retry in settings starts again; there is no timer |
| Asset already installed, locale unsupported, model without `InstallLocale`, or automatic selection already resolved to a ready model | Nothing is installed; a stale entry for that pair is removed | None needed |
| The same pair is requested while installing | The request reports `preparing` and starts nothing | None needed |
| The user starts read-aloud while installing | Read-aloud proceeds; the installation continues | None needed |
| The user starts dictation while installing | The start-time installation from PR #31088 waits for the running preparation instead of starting a second one, then dictation records | None needed |
| The application quits while installing | The helper is stopped and awaited; the entry is removed | The next launch asks again |

Triggers, all in the main window: onboarding leaving `pending`, every later launch, a change of recognition model, recognition language or interface language, a change in a local ASR model's status, and the `online` event. Each trigger waits three seconds, and a newer trigger replaces a waiting one. Onboarding is excluded because the user may still be choosing the interface language there.

## Falsifiable assumptions and revisit conditions

- **A silent download of one language is acceptable.** The maintainers asked for preparation before first use. Revisit if users report bandwidth or disk concerns; the fallback is to wait for the first sign of voice use.
- **Indeterminate progress is enough.** The helper returns one response per request, so the page shows "downloading" without a percentage. Revisit if installations are slow enough that users need one.
- **The main window exists whenever preparation matters.** Revisit if dictation is commonly used with only the Quick Assistant window open.
- **Users rarely exceed Apple's reserved-locale limit.** `AssetInventory.maximumReservedLocales` caps the locales one application may keep. Revisit if switching languages produces failures. The limit depends on the device (five on the Mac used for AC1), and the helper never releases a locale (found in PR #31088). A preparation reserves only the resolved locale, which the first dictation would reserve anyway.

## Alternatives considered

- **Install only on click.** PR #31088 does this, and it is still needed for a failed or interrupted preparation. Alone, it makes the first dictation wait for a download.
- **Run the existing session-based `installAsset` in the background.** It would refuse read-aloud for minutes, and the first dictation would abort the installation it is waiting for.
- **Trigger from the main process only.** The interface locale that "Follow app language" resolves to is computed in the renderer. Recomputing it in the main process would create a second resolver that can disagree with dictation.
- **Install every language, or fall back to English.** Both download languages the user did not choose.
- **Retry on a timer.** An offline machine would start a helper process repeatedly for no benefit. The `online` event and the next launch cover recovery.

## Decision

- The IpcApi route `ai.transcription.asset.prepare` takes the same input as `ai.voice.transcription.resolve` and returns `ready`, `preparing` or `unavailable` without waiting for the installation.
- `VoiceSessionService.prepareTranscriptionLocale` resolves the target, applies the invariants, starts the installation or reports the one already running, and publishes the state. It keeps its own registry and abort controllers, separate from sessions, inspections and the lease.
- The shared cache key `feature.voice.recognition.locale_preparations` maps `<model ID>:<lower-case locale>` to `{ status: 'installing' }` or `{ status: 'failed', reason }`. `voiceLocalePreparationKey` in `src/shared/ai/localVoice.ts` builds the key for both processes.
- `VoiceService.prepareTranscriptionLanguage` in the renderer builds the request from `readTranscriptionPreferenceInput` and sends nothing while recognition is Off.
- `useRecognitionLanguagePreparation` runs in `MainWindowRuntime` and sends the request on the triggers above.
- The Language row in Voice settings shows "Downloading speech resources…" while the language in use is being prepared, and "Speech resources could not be downloaded." with a Retry button after a failure. When the reason is `locale_limit_reached`, the row and an explicit download name the limit and point to an installed language instead. The matching dropdown entry reads "Downloading…" instead of "Download". The page refreshes the recognition status when the state of the language in use changes, and the installed languages when any preparation changes, because the user may have switched away before it finished. The main process refuses these refreshes while speech is generated or transcribed, so the page keeps the last language list of the same model and repeats a refused refresh after speech in its window has settled. The manual download entries keep working.

Out of scope: a download percentage, which needs progress frames from the native helper; removing assets for languages no longer selected; and recognisers whose language resources the operating system manages.

## Compatibility and migration

No stored data changed. The cache key is session-only and defaults to empty. The existing `ai.transcription.asset.install` route and the manual download entries behave as before, except that an explicit installation waits for a preparation of the same locale instead of duplicating it, and a successful one clears an earlier failure for that locale. On macOS 13–25, Windows and Linux no recogniser declares `InstallLocale`, so nothing is installed.

## Consequences

- **Unrequested network and disk use.** Every macOS 26 user whose language asset is missing downloads it once, even if they never dictate. Turning recognition Off prevents it.
- **Reserved-locale limit.** A user who changes languages often may reach Apple's limit, after which installations fail until the system releases a locale. Manual downloads already had this limit.
- **Automatic selection prefers Apple.** Once the Apple asset is ready, automatic selection resolves to Apple System ASR even if the user later downloads FunASR Nano or Qwen3-ASR. They must select that model explicitly, as before.
- **No percentage, and one reason text.** The Language row shows that a download is running or failed, without progress. Only the reserved-locale limit has its own text; any other reason is in the shared state and the main-process log.
- **The click path is still needed.** A preparation that failed, or was cut off by quitting, leaves the asset missing until the next trigger. PR #31088 covers a dictation started in that window.

## Verification

- AC1 — `cherry-electron-dev` session on macOS 26 with a new user data directory and no installed asset for the interface language: the Language row shows the downloading state after onboarding and the recognition status becomes Ready without the Language dropdown being opened; catches a hook that is not mounted and a request the main process rejects.
- AC2 — `pnpm test:main src/main/ai/voice/__tests__/VoiceSessionService.test.ts` ("installs the one missing language that recognition resolves to", "installs nothing for %s", "does not probe the recogniser for %s"): catches installing the requested instead of the resolved locale, installing for a ready, unsupported or non-installable target, and starting the system recogniser where nothing can be installed.
- AC3 — `pnpm test:main src/main/ai/voice/__tests__/VoiceSessionService.test.ts` ("leaves recording and transcription admission open and survives a recording start"): catches a preparation that is registered as an inspection or session, which makes transcription `busy` and lets a recording start abort it.
- AC4 — `pnpm test:main src/main/ai/voice/__tests__/VoiceSessionService.test.ts` ("runs one installation for repeated requests and a joining explicit installation", "does not start a second installation while an explicit one is running", "keeps reporting a running installation once the system reports the download itself"): catches a second helper installation for the same model and locale, and a running one reported as unavailable.
- AC5 — `pnpm test:main src/main/ai/voice/__tests__/VoiceSessionService.test.ts` ("publishes a failed preparation with its reason and installs again on the next request", "replaces an earlier failure with the reason a later explicit installation failed for", "forgets a failure once the language no longer needs installing"): catches a failure that is not published, blocks the next attempt, shows an outdated reason, or outlives a ready language.
- AC6 — `pnpm test:renderer src/renderer/hooks/__tests__/useRecognitionLanguagePreparation.test.ts`: catches a request during onboarding or while recognition is Off, and a missing request after each of the five triggers.
- AC7 — `pnpm test:renderer src/renderer/pages/settings/VoiceSettings/__tests__/VoiceSettings.test.tsx` ("shows a background language download and refreshes the status when it finishes", "offers a language as installed after its background download finished while another one was selected", "keeps the language menu usable when speech blocks its refresh, and catches up once speech settles", "shows the recognition status once speech that blocked its refresh settles", "reports a failed background language download and retries it on request", "names the device language limit when it stops the background download", "names the device language limit when a chosen language cannot be added"): catches a Language row that hides the download or the failure, a limit reported as a failed download, a Retry button that sends no request, a status or dropdown entry that stays stale after the download ends, and a Language dropdown that stays disabled because speech was playing at that moment.
