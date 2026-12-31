# Agent Note: Preserve subagent failures and share model retry status

Status: implemented

English | [中文](2026-11-19-subagent-retry-error-projection.zh.md)

## Problem

CherryAI rejects excess concurrent model requests with HTTP 429 and `CONCURRENCY_LIMITED`. Pi Durable retains the original failure in native history, but a child assistant message with no content projected to an empty successful product row. Reopening the child showed an unknown error or no response instead of the provider's reason. Native retry also bypassed Cherry's shared retry status.

## Decision

Completed runtime messages may carry their own model error. Child projection appends the existing `data-error` part to live and recovered content. Historical attempt errors remain visible; native input/run outcomes alone decide the task's final status, so a later successful run is not marked failed by an older error.

Desktop Pi and Pi Durable disable native provider retries. Internal object calls use the existing `ai-retry` wrapper through the caller-owned single-step SDK path, with three retries after the first attempt on the same provider and model. The wrapper surrounds provider middleware; SDK built-in retry and key/model fallback are disabled. Retry remains bounded to failures before content, and cancellation stops backoff. Exhaustion preserves the final upstream error, including its status and body.

Streaming caller requests emit the same stable `data-retry` status as chat. A typed object-transport callback forwards status outside native protocol events, and the desktop binding identifies the native call owner. Root streams and independent child views reconcile their own latest status. Success, failure and cancellation clear it. Child status is applied after archive reconciliation and is never written to native or product history. Event timing follows the existing wrapper: retry notification arrives after backoff when the next attempt is selected.

This updates the retry boundary in [SDK forwarding](../architecture/2026-11-09-gateway-sdk-forwarding.md) and [object transport](../architecture/2026-11-18-agent-object-transport.md). Public HTTP gateway requests retain their no-retry policy; native scheduling, tools, context and recovery remain with the harness.

[Model retry](../../../../docs/dev/references/ai/model-retry.md#output-token-limits) also recovers from a provider's output-budget rejection in Chat and trusted Work requests. Catalog limits can differ from the serving endpoint's limits. The retry uses the failed provider request to confirm that changing the SDK option can lower the budget, then retries the same call with a smaller value. This keeps provider middleware and retry status in the existing execution path. [Work reports](https://github.com/CherryHQ/cherry-studio/issues/20240) and [Chat reports](https://github.com/CherryHQ/cherry-studio/issues/22197) capture the observed provider errors.

The official DeepSeek Chat Completions route can reject an out-of-range `max_tokens` while decoding the request. The `u32` diagnostic describes the wire type and gives no model ceiling. For `deepseek-flash`, retry with the model registry ceiling, currently [393,216 tokens](https://api-docs.deepseek.com/api/create-chat-completion/) when the rejected field came from the SDK budget. A captured SDK request covers this [Work failure](https://github.com/CherryHQ/cherry-studio/issues/26372) and verifies that an identical rejection from a relay does not trigger this repair.

Chat Completions resolves competing output-budget fields before dispatch. An explicit completion budget owns the field and takes precedence over the legacy budget. The compatibility transform recognizes OpenAI-prefixed relay aliases while preserving the wire model ID. Custom body passthrough applies the same rule after merging fields. [Dual-field rejection](https://github.com/CherryHQ/cherry-studio/issues/24988) and [legacy-field rejection](https://github.com/CherryHQ/cherry-studio/issues/18765) are tracked separately.

Unknown compatible endpoints can require the completion field even when the model name gives no signal. The retry wrapper recognizes explicit field rejections and selects one body correction using the captured outgoing budget fields. The correction preserves the budget, follows the existing attempt limit, and stays scoped to the active model call.

## Alternatives considered

- Keep native retries: loses the shared model retry/status path and risks multiplying attempts if gateway retry is also enabled.
- Use SDK built-in retry beside `ai-retry`: creates a second retry owner and does not cover all pre-content stream failures.
- Infer final child status from historical error parts: incorrectly marks a successful later run as failed.
- Persist retry status or encode it into native protocol events: leaks temporary presentation into replay or saved history.

## Consequences

Provider concurrency limits still apply. Recoverable failures may succeed after bounded retries; permanent limits remain failed with their original reason. Partial output is not replayed. No new retry preference, native task restart or database migration is introduced.

## Verification

- Regression — `ChildThreadProjection.test.ts` and native Durable `projection.test.ts` preserve empty/partial failures across live projection, archive and reopening, without overriding later successful native outcomes.
- Regression — `gatewayIntegration.test.ts` uses real gateway execution against a loopback provider to verify retry recovery, four-attempt exhaustion with the final 429 body, cancellation, partial-stream non-replay and retry/settled events.
- Regression — `gatewayIntegration.test.ts` exercises output-budget reduction on Chat, Pi and the trusted Anthropic gateway path. `createRetryableWrap.test.ts` covers provider ceilings, decrement and exhaustion, cancellation, and retaining the lower budget across a transient error.
- Regression — A patched ai-retry 1.11.1 uses the options that opened a failed stream. Wrapper tests cover a reduced stream followed by a 503 or another ceiling, and OpenAI wire captures verify provider override precedence and shared retry accounting after key failover.
- Regression — `singleStep.test.ts` proves caller model wrapping executes retries without stacking SDK retries or local tools; `PiDurableRuntimeConnection.test.ts` proves native root and child retries are disabled.
- Regression — Pi and Pi Durable connection tests route root and two concurrent child retry statuses independently; child projection tests keep only the latest live status and exclude it from the archive.
- Regression — Isolated Electron with aimock 1.48.0 ran 20 native children: 15 completed and five exhausted their retry budget. Root and child retry indicators appeared, updated and cleared; reopening retained the original concurrency error and no retry indicator. Read-only SQLite inspection found no `data-retry` parts in the root or 20 child archives. This is local simulated-provider evidence, not a production release claim.
