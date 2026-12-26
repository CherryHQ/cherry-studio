# Agent Note: Re-enable disabled managed Cherry providers

Status: implemented

English | [中文](2026-12-16-managed-cherry-provider-enablement.zh.md)

## Problem

In #28131, a Cherry Plus subscriber's model selector listed only the locked AMD rows. The `cherryai-subscription` row in `user_provider` had `is_enabled = 0`. Model sync still wrote the plan models. The selector reads only enabled providers, so it dropped them. The active plan had already turned off the subscription offer rows, so nothing explained the gap. Users cannot change managed Cherry providers, and the seeder only inserted missing rows, so the state never recovered.

## Decision

`CherryAiDefaultModelSeeder` re-enables `cherryai` and `cherryai-subscription` when either row exists but is disabled, and logs a warning. A `SEEDER_REVISION` in its version hash makes `SeedRunner` run the repair once on every existing install after upgrade.

## Alternatives considered

Checking the row on every Cherry Cloud model sync would also repair a row disabled again later without a release. It was left out because the source of the disabled value is unknown and the sync is a hot path. Teaching the selector to show models of a disabled managed provider would hide corrupt state instead of fixing it.

## Consequences

A disabled managed row is treated as corruption, not as user intent. This is safe because `ProviderService` rejects every patch to a managed Cherry provider. If something outside the app disables the row again, it stays disabled until the next seeder revision. The warning log gives evidence of when that happens.

## Verification

- Regression — `cherryaiDefaultModelSeeder.test.ts`: disabled managed providers become enabled, a renamed row keeps its name, and an unrelated disabled provider stays disabled. Removing the repair call makes this test fail.
