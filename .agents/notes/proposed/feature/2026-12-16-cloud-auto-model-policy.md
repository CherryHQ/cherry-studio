# Agent Note: Route Cherry Cloud Auto on the client from the server policy

Status: proposed

English | [中文](2026-12-16-cloud-auto-model-policy.zh.md)

## Problem

Cherry Cloud used to route a catalog model named `auto` on the server and marked the recommended model with `is_default` in `/v1/models`. Cloud API #333 removes both. It adds `GET /v1/auto-model/policy` instead: the client receives a virtual Auto entry and, per task profile, an ordered list of real models, then picks the real model for each turn, retries before the first token, and records the model that answered. The protocol is `docs/protocol/auto-model-policy.md` in the Cloud API repository.

The desktop has no client routing. [Adopt the Cherry Cloud catalog default](../../implemented/feature/2026-12-07-cloud-default-model-on-subscription.md) still reads `is_default`, so it finds no default once the server change ships. A user whose default is `cherryai-subscription::auto` finds it delisted after the next catalog refresh and must pick another model, and nothing offers Auto again.

## Proposal

- **Policy fetch (main).** `CherryCloudService` fetches the policy with the device signature when signed in and the client HMAC when signed out, through the existing signed request helpers. It keeps the last good result in memory, keyed by Cloud origin and session scope, refreshes it every `refresh_interval_seconds`, and refetches immediately when sign-in, plan, or AMD activation changes. Concurrent requests for one identity share one fetch. A network error keeps the previous result for the same identity and honours `Retry-After`. A 401 enters the existing session recovery, and a 409 `REQUEST_REPLAYED` refetches with a new request ID. The policy is exposed to the renderer as another fact on the account receipt.
- **Supported policies.** Only `schema_version: 1` with `router_mode: "policy"` is used. `enabled: false`, an unknown version or mode, and a 404 from an older server all hide Auto and clear its per-conversation memory for that identity. Unknown capabilities and error kinds are ignored conservatively.
- **Virtual entry.** Model sync keeps one `cherryai-subscription::auto` model row while the policy is enabled. Messages reference models by foreign key, so the virtual entry needs this row. The row's description and capability chips come from `auto_model`. Its name is the client's localized "Default" (默认 in Chinese), not the server's `auto_model.display_name`, which stays "auto". Its capabilities are the union of the candidates, and its context window and output limit are their maxima. The selector lists it with the other Cherry Cloud models. `auto_model.is_default` preselects it only where the user has not chosen a model.
- **Per-turn plan (main).** When the resolved model is the Auto row, AiService builds a plan before sending:
  - *Profile.* Agent turns and turns that run tools use `agent`, translation uses `translate`, and the quick assistant uses `quick` (falling back to `chat`). Everything else uses `chat`. A missing profile falls back to `default_profile`.
  - *Hard filter.* A candidate must support every capability the turn needs: images, files, function calls, and reasoning when the user requires it. Its `max_output_tokens` must cover the turn's requested output tokens, the estimated input plus requested output must fit its context window, and its endpoint type must be supported. The same filter applies to fallback models.
  - *Order.* Candidates that also match their own rule (context bounds, required capabilities, `when_reasoning`) come first. Then come the remaining callable candidates, then the `fallback_model_ids` that the current catalog can resolve and the account can call.
  - *Stickiness.* A conversation that answered on a model keeps preferring it while the policy allows (`upgrade_only` or `conversation`), so the prompt-cache prefix survives. With `reset_on_policy_revision_change`, a new `(scope, plan_id, revision)` drops that preference. The memory is disposable Cache state keyed by conversation.
