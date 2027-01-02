# Agent Note: Adopt the Cherry Cloud catalog default silently after sign-in

Status: implemented

English | [中文](2026-12-22-cloud-default-model-on-sign-in.zh.md)

## Problem

Fresh installs seed the built-in `cherryai::qwen` model for the chat, quick assistant and translate defaults, and that model requires sign-in. A user who signs in to Cherry Cloud keeps it, or keeps an unset default, although the account can now use the model the Cloud catalog marks as default. The [plan activation note](../../archived/feature/2026-12-07-cloud-default-model-on-subscription.md) moves these defaults only when a paid plan becomes active and records that sign-in alone leaves them unchanged. Plan activation also announced that switch with a toast the user did not ask for. The product wants a signed-in user to start on the catalog default model without having to pick it, and without a notice.

## Decision

Model sync already reports the catalog's `is_default` model as `defaultModelId` when the account can use it for chat and translation; this decision does not change that derivation. By business contract, the `is_default` model is a free model that any signed-in user can use at no cost, so adopting it at sign-in is safe for every signed-in account, paid or not. When the main window (`useCherryCloudSubscriptionReminder`) sees a browser sign-in in this run, it waits for the first receipt in the new account scope whose model facts are fresh. If that receipt reports a `defaultModelId`, the window applies the existing adoption rule through `cherry_cloud.default_model.adopt`: defaults on a Cherry-provided model move to the catalog default, unset chat and translate defaults are filled, an unset quick assistant model stays unset, and models from other providers stay. The switch is silent: no toast, notice or dialog.

