# Agent Note: Recalculating historical usage costs

Status: proposed

English | [中文](2026-12-14-usage-cost-recalculation.zh.md)

## Problem

Usage Statistics sums the costs stored when requests finish. If a user adds prices later,
earlier requests can still lack an estimate. Changing a rate also leaves old estimates in
the totals. Users need a way to correct both cases without editing the database (#27243).

## Proposal

Keep the history guarantee in [AI usage records](../../../../docs/dev/references/ai/ai-usage-records.md)
and [DeepSeek default billing](2026-11-14-deepseek-default-billing.md). Changing model
prices or provider billing never automatically rewrites history. Allow one exception
to the insert-only rule for costs. Only explicit confirmation of **Recalculate costs**
on Usage Statistics may replace historical estimates.

Preview the number of rows that would change across all history, regardless of dashboard
filters. Explain the scope before confirmation. Use the same eligibility rules for preview
and execution. On confirmation, recheck the rows in one write transaction and report
the actual number updated. Refresh Usage only after a nonempty commit.

Match the exact raw model ID within the recorded provider first. Strip a legacy provider
prefix only if it matches. Allow the `models/` fallback only when the candidate's effective
endpoint is `GOOGLE_GENERATE_CONTENT`. Skip uncertain matches. Apply current effective rates
to stored quantities. Preserve provider charges, including zero, and keep existing estimates
when the current rule needs unavailable inputs.

For start-based schedules, use `pricedAt`, then `capturedAt`, then `createdAt`.
Preserve an explicit unknown-start peak fallback. Scheduled CherryIN billing uses completion
time (`createdAt`). Keep the historical `isFreeQuota` value and never use the click time.

Count a row only if its amount, currency, source or breakdown changes. An explicit zero
rate can turn a missing estimate into a priced zero. Update only `cost`, `costCurrency`,
`costSource` (set to `computed`), `costBreakdown` and `pricingSnapshot` on that
`ai_usage_record` row. A snapshot change alone never triggers a write.

## Alternatives considered

- Repricing on save would silently replace historical estimates during routine settings edits.
- Repricing on display would leave stored totals and cost sorting inconsistent with displayed entries.
- Limiting updates to the dashboard window would leave older requests at previous rates.
- Rebuilding message statistics would also change conversation data and could advance message timestamps.

## Acceptance criteria

- AC1 — After configuring or updating model pricing or provider billing, an explicit Recalculate costs action on the Usage Statistics page (`/settings/usage` and `/app/usage`) previews the count of affected historical records before writing, and cancelling leaves all persisted data unchanged (verification: renderer & Electron)
- AC2 — Confirming recalculation atomically updates only the five cost columns (`cost`, `costCurrency`, `costSource`, `costBreakdown`, `pricingSnapshot`) on eligible historical `ai_usage_record` rows across all history (beyond the active dashboard window) using stored quantities and current effective pricing/billing, refreshes Usage totals and entries via existing read-model change notifications without manual DB edits, and reports the actual updated count (verification: main & Electron)
- AC3 — Provider-reported charges (`costSource = 'provider'`), missing/deleted/unpriced models, unsupported modalities (`rerank`, `perImage.unit = 'pixel'`), incomplete rules requiring discarded inputs (CherryIN Gemini modality, GPT Image 2, CherryIN duration-weighted cache writes, multi-request `legacy-aggregate` under `inputTokenTiers`), and `local-agent:%` observations are preserved untouched without erasing existing estimates (verification: main)
- AC4 — Ordinary token pricing (including cache deduction, explicit zero rates, `inputTokenTiers`, `embedding`, `perImage`, and `CHERRYIN_FIXED_IMAGE_VERSION`), same-provider identity matching (preserving `::` in raw IDs and restricting `models/` fallback to effective `GOOGLE_GENERATE_CONTENT` endpoints), historical billing timestamps, and historical `isFreeQuota` facts produce deterministic results across recalculations (verification: shared & main)
- AC5 — Recalculation never modifies `message`, `agent_session_message` (including `stats` and `updatedAt`), conversations, agents, assistants, provider/model settings, credentials, or non-cost columns on `ai_usage_record`, and never fires `invocationsRecorded` (verification: main & Electron)
- AC6 — Re-running recalculation with no changes shows an informational zero-change popup with no executable confirmation, performs no writes or notifications, rolls back atomically on transaction failure, and adds no clear/delete/reset usage statistics control or API (#18254) (verification: main, renderer & Electron)
- AC7 — All user-visible strings are localized via i18next across all 18 renderer catalogs, the action remains readable in light/dark themes and narrow layouts, and `docs/dev/references/ai/ai-usage-records.md` documents the explicit recalculation exception and untouched `message.stats` tradeoff (verification: i18n, docs gate & Electron)

## Risks

We accept that a message detail card may still show the original estimate after Usage
totals change. Leaving `message.stats` and `agent_session_message.stats` untouched
preserves conversation and agent session history.

New records or pricing edits between preview and confirmation can change the final count.
Scanning all history twice may be slow on large databases. Measure both operations on a
populated database before changing timeout or retry behavior.
