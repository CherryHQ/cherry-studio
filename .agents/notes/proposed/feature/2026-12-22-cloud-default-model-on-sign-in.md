# Agent Note: Adopt the Cherry Cloud catalog default silently after sign-in

Status: proposed

English | [中文](2026-12-22-cloud-default-model-on-sign-in.zh.md)

## Problem

Fresh installs seed the built-in `cherryai::qwen` model for the chat, quick assistant and translate defaults, and that model requires sign-in. A user who signs in to Cherry Cloud keeps it, or keeps an unset default, although the account can now use the model the Cloud catalog marks as default. The [plan activation note](../../implemented/feature/2026-12-07-cloud-default-model-on-subscription.md) moves these defaults only when a paid plan becomes active and records that sign-in alone leaves them unchanged. Plan activation also announces that switch with a toast the user did not ask for. The product wants a signed-in user to start on the catalog default model without having to pick it, and without a notice.

## Proposal

Model sync already reports the catalog's `is_default` model as `defaultModelId` when the account can use it for chat and translation; this proposal does not change that derivation. By business contract, the `is_default` model is a free model that any signed-in user can use at no cost, so adopting it at sign-in is safe for every signed-in account, paid or not. When the main window sees a browser sign-in in this run, it waits for the first receipt in the new account scope whose model facts are fresh. If that receipt reports a `defaultModelId`, the window applies the existing adoption rule through `cherry_cloud.default_model.adopt`: defaults on a Cherry-provided model move to the catalog default, unset chat and translate defaults are filled, an unset quick assistant model stays unset, and models from other providers stay. The switch is silent: no toast, notice or dialog.

- Trigger: the window must observe the `authorizing` phase before `signed-in`, which only a browser sign-in produces. A session already signed in when the window opens, a session restored at startup and a token refresh are not sign-ins.
- Retry: receipts whose model facts are unknown or stale keep the sign-in pending. The first fresh model facts settle it; a null default skips this sign-in, and nothing is adopted until the next sign-in. Sign-out cancels a pending sign-in. The window records the chat, translate and quick assistant defaults when it detects the sign-in; if any of them changed before the fresh facts arrive, the user has chosen and the sign-in adopts nothing.
- Plan activation: it no longer adopts the catalog default and shows no switch notice; its plan activated notice stays as it is. Adopting Auto on plan activation is specified separately in the Auto policy Spec (#28329) and implemented in #29780. This supersedes the plan activation adoption in the [plan activation note](../../implemented/feature/2026-12-07-cloud-default-model-on-subscription.md), whose `defaultModelId` derivation and adoption rule stand. A sign-in whose first fresh receipt also shows a new paid plan adopts once, silently.
- Unchanged: the plan activated notice, the notification center and seeding. Both regions use the same rule. The `settings.subscription.default_model_switched` string is removed from every locale.
- Server field: Cloud API #392 (server commit 54baa14) restored `is_default` on `/v1/models` and its admin selection after #333 removed it. The feature relies on the server keeping `is_default` per the free default contract.

## Alternatives considered

- Keep sign-in unchanged, as the plan activation note decided: signed-in users stay on the built-in model or on an unset default.
- Adopt once per install with a persisted marker, as in #26016 and #26017: adds persistent state and cannot tell a seeded `cherryai::qwen` from a user's later pick. The existing rule only moves Cherry-provided models, which the catalog default is meant to replace.
- Adopt in main when the login callback completes: the renderer already observes the receipts that settle a sign-in, and the IPC route and rule exist.
- Keep plan activation adoption of the catalog default next to sign-in adoption: the free default is usable from sign-in, so activation would only repeat the switch, with a notice the product does not want.
- Wait for the first non-null default in the session: switches defaults later at a moment unrelated to the sign-in.
- Reuse the plan activation notice: the product asked for a silent switch at sign-in.

## Acceptance criteria

- AC1 — After a browser sign-in by a paid or unpaid account, the first fresh model facts with a default model request its adoption once and show no toast (verification: renderer)
- AC2 — A session already signed in when the main window opens, or restored after the window saw it signed out, triggers no adoption (verification: renderer)
- AC3 — When the first fresh model facts after a sign-in report no default, or the user signs out before they arrive, nothing is adopted for that sign-in, even if a later receipt reports one (verification: renderer)
- AC4 — Plan activation requests no adoption of the catalog default and shows no switch notice; its plan activated notice still shows (verification: renderer)
- AC5 — Adoption moves Cherry-provided defaults, fills unset chat and translate defaults, and keeps other providers' models and an unset quick assistant model (verification: unit)
- AC6 — A sign-in whose first fresh receipt also activates a plan requests adoption once and shows only the plan activated notice (verification: renderer)
- AC7 — A default the user changes while the sign-in waits for fresh model facts is kept: that sign-in requests no adoption (verification: renderer)

## Risks

- The server team confirmed that Cloud API #392 is deployed to production.
- A new subscriber stays on the free default until they pick a plan model themselves.
- A user who chose the built-in model or a Cherry Cloud model is moved at each sign-in, as plan activation did before.
- A main window that is not open while the user signs in in the browser, or that reloads during it, misses the `authorizing` phase and adopts nothing for that sign-in.
