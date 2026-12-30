# Agent Note: DeepSeek default time-based billing

Status: implemented

English | [中文](2026-11-14-deepseek-default-billing.zh.md)

## Problem

The official DeepSeek catalog stores peak prices. Without a saved provider schedule,
off-peak requests are estimated at peak prices. Daily schedules cannot distinguish
weekends. Retired Flash API aliases can inherit older prices.

## Decision

Resolve official defaults at read time. Require the DeepSeek preset, its actual HTTPS
API host and a documented model ID. Preserve saved provider billing and stored model
price overrides. Apply one schedule-level Monday–Friday condition to the existing
multiplier mechanism. Preserve request-start snapshots and provider-reported cost priority.

Use Beijing time, peak multipliers of 1 at 09:00–12:00 and 14:00–18:00, and 0.5 otherwise.
Check only the day of week, including on public holidays, as requested. All years use
the same rule without a holiday table. Keep unknown-start peak fallback.
Reset restores inherited defaults. Unchanged Save does not persist a default snapshot.
The date preview shares the pricing resolver; custom model prices remain unchanged.

Official alias prices belong in provider overrides, not global creator prices.
Keep the catalog currency. Do not convert prices or reprice historical usage.

## Alternatives considered

- Always use peak prices: rejects the requested off-peak estimate.
- Seed default settings into every account: pins rules and confuses user overrides.
- Match model names only: incorrectly discounts third-party relays.
- Holiday tables and a recurring-calendar editor: exceed the requested weekday-only rule.
- Determine prices at completion: changes existing cross-boundary and history contracts.

## Verification

- AC1 — `src/shared/utils/providerBillingDefaults.ts`, `src/shared/utils/providerBilling.ts`, and `src/shared/utils/__tests__/providerBillingDefaults.test.ts` verify Beijing-time weekday peak/off-peak boundaries, weekend off-peak pricing, and weekday holiday handling.
- AC2 — `packages/provider-registry/src/providers/deepseek.ts` and `packages/provider-registry/src/__tests__/deepseek-pricing.test.ts` verify official peak token rates for current Flash, retired Flash aliases, and Pro.
- AC3 — `src/shared/utils/__tests__/providerBillingDefaults.test.ts` and `src/main/ai/__tests__/providerBilling.integration.test.ts` preserve provider overrides, custom model prices, and non-official endpoints.
- AC4 — `src/main/ai/AiService.ts` and `src/main/ai/__tests__/providerBilling.integration.test.ts` freeze per-invocation pricing snapshots and preserve historical and provider-reported costs.
- AC5 — `src/shared/utils/__tests__/providerBillingDefaults.test.ts` verifies multi-year weekday rules and explicit peak fallback when invocation start time is unknown.
- AC6 — `src/main/data/services/__tests__/ProviderService.billing.test.ts` and `src/renderer/pages/settings/ProviderSettings/BillingSettings/__tests__/ProviderBillingDrawer.test.tsx` verify default inheritance, unchanged Save, and Reset.
- AC7 — `src/main/data/services/__tests__/ProviderService.billing.test.ts` and `src/renderer/pages/settings/ProviderSettings/BillingSettings/ProviderBillingDrawer.tsx` verify calendar-condition persistence and merge-patch removal.
- AC8 — `src/renderer/pages/settings/ProviderSettings/BillingSettings/ProviderBillingDrawer.tsx`, `src/renderer/pages/settings/ProviderSettings/BillingSettings/__tests__/ProviderBillingDrawer.test.tsx`, and `src/shared/utils/__tests__/providerBillingDefaults.test.ts` align date preview with runtime resolution and asynchronously loaded models.

## Consequences

The requested weekday-only estimate does not apply the provider's holiday exceptions.
DeepSeek does not specify the settlement instant for requests crossing a boundary.
Actual provider bills remain authoritative. Direct external runtimes without reliable invocation starts keep the
existing peak fallback. Desktop appearance and packaged-app behavior need separate
runtime evidence; unit and service tests do not establish those claims.

Source: [DeepSeek pricing](https://api-docs.deepseek.com/zh-cn/quick_start/pricing/).
