# Agent Note: Cherry Cloud notifications and Subscribe prompts in every region

Status: implemented

English | [中文](2026-12-03-cherry-cloud-global-notifications.zh.md)

## Problem

Global accounts received no Cherry Cloud notifications (subscription activated, renewed, expiring, entitlement changes), no Subscribe reminder dot, and no Subscribe offer when a provider ran out of quota. All three checked for the China region, which left global users without the subscription prompts and updates that China users get.

## Decision

- `CherryCloudNotificationService` follows any signed-in account, whatever its region.
- `useCherryCloudSubscribeReminder` shows the Subscribe dot in the sidebar and account menu for every region, under the existing seen and paid-plan conditions.
- `useCherryCloudSubscriptionOffer` offers Subscribe in `ProviderQuotaNotice` for every region, under the existing paid-plan conditions.
- The Cherry Cloud quota-exhausted notice was already region-independent and is unchanged.

## Alternatives considered

- **Keep the China-only checks until the global server confirms the notification endpoints.** Rejected: the client already treats a 404 as "notifications unavailable" and rechecks every five minutes, so enabling them early costs one quiet request per check.
- **Gate by account region instead of desktop region.** Rejected: the product wants the same prompts in every region, so no region check remains.

## Consequences

A global account whose server lacks the notification endpoints sees no notifications and makes one request every five minutes. Subscribe prompts lead to the same subscription flow as in China.

## Verification

- Regression — `pnpm test:main src/main/services/cherryCloud/__tests__/CherryCloudNotificationService.test.ts`: a global account opens the notification stream.
- Regression — `pnpm test:renderer src/renderer/components/__tests__/UserAccountPanel.test.tsx src/renderer/components/composer/__tests__/ProviderQuotaNotice.test.tsx`: the global edition shows the Subscribe dot and the provider-quota Subscribe offer.
