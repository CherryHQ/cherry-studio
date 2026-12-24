# Agent Note: Local inference execution corrections for installed releases, deployments and instances

Status: proposed

English | [中文](2026-12-25-local-inference-execution.zh.md)

## Problem

[#29761](https://github.com/CherryHQ/cherry-studio/pull/29761) shipped the manifest and recovery mechanisms from the [installation and recovery proposal](2026-12-23-local-model-lifecycle.md). Keep those mechanisms. This correction addresses the path from an installed model to a running instance described in [Local Models](../../../../docs/dev/references/ai/local-models.md).

At `198856d64f6c` in [#30011](https://github.com/CherryHQ/cherry-studio/pull/30011), registry authors maintain engines, model families and hardware profiles separately. Generated release IDs still encode engine and platform for those bindings. `materializeChatModel` binds an engine to the installation, `runtimeUpgrade` looks up runtime updates through model releases, and `InferenceServiceBase` compares model and runtime profile IDs to decide resident reuse.

Consider switching execution modes for the same GGUF. Its digest identifies the weights. It cannot establish whether the next adapter parses tool calls, requires additional NPU files or can reuse the loaded instance. Give each decision an explicit basis while preserving Agent references, installation paths and resumable downloads.

## Proposal

### Evolving local inference within Cherry Studio

Keep three existing boundaries. Provider Registry publishes available resources, `src/main/ai/localModel` manages local installation and execution, and `provider/custom/localLlm` translates between AI SDK and local chat contracts. Chat, Agent sessions, tool approval, message persistence and usage accounting keep their existing paths. Only requests routed through Cherry to the local provider enter this inference path.

Separate three decisions. The task defines inputs and outputs, such as messages and generation events for LLMs or text and vectors for embedding. The model variant identifies the files used for computation. The engine adapter determines how to execute the task. MLX can serve chat, speech recognition and synthesis, so shared engine code belongs outside task-specific input and output contracts.

| Existing extension point | Decision it owns | Constraint |
| --- | --- | --- |
| `engineDefinitions.ts` and `utilityEntries/` | The main-process adapter declares compatibility, dependencies and load options. The worker executor handles native calls, templates and event parsing. | Only serializable data crosses the process boundary. Binding, HTTP and stdio details stay in the executor. |
| `modelResolution.ts` and `modelBundles.ts` | Resolve resources from the selected variant, adapter, device and options. A bundle describes files and dependencies for one installation. | Select execution first, then derive dependencies. Never infer an engine from installed libraries or model names. |
| `RuntimeArtifactManager` and `LocalModelStorageService` | Coordinate runtime installation, version switches and reclamation. Installed manifests pin the effective revision. | Ryzen can update independently. Native libraries coupled to a client JS loader remain pinned. |
| `LlmInferenceService` and `InferenceServiceBase` | Extend the existing task queue and process management with instance reuse, release and exclusion during updates. | Keep one resident model initially. Allow several instances per process only when the adapter supports them. |

Keep `LocalModelService` as the management entry point. A pure function can resolve an execution plan. Reserve lifecycle management for modules holding long-lived resources such as processes or downloads.

#### File organization

This target layout shows selected files. Braces group siblings. `[+]` marks a proposed file or subtree. `[?]` marks an optional extraction. See [the current layout](../../../../docs/dev/references/ai/local-models.md#layout) for the baseline.

```text
packages/provider-registry/
├── src/
│   ├── creators/
│   ├── providers/
│   ├── engines/{index,types,ryzen-hybrid-bridge}.ts
│   ├── local-models/{qwen,gemma,metadata,expand,types}.ts
│   ├── hardware-profiles/
│   ├── schemas/{local-model,local-file}.ts
│   └── {localModels,localRuntimes}.ts
├── scripts/generate-local-models.ts
└── data/{local-models,local-runtimes}.json

src/main/ai/
├── provider/
│   ├── extensions.ts
│   └── custom/localLlm/localLlmProvider.ts
└── localModel/
    ├── index.ts
    ├── LocalModelService.ts
    ├── acquisition/
    ├── installation/
    │   ├── BundleInstaller.ts
    │   ├── LocalModelStorageService.ts
    │   ├── RuntimeArtifactManager.ts
    │   └── {modelBundles,modelResolution,modelResources}.ts
    ├── capabilities/
    │   ├── llm/
    │   │   ├── LlmInferenceService.ts
    │   │   └── {protocol,chatSettings,toolSchema,memoryFit,recommendations}.ts
    │   ├── {embedding,asr,tts,ocr}/
    │   └── taskHooks.ts
    ├── runtime/
    │   ├── InferenceServiceBase.ts
    │   ├── {inferenceProcess,inferenceAcceleration,modelRuntime,protocol}.ts
    │   ├── executionPlan.ts                         [+]
    │   ├── instanceManager.ts                       [?]
    │   └── utilityEntries/
    │       ├── inferenceLlm.ts
    │       └── inferenceLlmHandlers.ts
    └── engines/                                     [+]
        ├── types.ts
        ├── registry.ts
        ├── {nodeLlamaCpp,llamaServer,mlx}/
        │   └── {adapter,executor}.ts
        └── ryzenHybridBridge/
            ├── adapter.ts
            ├── executor.ts
            ├── protocol.ts
            └── templates/qwen35.ts
```

The two `engines/` directories have different consumers. Registry authors edit release data and validation rules, then run `generate:local` to produce both JSON files. Desktop developers register executable behavior in the client. Updating a compatible archive only changes registry data.

| Current location under `src/main/ai/localModel/` | Target and retained responsibilities |
| --- | --- |
| `capabilities/llm/engineDefinitions.ts` | Move per-engine requirements and capability checks into each `adapter.ts`. Register adapters in `engines/registry.ts`. Keep task inputs and normalized events in `capabilities/llm/protocol.ts`. |
| `runtime/utilityEntries/inferenceLlmHandlers.ts` | Extract native llama state and calls into `engines/nodeLlamaCpp/executor.ts`. Retain worker initialization, dispatch and request serialization in the handler. |
| `runtime/utilityEntries/{multimodalServer,mlxChat,ryzenHybridBridge}.ts` | Move execution into the corresponding `llamaServer`, `mlx` and `ryzenHybridBridge` executors. Keep packaged process entry points stable. |
| `runtime/utilityEntries/{chatTemplates,qwenTools}.ts` | Let the Ryzen executor select its template. Move Qwen formatting and parsing to `ryzenHybridBridge/templates/qwen35.ts`. Extract a shared template only when a second adapter uses the same contract. |
| `installation/modelResolution.ts` and `runtime/InferenceServiceBase.ts` | Keep installed revision lookup in installation. Resolve the immutable load plan in `runtime/executionPlan.ts`. Keep resident state in the existing host until multiple instances need independent scheduling. |

Keep `registry.ts` safe to import in main. Only the worker imports executors and native bindings. Test plan selection beside the resolver, protocol fixtures beside the executor and load, cancellation and offload through the task service. A new engine for an existing task should require a release definition, a compatible model binding, an adapter, a worker registration and tests. The Agent harness and billing hook stay unchanged.

#### State and data ownership

| Independent question | Authority | Example |
| --- | --- | --- |
| Are the files installed? | Local manifest and verified files | Withdrawing a release from the remote catalog leaves the installation intact. |
| Can it run here? | Compatibility of installed resources, runtime, device and adapter | Repair a missing runtime without downloading weights again. |
| Has the user enabled it? | User choice in DataApi | Repairing the runtime preserves an explicit opt-out. |
| Is it loaded? | In-memory instance and worker state | Offload or process exit preserves installation and preferences. |

Keep Agent model references in DataApi and user inference preferences in Preference. Cache holds only replaceable information. Recompute readiness from manifests and devices at startup. Never restore process handles or device allocations from cache.

### Service dependencies and startup

The baseline below follows the service hooks at `198856d64f6c`. Solid arrows show calls or reads. Dashed arrows show update notifications and maintenance callbacks. The graph describes runtime relationships. Only the phase table below constrains startup.

```mermaid
flowchart TB
  Settings --> IpcApi --> LM[LocalModelService]
  Updater[ProviderRegistryUpdaterService] -.->|catalog changed| LM
  LM --> Resolution[modelResolution]
  Resolution --> Catalog[Provider Registry snapshot]
  Resolution --> Storage[LocalModelStorageService]
  LM --> Installer[installBundle]
  Installer --> Acquisition[Download and verify]
  Installer --> Storage
  Installer --> Artifacts[RuntimeArtifactManager]
  LM -->|syncRegistration| Models[Local provider model records]
  LM -.->|replace or remove| LLM[LlmInferenceService]
  Provider[LocalLlmProvider] -->|generate| LLM
  LLM --> Storage
  LLM --> Artifacts
  LLM --> Preferences[PreferenceService]
  LLM --> UPM[UtilityProcessManager]
  UPM --> Worker[inference.llm]
  Worker --> Native[Native binding or child process]
```

| Phase or trigger | Owner and ordering | What callers can rely on |
| --- | --- | --- |
| `WhenReady` | `LlmInferenceService` inherits worker registration from `InferenceServiceBase.onInit`. Its `onReady` subscribes to chat preferences. | Registration creates no resident model. The service can register before background storage recovery. |
| `Background` | `LocalModelService.onInit` restores installed and pending manifests, subscribes to registry updates, then sweeps stale downloads and unreferenced archives. | Restore references before reclaiming files. Operations touching a bundle wait for its cleanup. |
| `onAllReady` | `LocalModelService` synchronizes model registration before probing hardware for recommendations. | A probe failure leaves the installed model list available. |
| Catalog refresh | The updater notifies `LocalModelService`. Recompute recommendations when host data exists and invalidate the cached catalog revision. | A new offer cannot replace the installed manifest or redirect an active turn. |
| `onStop` | Management cancels downloads and awaits removals. The inference host signals shutdown and terminates the worker. | Each owner cleans up independently. A replacement must skip automatic reload once shutdown begins. |

Keep the dependency direction when introducing the resolver. The service gathers typed snapshots and passes them to a pure resolver. The resolver cannot start downloads, query the service container or spawn workers. The installer receives a commit callback for replacements. The inference queue controls when that callback runs, and storage owns the manifest write. This avoids a startup cycle between the two service phases.

### Deployment and instance boundaries

A saved Agent needs a stable selection. A loader needs exact bytes and an executable. A running request needs a live instance. Give each of those references a lifetime that matches its use.

| Concept | Identity and owner | What can change independently |
| --- | --- | --- |
| Model | Registry creator model ID | Family and model-level capability declarations |
| Variant | A specific conversion and quantization of a model | Weight shards, tokenizer, projector and their relative paths |
| Artifact | Verified file content identified by SHA-256 | Mirrors and local paths. Each reference supplies a role and path. |
| Engine | Client adapter ID and supported protocols | How the adapter prepares inputs, starts workers and decodes events |
| Runtime | Engine, version, target and verified package digest | A compatible executable update or an app-pinned native binding |
| Backend | Device placement selected for a load | CPU, Vulkan or a supported combination such as GPU and NPU |
| Deployment | Stable local configuration ID used by the selector and Agent | Variant, adapter, version constraint, placement, load options and generation defaults |
| Instance | A live load of one resolved plan | Memory, caches, active requests and observed placement |

#### Resolve a request

```mermaid
flowchart TD
  Model --> Variant
  Variant -->|required files| Artifact
  Runtime -->|package files| Artifact
  Provider -->|selected ID| Deployment
  Deployment --> Resolver
  Variant --> Resolver
  Adapter --> Resolver
  Runtime --> Resolver
  Hardware --> Resolver
  Resolver -->|missing or incompatible| Diagnostics
  Resolver -->|verified dependencies| ExecutionPlan
  ExecutionPlan --> InstanceManager
  InstanceManager -->|load or reuse| Instance
  Instance -->|engine protocol| Executor[Worker executor]
  Executor -->|engine events| Instance
  Instance -->|normalized events| Provider
```

1. The local AI SDK provider resolves the saved deployment. The resolver reads the installed manifest, adapter support, hardware inventory and requested options. It reports missing dependencies separately from incompatible combinations. Resolution has no download or process side effects.
2. The adapter checks architecture, conversion, template, runtime protocol and device support. It returns the effective modalities, tool modes, reasoning controls, context limit and supported parameters. The selector and request validation use the same result. A template and parser can supply tool calls over a text transport. An image request still requires a supported visual path.
3. The resolver pins an execution plan to verified files, the exact runtime, backend and load options. The instance manager reuses a compatible load or asks the adapter to load it. A process may host more than one instance if the adapter supports it. Requests retain their instance until completion or cancellation cleanup.
4. Apply request overrides to generation defaults. Temperature, penalties and tools normally affect one request. A change to device placement, context allocation or KV cache format requires a new plan. The adapter decides whether the current instance can apply it safely. Never expose one Agent's conversation cache to another through instance reuse.

For Qwen3.5 4B, a Vulkan deployment needs the selected GGUF. A hybrid deployment also needs NPU weights converted from that GGUF and the matching kernel. If those are missing, report the hybrid dependency and keep the Vulkan deployment usable. A second adapter may reference the GGUF only after confirming compatibility. Sharing disk bytes implies no sharing of device memory.

### Lifecycle transitions

The diagrams define the proposed observable states. They do not require four persisted enums. Track installation per revision, runtime per package and target, readiness per deployment, and residency per loaded plan. User enablement is a separate preference. Only explicit user actions change it.

#### 1. Installation and repair

```mermaid
stateDiagram-v2
  [*] --> Absent
  Absent --> Downloading: install
  Downloading --> Partial: interrupt with reusable data
  Downloading --> Absent: cancel without reusable data
  Partial --> Downloading: resume
  Downloading --> Verifying: files received
  Verifying --> Installed: verified and committed
  Verifying --> NeedsRepair: invalid file
  Installed --> NeedsRepair: missing or changed file
  NeedsRepair --> Downloading: repair
  Installed --> Removing: remove
  Partial --> Removing: discard
  NeedsRepair --> Removing: discard
  Removing --> Absent: deletion confirmed
```

`BundleInstaller` pins the candidate for an attempt. Storage records verified files in `pending.json` and publishes `manifest.json` only after verification. Never resume a corrupt file as verified. When B replaces A, B can be partial while A remains installed. A failed removal triggers a rescan of surviving files before publishing status.

#### 2. Runtime selection and replacement

```mermaid
stateDiagram-v2
  [*] --> Missing
  Missing --> Staging: install
  Staging --> Missing: first install failed
  Staging --> Available: verified first install
  Available --> Updating: compatible update requested
  Updating --> Available: cancelled before switch
  Updating --> Switching: verified and readers drained
  Switching --> Available: activated
  Switching --> Restoring: activation failed
  Restoring --> Available: previous revision restored
  Restoring --> Unavailable: recovery failed
  Unavailable --> Staging: repair
  Available --> Missing: remove after dependency check
```

`RuntimeArtifactManager` coordinates acquisition and reservations. The old runtime stays authoritative while the candidate downloads. Keep rollback files until activation succeeds. On failed recovery, retain both diagnostics, mark affected deployments unavailable and preserve weights. A JS-bound runtime can only select versions supported by the installed client.

#### 3. Deployment readiness

```mermaid
stateDiagram-v2
  [*] --> Resolving: select or restore
  Resolving --> Incompatible: unsupported combination
  Resolving --> MissingDependencies: compatible but incomplete
  Resolving --> Runnable: plan verified
  MissingDependencies --> Resolving: install or repair
  Incompatible --> Resolving: change selection or device
  Runnable --> Resolving: installed revision or load options change
```

Re-evaluate every dependent deployment after a shared runtime changes. A missing NPU file blocks hybrid execution but leaves an independent Vulkan plan runnable. A generation-only override does not invalidate a load. Recheck pinned revisions when dequeuing a request so a stale plan cannot run after removal.

#### 4. Resident instance and request ownership

```mermaid
stateDiagram-v2
  [*] --> Unloaded
  Unloaded --> Loading: explicit load or first request
  Loading --> Loaded: worker confirms load
  Loading --> Unloaded: cancelled or failed after cleanup
  Loaded --> Generating: admit request
  Generating --> Loaded: complete or cancel with reusable session
  Generating --> Unloading: cancel requires disposal
  Loaded --> Unloading: offload or idle timeout or plan change
  Unloading --> Unloaded: release confirmed
  Loaded --> Unloaded: worker exit
  Generating --> Unloaded: worker exit and request failure
```

The inference host owns the task queue. Explicit offload waits behind active work. A cancelled request returns to `Loaded` only if the adapter confirms that the session is reusable. The Ryzen adapter discards its session on abort. A worker crash clears residency and fails the active request. The next request may load again after checking readiness. Never replay a partially delivered turn automatically.

#### Model keep-alive

**Current behavior.** Preference stores `idleUnloadMinutes` per chat model. The default is 10 minutes. Zero disables automatic idle release. For both manual load and generation, `LlmInferenceService` applies the value to the current chat worker. `ProcessHost` owns the timer and rechecks the process generation, readiness, pending calls, open streams and stop barriers at expiry. The setting is per model and the timer is currently per process.

**Proposed rules.** The diagram expands the loaded idle period and request ownership in the preceding diagram into `Idle` and `InUse`. Keep-alive controls idle reclamation only. It leaves installation, model identity and the load plan unchanged. Weight reuse grants no permission to share conversation caches across sessions.

```mermaid
stateDiagram-v2
  [*] --> Idle: load confirmed
  Idle --> InUse: acquire before dispatch
  InUse --> Idle: last request closed and reusable
  InUse --> Released: abort requires disposal
  Idle --> Idle: timeout changed or new deadline
  Idle --> Released: valid deadline and no users
  Idle --> Released: manual offload or replacement
  Released --> [*]
```

| Event | Timer and resource ownership |
| --- | --- |
| Manual load or first inference | Start the timer after load confirmation if no request owns the instance. Manual load follows the same timeout. |
| New request, streaming or cancellation | Acquire before dispatch and cancel the old timer. Start a full interval after the last request or stream closes, including cancellation cleanup. Abort that requires disposal ends residency immediately. |
| Agent waiting for a tool or approval | Count time without active worker calls as idle. A long wait can release the model. Reload the same configuration on the next call. An open Agent session alone does not hold the model. |
| Timeout edit | Restart from the edit time when idle. While busy, apply the new value at the next idle transition. Zero clears the timer. |
| Release, switch or shutdown | Manual offload, model switches, runtime replacement and application quit override keep-alive. Closing to the tray preserves the policy. An old timer must never release a new instance. |

Reuse the `ProcessHost` timer while one model is resident. If a process later hosts several instances, move the idle deadline and active use count to the instance manager. Release only expired instances with no users. Allow idle shutdown of the host only after its last instance is released. Avoid competing timers for the same resource.

#### Switching revisions under load

```mermaid
sequenceDiagram
  participant M as LocalModelService
  participant I as BundleInstaller
  participant Q as LlmInferenceService
  participant S as Storage
  participant W as Worker
  M->>I: Stage runtime B for installed A
  I->>S: Verify B and retain A
  I->>Q: Queue replacement with commit callback
  Q->>Q: Wait for prior requests and check cancellation
  opt A is resident
    Q->>W: Stop A and await release
  end
  Q->>S: Commit B
  opt Previously resident and still admitted
    Q->>W: Load B
    alt Load succeeds
      W-->>Q: B ready
    else Load fails
      Q->>S: Restore manifest A
      Q->>W: Attempt to reload A
      Q-->>I: Report update failure even if A recovers
    end
  end
  I-->>M: Return outcome
  M->>M: Reconcile affected registrations
```

| Concurrent operation | Ordering and recovery |
| --- | --- |
| Cancel and commit | A queued switch can be cancelled. After the manifest write starts, await its outcome before releasing reservations. If A was already stopped before cancellation, its installed revision can remain unloaded. |
| Remove and generate | Reserve removal before accepting more work. Reject stale queued requests and stop the affected worker before deleting files. Repeated removals join the same operation. Ordinary offload leaves the files alone. |
| Remove and download | Cancel and await the download, wait for cleanup of the same bundle, then delete and reconcile registration. Reclaim shared resources only after checking other manifests, pending installs, reservations and live readers. |
| Restart after interruption | Read the committed manifest first. Keep compatible staged files for retry. If required files fail verification, offer repair. Restore no resident state from disk. |

#### Rollout

1. Preserve the registry wire format, installation paths and existing release IDs. Map each old ID to a default deployment that works offline.
2. Exercise one adapter contract with native bindings, HTTP and stdio before moving protocols and templates into their executors. Resolve and update runtimes independently through the existing management entry point.
3. Share capability resolution across the selector, request validation and loading. Use the resulting plan to decide instance reuse.
4. Verify multiple compatible engine bindings for one variant before introducing shared storage. Reclamation must account for resources still needed after cancellation or restart.

## Alternatives considered

- A bundle per engine and platform preserves today's IDs but duplicates installation state. Deduplicating files alone cannot tell an Agent which template, capabilities or device to use. A deployment keeps that selection explicit.

## Acceptance criteria

- AC1 — Reopen a saved Agent offline with an existing release ID. It resolves the same verified files and adapter without a new download. (verification: integration, deployment resolution)
- AC2 — With one GGUF and no NPU files, Vulkan remains selectable and hybrid reports its missing dependencies. Image input fails before dispatch to the text-only worker. (verification: unit, adapter and provider)
- AC3 — A temperature change reuses the load. Offloading during generation waits for the reader. A failed runtime replacement restores the working revision and leaves weights intact. (verification: integration, instance manager)
- AC4 — Two compatible deployments use one verified weight file. Removing one and restarting preserves the other. Cleanup after the last removal respects pending work and active readers. (verification: integration, storage)
- AC5 — Block generation, queue offload, then request removal twice. Both callers observe one removal. No queued request opens the deleted files. A second installation using the same runtime remains runnable. (verification: integration, inference queue and storage)
- AC6 — Interrupt replacement before commit, during commit and after a failed reload. Restart each case and verify the committed revision, repair diagnostics and absence of stale residency. (verification: integration, runtime replacement)
- AC7 — Advance a fake clock past the timeout during a stream. Release occurs only after a full idle interval following close. Verify timeout edits, zero, explicit offload, tool waits and a stale timer after replacement. (verification: unit, process host and inference service)

## Risks

A release ID alias can drift if recomputed from the latest catalog. Persist the original binding. A matching digest proves byte identity only. Validate the adapter and any companion files before reuse.
