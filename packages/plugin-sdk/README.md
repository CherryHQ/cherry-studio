# `@cherrystudio/plugin-sdk`

Use this SDK to register Server contributions, call host domains, and describe UI with GenUI. The desktop renderer owns React slots, providers and window state.

## Choose the contract by who calls whom

| Intent | Where to look | Who owns the behavior |
| --- | --- | --- |
| Register a plugin, exchange RPC messages, define forge-proof events or manage storage | SDK root and `./server` | Plugin platform |
| Check external modules in a plugin build or link finished entries | `./build` lists the modules supplied to Server entries | Plugin platform |
| Ask the host to perform an operation | The domain client supplied by the host | Host domain |
| Describe a summary from a server plugin | The [GenUI authoring entry](src/server/genUi.ts) at `./gen-ui` | The host renders validated data |
| Keep local state in an approved summary or dynamic header | [Worker adapter](src/worker/index.ts) at `./gen-ui/worker` | Each mount owns its React state. Cherry renders its controls. |
| Request version control slots | [Surface declaration](src/server/surfaces.ts) and [control contract](src/shared/versionControl.ts) | Requires host SDK `^1.0.0`. Keep the publishing server’s RPC router registered for the lifetime of its controls. |
| Mount a contribution in the desktop React tree | The [host adapter](../../src/renderer/components/plugins/surfaceModule.tsx) binds [slot tokens](../../src/renderer/utils/agentPluginSlots.ts) to a [renderer scope](../../src/renderer/hooks/plugins/pluginScope.ts) | Host renderer |
| Let the host call your plugin | The slot, hook, provisioner or extension point declared by the host | Host declaring the call site |
| Use another plugin's capability | That plugin's published `./contract` entry | Providing plugin |
| Change one plugin's workflow or CLI invocation | Its own Server, Worker or packaged page | Consuming plugin |

A plugin declares the host SDK range it needs in `engines.sdk`. Install `@cherrystudio/plugin-sdk` as a development dependency. Its npm version evolves independently of the host contract.
Official Git and GitHub packages target SDK `^1.0.0` on desktop builds with the official installer. Each declares
`native.server`. Use GenUI for slots and packaged HTML for isolated detail pages. Neither package
exports a React entry for the desktop to import. The GitHub Worker bundles React and imports `./gen-ui/worker` for local interaction.

### Where controls come from

Register a surface with `ctx.registerSurfaces` during Server setup. A [GitHub summary](../../plugins/github/src/worker/ReviewSummary.tsx) uses `ui.Button` from `./gen-ui/worker`. The [host](../../src/renderer/components/plugins/PluginSurface.tsx) renders its document with the workspace build of `@cherrystudio/ui/gen-ui`. [Git](../../plugins/vcs/src/server/surfaces.ts) publishes its own changes summary. The desktop provides [native controls](../../src/renderer/components/plugins/versionControl/addVersionControls.tsx) for branch selection, cloning, settings and diffs.

The [Git summary](../../plugins/vcs/src/server/changesSummary.tsx) uses `summaryInline` to render a single row. Its optional `hint: { actionRef, content }` gives one button a read-only preview on hover and focus. The menu remains an independent target. The comparison opens in the native diff viewer. Choosing Commit opens a host dialog and calls `changes.suggest` once. The user can edit the result or enter a message manually. Only confirmation calls `changes.execute`, which checks the branch and local revision again. A partial result includes the completed revision. Retry the push alone.

## Generate text and images

Declare the needed `hostAccess` grant in an official package, then call the Server API in response to a user action.

| Grant | Server call | Result |
| --- | --- | --- |
| `model.generate` | `await ctx.model.generateText({ model: 'default', prompt, system, signal })` | Text from the default chat model |
| `model.generate` | `await ctx.model.generateText({ model: 'quick', prompt, signal })` | Text from the quick model, or default chat when the quick preference is unset |
| `model.image.generate` | `await ctx.model.generateImage({ prompt, signal })` | A list of `{ mimeType, base64 }` images from the default painting model |

The host owns credentials and model selection. Keep the prompt within 16,384 characters and the optional system instruction within 4,096. Send only the information the user intends to share. A plugin can run one generation at a time. Image results contain up to four PNG, JPEG, WebP, GIF or AVIF images and 16 MiB in total. Each must decode within 67,108,864 pixels, counting all frames. They carry no durable file references.

Pass the call’s abort signal. Handle a missing model, denied access or provider failure locally. Discard a late reply after the user edits or dismisses a suggestion. A suggestion never authorizes a write.

## Share reads and save snapshots

