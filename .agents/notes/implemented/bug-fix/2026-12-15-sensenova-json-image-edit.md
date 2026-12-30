# Agent Note: JSON image-edit dialect for SenseNova-style vendors

Status: implemented

English | [中文](2026-12-15-sensenova-json-image-edit.zh.md)

## Problem

Custom OpenAI-compatible provider SenseNova (`https://token.sensenova.cn/v1`) serves text-to-image on `/v1/images/generations` but rejects every `/v1/images/edits` reference-image edit with `400 {error:{message:"invalid arguments", code:"3"}}`.

The generic `@ai-sdk/openai-compatible` image model POSTs OpenAI standard multipart/form-data (`image` file fields) for edits. SenseNova requires JSON `images: [{ image_url }]` (base64 data URL or public URL, up to 5, `n` only 1) plus vendor fields like `watermark` / `prompt_extend`. The multipart shape fails vendor validation before model parsing. The serialized error keeps `responseBody: null` by design (base64/credential redaction), so only `invalid arguments` surfaces.

## Decision

Add an explicit per-endpoint `imageEditDialect` (`openai-multipart` default, `json-images`) on `OPENAI_IMAGE_EDIT`:

- `EndpointDialectSchema` in `src/shared/data/types/provider.ts` and `packages/provider-registry/src/schemas/provider.ts` carry the new optional enum; `resolveEndpointDialect` defaults to `openai-multipart` and `resolveImageEditDialect(provider)` reads the edit endpoint.
- New `JsonImageEditModel` (`src/main/ai/provider/custom/jsonImageEdit/jsonImageEditModel.ts`) POSTs JSON to `/images/edits` with `images: [{ image_url }]` (via `fileToDataUrl`), `n`/`size`/`response_format` handling with the same `b64_json` default as the OpenAI patch — retrying once without it only when the 400/422 provider message itself ties an unknown/unsupported-parameter qualifier adjacently to `response_format` for edits (a bare mention, an unrelated "unsupported" elsewhere in the message, e.g. an invalid-value safety refusal or a sibling field such as `Unsupported field 'watermark' (received response_format=…)`, or an echoed `image_url`, is not enough) and that field was our own injected default (an explicit user/provider `response_format` is never retried away), never on a generic rejection, so a paid edit is not resubmitted blind — `url` fallback, max 5 input images and edit-only `n=1` enforcement, and `mask` rejected before submission (the dialect has no mask field). Canonical vendor keys are wire-mapped through the catalog `wireName` (`addWatermark` → `watermark`, `promptExtend` → `prompt_extend`, plain camelCase → snake_case; an explicit wire-ready key wins over its alias), and error messages are extracted via `getSafeProviderErrorMessage` (which also strips data URLs echoed inside the provider message text itself) so a vendor echoing the rejected `image_url` cannot persist reference bytes into `message`/stack logs. Text-to-image stays on `/images/generations` JSON and forwards `n` like the default model.
- `AiService.generateImage` selects the JSON model only when the dialect is `json-images`, input images exist, and the SDK path is `openai-compatible`. It also validates the requested count and mask before invoking AI Core: the SDK would otherwise split `n` into multiple `maxImagesPerCall = 1` paid calls, each passing the model's own `n=1` guard. No blind 400 retry: the same paid edit has ambiguous outcome across shapes.
- A 400 on multipart edits augments the safe `APICallError` message with a localized hint to try the JSON dialect — only on the `openai-compatible` path, which is the only one that can honor the setting. `getSafeProviderErrorMessage` preserves guidance appended to the provider's extracted message, so the hint survives serialization while `responseBody` codes still drive error classification; `responseBody`/`requestBodyValues` stay redacted.
- Renderer `ProviderImageEndpointFields` exposes the dialect select; the JSON option (not the whole select, so a persisted `json-images` can always be reverted to multipart) is disabled with an explanation when the provider's image adapter is not `openai-compatible` or the preset never reaches that SDK path (always-job transports, and silicon/doubao whose image models resolve to their own extension provider) (`supportsJsonImageEditDialect`); masked editing is hidden only where the selected JSON dialect can take effect (the resolved image adapter is `openai-compatible`, or provider-level eligibility falls back to it); on native paths it cannot activate on (e.g. built-in Gemini's `google` adapter) a persisted `json-images` value is inert and masks remain available. `read/mergeProviderImageEndpointDraft` persist it as an endpoint dialect delta (multipart drops the override). Locales add `settings.provider.image_endpoints.image_edit_dialect.*` (translated in every catalog) plus the `paintings.json_image_edit.*` main-process messages.

## Alternatives considered

- Blind multipart→JSON retry on 400: rejected — ambiguous paid-edit outcome and different security handling (maintainer note on #21316).
- SenseNova-only preset/transport: rejected — several vendors use JSON `images`/`image_url`; a generic dialect covers custom providers without new presets.
- Restore raw `responseBody`: rejected — would leak base64 bytes and credentials; the safe message plus hint preserves diagnostics.

## Consequences

Default behavior is unchanged (multipart). JSON edits enforce max 5 images and `n=1` (validated in `AiService` before any request), reject masked edits before submission, and forward vendor extras (`watermark`, `prompt_extend`, `size`, passthrough bag) as JSON fields. Job transports keep their own envelopes; only the direct `openai-compatible` SDK path branches.

## Verification

- Regression — `jsonImageEditModel.test.ts`: JSON `/images/edits` shape, generations path, vendor extras, `response_format` retry only when the rejection ties an unknown/unsupported-parameter qualifier to `response_format` for edits (generic 400/422 edits, bare mentions, unrelated unsupported/unknown wording, and echoed-image messages are submitted once) with original error, `>5`/`n!=1` rejection, `b64_json`→`url` fallback — 18 passed.
- Regression — `sensenova.boundary.test.ts`: endpoint-constant multipart vs JSON divergence, dialect default/selection, input limits, redaction (message surfaces `invalid arguments`, serialized `responseBody/requestBodyValues null`, no base64/secret), generations path unchanged — 5 passed.
- Regression — `providerImageEndpoints.test.ts` (+2 dialect cases), `openaiCompatibleImagePatch.test.ts`, `doubao.boundary.test.ts`, full `AiService.test.ts` (201), `ProviderService.readMerge`, `customProviderCreation`, `ProviderEditorDrawer`, `registry-utils` (105 total), `provider-registry` (696) — all passed.
- Regression — `tsc --noEmit` clean; `oxlint --deny-warnings` clean on touched files; `pnpm docs:check` green.
- Regression — review fixes (#27917): zero-request `AiService` rejection for `n != 1`/masked JSON edits, canonical vendor wire names end-to-end through `AiService.generateImage` with captured HTTP (JSON and default multipart routes), appended-hint preservation with code classification intact, echo-safe error messages, translated locales, and the selector disabled for non-`openai-compatible` adapters (including always-job presets and the silicon/doubao image-extension presets).
- Regression — live SenseNova edit remains unverified (no vendor key in CI); mocked wire shapes match the documented JSON request.
