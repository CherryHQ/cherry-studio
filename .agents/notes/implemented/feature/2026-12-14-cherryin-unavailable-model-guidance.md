# Agent Note: CherryIN unavailable-model guidance

Status: implemented

English | [中文](2026-12-14-cherryin-unavailable-model-guidance.zh.md)

## Problem

CherryIN previously served `stepfun/step-3.5-flash:free` as a free model. In Cherry Studio 2.0.9 the stored model reads as unavailable while the CherryIN connectivity check still returns HTTP 200, so users lose their normal workflow with no explanation of whether the state is temporary, which available model replaces it, or whether free availability was ever permanent (#19450).

## Decision

Unavailable CherryIN models stay visible but are never presented as selectable, with an evidence-backed state explanation:

- `src/shared/utils/cherryInModelAvailability.ts` classifies the state from health-check evidence through `classifyErrorCategory` into `retired`, `free_tier_changed`, `temporary`, `unsupported`, or `unknown`. Provider states with no signal are labelled `unknown`, never guessed.
- `findCompatibleCherryInAlternatives()` suggests up to three enabled, non-hidden, non-deprecated same-provider models with matching chat/non-chat shape, free models first. It only suggests; the stored configuration is never auto-replaced.
- Provider Settings shows an `Unavailable` badge on the row and a health-check popover with the concise reason, the last-checked time (`ModelWithStatus.checkedAt`), a disclaimer that third-party free availability can change, up to three alternative buttons that filter the model list to the chosen alternative, and a provider-details action opening the CherryIN models page.
- The model selector (`getCherryInSelectorPresentation`, chained in `CherryCloudModelSelector.presentModel`) disables deprecated or health-failed CherryIN rows and shows the same reason text, so compatible alternatives in the same provider group remain the direct path.
- Copy lives under `settings.models.check.unavailable.*` (11 keys, all 18 locales translated).

## Alternatives considered

- Spotlight/onboarding guide: rejected because the product-guide rules reserve guides for moved entry points, changed defaults, or hidden newly unlocked capabilities; this is inline state explanation.
- Auto-migrating the saved default model to an alternative: rejected because silently rewriting user configuration hides the provider change; the user replaces the model explicitly.
- Hiding unavailable models: rejected because preserving context matters (saved defaults, history); rows stay visible, marked, and disabled where selection happens.

## Consequences

Stale CherryIN free models keep their rows and configuration while reading clearly as unavailable with a reason and timestamp. Selector rows for deprecated or failed CherryIN models are disabled with the same reason; all other providers are untouched. Health-check results now carry `checkedAt`, which is additive and optional for existing consumers.

## Verification

- Contract — `src/shared/utils/__tests__/cherryInModelAvailability.test.ts`: delisted/deprecated/replaced map to retired, quota exhaustion to free-tier change, 404/model-not-found to retired, transient failures to temporary, auth/permission to unsupported, and signalless states to unknown; alternatives prefer free, exclude the unavailable/failed/hidden/deprecated rows. 8 tests passed.
- Contract — `cherryInModelPresentation.test.ts`: non-CherryIN untouched, enabled models selectable, deprecated/failed CherryIN rows disabled with the retired reason. 4 tests passed.
- Regression — `ModelCheckStatus.test.tsx` CherryIN case: the popover shows title, retired reason, disclaimer, last-checked time, and alternative buttons that invoke the view-alternatives callback. 5 tests passed with the file.
- Regression — ModelList, useHealthCheck, checkModelsHealth, CherryCloudModelSelector suites pass; `tsc --noEmit`, `oxlint`, `oxfmt`, `pnpm i18n:check` (140,320 strings), and `git diff --check` are clean.
- Not verified in Electron: light/dark popover capture, selector disabled-row behavior in the live app, and the view-alternatives list filtering were not replayed in a dev instance.
