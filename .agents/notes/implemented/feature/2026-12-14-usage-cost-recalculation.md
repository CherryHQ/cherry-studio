# Agent Note: Recalculating historical usage costs

Status: implemented

English | [中文](2026-12-14-usage-cost-recalculation.zh.md)

## Problem

Usage Statistics sums the costs stored when requests finish. If a user adds prices later,
earlier requests can still lack an estimate. Changing a rate also leaves old estimates in
the totals. Users need a way to correct both cases without editing the database (#27243).

## Decision

Changing model prices or provider billing leaves history intact, as described in
[AI usage records](../../../../docs/dev/references/ai/ai-usage-records.md) and
[DeepSeek default billing](../../proposed/feature/2026-11-14-deepseek-default-billing.md).
Only explicit confirmation of **Recalculate costs** on Usage Statistics allows
historical estimates to change.

The preview counts changes across all history regardless of dashboard filters
and explains the scope. Confirmation applies the same eligibility rules in one
write transaction and reports the actual number updated. Only a nonempty commit
triggers a Usage refresh.

The service first matches the exact raw model ID within the recorded provider.
It keeps provider-like prefixes intact. The `models/` fallback requires
an effective `GOOGLE_GENERATE_CONTENT` endpoint. It applies current rates to
stored quantities and preserves provider charges including zero, uncertain matches
and estimates whose inputs are incomplete.

Start-based schedules use `pricedAt`, then `capturedAt`, then `createdAt`.
Capture marks explicitly unknown starts in new pricing snapshots. These starts
use peak fallback, as do historical `external-cli` records without `pricedAt`,
even when the marker or snapshot is missing. Scheduled CherryIN billing uses
completion time (`createdAt`). The service preserves historical `isFreeQuota`
and excludes the click time from pricing.

Only changes to amount, currency, source or breakdown count. Explicit zero rates
can turn a missing estimate into a priced zero. The service updates only `cost`,
`costCurrency`, `costSource` (set to `computed`), `costBreakdown` and
`pricingSnapshot` on the affected `ai_usage_record` row. A snapshot change alone
never triggers a write.

## Alternatives considered

- Repricing on save would silently replace historical estimates during routine settings edits.
- Repricing on display would leave stored totals and cost sorting inconsistent with displayed entries.
- Limiting updates to the dashboard window would leave older requests at previous rates.
- Rebuilding message statistics would also change conversation data and could advance message timestamps.

## Consequences

Recalculation preserves `message.stats` and `agent_session_message.stats`, so
message details may show an earlier estimate after Usage totals change.
Preview and confirmation each scan all history. New records or pricing edits
between scans can change the final count. A failed transaction rolls back all updates.

## Verification

- AC1 — `UsageSettings.test.tsx` covers preview counts, cancellation and duplicate clicks. Electron smoke (`tests/e2e/smoke/usageCostRecalculation.test.ts`) exercises the Settings and Launchpad Usage routes.
- AC2 — `AiUsageRecordService.test.ts` exercises the real handlers, old rows, totals, timeline and three notifications. `UsageSettings.test.tsx` checks actual counts. The Electron smoke test confirms the summary and entry refresh after confirmation without reloading.
- AC3 — `AiUsageRecordService.test.ts` and `providerBilling.integration.test.ts` cover preservation of reported charges, local observations, unresolved records and estimates with missing billing inputs.
- AC4 — `usagePricing.test.ts`, `AiUsageRecordService.test.ts` and `providerBilling.integration.test.ts` cover cache, zero rates, tiers, embeddings, images, model identity, historical billing times and free-quota flags.
- AC5 — `AiUsageRecordService.test.ts` compares messages, sessions, agents, assistants, credentials, settings and non-cost columns and checks that `invocationsRecorded` stays silent. The Electron smoke test confirms updated costs persist across an app restart and unrelated records stay unchanged.
- AC6 — `AiUsageRecordService.test.ts` covers no-op writes and notifications and rollback on failure. `UsageSettings.test.tsx` checks the informational popup, error recovery and absence of a statistics reset.
- AC7 — `pnpm i18n:check` checks 18 catalogs and `pnpm docs:check` checks the updated reference and bilingual note. The Electron smoke test checks the narrow dark layout on macOS and `launchpadUsage.test.ts` covers light and dark themes.
