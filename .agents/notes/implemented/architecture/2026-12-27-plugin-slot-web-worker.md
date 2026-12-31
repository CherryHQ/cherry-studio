# Agent Note: Web Workers for interactive plugin slots

Status: implemented

English | [中文](2026-12-27-plugin-slot-web-worker.zh.md)

The [online update decision](2026-12-29-official-plugin-online-updates.md) verifies the signed catalog and archive digest. A separate `live` decision covers replacement of an already running version.

The Worker rules in [update delivery](../../proposed/architecture/2026-12-31-official-plugin-update-delivery.md) retire both the user switch and the per-archive Worker approval. Slot validation and failure recovery still apply.

The [first-release contract](../simplification/2026-12-28-official-plugin-contract-v1.md) merges Worker declarations into the official extension.

[Structured plugin surface rows and placement-decoupled named Workers](2027-01-01-plugin-surface-rows-and-named-workers.md) extends packaging and routing with `workers.protocol = 2` named views, `contributionId` isolation, and host `PLACEMENT_POLICIES` while keeping v1 signed packages, verified-official admission, and resource caps intact.

## Problem

In the session overview, a user shows only failed checks. A refresh replaces PR 42 with PR 17. Keep the filter, open 17 on a fresh click and discard a late click on 42. Another window should still show all reviews. The plugin author wants to compose this interaction in React while Cherry owns the actual buttons, theme and focus.

## Current behavior and evidence

The [slot and WebView decision](2026-12-27-plugin-ui-surfaces.md) already gives the [GitHub server](../../../../plugins/github/src/server/official.ts) a way to publish one reading. [SurfaceViews](../../../../src/renderer/services/SurfaceViews.ts) shares it between subscribers. The [host adapter](../../../../src/renderer/components/plugins/surfaceModule.tsx) registers a component in `agentSessionDetailsSlot`. [SurfaceContent](../../../../src/renderer/components/plugins/PluginSurface.tsx) draws the supplied document and binds clicks. The window never imports plugin React code. The [Worker channel](../../../../src/renderer/services/SurfaceWorker.ts) lets the enabled package’s component update the slot.

Two local experiments at `e23832e` tested different parts of this path.

- In Chromium, the same React filter ran in a dedicated Web Worker with and without QuickJS. Both kept the filter across a props update and rejected an obsolete event. A fixture recorded business callbacks.
- A separate Node worker test used QuickJS, the real slot registration and `SurfacePublication` with an in-process IPC substitute. Recreating the React root on refresh lost the filter. Keeping it per mount fixed that failure. Neither experiment verified packaged Electron admission or teardown.

## Bounded context and domain model

| Concept | Identity and lifetime |
| --- | --- |
| Publication | A plugin ID and activation generation own the declarations and the verified executable bytes. Disabling the generation withdraws all contributions. |
| Reading | A window shares one source instance for a session, workspace, path, environment and locale within the publication. Main assigns a `revision` to the facts and route bindings together. |
| Mount | One appearance of a contribution has a host-issued `mountId` and a private React root. Two appearances can share a reading while keeping separate edits. |
| Gesture | A local gesture addresses one displayed frame. A business gesture also needs a live binding from the reading that supplied it. |

The mounted view can disappear while the reading still has subscribers. A selected page, accepted clone or Agent turn has its own lifetime.

## Ownership and boundaries

| Owner | Decision |
| --- | --- |
| Plugin server | Uses its existing scoped context to read business data. Supplies the ordinary GenUI fallback, optional display props and bound actions in the same read. |
| Main process | Checks package admission and activation. [SurfacePublication](../../../../src/main/services/plugins/SurfacePublication.ts) keeps account identity and route targets private, resolves the selected reference and invalidates it on reset. |
| Renderer host | Chooses the slot, supervises the Worker, validates output, draws Cherry components and dispatches the user's gesture. |
| Plugin Web Worker | Runs React and the [live GenUI adapter](2026-12-27-gen-ui-live-views.md). Owns local state and computes display trees. Receives neither the host bridge nor the server context. |
| Plugin page | Owns custom CSS, diff selection and editors inside the existing WebView. Commands and excerpts still go through host confirmation. |

