# Agent Note: Adopt the Cloud default model after Cherry AI sign-in

Status: proposed

English | [中文](2026-11-30-cherry-cloud-default-model.zh.md)

## Problem

After Cherry AI sign-in, chat, assistants and the Agent creation wizard keep the seeded default `cherryai::qwen`. The Agent runtimes exclude that model, so the Agent wizard opens with an empty model field. The product wants every model picker to start on the free DeepSeek model that Cherry Cloud offers.

Returning to the desktop after web sign-in is a separate decision, delivered in #26121.

## Proposal

- **Catalog default.** A Cloud catalog model may carry `is_default: true`. Model sync reports `defaultModelId` only when that model is usable, free, and not quota-exhausted for the account, so the client hardcodes no model ID. Each region's catalog decides its own default; a catalog without one changes nothing.
- **Adoption after sign-in.** After the post-sign-in model sync, `adoptCloudDefaultModel` runs once per install and replaces only seeded values, meaning empty values or `cherryai::qwen`:
  - When the default is in the `general` list, it replaces a seeded `chat.default_model_id`, quick or translate models still on `cherryai::qwen`, and the only assistant if it is still on `cherryai::qwen`.
  - When the default is in the `agent` list, it replaces the model of built-in agents (the assistant and support roles) whose model is empty or `cherryai::qwen`.
  - Values the user picked are never changed.
  - A stored `cherryai::qwen` looks the same whether it was seeded or chosen. Adoption therefore happens only once: after it succeeds, the Main persist-cache key `cherry_cloud.default_model_adopted` is set and later sign-ins skip adoption. A user who reselects `cherryai::qwen` afterwards keeps it.
  - Ordinary syncs never adopt.
- **Readers.** New chats, `AssistantService.create` and `ResourceCreateWizard` already read `chat.default_model_id`, so no renderer changes are needed.

## Alternatives considered

- **Choose the model in the client by name, such as the first free model whose ID contains `deepseek`.** Rejected: it is brittle, and changing the default would require a client release.
- **Gate adoption on the China edition in the client.** Rejected: the region's catalog already decides, and a client gate would need a release to enable another region.
- **Force the Cloud default on every sign-in.** Rejected: it overwrites models the user chose deliberately.
- **Record the marker as a Preference.** Rejected: it is not a user setting, and adding one needs the generated preference schema. Losing the cache marker only risks one repeat adoption.
- **Track which values were chosen explicitly.** Rejected: the stored value is the same whether seeded or chosen, and recording a provenance flag for every model reference is far broader than this feature.

## Acceptance criteria

- AC1 — Model sync reports `defaultModelId` only for a usable, free, not quota-exhausted catalog model marked `is_default` (verification: unit)
- AC2 — After sign-in, the seeded default, quick and translate models, the single seeded assistant, and seeded built-in agents move onto the Cloud default, within its `general`/`agent` availability (verification: unit)
- AC3 — After the first adoption, models the user picked, extra assistants, and user-created agents stay unchanged, including `cherryai::qwen` reselected and followed by another sign-in (verification: unit)
- AC4 — In a dev build signed in against a catalog that marks the DeepSeek free model, new chats, Settings → Models and the Agent creation wizard start on that model (verification: Electron)

## Risks

- The behavior depends on the Cherry Cloud `is_default` catalog flag. Until it ships, the client change has no effect.
- If the server marks a model that a runtime later rejects, built-in agents keep a model they cannot drive. The `agent` availability list limits that case.
- A user who explicitly picked `cherryai::qwen` before the first adoption is indistinguishable from a seed, so that adoption replaces it.
- If `cache.json` is lost, the next sign-in may repeat the one adoption over values that still look seeded.
- An older client ignores `is_default`.
