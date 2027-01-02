---
description: Local model subsystem — the bundle catalog, on-disk installation state, verified acquisition, and the worker runtime that infers over installed models
sources:
  - src/main/ai/localModel
  - src/renderer/hooks/useLocalModel.ts
  - src/renderer/hooks/useLocalModelCatalog.ts
  - src/renderer/hooks/useLocalModelResidency.ts
  - src/renderer/pages/settings/DependenciesSettings
  - src/shared/data/cache/cacheSchemas.ts
  - src/shared/data/presets/localModel.ts
  - src/shared/data/presets/localLlm.ts
  - src/shared/ai/localTranslation.ts
  - src/shared/ai/modelSuitability.ts
  - src/main/ai/provider/custom/localLlm
  - src/shared/ipc/schemas/localModel.ts
---

# Local Models

Cherry Studio runs eight model tasks locally. These include knowledge-base embedding,
PaddleOCR text recognition, [privacy redaction](./privacy-redaction.md) with AstrLink Guard,
speech recognition with FunASR Nano, Qwen3-ASR or X-ASR, speech synthesis with Qwen3-TTS or Kokoro,
translation with Hy-MT3, telling speakers apart with Nemotron 3 Diarization, and local chat through llama.cpp (GGUF), MLX (Apple Silicon, macOS 26.2+) or Ryzen Hybrid
Bridge (Windows and Linux x64). The app downloads model bundles and required native runtimes on demand.

## Where local inference fits

The [AI pipeline](./core-architecture.md) owns conversation state, streaming and persistence. The [Agent session driver](./agent-session-runtime.md) can own its own model connection. When it calls Cherry's gateway, the driver retains tool execution and continuation. The diagram follows requests that select the local provider.

```mermaid
flowchart TD
  Chat[Chat via AiStreamManager] --> SDK[AI SDK model call]
  Agent[Agent driver] -->|when routed through Cherry| Gateway
  Gateway --> SDK
  SDK --> Provider[LocalLlmProvider]
  Provider -->|LanguageModelV3CallOptions| LLM[LlmInferenceService]
  LLM -->|SDK options and engine load plan| Worker[inference.llm utility process]
  Worker --> Native[Native binding, llama-server or Ryzen stdio]
  Native --> Worker
  Worker -->|SDK stream parts or generate result and lifecycle events| LLM
  LLM -->|SDK stream parts or generate result| Provider
  Provider -->|doStream or doGenerate| SDK
```

The provider extension in `src/main/ai/provider/extensions.ts` registers `provider/custom/localLlm`. The provider preserves AI SDK V3 prompt parts, tool call IDs, separate tool results and function schemas. It validates inline media, selects supported options and sends cancellation through the utility process transport. Headers and the caller's AbortSignal stay in the main process. The service adds the load plan and consumes session and context events locally.

Each executor translates the SDK prompt to its native format. Streaming uses `LanguageModelV3StreamPart` with stable part IDs. Non-streaming calls collect ordered content in a `LanguageModelV3GenerateResult` without sending token events. Executors preserve native tool IDs when available and generate IDs for calls from runtimes that supply none. A local engine can use stdio without exposing an HTTP endpoint to the Agent.

Settings use a separate management path through IpcApi and `LocalModelService`. The service combines Provider Registry candidates with installed and pending records, coordinates `BundleInstaller` and `RuntimeArtifactManager`, and synchronizes model registration. Both management and inference consult the installed files and runtime dependencies. Embedding, OCR, redaction, ASR and TTS use their own task contracts and workers.

## From a chat model ID to a running model

A catalog entry, an installation and a loaded model answer different questions.

| Question | Current source of truth |
| --- | --- |
| What can I install? | Provider Registry joins a model release to a compatible runtime for the target platform. A catalog refresh can change the offer. |
| What have I installed? | The local manifest pins the release. Storage checks its files and dependencies before use. |
| What does a local provider selection run? | The local AI SDK provider resolves the selected model ID. The installed bundle determines the engine. |
| What occupies memory? | The chat worker holds the resident model. The inference service checks its bundle ID and runtime profile before reuse. |

For example, the Ryzen Qwen3.5 4B definition lists one GGUF and one engine binding. Generation expands it into separate Linux and Windows x64 release IDs. Both reference the same weight digest. Compatible installations on the same machine can share a verified standalone GGUF across engine bindings. Each binding keeps its own manifest, load options and worker state.

