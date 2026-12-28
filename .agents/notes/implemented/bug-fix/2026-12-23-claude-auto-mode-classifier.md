# Agent Note: Local Claude Code auto-mode classifier stability

Status: implemented

English | [中文](2026-12-23-claude-auto-mode-classifier.zh.md)

## Problem

In [#18261](https://github.com/CherryHQ/cherry-studio/issues/18261), Claude Code Auto permission mode failed closed and rejected tool calls whenever the safety classifier stalled, timed out, returned an empty body, or hit an incompatible upstream.

In Claude Agent SDK `0.3.350+` / `0.3.355`, Claude Code also stopped automatically falling back from server-side `safeguards` to the client-side XML classifier when a gateway omits `safeguard_results`. On local gateway routes, classifier calls were further destabilized by four mismatches:

1. Session-level `X-Cherry-Reasoning-Effort` overrode Claude Code's `thinking: { type: 'disabled' }`, consuming the classifier's `max_tokens` or 60-second `X-Stainless-Timeout` inside reasoning tokens and yielding empty `content: []` replies.
2. Stage 1 sends `stop_sequences: ['</block>']`, which caused `OPENAI_RESPONSES` upstreams to return HTTP 400 `UnsupportedFunctionalityError`.
3. Gateway requests defaulted to `maxRetries: 0`, a 20-minute idle timeout, and empty fallback lists, blocking API-key failover and configured `chat.retry.fallback_model_ids` recovery during upstream jitter.
4. Empty or malformed HTTP 200 classifier replies had no gateway-level recovery and caused Claude Code Stage 1 to fail closed with zero retries.

## Decision

1. Default `CLAUDE_CODE_AUTO_MODE_SERVER=0` on Cherry Studio local gateway routes in `agentSessionWarmup.ts` and `launchBinding.ts` while preserving explicit user env overrides and leaving `external-cli` unchanged. This restores the client-side XML classifier on third-party models until Anthropic's upstream sunset (`2027-02-16T18:00:00Z`).
2. Isolate all classifier hardening in a dedicated `/v1/messages` route interceptor (`claudeAutoModeClassifier.ts`) with pure helpers (`autoModeClassifier.ts`), keeping `proxyStream.ts` unchanged and exposing only generic optional controls (`reasoningEffortOverride`, `idleTimeoutMs`, `maxRetries`, `allowCallerFallbacks`) on `MessageConfig` / `prepareGatewayMessage.ts`.
3. When a local Claude auto-mode classifier request is detected (non-streaming Stage 1/2 XML classifier payload), the interceptor:
   - Forces `reasoningEffortOverride: 'none'` so session reasoning effort cannot re-enable thinking on classifier calls.
   - Strips `stop_sequences` when targeting `openai-responses` (including fallback models routed to `openai-responses`) and emulates stop-sequence truncation locally.
   - Tightens single-attempt idle timeout to 20 seconds within a 45-second overall budget, sets `maxRetries: 1`, and enables `allowCallerFallbacks: true` so trusted classifier requests can use API-key failover and `chat.retry.fallback_model_ids`.
   - Validates the returned XML verdict (`<block>yes|no</block>`) and retries once (preferring a configured fallback model) on empty or malformed HTTP 200 output, while keeping fail-closed safety intact if recovery still fails.
   - Logs structured diagnostics with stage, model, upstream HTTP status code, fallback usage, and duration.

## Alternatives considered

- **Pass through server-side `safeguards`:** rejected because third-party OpenAI/Anthropic-compatible providers do not return Anthropic's `safeguard_results` envelope.
- **Fabricate `<block>no</block>` on classifier outage:** rejected because turning fail-closed errors into synthetic approvals breaks Auto mode's security boundary.
- **Enable `askWhenAutoModeCannotCheck` alone:** rejected as a standalone fix because without `CLAUDE_CODE_AUTO_MODE_SERVER=0` it degrades every non-safe tool call in Auto mode into a manual confirmation prompt, and inside local classifier execution Claude Code still fails closed on request errors.
- **Build a host-side classifier in Cherry Studio:** deferred as a follow-up before the `2027-02-16` upstream sunset of `CLAUDE_CODE_AUTO_MODE_SERVER=0`.

## Consequences

- Auto mode resumes running the local XML classifier on Cherry Studio gateway routes, avoids reasoning-induced timeouts and `OPENAI_RESPONSES` HTTP 400 errors, and survives transient upstream errors or empty responses via bounded retry and fallback models.
- Fail-closed semantics are preserved: if every retry and fallback still fails or returns an invalid verdict, the gateway never synthesizes an allow response, and Claude Code still blocks the tool call rather than popping up a manual approval dialog.
- `CLAUDE_CODE_AUTO_MODE_SERVER=0` is time-bounded by Anthropic's upstream sunset (`2027-02-16T18:00:00Z`); a host-side classifier or SDK capability is required before upgrading past that cutover.

## Verification

- Regression — `pnpm test:main src/main/features/apiGateway/__tests__/autoModeClassifier.test.ts`: covers Stage 1/2 detection, forced thinking disable, `openai-responses` stop-sequence stripping and local truncation, empty/malformed 200 recovery onto fallback models, fail-closed preservation, and `allowCallerFallbacks` plumbing.
- Regression — `pnpm test:main src/main/ai/runtime/claudeCode/__tests__/agentSessionWarmup.test.ts src/main/ai/runtime/cli/__tests__/launchBinding.test.ts`: verifies `CLAUDE_CODE_AUTO_MODE_SERVER=0` defaults on gateway routes, honors explicit user overrides, and leaves `external-cli` untouched.
- Regression — `pnpm test:main src/main/ai/runtime/aiSdk/retry/__tests__/retryPolicy.test.ts src/main/ai/runtime/aiSdk/retry/__tests__/buildFallbackModels.test.ts`: verifies `allowCallerFallbacks` enables key failover and fallback models only when explicitly opted in while keeping default caller-owned gateway requests isolated.
