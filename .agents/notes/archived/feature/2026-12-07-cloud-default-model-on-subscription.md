# Agent Note: Adopt the Cherry Cloud catalog default when a plan becomes active

Status: implemented

English | [中文](2026-12-07-cloud-default-model-on-subscription.zh.md)

Partially superseded by [Route Cherry Cloud Auto on the client from the server policy](../../proposed/feature/2026-12-16-cloud-auto-model-policy.md): plan activation moves defaults to Auto when the new plan's Auto policy marks `auto_model.is_default`, never to the catalog default, and shows no switch notice. The activation and eligibility rules below still apply.

## Problem

A new subscriber keeps whatever default model they had before paying, usually the built-in free model. The product wants subscribers to start on the model the service recommends, which the server will route automatically (Auto), and wants to change that recommendation without a client release.

## Decision

The plan activation trigger and its notice are superseded by the [sign-in note](2026-12-22-cloud-default-model-on-sign-in.md): plan activation no longer adopts the catalog default and shows no switch notice, and a browser sign-in adopts the free catalog default silently instead. Adopting Auto on plan activation is specified separately in the Auto policy Spec (#28329) and implemented in #29780. The `defaultModelId` derivation and the adoption rule below remain current; the rest of this section records the superseded plan activation decision.

The full Cloud catalog marks at most one model with `is_default`. Model sync reports it as `defaultModelId` when the account can use it for chat and translation, otherwise null. When the main window observes a paid plan become active for the signed-in account, it moves the chat, quick assistant and translate defaults that point at a Cherry-provided model (the built-in CherryAI model or a Cherry Cloud model) to that model, and fills unset chat and translate defaults. An unset quick assistant model already follows the chat default, so it stays unset; Translate has no such fallback. A model from any other provider stays. When a default changes, a notice names the new model. The switch uses the receipt that announced the plan and runs only when that receipt's model facts are fresh.

## Alternatives considered

- Hard-code an `auto` model ID: the server could not point new subscribers at another model without a release.
- Always replace the defaults: overrides models the user chose from their own providers.
- Ask the user in the activation notice: adds a step most subscribers would accept anyway.

## Consequences

The server decides which model new subscribers start on by setting `is_default`. Plan activation no longer adopts the catalog default; a browser sign-in, paid or not, adopts the catalog default silently, see the [sign-in note](2026-12-22-cloud-default-model-on-sign-in.md). Cloud API #392 restored `is_default` on `/v1/models` after #333 removed it; adoption relies on the server keeping it. While plan activation adopted, a stale model fact at activation skipped the switch rather than retrying.

## Verification

- Regression — `src/main/services/cherryCloud/__tests__/CherryCloudService.test.ts`: `defaultModelId` follows `is_default` only for a model the account can use for chat and translation.
- Regression — `src/main/services/cherryCloud/__tests__/defaultModelAdoption.test.ts`: the adoption rule moves Cherry-provided defaults and fills unset chat and translate defaults, and keeps another provider's model and an unset quick assistant model.
- Regression — `src/renderer/windows/main/hooks/__tests__/useCherryCloudSubscriptionReminder.test.tsx`: after the supersession, plan activation requests no adoption of the catalog default and shows no switch notice.