Updating the runtime can reuse verified weights. Loading creates or reuses resident state. Offloading releases that state and keeps the installation available for the next request. Removing the bundle deletes its installation. See [Local chat](#local-chat) for worker behavior and the [execution architecture proposal](../../../../.agents/notes/implemented/architecture/2026-12-25-local-inference-execution.md#deployment-and-instance-boundaries) for the proposed separation of model selection, execution and shared storage.

## Layout

```text
src/main/ai/localModel/
├── index.ts                       ← the module's public API; import through it
├── LocalModelService.ts           ← management facade: list/status/download/remove/readiness/GC
├── acquisition/
│   ├── runtimeArtifacts.ts        ← platform selection and desktop installation paths
│   ├── modelSource.ts             ← HuggingFace / ModelScope mirror table
│   ├── downloadEngine.ts          ← mirror fallback, streaming + sha256, atomic writes
│   ├── bundleDownload.ts          ← a bundle's files: mirror order, weighted progress
│   ├── derivations.ts             ← transforms applied to a fetched file before it lands
│   ├── runtimeStorage.ts          ← installed files, staging and removal
│   └── tarballArtifact.ts         ← npm-published native runtimes
├── engines/
│   ├── types.ts, registry.ts      ← main-process engine contracts and adapter selection
│   ├── executors.ts, session.ts   ← lazy executor loading and session lifecycle
│   ├── sdk.ts                     ← shared SDK output and native formatting helpers
│   └── <engine>/                 ← adapter.ts, executor.ts and engine-specific templates
├── installation/
│   ├── modelBundles.ts           ← release mapping, desktop paths and engine selection
│   ├── modelResolution.ts        ← Registry candidates and local release views
│   ├── LocalModelStorageService.ts ← model files, manifests and runtime references
│   ├── RuntimeArtifactManager.ts  ← shared downloads, reservations and cleanup coordination
│   ├── sharedFiles.ts            ← serialize acquisition and cleanup by content digest
│   ├── modelResources.ts          ← combined file and runtime checks
│   └── BundleInstaller.ts          ← installation attempts, progress and cancellation
├── runtime/
│   ├── executionPlan.ts          ← resolve a committed release and settings before dispatch
│   ├── modelRuntime.ts            ← task and engine bindings, required native artifacts
│   ├── InferenceServiceBase.ts    ← typed utility-process host and per-task queue
│   ├── inferenceProcess.ts        ← process definitions, typed contracts, init data
│   ├── inferenceAcceleration.ts   ← platform → execution provider
│   ├── protocol.ts                ← child init and runtime-profile types
│   └── utilityEntries/            ← one packaged process entry and handlers per task
└── capabilities/
    ├── taskHooks.ts         ← removal behavior keyed by task
    ├── embedding/                 ← facade, protocol, pooling, model paths, limits
    ├── ocr/                       ← facade, protocol, model paths
    ├── redaction/                 ← facade, protocol, token offsets and BIO decoding
    ├── asr/                       ← facade, discriminated engine requests, selected model paths
    ├── tts/                       ← facade, complete WAV and bounded PCM contracts
    ├── translation/               ← sessions that hold a translation model, prompts
    ├── diarization/               ← streams that tell voices apart: mel spectrum, voice memory
    └── llm/                       ← chat facade, protocol, hardware recommendations and memory estimates
```

## Model definitions and desktop installation

A logical model owns its identity, native context limit and default capabilities. Each variant owns one format, quantization and set of files. Its engine bindings declare release IDs, execution defaults and capability overrides. Several engines can reference the same weights. The generator expands platform-specific bindings against compatible runtime archives and emits the two v5 release lists.

Provider Registry publishes GGUF and MLX candidates in `local-models.json`. The bundled snapshot marks default chat entries with `preset`. Hardware profiles rank candidates without hiding other variants. LocalModelService joins the catalog with Storage by bundle ID, keeping local installations visible even if a candidate disappears.

Under `feature.llm.models`, new standalone GGUF installations use `.weights/<sha256>/model.gguf`. The installer serializes downloads for each destination and verifies the digest before reuse. Existing bundle-local files and partial downloads keep their paths. Multi-file models retain their relative paths under `<bundle-id>/<file-set-digest>` so loaders can find adjacent files. The file-set digest covers the ordered relative paths and SHA-256 values.

Removal and startup cleanup retain shared weights while a committed or pending manifest references them. A download in progress also excludes the file from cleanup. Only the disk file is shared. Each model load resolves its own release and context size, and changing sampling settings alone can reuse the loaded instance.

The downloader verifies each file before Storage records its filesystem identity in `pending.json`. A pending release without reusable data is ignored on restart. Once every file is present, Storage atomically renames the pending manifest to `manifest.json`. An interrupted replacement leaves the previous manifest and weights available. On the next startup, a verified current installation allows Storage to reclaim superseded file sets while preserving a staged replacement. Removal deletes the bundle root.

The manifest records the release, required runtime versions and verified file identities. Loading checks the installed version, file sizes and identities, and runtime availability. A changed file needs repair even when its size matches. Listing models does not hash the weights again.

Provider Registry ships the embedding, OCR, redaction, ASR and TTS file lists in `bundledModelAssets` from its data entry. Desktop binds each asset to an installation path and an engine in `installation/modelBundles.ts`. The runtime module defines which engines support each task and which parameters they need. Two models for the same task can use different engines.

### Bundles

A **bundle** is what a user installs: one task's files, fetched, verified, reported
and removed as a unit. It is the first-class citizen rather than a single file because a
task rarely is one file — OCR needs detection weights, recognition weights and a
character dictionary, while FunASR needs its encoder, LLM, embedding, tokenizer and
voice-activity detector.

Each `BundleFile` carries:

| Field | Purpose |
|---|---|
| `key` | Stable name for addressing one file (`detection`, `dictionary`, …) |
| `relPath` | Where it lands under the bundle's install dir; may nest |
| `repo` / `remoteFile` | Default repository path resolved against each mirror at download time |
| `sources` / `sizeBytes` | Audited alternative: per-mirror repository, immutable revision and path, plus exact byte length |
| `urls` / `sizeBytes` | Direct distribution URLs: a fixed-order list or `{ china, global }` pair ordered by egress region |
| `sha256` | Digest of the **fetched** bytes, verified while streaming |
| `minBytes` | Floor for the **installed** file, used by the disk scan |
| `weight` | Share of the bundle's progress bar (≈ file MB) |
| `derivation` | Optional transform applied before the bytes land |

`sha256` and `minBytes` describe different things whenever a `derivation` is present: the
OCR dictionary is fetched as the recognition model's `inference.yml` (digest checked) and
written as a parsed `ppocrv6_dict.txt` (size floor checked).

Bundles and shared artifacts may also declare `provenance`: immutable upstream and license
evidence, plus conversion provenance where downloaded bytes are derived from another model.
This metadata is for auditability; `repo` or `sources` still own the actual download locations.

### Tasks, capabilities and bundles

- A **task** (`ModelTask` in Provider Registry) selects the model's job and runtime hooks.
  Each bundle has one task among `embedding`, `ocr`, `redaction`, `asr`, `tts`, `translation`, `diarization` and `llm`.
- A **capability** (`ModelCapability` in Provider Registry) describes a supported feature.
  The list and model registration derive capabilities from the same release fields.
  Input modalities determine media support, `functionCall` enables the tool tag and
  `thinkingToggle` enables the reasoning control. The list shows the default context
  and capabilities of the installed release, then the pending or available release.
- A **bundle ID** identifies a logical model selection across release changes.
  Status, download, cancellation, removal and inference preserve this identity.
- A **release ID** identifies a chat bundle's base model, format, architecture, ordered file roles, paths, sizes and hashes, engine, context limits, input modalities, function calling, thinking toggle and sampling defaults. Changes to labels, download mirrors or hardware recommendations preserve the ID. Runtime artifact versions are pinned separately in the manifest.

`DEFAULT_LOCAL_MODEL_BUNDLE_BY_TASK` holds recommendations for consumers without a model
selector. `isDefaultModelReady(task)` is only for those consumers; selected models use
`isModelReady(bundleId)` or `refreshStatus(bundleId)`. Installing A must never make B ready.
The catalog allows multiple bundles with the same task. Engine process initialization
names its runtime artifacts directly; it does not resolve them through a default model.

For chat models, `chatVersions(id)` exposes the Registry candidate, committed installation and pending installation independently. An active installer keeps its selected bundle until the operation finishes.

| Operation | Data source |
| --- | --- |
| Status and settings | Committed installation, then pending installation, then available candidate |
| Download | Available candidate. After withdrawal only a pending download can resume. |
| Inference | Committed installation with verified files and a usable runtime |
| Cancel | Active installer |
| Remove | Local installation or pending download. Removal of an absent model succeeds without deleting files. |

Storage restores each manifest independently. Both manifests must already contain a normalized release. If parsing would add defaults or change any stored value, Storage ignores that manifest. A damaged pending manifest leaves the committed installation available.

Runtime IDs must match the release. Each verification record must reference a declared file and match its expected size. A committed manifest must cover every file. A pending manifest can cover a subset. Releases with identical weights can reuse those files while keeping their inference settings separate until commit.

Put each engine in a directory named after its camel-cased ID, for example `llamaServer/` for `llama-server`. The main process discovers `*/adapter.ts` eagerly for synchronous artifact, capability and release queries. Each adapter extends `RequestByEngine` with its request type. The worker discovers `*/executor.ts` separately and loads the selected module on first use. Its default export opens a session. Keep hardware probes and application services out of the worker import graph.

Explicit loading and generation share a queue and release the previous engine before switching. The worker executor owns the native protocol and session. It returns session information on load and sends `session_info` during generation. The inference service clears the previous observation on replacement, unload or worker exit. Settings shows an active backend only when the resident session reports it. Hardware detection and installed archives describe availability.

Executors report what they can observe. MLX reports Metal and its effective window. The server verifies GPU placement at load time and reports the backend and effective context. Ryzen reports the selected Vulkan or hybrid mode, without inferring a layer count.

Removal invalidates queued requests and replacements for the affected model. The queue checks the model generation again after stopping the previous worker and before publishing a replacement. Cancellation can skip a queued replacement. Once the manifest commit starts, subsequent requests wait for it to finish.

### Ryzen Hybrid Bridge

Each Ryzen engine binding must declare a supported `template` and a boolean `functionCall`. An explicit `false` disables tool calls. The client ignores installation manifests that lack either field.

The optional `engineModels` list in `local-models.json` keeps native releases separate from the older GGUF and MLX catalog. Linux and Windows x64 clients download assets from [Ryzen Hybrid Bridge releases](https://github.com/lianshuang-photo/ryzen-hybrid-bridge/releases). For catalog version `0.1.0`, attach `ryzen-hybrid-bridge-linux-x64.tgz` and `ryzen-hybrid-bridge-win32-x64.tgz` to tag `v0.1.0`. Each tarball contains a top-level `package/` directory. No `package.json` is required. The catalog supplies the runtime URL, archive size and SHA-256. The client restricts Ryzen downloads to the upstream GitHub release path. Compatible runtime updates reuse the installed weights. The model installer commits the archive and a single GGUF together with any matching NPU files. New installations share a verified runtime by SHA-256. Older per-model archives remain readable. Startup removes unreferenced shared archives. A failed activation of a resident model restores its previous manifest and attempts to reload it. A cold start verifies a private copy and unpacks it under the app temp directory. Allow space for the copy and extracted files.

The package must provide executable `package/bridge` implementing the [stdio protocol](https://github.com/lianshuang-photo/ryzen-hybrid-bridge/pull/11), `flm`, `flm-worker.so`, `vulkan-worker`, `cpu.so`, `vulkan.so` and their relocatable dependencies as regular files. The client starts the bridge directly. The local AI SDK provider uses the existing inference worker to send text turns and receive deltas, token counts and context errors. For Qwen3.5 4B and 9B, the client renders tool definitions and prior results in ChatML. It forwards complete calls to the AI SDK only after checking the requested names and argument schemas. Truncated calls cannot trigger tools. Existing installations gain this capability from the client. Cancellation terminates the process group. The next request reloads the model.

Windows uses `bridge.exe`, `flm.exe` with the embedded worker, `vulkan-worker.exe`, `cpu.dll` and `vulkan.dll`. Both platforms accept a Python entry point at `package/bridge.py` with the same arguments when Python and its dependencies are installed. Rebuild the Vulkan worker with the matching streaming protocol before testing.

Publish through the existing catalog generator. Update the engine bindings in `packages/provider-registry/src/local-models/qwen.ts` when the package and weights are available, then run `pnpm --filter @cherrystudio/provider-registry generate:local`. For Vulkan-only inference, use a runtime supporting `--stdio --mode gpu` and omit both `xclbin` and all `npu/` files. Version 0.1.0 requires hybrid inference. The Qwen3.5 4B Vulkan releases expose `thinkingToggle`. With thinking enabled, the adapter streams reasoning until the first closing `</think>` tag and sends subsequent content as text. Each hybrid text-only release uses a distinct bundle ID, `format: 'gguf'`, `engine: 'ryzen-hybrid-bridge'`, a `runtime` reference with a target and compatible major.minor line, a `template` ID, a top-level `xclbin` kernel folder, and model files at `model.gguf` and `npu/...`. Set each source's `remoteFile` to its original repository path. Use NPU weights converted from that exact GGUF. The context window is at most 32,768 tokens.

### Shared artifacts

A **shared artifact** is a pinned native runtime. Embedding, OCR, redaction (`onnx-ner`) and
speaker detection (`onnx-diarization`) use `onnxruntime-node`. FunASR, X-ASR and Kokoro use `sherpa-onnx`. Qwen3-ASR, Qwen3-TTS and MLX chat share the same mlx-node archive. Hy-MT3 uses the `llama-server` that GGUF chat models use. The `requiredArtifacts` function in `runtime/modelRuntime.ts` derives dependencies from the selected engine. Installation, manifest recovery and cleanup use the same function. A shared archive stays on disk while another installed bundle needs it.

Provider Registry generates `data/local-runtimes.json` from `src/localRuntimes.ts` with
`pnpm --filter @cherrystudio/provider-registry generate:local`. Desktop imports
`bundledLocalRuntimes` from the package and maps each runtime ID to an application path.
Only an application update changes JS binding pins. The same file contains a separate `engineRuntimes` list from `src/engines/`. The remote updater validates this list with the model snapshot. The loader resolves a compatible archive by engine and platform. Installed manifests pin the resolved version, URL, size and digest.

The runtime registry resolves a platform entry into one base archive and optional
accelerator groups. Each group requires all its archives. For example, the CUDA
plugin and its runtime libraries ship separately on Windows and Linux x64.
Runtime storage checks the base archive independently of hardware detection.
A complete CPU runtime stays usable when a GPU group is missing or incomplete.
After hardware detection, `RuntimeArtifactManager` creates a `RuntimeInstallPlan`
for each dependency with missing archives. Disk preflight and installation share
these plans. Before each transfer the manager skips archives another caller
has completed. It installs the required base first. When all mirrors fail to
deliver a verified optional archive, the manager keeps the CPU runtime and
skips the rest of that accelerator group. A later install can retry the group.
Cancellation, local I/O errors, extraction failures and required archive failures
propagate to the installer even if the CPU runtime is still usable.

Storage invalidates the previous receipt before replacing files. It atomically
publishes `.runtime.json` after verifying every installed file. The receipt binds
the artifact ID, version, platform, install directory and archive digest to each
file's identity and SHA-256. A status check compares nonempty files against the
recorded size, inode and modification time (ignoring `ctimeMs` while still accepting
legacy 4-part receipts). Startup and one-shot post-startup recovery rehash files whose
identity changed, refresh their metadata only when their contents still match, and
refresh affected model statuses.

The preflight credits validated chunks of each runtime archive and separately
accounts for the extracted files, even when the archive is fully downloaded.
Discarding a partial triggers a fresh space check on the staging volume for
the full archive and its extracted contents.
Cleanup considers every declared archive so changing backends preserves valid
partial downloads for the other accelerators.

`platforms` is a support matrix. A missing entry means the artifact
ships nothing there, so every bundle requiring it reads as `unsupported` rather than
offering a download that could only fail. Each entry pins its npm package and tarball digest
and lists the files extracted for that target. `onnxruntime-node` selects a platform subtree
from one package and has no Intel Mac build; `sherpa-onnx` uses one npm package per platform
(including Windows ARM64 via `@cherrystudio/sherpa-onnx-win32-arm64`, pinned in
`packages/provider-registry/data/local-runtimes.json`), and `llama-server` and `ffmpeg` likewise ship platform
packages under `@cherrystudio/*`, resolving across `npmmirror` / `npmjs` (and any user
`npmRegistry` override).

### Obtaining a checksum

The model registries publish digests, so adding a model needs no download:

- HuggingFace — `GET /api/models/<repo>/tree/main?recursive=true`, read `lfs.oid`
  (LFS files only; small files report a git blob SHA-1 instead)
- ModelScope — `GET /api/v1/models/<repo>/repo/files?Revision=master`, read `Sha256`

Compare every declared source before committing an entry. One digest can only serve a
download that falls back between sources if the file is byte-identical on all of them.
Files using `sources` must pin each registry revision; the source list, exact `sizeBytes`,
digest and catalog-level provenance together form the auditable acquisition record.

## Acquisition

The boundary resolves the download source preference once per attempt into `china-first` or
`global-first` via `resolveDownloadSourcePreference()` (falling back to local timezone when IP
geolocation is unreachable) and reads any user-configured `githubMirror` / `npmRegistry` overrides
from `feature.binary.install_settings`, preserving default mirrors as fallbacks.

Both model files and runtime archives use `downloadFile`. Callers supply candidate URLs,
a stable destination and the expected digest. The downloader returns the successful URL
and reports completion once the verified output is committed. Derived text files use a
caller-provided transform after the input digest matches.

1. **Speed probe** (`rankMirrorsBySpeed`) — multi-source files (`>= 4 MiB`) probe initial chunk
   throughput concurrently across mirrors before starting the full download.
2. **Mirror fallback** (`withMirrorFallback`) — try each mirror in ranked/region order; for files
   with paired China and global URLs, keep the last verified region/host first for the rest of this
   bundle download while preserving the other source as a fallback.
3. **Stream and verify** (`streamToFileVerified`) — single-stream downloads use a 30s stall timeout
   so hung connections trigger mirror fallback, and write `${dest}.tmp-<uuid>` atomically after the
   digest matches; large files (`>= 16 MiB`) use concurrent HTTP `Range` downloads into deterministic
   `${dest}.part` + `${dest}.part.json` files so cancellations, mirror switches, and restarts resume
   already-completed chunks (and disk preflight credits validated `.part` chunks, re-checking space if
   a fallback discards them), while `sha256` mismatch or `ENOSPC` deletes the partial files (and a
   resumed composite digest mismatch retries the active mirror once with an empty partial).
   `LocalModelService` cancels in-flight downloads and waits for in-flight removals in `onStop()`,
   and sweeps leftover `.tmp-` files (plus `.part*` only for already-installed files) in `onInit()`.

Two properties are worth stating because they are easy to break:

**Verification lives inside the attempt, not after the loop.** A mirror that serves a
stale, truncated or intercepted body fails exactly like an unreachable one, so the next
mirror still gets its turn. Verifying after the loop would let one bad-but-reachable
mirror make the whole download terminal.

**Abort is not a mirror failure.** A cancelled download stops at the current attempt
instead of walking the remaining mirrors re-issuing requests that would be aborted too.

The digest also replaced the size floor the download path used to depend on: a floor
cannot catch a corrupted body of the right length, while a digest catches truncation,
LFS pointers and captive-portal pages as a side effect.

## Install state comes from disk

`LocalModelStorageService` checks native model files against their minimum sizes.
For chat it checks the file sizes and identities recorded in the installation manifest.
The downloader verifies SHA-256 when the bytes arrive. Status queries do not hash weights.
`modelResources.ts` combines these checks with runtime availability and download sizes
from `RuntimeArtifactManager`. Neither resource owner depends on the other.

FunASR Nano installs the compatibility decoder as `llm.int8.compat.onnx`. An older
`llm.int8.onnx` does not satisfy readiness: the existing incomplete-install retry downloads
only the new decoder and reuses the other bundle files. The old decoder remains unused
until the bundle is removed. The compatibility decoder uses a pinned ModelScope source;
the older Hugging Face decoder is not a fallback for it.

Bundle files and shared artifacts are scanned separately, and callers compose them. A
bundle whose weights are complete but whose runtime is missing keeps the `not_downloaded`
status and includes a `missing_shared_runtime` hint so the model row can explain why it is
unavailable. Download installs only the missing runtime rather than re-fetching the model files.

### Superseded layouts

A bundle may declare a `legacyInstallSubdir` alongside its current one. `resolveInstalledDir`
prefers the current layout, falls back to the legacy directory, and — when only the legacy
copy exists — tries once to move the files into place.

That move is best-effort on purpose: a live inference worker can hold the files open, and
the fallback (keep loading them where they are, retry on a later run) costs nothing, while
treating a failed move as "not installed" would re-download hundreds of MB that are already
on disk.

It is also all-or-nothing. A move that stops partway puts back whatever it already moved,
because an install split across both layouts leaves *neither* complete — a model entirely on
disk would then read as incomplete and be fetched again. `resolveInstalledDir` re-reads both
directories afterwards rather than trusting the attempt's own verdict, so the one case that
cannot be repaired reports "nothing installed" instead of handing out a path that has since
lost files.

### Offline copies

A machine without network access can be seeded by copying files from a connected one, but both
parts are required. The bundle's files alone leave its shared runtime missing, so the bundle
still reports not-installed.

- Model files: `{userData}/Runtime/models/pp-ocrv6/` (for the OCR bundle; the files sit directly
  in that directory, with the names from its `files` list).
- Shared runtime: `{userData}/Toolchain/onnxruntime/<installSubdir>/` for the platform in
  `packages/provider-registry/data/local-runtimes.json`, such as `napi-v6/linux/x64`. This part is platform- and architecture-specific,
  so copy the entire directory, including the hidden `.runtime.json` receipt, from
  a matching release and platform before starting the app. Files without a valid
  receipt require reinstallation.

Model files are platform-independent and can come from any machine. The `Toolchain` contents
must match the target's OS and architecture.

## Installing and removing

`LocalModelService` owns one active operation per logical bundle ID. An absent entry
means idle. During installation callers share the pinned target and promise. Cancellation
and completion move the operation into finalization. Retries wait for finalization and
recheck removal and shutdown before starting. A removal takes ownership after acquiring
the task guard, drains any previous download and blocks new ones until cleanup ends.

`installBundle` executes one attempt with a caller-owned abort signal and progress
callback. It can wait for startup cleanup or a pending region probe without blocking
cancellation. The service keeps interruption details separately, scoped to the attempted
release so a failed upgrade cannot override the status of the installed version.

`InstallationResult` identifies the attempted target and reports `installed`, `cancelled`
or `failed` with the original error. A verified installation takes precedence over a
late cancellation. The service maps these outcomes to the existing IPC results
`ready`, `cancelled` or a rejected request. A failed upgrade leaves the previous
release's status intact when queried after the attempt.

Downloads run shared runtimes first, then the bundle's own **missing** files, on one
weighted progress scale. Two consequences worth keeping:

- Files already on disk are never re-fetched, so repairing a half-finished install — or one
  missing only its runtime — costs only what is actually missing.
- A failed runtime repair preserves existing model weights. Validated partial chunks
  remain available for the next attempt.

`LocalModelService` handles each installation result once, including when callers share
a download. After an attempt, removal or startup it checks all committed chat installations,
including models sharing a repaired runtime. Registration failures leave verified files
available and are retried on the next chat status refresh.

The service acquires any task-specific removal guard before cancelling a download.
It waits for the download and startup sweep, then stops inference while Storage deletes
the bundle root and clears both installation records. Preference cleanup, registration
updates and runtime collection follow deletion. The guard is released even on failure.

## Removal

Removing a bundle has two independent questions, and they are answered in different places:

- **Is the bundle itself still in use?** A task-specific concern, so the guard belongs with
  the task, not with the generic installation layer. `remove()` then returns `removed: false` and
  a `reason`, which settings shows:

  | Task | Refused while | `reason` |
  | --- | --- | --- |
  | Embedding | a knowledge base refers to the model | `knowledge_base` |
  | Speech recognition | audio is being recognised, or waits for its turn | `recognition` |
  | Translation | a session is open, also through silence | `translation` |
  | Telling speakers apart | a stream is open | `interpretation` |
  | Chat | the model is answering, or an answer waits for its turn | `chat` |

  A model that is only loaded can be deleted, and so can one that is being loaded. OCR, redaction
  and speech synthesis have no guard. Deleting their model stops the work.
- **Is a shared artifact still needed?** Installed and pending bundles can both retain a shared runtime.

`InferenceServiceBase.acquireRemovalGuard(bundleId)` refuses while work with the model is running or
queued. Otherwise it turns new work away until the caller releases it.

`removeModelThen(bundleId, after)` blocks new and queued requests for that model. It stops
and awaits the worker only when that model is resident, before deleting open weight files.
Removing an unused model does not terminate another model's active inference. Each adapter
must release the previous model before loading a different model; residency remains bounded.

For a replacement, the inference queue finishes earlier requests and stops the
resident worker for that model before committing the new manifest. The old
manifest retains the runtime until then. Cancelling while queued leaves the old
worker and manifest intact. Later requests resolve the newly committed release.

`LocalModelService` requests runtime cleanup after removal, replacement or an interrupted download.
`RuntimeArtifactManager` keeps one state per artifact with a reservation count and
at most one operation (install, sweep or removal). It checks current Storage references
and publishes the operation synchronously before starting I/O. Committed and pending chat model
manifests retain their dependencies even after catalog withdrawal. Native bundles retain
theirs while their files are complete. A new reservation waits for an ongoing removal.

Concurrent installers share a transfer. Each caller then checks the steps its own plan
still needs. Failure of an optional group can be retried on the next attempt. A failing
progress listener cannot interrupt another subscriber. Only the last waiter cancels
a transfer and waits for its staging cleanup.

`updateSharedRuntime('llama-server')` fails with `localModelErrorCodes.RUNTIME_IN_USE` while a
translation session is open, because the update replaces the files that the session runs from.

Removing installed binaries preserves the runtime staging directory. Startup sweeps each
runtime once, retaining validated partial downloads and clearing stale extraction files.
Model file cleanup runs independently for each bundle.

## Runtime

Inference runs in an Electron `UtilityProcess`, **one per task**. Sharing a single
process would mean that cancelling an OCR download — which must release the file handles on
its weights — also evicts the 600MB embedding pipeline an unrelated knowledge-base index is
mid-way through. Separate processes isolate native runtimes, pending requests and termination.

Each host is a lifecycle service (`EmbeddingInferenceService`, `OcrInferenceService`,
`RedactionInferenceService`, `AsrInferenceService`, `TtsInferenceService`, `TranslationInferenceService`,
`DiarizationInferenceService`) over `InferenceServiceBase`. The host serializes calls and selects the runtime profile;
`UtilityProcessManager` owns spawning, cancellation, idle release and teardown:

- **Lazy spawn** on the first request, and respawn when the acceleration profile changes —
  a process's execution provider is fixed at session creation.
- **One request at a time** through a `concurrency: 1` queue. A single native inference
  session gains nothing from concurrent calls, and this lets several callers reach the same
  instance with no other coordination. A streamed execution retains its slot until `closed`,
  including cancellation cleanup; returning its handle does not release the queue.
- **Terminate cancellation** for inference, so aborting a native call cannot leave it running.
  Translation cancels one request and keeps its process, because `llama-server` can stop a request.
- **Idle release** after 10 minutes for ASR so successive dictations can reuse the recognizer.
  Embedding, OCR, redaction and TTS processes exit after 60 seconds of inactivity. The translation
  process stays until its session closes, and the one that tells speakers apart ends with each stream.
  All processes stop during application shutdown.

### Protocol

`inferenceProcess.ts` declares one typed utility-process contract per task. Connect-time
init data carries the app root, artifact-path map and runtime profile; request and result
payloads live beside their facade under `capabilities/<name>/protocol.ts`. The core utility-
process layer owns request ids, structured cloning, cancellation, errors and child logging.

Results are typed **per request method** rather than merged into one struct of optional fields,
so each client and child handler share the exact input, output and event contract.

### Utility-process entries

Each task has a packaged entry under `runtime/utilityEntries/`, built separately from
the main process. The entry calls `serveUtilityProcess` with its typed handlers and shares only
child-safe package loading, model caching, cleanup and hardware fallback from
`inferenceRuntime.ts`.

Adding a task is therefore a new contract, handler and utility-process entry, not
another branch in a shared request dispatcher. Models load by absolute path; downloading and
proxy policy remain in the main process.

### Hardware fallback

A process started on DirectML, CoreML or WebGPU that fails mid-request disposes its cached sessions,
drops to CPU **for the rest of its life**, and retries once. Staying on CPU matters: a
provider that failed once will fail again on the next cache miss, and re-discovering that
per request would pay the fallback cost every time. If CPU fails too, the error names both
failures, since "CoreML crashed" and "the model is corrupt" need different fixes.

This fallback applies to embedding and OCR, and to telling speakers apart while its model loads. Redaction, FunASR and Kokoro always run on the CPU.
AstrLink Guard uses external INT8 weights that CoreML cannot load.

### Kokoro Chinese-English speech

The `kokoro-multi-lang-v1.1` bundle pins the full-precision ONNX weights, all 103 voices,
Chinese normalization rules, both Chinese and English lexicons, and the English eSpeak
data needed for words absent from the lexicons, including Mandarin language and dictionary
data. Every file is checksummed and fetched from an immutable Hugging Face revision, with
hf-mirror as a fallback. The worker sets `ESPEAK_DATA_PATH` to the bundle's eSpeak data
directory before initializing the native runtime. The runtime is shared with FunASR;
removing either model retains it while the other is installed.

Kokoro runs through `inference.tts` on macOS arm64/x64, Linux arm64/x64 and Windows arm64/x64.
Windows ARM64 shares the verified Sherpa runtime with FunASR. The worker loads both
lexicons together and leaves the language override unset so a single request can contain
Chinese and English. Language preferences select a default voice; they do not split mixed
text into separate synthesis requests. The existing host stops the process before changing
model bundles, on cancellation, or before removing resident model files.

## Management plane

Commands use one generic IPC surface (`local_model.*`), addressed by bundle id:

| Route | Purpose |
|---|---|
| `list` | Available and installed models, memory assessments, hardware capacity and available backends. Main refreshes the shared status map in one write. |
| `get_loaded_models` | Resident model, lifecycle state and observed session details, including any CPU fallback. |
| `get_status` / `download` / `cancel` / `remove` | That bundle's lifecycle |
| `get_monitor` | The visible Monitor tab samples CPU, GPU, memory, temperature and storage every two seconds. Disk capacity refers to the model volume. Read and write rates cover the system. macOS reports thermal pressure. NPU identity and split placement do not measure utilization. A worker draws up to 30 samples per trend with WebGL, with a sparkline fallback. The chat service retains timings and SDK token counts for its last 30 successful requests in memory. TTFT starts when generation reaches the worker queue and includes cold loads. Non-streaming requests have no first-token measurement. |
| `get_runtime_info` | Supported inference runtimes, versions and installation status in the Advanced tab, plus the ONNX provider available with acceleration enabled |

Live state is not a second command response or a custom event. `LocalModelService` is the
only writer of the session-only Shared Cache map `local_model.statuses`; each entry contains
`status`, `percent` and optional `errorCode`, `errorDetail` and `hintCode` fields.
When all mirrors fail, the snapshot and `get_status` include the target and up to four
attempts in `errorDetail`. The Local Models card shows each source's origin and path
with its HTTP status or diagnostic code. Retrying clears the previous failure.
While downloading it also carries the
`stage` (`preparing`, `runtime`, `weights`) and the mirror host serving the model files; a chat
model that is not ready carries the bytes still to fetch and the model bytes already kept on
disk, which the card offers to resume. `installBundle` reports progress.
`LocalModelService` publishes the final status after cleanup and registration,
merging one bundle without replacing the others.

Settings reads the catalog through SWR using the Registry revision as part of the key.
Main scans the listed bundles, including hidden ones, and preserves snapshots for active
operations. A standalone `useLocalModel` consumer requests `get_status` on mount and
when the bundle ID changes. Both paths read results through Shared Cache. Each row's
status and the open detail panel read their own bundle snapshot with
`useLocalModelSnapshot`. The list subscribes to status changes and, in Local, membership
changes. Byte and speed updates leave unrelated entries alone.

Discover opens with all categories selected and the fit filter enabled.
It groups chat releases by `modelId` and includes vendor-specific variants.
The filter shows recommended chat families, falling back to runnable ones
when no recommendation matches. Clear the filter or search within the selected
category to find other models, including those that exceed the memory budget.
Returning to Discover restores the defaults. Local shows installations and transfers,
including resumable files.

Discover and Local use a full-width list to compare engines, estimated memory,
file sizes and status. Families with multiple variants show a count and size range.
The engine and memory describe the variant that opens when the user selects the row.
The side panel groups variant selection, resource estimates and actions under Run
options. Switching variants changes the bundle targeted by all actions. Closing the
panel preserves the search and filters, and download progress remains visible in the list.

The weight repository identifies the publisher. The vendor identifies the original model
and `adaptedBy` credits the integration for that binding. File sizes exclude the runtime.
The renderer reads the egress country from RegionService through `system.get_ip_country`.
It requests ModelScope metadata in China and Hugging Face metadata elsewhere. Statistics
cover the repository across variants. The overview loads the README at the weight revision
on that host and falls back to the catalog description offline. The overview and file list
scroll independently of the controls and model list.

The visible page polls residency every 1.5 seconds, including offline. Loading or releasing
a model refreshes residency alone. Successful installation changes also refresh the catalog
and runtime information. Opening the inference engine menu requests runtime information independently of hardware details.
A failed catalog refresh keeps the previous list visible and offers a retry.

A runtime-only update checks the runtime catalog for the installed engine and platform, even if the model listing has changed or disappeared. It accepts a newer patch on the same major and minor version line and preserves the installed weights and options. The update requires verified weights.

Chat rows expose independent `versions.installed`, `versions.pending` and `versions.available` summaries with release ID, engine, default context size and weight bytes. Different IDs indicate different releases without implying chronological order. The row shows the installed release first, then pending, then available. Registry labels and recommendations apply only when the candidate matches the displayed release.

Chat names, quantization, sources and summaries come from the catalog. Search uses
the same localized text as the list. The category filter groups speech recognition
and synthesis under audio. Installed bundles sort first by default. Monitor shows
the host and available resources. Advanced shows runtime installations and acceleration
settings for embedding and OCR. An installation does not imply active inference. Shipping a new task therefore
needs no new route or handler, but does require the catalog, shared vocabulary and presentation
described below.

## Adding a model

Hardware profiles select a preferred variant by `modelId`, format and quantization. Specify the engine when multiple bindings match. Generation filters runtime targets by platform and architecture, requires one matching release and emits its ID for v5 readers. At startup, on registry updates and when listing models, the desktop evaluates supported releases against local memory. A profile can lower a local rating. It cannot promote an unverified, oversized or unsupported release.

Within the same `modelId`, prefer recommended over runnable releases, then the specified variant, then the smallest download. A substitute inherits only the priority. Its rating, context and engine remain its own. A retired ID without a model reference is ignored. Ranking never changes an installation or the selected chat model.

For chat models, edit the family under `packages/provider-registry/src/local-models/` and register new families in `src/localModels.ts`, run `pnpm --filter @cherrystudio/provider-registry generate:local`, and commit the generated catalog with its source. All catalog releases are listed. Hardware profiles and global ratings are optional. Unrated releases use the local memory assessment. Users on supported platforms can download or resume models that exceed the memory budget. Provider Registry publishes the snapshot through its existing versioned workflow.

For other tasks, follow the desktop bundle checklist.

1. Declare the model in `packages/provider-registry/src/localModelAssets.ts` and bind it in `installation/modelBundles.ts` — every file with a real `sha256`
   (see [Obtaining a checksum](#obtaining-a-checksum)) and a `minBytes` floor.
2. Add its install directory to the path registry as a `feature.*` key
   (see [paths/README](../../../../src/main/core/paths/README.md)).
3. If it needs a native runtime that is not already a `SharedArtifact`, add one and list
   every platform it ships binaries for — omissions are what make a platform unsupported.
4. Built-in IDs come from the keys of `bundledModelAssets`. Set the default for a new task in `src/shared/data/presets/localModel.ts`. Declare any new task in `MODEL_TASK` in `packages/provider-registry/src/schemas/enums.ts`.
5. Add its removal hooks in `capabilities/taskHooks.ts`.
6. Add the model's name key and source links in `LocalModelsSection`. Add an icon for a new
   task.
7. For a new task, add a directory under `capabilities/` containing its request/result
   maps and facade service, plus a typed utility-process entry and handlers.

The catalog's own test suite enforces the mechanical parts (checksum present and
well-formed, keys and paths unique, runtime artifacts resolvable), so a missed field fails in CI
rather than on a user's machine.

## Local chat

The `inference.llm` utility process owns the local chat runtime. LlmInferenceService reads the engine
from the installed release and sends a typed request. The worker dispatches on `engine` only.
MLX requires a binding path. The llama.cpp server requires an executable and accepts an optional
projector and video decoder directory.
The Ryzen adapter requests Vulkan for a standalone GGUF and split execution for a release with
verified NPU files and a kernel selection. Missing NPU weights block that hybrid release.
Rebuild the utility process with `pnpm build:utility-process` and restart
Electron after changing this protocol.

GGUF releases of Qwen3.5, Qwen3.6, Qwen3.8 and Gemma 4 that include a multimodal projector
use the pinned llama.cpp server. The text-only [Ryzen release](#ryzen-hybrid-bridge) uses its own stdio worker. The llama.cpp server executor starts one
authenticated server on loopback. Its stdin is tied to the worker lifetime. Windows and Linux
x64 use the Vulkan build with CPU backends. Apple Silicon uses Metal. The installer verifies
both the runtime archive and the projector. Retries reuse verified files within the same file set. A replacement uses its own directory while the previous installation remains available. The same installation downloads pinned `ffmpeg` and `ffprobe` binaries into the application toolchain.
Video-capable models share this download. The server receives its directory via `--video-ffmpeg-dir`.
Opening Local Models or installing a text-only model does not download the video tools.

MiniCPM5, LFM2.5 Instruct and gpt-oss use the same server without a projector or video tools.
On Windows and Linux x64, Electron identifies GPU vendors. System inventory supplements device
and driver information. A compatible NVIDIA driver lets the installer select the packaged CUDA
runtime and plugin. A Vulkan loader makes Vulkan a candidate. The server verifies the selected
device and layer placement when loading the model. CPU mode disables GPU offload.

If automatic selection cannot verify the CUDA or Vulkan memory budget, the planner
checks the same context on CPU against available system RAM. A measured zero for
free VRAM still blocks the load. This fallback leaves the saved memory mode unchanged.

Hardware discovery works before any engine is installed. The llama.cpp adapter uses automatic
layer placement and requires at least one layer on the requested GPU. When a single context
exceeds the dedicated GPU budget, the planner can admit one slot using the remaining host RAM
budget. It reserves the unused part of free VRAM with `--fit-target`. Shared memory only
counts once. A mixed placement qualifies as runnable without promising GPU-only performance.

The process differs from the other tasks because a chat model is large and conversations
are long:

- Cancellation can preserve resident weights when the adapter can reuse the session. Ryzen discards its session on abort.
- Manual load and generation both apply the selected model's `idleUnloadMinutes` to the chat worker.
  Enter the idle timeout for each chat model in whole minutes, up to 35,791. The default is 10, and 0 disables
  idle unloading. Changing the timeout while the model is idle starts a new countdown.
  The host checks pending calls and open streams. Work sent to the worker cancels the countdown.
  It restarts after the last call or stream closes. Time spent waiting for a tool or approval outside
  the worker counts as idle. The next model call can reload the weights.
  Unloading frees the inference process and leaves the downloaded files available for the next request.
  Quitting Cherry Studio unloads all resident local models even when the idle timeout is disabled.
  Closing the window to the tray keeps the configured idle timeout in effect.
- Each request carries its full history and reuses the shared context sequence; there is no
  per-conversation state in the process, so independent conversations can alternate.
- Text and reasoning deltas stream back as events. Thinking follows the model's reasoning toggle
  (`reasoningEffort` in the provider options) and stays off when nothing is selected.
- Text and multimodal requests use the server’s chat template for tools. Each tool result carries its call ID.
- Users can set the context window up to the model's published native limit. Local inference
  defaults to 32,768 tokens for LFM2.5 and 65,536 for the other chat models. The runtime can
  allocate a smaller context to fit available memory. A prompt that still does not fit fails as a non-retryable
  `400`, so retry layers and agents stop instead of resending it.

The main process rates models using total system RAM and dedicated GPU capacity. Live free memory is shown separately and does not change the rating or block downloads. This check makes no network requests. Model size includes the projector for multimodal bundles. A matching tool-loop trial takes precedence. Its **Recommended** rating requires 20% free headroom, median time to first token at most five seconds and generation of at least ten tokens per second.

The list and the load path resolve the same engine target and context settings. A saved context overrides the profile default for that release. The installed release stays authoritative for inference. A smaller window allocated by the worker is reported separately.

For backend-specific memory measurements, the estimate interpolates between the 8,192-token and default windows. Otherwise it starts with weight bytes plus the larger of 2 GiB or half the weight size at 32,768 tokens. Half that allowance scales with context. An estimate alone can qualify as **Usable**. **Recommended** requires matching trial evidence. Dedicated GPUs reserve 2 GiB of host RAM. GPU-only placement uses the device budget, and shared memory counts once. Hybrid placement remains **Unverified** without a reliable memory breakdown. Weights that exceed physical capacity are **Incompatible**.

Multimodal bundles use size-based ratings until measurements exist for the current runtime.

LFM2.5-1.2B-Instruct Q4_K_M, Gemma 4 E4B IT Q4_0, gpt-oss-20b MXFP4, and Qwen3.8-Flash-Next IQ4_NL can be deployed on supported hosts while their agent tool round trips await validation. Settings sorts cards within each task by total model file size, counting both Qwen3.8 shards and placing unknown sizes last. A missing performance rating permits deployment. The agent model selector exposes models once installation finishes.

Settings shows one localized use case per model and the rating as an icon and text. The remaining download size includes missing weights and the selected runtime archives. Before a transfer the installer checks available disk space for both the compressed archives and their extracted contents. On a shared volume it accounts for the archives being discarded before the weights arrive. Choosing a ready chat model opens the agent creation wizard with the local model selected.

Each ready model has an **Uninstall model** action in its overflow menu. Removal requires confirmation.
Chat models also offer a settings panel with the same uninstall action. The panel waits for pending edits before removal.
Chat models have a read-only model ID, editable display name and group, and a streaming switch.
Turning streaming off delivers the completed reply at once. The panel saves each field when
editing finishes. Chat models also
expose the context window, input and output token limits, temperature, Top-K and Top-P. Both
token limits default to zero, which leaves the model without an additional per-request cap.
An input limit counts the formatted prompt, including history and tool definitions, before generation.
An output limit caps generation even if the request asks for more tokens. Settings persist per bundle. The next
request uses the saved defaults, with explicit request sampling options taking precedence.
Changing the context window recreates the context on the next request.

The seeder creates the `local-llm` provider. Presets and dynamic chat models follow the
same registration path. `LocalModelService` supplies runnable committed releases to
`ModelService`, which creates missing rows enabled by default and updates capabilities,
modalities, reasoning controls and context limits on upgrade. Names, groups, ordering and
enablement belong to the user. Registration never changes provider enablement.

Uninstalling a model removes it from the available set while preserving its SQLite row
and references. Model lists and detail reads exclude unavailable local models. Provider
settings include available models even when disabled. Chat selection also requires the
model and provider to be enabled. Membership changes invalidate both list and detail reads.

## Known limits

- Adding a native runtime or a new model format requires a desktop release.
- No streaming download resume. A failed download restarts that file from zero.
- FunASR, embedding, OCR and redaction return complete results. Qwen3-TTS also supports bounded PCM
  output. Qwen3-ASR and X-ASR also take continuous audio and return text while it arrives.
- Qwen3.5, Qwen3.6 and Qwen3.8 accept images and video. Gemma 4 E4B also accepts audio. LFM2.5 Instruct and gpt-oss accept text.
- Switching to another conversation re-reads its whole prompt. An agent's prompt is about 35k
  tokens, roughly a minute or two on Apple Silicon; later turns in the same conversation resume
  in seconds.


## MLX chat

The Qwen3.5 0.8B 4-bit release uses a safetensors directory with its own tokenizer, chat
template and image processor. Registry validates the file set and the Qwen3.5 architecture.
The chat worker opens the installed directory through the shared MLX binding, counts expanded
image tokens against the configured limits and streams text and reasoning. Tool calls come
from the final parsed response. A model or context change releases the previous allocation.
GGUF releases retain their own inference engines and independent installations.

## Downloadable Qwen3-TTS

The initial package is CustomVoice 0.6B, affine 8-bit/group-size 64, with the dense speech
codec. The native runtime is pinned in `packages/provider-registry/data/local-runtimes.json`. The model revision and file digests live in `packages/provider-registry/src/qwen3TtsRelease.json`.

The app ships the JavaScript packages `@mlx-node/core`, `@mlx-node/tts` and `@mlx-node/asr`
at the same version as the native runtime. The workspace excludes optional platform binaries.
RuntimeArtifactManager downloads the pinned `@mlx-node/core-darwin-arm64` npm archive on demand,
verifies its SHA-256 and installs the binding and both Metal libraries in a versioned directory.
Speech workers set `NAPI_RS_NATIVE_LIBRARY_PATH` before importing the JavaScript packages.
TTS weights have independent hashes and remain available from GitHub and ModelScope.

It currently requires Apple Silicon and macOS 26.2+. Unsupported targets keep existing speech
providers; Sherpa 1.13.6 does not implement Qwen3-TTS.

The MLX utility process loads one model directory at a time and exits after 60 seconds idle.
Cancellation terminates and awaits the process so native work and its allocator cannot outlive
ownership. The adapter offers both complete WAV and `pcm-stream` output. Preview and read-aloud
prefer PCM when the selected model declares it; other adapters retain complete audio.

`TtsInferenceService.stream()` publishes a typed execution handle while keeping its queue slot
through child cleanup. The child sends the authoritative format before interleaved Float32 PCM,
applies speed conversion once, and splits writes into at most 4,096 source frames. MLX uses a
one-second native audio buffer and two queued text segments. Utility-process output is capped at
four messages / 131,072 bytes, with one pending writer and a 65,536-byte message limit.

Qwen3-TTS also declares `TextStream → PcmStream`. Automatic reading submits stable
assistant body text before completion through one speech execution; reasoning is excluded.
Plain sentences can commit early, while incomplete Markdown stays pending until a safe
block boundary or EOF. Complete-text models retain completion-time automatic reading.

`ai.voice.text.write` accepts sequenced text/flush events for the owning session/request;
`ai.voice.text.finish` closes input without cancelling the remaining audio. Main permits
one pending write, at most 2,048 characters per text event and 5,000 cumulative characters.
The renderer additionally bounds pending text to 5,000 characters / 64 events and raw
snapshots to 20,000 characters. Overflow stops automatic reading with a localized notice;
chat generation continues. The utility input has one 32,768-byte frame and one pending
writer. The native engine owns segmentation, with flush marking a stable commit boundary.
Cancellation, scope exit, disabling automatic reading and preemption invalidate the attempt,
close its text input and release voice resources; late snapshots cannot restart it.
Incremental speech has no retry-from-start control because some text may already be audible.

Playback attaches after installing its listener and Worklet. Main limits outstanding renderer
audio to one second of source frames; cumulative acknowledgements represent actual Worklet
consumption, so pausing propagates backpressure to inference. Playback starts after 500 ms of
source audio, or EOF for shorter clips, within the same one-second capacity. The AudioContext uses the source
sample rate and lets the browser resample for the output device. Producer EOF and playback drain
are separate: the session remains owned until the final source frame is consumed and the output
timestamp passes the tail. PCM does not create a full WAV or enter the media cache.

Model loading and unblocked producer reads have 120-second budgets. Attachment has a 15-second
budget, and a stream retains resources for at most 15 minutes, including pauses. The existing
five-minute generated-audio limit still applies to complete WAV requests; PCM is bounded by stream retention. Explicit playback retry closes the previous
execution before generating a new attempt with the frozen voice, language and speed.

Voice identity and synthesis language are separate. `locale` is the voice's default; optional
`languages` enumerates its supported synthesis languages. Without `languages`, a system voice
supports only its locale. Resolution preserves a supported explicit language, and UI language
changes preserve compatible voices. Unsupported combinations remain unavailable.

## Downloadable Qwen3-ASR

`qwen3-asr-1.7b-8bit` provides complete-audio and streaming PCM recognition on Apple Silicon with macOS 26.2+.
It uses the existing MLX native artifact shared with chat and Qwen3-TTS and the upstream
`@mlx-node/asr` JavaScript package. Its official 1.7B checkpoint, conversion revision,
standard safetensors shards and checksums are pinned in `packages/provider-registry/src/qwen3AsrRelease.json`.
The audio encoder stays dense; the decoder uses affine 8-bit/group-size 64 quantization.
Model files use pinned GitHub release assets and a pinned ModelScope revision, with the same
SHA-256 at both sources. China egress prefers ModelScope; other regions prefer GitHub.

Voice selection preserves the bundle ID through status, installation, inference and removal.
`inference.asr` dispatches discriminated Sherpa/MLX requests and lazily loads only the selected
engine. MLX receives 16 kHz mono Float32 PCM decoded from the existing bounded WAV/WebM path;
it does not require Sherpa for decoding. Language is detected automatically. Complete recognition returns final text; streaming recognition
returns replaceable full-text revisions. The model has no reliable timestamps, so segments remain empty. Truncated native
results fail instead of returning partial text as complete recognition.

The ASR queue owns one resident model. Switching models, cancelling native work or removing
resident weights waits for process exit. Successful calls may reuse the warm model until idle
release. The pinned native API has no model-dispose method; process exit releases its model
thread and allocations. ASR removal preserves the MLX artifact while another installed model
requires it, and does not stop the independent TTS process.

Streaming dictation uses the same ASR queue for the full stream lifetime. Renderer `PcmCapture`
owns the microphone, AudioContext and worklet. Web Audio continuously converts device input to
mono 16 kHz; the application checks the actual context rate. The worklet sends 100 ms batches,
with at most two seconds of unacknowledged audio. Main uses a single pending batch and the
utility transport bounds input to ten frames / 65,536 bytes. A sustained overload fails explicitly.
The model's default two-second decoding interval is independent of the transport batch size.

Normal stop drains accepted worklet samples before input EOF and final recognition. Cancellation
stops capture, discards queued PCM and terminates native work. Revisions are previews; only
execution completion commits text, once, to the captured target. A lost target uses existing
recovery. Streaming failures have no saved recording to retry. Models without the PCM/revisions
capability retain complete-recording recognition. Microphone waveform updates use the capture
analyser and do not wait for recognition. The existing five-minute recording limit still applies.

## Downloadable X-ASR

`x-asr-zh-en-960ms-int8` recognises Chinese and English while people speak. It runs on the CPU
through the shared Sherpa runtime, on every platform that has one. The official export is a
`.tar.bz2` archive, which the installer cannot unpack. The catalog therefore pins single-file
copies with the same digests and records the archive as provenance. The copies are in personal
repositories, whose owners can remove them; the digests only rule out changed files. The bundle has
its own copy of the Silero voice detection model.

`AsrInferenceService.recognize(modelId, signal, detection?)` resolves once the model is loaded. The caller
writes mono 16 kHz audio and reads **segments**, each one stretch of speech between two pauses:

- A segment has versions. Each version replaces the one before it, and only its last word can
  still change. The version with `final` closes the segment.
- Every word carries its time since the start of the stream, so a caller can split a segment
  into sentences. Word times run 0.2 to 0.3 seconds late.
- Voice detection ends a stretch at a pause of 0.4 seconds. After 15 seconds it accepts a shorter
  pause, and after 30 seconds the worker cuts the speech where it is.
- `detection` sets the threshold (0.2, from 0.01 to below 1) and the look-back (0.5 seconds): audio from before speech was
  noticed that the recogniser still hears. No audio reaches the recogniser twice, however long it is.
- `settle()` closes the open segment and keeps the stream. `finish()` ends the stream. Aborting
  `signal` ends the process, as for every other recogniser.

`segments` holds only the segments. `updates` adds what a caller needs to follow the stream: `progress`
says how far the recogniser has listened and whether someone is speaking, and `settled` answers `settle()`
once everything before it was reported.

A stream has no length limit. The worker reuses one native stream for all segments, because only
the garbage collector frees native streams and it cannot see how much memory they hold.

`xAsr` in the voice adapters turns segments into full-text revisions for dictation. X-ASR stands
last in the definition list, so automatic selection takes it only when no other recogniser is ready.

## Translation with Hy-MT3

`hy-mt3-1.8b-q4_k_m` translates between 102 languages. It is a bundled asset with the task
`translation`, so it appears neither in the chat model picker nor in the published chat catalog.

`TranslationInferenceService.openSession(modelId, signal?)` loads the model and returns a session:

- `translate({ text, from, to, signal? })` returns the translation. Calls run one after another.
- `close()`, or aborting the session's `signal`, stops running translations, ends the process and
  frees the memory.

The process has no idle timeout, so the model stays loaded through silence. One session can be open
at a time. After a crash the current translation fails and the next one loads the model again.

The `inference.translation` process runs the same handlers as `inference.llm`, in a process of its
own. Chat and translation therefore have separate queues, residents and crashes, and cannot unload
each other. The context is 2,048 tokens and sampling is off, so a text always gets the same
translation.

Before loading, the service budgets memory with `planChatMemory`, from what is free with the chat
model loaded. It uses the CPU when the graphics card has no room. If main memory is short as well,
opening fails with `insufficient_memory` and the chat model stays. Hy-MT3 took 1.64 GB on Metal.
Every refusal is a `TranslationError` with a `reason`.

`checkModel(modelId, { from, to })` says whether the model suits a direction on this computer.
`measured` is true only for Chinese to English and English to Chinese. The publisher states the
others.

## Telling speakers apart with Nemotron 3 Diarization

`nemotron-3-diarization-q4` tells up to eight voices apart while people speak. Voices are numbered in the
order in which they are first heard. The model is published under OpenMDW-1.1. Its card is installed beside it,
and [NOTICE.txt](../../../../src/main/ai/localModel/capabilities/diarization/NOTICE.txt) holds the agreement. A copy on a
server of ours would have to include both. The
[decision](../../../../.agents/notes/implemented/feature/2026-12-31-interpretation-speakers.md) compares it with another
model and lists its limits.

`DiarizationInferenceService.openVoiceStream(modelId, signal)` resolves when the model is ready. Its
`closed` promise remains available during startup and resolves after any worker for that opening has
exited. The stream supports these operations.

- `write(samples)` takes mono 16 kHz audio and waits while the model is behind.
- `activity` yields one byte for every 10 ms of that audio. Bit n is set while voice n speaks, so two
  people can speak at once.
- `flush()` answers everything that is still open, and the voices stay known.
- `close()`, or aborting the signal, ends the process.

What a voice sounds like stays in the memory of the `inference.diarization` process. That process ends with
each stream, so nothing about a voice reaches the next stream, the disk or the log. A second stream waits
for the end of the first.

`VoiceTracker` follows `nemotron-diarization.cc` of sherpa-onnx. Every 0.72 s the network sees the new sound,
0.32 s beyond it, the latest 6.4 s and 264 moments that stand for the voices heard so far. Answers therefore
come 0.3 to 1.1 s late. The memory has a fixed size and the stream has no length limit.

The weights lie beside the graph. With acceleration enabled, Apple Silicon uses WebGPU for this model.
The CPU handles other platforms and runs with acceleration disabled. If the WebGPU process exits before
model readiness, the host makes one attempt in a fresh CPU process and uses the CPU for later streams
until the application restarts. After model readiness, a crash ends the stream. Removing the model and
downloading it again restores access if repeated failures open the process circuit.

On an Apple M5 a second of sound took about 0.1 s with WebGPU and the process used about 300 MB.
On the CPU it kept 0.7 cores busy.

## Choosing a recogniser

`checkTranscriptionModel` in `src/shared/ai/modelSuitability.ts` compares a recogniser with a job:
live or after a segment, the spoken languages and the length of the session. It returns `suitable`,
or every reason against the model. It does not say whether the model is installed.

Whether a model is live and where it runs follow from its adapter. Languages and the longest
stream come from `transcription` in `LOCAL_VOICE_MODELS`. The operating system decides which
languages Apple and Windows recognition offer, so callers pass the locales they got from the
adapter. Without them the check answers `unknown-languages`.