Use `ctx.query` to read current data, whether it comes from a local command or a remote service. Use `ctx.cache` to keep an explicit disposable value, such as the count at startup. The [example](tests/boundary/query.consumer.ts) requires the `workspace.list` permission. The observer and the startup read share one request.

```ts
import { defineServerPlugin, QueryObserver } from '@cherrystudio/plugin-sdk/server'

export default defineServerPlugin({
  id: 'cherry.workspace-count',
  async setup(ctx) {
    const options = {
      queryKey: ['workspace-count'],
      queryFn: async () => (await ctx.api.workspace.list()).length
    }
    const history = ctx.cache.namespace<number>('history', { persist: true })
    const previous = history.get('at-startup')
    const stop = new QueryObserver(ctx.query, options).subscribe(({ data }) => {
      if (data !== undefined) ctx.logger.debug('Current workspace count', { count: data })
    })
    ctx.onDispose(stop)
    const count = await ctx.query.query(options)
    ctx.logger.debug('Workspace count at startup', { previous, count })
    history.set('at-startup', count)
  }
})
```

Cherry supplies one TanStack Query client per Server activation. Import `QueryObserver` and the `QueryClient` type from `@cherrystudio/plugin-sdk/server`. The host defaults to 30 seconds of freshness, five minutes of idle retention and no automatic retries. Local commands work offline. Keep query keys and clients on the Server. Include the verified account, repository, filters and revision when they change the answer. Recheck access before serving a warm result.

After an approved write, invalidate the affected queries with `ctx.query.invalidateQueries`. Keep writes out of query functions. For a [live view](../../plugins/github/src/server/githubQueries.ts), attach its observer before reading, use the query function’s signal for shared work, and unsubscribe on `reader.signal`. The request signal cancels only that caller. Notify `reader.changed()` when the visible answer changes. A one-time read needs no lasting observer.

`ctx.cache.namespace<T>(name, options)` offers synchronous `get`, `set`, `delete` and `clear`. Entries live in memory unless you set `persist: true` for JSON snapshots. Use `ttlMs` for expiration and `maxEntries` to cap the namespace. A zero TTL expires immediately. Obtain the handle before each capture. Clear Cache retires old handles, so check the boolean returned by `set` before reporting a save. Use `ctx.storage` for durable records such as review session ownership and `ctx.secrets` for credentials.

## Build an isolated page

Set `page: { react: 'src/ui/GitHubApp.tsx' }` in [the Vite config](../../plugins/github/vite.config.ts) and export the [root component](../../plugins/github/src/ui/GitHubApp.tsx) as default. The CLI bundles one HTML document and mounts the component inside the SDK error boundary. If rendering fails, the host closes the guest and offers **Retry** without replaying commands.

Use `definePage(setup)` from `@cherrystudio/plugin-sdk/page/react` for model loading, in-place retry, theme and cancellation. For a standalone script, set `page: 'src/index.ts'` and call `readPage` from `@cherrystudio/plugin-sdk/page`.

1. Share a [model and RPC contract](../../plugins/github/src/server/pageContract.ts) between `SurfaceProvider<Model>` and the page. Import the contract as a type in the WebView.
2. Bind `page.client<Contract>(isQuery)` in [page setup](../../plugins/github/src/ui/pageApi.ts). Queries run through `queryPage`. Commands go to `preparePageAction` and execute after the host verifies a fresh single-use guest gesture and revalidates the active model and account. A refresh invalidates requests from the previous model.
3. Enforce the [per-route policy](../../plugins/github/src/pageCalls.ts) on the Server. Call `parsePageCall` on untrusted input and check the account and target before returning the executable action. The client’s choice of transport grants no authority.

The page receives a revision and rereads its current query. Keep drafts, filters and selection in the view. Use [`shouldRefresh`](../../plugins/github/src/server/surfaces.tsx) for independent events such as a session changing its target branch. An observed query already notifies its readers after a write.

For a [React page](../../plugins/github/src/ui/GitHubPrInboxPage.tsx), bind the handler returned by `usePageInvalidation(reload, focus)` to the refresh button. Without React, subscribe with `page.onInvalidate(reload)` and call `page.onRefreshClick(focus)` from the button. Normal reads take no cache override. The host accepts one refresh per recent guest interaction. In [`refreshPage`](../../plugins/github/src/server/pages.ts), check the optional focus against items issued to that model, refresh only the matching queries and let their observers notify other views. On a host retry after the guest closed, only the route and its original target are available.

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

