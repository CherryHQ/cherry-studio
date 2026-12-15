# Agent Note: JSON image-edit dialect for SenseNova-style vendors

Status: implemented

English | [中文](2026-12-15-sensenova-json-image-edit.zh.md)

## Problem

Custom OpenAI-compatible provider SenseNova (`https://token.sensenova.cn/v1`) serves text-to-image on `/v1/images/generations` but rejects every `/v1/images/edits` reference-image edit with `400 {error:{message:"invalid arguments", code:"3"}}`.

The generic `@ai-sdk/openai-compatible` image model POSTs OpenAI standard multipart/form-data (`image` file fields) for edits. SenseNova requires JSON `images: [{ image_url }]` (base64 data URL or public URL, up to 5, `n` only 1) plus vendor fields like `watermark` / `prompt_extend`. The multipart shape fails vendor validation before model parsing. The serialized error keeps `responseBody: null` by design (base64/credential redaction), so only `invalid arguments` surfaces.

## Decision

Add an explicit per-endpoint `imageEditDialect` (`openai-multipart` default, `json-images`) on `OPENAI_IMAGE_EDIT`:

- `EndpointDialectSchema` in `src/shared/data/types/provider.ts` and `packages/provider-registry/src/schemas/provider.ts` carry the new optional enum; `resolveEndpointDialect` defaults to `openai-multipart` and `resolveImageEditDialect(provider)` reads the edit endpoint.
- New `JsonImageEditModel` (`src/main/ai/provider/custom/jsonImageEdit/jsonImageEditModel.ts`) POSTs JSON to `/images/edits` with `images: [{ image_url }]` (via `fileToDataUrl`), `n`/`size`/`response_format` handling with the same `b64_json` default and 400/422 retry as the OpenAI patch, `url` fallback, max 5 images and `n=1` enforcement, and `mask` as unsupported warning. Text-to-image stays on `/images/generations` JSON.
- `AiService.generateImage` selects the JSON model only when the dialect is `json-images`, input images exist, and the SDK path is `openai-compatible`. No blind 400 retry: the same paid edit has ambiguous outcome across shapes.
- A 400 on multipart edits now augments the safe `APICallError` message with a hint to try the JSON dialect, while `responseBody`/`requestBodyValues` stay redacted.
- Renderer `ProviderImageEndpointFields` exposes the dialect select; `read/mergeProviderImageEndpointDraft` persist it as an endpoint dialect delta (multipart drops the override). Locales add `settings.provider.image_endpoints.image_edit_dialect.*`.

## Alternatives considered

- Blind multipart→JSON retry on 400: rejected — ambiguous paid-edit outcome and different security handling (maintainer note on #21316).
- SenseNova-only preset/transport: rejected — several vendors use JSON `images`/`image_url`; a generic dialect covers custom providers without new presets.
- Restore raw `responseBody`: rejected — would leak base64 bytes and credentials; the safe message plus hint preserves diagnostics.

## Consequences

Default behavior is unchanged (multipart). JSON edits enforce max 5 images and `n=1`, ignore `mask` with a warning, and forward vendor extras (`watermark`, `prompt_extend`, `size`, passthrough bag) as JSON fields. Job transports keep their own envelopes; only the direct `openai-compatible` SDK path branches.

## Verification

- Regression — `jsonImageEditModel.test.ts`: JSON `/images/edits` shape, generations path, vendor extras, `response_format` retry with original error, `>5`/`n!=1` rejection, `b64_json`→`url` fallback — 6 passed.
- Regression — `sensenova.boundary.test.ts`: endpoint-constant multipart vs JSON divergence, dialect default/selection, input limits, redaction (message surfaces `invalid arguments`, serialized `responseBody/requestBodyValues null`, no base64/secret), generations path unchanged — 5 passed.
- Regression — `providerImageEndpoints.test.ts` (+2 dialect cases), `openaiCompatibleImagePatch.test.ts`, `doubao.boundary.test.ts`, full `AiService.test.ts` (201), `ProviderService.readMerge`, `customProviderCreation`, `ProviderEditorDrawer`, `registry-utils` (105 total), `provider-registry` (696) — all passed.
- Regression — `tsc --noEmit` clean; `oxlint --deny-warnings` clean on touched files; `pnpm docs:check` green.
- Regression — live SenseNova edit remains unverified (no vendor key in CI); mocked wire shapes match the documented JSON request.
