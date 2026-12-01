# Agent Note: Return to the desktop and adopt the Cloud default model after Cherry AI sign-in

Status: proposed

English | [中文](2026-11-30-cherry-cloud-sign-in-return.zh.md)

## Problem

Cherry AI sign-in opens the system browser. The loopback callback completes the exchange, and the browser then lands on the web `/login/complete` page. Main calls `showMainWindow()`, but the operating system usually leaves the browser in front, so users stay on the web page and must find the client themselves.

After sign-in, chat, assistants and the Agent creation wizard keep the seeded default `cherryai::qwen`. The Agent runtimes exclude that model, so the Agent wizard opens with an empty model field. The product wants every model picker to start on the free DeepSeek model that Cherry Cloud offers.

## Proposal

- **Return handoff.** On `desktop_result=success`, the web `/login/complete` page opens `cherrystudio://cherry-cloud/login-complete` and also shows an "Open Cherry Studio" button.
  - In `ProtocolService`, a dedicated `cherry-cloud` case answers that URL only by showing the main window. It drops other paths and never broadcasts the URL to renderers.
  - The URL carries no credentials. The loopback callback stays the only channel for the authorization exchange.
- **Catalog default.** A Cloud catalog model may carry `is_default: true`. Model sync reports `defaultModelId` only when that model is usable, free, and not quota-exhausted for the account, so the client hardcodes no model ID.
- **Adoption after sign-in.** After the post-sign-in model sync, `adoptCloudDefaultModel` runs once per install and replaces only seeded values, meaning empty values or `cherryai::qwen`:
  - When the default is in the `general` list, it replaces a seeded `chat.default_model_id`, quick or translate models still on `cherryai::qwen`, and the only assistant if it is still on `cherryai::qwen`.
  - When the default is in the `agent` list, it replaces the model of built-in agents (the assistant and support roles) whose model is empty or `cherryai::qwen`.
  - Values the user picked are never changed.
  - A stored `cherryai::qwen` looks the same whether it was seeded or chosen. Adoption therefore happens only once: after it succeeds, the Main persist-cache key `cherry_cloud.default_model_adopted` is set and later sign-ins skip adoption. A user who reselects `cherryai::qwen` keeps it.
  - Ordinary syncs never adopt.
- **Readers.** New chats, `AssistantService.create` and `ResourceCreateWizard` already read `chat.default_model_id`, so no renderer changes are needed.

## Alternatives considered

- **Have the loopback callback 303-redirect straight to the deeplink.** This needs no web change, but the browser shows a blank tab and an "Open Cherry Studio?" prompt instead of the success page.
- **Return the handoff code through the deeplink instead of loopback.** Rejected: any app can register a custom scheme and intercept the code. This reverses the move to loopback that CherryIN OAuth made in #20280.
- **Choose the model in the client by name, such as the first free model whose ID contains `deepseek`.** Rejected: it is brittle, and changing the default would require a client release.
- **Force the Cloud default on every sign-in.** Rejected: it overwrites models the user chose deliberately.
- **Record the marker as a Preference.** Rejected: it is not a user setting, and adding one needs the generated preference schema. Losing the cache marker only risks one repeat adoption.
- **Track which values were chosen explicitly.** Rejected: the stored value is the same whether seeded or chosen, and recording a provenance flag for every model reference is far broader than this feature.

## Acceptance criteria

- AC1 — Opening `cherrystudio://cherry-cloud/login-complete` brings the main window forward, and the URL never reaches renderers; other `cherry-cloud` paths do nothing (verification: unit)
- AC2 — Model sync reports `defaultModelId` only for a usable, free, not quota-exhausted catalog model marked `is_default` (verification: unit)
- AC3 — After sign-in, the seeded default, quick and translate models, the single seeded assistant, and seeded built-in agents move onto the Cloud default, within its `general`/`agent` availability (verification: unit)
- AC4 — Models the user picked, extra assistants, and user-created agents stay unchanged, including `cherryai::qwen` reselected after an earlier adoption and followed by another sign-in (verification: unit)
- AC5 — In a dev build signed in against a catalog that marks the DeepSeek free model, the web success page returns focus to the client, and new chats, Settings → Models and the Agent creation wizard start on that model (verification: Electron)

## Risks

- The behavior depends on two Cherry Cloud changes outside this repository: the `/login/complete` deeplink and the `is_default` catalog flag. Until both ship, the client changes have no effect.
- If the server marks a model that a runtime later rejects, built-in agents keep a model they cannot drive. The `agent` availability list limits that case.
- A user who explicitly picked `cherryai::qwen` before ever signing in is indistinguishable from a seed, so the one adoption replaces it.
- If `cache.json` is lost, the next sign-in may repeat the one adoption over values that still look seeded.
- An older client ignores `is_default`. Its unknown `cherry-cloud` host falls through to the renderer broadcast, which carries no credentials, and macOS still activates the app.
