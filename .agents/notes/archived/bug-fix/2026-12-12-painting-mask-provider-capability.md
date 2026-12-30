# Agent Note: Mask editing follows the provider's image adapter, not the model id

Status: implemented

English | [中文](2026-12-12-painting-mask-provider-capability.zh.md)

## Problem

The Paintings composer offers hard-mask editing whenever the model id is `gemini-nano-banana-3` (`src/renderer/pages/paintings/utils/paintingMask.ts`). The direct Gemini path carries the `BASE_IMAGE`/`MASK` pair through the patched `@ai-sdk/google` build, but the VertexAI provider resolves its image call to `@ai-sdk/google-vertex`, where `doGenerateGemini` throws "Gemini image models do not support mask-based image editing." before any request leaves the app. VertexAI users therefore see an Edit mask entry that cannot work (#26989).

## Decision

`supportsMaskedEditing` takes the selected provider as a second argument. The model id still has to be Nano Banana 3, and the provider's image adapter family must not be `google-vertex`. The family is read from the `openai-image-generation` endpoint when the provider declares one, otherwise from `defaultChatEndpoint`, which is the endpoint `resolveEffectiveEndpoint` falls back to for models without explicit `endpointTypes`. `PaintingComposer` receives the provider row from `usePaintingModelCatalog`, which already reads `/providers` for the selector, so the gate adds no query.

## Alternatives considered

- Patch `@ai-sdk/google-vertex` so the Vertex path honours the same `BASE_IMAGE`/`MASK` contract. That is the other direction the triage left open, and it changes the vendored patch set and the UPSCALE/MASK payload hunks instead of a capability check. It can land on its own later; the UI should not advertise the entry until it does.
- Match the `vertexai` preset id instead of the adapter family. The adapter family is what the request actually resolves through, a user-added Vertex instance only carries `presetProviderId`, and a preset remap would bypass an id check.
- Hide the button inside the image gallery. `maskEditable` already drives the gallery entry, the editor dialog and the SVG conflict block, so the gate belongs where that flag is derived.

## Consequences

VertexAI stops offering mask editing while every route that forwards the pair keeps it: direct Gemini, cherryin, dmxapi, aihubmix, new-api and OpenAI-compatible relays. An unresolved provider row keeps the previous model-level answer, so the entry does not flicker while the provider list loads. The editor dialog and the SVG conflict block inherit the same flag.

## Verification

- Regression — `pnpm exec vitest run --project renderer src/renderer/pages/paintings/utils/__tests__/paintingMask.test.ts` (6 passed). Covers the unresolved provider, the direct Gemini family, `google-vertex`, an OpenAI-compatible relay and the image-endpoint precedence.
- Regression — `pnpm exec vitest run --project renderer src/renderer/pages/paintings/components/__tests__/PaintingComposer.test.tsx` (45 passed). The new case renders a VertexAI provider over Nano Banana 3 with a reference image and asserts the mask entry is absent.
- `pnpm typecheck:web`, `oxlint --deny-warnings` and `oxfmt --check` run clean on the touched files.