## Invariants

1. Only a verified, enabled official package can supply a slot Worker. Its module and the Server share one activation generation. Model output, community packages and page scripts cannot opt themselves in.
2. Only Cherry registers the slot component and owns its DOM. No external module is imported into the window's React tree. No Worker message can itself open a page or execute a command.
3. The host derives the caller from the live channel and mount. A Worker cannot supply the window, plugin identity, business target or authorization. Use the exact `actionRef` from the current contribution, never a row position.
4. The host retires old callbacks before replacing a reading or mount. A filter change cannot advance the business revision, create a second read or change the sidebar count.

## Lifecycle, failure, and recovery

```mermaid
sequenceDiagram
  participant S as Plugin server
  participant H as Cherry host
  participant W as Web Worker
  participant V as Overview slot
  S->>H: Reading 7 with fallback and bindings
  H->>V: Show validated fallback
  H->>H: Match verified entry to the active generation and slot
  H->>W: Mount with display props for 7
  W->>H: Frame 1 for 7
  H->>V: Validate and render
  V->>H: Failed only
  H->>W: Local event for frame 1
  W->>H: Filtered frame 2 for 7
  H->>V: Render with existing bindings
  S->>H: Reading 8 replaces 42 with 17
  H->>V: Retire old bindings and show fallback for 8
  H->>W: Update props on same root
  V->>H: Late click on 42 from 7
  H-->>V: Ignore expired gesture
  W->>H: Filtered frame for 8
  H->>V: Render current controls
  V->>H: Click 17
  H->>H: Validate selection and open page
  V->>H: Unmount
  H->>W: Retire channel and terminate
```

Keep the current reading interactive while its replacement is pending. Once a newer reading is accepted, show its validated fallback until a matching frame arrives. If the shared read fails, retain only readable content and disable its effects. Never pair an old tree with new targets.

