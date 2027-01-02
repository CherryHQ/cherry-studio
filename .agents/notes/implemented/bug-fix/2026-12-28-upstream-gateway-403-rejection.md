# Agent Note: Report a gateway's own 403 page as a gateway rejection

Status: implemented

English | [中文](2026-12-28-upstream-gateway-403-rejection.zh.md)

## Problem

A gateway or firewall in front of a provider can answer with its own HTML `403 Forbidden` page, for example when replayed images make the request body too large. The API Gateway relayed that page to Claude Code as `authentication_error`. Claude Code then prefixed the text with `Failed to authenticate.`, the error card told the user to check API key permissions, and the diagnostics scan called the API key missing or invalid, although the provider never judged the key.

## Decision

- Replace a 403 HTML page, or an empty 403 body with a non-JSON content type, with one fixed message that names the gateway. The renderer recognizes that message because agent runtimes relay text, not structured fields. For a retry error it reads the final attempt, because the wrapper keeps the raw provider text.
- Name the request size as a likely cause only when the serialized request body is at least 1 MiB, the default nginx body limit.
- Keep HTTP 403 and send Anthropic clients `permission_error`. Only `authentication_error` makes Claude Code blame the credentials.
- Keep the provider's text and error type for a JSON 403. A plain-text 403 keeps its text and is sent as `permission_error`.
- Give the scan its own `provider-gateway-rejected` rule and exclude the same lines from `provider-auth-rejected`.
- Log the fixed message where a provider error's own text is redacted. Otherwise those lines carry only the 403 status, and the scan blames the key.

## Alternatives considered

- Mapping the rejection to HTTP 400, as the [proxy 413 fix](https://github.com/CherryHQ/cherry-studio/pull/26894) does, is unnecessary for the wording and makes Claude Code send the oversized request three times instead of once.
- Changing every 403 to `permission_error` would alter how a genuine provider JSON 403 is presented.
- A new error category would need handling in every consumer for one message. The existing `permission` and `payload` categories already fit.
- Always blaming the request size would mislead users whose network, region, or client is blocked.

## Consequences

The gateway's HTML no longer reaches the user. The size hint is a heuristic: a gateway with a limit below 1 MiB gets the general wording. The fixed message is matched as text, so changing it also requires updating the scan rule and its fixtures.

## Verification

- Regression — `src/main/features/apiGateway/__tests__/errors.http.test.ts`: an HTML 403 becomes `permission_error` with the fixed message, while a JSON 403 keeps its type and text.
- Regression — `src/main/ai/runtime/claudeCode/__tests__/nativeContract.test.ts`: the bundled Claude Code adds the authentication prefix only for `authentication_error` and sends a 403 request once.
- Regression — `src/shared/ai/__tests__/providerError.test.ts`: the size hint appears only for a large request body.
- Regression — `src/renderer/utils/__tests__/errorClassifier.test.ts`: every relay form of the message gets the gateway diagnosis without a link to provider settings.
- Regression — `src/main/ai/utils/__tests__/chatErrorContext.test.ts`: the log names a gateway page without its content, and a JSON 403 stays redacted.
- Regression — `src/main/services/diagnostics/scan/__tests__/rules.fixtures.test.ts`: gateway pages match only the gateway rule, and a JSON 403 matches only the credentials rule.
