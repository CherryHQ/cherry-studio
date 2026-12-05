# Agent Note: Image generation capability IR, lowering, and atomic delivery

Status: proposed

English | [中文](2026-12-01-image-generation-capability-and-delivery.zh.md)

## Problem

Image-generation parameters declared in `@cherrystudio/provider-registry` previously rendered in the Paintings UI and AI tools, yet failed silently or hit wrong endpoints in Main ([#17394](https://github.com/CherryHQ/cherry-studio/issues/17394)). Four structural gaps caused this:

1. **Boundary widening & namespace drift.** `providerOptions` was keyed by adapter family (`openai-compatible`) instead of the concrete namespace each AI SDK image model reads (`providerOptions[name]`), while passthrough bodies forwarded canonical camelCase instead of vendor wire spellings (`wireName`). Multi-spelling fallback chains, wide `Record<string, unknown>` parameters, and snapshot tests without external protocol oracles masked broken requests.
2. **Mode-based capability coupling.** `ImageGenerationSupport.modes` conflated business operations (`generate`, `remix`, `upscale`), reference-image inputs (`edit`/`merge`), parameter constraints, and transport endpoints. Switching models or capabilities could leave stale modes or leak vendor-specific rules (Seedream / GIF) into the renderer and preparation layer.
3. **Ad-hoc custom transport loops & round-trips.** Each custom provider implemented its own HTTP error parsing, polling loop, and timeout/cancel handling; direct custom adapters split canonical `ParamValues` into AI SDK options only to re-parse them back into `ParamValues`.
4. **Renderer-owned output persistence & redirect/input gaps.** Output image downloads and `painting_file_ref` writes happened in the renderer after IPC completion, manual redirects under Electron `customFetch` dropped `Location`, and HDR JPEG upload normalization (#20318) sat outside a unified preparation/execution boundary.

## Proposal

Adopt a 3-layer implementation stack above this Spec separating **output staging & atomic delivery (PR-1)**, **namespace/wire lowering & unified transport runtime (PR-2)**, and **Registry v5 capability IR & authoritative preparation (PR-3)**:

1. **Saga output staging & atomic delivery (PR-1).** Stage generated outputs in `FileManager` with `delete_when_unreferenced`, fix Electron redirect downloads in `downloadAsBase64` by routing through `net.request` redirect handling instead of `redirect: 'manual'` on `customFetch`, commit painting outputs synchronously inside `PaintingService.completeGeneration` via `paintings.generate` before releasing the abort registry, promote manual-cleanup tool outputs at handoff, and compensate uncommitted staged files on failure or pre-commit abort.
2. **Branded namespaces, progressive wire lowering, & unified task runtime (PR-2).** Introduce branded `ProviderOptionsKey`, `WireProfile` + `passthrough: 'wire'`, and typed `BuildImageRequest` inputs (`ParamValues`). Consolidate custom protocols behind `ImageGenerationTransport` and `imageTransportRuntime` (await `onTaskSubmitted` before polling, with Job-backed flows persisting `taskId` into Job metadata while direct in-process requests have no Job record; retry classification, bounded polling, best-effort remote cancellation). Execute direct custom protocols directly via `executeImageTransport` without splitting/re-parsing through AI SDK options. Preserve HDR JPEG normalization (`normalizeImageEditInputs`) before direct/job branching, bind `qwencloud` descriptors for probes, and materialize URL references before ComfyUI multipart upload.
3. **Registry v5 capability IR & authoritative preparation (PR-3).** Evolve `@cherrystudio/provider-registry` to `REGISTRY_SCHEMA_VERSION = 5` (`minAppVersion: 2.2.6`) with `compat/v5-validator.mjs`, base `supports` + `inputs` (`known | unknown`), `withImages`/`operations` deltas with RFC 7396 `null` tombstones, and canonical aspect ratios (`16:9`, `auto`). Route both UI/Tools and `prepareImageExecution` / `resolveImageExecutionTarget` through one resolver. Reconcile unsupported operations on same-provider model switch (`usePaintingModelSwitch`), derive `generateImageTool` `image_ids` bounds from `withImages`, mark Ollama text-only models `images.max = known(0)`, suppress conflicting OpenRouter `size` defaults and `transparent + jpeg` pairs, eliminate renderer/AiService Seedream/GIF lowering leaks into shared authoritative validation and terminal encoders, and enforce `imageConnectionKey` preconditions on both direct and job execution paths.

### Open product decisions (documented, unchanged in this stack)

- `prepareImageProbe` continues to issue a real image-generation probe request using a public `PROBE_IMAGE` URL; decoupling connectivity checks from billable generation remains a separate product decision.
- TokenHub catalog entries (`hy-image-v3`, `seedream-image-v5.0-lite`) marked retired in Tencent documentation remain in the served catalog unchanged; catalog deprecation/removal is outside this refactoring stack.

## Alternatives considered

- **Keep a single monolithic PR (#20140) without splitting or fixing regressions.** Rejected: 284 files mixing schema evolution, runtime transports, and delivery semantics blocked CI and masked regressions across layer boundaries.
- **Keep `modes` in Registry v4 and patch per-provider adapters.** Rejected: perpetuates `edit`/`merge` confusion with reference-image presence and duplicates field validation across UI, tools, and providers.
- **Silence boundary mismatches with fallback chains or widen types (`Record<string, unknown>`).** Rejected: recorded as explicit anti-patterns in `CLAUDE.md` because they hide broken vendor delivery behind green unit tests.

## Acceptance criteria

- AC1 — Main stages generated image outputs as `delete_when_unreferenced`, follows HTTP 302 redirects via Electron `net.request` in `downloadAsBase64`, commits painting output sets atomically in `PaintingService.completeGeneration` via `paintings.generate`, and compensates uncommitted staged files on failure or pre-commit abort. (verification: unit)
- AC2 — `ProviderOptionsKey` is branded against `ProviderId` confusion, `WireProfile` (`buildImageRequest`, typed with `ParamValues`) and `passthrough: 'wire'` deliver vendor-spelled options under the namespace read by each SDK model, and `@cherrystudio/ai-sdk-provider` CherryIn canonical ratios remain intact. (verification: unit)
- AC3 — `imageTransportRuntime` awaits `onTaskSubmitted` before polling (with Job-backed transports persisting `taskId` in Job metadata; direct custom transports remain in-process), classifies transient vs terminal query errors within bounded poll policies, issues best-effort remote cancellation on failure/abort, and all 11 custom transports execute against canonical parameters without behavior-pinning `.snap` echoes. (verification: unit)
- AC4 — `normalizeImageEditInputs` runs before direct/job branching so gain-map HDR JPEGs are SDR-normalized with pixel-limit checks on both routes, QwenCloud `imageBinding` succeeds on the Check probe path, and ComfyUI URL references materialize before `/upload/image`. (verification: unit)
- AC5 — Direct `kind: 'custom'` execution invokes `executeImageTransport` directly without splitting canonical `ParamValues` into SDK options and re-parsing them through `ImageModelV3`. (verification: unit)
- AC6 — `@cherrystudio/provider-registry` v5 (`minAppVersion: 2.2.6`) passes `compat/v5-validator.mjs`, composes `supports`/`inputs`/`withImages`/`operations` via RFC 7396 `null` tombstones and open-world `known | unknown` constraints, and marks Ollama text-only models `images.max = known(0)`. (verification: unit)
- AC7 — `prepareImageRequest` and `resolveImageExecutionTarget` validate canonical inputs and bind typed execution targets; `generateImageTool` derives `image_ids` limits from `withImages` capability; OpenRouter catalog generation suppresses conflicting pixel `size` defaults and validation rejects `transparent` + `jpeg`. (verification: unit)
- AC8 — Same-provider model switching in `usePaintingModelSwitch` reconciles unsupported operations back to `generate` and resets controls before computing field resets so Send remains recoverable. (verification: renderer)
- AC9 — Renderer `canonicalGenerate.ts` and `AiService.ts` no longer duplicate Seedream/GIF terminal lowering logic; GIF auto-sizing lives at the OpenAI terminal boundary and shared Seedream cross-field checks live in one authoritative validation boundary, while `executeDirectImageRequest` enforces `imageConnectionKey` preconditions before dispatch. (verification: unit)
- AC10 — Producer-derived deliverability tests cover served registry rows across providers, external protocol tests cite source documentation and retrieval dates, and deliberate boundary mutations confirm red-then-green detection on `prepareImageRequest`, `imageCapabilities`, `buildImageRequest`, and `imageTransportRuntime`. (verification: unit)
- AC11 — Reference documentation (`image-generation-contract.md`, `image-generation-parameters.md`, `image-generation-audit.md`, `packages/provider-registry/docs/architecture.md`) consistently documents registry v5 (`2.2.6`), open product decisions, and actual verified status. (verification: docs gate)
- AC12 — Translation catalogs, doc indexes, Agent Note lifecycle transition, scoped formatting/lint, and project typechecks pass across the completed stack. (verification: docs gate)

## Risks

- Registry v5 raises `REGISTRY_MIN_APP_VERSION` to `2.2.6`, requiring remote catalog publication to keep v1–v4 streams isolated for older clients.
- Tightening `buildImageRequest` and direct custom transport execution removes silent fallback paths; any unmapped catalog key must either declare a wire rule/passthrough or fail loudly in review/logs.
- OpenRouter and vendor APIs may change parameter constraints after the documented retrieval dates; provenance-pinned contract tests detect drift against recorded assumptions, not live server changes without manual acceptance.