export function summary(title: string, due: string) {
  return genUi(
    <ui.Button id="details" label={`${title}, ${due}`} actionRef="open" variant="ghost" width="fill" align="start">
      <ui.Grid columns={2} widths={['content', 'fill']} gap="sm" padding="xs">
        <ui.Icon id="icon" name="info" />
        <ui.Stack gap="xs">
          <ui.Text id="title" lineClamp={2}>{title}</ui.Text>
          <ui.Badge id="due">{due}</ui.Badge>
        </ui.Stack>
      </ui.Grid>
    </ui.Button>
  )
}
```

Use the same typed props on the server and in a Worker. The host resolves spacing, sizes, alignment
and colors against its theme. Use `Box` for a zero-gap Stack, `Row` for a horizontal Stack and
`Spacer` for a growing empty Stack. Only these wrappers, Stack and Grid can omit `id`.
Keep every action, field and visible fact's ID stable across updates. A React `key` cannot supply it.
Text and Badge accept one string child or their explicit `text` or `label` prop.

Keep the full accessible name in `Button.label`. Group Text, Icon and Badge inside the button
using auto-height layouts. Put independent controls beside it. Use `Scroll` to bound a list,
`Popover` to disclose details and `Menu` for a list of labeled buttons. The host manages focus,
Escape and local field values. Use typed layout props and Worker field callbacks. DOM classes and CSS belong in a page.

Call `genUi` before publishing to validate structure and props.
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

When `reader?.supportsBadgeAction` is true, set `badge.actionRef` to a unique page action
in the snapshot's `actions` to open your panel from the entire badge. When `reader?.supportsBadgeSummary`
is also true, set `badge.opensSummary` instead of `badge.actionRef` to open the panel's summary list
(for example when multiple items share one badge). Give the badge its own reference when needed;
the content stays read-only. The optional leading `badge.icon` takes a semantic symbol and tone.
Omit unsupported badge fields on older hosts, which reject unknown badge fields. Keep any fallback
icon in `badge.content` on those hosts.

The [slot contract](src/server/surfaces.ts) also accepts a read-only summary, settings section or
workspace source by itself. Set `labelKey` to a translation key or a literal if there is no language bundle.

For a panel or launchpad, ship one `com.cherryai.studio/apps/index.html` with its own CSS.
Declare a `panel` for a page selection or a fixed `header.route`. Declare each `launchpad`
entry separately. The entry's `id` identifies the shortcut. Its `route` tells the plugin which
view to show in the same document. For example, [GitHub](../../plugins/github/src/server/surfaces.tsx)
opens `inbox` and `issues` from two shortcuts and `detail` from a selected review.
The host supplies the destination in `readPage` and the guest's `/model` response.

To identify a selected item in the panel tab, attach a localized plain-text `label` (1–128
characters) and an optional `icon` on the page `SurfaceAction`'s `tab` field in `read`. The
host validates `tab`, applies it immediately on selection, refreshes it on subsequent surface
reads (even while the panel is inactive), and falls back to the declared panel title when
absent or after a reset. Launchpad entries keep their declared titles.

The catalog uses `displayName`, `description` and `com.cherryai.studio/assets/icon.svg` from the
verified archive even when the plugin is disabled. Set `artwork` to an SVG filename from that directory
to override the plugin icon for a particular entry. The host uses its own glyph when both are missing.
Use semantic icons for GenUI content.

Declare `setup` and implement `readStatus(locale, signal)` for settings and workspace creation.
The host renders read-only guidance above the form, offers Recheck and lists choices when ready.
Return `avatarUrl` with an HTTPS URL and set `suggestAvatarAsIcon` to suggest a project icon.
A manual choice takes priority. Only the selected choice handle can start preparation.

### Split settings into topics

An official plugin with many settings can give each topic a page. Declare `topics` and name one in
each field. Fields without a `topic` stay on the plugin's first page.

```ts
settings: {
  titleKey: 'reader.title',
  topics: [
    { id: 'text', titleKey: 'text.title', icon: 'type' },
    { id: 'voice', titleKey: 'voice.title', icon: 'volume-2' }
  ],
  schema: [
    { key: 'language', type: 'string', labelKey: 'language', defaultValue: 'en' },
    { key: 'size', topic: 'text', type: 'number', labelKey: 'text.size', defaultValue: 28 }
  ]
}
```

The first page lists the topics below the plugin's status and fields. The host adds a Permissions page
for permissions and package details, so the ID `permissions` is reserved. Keep topic IDs stable
because they are part of a page's address.

Implement `readTopics(locale, signal)` to show the current values beside each name. Return localized text
by topic ID, for example `{ voice: { label: 'No voice', attention: 'Download a voice first' } }`. Set
`attention` only when the user has to act. It gives the reason behind the warning icon. The host reads the
values again after a saved setting or an event from the plugin.

### Use the host's controls

A field is a switch, an input or a select, depending on its `type`. An official plugin can pick another
control that Cherry draws:

| `control` | Use it with | Notes |
| --- | --- | --- |
| `{ kind: 'slider', min, max, step }` | `type: 'number'` | `step` defaults to 1. The default value must be in range. Saves on release. |
| `{ kind: 'segmented' }` | `type: 'select'` | For a few short options. Option values must differ, and the default value must be one of them. |
| `{ kind: 'settings-link', page }` | A row without `key`, `type` and `defaultValue` | Opens `local-models` or `providers` in Cherry's settings. |

```ts
schema: [
  {
    key: 'size',
    topic: 'text',
    type: 'number',
    labelKey: 'text.size',
    descriptionKey: 'text.size.help',
    descriptionStyle: 'tooltip',
    defaultValue: 28,
    control: { kind: 'slider', min: 16, max: 72 }
  },
  { topic: 'voice', labelKey: 'voice.models', control: { kind: 'settings-link', page: 'local-models' } }
]
```

Set `descriptionStyle: 'tooltip'` to move an explanation behind an info icon. It opens on hover, keyboard
focus and click. Keep text that everyone needs to read in the default style.

A row without a key stores nothing in the plugin's settings. A new control needs a variant in
`SettingsHostEntry` or `SettingsFieldControl`, its validation in the host and the component that draws it.

Topics, host controls and `descriptionStyle` need host SDK `^1.2.0` in `engines.sdk`. Third-party
manifests cannot declare them.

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
  const multiple = items.length > 1
  const visible = multiple && filtered ? items.filter((row) => row.failed) : items
  return (
    <ui.Stack>
      {multiple && (
        <ui.Button id="filter" label={filtered ? showAll : showFailed} onClick={() => setFiltered((v) => !v)} />
      )}
      {visible.map(({ id, label, openRef }) => (
        <ui.Button key={id} id={id} label={label} actionRef={openRef} />
      ))}
    </ui.Stack>
  )
}

mountView(Summary)
```

