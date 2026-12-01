---
description: Data-driven image-generation params — registry supports to form fields, canonical bag to vendor wire via WireProfile
sources:
  - packages/provider-registry/src/creators/bytedance.ts
  - packages/provider-registry/src/schemas/imageParamCatalog.ts
  - packages/provider-registry/src/utils/imageCapabilities.ts
  - packages/provider-registry/src/utils/buildImageRequestParamsSchema.ts
  - packages/provider-registry/scripts/upstream.ts
  - src/shared/ai/seedreamImageContract.ts
  - src/main/ai/AiService.ts
  - src/main/ai/utils/prepareImageRequest.ts
  - src/main/ai/utils/executeImageRequest.ts
  - src/main/ai/tools/generateImageTool.ts
  - src/renderer/pages/paintings
  - src/main/ai/provider/imageConnection.ts
  - src/main/ai/provider/imageExecutionTarget.ts
  - src/main/ai/provider/imageSdk.ts
  - src/main/ai/provider/custom/wire/wireProfile.ts
  - src/main/ai/provider/custom/imageTransport.ts
  - src/main/ai/provider/custom/imageTransportRuntime.ts
  - src/main/ai/provider/custom/tasks/imageGenerationJobHandler.ts
  - src/main/ai/utils/imageResults.ts
  - src/main/services/paintingGeneration.ts
  - src/shared/ipc/schemas/paintings.ts
---

# Image-Generation Parameterized Architecture

## Scope and migration status

This page describes the image-capability architecture v2 and request pipeline governed by
[the image-generation Spec](../../../../.agents/notes/implemented/architecture/2026-12-01-image-generation-capability-and-delivery.md). The
[capability and execution contract](image-generation-contract.md) records the
invariants and verification boundaries.

The catalog and resolver move from `modes` and whole-block provider overrides to
base capabilities plus differences. The image contract targets registry schema v5
with minimum application version 2.2.6; its frozen validator checks combined
creator/provider input and operation differences, while published registry v1–v4
baselines remain unchanged. Implementation ships across the 3 stacked PRs above the Spec.
The [protocol audit](image-generation-audit.md) lists coverage and unresolved declarations.

## Current request flow

```text
creator base + provider differences
  → resolveImageGenerationSupport
  → resolveImageCapability(operation, hasImages)
      ├─ renderer fields and request preflight
      └─ tool schema and Main authoritative validation
  → prepareImageExecution → fixed ImageExecutionTarget
      ├─ scheduling: job → existing Job → custom transport
      └─ scheduling: direct → SDK model or executeImageTransport (direct custom transport)
  → Main stages automatic-cleanup output files
      ├─ painting: synchronous output-reference transaction
      └─ generic caller: manual retention when requested
  → AiImageResult.files (nonempty)
```

`operation` is `generate`, `remix` or `upscale`; `inputImages` is independent
input. Ordinary generation may accept no images, optional references or require
images. Those distinctions come from `inputs`, not an inferred `edit` mode.
Protocol kind and Job scheduling are also separate: a custom protocol can run
directly without a Job.

## Capability declarations and ownership

The exact shapes live in [the registry schema](../../../../packages/provider-registry/src/schemas/model.ts),
not a duplicate interface in this document.

| Fact | Owner |
| --- | --- |
| Canonical parameter value type and default wire spelling | `IMAGE_PARAM_CATALOG` |
| Available parameters and their constraints | Effective capability `supports`, interpreted by `buildImageParamSchema` |
| Image count, prompt, mask and media-type facts | Capability `inputs`; unknown facts remain explicit |
| Input-specific or genuine operation differences | `withImages` / `operations` |
| Provider-specific endpoint and sync/task declaration | `protocol` |
| Provider instance, API model ID and executable binding | Main preparation and `ImageExecutionTarget` |
| Vendor field placement and response parsing | SDK adapter or custom transport |