- Assistants and built-in Agents: they carry their own model, so changing the defaults alone leaves a new user on the shipped model in Chat and without a model on the Work page. The same request therefore also moves every assistant on `cherryai::qwen`, and every built-in Agent that is unset or on `cherryai::qwen`, to the adopted model. Agents move only when the account can use that model for Agents and its quota remains, because an Agent cannot send on a model without quota. When Auto is adopted on plan activation, assistants and built-in Agents on the catalog default move as well. Any other model, an unset assistant and Agents the user created stay unchanged. Onboarding also gives the built-in Agents the catalog default when they can use it and its quota remains, and otherwise the first available agent model. A model onboarding sets replaces the one this adoption assigned: the Agent model it picks replaces an adopted model on the built-in Agents, and a provider model the user chooses there replaces it on the seeded assistant and the built-in Agents.
- Trigger: the window must observe the `authorizing` phase before `signed-in`, which only a browser sign-in produces. A session already signed in when the window opens, a session restored at startup and a token refresh are not sign-ins.
- Retry: receipts whose model facts are unknown or stale keep the sign-in pending. The first fresh model facts settle it; a null default skips this sign-in, and nothing is adopted until the next sign-in. Sign-out cancels a pending sign-in. The window records the chat, translate and quick assistant defaults when it detects the sign-in; if any of them changed before the fresh facts arrive, the user has chosen and the sign-in adopts nothing.
- Plan activation: it no longer adopts the catalog default and shows no switch notice; its plan activated notice stays as it is. Adopting Auto on plan activation is specified separately in the Auto policy Spec (#28329) and implemented in #29780. This supersedes the plan activation adoption in the [plan activation note](../../archived/feature/2026-12-07-cloud-default-model-on-subscription.md), whose `defaultModelId` derivation and adoption rule stand. A sign-in whose first fresh receipt also shows a new paid plan adopts once, silently.
- Unchanged: the plan activated notice, the notification center and seeding. Both regions use the same rule. The `settings.subscription.default_model_switched` string is removed from every locale.
- Server field: Cloud API #392 (server commit 54baa14) restored `is_default` on `/v1/models` and its admin selection after #333 removed it. The feature relies on the server keeping `is_default` per the free default contract.

## Alternatives considered

- Keep sign-in unchanged, as the plan activation note decided: signed-in users stay on the built-in model or on an unset default.
- Adopt once per install with a persisted marker, as in #26016 and #26017: adds persistent state and cannot tell a seeded `cherryai::qwen` from a user's later pick. The existing rule only moves Cherry-provided models, which the catalog default is meant to replace.
- Adopt in main when the login callback completes: the renderer already observes the receipts that settle a sign-in, and the IPC route and rule exist.
- Keep plan activation adoption of the catalog default next to sign-in adoption: the free default is usable from sign-in, so activation would only repeat the switch, with a notice the product does not want.
- Wait for the first non-null default in the session: switches defaults later at a moment unrelated to the sign-in.
- Reuse the plan activation notice: the product asked for a silent switch at sign-in.

- Leave assistants and Agents to the user: the first conversations a new user opens would not use the default this decision adopts.
- Move assistants and Agents on any Cherry-provided model, as the defaults do: a user may have picked different Cloud models for different assistants, and each sign-in would discard those choices.

## Consequences

An assistant the user deliberately set to `cherryai::qwen` moves at sign-in, and one set to the catalog default moves to Auto on plan activation, because neither can be told apart from an untouched default. A signed-in user starts on the catalog default model without a notice, and the server chooses that model by setting `is_default`. Cloud API #392 restored `is_default` after #333 removed it; the server team confirmed it is deployed to production. A user who chose the built-in model or a Cherry Cloud model is moved at each sign-in, as plan activation did before. A main window that is not open while the user signs in in the browser, or that reloads during it, misses the `authorizing` phase and adopts nothing for that sign-in. A new subscriber stays on the free default until they pick a plan model themselves. A sign-in whose first model sync fails may adopt on a later refresh, but only if the user has not changed any default meanwhile. This supersedes the plan activation adoption and its statement that sign-in alone leaves defaults unchanged in the [plan activation note](../../archived/feature/2026-12-07-cloud-default-model-on-subscription.md); its `defaultModelId` derivation and adoption rule stand.

## Verification

- AC1 — `src/renderer/windows/main/hooks/__tests__/useCherryCloudSubscriptionReminder.test.tsx`: after `authorizing` then `signed-in`, for an unpaid and a paid account, the first fresh model facts request adoption of the default once, and no toast shows.
- AC2 — `src/renderer/windows/main/hooks/__tests__/useCherryCloudSubscriptionReminder.test.tsx`: a session signed in when the window opens, or restored after the window saw it signed out, requests no adoption.
- AC3 — `src/renderer/windows/main/hooks/__tests__/useCherryCloudSubscriptionReminder.test.tsx`: a first fresh model fact without a default, or a sign-out before fresh facts, skips the sign-in even when a later receipt reports a default.
- AC4 — `src/renderer/windows/main/hooks/__tests__/useCherryCloudSubscriptionReminder.test.tsx`: a plan activation without a sign-in requests no adoption of the catalog default, shows no switch notice and still shows the plan activated notice.
- AC5 — `src/main/services/cherryCloud/__tests__/defaultModelAdoption.test.ts`: Cherry-provided defaults move, unset chat and translate defaults are filled, other providers and an unset quick assistant model stay.
- AC6 — `src/renderer/windows/main/hooks/__tests__/useCherryCloudSubscriptionReminder.test.tsx`: a sign-in whose first fresh receipt also activates a plan requests adoption once, with only the plan activated notice.
- AC7 — `src/renderer/windows/main/hooks/__tests__/useCherryCloudSubscriptionReminder.test.tsx`: a default the user changes while the sign-in waits for fresh model facts makes that sign-in request no adoption.
- AC8 — `src/main/services/cherryCloud/__tests__/defaultModelAdoption.test.ts` and `src/renderer/windows/main/onboarding/__tests__/OnboardingPage.test.tsx`: the shipped assistant and Agent of a fresh install move at sign-in and to Auto on plan activation, user-chosen models and user-created Agents stay, Agents stay when the model is not offered for them or has no quota left, onboarding prefers a usable catalog default, and a model set in onboarding replaces an adopted one.