`onClick` stays inside this Worker. A business button supplies the same ID, label and `actionRef`
as its static counterpart. Omit children to reuse the entire static layout. To regroup the
content, keep each leaf's ID, type, value and status in the original order. The host rejects
the frame if any fact changes and checks the binding again on selection. A refresh preserves
local state on the same mount. Reopening a section creates a new Worker. The host restores compatible
unsent fields for the same target. It releases stale handlers and never repeats an action.

Bundle the adapter with a matching React and `react-reconciler` pair. Do not import the server JSX
runtime, window components or host clients in this entry. See the
[packaging and approval requirements](../../docs/dev/references/plugin/README.md#interactive-plugin-slots)
before opting in. Without approval the user still sees the server document.

## Bind a slot form to an operation

Use `read(scope, signal, reader)` to publish the slots in `reader.demand`. Subscribe before loading
data, stop observing on `reader.signal` and pass the separate request `signal` to cancellable work.
Call `reader.changed()` after invalidating the affected queries. [Git](../../plugins/vcs/src/server/changesReader.ts)
shares status and file reads with native controls. A badge by itself needs neither.

Give each business button a unique `actionRef`. Return a matching entry in `actions`.

- A page action supplies `ref`, `route` and `target`. Only page selection needs a panel.
- A host action uses `kind: 'host'`. For a registered diff source, bind `openDiffReview` to the source and scope.
  Supply `filePath` only to focus a specific file. Use `openCommitDialog` in a summary to review the whole checkout.
- A command uses `kind: 'command'`, `ref`, an opaque `form` identity for the target and a list of `fields`.
  Change the identity when the checkout or branch changes. In `prepare(values, signal)`, check the
  live target without writing. Return the async operation that performs the write after the host
  checks authority again. Invalidate queries even after a partial write. Report `success`, `failure`,
  `partial` with the completed revision, or `unknown` if the outcome needs a fresh read.

A [static row](../../plugins/vcs/src/server/changesSummary.tsx) can use native controls without a Worker or a page.
In a Worker, initialize React state from
`useViewForm().values`. Use `value` and `onChange` together on `Input`, `Select`, `RadioGroup` or
`CheckboxGroup`. Only checkboxes take a string array. Field changes stay local. Preserve each
command field's ID, name, label, type, options and defaults in the static and live versions.
The host submits only the declared fields, including defaults and cleared values. It locks the form
while `useViewForm().pending` is true. A Worker may also disable a button. On failure, retain the
draft. After a partial commit and push, retry the push alone.

## Call the host from a trusted plugin

A Server receives a [scoped API](src/api/index.ts) in synchronous `setup(ctx)`. Start asynchronous work from a handler. Use `ctx.api.agent` and `ctx.api.workspace` there. Window operations such as directory selection and session navigation belong to the desktop renderer.

[createPluginApi](src/api/index.ts) binds a [typed transport](src/api/contract.ts) and a lifetime to each activation. [Agent](src/api/agent/index.ts) snapshots page context at submission, forwards progress and isolates observer errors. [Workspace](src/api/workspace/index.ts), [Files](src/api/files/index.ts), and [Window](src/api/window/index.ts) share the activation lifetime. After disposal, captured methods fail with `UNAVAILABLE`.

Server and renderer calls reach the same [Main handlers](../../src/main/services/plugins/host/hostApi.ts). The server calls locally. The renderer uses `plugin.host.*` IPC. Main verifies the sending window and checks the plugin ID and activation generation against its trusted registry. A host page has a separate explicit binding. The [client tests](tests/unit/api.test.ts) run without Electron, React or a database.

Clearing plugin data restarts an enabled plugin. Each open window receives the latest revision and activation generation. Use the new setup context after a restart. A command saved from a previous activation stays invalid, even if the plugin ID is unchanged.

The [operation contract](src/api/contract.ts) ties the path, input and progress callback together. Narrow a choice of operations before calling the transport. [Consumer checks](tests/boundary/api.consumer.ts) compile with the workspace TypeScript version and reject mismatched argument combinations. The [VCS boundary tests](../../plugins/vcs/src/server/__tests__/moduleBoundaries.test.ts) and [GitHub boundary tests](../../plugins/github/src/server/__tests__/moduleBoundaries.test.ts) check that both standalone consumers compile and reject imports of host providers.

A trusted server plugin can call `api.agent.sessions.create({ agentId, name })` and then `api.agent.turns.submit(session.id, text)` without an open window. Submission reports acceptance. The session owns an accepted turn until completion or explicit cancellation. Disabling the plugin revokes captured methods and cancels pending workspace provisioning. Isolated plugins have no direct access. Use `defineEvent()` from `.` / `./server` so cross-plugin event subscriptions and server emissions are ownership-checked instead of forged.

Use `api.workspace.list()` or `api.workspace.register(path)` independently of Agent. Cancel an accepted turn explicitly with `api.agent.turns.cancel(sessionId)` while active. Importing `./api` grants no authority. Workers and packaged pages receive no direct client.

The [renderer bridge](../../src/renderer/components/plugins/README.md) scopes host components to the active contribution. See [Agent integration](../../.agents/notes/implemented/architecture/2026-12-17-agent-plugin-client.md) for chat components and the [Main host lifecycle](../../src/main/services/plugins/README.md) for activation and disposal.

## Architectural invariants (Second-Plugin Test & Zero Drift)

Before changing any file in this package, verify that adding a second unrelated plugin (for example, a different VCS tool, a different code hosting vendor, or a non-coding domain plugin) requires **zero** edits to `packages/plugin-sdk`:

1. **Host-owned contracts only**: `packages/plugin-sdk` exports only host runtime primitives, domain clients and host-owned surfaces that have active host call sites (never speculative unanchored hooks, and never business-domain SPIs such as VCS or code hosting — those live in their owning plugin's `./contract` subpath).
2. **Shared types** live in `@cherrystudio/protocol`. Use type imports for domain projections. The renderer imports its UI shell contracts directly.
3. **Typed extension points** use `define*Hook`, `defineEvent` and `defineProvider<T>(id)`. The renderer defines slots internally. Keep new extension points out of global maps.
4. **Plugin scope** binds namespaced context keys, translations, caches, events and RPC to one plugin ID. Keep the [React providers](../../src/renderer/hooks/plugins/pluginScope.ts) inside the host.
5. **Fixture-only foundation tests**: keep unit and boundary tests free of real product plugin names; `tests/boundary/dependencies.test.ts` mechanically enforces dependency allowlists, sealed exports, zero runtime protocol imports, and zero domain or concrete plugin leaks across every file in `src/`.

## Checks for a new capability

- **Second consumer** — Show how another page supplies different context through the same API without a page-specific method.
- **Without chat UI** — Exercise the client with a session identifier and no mounted conversation. Check cancellation and rejected submission as well as success.
- **Ownership** — Disable the contributing plugin. Unrelated host operations and alternative providers must remain usable.
- **Enforcement** — Pair a rejected private import or copied type with a passing public-contract fixture. Use integration tests for behavior that static checks cannot infer.
