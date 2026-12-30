# `@cherrystudio/plugin-sdk`

Host platform SDK providing domain clients and defining Cherry Studio's plugin runtime boundaries, typed Hook Tokens, typed Slot Tokens, typed Provider Tokens, oRPC helpers, and anchored host extension points.

## Choose the contract by who calls whom

| Intent | Where to look | Who owns the behavior |
| --- | --- | --- |
| Register a plugin, exchange RPC messages, define forge-proof events or manage storage | SDK root, `./server` and `./ui` | Plugin platform |
| Check external modules in a plugin build or link finished entries | `./build` provides the server and UI module lists | Plugin platform |
| Assemble UI host bridges and scope providers inside the app | `./host` (gated behind the `cherry-host` condition) | Host renderer |
| Ask the host to perform an operation | The domain client supplied by the host | Host domain |
| Describe a summary from a server plugin | The [GenUI authoring entry](src/server/genUi.ts) at `./gen-ui` | The host renders validated data |
| Keep local state in an approved summary or dynamic header | [Worker adapter](src/worker/index.ts) at `./gen-ui/worker` | Each mount owns its React state. Cherry renders its controls. |
| Request version control slots | [Surface declaration](src/server/surfaces.ts) and [control contract](../../plugins/vcs/src/contract/controls.ts) | Requires host SDK `^1.0.0`. Keep the publishing server’s RPC router registered for the lifetime of its controls. |
| Render host UI inside a page | Component exports under `./ui` or `./ui/agent` | Host UI |
| Let the host call your plugin | The slot, hook, provisioner or extension point declared by the host | Host declaring the call site |
| Use another plugin's capability | That plugin's published `./contract` entry | Providing plugin |
| Change one plugin's workflow or CLI invocation | Its own server or UI implementation | Consuming plugin |

The desktop advertises the host SDK version. The private workspace package has its own version.
Official Git and GitHub packages target SDK `^1.0.0` on desktop builds with the official installer. Each declares
`native.server`. Use GenUI for slots and packaged HTML for isolated detail pages.

## Build an isolated page

Declare `page` in [the Vite config](../../plugins/github/vite.config.ts). The CLI bundles the page and its styles into one HTML file. A [React entry](../../plugins/github/src/ui/main.tsx) mounts the app with `mountPage` from `@cherrystudio/plugin-sdk/page/react`. Use `definePage(setup)` for model loading, refresh, theme and cancellation. Pages without React can call `readPage` from `@cherrystudio/plugin-sdk/page`.

1. Share a [model and RPC contract](../../plugins/github/src/server/pageContract.ts) between `SurfaceProvider<Model>` and the page. Import the contract as a type in the WebView.
2. Bind `page.client<Contract>(isQuery)` in [page setup](../../plugins/github/src/ui/pageApi.ts). Queries run through `queryPage`. Commands go to `preparePageAction` for approval. A refresh invalidates requests from the previous model.
3. Enforce the [per-route policy](../../plugins/github/src/pageCalls.ts) on the Server. Call `parsePageCall` on untrusted input and check the account and target before preparing the preview. Run only the validated command after confirmation. The client’s choice of transport grants no authority.

Use `ctx.cache` on the Server to share data across slots and WebViews. After invalidating a changed resource, emit a typed event with a source. A [page](../../plugins/github/src/ui/GitHubPrInboxPage.tsx) calls `usePageInvalidation` from `definePage` (or `page.onInvalidate` without React) and rereads its current query. Pass `false` to the model's refresh callback on notification so concurrent views can share the read. Reserve a forced refresh for a user request. Keep drafts, filters and selection in the view.

The desktop owns window actions and the Agent composer. The WebView owns its own React tree. Use public `@cherrystudio/ui` styles and `@cherrystudio/ui/diff` for review annotations.

## Register an official MCP server

Use one stable key per server during `setup(ctx)`. The [GitHub entry](../../plugins/github/src/server/official.ts) shares its adapter with the review page, but the tool works without a window.

```ts
ctx.registerMcpServer('review', () => createReviewServer(adapter, ctx.version))
```

Return an upstream `Server` or `McpServer` from `@modelcontextprotocol/server` for each connection. Register tools, resources and prompts on that instance. The host also provides the server’s `/ext/events`, `/ext/skills` and `/ext/tasks` modules. A server can advertise capabilities independently. Skills also need Resources.

