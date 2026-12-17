# Agent Note: Name the internal gateway when it refuses a Codex request

Status: implemented

English | [中文](2026-12-13-api-gateway-403-attribution.zh.md)

## Problem

A Work conversation on the OpenAI Codex runtime could be served `200` on `POST /v1/responses` by Cherry Studio's internal API gateway and then have every later request in that same conversation refused by the same gateway in 0–1 ms with a bare `403 {"error":"Forbidden"}`, without the request ever leaving the machine. The conversation surfaced that refusal as a provider permission problem, so the user was sent to check the provider plan and API key, and the only trace in the logs was the status code. Which of the gateway's checks refused the request — an unknown internal credential, a method, path or model outside the credential's scope — could not be recovered from the report.

## Decision

The gateway keeps every authentication and scope decision exactly as it was: a missing credential is still `401`, an invalid public-surface key is still `403 Forbidden`, and a scoped internal credential is still accepted only when the request is `POST`, targets a path in the credential's scope and carries the scoped model.

What changes is attribution and observability:

- Internal-surface refusals carry one shared marker, `INTERNAL_GATEWAY_FORBIDDEN_ERROR`, defined once in `src/shared/utils/apiGateway.ts`, plus a machine-readable reason (`invalid_internal_credential`, `scope_method_mismatch`, `scope_path_mismatch`, `scope_model_mismatch`) and, for a model mismatch, the expected and presented model ids.
- Only the marker reaches the client. The reason and model ids stay in the gateway log: one structured warning per internal `403`, with method, pathname, reason and the model pair, and never tokens, authorization headers, query strings or bodies. `401` probes stay silent.
- The shared error classifier maps the exact marker to `unknown` instead of `permission`, so the error block shows the verbatim local error and offers no provider-settings navigation. Ordinary upstream `403`s still classify as `permission`.

## Alternatives considered

Raising this to a new error category, heading or i18n key would duplicate the existing path where an error with no recovery target is classified `unknown` and rendered verbatim; the marker plus one classifier branch is smaller and keeps upstream provider errors untouched.

Fixing the continuity failure in the same change — refreshing the scoped credential on a session event, or letting the lease mutate its scoped model — was rejected: the reporter never reproduced the bug, the diagnostic package cannot say which check refused, and widening or re-issuing the scope on speculation would weaken the authorization boundary that the Issue requires us to keep. The scoped model is part of that boundary, so mutating it after the client switches models would also mask model drift.

Tests that only re-assert decisions already covered by the routes integration suite were deliberately not added; the renderer test exists because it is the only assertion that the user-facing error stops pointing at provider settings.

## Consequences

A refusal originating in the internal gateway now names the gateway in the conversation. The next occurrence is diagnosable from the log without a new build, because the warning records which check refused. Nothing about an already-refused conversation changes: this is the attribution and diagnostic prerequisite, not the continuity fix. Log volume grows by exactly one warning per internal `403`.

## Verification

- Regression — `src/main/features/apiGateway/middleware/__tests__/auth.test.ts`: internal refusals carry the marker and reason; public `403` and missing-credential `401` are unchanged; scope method, path and model mismatches are covered, including a non-string `body.model`.
- Regression — `src/main/features/apiGateway/routes/__tests__/routes.integration.test.ts`: a matching scoped credential still gets `200`; mismatched model, mismatched path and revoked credentials get `403` with the wire-level literal body; the model mismatch emits exactly one warning with the model pair and no token material; an unauthenticated `401` emits no warning.
- Regression — `src/shared/utils/__tests__/errorCategory.test.ts`: the marker inside a Codex-shaped `unexpected status 403 Forbidden: {...}` message classifies as `unknown`; a plain upstream `403` still classifies as `permission`.
- Regression — `src/renderer/components/chat/messages/blocks/__tests__/ErrorBlock.test.tsx`: a serialized error carrying the marker renders the `unknown` diagnosis, not `permission`, keeps the verbatim gateway text and offers no provider-settings button. Reverting the classifier change makes this test fail with the `permission` heading and a `Go to Settings` button.
