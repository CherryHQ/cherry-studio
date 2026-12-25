# Agent Note: Re-enable disabled managed Cherry providers

Status: implemented

English | [中文](2026-12-16-managed-cherry-provider-enablement.zh.md)

## Problem

In #28131, a Cherry Plus subscriber's model selector listed only the locked AMD rows. The `cherryai-subscription` row in `user_provider` had `is_enabled = 0`. Model sync still wrote the plan models. The selector reads only enabled providers, so it dropped them. The active plan had already turned off the subscription offer rows, so nothing explained the gap. Users cannot change managed Cherry providers, and the seeder only inserted missing rows, so the state never recovered.

## Decision

`CherryAiDefaultModelSeeder` re-enables `cherryai` and `cherryai-subscription` when either row exists but is disabled, and logs a warning. A `SEEDER_REVISION` in its version hash makes `SeedRunner` run the repair once on every existing install after upgrade.

System Doctor repairs a row disabled again later. The `provider-cherry-enabled` check fails when either row exists but is disabled. It is attributed to the app, not to user settings, and offers the `enable` fix. The `provider-model` check reports a disabled managed provider as `managed_provider_disabled` with no link to provider settings, because Settings hides these providers.

Both repairs call `ProviderService.enableManagedCherryProvidersTx`. It is the only write that may change a managed provider's enablement, and it can only set the value to `true`. The Doctor fix runs it inside `withWriteTx` through `enableManagedCherryProviders`. That method logs a warning with the provider ids, then publishes a `/providers` data change so open windows refetch providers. `ProviderService.update` still rejects every patch to a managed provider.

The fix is declared `reversible: false`. No app path disables a managed provider again, and doing so would recreate the bug. The user can apply the fix from the Doctor panel. When the Doctor Agent calls `doctor_fix`, the fix becomes a proposal that the user applies.

## Alternatives considered

Checking the row on every Cherry Cloud model sync would also repair a row disabled again later without a release. It was left out because the source of the disabled value is unknown and the sync is a hot path. The Doctor repair covers that case on demand instead. Allowing `isEnabled: true` through `ProviderService.update` would also let the Doctor Agent's `data_api_patch` repair the row. It was rejected because it loosens the guard for every caller. Teaching the selector to show models of a disabled managed provider would hide corrupt state instead of fixing it.

## Consequences

A disabled managed row is treated as corruption, not as user intent. This is safe because `ProviderService` rejects every patch to a managed Cherry provider. If something disables the row again, it stays disabled until the next seeder revision or until the user applies the Doctor fix. The seeder and the Doctor repair each log a warning, which gives evidence of when that happens. The Doctor check is one database read that runs only with System Doctor, so model sync is unchanged.

## Verification

- Regression — `cherryaiDefaultModelSeeder.test.ts`: disabled managed providers become enabled, a renamed row keeps its name, and an unrelated disabled provider stays disabled. Removing the repair call makes this test fail.
- Regression — `DoctorService.test.ts`: the Doctor check reports a disabled `cherryai`, `cherryai-subscription`, or both, and offers the fix. The Doctor Agent's `doctor_fix` re-enables both rows and leaves a disabled `deepseek` unchanged.
- Regression — `provider.test.ts`: `provider-model` does not link a disabled managed provider to provider settings.
- Regression — `ProviderService.update.test.ts` and `ProviderService.managedCherry.test.ts`: an ordinary patch still cannot re-enable a managed provider, and the repair logs the provider ids and publishes the provider data change.