- **Fallback.** The plan's attempts run in order, capped at `fallback.max_attempts`. A first-content gate wraps each attempt's stream and holds it back until the first generated part arrives: text, a renderable reasoning part, tool-call data, or a complete non-streamed result. Headers, heartbeats, empty deltas, role frames and usage-only frames do not count. Before that, a failed request or a stream that rejects may move to the next attempt. Once a generated part has been forwarded, the attempt is locked: any later error, including a rejected stream read, ends the turn on that attempt with the content kept and is never re-routed. The gate does not rely on `createRetryableWrap`'s cross-model fallback, which can retry after content has reached the caller when the stream itself rejects; it reuses the wrapper's error classification and per-attempt usage recording. Fallback happens only for the error kinds in `retry_on_errors`. Cherry error codes are classified first, and upstream 5xx/timeout only when the response carries no code. A 400, 401, 403, 409, 426 or a cancel stops without fallback. A rate limit waits for `Retry-After` instead of switching. Each attempt gets its own request ID and idempotency key.
- **Display.** While Auto is selected, the composer shows the localized "Default" name. The assistant message records the model that produced it in its snapshot and stats, and the header shows that model next to the Auto name captured when the turn started. Tokens, TTFT, TPS and the cost estimate use the producing model. While the client switches models before the first token, the placeholder shows "Switching to {model}". When every attempt fails, the message shows the final error and the draft is kept.
- **Default on subscription.** Adoption reads `auto_model.is_default` from the policy instead of the catalog's `is_default`, and moves Cherry-provided defaults to the Auto row under the same rules as today.
- **Agents.** Auto is offered only to runtimes that send through AiService and the in-process gateway. External CLI agents keep a real model.
- **Out of scope.** `router_mode: "hybrid_classifier"`, and continuing a stream on another model after the first token.

## Alternatives considered

- **Keep the server alias `auto`.** The server team has removed it in #333, and an alias cannot show the producing model or apply client-side capability checks.
- **Resolve Auto only once, when the user picks it.** This loses per-turn capability, context and health routing, and the fallback before the first token.
- **Use `createRetryableWrap`'s cross-model fallback as is.** It records usage per attempt, but a stream that emits text and then rejects can still be retried on another model, mixing output and charging twice. The Auto attempt loop adds the first-content gate and reuses the wrapper's classification and usage recording.
- **Persist per-conversation stickiness in the database.** Losing it only costs one prompt-cache miss, so the Cache tier is sufficient.

## Acceptance criteria

- AC1 — Signed in and signed out, the client fetches the policy with the correct signature, reuses it per identity until `refresh_interval_seconds`, refetches immediately after sign-in, sign-out or plan change, and handles 401, 409 `REQUEST_REPLAYED`, network errors and `Retry-After` as specified (verification: unit)
- AC2 — `enabled: false`, an unsupported `schema_version` or `router_mode`, and a 404 hide the Auto entry, clear Auto stickiness for that identity, and leave existing real-model selections and drafts untouched (verification: unit)
- AC3 — With an enabled policy, the model selector lists Auto with the localized "Default" name, the server description and capability chips, and `auto_model.is_default` preselects it only where no model was chosen (verification: renderer)
- AC4 — For chat, agent, translate and quick-assistant turns, Auto picks the first candidate of the matching profile that meets capability, reasoning, output limit, context and endpoint requirements, then relaxed candidates, then resolvable fallback IDs that meet the same requirements (verification: unit)
- AC5 — A failure before the first generated content falls back to the next attempt only for configured error kinds and within `max_attempts`; 400, 401, 403, 409, 426 and cancellation stop without fallback, and once generated content has been forwarded, no later error, including a stream that rejects after emitting text, is re-routed (verification: unit)
- AC6 — `upgrade_only`, `conversation` and `none` stickiness and `reset_on_policy_revision_change` behave as the protocol pseudocode describes (verification: unit)
- AC7 — An Auto turn's assistant message shows the producing model and the Auto name, and its tokens, TTFT, TPS and cost use the producing model, including after a fallback (verification: renderer)
- AC8 — When a paid plan becomes active, default adoption uses `auto_model.is_default` from the policy, and no code path reads catalog `is_default` (verification: unit)
- AC9 — Against the Shanghai dev Cloud with a signed-in account, a chat turn and an agent turn on Auto succeed on a real model and record it, and a disabled policy hides the entry (verification: Electron)

## Risks

- **Rollout order.** If the server ships #333 to production before a desktop release contains this work, released clients that adopted `auto` fail and `is_default` adoption stops. The server should keep the `auto` alias and `is_default` until such a release is out, or the release must ship first.
- **Token estimates.** Estimates are approximate. A turn near a context boundary may pick a model that the server then rejects, and the fallback covers that case only when the error kind is configured.
- **Duplicate billing.** Attempts that time out may already have been billed upstream. Fallback happens only before the first token and is capped at `max_attempts`.
- **Dev verification.** It needs a desktop sign-in registration for `cloud-dev.cherry-ai.com` in staging Config Service. Today the signed-out dev policy is disabled because no dev model is open to guests.
