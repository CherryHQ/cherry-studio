# Agent Note: Local model installation, execution and recovery

Status: implemented

English | [中文](2026-12-23-local-model-lifecycle.zh.md)

## Problem

An offline Agent must reopen the same verified model after a catalog refresh. A cancelled download must remain manageable. A model marked ready must have a working route from the selector to the installed revision. A single bundle ID cannot establish all three facts.

### Review evidence

Static review of [#28156](https://github.com/CherryHQ/cherry-studio/pull/28156) at [`1843463bd86`](https://github.com/CherryHQ/cherry-studio/tree/1843463bd86/src/main/ai/localModel), against `main@6c499a08830`. The links below pin the cumulative branch. [#25982](https://github.com/CherryHQ/cherry-studio/pull/25982) describes the original goals on a separate branch. The scenarios below are code deductions. Hardware runs and fault injection remain outstanding.

| Priority | Observed mechanism and consequence | Check |
| --- | --- | --- |
| P1 | [Catalog refresh](https://github.com/CherryHQ/cherry-studio/blob/1843463bd86/src/main/ai/localModel/catalog/cloudCatalog.ts#L819-L849) replaces definitions by ID. [File scans](https://github.com/CherryHQ/cherry-studio/blob/1843463bd86/src/main/ai/localModel/installation/LocalModelStorageService.ts#L83-L87) accept the old path and minimum size. New settings can run against old bytes. Losing the cache can also orphan installed GGUF files. | AC1 |
| P1 | [Installation](https://github.com/CherryHQ/cherry-studio/blob/1843463bd86/src/main/ai/localModel/installation/BundleInstaller.ts#L232-L245) syncs only the current model. Repairing B's runtime can make A runnable while its row stays disabled. [Sync errors](https://github.com/CherryHQ/cherry-studio/blob/1843463bd86/src/main/ai/localModel/installation/BundleInstaller.ts#L431-L479) are logged, so creation can skip repair and removal can leave enabled rows after files disappear. | AC2 |
| P2 | [Registration](https://github.com/CherryHQ/cherry-studio/blob/1843463bd86/src/main/ai/localModel/capabilities/capabilityHooks.ts#L32-L75) only toggles `isEnabled` on existing rows and only notifies `/models`. Capabilities can outlive a revision and [detail subscribers](https://github.com/CherryHQ/cherry-studio/blob/1843463bd86/src/renderer/hooks/useModel.ts#L245-L251) can remain stale. A declared image modality without a projector can reach a text engine. | AC2, AC3 |
| P1 | [Archive cleanup](https://github.com/CherryHQ/cherry-studio/blob/1843463bd86/src/main/ai/localModel/acquisition/tarballArtifact.ts#L288-L333) preserves resumable chunks. After the last reservation is released, [GC](https://github.com/CherryHQ/cherry-studio/blob/1843463bd86/src/main/ai/localModel/LocalModelService.ts#L417-L444) can [delete the entire runtime directory](https://github.com/CherryHQ/cherry-studio/blob/1843463bd86/src/main/ai/localModel/acquisition/tarballArtifact.ts#L344-L351). Conversely, [listing](https://github.com/CherryHQ/cherry-studio/blob/1843463bd86/src/main/ai/localModel/LocalModelService.ts#L217-L225) hides partial weights after withdrawal, leaving disk usage without a cleanup entry. | AC4 |
| P1 | [GPU packages](https://github.com/CherryHQ/cherry-studio/blob/1843463bd86/src/main/ai/localModel/acquisition/tarballArtifact.ts#L99-L110) count toward readiness. [One failed install](https://github.com/CherryHQ/cherry-studio/blob/1843463bd86/src/main/ai/localModel/acquisition/llamaAcceleration.ts#L147-L173) changes global selection. A restart can select GPU again and block a working CPU install. | AC5 |
| P1 | [Cloud fit](https://github.com/CherryHQ/cherry-studio/blob/1843463bd86/src/main/ai/localModel/catalog/cloudCatalog.ts#L513-L528) can override a local rejection whenever weights fit total physical memory. [Local estimates](https://github.com/CherryHQ/cherry-studio/blob/1843463bd86/src/main/ai/localModel/capabilities/llm/memoryFit.ts#L29-L64) lack production trial data and ignore user context changes. On a 32 GiB 880M host with 12 GiB available, a 20.65 GiB bundle can still be recommended. | AC6 |
| P1 | In the [seven profiles](https://github.com/CherryHQ/cherry-studio/blob/1843463bd86/src/main/ai/localModel/catalog/cloudCatalog.json#L2570-L2765), 14 of 18 recommendations (11 of 13 distinct models) include a projector. Full installs use [`llama-server`](https://github.com/CherryHQ/cherry-studio/blob/1843463bd86/src/main/ai/localModel/runtime/utilityEntries/multimodalServer.ts#L37-L112) even for text, bypassing the [explicit CPU retry](https://github.com/CherryHQ/cherry-studio/blob/1843463bd86/src/main/ai/localModel/runtime/utilityEntries/inferenceLlmHandlers.ts#L151-L171). The server's own recovery remains unverified. | AC7 |
| P2 | [GPU identity and memory](https://github.com/CherryHQ/cherry-studio/blob/1843463bd86/src/main/ai/localModel/acquisition/llamaAcceleration.ts#L36-L118) use different adapter selection rules. An Intel Arc B60 can match a 24 GiB profile while the local budget omits VRAM. [Engine status](https://github.com/CherryHQ/cherry-studio/blob/1843463bd86/src/main/ai/localModel/LocalModelService.ts#L48-L63) reflects detection even after CPU fallback. | AC6, AC7 |

## Decision

Installed manifests, separation of catalog candidates from local installations and shared runtime installation coordination landed in [#29761](https://github.com/CherryHQ/cherry-studio/pull/29761) at `e9506bde77f6`. This record retains the original proposal and AC1–AC9. Hardware and fault-injection evidence remains incomplete. See [local inference execution corrections](2026-12-25-local-inference-execution.md) for the follow-up scope and its own acceptance criteria. The PR order below records the original dependencies.

### Order dependencies before fixing each original PR

The table proposes a new order. Remote history is unchanged. Keep each PR independently usable and verifiable. Identify what each layer provides and consumes before moving code, types and tests together. Runtime callbacks do not determine PR order. Preserve the relative order of independent changes within each group.

1. **Restore the base.** [#21882](https://github.com/CherryHQ/cherry-studio/pull/21882) advanced to `2bd481b6d48` while the old upper layers diverged at `81d31c7daea`. Verify the latest trunk and resolve bottom conflicts first. Extract each delta against its original parent to avoid restoring the old engine. Keep [#25982](https://github.com/CherryHQ/cherry-studio/pull/25982) as design context and [#25984](https://github.com/CherryHQ/cherry-studio/pull/25984) separate.
2. **Place service contracts before consumers.** Move progress fields and events from #26736 earlier and put card rendering in #26445. Follow the progress contract with the #26978 download engine and runtime delivery, including range timeout handling from #26979. Keep inference fallback and effective context events in #26979. Show speed and ETA with the new cards in #26445.
3. **Defer the wizard and views.** Place #25987 after installation, registration and inference contracts and fold in creation-specific cancellation and enablement from #26020. Let #26445 consume the shared wizard and runtime status. Keep the previous page usable until then. Limit #28156 to dynamic catalog support so static installation has no dependency on it.
4. **Verify each parent.** Replay in isolation and confirm the cumulative tree and behavior survive reordering before fixing each layer. Check the diff against each actual parent, types and affected consumers without references to later layers. Drop redundant handling after propagating fixes and account for every remaining difference from the original tip. Preserve PR numbers. Adjacent rows indicate proposed parentage.

Trial application of historical TypeScript patches found conflicts in the #26006 model page and tests without #25987, in #26736 directly after #26802, and in shared types and tests for #26978 directly after #26736. These are textual conflicts. The reordered build remains unverified. Split the affected changes by responsibility before moving them.

| Original PR, bottom up | Responsibility and checks | Check |
| --- | --- | --- |
| [#21882](https://github.com/CherryHQ/cherry-studio/pull/21882) | Repair shared dependency updates, registration retries and list/detail notifications in the existing install sync path. Verify with two models sharing a runtime. | AC2 |
| [#26006](https://github.com/CherryHQ/cherry-studio/pull/26006) | Distinguish estimates from measurements in `chatModelMemoryFit`. Cover missing evidence and memory pressure. | AC6 |
| [#26009](https://github.com/CherryHQ/cherry-studio/pull/26009) | Separate baseline and accelerator packages in existing detection and selection. Account for VRAM per adapter. | AC5, AC6 |
| [#26014](https://github.com/CherryHQ/cherry-studio/pull/26014) | Check candidate revisions against trial records. Carry ratings forward only for matching hardware, engine and context. | AC6 |
| [#26020](https://github.com/CherryHQ/cherry-studio/pull/26020) | Correct `pendingArtifactArchives` and global fallback. Preserve baseline readiness. Reassess fit with user context, check the removal of `agentTrial` here and verify multimodal process failures. | AC5–AC7 |
| [#26802](https://github.com/CherryHQ/cherry-studio/pull/26802) | Verify macOS library extraction against the multimodal package layout from #26020. | AC7 |
| [#26736](https://github.com/CherryHQ/cherry-studio/pull/26736) | Expose stage, mirror and retained bytes while preserving existing readers. | AC4 |
| [#26978](https://github.com/CherryHQ/cherry-studio/pull/26978) | Narrow GC where resume is introduced. Exercise first cancellation, restart, mirror fallback and disk exhaustion through the full installation path. | AC4, AC8 |
| [#26979](https://github.com/CherryHQ/cherry-studio/pull/26979) | Reuse CPU retry and `context_info`. Check both loaders for existing recovery before retrying. | AC7 |
| [#25987](https://github.com/CherryHQ/cherry-studio/pull/25987) | Reuse the availability check before creation. Verify retry without downloading again or manual enablement. The wizard must not write model rows. | AC2 |
| [#26445](https://github.com/CherryHQ/cherry-studio/pull/26445) | Separate detection from observed use in the existing hardware panel. Show unknown without runtime evidence. | AC7 |
| [#26738](https://github.com/CherryHQ/cherry-studio/pull/26738) | Keep the vendor and NPU proposal before its implementation. | AC6 |
| [#26768](https://github.com/CherryHQ/cherry-studio/pull/26768) | Extend existing device information with vendor and NPU display without changing ratings. | AC6 |
| [#26797](https://github.com/CherryHQ/cherry-studio/pull/26797) | Check cleanup across vendors and existing icons without recomputing installation state in the page. | AC4 |
| [#27107](https://github.com/CherryHQ/cherry-studio/pull/27107) | Keep layout and localization changes. Filtering and sorting must preserve availability. | AC2 |
| [#28156](https://github.com/CherryHQ/cherry-studio/pull/28156) | Handle revision pinning, withdrawn resources, capability changes and rating constraints introduced by the dynamic catalog. Reuse registration, GC and fit logic from below. | AC1–AC4, AC6 |

### Ownership and dependencies

Keep `LocalModelService` in `Phase.Background`. It coordinates operations and recovery. Preserve the [background sweep](../../implemented/architecture/2026-11-27-ui-responsiveness-stack.md) and wait only for cleanup touching the requested paths. The arrows show runtime calls. Stopping inference before deletion is a callback after readiness and introduces no startup dependency on inference.

```mermaid
flowchart LR
  Settings --> IpcApi --> LocalModelService
  LocalModelService --> Catalog
  LocalModelService --> BundleInstaller
  BundleInstaller --> bundleDownload --> downloadEngine
  LocalModelStorageService --> tarballArtifact --> downloadEngine
  BundleInstaller --> LocalModelStorageService
  LocalModelService --> LocalModelStorageService
  LocalModelService -->|syncInstallState| capabilityHooks --> ModelService
  LocalModelService --> CacheService
  capabilityHooks -->|stop before removal| LlmInferenceService
  Selector --> DataApi --> ModelService
  Agent --> Provider --> LlmInferenceService
  LlmInferenceService --> LocalModelStorageService
  LlmInferenceService --> Worker
  LocalModelService --> chatModelMemoryFit
  LocalModelService --> getLocalChatSettings
  LlmInferenceService --> getLocalChatSettings
```

- Catalog parses remote entries once, rejects inconsistent files and modalities, and offers candidate revisions and hardware hints. Cache loss may delay discovery. It must never invalidate an install.
- `LocalModelStorageService` owns the installed manifest, resource paths, reservations and resumable files. Keep the logical ID stable for Agent references. Bind each revision to relative paths, file lengths and digests, runtime versions, required and optional components, modalities and context limits. Check presence on read and verify digests on install or repair. A manifest alone cannot prove files still exist.
- `BundleInstaller` pins one revision per attempt. The download engine handles mirrors, ranges and verification. The archive adapter extracts the selected platform files. Translate network and filesystem failures once into cancellation, retryable source failure, insufficient space or invalid content. Cancellation and disk exhaustion stop mirror retries.
- `ModelService` owns model rows. Use one mapping for seeded and dynamic models. Reconcile system capabilities and context limits while preserving user names, grouping, ordering and Provider choices. Publish list and detail changes to `/models` and `/models/:uniqueModelId*` after commit. `CacheService` carries disposable progress snapshots. Agent creation consumes the registered model through the existing selector.
- Parse IPC requests, persisted manifests, preferences and worker replies at their boundaries. Pure functions compute missing resources, availability and execution settings from typed snapshots. Keep Electron, HTTP, database and UI types in adapters. Recheck changing resource facts before committing or launching.

### Install, recover and remove

```mermaid
stateDiagram-v2
  [*] --> Staging
  Staging --> Paused: cancel or interrupt
  Paused --> Staging: resume
  Staging --> Installed: verify and commit
  Installed --> Registered: reconcile
  Installed --> Installed: retry failed registration
  Registered --> Removing: block loads and drain
  Installed --> Removing: remove before registration
  Paused --> Removing: discard
  Removing --> Removing: recover after interruption
  Removing --> [*]: disk and rows agree
```

1. **Discover and stage.** Merge remote candidates with local inventory by logical ID. Show installed, partial and withdrawn resources even offline. Keep the active revision usable while staging an upgrade. Coalesce downloads by artifact version and platform. Cancelling one waiter leaves the others running.
2. **Commit.** Verify all required files before atomically switching the active manifest. In-flight requests retain their revision until released. On interruption recover the last committed revision. Keep valid partials until resumed or explicitly discarded. Reclaim extracted leftovers separately.
3. **Reconcile.** At startup, after install or removal and whenever an artifact changes, recompute affected models from disk and compare with registered rows. Include rows absent from the catalog. Persist pending work across a failed write. Retry idempotently at startup and before use. Show registration pending separately from download progress. Never re-download verified bytes to repair a row.
4. **Remove.** Record removal intent, block new loads, cancel this model's transfers and drain its worker before deleting files. Disable the row and publish the result. Keep the intent until disk and database agree. Retry interrupted removal on restart. Reclaim a shared version only after the last installed reference, running request and download reservation are gone.

### Recommendation and execution

Reuse the defaults and preference resolution in `getLocalChatSettings` for preview and launch. Resolve the installed revision, engine, requested modality, device identity, backend, layer policy and context. Apply valid user preferences before the hardware profile and model defaults. Keep the native context limit separate from the requested and effective sizes. A changed configuration invalidates its previous assessment.

Count shared memory once. Track free dedicated VRAM per adapter. Budget weights, context cache and buffers. Unknown capacity stays unknown. Cloud measurements guide ranking within local constraints. Distinguish temporary pressure from unsupported hardware. Reserve “recommended” for a matching verified configuration with the proposed 20% headroom, successful Agent tool loop, median warm first token within 5 seconds and at least 10 tokens/s over three trials. Label estimates without trial evidence unverified.

Treat GPU packages as optional when CPU execution is supported. A failed transfer affects that attempt only. On confirmed resource failure, release partial loads and retry once with a feasible CPU plan. Never retry cancellation or invalid inputs. Do not silently shorten a user-selected context. Both engines report the actual backend, layers, effective context and fallback reason when observable. Show unknown values explicitly and clear observations on unload. Detection alone cannot justify “active”.

## Alternatives considered

- Retaining every withdrawn catalog entry still loses installed identity after cache corruption. A local manifest fixes identity while a disk scan detects missing files.
- Making installers write model rows directly misses other dependents of a repaired runtime. Central coordination keeps storage and SQL independently recoverable.
- Running both [#25984](https://github.com/CherryHQ/cherry-studio/pull/25984) and [#26978](https://github.com/CherryHQ/cherry-studio/pull/26978) probes duplicates traffic. Keep one scheduler and evaluate GGUF header checks within it.

## Verification

- AC1 — `src/main/ai/localModel/installation/LocalModelStorageService.ts` pins normalized installed manifests with verified digests and relative paths; offline restart, withdrawal, interrupted same-ID upgrades, and equal-length file substitution rejection are covered by `src/main/ai/localModel/installation/__tests__/LocalModelStorageService.test.ts` and `src/main/ai/localModel/__tests__/LocalModelService.test.ts`.
- AC2 — `src/main/ai/localModel/LocalModelService.ts` and `src/main/ai/localModel/installation/BundleInstaller.ts` reconcile shared runtime dependents, registration retries, and model notifications; covered by `src/main/ai/localModel/__tests__/LocalModelService.test.ts` and `src/main/ai/localModel/installation/__tests__/BundleInstaller.test.ts`.
- AC3 — `packages/provider-registry/src/schemas/local-model.ts` and `src/main/ai/localModel/installation/LocalModelStorageService.ts` validate modalities and projector dependencies before install and update advertised capabilities on revision switch; covered by `packages/provider-registry/src/__tests__/local-models.test.ts` and `src/main/ai/localModel/installation/__tests__/LocalModelStorageService.test.ts`.
- AC4 — `src/main/ai/localModel/installation/BundleInstaller.ts` and `src/main/ai/localModel/acquisition/tarballArtifact.ts` preserve resumable ranges across cancellation, GC, and restart while keeping withdrawn partials removable; covered by `src/main/ai/localModel/__tests__/LocalModelService.test.ts`, `src/main/ai/localModel/acquisition/__tests__/tarballArtifact.test.ts`, and `src/main/ai/localModel/installation/__tests__/RuntimeArtifactManager.test.ts`.
- AC5 — `src/main/ai/localModel/acquisition/llamaAcceleration.ts` treats GPU acceleration packages as optional so a failed accelerator acquisition leaves CPU installs usable; covered by `src/main/ai/localModel/acquisition/__tests__/llamaAcceleration.test.ts` and `src/main/ai/localModel/runtime/__tests__/inferenceAcceleration.test.ts`.
- AC6 — `src/main/ai/localModel/capabilities/llm/memoryFit.ts` and `src/main/ai/localModel/capabilities/llm/recommendations.ts` enforce per-adapter VRAM accounting, context-size recalculation, and physical memory bounds; covered by `src/main/ai/localModel/capabilities/llm/__tests__/memoryFit.test.ts` and `src/main/ai/localModel/capabilities/llm/__tests__/recommendations.test.ts`.
- AC7 — `src/main/ai/localModel/runtime/utilityEntries/inferenceLlmHandlers.ts` and `src/main/ai/localModel/capabilities/llm/LlmInferenceService.ts` perform bounded single CPU fallback on VRAM exhaustion without retrying cancellations; covered by `src/main/ai/localModel/runtime/utilityEntries/__tests__/inferenceLlmHandlers.test.ts` and `src/main/ai/localModel/capabilities/llm/__tests__/LlmInferenceService.test.ts`.
- AC8 — `src/main/ai/localModel/acquisition/downloadEngine.ts` and `src/main/ai/localModel/acquisition/bundleDownload.ts` implement mirror fallback, source diagnostics, and immediate stop on cancellation or insufficient disk space; covered by `src/main/ai/localModel/acquisition/__tests__/downloadEngine.test.ts`, `src/main/ai/localModel/acquisition/__tests__/bundleDownload.test.ts`, and `src/main/ai/localModel/installation/__tests__/chatDownloadSpace.test.ts`.
- AC9 — `packages/provider-registry/src/localModels.ts`, `packages/provider-registry/src/bundled-catalog.ts`, and `packages/provider-registry/src/registry-loader.ts` resolve bundled offline releases and reject malformed payloads; covered by `packages/provider-registry/src/__tests__/local-models.test.ts` and `packages/provider-registry/src/__tests__/registry-loader.test.ts`.

## Consequences

Preserve [source diagnostics](https://github.com/CherryHQ/cherry-studio/pull/29053) and [stall recovery](https://github.com/CherryHQ/cherry-studio/pull/29279) when integrating upstream changes.

Open decisions include whether custom mirrors are mandatory or preferred, whether to defer FFmpeg until video use, and what evidence the pinned server can expose. Until verified, do not promise automatic recovery or infer a backend from the GPU vendor.
