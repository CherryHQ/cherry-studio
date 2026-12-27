# Agent Note: Web Workers for interactive plugin slots

Status: proposed

English | [中文](2026-12-27-plugin-slot-web-worker.zh.md)

## Problem

In the session overview, a user shows only failed checks. A refresh replaces PR 42 with PR 17. Keep the filter, open 17 on a fresh click and discard a late click on 42. Another window should still show all reviews. The plugin author wants to compose this interaction in React while Cherry owns the actual buttons, theme and focus.

## Current behavior and evidence

The [slot and WebView decision](../../implemented/architecture/2026-12-27-plugin-ui-surfaces.md) already gives the [GitHub server](../../../../plugins/github/src/server/official.ts) a way to publish one reading. [SurfaceViews](../../../../src/renderer/services/SurfaceViews.ts) shares it between subscribers. The [host adapter](../../../../src/renderer/components/plugins/surfaceModule.tsx) registers a component in `agentSessionDetailsSlot`. [SurfaceContent](../../../../src/renderer/components/plugins/PluginSurface.tsx) draws the supplied document and binds clicks. None of these steps runs a plugin React component in the slot.

Two local experiments at `e23832e` tested different parts of this path.

- In Chromium, the same React filter ran in a dedicated Web Worker with and without QuickJS. Both kept the filter across a props update and rejected an obsolete event. A fixture recorded business callbacks.
- A separate Node worker test used QuickJS, the real slot registration and `SurfacePublication` with an in-process IPC substitute. Recreating the React root on refresh lost the filter. Keeping it per mount fixed that failure. Neither experiment verified packaged Electron admission or teardown.

## Bounded context and domain model

| Concept | Identity and lifetime |
| --- | --- |
| Publication | A plugin ID and activation generation own the declarations and the approved executable bytes. Disabling the generation withdraws all contributions. |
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

1. Package verification, server activation and permission to run UI code are separate decisions. Only a host-approved trusted bundle may start a Worker. Model output, community packages and page scripts cannot opt themselves in.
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
  H->>V: Show approved fallback
  H->>W: Mount with display props for 7
  W->>H: Frame 1 for 7
  H->>V: Validate and render
  V->>H: Failed only
  H->>W: Local event for frame 1
  W->>H: Filtered frame 2 for 7
  H->>V: Render with existing bindings
  S->>H: Reading 8 replaces 42 with 17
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

QuickJS adds a second engine, explicit API injection and resource controls. Those controls matter for a different trust model. The prototype ran the filter directly in a browser Worker. Loading external React inside Cherry would revive the [retired dependency on renderer exports](../../implemented/architecture/2026-12-18-official-plugin-distribution-and-server.md). A WebView per summary would move focus, layout and styling into another document.

## Proposal

### Admit the code separately

Allow a trusted plugin to declare an optional, prebuilt, self-contained Worker entry for a summary or dynamic header. Bind the entry to its contribution, approved package digest, generation and supported protocol version. The host resolves verified bytes. Reject remote script URLs, runtime imports and undeclared entries. Keep [Electron worker Node integration](https://www.electronjs.org/docs/latest/tutorial/multithreading) off. Do not relax the window's content security policy or expose preload APIs.

A browser Worker separates scheduling and DOM access. [Worker APIs](https://developer.mozilla.org/en-US/docs/Web/API/WorkerGlobalScope) include network and origin-scoped storage. A [Blob Worker inherits the creator's policy](https://developer.mozilla.org/en-US/docs/Web/API/Web_Workers_API/Using_web_workers#content_security_policy), and the [main window policy](../../../../src/renderer/windows/main/index.html) permits broad connections. Admission must explicitly trust the code with that environment. If the required restrictions cannot be enforced, keep the declarative path. [Community review](../../implemented/architecture/2026-12-26-community-plugin-distribution.md) grants no such trust.

### Mount in the existing slot

Keep the host components registered by `createSurfaceModule` in `agentSessionDetailsSlot` and `agentSessionHeaderSlot`. Inside `SurfaceContent`, start one dedicated Web Worker lazily for each mounted interactive contribution. Preserve the host's section title, count and collapse control. Keep badges, fixed shortcuts and ordinary documents on their existing paths.

The server produces both fallback and display props from one set of facts. Only send bounded, serializable view data and the references available to that slot. Keep stable object IDs separate from expiring references. Use the existing `plugin.surface.read` and `plugin.surface.select` paths for business data and navigation. Do not add an arbitrary RPC method dispatcher, a local HTTP server or a background Worker for every session.

## Compatibility and migration

The [current package loader](../../../../src/main/features/plugins/package/official/runtime.ts) rejects `native.ui`. Keep that rule. Introduce the Worker entry under a versioned package contract with explicit engine compatibility, review and consent for newly requested access. Update packing, manifest validation, archive checks and admission together before distributing it. Older hosts must stay on a compatible release. A host that accepts the package but disallows the optional Worker uses the validated fallback. Invalid packages fail admission.

Existing server TSX and WebView pages need no changes. Start with the packaged GitHub summary in the isolated trial. Keep the built-in registration as the shipping default until the packaged path passes its own acceptance checks.

## Acceptance criteria

- AC1 — Only a compatible, explicitly approved bundle starts. A changed digest, unapproved entry, community package or pasted document cannot start code in a Worker or the window. (verification: plugin CLI and main)
- AC2 — The packaged GitHub summary appears in the real overview with Cherry theme and keyboard focus. Badges require no Worker or page. Two mounts filter independently while sharing a single provider read per refresh. (verification: packaged Electron)
- AC3 — After a refresh replaces 42 with 17 the filter survives, the old click has no effect and a new click opens only 17 through the existing selection check. (verification: renderer and main)
- AC4 — A crashed, timed-out or invalid Worker falls back to the current authorized summary. A failed data refresh leaves no live business actions. Recovery never repeats a command. (verification: packaged Electron)
- AC5 — Switching session or account, disabling the plugin and closing a window retire affected Workers and ignore late messages. The remaining subscriber still works and accepted Agent turns continue. (verification: Electron and main)
- AC6 — A package without a Worker still renders its server TSX and opens its isolated detail page. A host incompatible with the new contract never loads its executable entry. (verification: packaged artifact)

## Risks

Workers consume memory even when idle. Bound concurrent mounts, message sizes and render time in the host and verify the limits on packaged builds. If untrusted code must run, review origin, storage, network and resource isolation separately before expanding admission.
