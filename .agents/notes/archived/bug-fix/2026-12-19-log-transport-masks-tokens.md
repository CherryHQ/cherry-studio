# Agent Note: Log transport masks credential-shaped strings

Status: implemented

English | [中文](2026-12-19-log-transport-masks-tokens.zh.md)

## Problem

`LoggerService` wrote caller data to the log file after key-name redaction only where a call site remembered to apply it: the DataApi request-logger middleware passed bodies through `redactDeep`, and `sanitizeLogValue` itself redacted only `Error` text — against `key=value` shapes only, so an SDK error quoting a bare key slipped through too. A credential inside a free-text field — an API key pasted into an agent's instructions, a Bearer token in a header-like value — reached the file verbatim. The file is what matters in diagnostics mode (`CS_DIAGNOSTICS`), whose log ships inside the diagnostics bundle users share for support.

## Decision

`sanitizeLogValue` now masks recognized credential shapes in every string it writes to the file line — data, message, and the `Error` fields (`name`, `message`, `stack`, `code`, `reason`) — through `maskSecretTokens`: a recognized token keeps its first two and last four characters (`sk****6789`, `Bearer ab****2345`), a `key=value` secret keeps its key, and a PEM block is removed whole. The shapes are `SECRET_TOKEN_PATTERNS` — OpenAI and Anthropic `sk-…`, GitHub `ghp_…`, AWS keys, `Bearer`/`Basic`, PEM, `key=value` of 16 or more characters — extended with Google `AIza…` and JWT. Key-name redaction stays where it was, at the call sites that log user-supplied objects.

## Alternatives considered

Masking only in the request-logger middleware fixes one call site; the next log call that spreads a config object reopens the gap. Applying `redactDeep` at the transport blanks `{ promptTokens, completionTokens }` usage logs, since its `token` stem matches those keys. Dropping bodies from the request log loses the detail diagnostics exists to collect.

## Consequences

Every file line — dev, diagnostics and production alike — has recognized shapes masked; a developer no longer sees a full `sk-…` key in their own log file and reads it from the provider config instead. The dev console output is not masked. Arbitrary secrets and generic 40-character keys (S3 secret keys, WebDAV secrets) have no recognizable shape and stay unmasked: the services that hold them do not log their config objects and must keep it that way. Every `redactSecretTokens` consumer — the channel `OutputSanitizer`, the doctor, the diagnostics collectors — also learns the Google and JWT shapes. Each logged string costs a few regular-expression passes.

## Verification

- Regression — `src/shared/utils/__tests__/redaction.test.ts`: `maskSecretTokens` keeps a key's shape, a Bearer scheme and a `key=value` key, redacts PEM whole, recognizes Google and JWT shapes, and leaves ordinary diagnostic detail untouched; `redactSecretTokens` still replaces whole tokens when given a string.
- Regression — `src/main/core/logger/__tests__/LoggerService.test.ts`: a key in the message and in a data string is masked on the file line while counts and URLs survive; a key quoted by an `Error` is masked in `errorMessage` and `stack`.
- Regression — a Google key ending in `-` is still recognized, and a `$&` inside a masked value is not expanded back into the line.
- Regression — consumer suites that assert on redacted output or log lines (`OutputSanitizer`, `ChannelMessageHandler`, diagnostics collectors, `DoctorAgentService`, `NotificationService`, sentry log) pass unchanged.