On an invalid current frame, startup failure, crash or missed host deadline, close the channel and terminate the Worker. Use the current authorized fallback. A retry creates a clean mount without replaying clicks. On account reset, scope change, deactivation or window loss, withdraw affected content and callbacks before accepting anything from a new owner. [Termination](https://developer.mozilla.org/en-US/docs/Web/API/Worker/terminate) cannot be relied on to run cleanup inside the Worker. The host releases its own listeners, URLs and pending requests. Release the shared source only after its last subscriber leaves.

## Falsifiable assumptions and revisit conditions

With two views of one session, filtering either view must change neither the other view nor the number of provider reads. If opening a long sidebar starts one Worker per badge, or closing the overview leaves Workers alive, revisit the mount policy before extending it to more slots.

## Alternatives considered

QuickJS adds a second engine, explicit API injection and resource controls. Those controls matter for a different trust model. The prototype ran the filter directly in a browser Worker. Loading external React inside Cherry would revive the [retired dependency on renderer exports](2026-12-18-official-plugin-distribution-and-server.md). A WebView per summary would move focus, layout and styling into another document.

## Decision

### Admit the code separately

The [official extension](../../../../packages/agent-plugin-format/src/extension.ts) requires a server. The signed v1 manifest marks a Worker with `ui.worker` in `hostAccess`. Omit this marker from user grants. Its `workers` object declares protocol 1 and the ID and fixed module path for each summary or dynamic header. [Archive validation](../../../../packages/agent-plugin-format/src/archive.ts) rejects missing, oversized, undeclared or importing entries. A module may contain up to 512 KiB. The host keeps [Electron worker Node integration](https://www.electronjs.org/docs/latest/tutorial/multithreading) off and leaves CSP and preload unchanged.

The manifest, archive, capability digest and window messages share the [protocol 1 slot definitions](../../../../packages/agent-plugin-format/src/workerSlots.ts). The digest encodes contribution IDs in protocol order regardless of manifest field order. Offline validation runs no plugin code. The server registers contributions during `setup(ctx)`.

The [loader](../../../../src/main/features/plugins/package/official/runtime.ts) reads the Worker modules from the verified archive. During private preparation, the host matches each entry to the Server’s registered slot and contribution ID. Publication exposes the modules only after activation succeeds. It filters display props by slot and requires a matching fallback. A fixed `header.route` cannot claim a Worker.

A browser Worker separates scheduling and DOM access. [Worker APIs](https://developer.mozilla.org/en-US/docs/Web/API/WorkerGlobalScope) include network and origin-scoped storage. A [Blob Worker inherits the creator's policy](https://developer.mozilla.org/en-US/docs/Web/API/Web_Workers_API/Using_web_workers#content_security_policy), and the [main window policy](../../../../src/renderer/windows/main/index.html) permits broad connections. Admission must explicitly trust the code with that environment. If the required restrictions cannot be enforced, keep the declarative path. [Community review](2026-12-26-community-plugin-distribution.md) grants no such trust.

### Mount in the existing slot

`createSurfaceModule` registers host components in `agentSessionDetailsSlot` and `agentSessionHeaderSlot`. `SurfaceContent` starts a dedicated Web Worker when the interactive contribution mounts. The host keeps the title, count and collapse control. Badges, fixed shortcuts and ordinary documents start no Worker.

The server produces both fallback and display props from one set of facts. Only send bounded, serializable view data and the references available to that slot. Keep stable object IDs separate from expiring references. Use the existing `plugin.surface.read` and `plugin.surface.invoke` paths for reads and bound actions. Do not add an arbitrary RPC method dispatcher, a local HTTP server or a background Worker for every session.

## Compatibility and migration

[Plugin slot interactions](2026-12-31-plugin-slot-interactions.md) keeps the latest edit per field until the next matching handler appears. Clicks expire with their frame. The host validates command, native and page bindings for every Worker action.

`pnpm plugin:schemas <directory>` generates the same extension schema for static and interactive packages. Both use host SDK 1.0.0. Invalid packages, including those declaring `native.ui`, fail admission. Older hosts can still show the validated fallback while waiting for their former approvals.

The [GitHub build](../../../../plugins/github/vite.config.ts) always includes the summary Worker declared in [plugin.json](../../../../plugins/github/plugin.json). The [trial](../../../../scripts/official-plugins/trial.sh) verifies interaction with an empty approval list. `--static` builds a separate fixture without the Worker. Losing live update eligibility leaves the current Worker running. Disabling or revoking the package withdraws the whole generation.

## Consequences

Each mount consumes memory. The renderer limits simultaneous mounts to eight, waits up to three seconds per request and accepts at most 60 frames per second per mount. Capacity exhaustion leaves the server document available. Revisit origin, storage, network and resource isolation before admitting untrusted code.

## Verification

Packaged checks used macOS arm64, a temporary profile, a GitHub CLI fixture and a loopback model. Additional local runs mounted a second copy of the same section and injected failures. These runs made no remote changes.

- AC1 — `officialArchive.test.ts`, `schemas.test.ts` and `PluginManagerService.test.ts` cover compatibility, community rejection, install consent, exact digest and activation. Enablement publishes the declared Worker with an empty approval list. `MessageGenUi.test.tsx` replayed a pasted frame without starting a Worker.
- AC2 — `trialCheck.mjs` exercised the themed overview with mouse and keyboard. The badge alone started no Worker or page. Two mounted summaries filtered independently and shared one read per refresh.
- AC3 — Replacing PR 42 with 17 preserved the filter. The old click did nothing and one new selection opened only 17. `PluginSurfaceWorker.test.tsx` and `SurfacePublication.test.ts` exercise both sides of this boundary.
- AC4 — A stalled click, an exception and a malformed message restored usable fallback controls. A read failure disabled them. Recovery replayed no selection or command.
- AC5 — Switching sessions, signing in again, closing a window and disabling the plugin retired the affected Workers. A sibling window stayed responsive. The trial confirmed that an accepted Agent turn finished after its page closed.
- AC6 — The Worker-free `--static` fixture opens PR 42 through the fallback. Archive tests accept a declared Worker on SDK 1.0 and reject a missing v1 marker or an unsupported protocol.
