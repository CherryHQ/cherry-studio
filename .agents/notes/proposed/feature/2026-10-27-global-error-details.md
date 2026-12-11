# Agent Note: Global error details, diagnosis, and update actions

Status: proposed

English | [中文](2026-10-27-global-error-details.zh.md)

## Problem

Chat and Agent errors can open error details, run Doctor, and report a problem. Elsewhere, only a failed single-model check in Provider Settings opens error details, and it shows the provider's error without an occurrence context, so Doctor and reports cannot tell which operation failed. Other failures from paintings, files, settings, auxiliary windows, and startup show a toast or dialog that loses the failed operation and its technical cause. Diagnostic reports do not consistently carry the failure context or the matching AI analysis. An outdated client has no update entry where the error is shown, and early startup failures have no supported way to give feedback or export diagnostics.

## Proposal

- Every user-facing failure can carry an occurrence snapshot (`AppErrorContext`): its own ID, time, source, operation, and optional provider, model, and record. Toasts, promise failures, error dialogs, inline errors, and render or window fallbacks can open one shared error detail while keeping their recovery actions and the original cause.
- Doctor and AI consultation accept an operation incident in addition to a conversation. Image-only models skip chat probes. Operations without a model never run model probes: the first diagnosis runs only the applicable system checks, and a later live run on an operation that names a provider also runs that provider's model-free checks, such as resolving its host. Consultation discloses what it reads: an operation incident reads that error context and its diagnostics, a failed message reads that conversation.
- Diagnostic upload and export opened from an incident add `error-context.json` and, when an unexpired AI analysis exists for the same fault, `ai-diagnosis.json`. An analysis of a failed message is attached only when the user opts in to chat history, because it can quote the conversation. A general report or export opened from About has no incident: it omits `error-context.json` and may attach the global AI analysis of the current, unexpired Doctor report as `ai-diagnosis.json`. Retries keep the snapshot. No additional database or image-attachment collection is introduced.
- Error details and About share one update state: channel-aware checks, progress, and installation confirmation. Lightweight windows hand the check off to the main window. A withheld feed is never reported as up to date. Opening error details runs a check-only availability query (none while Auto Update is off) and, when a newer version exists, offers it; the download starts only after the user agrees. If a check or download is already running, it skips the query and shows that shared progress; if a release is already downloaded, it offers installation confirmation instead.
- Startup, relocation, data-reset, and renderer-crash failures keep localized copy, feedback, and an official-download fallback when the normal UI and services are unavailable. The in-window renderer-crash fallback also offers diagnostics export.
- Application-authored messages use the locale catalogs. Raw external errors and stacks stay diagnostic evidence. Reporting and installation remain user-triggered.

## Alternatives considered

- Keep diagnosis limited to conversations: rejected because other visible failures stay without useful context.
- Build separate diagnostic systems for paintings and files: rejected; the existing Doctor, report packaging, and updater flows are reused with an occurrence snapshot.
- Upload a report or install an update automatically: rejected because it bypasses the user's choice.
- Reuse the conversation disclosure for operation incidents: rejected because it describes data the analysis does not read.

## Acceptance criteria

- AC1 — Toasts, promise failures, error dialogs, inline errors, and render or window fallbacks can open the shared error detail without losing recovery actions or the original technical cause. (verification: renderer)
- AC2 — Each occurrence carries its own ID, time, source, and operation; Doctor analyzes a non-conversation operation, image-only models skip chat probes, and operations without a model never run model probes; their first diagnosis runs only applicable system checks, while a live run with a provider ID also runs that provider's model-free checks such as DNS resolution. (verification: unit + renderer)
- AC3 — Diagnostic upload and export opened from an incident include `error-context.json`, plus `ai-diagnosis.json` only when a matching, unexpired analysis exists for the same fault and, for an analysis of a failed message, the user opted in to chat history; a general report or export from About omits `error-context.json` and attaches only the global analysis of the current Doctor report, and only when that report is unexpired at capture; retries keep the snapshot and no database or image attachment is added. (verification: unit)
- AC4 — AI consultation for an operation discloses that it reads the error context and diagnostics, a failed message discloses the conversation, and with no incident neither sentence is shown. (verification: renderer)
- AC5 — A verified provider HTTP 5xx hides only the direct report button; AI consultation can still hand off a report, and non-5xx errors stay reportable. (verification: renderer)
- AC6 — Error details and About share update state, channel-aware checks, progress, and installation confirmation; lightweight windows hand off to the main window, and a withheld feed is never shown as up to date; opening error details queries availability without downloading, unless Auto Update is off or a check or download is already running, and offers a newer version, which downloads only after the user clicks to update; an already downloaded release goes to installation confirmation. (verification: unit + renderer)
- AC7 — Startup, relocation, data-reset, and renderer-crash failures offer localized copy, feedback, and an official-download fallback without the normal UI; the in-window renderer-crash fallback also offers diagnostics export. (verification: unit + Electron)
- AC8 — Application-authored error messages come from the locale catalogs, raw external errors stay diagnostic evidence, and reporting and installation happen only on a user action. (verification: unit + docs gate)

## Risks

- The shared toast primitive and popup host change for every caller; verify existing toasts, confirms, and focus behavior across windows.
- Native dialogs, startup message boxes, the relocation window, diagnostic upload, and update installation need Electron or packaged verification that unit tests cannot provide.
- Failures inside diagnosis, reporting, or updating must stay local and retryable instead of recursively opening error details.
