# Agent Note: Adopt the Cherry Cloud catalog default silently after sign-in

Status: implemented

English | [中文](2026-12-22-cloud-default-model-on-sign-in.zh.md)

## Problem

Fresh installs seed the built-in `cherryai::qwen` model for the chat, quick assistant and translate defaults, and that model requires sign-in. A user who signs in to Cherry Cloud keeps it, or keeps an unset default, although the account can now use the model the Cloud catalog marks as default. The [plan activation note](2026-12-07-cloud-default-model-on-subscription.md) moves these defaults only when a paid plan becomes active and records that sign-in alone leaves them unchanged. The product wants a signed-in user to start on the catalog default model without having to pick it.

## Decision

Model sync already reports the catalog's `is_default` model as `defaultModelId` when the account can use it for chat and translation; this decision does not change that derivation. By business contract, the `is_default` model is a free model that any signed-in user can use at no cost, so adopting it at sign-in is safe for every signed-in account, paid or not. When the main window (`useCherryCloudSubscriptionReminder`) sees a browser sign-in in this run, it waits for the first receipt in the new account scope whose model facts are fresh. If that receipt reports a `defaultModelId`, the window applies the existing adoption rule through `cherry_cloud.default_model.adopt`: defaults on a Cherry-provided model move to the catalog default, unset chat and translate defaults are filled, an unset quick assistant model stays unset, and models from other providers stay. The switch is silent: no toast, notice or dialog.

- Trigger: the window must observe the `authorizing` phase before `signed-in`, which only a browser sign-in produces. A session already signed in when the window opens, a session restored at startup and a token refresh are not sign-ins.
- Retry: receipts whose model facts are unknown or stale keep the sign-in pending. The first fresh model facts settle it; a null default skips this sign-in, and nothing is adopted until the next sign-in. Sign-out cancels a pending sign-in.
- Coinciding events: when the plan activation path adopts from the same receipt, it keeps its behavior and notice, and the sign-in path does nothing.
- Unchanged: plan activation and its notices, the notification center and seeding. Both regions use the same rule.
- Deployment dependency: Cloud API #333 (server commit 48793a7) removed `is_default` from `/v1/models`. This feature and plan activation adoption both need the server to keep returning `is_default` on the catalog. Without the field, `defaultModelId` is null and both are silent no-ops.

## Alternatives considered

- Keep sign-in unchanged, as the plan activation note decided: signed-in users stay on the built-in model or on an unset default.
- Adopt once per install with a persisted marker, as in #26016 and #26017: adds persistent state and cannot tell a seeded `cherryai::qwen` from a user's later pick. The existing rule only moves Cherry-provided models, which the catalog default is meant to replace.
- Adopt in main when the login callback completes: puts the second trigger away from the plan activation path it must yield to on the same receipt.
- Wait for the first non-null default in the session: switches defaults later at a moment unrelated to the sign-in.
- Reuse the plan activation notice: the product asked for a silent switch at sign-in.

## Consequences

A signed-in user starts on the catalog default model without a notice, and the server chooses that model by setting `is_default`. Until the server returns `is_default` on the catalog again, the sign-in switch does nothing in production, and neither does plan activation adoption. A user who chose the built-in model or a Cherry Cloud model is moved at each sign-in, as plan activation already does. A main window that is not open while the user signs in in the browser, or that reloads during it, misses the `authorizing` phase and adopts nothing for that sign-in. This partially supersedes the plan activation note's statement that sign-in alone leaves defaults unchanged.

## Verification

- AC1 — `src/renderer/windows/main/hooks/__tests__/useCherryCloudSubscriptionReminder.test.tsx`: after `authorizing` then `signed-in`, the first fresh model facts request adoption of the default once, and no toast shows.
- AC2 — `src/renderer/windows/main/hooks/__tests__/useCherryCloudSubscriptionReminder.test.tsx`: a session signed in when the window opens, or restored after the window saw it signed out, requests no adoption.
- AC3 — `src/renderer/windows/main/hooks/__tests__/useCherryCloudSubscriptionReminder.test.tsx`: a first fresh model fact without a default skips the sign-in even when a later receipt reports one.
- AC4 — `src/renderer/windows/main/hooks/__tests__/useCherryCloudSubscriptionReminder.test.tsx`: a plan activation on the same receipt requests adoption once and shows only its notice.
- AC5 — `src/main/services/cherryCloud/__tests__/defaultModelAdoption.test.ts`: Cherry-provided defaults move, unset chat and translate defaults are filled, other providers and an unset quick assistant model stay.
- AC6 — `src/renderer/windows/main/hooks/__tests__/useCherryCloudSubscriptionReminder.test.tsx`: the plan activation tests pass without changes.
