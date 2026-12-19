# Agent Note: CherryIN unavailable-model guidance

Status: implemented

English | [中文](2026-12-14-cherryin-unavailable-model-guidance.zh.md)

## Problem

CherryIN previously served `stepfun/step-3.5-flash:free` as a free model. In Cherry Studio 2.0.9 the stored model reads as unavailable while the CherryIN connectivity check still returns HTTP 200, so users lose their normal workflow with no explanation of whether the state is temporary, which available model replaces it, or whether free availability was ever permanent (#19450).

## Decision

Unavailable CherryIN models stay visible but are never presented as selectable, with an evidence-backed state explanation:

- `src/renderer/utils/cherryInModelAvailability.ts` classifies the state from health-check evidence through `classifyErrorCategory` into `retired`, `free_tier_changed`, `temporary`, or `unknown`. Only explicit signals earn a specific reason: retired needs deprecated or replaced (`replaceWith`) metadata, the deprecated taxonomy, or an explicit retired/sunset/discontinued message; free-tier change needs quota plus a free/trial signal; temporary needs server (including 5xx) or rate-limit evidence with structured status/category preserved (so a 503 containing "model unavailable" stays temporary, not retired). Skipped probes never enter unavailable guidance and keep their skipped state, so there is deliberately no `unsupported` reason. Everything else is `unknown`, never guessed.
- `findCompatibleCherryInAlternatives()` suggests up to three enabled, non-hidden, non-deprecated same-provider models with matching operation (embedding vs rerank vs image/video/audio/STT vs chat, not just chat/non-chat), free models first, excluding the unavailable row and every completely failed row. It only suggests; the stored configuration is never auto-replaced.
- Provider Settings shows an `Unavailable` badge on the row (skipped rows keep their skipped state and never earn the badge; partial successes stay selectable) and a health-check popover with the concise reason, the last-checked time (`ModelWithStatus.checkedAt`, omitted for unperformed probes), a disclaimer that third-party free availability can change, up to three alternative buttons that filter the model list to the chosen alternative, and a provider-details action opening the CherryIN models page.
- The model selector (`getCherryInSelectorPresentation`, chained in `CherryCloudModelSelector.presentModel`) disables deprecated or completely health-failed CherryIN rows and shows the same reason text, so compatible alternatives in the same provider group remain the direct path. It reads the persistent `cherryin-model-availability.*` summary (survives Settings navigation, reconciled by `checkedAt`, invalidated on model fingerprint or credential/endpoint changes; no credential-bearing diagnostics) that both the batch check and the single-model retry write, instead of the volatile `model-health-status.*` cache cleared on unmount. When a check's refreshed credential list differs from the rendered list (a key added while that list was stale, e.g. its refresh failed or a concurrent preparation suppressed the change bump), preparation clears prior summaries synchronously before probing and drops stale completed/volatile rows via a separate discovery version, so evidence collected before the new key existed cannot keep a model disabled; a preparation failure under a changed credential set likewise clears prior rows without dismissing its own error toast.
- Copy lives under `settings.models.check.unavailable.*` (10 keys, all 18 locales translated).

## Alternatives considered

- Spotlight/onboarding guide: rejected because the product-guide rules reserve guides for moved entry points, changed defaults, or hidden newly unlocked capabilities; this is inline state explanation.
- Auto-migrating the saved default model to an alternative: rejected because silently rewriting user configuration hides the provider change; the user replaces the model explicitly.
- Hiding unavailable models: rejected because preserving context matters (saved defaults, history); rows stay visible, marked, and disabled where selection happens.

## Consequences

Stale CherryIN free models keep their rows and configuration while reading clearly as unavailable with a reason and timestamp. Selector rows for deprecated or failed CherryIN models are disabled with the same reason; all other providers are untouched. Health-check results now carry `checkedAt`, which is additive and optional for existing consumers.

## Verification

- Contract — `src/renderer/utils/__tests__/cherryInModelAvailability.test.ts`: deprecated/replaced metadata maps to retired, quota plus free signal to free-tier change (paid quota alone stays unknown), explicit retired text to retired (bare model-not-found stays unknown), server/rate-limit to temporary, 503 with model text stays temporary via structured status, network/auth/permission stay unknown, skipped probes never show unavailable guidance, signalless states to unknown; alternatives prefer free, exclude the unavailable/failed/hidden/deprecated rows and never mix embedding with rerank. 17 tests passed.
- Regression — credential preparation: a refreshed list containing a key the rendered list had not caught up with reports `credentialSetChanged`, clears prior persistent summaries synchronously, and bumps only the discovery version (no run-aborting change bump, so a preparation-failure toast survives with its retry); a snapshot overtaken by a concurrent credential move fails closed. Covered in `useModelCheckCredentials.test.tsx`, `useProviderConnectionCheck.test.tsx`, and `useHealthCheck.test.tsx`.
- Contract — `cherryInModelPresentation.test.ts`: non-CherryIN untouched, enabled and partially recovered models selectable, deprecated/failed CherryIN rows disabled with the retired reason. 5 tests passed.
- Regression — `ModelCheckStatus.test.tsx` CherryIN cases: retired popover with reason, disclaimer, last-checked and alternatives; structured 503 shows temporary; failed alternatives are excluded; partial and skipped rows never show unavailable guidance. 11 tests passed with the file.
- Regression — ModelList, useHealthCheck, checkModelsHealth, CherryCloudModelSelector suites pass; `tsc --noEmit`, `oxlint`, `oxfmt`, `pnpm i18n:check` (146,196 strings), and `git diff --check` are clean.
- Not verified in Electron: light/dark popover capture, selector disabled-row behavior in the live app, and the view-alternatives list filtering were not replayed in a dev instance.
