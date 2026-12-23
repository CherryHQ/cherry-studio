# Agent Note: Adopt the Cherry Cloud catalog default when a plan becomes active

Status: implemented

English | [中文](2026-12-07-cloud-default-model-on-subscription.zh.md)

Partially superseded by [Route Cherry Cloud Auto on the client from the server policy](../../proposed/feature/2026-12-16-cloud-auto-model-policy.md): plan activation moves defaults to Auto when the new plan's Auto policy marks `auto_model.is_default`, never to the catalog default, and shows no switch notice. The activation and eligibility rules below still apply.

## Problem

A new subscriber keeps whatever default model they had before paying, usually the built-in free model. The product wants subscribers to start on the model the service recommends, which the server will route automatically (Auto), and wants to change that recommendation without a client release.

## Decision

The full Cloud catalog marks at most one model with `is_default`. Model sync reports it as `defaultModelId` when the account can use it for chat and translation, otherwise null. When the main window observes a paid plan become active for the signed-in account, it moves the chat, quick assistant and translate defaults that point at a Cherry-provided model (the built-in CherryAI model or a Cherry Cloud model) to that model, and fills unset chat and translate defaults. An unset quick assistant model already follows the chat default, so it stays unset; Translate has no such fallback. A model from any other provider stays. When a default changes, a notice names the new model. The switch uses the receipt that announced the plan and runs only when that receipt's model facts are fresh.

## Alternatives considered

- Hard-code an `auto` model ID: the server could not point new subscribers at another model without a release.
- Always replace the defaults: overrides models the user chose from their own providers.
- Ask the user in the activation notice: adds a step most subscribers would accept anyway.

## Consequences

The server decides which model new subscribers start on by setting `is_default`. An account that is already paid at sign-in, or a plan noticed only after a restart, keeps its defaults. A stale model fact at activation skips the switch rather than retrying.

## Verification

- Regression — `src/main/services/cherryCloud/__tests__/CherryCloudService.test.ts`: `defaultModelId` follows `is_default` only for a model the account can use for chat and translation.
- Regression — `src/renderer/windows/main/hooks/__tests__/useCherryCloudSubscriptionReminder.test.tsx`: activation moves Cherry-provided defaults and unset chat and translate defaults to the catalog default and shows the notice, keeps another provider's model and an unset quick assistant model, and leaves an already-paid sign-in unchanged.