`ProviderRegistryService.getImageGenerationSupport` resolves a creator base plus
the provider-model override through `resolveImageGenerationSupport`. Only this
capability block uses its field-level merge contract. Each supplied
`SupportSpec` and protocol replaces the complete prior value; arrays do not
append. Standalone provider models need enough input facts to form a complete
capability.

The [registry override rules](../../../../packages/provider-registry/docs/architecture.md#override-rules)
define inheritance and the distinct meanings of `null`: removing a parameter,
removing a protocol declaration, clearing an image-input difference, or disabling
an operation are not interchangeable. In particular, `withImages: null` does not
forbid images, and `protocol: null` does not select an SDK.

After provider-model merging, `resolveImageCapability` applies `withImages`
**only for `generate` with images**, then applies `operations.generate` last.
`remix` and `upscale` inherit the base plus their own declared differences,
without `withImages`. Missing support is `unconfigured`; an undeclared
non-generate operation or an explicitly disabled operation is `unsupported`.

Discovery responses are not already provider differences. The OpenRouter
`/images/models` parser receives the creator base and explicitly removes the
native `imageResolution` control with `null`; OpenRouter's independent
`resolution` declaration comes from discovery. An omitted standard parameter
does not by itself remove inherited vendor options or the documented `size`
shorthand. This translation belongs to catalog generation, not to the form or
request validator.

## Read half — effective capability to form

[`useImageGenerationSupport`](../../../../src/renderer/pages/paintings/hooks/useImageGenerationSupport.ts)
reads the provider-model capability through DataApi.
[`imageGenerationToFields`](../../../../src/renderer/pages/paintings/form/imageGenerationToFields.ts)
takes `{ operation, hasImages }`, resolves the effective capability, and maps its
`supports` through `SupportSpec.type` and the canonical-key label map.

The form writes draft values to `painting.params`.
[`computeModelFieldReset`](../../../../src/renderer/pages/paintings/utils/computeModelFieldReset.ts)
handles parameter resets/defaults when selection changes. Draft representation
is not the vendor request representation.

[`IMAGE_PARAM_CATALOG`](../../../../packages/provider-registry/src/schemas/imageParamCatalog.ts)
owns canonical value types and `wireName`; `SupportSpec` contributes the
model-specific options and constraints. `buildImageParamSchema` combines these
facts for draft parsing, Tool JSON schema and authoritative request validation.
Range `step` is a control interaction increment, not a `multipleOf` restriction;
minimum/maximum and the catalog's integer/number type constrain valid values.

`imageParamsSchema` normalizes numeric strings from form/IPC inputs. Tool JSON
numbers must already be numbers: strings, booleans and arrays are not coerced.
Neither boundary fills model defaults; missing values remain missing and
explicit `0`/`false` survive. The loose
[`buildParamsSchema`](../../../../packages/provider-registry/src/utils/buildParamsSchema.ts)
clears invalid draft values and retains the custom-size widget sentinel; it is
not the authoritative submit validator.

## Write half — canonical request to execution

### 1. Renderer preflight and IPC

[`canonicalGenerate`](../../../../src/renderer/pages/paintings/model/canonicalGenerate.ts)
resolves the effective capability, checks prompt/image-count requirements,
removes empty or inactive draft fields and composes custom dimensions. It uses
`buildImageRequestParamsSchema` (`packages/provider-registry/src/utils/buildImageRequestParamsSchema.ts`)
for strict submitted-value validation. Invalid explicit values fail; there is
no soft fallback to the raw draft.

Painting requests send the frozen `paintingId`, `requestId`, `operation`,
`paramValues` and independent `inputImages` through `paintings.generate`.
Its [IPC schema](../../../../src/shared/ipc/schemas/paintings.ts) reuses the canonical
AI payload without caller-selectable cleanup policy. Generic image callers retain
`ai.image.generate`; both use Main's model-specific validation.

The [image Tool schema](../../../../src/main/ai/tools/generateImageTool.ts) uses the
same field constraints, restricted to the Tool's ordinary-generation subset.
Its [entry adapter](../../../../src/main/ai/tools/painting.ts) composes paired
`customSize` into `size` before authoritative validation and file reads. A
`custom` selection requires dimensions; conflicting concrete and custom sizes
fail as invalid input. The auxiliary key and sentinel never reach execution.

### 2. Main preparation

[`AiService.generateImage`](../../../../src/main/ai/AiService.ts) resolves provider
and model, then delegates to
`prepareImageExecution` (`src/main/ai/utils/prepareImageRequest.ts`).
Preparation validates operation, prompt, image count, mask support, known input MIME and
canonical parameters before credential resolution or execution. Its internal
`prepareImageRequest` result pairs the normalized canonical request with the
effective capability used for validation. Unsupported operations fail here;
missing declarations remain explicitly `unconfigured`.

`resolveImageExecutionTarget` (`src/main/ai/provider/imageExecutionTarget.ts`)
consumes that same capability result to bind the API model ID, endpoint and
SDK/custom execution choice; it does not resolve the full support block again
or infer image presence. Native protocols without a required binding fail as
unavailable rather than silently becoming SDK calls. Capability declarations
alone do not prove an endpoint is executable.

For registry custom protocols,
`imageTransportDescriptorFor` (`src/main/ai/provider/custom/imageTransport.ts`)
projects `{ id, endpoint, isSync }` from the supplied effective protocol. The
descriptor is typed backend routing data, not a user parameter, and contains
no `mode`.

Health checks materialize a probe request with catalog defaults and required
inputs, then use the same validation and target binding. Preparation retains
the effective capability for validating MIME when SDK inputs are materialized.
URL-only protocols remain URL-only: unknown remote MIME does not trigger a
preflight download. Unknown mask/MIME capability is not invented as support or rejection.

`resolveSdkImageConfig` (`src/main/ai/provider/imageSdk.ts`) passes the
prepared target to the shared connection builder. The target fixes the endpoint,
configured SDK adapter and any image-specific executor/binding; configuration
does not scan image operations or infer a protocol from a missing descriptor.
Chat and embedding keep their normal connection builders, independent of an
image-capability marker on the model.

The connection fingerprint (`src/main/ai/provider/imageConnection.ts`)
guards both direct preparation-to-execution and queued Jobs against changes to
provider identity, authentication method, selected endpoint/adapter, wire
model ID, or resolved capability/protocol digest. Credentials are excluded so key
selection and rotation still happen at execution. Jobs retain their persisted
native binding and existing fingerprint format; their transport factory only pairs
settings and constructs that binding.

### 3. Terminal encoding and dispatch

`executeImageRequest` (`src/main/ai/utils/executeImageRequest.ts`)
dispatches the prepared scheduling choice. Canonical values survive until the
terminal encoder:

- The direct SDK path uses `buildSdkImageOptions` (`src/main/ai/provider/imageSdk.ts`).
  `splitParamValues` and `AI_SDK_NATIVE_BINDINGS` map native options such as
  `numImages → n`; the remaining canonical bag reaches the selected SDK adapter.
- SDK provider-options encoding uses
  [`buildVendorProviderOptions`](../../../../src/main/ai/provider/custom/wire/buildImageRequest.ts)
  and [`resolveWireRegistration`](../../../../src/main/ai/provider/custom/wire/wireProfile.ts),
  resolved from the SDK provider and exact API model ID. Profiles describe
  forwarding or nested placement, and `wireName` supplies the default field
  spelling. Delivery uses `sdkConfig.providerOptionsKey`, the namespace the
  actual SDK model reads, not necessarily the provider ID.
- Direct custom targets execute `executeImageTransport` directly with canonical
  `ImageGenerationSubmitInput` without splitting and re-parsing through AI SDK options.
  `createImageGenerationModel` remains only where an `ImageModelV3` adapter is explicitly required.
- The Job payload carries the fixed native target and the complete `paramValues`
  object. Job scheduling does not split native fields from vendor parameters.
  Each transport consumes canonical names and builds its own protocol envelope.

The generic wire encoder does not interpret `'auto'`. A terminal rule owns
whether a value is sent or omitted: OpenAI `quality`, `background` and
`moderation` retain literal `auto`; Google automatic aspect ratio and image
resolution omit their individual `imageConfig` fields. Other explicitly set
fields remain intact. The encoder still omits absent/empty contributions, not
`0` or `false`.

OpenAI SDK options use camelCase `outputFormat` and `outputCompression`; that SDK
emits the snake_case HTTP fields. Gateway OpenAI image options belong under
`providerOptions.openai`, not the `gateway` routing namespace. These are terminal
namespace choices, not another capability vocabulary.

OpenRouter has two distinct namespaces: SDK options go under `openrouter`, while
vendor-specific controls are nested inside the HTTP body at
`provider.options[provider_slug]`. FLUX.2 Flex uses `black-forest-labs/us-3`,
FLUX.2 Pro uses `black-forest-labs`, and GPT Image 1 / Mini use `openai`.
The terminal mapping sends `safetyTolerance` as `safety_tolerance` and preserves
`moderation`, including `auto`. Standard controls such as `resolution` remain
top-level `/images` fields; native Google `image_config` is not used here.
These placements follow the [OpenRouter image API](https://openrouter.ai/docs/guides/overview/multimodal/image-generation)
and the per-model `/images/models/{model}/endpoints` discovery responses
(`provider_slug`, not routing `provider_tag`; retrieved 2026-10-08).

### 4. Task and output ownership

The transport contract (`src/main/ai/provider/custom/imageTransport.ts`)
owns submission and protocol states. The
shared runtime (`src/main/ai/provider/custom/imageTransportRuntime.ts`)
awaits task-ID persistence before polling and owns retry, timeout and remote
cancellation. The
[Job handler](../../../../src/main/ai/provider/custom/tasks/imageGenerationJobHandler.ts)
bridges durable inputs, task metadata, progress and output persistence.

Existing scheduling and `recovery: 'abandon'` remain unchanged. Runtime query
resumption does not imply Jobs automatically resume after restart. The direct
path and Job path return persisted output files through `AiImageResult.files`,
not raw data URLs across IPC.

[`stageImageResults`](../../../../src/main/ai/utils/imageResults.ts) persists SDK
data URLs without redownloading and downloads transport URLs through the existing
proxy-aware resource path. New files start `delete_when_unreferenced`. Sequential
creation ensures no started write remains outstanding when compensation begins.
A nonempty downloaded subset can succeed; empty results, write failures and
pre-delivery cancellation fail. Cleanup preserves the original error and only
removes automatic internal files that still have no persistent reference.

[`generatePainting`](../../../../src/main/services/paintingGeneration.ts) checks
the receipt before generation and delivers through a synchronous callback within
AiService's request-abort lifetime. `PaintingService.completeGeneration` rechecks
an active, matching, uncompleted receipt and atomically attaches the whole file
set. Only then does IPC return. Renderer no longer downloads outputs or PATCHes
output references after generation. A successful transaction wins a later abort;
losing the IPC response does not remove the committed history entry.

Generic manual callers atomically promote staged outputs immediately before
handoff; their scratch inputs stay automatic. This does not establish durable
chat ownership. Remote usage is recorded before local saving and survives a
local failure. Restart recovery still abandons Jobs, with automatic files left
to existing GC; no exactly-once or zero-orphan guarantee is made.

## Changing a model or parameter

1. Edit creator/provider **source declarations**, never generated `data/*.json`.
   Declare provider differences rather than copying the base support block.
2. Reuse a canonical parameter key. A new key needs catalog value/wire metadata,
   a form label and the [i18n workflow](../i18n/README.md#translation-completion-in-pull-requests).
3. Trace the effective capability through its actual SDK or custom transport.
   A field declaration or passthrough flag alone is not proof of delivery.
4. Regenerate from the reviewed inputs and keep the catalog diff in scope.
   The v2 image migration does not import upstream model or pricing updates.
5. Validate the promised behavior with producer-derived fixtures and independent
   protocol evidence. A snapshot of a self-authored payload is not a protocol
   oracle.