Import Cherry business types such as `McpTool`, `McpSkillEntry` and `McpTaskSummary` from `@cherrystudio/plugin-sdk`. They share the [host’s public contract](../protocol/src/domain/mcp.ts). Connection secrets and approval decisions stay with the host.

Use `mcpReq.signal` for cancellation. A workspace is optional. The [GitHub handler](../../plugins/github/src/server/reviewMcp.ts) requests roots with `inputRequired.listRoots()` and accepts one local worktree. Never store a current session or directory on a shared adapter.

The host publishes the registration after activation commits. Invalid or duplicate keys fail setup. Keep server keys and tools out of `plugin.json`. Users [select a server per Agent](../../docs/dev/references/plugin/README.md#mount-a-plugins-mcp-tools). Keeping its key preserves that choice across updates.

## Register a hook

Use `ctx.hooks.tap(token, handler)` during setup. Observe and collect hooks default to `pass` on handler failure. Transform and policy hooks default to `deny`. Override with the third argument, for example `{ onError: 'pass' }`. The manifest still declares access to protected hooks. An error policy cannot grant access or keep a disposed handler alive.

## Author a GenUI document

Use the automatic JSX transform in a server `.tsx` file. The plugin build resolves
`jsxImportSource` to this SDK's data constructors. No browser, React or model call is required.

```tsx
/** @jsxImportSource @cherrystudio/plugin-sdk/gen-ui */
import { genUi, ui } from '@cherrystudio/plugin-sdk/gen-ui'

export function summary(label: string) {
  return genUi(
    <ui.Button id="details" label={label} actionRef="open" variant="ghost" size="sm" width="fill" align="start">
      <ui.Icon id="icon" name="info" size="sm" />
      <ui.Text id="title" variant="label" text={label} truncate />
    </ui.Button>
  )
}
```

Keep IDs stable across updates. Call `genUi` before publishing to validate structure and props.
A reference identifies a requested action only within a live host binding. Copying the
document into chat or omitting the binding leaves the button disabled.

## Publish a standalone badge

Use the [server declaration](src/server/surfaces.ts) for placement and the returned snapshot
for the current value. For example, a build plugin can publish a badge without a page or Worker.

```ts
import type { SurfaceProvider } from '@cherrystudio/plugin-sdk/server'

export const buildStatus: SurfaceProvider = {
  declaration: { badge: { id: 'build', labelKey: 'Build status', defaultVisible: false } },
  async identity() { return 'local' },
  async read() {
    return { badge: { label: 'Passed', tone: 'success' }, actions: [] }
  }
}
```

Use literal labels when you omit `i18n`. Keep the ID stable across releases.
The host reads saved visibility before applying `defaultVisible`. Optional `badge.content`
can combine a horizontal `Stack`, `Icon`, `Text` and `Badge` in place of the visible label.
Keep the label meaningful for screen readers and for hosts that discard unsupported layouts.
The [slot contract](src/server/surfaces.ts) also accepts a read-only summary, settings section or
workspace source by itself. Set `labelKey` to a translation key or a literal if there is no language bundle.

For a panel or launchpad, ship one `com.cherryai.studio/apps/index.html` with its own CSS.
Declare a `panel` for a summary action or a fixed `header.route`. Declare each `launchpad`
entry separately. The entry's `id` identifies the shortcut. Its `route` tells the plugin which
view to show in the same document. For example, [GitHub](../../plugins/github/src/server/surfaces.tsx)
opens `inbox` and `issues` from two shortcuts and `detail` from a selected review.
The host supplies the destination in `readPage` and the guest's `/model` response.

The catalog uses `displayName`, `description` and `com.cherryai.studio/assets/icon.svg` from the
verified archive even when the plugin is disabled. Set `artwork` to an SVG filename from that directory
to override the plugin icon for a particular entry. The host uses its own glyph when both are missing.
Use semantic icons for GenUI content.

Declare `setup` and implement `readStatus(locale, signal)` for settings and workspace creation.
The host renders read-only guidance above the form, offers Recheck and lists choices when ready.
Return `avatarUrl` with an HTTPS URL and set `suggestAvatarAsIcon` to suggest a project icon.
A manual choice takes priority. Only the selected choice handle can start preparation.

## Add local interaction to a slot

Return the static document and its display props together from the server's `read`, for example
`{ summary, viewProps: { summary: { items, showFailed, showAll } }, actions }`. Keep accounts, clients
and route targets on the server. The [GitHub filter](../../plugins/github/src/worker/ReviewSummary.tsx)
uses a second entry with the normal React JSX transform.

```tsx
import { useState } from 'react'
import { mountView, ui } from '@cherrystudio/plugin-sdk/gen-ui/worker'

type Props = {
  items: { id: string; label: string; openRef: string; failed: boolean }[]
  showFailed: string
  showAll: string
}

function Summary({ items, showFailed, showAll }: Props) {
  const [filtered, setFiltered] = useState(false)
  return (
    <ui.Stack id="list">
      <ui.Button id="filter" label={filtered ? showAll : showFailed} onClick={() => setFiltered((v) => !v)} />
      {items.filter((row) => !filtered || row.failed).map(({ id, label, openRef }) => (
        <ui.Button key={id} id={id} label={label} actionRef={openRef} />
      ))}
    </ui.Stack>
  )
}

mountView(Summary)
```

`onClick` stays inside this Worker. A business button supplies the same ID, label and `actionRef`
as its static counterpart. Cherry restores the visible button contents from that document and
checks the binding again on selection. Keep IDs stable across reordering. A refresh preserves
state on the same mount. Reopening a collapsed section starts fresh.

Bundle the adapter with a matching React and `react-reconciler` pair. Do not import the server JSX
runtime, window components or host clients in this entry. See the
[packaging and approval requirements](../../docs/dev/references/plugin/README.md#interactive-plugin-slots)
before opting in. Without approval the user still sees the server document.

## Call the host from a trusted plugin

The host injects a [scoped API](src/api/index.ts) into synchronous `setup`. Start asynchronous work from a command or another event handler. Both `defineServerPlugin` and `defineUiPlugin` receive `api.agent` and `api.workspace`. Renderer plugins also receive `api.files.pickDirectory()`, `api.window.notify()`, `api.window.openExternalUrl()`, `api.agent.sessions.open(id)` and `api.agent.sessions.requestDeletion(id)`. Directory selection returns a path or `null`. The host asks for confirmation and completes permanent deletion before returning `true`. Server plugins have no window methods.

[createPluginApi](src/api/index.ts) binds a [typed transport](src/api/contract.ts) and a lifetime to each activation. [Agent](src/api/agent/index.ts) snapshots page context at submission, forwards progress and isolates observer errors. [Workspace](src/api/workspace/index.ts), [Files](src/api/files/index.ts), and [Window](src/api/window/index.ts) share the activation lifetime. After disposal, captured methods fail with `UNAVAILABLE`.

Server and renderer calls reach the same [Main handlers](../../src/main/services/plugins/host/hostApi.ts). The server calls locally. The renderer uses `plugin.host.*` IPC. Main verifies the sending window and checks the plugin ID and activation generation against its trusted registry. A host page has a separate explicit binding. The [client tests](tests/unit/api.test.ts) run without Electron, React or a database.

Clearing plugin data restarts an enabled plugin. Each open window receives the latest revision and activation generation. Use the new setup context after a restart. A command saved from a previous activation stays invalid, even if the plugin ID is unchanged.

The [operation contract](src/api/contract.ts) ties the path, input and progress callback together. Narrow a choice of operations before calling the transport. [Consumer checks](tests/boundary/api.consumer.ts) compile with the workspace TypeScript version and reject mismatched argument combinations. The [VCS boundary tests](../../plugins/vcs/src/server/__tests__/moduleBoundaries.test.ts) and [GitHub boundary tests](../../plugins/github/src/server/__tests__/moduleBoundaries.test.ts) check that both standalone consumers compile and reject `@cherrystudio/plugin-sdk/host`.

A trusted server plugin can call `api.agent.sessions.create({ agentId, name })` and then `api.agent.turns.submit(session.id, text)` without an open window. Submission reports acceptance. The session owns an accepted turn until completion or explicit cancellation. Disabling the plugin revokes captured methods and cancels pending workspace provisioning. Isolated plugins have no direct access. Use `defineEvent()` from `.` / `./server` so cross-plugin event subscriptions and server emissions are ownership-checked instead of forged.

This renderer command uses the same operations without mounting a React page or chat.

```ts
import { defineUiPlugin } from '@cherrystudio/plugin-sdk/ui'

export const review = defineUiPlugin({
  id: 'example.review',
  setup({ api, commands }) {
    commands.register({
      id: 'review',
      titleKey: 'review',
      async run() {
        const [agent] = await api.agent.list()
        if (!agent) return
        const session = await api.agent.sessions.create({ agentId: agent.id, name: 'Review' })
        await api.agent.turns.submit(session.id, 'Describe what you can help review')
      }
    })
  }
})
```

Use `api.workspace.list()` or `api.workspace.register(path)` independently of Agent. In a scoped React page, `usePluginApi()`, `useAgent()` and `useWorkspace()` from `./ui` read the same activation. They return `null` outside a registered plugin scope. See [Agent integration](../../.agents/notes/implemented/architecture/2026-12-17-agent-plugin-client.md) for page context and chat components.

Disposal revokes captured methods and cancels pending environment provisioning. Accepted turns belong to the session. Cancel them explicitly with `api.agent.turns.cancel(sessionId)` while active. Navigation and deletion confirmation require an attached application window. External manifests and isolated workers receive no direct client. Importing `./api` grants no authority.

A component can render a diff in a plugin page. A source registered with `agentDiffSourcePoint` lets the host request diff data. A plugin can use either path without exposing its private adapter. Follow the [renderer bridge rules](../../src/renderer/components/plugins/README.md) and the [main host lifecycle](../../src/main/services/plugins/README.md).

The React surface supplies `AgentConversation` and `AgentChatSlot` components only. A scoped slot uses its own activation. An inactive plugin cannot fall back to the host page's authority.

## Architectural invariants (Second-Plugin Test & Zero Drift)

Before changing any file in this package, verify that adding a second unrelated plugin (for example, a different VCS tool, a different code hosting vendor, or a non-coding domain plugin) requires **zero** edits to `packages/plugin-sdk`:

1. **Host-owned contracts only**: `packages/plugin-sdk` exports only host runtime primitives, domain clients and host-owned surfaces that have active host call sites (never speculative unanchored hooks, and never business-domain SPIs such as VCS or code hosting — those live in their owning plugin's `./contract` subpath).
2. **Single source of truth via `@cherrystudio/protocol`**: shared public value types and enums (such as right-panel presets/readiness and session scope projections) live in `packages/protocol` (zero runtime dependencies) and are consumed by both host code (`src/renderer`, `src/main`) and `packages/plugin-sdk` via `import type` / `export type`, preventing drift without making host core depend on `plugin-sdk`.
3. **Unified Token extensibility**: add hooks with `define*Hook`, UI slots with `defineSlot`, cross-plugin events with `defineEvent`, and server providers with `defineProvider<T>(id)` (exported from `.` so `./contract` subpaths stay runtime-neutral). Never introduce monolithic global maps (`ServerHookMap`, `UiSlotMap`, `ServerProviderMap`).
4. **Automatic plugin-scoped namespacing & capability isolation**: context keys (`plugin.<pluginId>.<key>`), i18n namespaces (`plugin:<pluginId>`), persist caches (`plugin:<pluginId>:<key>`), RPC calls, and capability hooks (`useWindow()`, `useAgent()`, `useWorkspace()`, `usePluginRpcClient()`, `usePluginEvent()`) bind in one frozen closure inside `<PluginScopeProvider>` from `./host` without `explicitPluginId` overrides or prefix allowlists. Host assembly symbols live exclusively in `./host` (`cherry-host` condition), and retired escape hatches (`useHostActions`, `AgentSessionActions.sendAgentPrompt`, `PluginHostBridge`, `PluginSessionHost`) remain absent.
5. **Fixture-only foundation tests**: keep unit and boundary tests free of real product plugin names; `tests/boundary/dependencies.test.ts` mechanically enforces dependency allowlists, sealed exports, zero runtime protocol imports, and zero domain or concrete plugin leaks across every file in `src/`.

## Checks for a new capability

- **Second consumer** — Show how another page supplies different context through the same API without a page-specific method.
- **Without chat UI** — Exercise the client with a session identifier and no mounted conversation. Check cancellation and rejected submission as well as success.
- **Ownership** — Disable the contributing plugin. Unrelated host operations and alternative providers must remain usable.
- **Enforcement** — Pair a rejected private import or copied type with a passing public-contract fixture. Use integration tests for behavior that static checks cannot infer.
