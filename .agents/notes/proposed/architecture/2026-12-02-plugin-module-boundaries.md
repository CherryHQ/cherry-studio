# Agent Note: Module boundaries and a unified plugin system

Status: proposed

English | [中文](2026-12-02-plugin-module-boundaries.zh.md)

## Problem

Cherry needs extensible UI positions, packaged pages, Agent capabilities and providers. Adding a plugin manager around existing imports would preserve hidden state ownership and create separate paths for built-in and external features. Define module contracts and data ownership before freezing an SDK or package format.

This is a design proposal, not a description of shipped plugin support. The product direction is fixed: Pi Durable is the only built-in Agent runtime; Pi and Claude Code execute through Local Agent CLI integration; third-party backend plugins execute inside `@cherrystudio/sandbox` (`packages/sandbox`), while third-party UI views execute inside isolated Electron guest views. Plugins may supply external CLI adapters, protocol parsing and previews. Migration of existing implementations has not been performed by this document.

The [runtime contract](../../implemented/architecture/2026-10-17-agent-runtime-contract.md) continues to own native identity, input admission, observation and lifecycle. This proposal adds plugin composition, dual-host isolation and the target built-in/CLI split; it does not replace those behavioral contracts. The [MiniApp authoring proposal](../feature/2026-11-13-cherry-miniapp-skill.md) continues to own its authoring workflow. Existing MiniApp identities, data and grants must survive unification.

## Proposal

The [official plugin proposal](2026-12-18-official-plugin-platform.md) defines the signed first-party exception, versioned manifest and GitHub distribution path. The isolation requirements below still apply to third-party execution.

### 1. Core objects before APIs

Foundational Thinking determines the sequence: define the data shapes, access paths and concurrent owners before selecting loaders or adding wrappers. A module is a coherent responsibility, not necessarily a separately published package. A plugin is a distribution and lifecycle unit containing one or more contributions; an API is a contract used by those contributions.

| Object | Identity and owner | Main access pattern |
|---|---|---|
| PluginPackage | Publisher-qualified ID, version and immutable artifact digest; installer | Validate and inspect without executing code |
| Installation | Package revision, profile, configuration and granted scopes; plugin management | Enable, update, disable and recover an interrupted update |
| PluginInstance | Installation plus execution scope and generation; runtime host | Activate, dispatch, cancel and dispose |
| Contribution | Plugin-qualified ID, kind, contract version and owning instance | Discover by kind; select and invoke an implementation |
| CapabilityGrant | Principal, operation and resource scope; host authorization | Check every privileged operation; revoke without widening scope |
| ViewInstance | Contribution, window, optional session/resource binding and generation; view host | Mount, update context and close |
| ProviderDefinition | Contribution-owned implementation and configuration schema | Discover supported operations |
| Connection | User-owned account/configuration and credential references | Invoke the selected provider with a specific connection |
| AgentDefinition | Validated files, runtime selection and resolved revision | Instantiate a Pi Durable Agent or describe CLI launch configuration |
| AgentSession | Product identity plus native backend/session binding; session domain | Submit input and observe native facts |

Package, installation and running instance are distinct. Two windows may display one contribution without creating two backend providers. Closing a view releases its subscriptions, not unrelated Agent work. Updating a package creates a new generation; old messages and resource handles cannot acquire the new instance's authority.

#### Plugin categories by design pattern

Cherry's plugin surface follows bidirectional **Ports & Adapters (Hexagonal Architecture)**: inbound SPI patterns let plugins extend Cherry, while outbound Capability Broker patterns let plugins invoke Cherry's own business capabilities through a controlled gate. Classifying all plugin categories by design pattern prevents ad-hoc APIs from multiplying per feature:

| Direction | Design pattern | Cherry plugin categories | Default execution tier | Details |
|---|---|---|---|---|
| Inbound (Host calls Plugin) | Declarative Registry / Data-Driven Configuration | Pure-data LLM/WebSearch catalogs and endpoint dialects, themes and icon packs, locale packs, Skills (`SKILL.md`), static prompt/rule/Assistant/Agent definitions, declarative remote MCP configs, keymap/preset packs | Declarative (0 processes, 0 code) | Sections 5, 7, 8 |
| Inbound (Host calls Plugin) | IoC Slot Composition + View Source/Placement Adapter | Host-rendered declarative actions/settings, first-party React slots (`SlotMap`), third-party packaged MiniApps, MCP Apps, inline tool previews, side panels, full pages and file viewers | Bucket 0 (built-in) or Frontend `<webview>` host | Sections 3, 4 |
| Inbound (Host calls Plugin) | Typed Strategy / Driver SPI + Auth Hook | Executable LLM, Memory, OCR, Web Search and Local Agent CLI adapters (plus independent Provider `auth` flows) | Bucket 0, Bucket 1 (`O(1)` shared sandbox + `worker_threads`) or Bucket 2..k | Section 8 |
| Inbound (Host calls Plugin) | Proxy Extension + Immutable Interceptor Pipeline + Static Compiler | Pi Durable proxy tools, slash commands, async observation/transform/policy hooks (`allow`/`deny`/`modify`), Eve-style file-declared Agents and portable native bundle importers | Declarative scan + Bucket 1 or Bucket 2..k | Section 7 |
| Outbound (Plugin calls Host) | Capability Broker / Transport-Agnostic Facade + IoC Registration | Cherry platform capabilities (`app.*`, `storage.*`, `file.*`, `network.*`, `notification.*`, `clipboard.*`), AI/product capabilities (`ai.*`, `search.*`, `ocr.*`, `knowledge.*`, `memory.*`, `ui.*`), context-scoped capabilities (`session.*`, `workspace.*`, `mcp.*`) | One shared `CapabilityRouter` serving Bucket 0, `<webview>`, Bucket 1 and Bucket 2..k | Section 6 |
| Cross-cutting runtime | Tiered Extension Host + Multiplexed RPC + Lifecycle Fencing | Lazy `activationEvents`, `ProxyIdentifier` multiplexing, `ExtHostSupervisor` `MessagePort` identity stamping, dual-end (`client`/`server`/`shared`) routing via Main, `Disposable` scopes, `retireWait` draining and circuit-breaking | Spans Bucket 1, Bucket 2..k and `<webview>` | Sections 2, 5, 9 |

### 2. Module ownership and dependencies

#### Six kinds of capabilities and who calls whom

Choose an entry point by identifying who defines the behavior and who initiates the call. A plugin is a unit of installation, activation and disposal. An API is the contract a caller relies on. One plugin can consume host APIs, implement extension points and expose a contract to peers.

| Capability | Who defines behavior | How developers use it |
|---|---|---|
| Platform primitives | The platform manages registration, permissions, communication and disposal | SDK registration primitives, RPC, events, storage and caches |
| Host business APIs | Domains own commands. The runtime determines availability | `api/agent`, `api/workspace` and `api/files` cover sessions, workspaces and file selection |
| Host UI | The host controls rendering and interaction | A page mounts `AgentChatSlot`, `AgentConversation` or `PluginDiffView` |
| Host extension points | The host decides when and where to call plugins | Plugins register slots, hooks, environment provisioners or diff sources |
| Plugin domain APIs | The providing plugin maintains compatibility | Peers depend on public entries such as `@cherrystudio/plugin-vcs/contract` |
| Private implementation | Each plugin evolves independently | Git CLI, GitHub sign-in, PR lists and review policies stay in their own packages |

For example, a GitHub page asks Agent to create a session. During workspace preparation the host calls the provisioner registered by Git. The page can also mount a host conversation. These paths need a business API, an extension point and a component respectively. Tying all three to a mounted chat would force a custom page to render chat before sending a request.

Use four changes to check ownership. Verify each extension against the [client contract and its consumers](../../implemented/architecture/2026-12-17-agent-plugin-client.md).

| Change | Edit | Keep stable |
|---|---|---|
| Add a second plugin of the same kind | Plugin package, registration and implementations of existing extension points | SDK, host domain handlers and IPC routes |
| Introduce a host domain | Domain contract, client, Main implementation and explicit composition in the SDK and Main | Generic dispatch and transports |
| Add an operation to a domain | Domain contract, public method, validation and handler | Local and IPC transports, plugin registry |
| Add a transport | Caller binding, cancellation and progress delivery | Domain handlers and method signatures used by plugins |

Each domain supplies its own window interactions. Domain plugins own repository, ref and review identities exchanged between plugins. The host dispatches the environment request to the registered provisioner.

#### Target directories and public entry points

This layout assigns source ownership. Check the [SDK export map](../../../../packages/plugin-sdk/package.json) for import paths available today.

```text
packages/protocol/src/{domain,ui}/
packages/plugin-sdk/src/
  shared/
  api/{agent,workspace,files}/
  server/agent/
  ui/{index.ts,agent/}
plugins/vcs/src/{contract,server,ui}/
plugins/github/src/{server,ui}/
```

The host and SDK share values through type imports from `protocol`. Agent owns session navigation and deletion requests. Files owns directory selection. Both runtimes run the same client in `plugin-sdk/src/api`. The host maps protocol values to local calls or IPC. React components, bindings and visual extension points belong in `ui/`. Client contracts must never import components, private host services or Electron IPC.

Another implementation registers against an existing extension point. Another page composes existing capabilities. Grow the SDK when the host offers new reusable behavior. See [client and boundary acceptance](../../implemented/architecture/2026-12-17-agent-plugin-client.md) and [Git and GitHub collaboration](../../implemented/feature/2026-12-03-git-github-plugins.md).

| Module responsibility | Owns | Must not own |
|---|---|---|
| Business domains | Authoritative sessions, connections, resources and mutations | Plugin installation or React composition |
| Plugin management | Package validation, installation, revisions, grants and update transactions | Agent loop or provider-specific business logic |
| Execution hosts | Activation, transport endpoints, resource accounting and disposal | Product state duplicated from domains |
| Contribution registry | Typed registration, selection and registration lifetime | A global mutable business-service container |
| Capability boundary | Authenticated caller, input validation, authorization and error encoding | A second implementation of every domain operation |
| Client models | Observable projections, stable identities, reconnect ordering and commands | A second authoritative database |
| UI containers | Layout, named slots, context and fallback behavior | Imports of every possible contribution implementation |
| Feature contributions | Concrete commands, selectors, previews and provider implementations | Arbitrary access to other modules' internals |
| Renderer binding | Observable-to-React binding, view mounting and render failure handling | Protocol parsing or Agent completion decisions |

The observation path is domain state → transport → client model → presentation model → view. User actions return through explicit commands. Each domain remains the authority for mutations. The plugin boundary delegates into it. React components receive scoped data and callbacks, not Electron objects, database handles or an unrestricted service context.

Main-process service dependencies must remain acyclic and preserve shutdown draining order:

- **Layer 0 (`SandboxService`, landed)**: headless process-sandbox owner holding `MXC_FFI_DIR`, the shared `SandboxManager`, and runtime spec construction without `@DependsOn(['WindowManager'])`; diagnostic window tracking now lives in `SandboxDiagnosticsService` depending on `['SandboxService', 'WindowManager']` (see [sandbox plugin-host foundation](../../implemented/architecture/2026-12-02-sandbox-plugin-host-foundation.md)).
- **Layer 1 (`PluginHostService`)**: depends on `['SandboxService']` and owns plugin instances, generation fencing, the `ContributionRegistry`, and a `CapabilityRouter`. It must not `@DependsOn` domain services such as `AiService` or `AgentSessionRuntimeService`.
- **Layer 2 (domain and view services)**: `AiService`, `AgentSessionRuntimeService`, `WebSearchService`, `McpRuntimeService` and `MiniAppRuntimeService` consume plugin contributions and register their host capability handlers into `CapabilityRouter`. During shutdown, domain services stop dispatching and drain active work before `PluginHostService` tears down instances and `SandboxService.onStop()` disposes sandbox processes.

Use the existing repository categories. Cross-process application schemas belong in `src/shared`; IPC adapters in `src/main/ipc`; lifecycle-managed plugin services initially in `src/main/services`; installation records in `src/main/data`. Agent integration remains in `src/main/ai` and the runtime packages.

Plugin persistence separates strictly into three tiers so third-party plugins never execute DDL against Cherry's core SQLite migration chain and core business tables never acquire plugin-specific columns:

- **Tier 1 (Host-owned provider-agnostic satellite tables)**: first-class durable host records (such as workspace environment records) own schemas in `src/main/data/db/schemas/` with **inward-only** foreign keys (`REFERENCES agent_session(id) ON DELETE CASCADE`) and a `providerId` discriminator. Core tables (`agent_session`, `agent_workspace`) never point outward to satellite tables.
- **Tier 2 (Host-managed generic plugin tables — see [plugin persistence Spec](../../implemented/architecture/2026-12-03-plugin-persistence.md))**: `plugin_kv(plugin_id, key, value_json, revision, updated_at)`, `plugin_entity_state(plugin_id, entity_type, entity_id, namespace, key, value_json, revision, updated_at)` (indexed by `(entity_type, entity_id)` and `(plugin_id, entity_type, namespace, entity_id)`), and `plugin_secret(plugin_id, key, secret_value, updated_at)` allow any first-party or third-party plugin to persist global state, attach metadata to core `EntityType` records (`session`, `workspace`, `agent`, `topic`, `assistant`, `knowledge`, `model`), run atomic `ctx.storage.batch` / declarative hook write-intents without exposing `tx` across `await`, and store isolated secrets without schema changes. Owning domain services invoke `pluginStorageService.purgeForEntity(ies)Tx` inside their permanent-delete transaction, and plugin uninstallation purges all rows by `plugin_id` atomically.
- **Tier 3 (Non-SQLite / isolated storage)**: disposable or GC-bound auxiliary state (such as PR checks/timelines, per-turn Git tree OID snapshots, and UI file-reviewed checkboxes) lives in `Cache` (memory or persist tier, never SQLite tables); heavy plugins needing private relational indexes use isolated files under `{userData}/plugins/data/<pluginId>/`. Credentials follow Cherry's unified Main-process SQLite `authConfig` storage convention (redacted from renderer/logs) so future unified encryption upgrades apply in one place.

On the renderer side, adopt a **hybrid package-kernel plus feature-slice split** aligned with [Renderer Architecture](../../../../docs/dev/references/architecture/renderer.md):

- **Zero-runtime leaf protocol package `packages/protocol` + host platform SDK `packages/plugin-sdk` + isolated `plugins/*` workspace packages (zero `@main/*` or `@renderer/*` imports)**: alongside existing `packages/ui` and `packages/file-preview`, keep `packages/protocol` (`@cherrystudio/protocol`) as a zero-runtime-dependency leaf package for shared public value types and enums (such as right-panel layout presets/readiness and session scope projections) so both host modules (`src/renderer/`, `src/main/`) and `packages/plugin-sdk` depend on a single source of truth without inverting ownership (host core UI/domain never imports `plugin-sdk`) and without type drift. Keep `packages/plugin-sdk` strictly for host-owned plugin runtime contracts and anchored extension points (never domain SPIs such as VCS or code hosting, never speculative unanchored hooks, and never a kitchen-sink `packages/ui-slots`). First-party domain plugins live in physically isolated workspace packages under `plugins/*` (added to `pnpm-workspace.yaml`, e.g., `plugins/vcs`, `plugins/github`), importing only `@cherrystudio/plugin-sdk`, `@cherrystudio/ui`, and optional pure-contract `@cherrystudio/plugin-*/contract` subpaths (never bypassing `plugin-sdk` to import `@cherrystudio/protocol` directly).
- **Existing subsystems stay in place and internal domains slice under `src/renderer/features/<domain>/`**: Command/ContextKey/Menu stay in `src/renderer/components/command/` + `hooks/command/`, QuickPanel stays in `src/renderer/components/QuickPanel/`, and core non-plugin UI domains (`chat`, `agent`, `mini-app`) consolidate behind barrel `index.ts` entries rather than exploding into 25+ `packages/ui-*` micro-packages (preserving Vite HMR, Tailwind v4, TanStack Router, unified i18n and serial typecheck speed).

Do not introduce new process-root directories or move every feature into a package upfront.

#### Mechanical module isolation (compile-time, Oxlint, and boundary tests)

Module boundaries are enforced mechanically across three layers rather than by convention alone:

1. **Compile-time & type-system isolation**:
   - `packages/plugin-sdk` and every package under `plugins/*` use standalone `tsconfig` files that never inherit host path aliases (`@main/*`, `@renderer/*`, `@data/*`, `@application`, `@logger`, `@shared/*`) and separate runtime libraries strictly (`src/shared/` ES2022 only; `src/server/` ES2022 + Node without DOM/JSX; `src/ui/` ES2022 + DOM + JSX without Node).
   - Closed `package.json` `exports` seal package internals (only documented subpaths such as `.`, `./contract`, `./shared`, `./server*`, `./ui*`, `./view`).
   - Type design makes illegal states unrepresentable: discriminated unions (forcing exhaustive handling of detached HEAD, skipped snapshots, auth error states, and stripping raw tokens from UI DTOs), restrained domain type distinctions (avoiding a third ad-hoc `Brand` utility on host `string` IDs until existing `MiniAppId`/`RuntimeId` brands are unified, while keeping confusable domain values like `TreeOid` vs `CommitSha` distinct), capability-narrowed contexts (`ServerPluginContext` vs boot-time `UiPluginContext` vs render-time React hooks), oRPC contract-first typed routers (`@orpc/contract`, `import type` client with zero Zod in Renderer), and domain-owned typed Tokens across all three extension axes (`define*Hook` / `HookToken`, `defineSlot` / `SlotToken`, `defineProvider` / `ProviderToken` with `ctx.getProviders(token)`), plus host-owned `DisposableStore` cleanup.
2. **Oxlint enforcement ([oxlint.config.mts](../../../../oxlint.config.mts) `overrides`, CI `--deny-warnings`)**:
   - `plugins/**/*.{ts,tsx}`: ban host aliases, `electron`, `better-sqlite3`, `drizzle-orm/**`, relative escapes into `src/{main,renderer,shared,preload}/**`, and `window.api`/`window.electron`.
   - `plugins/*/**/*.{ts,tsx}`: ban cross-plugin implementation imports (`@cherrystudio/plugin-*` root/`./server`/`./ui`/`./shared` and relative `plugins/` escapes), allowing **only** pure-contract `@cherrystudio/plugin-*/contract` imports (type + Token only, zero runtime side effects) so plugins interact weakly via host `ctx.getProviders(token)`.
   - Per-runtime subtrees inside `plugins/*` and `packages/plugin-sdk`: `contract/` and `shared/` ban Node/React/UI; `server/` bans React/UI/diffs and `child_process` `exec`/`execSync` (enforcing `execFile` argument arrays); `ui/` bans Node/`server/`/`@cherrystudio/sandbox` and joins Cherry's renderer UI lint rules.
   - `src/main/**` and `src/renderer/**` (except the two explicit bootstrap registration files `src/main/services/plugins/registerBuiltinPlugins.ts` and `src/renderer/services/plugins/registerBuiltinUiPlugins.ts`): ban `@cherrystudio/plugin-*`, `(?:^|\.\./)plugins/`, and deep `@cherrystudio/plugin-sdk/{src,dist}/**` imports so core host code can never couple to concrete plugins.
3. **Boundary dependency & Second-Plugin leak tests**: mirroring [Pi Durable boundary tests](../../../../packages/agent-runtime-pi-durable/tests/boundary/dependencies.test.ts), verify closed `exports`, allowlisted runtime `dependencies` aligned with `pnpm-lock.yaml`, zero illegal runtime imports after type erasure, and zero concrete plugin or domain-specific token leaks inside core SDK and host plumbing.

### 3. UI composition and slots

The UI container declares each slot's ID, accepted contribution shape, scope, ordering, cardinality and fallback. Its implementation renders the selected contributions without importing their concrete features. First-party features use the same contribution contract as external ones.

Start with ordered lists and keyed selection where real consumers require them. A single position may select one implementation. DSH's chain and wrapper composition are useful precedents, not mandatory v1 APIs. Replacement of core UI requires an explicitly replaceable slot; arbitrary DOM replacement is not supported.

A registration is owned by an instance and returns a disposal handle (`Disposable` attached to that instance's local component tree, combining Obsidian's instance-local `Component` cleanup and VS Code's `subscriptions`). Disabling the instance removes its registrations and subscriptions. Parent-owned child slots disappear with their owner. Duplicate IDs and incompatible contracts fail registration; selection order must be deterministic. A plugin cannot claim another plugin's ID or priority through an unvalidated payload.

Never mount `<webview>` instances for lightweight actions or controls (context menu items, dropdown rows, tabs, model selectors, reasoning controls, composer pills, tree items, badges or QuickPanel entries). Non-webview UI contributions belong to an **open Host-Rendered Data Protocol family**: plugins send only static declarations or serializable data and action IDs, while the host owns all DOM, styling, focus, keyboard navigation and accessibility via `@cherrystudio/ui`. Representative protocol shapes include:

1. **Declarative commands and menus with `when` conditions**: static `commands` and `menus` (`message.context`, `selection.toolbar`, `composer.dropdown`, `fileTree.context`, `sidebar.tab`, `quickPanel.command`) evaluated by the host's safe context-key engine (aligning with `CommandContextKeyProvider`, never `eval`); zero `<webview>` and zero backend process until invoked, when `callCtx` delivers the target item to `registerCommand`.
2. **Collection and tree data providers**: `OptionProvider` lists (dynamic dropdowns and QuickPanel search strategies), `TreeDataProvider` hierarchies (sidebar task/file/source trees) and paginated tables with host-owned virtual scrolling and keyboard navigation.
3. **Live status and indicator micro-widgets**: `StatusItem` pills/badges, sidebar attention indicators, background task progress bars and message metadata chips (cost, latency, provenance).
4. **Structured dialogs, forms and settings**: `ctx.ui.pick`, `inputBox`, `confirm`, `form(jsonSchema)`, multi-step wizards and manifest `settingsSchema` rendered natively by `@cherrystudio/ui`.
5. **Domain capability projection**: model selectors, reasoning/speed controls and account quota bars (`UsageSource`) projected directly from provider catalogs and declared `requestControls` (following [provider ownership](../../../../docs/dev/references/ai/provider-state-ownership.md)); third-party providers do not draw custom selector widgets.
6. **Lightweight decorations and hover cards**: file-tree status badges, inline message/code-block action bars (CodeLens-style) and host-rendered Markdown hover details.
7. **Input mention and attachment providers**: `@` completion sources and custom attachment pickers returning scoped read-only context handles.
8. **Restricted declarative card trees (SDUI / Block Kit style)**: a small closed set of layout and content nodes (`Stack`, `Row`, `Text`, `Markdown`, `Badge`, `KeyValue`, `Button(actionId)`, `Collapsible`) for multi-card message streams and lightweight info panels where spawning dozens of `<webview>` instances would hurt memory, focus and scrolling.

This family is open-ended at the architecture level but consumer-driven in delivery: v1 ships only the immediate concrete subset (`commands`/`menus` + `when`, `settingsSchema`, `requestControls` projection, `OptionProvider`, `StatusItem` and `pick`), expanding to SDUI cards, `TreeDataProvider`, decorations and mention providers only when real consumers require them rather than inventing an unused UI DSL upfront.

Three rendering forms share slot placement but not JavaScript object identity: host-rendered data protocols; trusted built-in React components (Bucket 0); isolated `<webview>` views (reserved for rich custom tool previews, Markdown code-block/artifact renderers, custom side panels, full pages, file previews and MCP Apps that host primitives cannot express). External React functions cannot cross the process boundary. Theme, locale, accessibility labels, focus, dimensions and context updates are explicit view contracts. Built-in UI uses `@cherrystudio/ui`; external pages may bundle their own framework.

Hardening `@cherrystudio/ui` contracts is a prerequisite for both host-rendered plugin UI protocols and pure-data Theme plugins. Today `src/renderer/` frequently overrides dialog widths/scroll layouts, overlay `z-index`/max-height, and button sizing via `className` and bypasses existing composites (`menu-list`, `tree-view`, `entity-selector`, `form`, `confirm-dialog`, `data-table`, `page-side-panel`). Before opening host-rendered UI protocols or theme packs, `@cherrystudio/ui` must own semantic dialog sizes and scrollable layouts, unified overlay layer tokens and viewport bounds, semantic button/menu variants, and tested composite contracts (keyboard navigation, focus return, truncation, dark mode), while constraining renderer `className` overrides to external layout positioning (enforced via `uiContract`/lint rather than allowing `z-*`, `rounded-*`, or hardcoded height overrides).

Before freezing public slot IDs, evolve the renderer incrementally in three slices: first keep Command/Menu/QuickPanel in their existing owners while exposing a four-part client plugin contract under `@cherrystudio/plugin-sdk/ui` (plus host-owned `@cherrystudio/plugin-sdk/ui/agent` slot tokens) alongside hardening the required `@cherrystudio/ui` composites; second pilot built-in `plugins/*` contributions (`plugins/vcs`, `plugins/github`) and Unit A tool/code-block preview with `(kind, version, schema)` selection and host fallback; third consolidate the three model selectors, `ModelSpeedControl` and Composer into shared React-free client models and promote core vertical domains into `src/renderer/features/<domain>/`.

A bare `SlotRegistry` alone is insufficient for physically isolated UI plugins (`plugins/*` cannot import `@renderer/*`). The `@cherrystudio/plugin-sdk/ui` contract therefore separates **boot-time registration** (`defineUiPlugin({ id, setup(ctx) })`) from **render-time React hooks**, covering four concrete capabilities:

1. **Multi-shape slots with `ErrorBoundary` isolation**: `rightPanel` (with `readiness`, `instanceKey`, `widthPreset`, `canMaximize` bridged into `RightPanel.tsx`), ordered `list` (`agent.session.header`, `agent.session.sidebarBadge`), `keyed` (versioned tool/timeline previews), and `settingsPage` — scoped to `root` or `session` and always wrapped in a host `ErrorBoundary`.
2. **Two-tier Settings slots (`Settings > Plugins`)**: reusing `SettingsPage.tsx`'s secondary submenu pattern (`/settings/plugins/$pluginId`, indexed by `settingsSearch`), supporting declarative `settingsSchema` forms (for simple/third-party plugins) and custom `settingsPage` slots (for interactive workflows such as GitHub Device Flow sign-in or Git binary discovery, optionally embedding host-rendered schema sections).
3. **Host context, actions, UI context keys, and isolated plugin i18n**: boot-time `ctx.commands.register(...)`, `ctx.i18n.registerLoaders(...)` / `ctx.i18n.registerResources(...)`, and form-participating slots such as `agentWorkspaceProvisionerOptionsSlot`; plus render-time React hooks (`useSessionContext`, `useHostActions` for `toast`/`confirm`/`openExternal`/`submitAgentTurn`, `usePluginRpcClient`, `usePluginEvent`, `usePersistCache`, `usePluginContextKey` bridged into `CommandContextKeyProvider`, `usePluginTranslation`) injected by the host's `PluginUiHostProvider`.
4. **Instance-local `Disposable`**: disabling a plugin unregisters all its slots, context keys, commands, event subscriptions, settings entries, and i18n resource bundles cleanly.

**Plugin i18n isolation, lazy loading, and catalog validation**:

- **Per-plugin namespace (`plugin:<pluginId>`)**: plugin translations never merge into the host `'translation'` namespace (preventing key collisions and enabling clean teardown). Catalogs use flat `key -> string` maps matching [resolver.ts](../../../../src/renderer/i18n/resolver.ts) (`keySeparator: false`), and `resolver.ts`'s `resourcesToBackend` serves only `'translation'` so plugin namespaces never trigger duplicate host bundle fetches.
- **Lookup precedence and host-rendered keys**: both `usePluginTranslation()` and host-rendered plugin metadata (Settings titles/descriptions, command labels) resolve with `ns: ['plugin:<pluginId>', 'translation']` so plugin keys win first while shared host keys (`common.*`) remain reusable.
- **Locale normalization, lazy loading, and cleanup**: locale keys (`zh-cn`, `zh_CN`, `zh`) normalize to Cherry's canonical BCP 47 codes (`zh-CN`, `en-US`, matching `load: 'currentOnly'`). Built-in plugins register per-locale lazy loaders via `ctx.i18n.registerLoaders(...)` so only the active language plus `en-US` fallback load up front (and on `languageChanged`), guarded against stale async loads after disable; `ctx.i18n.registerResources(...)` supports small inline bundles. Disabling or disposing a plugin removes all loaded bundles via `removeResourceBundle`.
- **Catalog validation and Main boundary**: first-party built-in plugins store catalogs under `plugins/<name>/src/locales/*.json` (`en-us.json` as source of truth) and are auto-discovered by `scripts/i18n-sync.ts`, `scripts/i18n-check.ts`, and `scripts/i18n-check-values.ts` (matching `packages/file-preview/src/locales`). Third-party plugins only require an `en-US` fallback bundle. Main-process plugin handlers return structured error/status `code` + `data` for UI localization instead of duplicating translation catalogs in Main.

The first complete example is tool preview: runtime facts → client tool model → keyed `(kind, version, schema)` preview selection → built-in or isolated plugin view. Unknown types, schema mismatches, disabled plugins and render failures retain a host-owned basic input/output/status view. Preview code cannot decide execution completion or approve a tool.

For the renderer-side unification of `CommandService`, `MenuRegistryService` + `ContextKeyStore`, generic `ExtensionPoint<T>` (retiring `ActionRegistry` and moving non-view sources such as `agentDiffSourcePoint` out of `Slot` semantics), `@cherrystudio/protocol` / `plugin-sdk` / `src/renderer` dependency boundaries, and execution-profile / Hook / HostBridge guardrails, see [unified renderer contribution kernel](../../implemented/architecture/2026-12-16-renderer-contribution-architecture.md).

### 4. Pages, MiniApps and MCP Apps

A view has a source and a placement. Sources are packaged HTML/assets or MCP App resources. Placements include inline results, panels, full pages and file previews. Both sources share view lifecycle and authorized context, while protocol adapters preserve their distinct loading and messaging semantics. A packaged page does not need an MCP server merely to render.

Reuse MiniApp package validation, guest identity, grants, storage, network policy and installation behavior. Old API versions may have explicit adapters to the same capability implementation. Migration preserves installed identity, storage and granted leaf permissions; new permissions require consent. Website bookmarks do not automatically gain plugin capabilities.

Support standard MCP Apps separately from host-specific extensions. Map Antigravity entrypoints and host actions only where semantics are supported; report unsupported actions. CLI availability does not imply UI availability. View teardown cancels view-owned calls, not independently owned background work. Persistent drafts must not depend solely on a best-effort close notification.

#### Unified portable package format (Agent Plugins v1.0.0) and MiniApp packaging alignment

External installable plugin packages adopt the [Agent Plugins v1.0.0](https://agent-plugins.org/specification) directory format with a **single root `plugin.json`** manifest while retaining Cherry's internal runtime foundation (`packages/plugin-sdk`, `PluginRegistryService`, `PluginStorageService`, and `@cherrystudio/sandbox`):

```text
my-plugin/
├── plugin.json
├── skills/
│   └── <skill-name>/
│       └── SKILL.md
├── mcp.json
└── com.cherryai.studio/
    ├── web/index.html
    └── server/index.mjs
```

- **Single-file manifest (`plugin.json`) with `extensions["com.cherryai.studio"]`**: root `plugin.json` is the sole JSON manifest (no sibling root `manifest.json` and no second JSON manifest inside `com.cherryai.studio/`). Portable identity and metadata (`$schema`, `name`, `version`, `description`, `author`, `homepage`, `repository`, `license`, `keywords`) stay in standard top-level fields, while optional Cherry-specific metadata and runtime declarations live under `extensions["com.cherryai.studio"]` (`id` reverse-DNS for `<webview>` origin isolation, localized `displayName` and optional localized `description`, `logo`/`icon`, `category`, `defaultPrompt`, `privacyPolicyURL`, `termsOfServiceURL`, `releaseNotes`, `update`, `permissions`, `optionalPermissions`, `network`, `activationEvents`, `entry`, `views`, `contributes`, `requiresContracts`). `com.cherryai.studio/` holds only code, HTML, locale, and asset files referenced from `plugin.json`. When `update.url` is present, top-level `version` MUST be valid SemVer.
- **Portable core projection and failure isolation**: `skills/` and MCP configurations project into Cherry's existing Skills and MCP runtimes tagged with `sourcePluginId` so enabling, disabling, clearing data, or uninstalling a plugin in `Settings > Plugins` reclaims its contributed Skills and MCP servers atomically. `${PLUGIN_DATA}` maps to `feature.plugins.data/<pluginId>` (distinct from disposable `feature.plugins.cache/<pluginId>` and never-auto-purged `feature.plugins.user_assets/<pluginId>`). Path containment is enforced against the package root, and individual skill or MCP failures degrade locally without invalidating sibling components.
- **Multi-harness ingestion, rich metadata enrichment, and MCP normalization**:
  - Primary manifest detection checks (1) root `plugin.json` (`agent-plugins.org` v1.0.0), falling back to (2) `.codex-plugin/plugin.json`, `.antigravity-plugin/plugin.json`, `.claude-plugin/plugin.json`, `.cursor-plugin/plugin.json`, or `.workbuddy-plugin/plugin.json`, and (3) legacy root `manifest.json` (when no `plugin.json` exists) for existing `.miniapp` packages.
  - When a portable `plugin.json` omits UI presentation fields (`displayName`, `logo`, `category`, `defaultPrompt`, `privacyPolicyURL`, `termsOfServiceURL`), the loader enriches them from `extensions["com.cherryai.studio"]` first and then from sibling harness manifests already present in the package (such as `.codex-plugin/plugin.json`'s `interface`, `.antigravity-plugin/plugin.json`'s `displayName`/`logo`/`suggestedPrompts`, `.cursor-plugin/plugin.json`'s `logo`, or `.claude-plugin/plugin.json`'s `privacyPolicyUrl`), plus optional marketplace catalog metadata when installed from a registry. Unsupported client-private hooks/LSP are reported and skipped.
  - MCP discovery takes the first matching file in priority order to prevent duplicate registrations: `mcp.json` (`streamable-http` / `stdio` / `sse`), `.mcp.json` (normalizing `"http"` to `streamableHttp` and inferring transport when omitted), and `mcp_config.json` (normalizing `serverUrl` to `streamableHttp`).
- **Deferred MiniApp migration**: MiniApps remain frontend views running in isolated Electron `<webview>` partitions (they do not move into backend `@cherrystudio/sandbox` processes). Migrating `.miniapp` packaging from standalone root `manifest.json` into a single `plugin.json` (`extensions["com.cherryai.studio"].views`) is deferred; the legacy root `manifest.json` compatibility branch will continue preserving installed MiniApp identities, storage, and granted leaf permissions.

### 5. Execution, sandboxing and Electron IPC

Trusted built-in implementations may execute in-process. Trust comes from host-controlled distribution policy, never a manifest boolean. Execution cost scales by policy tier (`O(k)` OS processes, typically `k = 1` for ordinary usage) instead of spawning one OS process per installed plugin (`O(n)`):

| Tier / Bucket | Process overhead | Isolation boundary | Applicable contributions |
|---|---|---|---|
| Declarative (pure data) | 0 processes, 0 workers, 0 webviews | Static schema validation only; executes no code | Pure-data LLM/WebSearch provider catalogs and endpoint dialects, themes and icon packs, locale packs, Skills (`SKILL.md`), static prompt/rule/assistant/Agent definitions, declarative remote MCP configs, keymap/preset packs |
| Bucket 0 (trusted built-in) | 0 extra processes (Main / Renderer in-process) | Host-controlled distribution trust | First-party built-in React slots, built-in providers, built-in Pi Durable extensions |
| Frontend view host (isolated UI) | 0 backend processes (per-plugin `<webview>` partition) | Electron `<webview>` partition, opaque origin, three-layer network denial and `webContents.id` authentication | Standalone MiniApps, MCP Apps, third-party inline/panel/page/file-viewer custom UI |
| Bucket 1 (shared sandboxed JS Extension Host) | `O(1)`: 1 `@cherrystudio/sandbox` process + per-active-plugin `worker_threads` (0 when idle) | OS sandbox (`network: 'deny'`, `write: []`, read-only `pluginsRoot`) + trusted `ExtHostSupervisor` thread + per-plugin V8 Isolate `Worker` (`MessagePort` identity stamping and `resourceLimits`) | Ordinary third-party JS plugins: brokered-HTTP providers (LLM/OCR/Memory/WebSearch), Agent tools, async policy hooks, Local Agent CLI protocol parsers |
| Bucket 2..k (dedicated sandboxed process) | `O(k)`: 1 `@cherrystudio/sandbox` process per distinct OS policy | Dedicated OS sandbox instance (`@microsoft/mxc-sdk@1.1.0`: macOS Seatbelt, Windows 11 24H2+ ProcessContainer, Linux Bubblewrap) | Non-JS executables (Python or native binaries), OS-level filesystem grants (such as workspace directories), `network: { mode: 'proxy', targets }`, or explicit `isolation: 'dedicated'` |

Declarative pure-data packages execute no code and remain usable even when OS sandboxing is unavailable on a host. Third-party backend hosts launch JavaScript via the bundled Electron executable (`ELECTRON_RUN_AS_NODE=1`) with host-shipped guest code unpacked outside ASAR; Python or native binaries use the same `SandboxManager` stdio JSON-RPC protocol in Bucket 2..k. Unsupported platforms or missing host prerequisites fail closed with explicit diagnostics for executable third-party backend plugins and never fall back to in-process execution.

Inside Bucket 1, a trusted `ExtHostSupervisor` main thread owns the single multiplexed stdio JSON-RPC channel to Main (using VS Code-style `ProxyIdentifier` logical routing) and spawns one `worker_threads.Worker` per active plugin with its own private `MessagePort`. The supervisor stamps the verified `pluginId` and `generation` onto every outbound RPC frame so one plugin cannot spoof another plugin's identity over the shared stdio pipe. Each `Worker` gets an isolated V8 heap, event loop, stripped module loader and `resourceLimits.maxOldGenerationSizeMb` (the parent sandbox launch must not set a global `--max-old-space-size` flag that overrides worker limits), so a CPU loop, leak or OOM terminates only that plugin's `Worker` without taking down sibling plugins. `worker_threads` is an intra-host fault, heap and identity boundary, not a kernel boundary against V8 zero-day exploits; `@cherrystudio/sandbox` enforces the OS kernel boundary against the host, and high-privilege or incompatible-policy plugins isolate into Bucket 2..k. When no plugins in Bucket 1 remain active, Bucket 1 itself can idle-evict to zero resident sandbox processes.

Dual-end plugins may ship `client`, `server` and `shared` schema entries in one package (inspired by Paseo), but `ViewInstance` and backend `PluginInstance` never connect directly; Main mediates every call while checking `webContents.id`, `instanceId`, `pluginId`, `ownerId` and `generation`.

Filesystem grants use disjoint roots so Windows BaseContainer (which rejects `denyRead`/`denyWrite` overrides) stays supported: Bucket 1 mounts only Electron runtime files, the host supervisor bundle and the immutable `pluginsRoot` read-only, with `write: []` (avoiding macOS writable-directory Unix socket exposure). Because all private plugin storage, user data and credentials live in Main behind authenticated RPC rather than under `pluginsRoot`, newly installed plugins become loadable by Bucket 1 without restarting the shared sandbox or exposing sibling private state. Explicit scratch or workspace filesystem grants belong exclusively in Bucket 2..k. Large inputs (such as OCR files) cross the boundary as scoped read-only paths or host-staged handles rather than base64 JSON-RPC parameters.

Manifest-declared network access separates target sources from transport modes:

- **Target sources**: static public `hosts` (exact hostnames, no wildcards, reviewed at install and diffed on update); dynamic `connectionEndpoints` (resolved per call from the user-configured `Connection` `baseUrl`, preventing providers from requesting wildcard internet access); explicit local loopback targets (denied by default, allowed only via explicit user connection configuration or exact port grant, and never exposing Cherry's own loopback services such as MCP OAuth callbacks or trace bridges).
- **Default `brokered` mode**: the sandbox runs with `network: { mode: 'deny' }` across macOS, Windows and Linux; outbound HTTP and streaming requests traverse host RPC (`host.network.fetch` / `host.network.stream`, optionally wired to guest `globalThis.fetch`). Main enforces manifest/connection allowlists, Cherry's `ProxyService`, SSRF private-IP filtering (preserving `198.18.0.0/15` for fake-IP proxies), forbidden-header stripping, `credentials: 'omit'`, redirect blocking and host-side `Connection` credential injection so third-party code never touches raw API keys.
- **Opt-in `proxy` mode**: reserved for native/Python SDKs that cannot replace `fetch`, using per-instance loopback proxy allowlists in Bucket 2..k via `packages/sandbox`. It cannot hide raw credentials and fails explicitly on platforms where proxy mode is unavailable.

The SDK hides Electron transport, not capability differences. Dual-end plugins export separate `./contract` (optional pure SPI types and `ProviderToken`s for cross-plugin consumption), `./shared` (pure types and `@orpc/contract` route contracts), `./server` (`defineServerPlugin({ id, setup(ctx) })` running in Main or sandbox), and `./ui` (`defineUiPlugin({ id, setup(ctx) })` running in Renderer) entries with zero cross-runtime imports. Inter-process communication reuses Cherry's existing `IpcApi` (no new raw Electron IPC channels, no `src/preload/ipc.ts` edits, and no per-domain host IPC tables) through the generic plugin RPC funnel (`plugin.rpc.call`, `plugin.rpc.cancel`, `plugin.event`) backing an oRPC `IpcApiLink` / `RPCHandler` routed by `PluginRegistryService` / `PluginHostService` to plugin-registered oRPC contract handlers (with `import type` Proxy clients in Renderer so zero Zod runtime enters Renderer bundles), while renderer-to-host API calls use the separate domain-agnostic Host API funnel (`plugin.host.call`, `plugin.host.cancel`, `plugin.host.progress`) sharing the same Main domain routers and oRPC validation as local server plugins. Public calls are asynchronous, pass validated values or scoped handles, share cancellation/structured errors/streaming (`eventIterator` / `AsyncIterable`) across local and sandboxed hosts, and never expose raw `ipcRenderer` or unrestricted `IpcApi`. Direct plugin-to-plugin implementation imports remain forbidden; cross-plugin collaboration flows solely through host-mediated `ProviderToken` lookup (`ctx.getProviders(token)`), degrading gracefully when an optional provider plugin is disabled.

Activation is lazy: static manifest `contributes` render UI entries without spawning processes or workers, and a plugin `Worker` (or dedicated Bucket 2..k sandbox) starts only on a matching `activationEvent` (inspired by VS Code). Activation publishes contributions only after required initialization succeeds; failure rolls back acquired resources. Updates and configuration changes drain active streams via a bounded retirement window (`retireWait`, inspired by Magpie) while routing new requests to the new generation; security revocation takes priority over draining and terminates the old `Worker` or sandbox immediately. Repeated crashes trigger per-plugin circuit-breaking with visible fault state instead of restart loops. Background work is explicit, not an accidental consequence of closing the last window.

#### Plugin lifecycle states and data retention

Separate **installation state** (persisted by the host) from **runtime instance state** (per active `generation` when enabled):

- **Installation states**: `installed-enabled` (default for built-ins; entered after install validation and consent for external plugins), `installed-disabled` (supported for both built-ins and external plugins; built-ins cannot be uninstalled), `updating` (stage new package, diff permissions/hosts, atomically switch revision, retain one rollback snapshot), and `uninstalling` → `uninstalled` (external plugins only).
- **Runtime states** (when `installed-enabled`): `dormant` (static declarations loaded, zero workers/sandboxes) → `activating` (`setup(ctx)`, rolling back on failure to `faulted`) → `active` (owned registrations attached to host `DisposableStore`) → `draining` (`retireWait` for updates/reloads) or `faulted` (circuit-breaker with manual retry) → `disposed`.

Data retention on **Disable**, **Clear Data**, and **Uninstall** is governed strictly by data ownership (aligned with [MiniApp packaging](../../../../docs/dev/references/mini-app/packaging.md) and [MiniAppRuntimeService](../../../../src/main/features/miniApp/runtime/MiniAppRuntimeService.ts)):

| Data category | Examples | Disable | Clear Data | Uninstall (external only) |
| --- | --- | --- | --- | --- |
| User external assets & core host records | Git repositories, worktree directories, branches/commits, Agent sessions/messages, exported files | **Always keep** | **Always keep** | **Always keep** (uninstalling a plugin never deletes user code, worktrees, or chat history) |
| Host domain satellite configs (Tier 1 tables) | `vcs_worktree_binding` (session worktree + `targetBranch`), `code_hosting_account` (login credentials/connections) | **Keep** (re-enabling restores state without re-binding or re-signing in) | Explicit domain actions only (e.g., Sign Out / Remove Worktree), not wiped by generic cache clear | **Revoke and delete plugin credentials/grants immediately**; preserve historical session workspace paths read-only so existing sessions stay valid |
| Plugin private storage & caches (Tier 2 & Tier 3) | `plugin_kv`, `plugin_entity_state`, private `storage`/`file` dirs, `<webview>` partition/cookies, plugin `Cache` (`TurnVcsSnapshot`, `ChangeReviewState`, PR cache), activity logs | **Keep** (pause reads and UI rendering) | **Purge all** (package and grants remain) | **Purge all by default** alongside package files, installation record, and grants (users who want to keep data temporarily should **Disable** rather than Uninstall) |
| Runtime registrations & grants | UI slots, hooks, context keys, commands, Worker/sandbox processes, `CapabilityGrant` | **Dispose runtime immediately**; keep grants | Keep grants; rebuild runtime on demand | **Revoke all grants and terminate runtime immediately** |

Uninstall executes in a strict anti-zombie-write sequence: **Quiesce** (reject new calls and bump `generation` fence so late in-flight async writes cannot resurrect data after deletion) → terminate instance/process (`DisposableStore` + graceful stop / timeout kill) → revoke grants and plugin credentials → purge `plugin_kv`, `plugin_entity_state`, private files, `<webview>` partition, caches, and activity logs → remove package directory and installation record.

The core `packages/sandbox` foundation upgrades (`stdio` RPC decoupled from `outputBytes`, bounded pre-buffer framing and configurable `RpcLimits`, `notify`/`on`, credit-backpressured streaming, `sandbox.hello`/`sandbox.ready` handshake, `sandbox.shutdown` honoring `stopGraceMs`, structured `RpcError` carrying `outcome`, and `SandboxService.createNodeSpec` without global `--max-old-space-size`) have landed in [sandbox plugin-host foundation](../../implemented/architecture/2026-12-02-sandbox-plugin-host-foundation.md). Before Unit B ships, `PluginHostService` still needs the Bucket 1 `ExtHostSupervisor` multiplexing layer (`pluginId`, `generation`, channel ID) and per-plugin `worker_threads` lifecycle on top of this transport.

### 6. Host business capability exposure (Capability Broker)

Exposing Cherry's own business capabilities for plugins to call uses the **Host Capability Broker / Transport-Agnostic Facade** pattern with **IoC handler registration** rather than ambient authority. Domain services (`AiService`, `KnowledgeService`, `WebSearchService`, `OcrInferenceService`, `AgentSessionRuntimeService`) register thin adapters into the shared `CapabilityRouter` instead of handing raw service instances or database handles to plugins. One handler implementation, one schema and one gate entry serve first-party in-process plugins (Bucket 0), third-party frontend views (`<webview>`) and third-party backend sandboxes (Bucket 1 and Bucket 2..k).

Generalizing MiniApp's [bridge](../../../../src/main/features/miniApp/runtime/bridge.ts) and single-source `MINI_APP_METHODS` table, every outbound plugin-to-host capability call passes a five-step **Capability Gate**:

1. **Host-bound caller authentication**: identity is derived strictly by the host (`webContents.id` for `<webview>`, `ExtHostSupervisor` `MessagePort`-stamped `pluginId` + `generation` for Bucket 1, or `SandboxManager` `instanceId` + `ownerId` for Bucket 2..k), never trusted from request payloads.
2. **Static declaration and leaf-grant verification**: methods classify into `grant` (declarable, revocable leaves), `sibling` (introspection riding on any granted leaf in the same namespace) or `none` (environment reads and self-cancellation); manifest wildcards expand at consent time and are never stored.
3. **Resource scope narrowing**: calls operate on scoped handles (such as a bound `sessionId`, an explicitly authorized `knowledgeBaseId`, or the plugin's private storage namespace) rather than unrestricted tables.
4. **Quota, rate limit and `CallLease` generation fencing**: enforce concurrency, size, visibility budgets (for views) and monotonic generation checks so quiesced or revoked plugins cannot complete late writes.
5. **Sanitized structured errors and activity auditing**: return structured errors using known framework error codes (plus open domain error codes matching [IpcError](../../../../src/shared/ipc/errors/IpcError.ts), stripping host stack traces and paths from internal errors) and record bounded metadata in the activity log.

Cherry exposes business capabilities in three progressive tiers:

| Tier | Namespaces | Representative operations | Scope and enforcement |
|---|---|---|---|
| Tier 1: Foundation platform (seeded by MiniApp) | `app.*`, `storage.*`, `file.*`, `network.*`, `notification.*`, `clipboard.*` | Host info/locale/grants, plugin-private KV, plugin-private files and dialog export, brokered HTTP/streaming, notifications, clipboard | `storage`/`file` isolated per plugin; `network` bound to manifest `hosts` + `connectionEndpoints`; `clipboard` requires foreground focus |
| Tier 2: Cherry AI and product capabilities | `ai.*`, `search.*`, `ocr.*`, `knowledge.*`, `memory.*`, `ui.*` | User-configured model chat/embeddings (`ai.chat` exists), unified Web Search/OCR, Knowledge Base retrieval, scoped memory read/write, host-rendered dialogs/notifications/QuickPick | Reuses Cherry's configured providers, billing and usage attribution without exposing raw API keys; `knowledge.*` and `memory.*` require explicit per-resource ID grants; `ui.*` is declarative host UI with no DOM access |
| Tier 3: Context-scoped sensitive capabilities | `session.*`, `workspace.*`, `mcp.*` | Read-only bound session summary/selection, user-confirmed draft/artifact insertion, mediated invocation of authorized MCP tools | Injected only into views or tools explicitly bound to a session or Workspace; read-only by default, with user confirmation required for writes or external side effects |

Explicitly forbidden for third-party plugins: raw `DbService`, unrestricted `DataApi`/`IpcApi`/`ipcRenderer`, cross-plugin storage or global session history scans, raw API keys (without an explicit raw-credential grant), bypassing Agent tool approvals, mutating security preferences, or calling Cherry's internal loopback endpoints.

### 7. Agent execution and extension points

Pi Durable owns the built-in loop and durable execution. File-declared Agents (inspired by Eve) map directory conventions onto existing Cherry modules: `instructions.md` and `skills/` compile into prompt/skill bindings statically without executing code; `subagents/` compile into nested Pi Durable definitions; `schedules/` bind to `SchedulerService`; `channels/` bind to `ChannelManager`; `memory/` binds to user-owned Memory connections; custom `tools/` or dynamic TypeScript hooks execute inside `@cherrystudio/sandbox`. Credentials and user settings belong to connections or instances, not distributable Agent files.

Local Agent adapters own discovery, launch configuration, native protocol handling, input acknowledgements, approvals, cancellation and available resume behavior for Pi CLI, Claude Code, Codex and other external engines. Native structured protocols are preferred to terminal-text parsing. A common transcript does not imply identical input or recovery semantics. External engines retain their native loop; they are not automatically wrapped in Pi Durable. For third-party CLI adapters, protocol parsing and tool-result normalization run inside `@cherrystudio/sandbox` with `network: 'deny'`, while spawning the external CLI binary on a user workspace remains a host-mediated privileged operation with explicit user consent.

An adapter package may also provide structured tool-result conversion and preview contributions. Parsing and presentation remain separate: parsing produces validated facts with native identity; presentation consumes those facts. Preserve versioned namespaced details when the common model cannot express a native feature, with a generic fallback when its preview is absent.

Skills, MCP configuration, hooks and native plugin bundles are composable contributions. Static bundle layouts (`plugin.json` with `skills/`, `agents/`, `rules/`, `mcp_config.json`, `hooks.json`, inspired by Antigravity) allow inspection without code execution, install-time namespacing (`<plugin-id>`) and strict offline validation. Native loading delegates to the selected CLI; portable import converts only verified semantics and reports converted, configuration-required, native-only or unsupported components. Hook names alone do not establish compatibility.

Pi Durable extensions are the deep built-in extension API. Synchronous transactional folds stay in-process inside Pi Durable; third-party sandboxed plugins attach through a host proxy extension exposing only serializable asynchronous boundaries (tools, turn/request/tool policy hooks, slash commands). Policy hooks return immutable decisions (`allow`, `deny`, `modify`) rather than mutating shared JS objects in place (adapting OpenCode's hook model for cross-process RPC), and never run synchronously per streamed token across stdio. Separate observational hooks, ordered transformations and policy decisions. Observation failures may be isolated; a required policy decision cannot silently allow execution on timeout. Hooks cannot elevate user authority.

Durable work records the definition revision and relevant plugin digests. Recovery must retain that code or use an explicit migration. External effects need idempotency keys, recorded outcomes or an unresolved-result state (backed by RPC `outcome` facts and Pi Durable replay-safety annotations); a restart never proves that an effect did not occur.

### 8. Provider contracts

The host defines distinct operations for models, memory, OCR, search and agents. Installation, configuration and diagnostics can be shared. Avoid an untyped `execute(kind, payload)`. [Domain plugins](../../implemented/feature/2026-12-03-git-github-plugins.md) define VCS and code hosting collaboration without extending the host provider enum per plugin.

Keep provider definitions separate from user connections and per-request choices. Declarative catalogs can reuse existing protocols without executable code. Authentication supports an explicit `auth` extension point (inspired by OpenCode and VS Code `AuthenticationProvider`) alongside host-owned credential references and brokered credential injection; plugins requiring raw credentials must request that capability explicitly. Plugin replacement must not overwrite user connection configuration.

### 9. Package, SDK API surface, versioning and publication

Runtime restrictions and domain ownership are independent. The table describes the target design. Plugins can only depend on exported paths.

Six API invariants hold identically across local and sandboxed hosts: all public calls are async and pass serializable DTOs or scoped handles; `AbortSignal` and `AsyncIterable` (`eventIterator`) are first-class; `CallContext` carries only host-verified per-call control metadata (`signal`, `pluginId`, `generation`, optional `requestId`/`idempotencyKey`) while business targets (`sessionId`, `workspacePath`, `repoKey`) stay explicit in typed inputs rather than ambient globals; errors follow Cherry's open `IpcErrorCode` pattern (known framework constants plus `| (string & {})` for domain errors, sanitized across process boundaries) with RPC `outcome`; hooks use domain-owned typed Hook Tokens whose execution mode (`observe`, `transform`, `collect`, `policy`) is encoded in the token type rather than a monolithic central event map; validation and schema exchange adopt Standard Schema (`StandardSchemaV1` / `StandardJSONSchemaV1`, matching oRPC and `@ai-sdk/provider-utils`) so plugins are not pinned to one Zod major version and zero Zod runtime enters Renderer bundles.

Authors write a typed `cherry.plugin.ts` (`defineManifest(...)`) rather than hand-editing raw JSON. The build CLI (`cherry-plugin build`) automatically derives implicit `activationEvents` from declared `contributes`, enforces `client`/`server`/`shared` import separation, emits an immutable static `manifest.json` into the archive root, and generates per-plugin literal types for declared command/setting/RPC IDs. At install and runtime, Cherry reads only the static `manifest.json` and never executes `cherry.plugin.ts`. A manifest declares identity, package version, host/API compatibility, platforms, static `contributes`, `activationEvents`, optional execution entrypoints, network declarations and requested permissions. Contribution kind and execution location are separate; a pure-data or page-only package starts no backend. The exact JSON schema and archive suffix remain open; examples must not be mistaken for a stable ABI.

Resolve declared entries relative to the validated package root. Reject escaping paths, symlink escapes, unsupported entries and incompatible required contracts before activation. Inspect metadata without importing code. Published artifacts are prebuilt, immutable and integrity-checked (zero client-side `npm install` or lifecycle scripts), accompanied by a `versions.json` map (inspired by Obsidian) mapping plugin versions to `minHostVersion` so older Cherry builds select the newest compatible release automatically. Publisher identity verification is separate from integrity verification and never grants in-process trust automatically.

Track package version, API compatibility, runtime-specific compatibility and plugin-data schema separately. SDK types alone do not establish runtime compatibility. Pin installed artifacts and native runtime requirements. Updates stage and validate a candidate, compare permissions and network hosts, quiesce or drain affected instances and atomically switch the selected revision. Persist update intent (reusing MiniApp's journal pattern) so crash recovery chooses a coherent version. Code rollback cannot reverse an incompatible data migration; retain old code needed by active durable tasks and define data recovery before activation.

#### Proposed SDK API shapes (draft, non-frozen)

The host supplies clients. Every third-party call still requires authorization. An SDK import grants no permissions.

| Subpath | Runtime target | Exports |
|---|---|---|
| `@cherrystudio/plugin-sdk` | All runtimes (`shared/`, no Node or React) | Public types, open `PluginErrorCode` + `PluginError`, `RpcOutcome`, `Disposable`/`DisposableStore`, `@standard-schema/spec` helpers |
| `@cherrystudio/plugin-sdk/server` | Bucket 0, Bucket 1 `Worker`, Bucket 2..k sandbox | `defineServerPlugin`, `ServerPluginContext`, `CallContext`, typed Hook Token factories (`define*Hook`), oRPC router registration, host capability clients |
| `@cherrystudio/plugin-sdk/server/session` | Same as `/server` | Session lifecycle Hook Tokens (`sessionBeforeCreateHook`, `sessionCreatedHook`) |
| `@cherrystudio/plugin-sdk/server/provider` | Same as `/server` | `llm`, `memory`, `ocr`, `web-search`, `local-agent` SPIs, `ProviderAuthHook` |
| `@cherrystudio/plugin-sdk/api` | Activation-scoped clients and types independent of React bindings | Agent, Workspace and Files commands in the [client design](../../implemented/architecture/2026-12-17-agent-plugin-client.md) |
| `@cherrystudio/plugin-sdk/server/agent` | Same as `/server` | `AgentToolDefinition`, domain Hook Tokens (`agentTurnBeforeHook`, `agentTurnAfterHook`, `agentContextProviderHook`, policy hooks), `PolicyHookDecision`, slash commands |
| `@cherrystudio/plugin-sdk/server/agent/acp` | Same as `/server` | Official ACP protocol adapter helper |
| `@cherrystudio/plugin-sdk/server/usage` | Same as `/server` | `UsageSourceDefinition` for account quota and billing windows |
| `@cherrystudio/plugin-sdk/view` | Isolated `<webview>` | Backward-compatible `window.cherry`, `slot` context and `plugin.rpc` |
| `@cherrystudio/plugin-sdk/ui` | Repo-internal Bucket 0 UI plugins (`plugins/*`, not published externally) | `defineUiPlugin`, `UiPluginContext`, multi-shape `SlotRegistry`, `SettingsContribution`, `PluginUiHostProvider`, host UI/oRPC/ContextKey hooks, and `@cherrystudio/ui` bindings |

Core types, per-call context, Hook Tokens, and backend entry (`@cherrystudio/plugin-sdk` and `/server`; Phase 1 built-in plugins use the core lifecycle/RPC/Hook/Provider surface, while brokered `storage`/`file`/`network`/`ai`/`knowledge` clients roll out in Phase 2+ for sandboxed plugins):

```typescript
export const PluginErrorCode = {
  PERMISSION_DENIED: 'PERMISSION_DENIED',
  INVALID_ARGUMENT: 'INVALID_ARGUMENT',
  NOT_FOUND: 'NOT_FOUND',
  CONFLICT: 'CONFLICT',
  QUOTA_EXCEEDED: 'QUOTA_EXCEEDED',
  RATE_LIMITED: 'RATE_LIMITED',
  UNAVAILABLE: 'UNAVAILABLE',
  CANCELLED: 'CANCELLED',
  TIMEOUT: 'TIMEOUT',
  INTERNAL: 'INTERNAL'
} as const

// Aligned with IpcErrorCode: known framework constants + open domain error codes
export type PluginErrorCode = (typeof PluginErrorCode)[keyof typeof PluginErrorCode] | (string & {})

export type RpcOutcome = 'not-dispatched' | 'unknown' | 'response-received'

export interface PluginError extends Error {
  readonly code: PluginErrorCode
  readonly outcome?: RpcOutcome
  readonly data?: unknown
}

export interface Disposable {
  dispose(): void
}

export interface CallOptions {
  readonly signal?: AbortSignal
  readonly timeoutMs?: number
}

// Host-verified per-call control metadata only (business targets stay in typed inputs)
export interface CallContext {
  readonly signal: AbortSignal
  readonly pluginId: string
  readonly generation: number
  readonly requestId?: string
  readonly idempotencyKey?: string
}

export type HookMode = 'observe' | 'transform' | 'collect' | 'policy'

export interface HookToken<TInput, TOutput, TMode extends HookMode = HookMode> {
  readonly id: string
  readonly mode: TMode
  readonly __types?: { readonly input: TInput; readonly output: TOutput }
}

export declare function defineObserverHook<TInput>(id: string): HookToken<TInput, void, 'observe'>
export declare function defineTransformHook<TInput, TOutput>(id: string): HookToken<TInput, TOutput | void, 'transform'>
export declare function defineCollectorHook<TInput, TItem>(id: string): HookToken<TInput, TItem | null, 'collect'>
export declare function definePolicyHook<TInput, TPatch = Record<string, unknown>>(
  id: string
): HookToken<TInput, PolicyHookDecision<TPatch>, 'policy'>

export interface ServerPluginContext {
  readonly pluginId: string
  readonly version: string
  readonly logger: ServerPluginLogger
  readonly memoryCache: PluginCacheHandle
  readonly persistCache: PluginCacheHandle
  readonly events: {
    emit<TPayload>(event: string, payload: TPayload, target?: { sessionId?: string }): void
  }
  readonly hooks: {
    tap<TInput, TOutput, TMode extends HookMode>(
      token: HookToken<TInput, TOutput, TMode>,
      handler: (input: TInput, ctx: CallContext) => Promise<TOutput>
    ): Disposable
  }
  // oRPC router mounted under pluginId over IpcApiLink (zero custom RPC framework)
  registerRpcRouter(router: AnyContractRouterImplementation): Disposable
  registerProvider<K extends ProviderKind>(kind: K, def: ProviderDefinitionMap[K]): Disposable
  registerUsageSource(providerId: string, source: UsageSourceDefinition): Disposable
  registerTool(def: AgentToolDefinition): Disposable
  registerCommand(id: string, handler: (ctx: CallContext) => Promise<void>): Disposable
  onDispose(cleanup: () => void | Promise<void>): Disposable
}

export declare function defineServerPlugin(spec: {
  readonly id: string
  setup(ctx: ServerPluginContext): void | (() => void | Promise<void>) | Promise<void | (() => void | Promise<void>)>
}): ServerPluginModule
```

Domain Hook Tokens, Provider/Agent contracts, and UI / isolated View contracts (`/server/session`, `/server/agent`, `/ui`, and `/view`):

```typescript
export type ProviderKind = 'llm' | 'memory' | 'ocr' | 'web-search' | 'local-agent'

export interface ProviderAuthHook {
  readonly methods: readonly ('api-key' | 'oauth' | 'custom')[]
  resolveHeaders?(input: { connectionId: string }, ctx: CallContext): Promise<Readonly<Record<string, string>>>
  refresh?(input: { connectionId: string }, ctx: CallContext): Promise<void>
}

export interface AgentToolDefinition<TInput = Record<string, unknown>> {
  readonly name: string
  readonly description: string
  // StandardSchemaV1 / StandardJSONSchemaV1 or explicit jsonSchema() (aligned with @ai-sdk/provider-utils)
  readonly inputSchema: StandardSchemaV1<unknown, TInput>
  readonly replaySafety: 'read-only' | 'idempotent' | 'unsafe'
  readonly visibility?: readonly ('model' | 'app')[]
  execute(input: TInput, ctx: CallContext): Promise<{
    text: string
    structured?: { kind: string; version: number; payload: unknown }
  }>
}

export type PolicyHookDecision<TPatch = Record<string, unknown>> =
  | undefined
  | { readonly action: 'allow' }
  | { readonly action: 'deny'; readonly reason: string }
  | { readonly action: 'modify'; readonly patch: TPatch; readonly reason?: string }

// Domain-owned Hook Tokens (defined in /server/session and /server/agent, never in a global map)
export const sessionBeforeCreateHook = defineTransformHook<
  { workspacePath: string; options: Readonly<Record<string, unknown>> },
  { workspacePath?: string; metadata?: Record<string, unknown> }
>('session.create.before')

export const agentContextProviderHook = defineCollectorHook<
  { sessionId: string; workspacePath: string },
  { id: string; content: string; priority?: number }
>('agent.context.provide')

// Renderer entry (@cherrystudio/plugin-sdk/ui, internal Bucket 0 only)
export declare function defineUiPlugin(spec: {
  readonly id: string
  setup(ctx: UiPluginContext): void
}): UiPluginModule

export interface CherryViewApi {
  readonly slot: {
    getContext<T = unknown>(): Promise<{
      placement: 'inline' | 'panel' | 'page' | 'file-preview'
      kind: string
      version: number
      payload: T
      theme: 'light' | 'dark'
      locale: string
    }>
    onContextChange<T = unknown>(listener: (next: { kind: string; version: number; payload: T }) => void): Disposable
    requestResize(heightPx: number): void
  }
  readonly plugin: {
    rpc: {
      call<I, O>(method: string, input: I, opts?: CallOptions): Promise<O>
      stream<I, O>(method: string, input: I, opts?: CallOptions): AsyncIterable<O>
    }
  }
}
```

Example build-emitted static `manifest.json` (generated from `cherry.plugin.ts` with implicit `activationEvents`; pure-data packages omit `entries`) and `versions.json`:

```json
{
  "id": "com.example.tavily",
  "name": { "en": "Tavily Search", "zh": "Tavily 搜索" },
  "description": { "en": "Web search provider and result preview.", "zh": "网页搜索提供商与结果预览。" },
  "version": "1.2.0",
  "minHostVersion": "2.1.0",
  "apiVersion": 1,
  "platforms": ["desktop", "mobile"],
  "isolation": "shared",
  "entries": {
    "server": "dist/server.mjs",
    "view": "dist/view/index.html"
  },
  "activationEvents": [
    "onProvider:com.example.tavily.search",
    "onToolPreview:web_search:1"
  ],
  "contributes": {
    "providers": [{ "id": "com.example.tavily.search", "kind": "web-search", "name": "Tavily" }],
    "toolPreviews": [{ "kind": "web_search", "version": 1, "placement": "inline", "entry": "dist/view/index.html" }],
    "settingsSchema": {
      "type": "object",
      "properties": { "searchDepth": { "type": "string", "enum": ["basic", "advanced"], "default": "basic" } }
    }
  },
  "permissions": ["network.fetch", "storage.get", "storage.set"],
  "optionalPermissions": ["ui.notify"],
  "network": {
    "mode": "brokered",
    "hosts": ["api.tavily.com"],
    "connectionEndpoints": ["provider:com.example.tavily.search"]
  }
}
```

```json
{
  "1.2.0": "2.1.0",
  "1.1.0": "2.0.0"
}
```

### 10. Delivery and verification order

| Unit | Concrete scope | Verification boundary |
|---|---|---|
| A | One tool-preview domain with explicit model, slot owner and built-in contribution | Same user-visible results before/after; disable/fallback and dependency checks |
| B | Same provider contract and shared `CapabilityRouter` through local and `@cherrystudio/sandbox` hosts | Identical data/error/cancel/stream semantics; real IPC, Capability Gate, network broker and process-failure checks |
| C | Packaged MiniApp and MCP App in the shared view model | Existing data/grants preserved; actual Electron focus, navigation and teardown |
| D | File-declared Pi Durable Agent and one Local Agent CLI adapter | Native identity, input, stream, approval and restart evidence |
| E | Versioned installation and updates | Packaged artifact, permission/host diffs, failed activation and crash recovery |

Each unit ends with evidence before the next expands scope. Do not migrate every UI feature or introduce a marketplace first. Prerequisite engineering before Unit A and public host-rendered UI/theme plugins covers hardening `@cherrystudio/ui` behavioral/layout contracts (removing ad-hoc renderer overrides on dialogs, overlays, buttons and composites) and landing the thin `@cherrystudio/plugin-sdk/ui` slot contract. For Unit B, the `packages/sandbox` RPC/lease/proxy upgrades and headless `SandboxService` split have landed (`#26176`, `#26177`); remaining prerequisite work before shipping Unit B is implementing Bucket 1 `ExtHostSupervisor` multiplexing and benchmarking `1 shared sandbox + N worker_threads` against the measured 64.6 MiB single-sandbox baseline. The implementation Spec must also finalize first public slot IDs, exact wire/schema versions, native dependency packaging and data migration strategy before shipping affected units. This document does not authorize or claim completed implementation.

### 11. Evidence and reference decisions

Source inspection in this discussion is synced through Cherry `5f5de7552992` (including landed `#26176` and `#26177`). Existing anchors include [sandbox plugin-host foundation](../../implemented/architecture/2026-12-02-sandbox-plugin-host-foundation.md), [Sandbox architecture](../../../../docs/sandbox/architecture.md), [SandboxManager](../../../../packages/sandbox/src/host/SandboxManager.ts), [Sandbox policy](../../../../packages/sandbox/src/backends/mxc/policy.ts), [Sandbox lease](../../../../packages/sandbox/src/backends/mxc/lease.ts), [Sandbox RPC peer](../../../../packages/sandbox/src/rpc/peer.ts), [SandboxService](../../../../src/main/services/SandboxService.ts), `SandboxDiagnosticsService`, [MiniApp bridge](../../../../src/main/features/miniApp/runtime/bridge.ts), [MiniApp network capability](../../../../src/main/features/miniApp/capabilities/network.ts), [MiniApp manifest](../../../../src/shared/types/miniAppManifest.ts), [DESIGN.md](../../../../DESIGN.md), [packages/ui components](../../../../packages/ui/src/components/index.ts), [Renderer Architecture](../../../../docs/dev/references/architecture/renderer.md), [CommandContextKeyProvider](../../../../src/renderer/components/command/CommandContextKeyProvider.tsx), [QuickPanel types](../../../../src/renderer/components/QuickPanel/types.ts), [runtime contracts](../../../../packages/agent-runtime/README.md), [Pi Durable integration](../../../../packages/agent-runtime-pi-durable/README.md) and [provider ownership](../../../../docs/dev/references/ai/provider-state-ownership.md). These establish reusable owners, not acceptance of the proposed system.

#### DeepSeek Harness (Cordis) evaluation

DeepSeek Harness builds almost the entire application out of `@deepseek-ai/cordis` plugins (`name`, `inject`, `apply`) inside a single microkernel context. Its core strength is hierarchical `scope` and `ctx.effect()` cascading side-effect disposal: when a plugin unloads, hot-reloads, or loses an `inject` dependency, Cordis automatically runs registered disposers in reverse order and tears down dependent child scopes and UI slots.

That architecture is highly flexible for a greenfield, single-trust microkernel, but it does not fit Cherry Studio as a whole system for four reasons:

1. **Single-heap trust boundary vs cross-process isolation**: Cordis `inject` and cascading `effect` chains assume plugins share live JavaScript object references inside one trusted heap. Cherry isolates untrusted third-party code behind `@cherrystudio/sandbox` (OS process + JSON-RPC) and `<webview>` (opaque origin + IPC), where live context objects and synchronous cascading disposers cannot cross boundaries.
2. **Cascading unload vs fault containment and authoritative domains**: In Cordis, losing or unloading an upstream plugin cascades teardown across every dependent plugin and scope. In Cherry, authoritative domains (SQLite, Pi Durable sessions, user connections, active streams) belong to long-lived `BaseService` owners; disabling, updating or crashing a plugin must stay contained behind host fallbacks, `retireWait` draining and `CallLease` generation fencing without tearing down unrelated sessions or core UI.
3. **Existing Electron application vs greenfield rewrite**: Cherry already runs 100+ services in `serviceRegistry.ts`, SQLite/DataApi/IpcApi and Pi Durable. Rebuilding core domains into "everything is a plugin" creates high migration churn without user benefit and blurs internal modules with stable public plugin APIs.
4. **Dynamic `inject` graphs vs static inspectable manifests**: Cherry needs static manifest inspection (`contributes`, `activationEvents`, permission and network-host diffs) before executing any third-party code, plus deterministic Electron `Phase`/`@DependsOn` startup and shutdown ordering.

Cherry extracts only the two DSH ideas that work cleanly inside its boundaries: **instance-local scoped disposal** (each `PluginInstance` or `ViewInstance` automatically cleans up its own registrations, subscriptions and child slots on deactivation, without cross-domain cascading teardown) and **React-free client observable models** decoupled from typed `SlotMap` UI containers with explicit fallbacks.

#### VS Code Extension Host evaluation

VS Code pools all local desktop extensions into a single Extension Host process (`LocalProcessExtensionHost`, migrated in modern Electron to `utilityProcess.fork` + `MessagePort`) so the ~30–50 MB baseline Node/V8 process overhead stays `O(1)` instead of `O(n)`. Over one multiplexed channel, symmetric `MainThread*` and `ExtHost*` actors communicate via `RPCProtocol` and typed `ProxyIdentifier` handles (`$`-prefixed async methods and `CancellationToken`), while `ExtHostExtensionService` drives lazy `activationEvents` and `NodeModuleRequireInterceptor` shims the `vscode` API.

Copying VS Code's Extension Host verbatim fails four Cherry requirements:

1. **`utilityProcess` is not an MXC OS sandbox**: VS Code extensions inherit full host OS privileges; Cherry must launch its shared JS host through `@cherrystudio/sandbox` (`ELECTRON_RUN_AS_NODE=1`) so Seatbelt/ProcessContainer/Bubblewrap confine the process.
2. **Shared V8 isolate allows RPC caller spoofing**: over one stdio pipe without intra-host separation, plugin A can forge `pluginId` for plugin B or inspect plugin B's in-memory payloads.
3. **Noisy-neighbor blast radius**: one plugin's synchronous loop or memory leak stalls or OOM-kills every peer extension (forcing VS Code to build Extension Bisect).
4. **OS permission union bloat**: OS filesystem grants and `network: 'proxy'` allowlists apply per OS process, so mixing high-privilege and ordinary plugins in one process silently widens grants for unrelated plugins.

Cherry keeps VS Code's `O(1)` multiplexed Extension Host economics (`ProxyIdentifier` routing, lazy `contributes`/`activationEvents`, `Disposable` subscriptions, API shimming and per-plugin telemetry) while fixing all four gaps through **Bucket 1** (one minimal-privilege `@cherrystudio/sandbox` process + trusted `ExtHostSupervisor` thread + per-plugin `worker_threads` V8 isolates with `MessagePort` identity stamping and `resourceLimits`) plus **Bucket 2..k** dedicated OS sandboxes for incompatible OS policies, and zero-process **Declarative** packages for pure data.

#### OpenCode evaluation

OpenCode (`anomalyco/opencode`) runs an HTTP/SSE server (Bun + Hono) with decoupled TUI/GUI clients. Its plugin architecture spans two generations: the classic hook function `(input: PluginInput) => Promise<Hooks | void>` receiving `{ client, project, worktree, directory, serverUrl, $ }` and returning `config`, `event`, `tool`, `tool.execute.before`/`after`, `chat.message`, `chat.params`, `permission.ask` and `auth`; and its newer multi-part direction exporting `.`, `./tui`, `./gui-experimental` and `./rpc` from one package while exposing a clean Promise SDK (`packages/plugin/src/promise/` and `Plugin.define({ id, setup(ctx) })`) separate from its internal Effect runtime.

Five OpenCode design choices fit Cherry well:

1. **Decoupling internal implementation frameworks from the public SDK**: keeping the public plugin API on standard TypeScript/`Promise`/`AbortSignal` (never leaking Cherry's `BaseService`, DI decorators, Drizzle or Pi Durable internals).
2. **Focused Agent loop hooks**: targeting high-value points (`tool`, `tool.execute.before`/`after`, `chat.params`, `event`) instead of exposing fragile internal state-machine hooks.
3. **Dedicated provider `auth` hook**: isolating OAuth/SSO login and token refresh from LLM inference protocols, aligning with Cherry's `ProviderDefinition` and `Connection` split.
4. **Ergonomic pre-configured host `client`**: giving plugins a typed domain client for host calls (adapted in Cherry to the scoped Capability Broker client).
5. **Single-package multi-part `exports`**: co-locating server, UI and shared `./rpc` contracts in one package.

Six OpenCode assumptions do not fit Cherry's desktop multi-plugin security model:

1. **Ambient authority with no OS sandbox**: passing `Bun.$`, real workspace paths and an unrestricted `OpencodeClient` directly to third-party code.
2. **Dynamic startup `bun install` of npm packages**: lacks immutable SHA-256 verification, risks arbitrary package lifecycle scripts and makes startup fragile offline.
3. **In-place mutation of shared hook objects**: mutating `output.args` or `params` directly cannot cross `@cherrystudio/sandbox` JSON-RPC and prevents auditing which plugin changed what.
4. **Approval-hook privilege escalation risk**: letting third-party code short-circuit `permission.ask` to `allow` bypasses user consent; Cherry policy hooks can only tighten or return immutable `allow`/`deny`/`modify` proposals and fail closed on timeout.
5. **In-process sequential `Plugin.trigger` without fault isolation**: a hung or crashing plugin stalls or crashes the core server; classic `Hooks` objects also lacked explicit disposal and generation draining.
6. **No declarative pure-data tier or lazy `activationEvents`**: executing module code at startup prevents zero-code inspection and breaks Bucket 1 lazy activation economics.

#### Paseo evaluation

Paseo (`getpaseo/paseo`) is an agentic development environment closely matching Cherry's multi-agent workspace shape. Each plugin ships a minimal `paseo-plugin.json` plus three strictly separated runtime boundaries enforced at compile time: `index.server.ts` (daemon Node subprocess with domain subpaths `server/provider`, `server/acp`, `server/usage` and `zod`), `index.client.tsx` (React Native UI running inside connected clients with `useRpc` over WebSocket subscriptions), and runtime-neutral `shared/` schemas. Both entries export a simple `contribute(ctx)` function returning a cleanup callback, with per-registration unsubscribe handles.

Five Paseo mechanisms translate cleanly to Cherry:

1. **Compile-time `client`/`server`/`shared` import enforcement**: rejecting server-to-UI or client-to-Node cross-imports during plugin build and offline validation rather than relying on documentation alone.
2. **Versioned, schema-validated timeline renderers (`addTimelineRenderer({ kind, version, schema, Component })`)**: decoupling server-emitted facts from keyed/versioned UI renderers with automatic host fallback on version mismatch or validation failure (directly matching Unit A tool previews).
3. **Domain-sliced server SDK subpaths (`server/acp`, `server/usage`)**: offering an official ACP adapter subpath can replace dozens of copy-pasted `agent-runtime-*-acp` packages, while usage-source contributions map naturally onto account quota tracking.
4. **Orthogonal `subject.operation.position` hook naming** (e.g., `agent.turn.before`, `workspace.create.after`): simplifies static permission mapping, ordering and discoverability.
5. **High-value agentic UI slot taxonomy**: sidebar rows, workspace/agent panels, composer pills/attachment sources and command-center actions inform Cherry's first public `SlotMap` IDs.

Four Paseo assumptions do not fit Cherry:

1. **Explicitly unsandboxed, fully trusted code**: backend subprocesses inherit full host OS privileges and warn users to audit every plugin source; Cherry requires `@cherrystudio/sandbox` plus the five-step Capability Gate.
2. **Third-party React components mounted directly inside the host UI tree**: leaves zero frontend isolation; Cherry restricts host React `SlotMap` components to Bucket 0 built-ins and routes third-party UI through host-rendered declarative slots or isolated `<webview>` views.
3. **One daemon subprocess per plugin (`O(n)` scaling)**: Cherry pools ordinary JS backends into `O(1)` Bucket 1 (`@cherrystudio/sandbox` + `worker_threads`) and reserves Bucket 2..k for incompatible OS policies.
4. **Minimal manifest without static `contributes`, `activationEvents`, leaf permissions or network declarations**: prevents zero-code UI rendering, install/update permission diffs and pure-data zero-process plugins.

#### Obsidian evaluation

Obsidian demonstrates how a consumer Electron desktop app scales to thousands of community plugins and themes through prebuilt zero-`npm`-install releases (`manifest.json`, `main.js`, optional `styles.css`), a `versions.json` host-compatibility map, three customization tiers (CSS snippets, zero-JS themes, executable plugins), instance-local `Component` parent-child cleanup (`onload`/`onunload`/`addChild`/`registerEvent`), domain-noun API grouping (`vault`, `fileManager`, `metadataCache`), host-brokered `requestUrl()` (bypassing CORS), `loadData()`/`saveData()`, uniform `PluginSettingTab` settings UX, `isDesktopOnly` platform gating and `MarkdownPostProcessor` code-block extensions.

Four Obsidian choices do not fit Cherry's cross-process security model:

1. **Unsandboxed Electron renderer execution**: community plugins inherit full user OS privileges; Cherry enforces `@cherrystudio/sandbox` (Bucket 1 / Bucket 2..k) and `<webview>` isolation.
2. **Direct host DOM manipulation and OOP inheritance (`containerEl`, `extends Plugin`)**: breaks on UI refactors, opens renderer-to-host escalation paths and cannot cross process boundaries; Cherry uses `defineServerPlugin`/`defineUiPlugin`, declarative `@cherrystudio/ui` controls and isolated `<webview>` views.
3. **Global ambient `this.app` and plaintext `data.json` secrets**: plugins store raw API keys inside visible vault directories; Cherry injects minimal host-verified `CallContext` per call (with business targets in typed inputs) and keeps secrets in Main-owned `Connection` records.
4. **Eager renderer startup without `activationEvents`**: slows startup and blocks the UI thread; Cherry uses static `contributes`, lazy `activationEvents` and Bucket 1 `worker_threads`.

| Reference | Inspected evidence and design consequence |
|---|---|
| [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/docs/subsystems/web-client.md) | Separate React-free client models, minimal slot registry in `@cherrystudio/plugin-sdk/ui` and renderer; reject adopting Cordis everything-as-plugin cascading teardown, creating a kitchen-sink `packages/ui-slots` package, or splitting all internal UI domains into 25+ `packages/ui-*` micro-packages. |
| [DSH model selector](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/client/ui-model-selection/src/client/index.ts) | Command and composer contributions share one session model directory. Use a concrete feature to prove shared state ownership. |
| [DSH Script Realm](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/client/script-realm-iframe/README.md) | Same-origin iframe preserves references and explicitly is not hostile-code isolation. Do not mistake module isolation for security. |
| [VS Code](https://code.visualstudio.com/api/extension-capabilities/overview) | Adopt `O(1)` shared Extension Host pooling, `ProxyIdentifier` multiplexing, static `contributes`, implicit lazy `activationEvents`, `Disposable` subscriptions, `AuthenticationProvider` separation and no workbench DOM access; harden with `@cherrystudio/sandbox` + `worker_threads` + Bucket 2..k instead of an unsandboxed single-isolate process. |
| [Obsidian](https://docs.obsidian.md/Plugins/Getting+started/Build+a+plugin) | Adopt prebuilt single-bundle releases, `versions.json` host-compatibility maps, zero-JS themes/data tiers, instance-local `Component` cleanup trees, domain-noun APIs, host-brokered HTTP (`requestUrl`) and keyed Markdown code-block preview slots; reject unsandboxed renderer execution, raw DOM access and plaintext `data.json` secrets. |
| [Paseo](https://github.com/getpaseo/paseo/blob/410151911271fedcbd386177ce2bca9e359daf44/public-docs/plugins/reference.md) | Adopt compile-time `client`/`server`/`shared` separation, `(kind, version, schema)` renderers, `server/agent/acp` and `server/usage` subpaths, `subject.operation.position` hook naming and Main-mediated typed RPC; reject unsandboxed `O(n)` subprocesses and direct third-party React host mounting. |
| [OpenCode](https://github.com/anomalyco/opencode/blob/544ff79bf1f8ce5ab4d35986f2eade0c6cc59796/packages/plugin/src/promise/plugin.ts) | Adopt Promise-only public SDK isolating internal frameworks, `Plugin.define({ setup(ctx) })` cleanup, focused tool hooks (adapted to immutable return decisions for RPC) and separate provider `auth` hooks; reject in-place object mutation and unsandboxed npm loading. |
| [Magpie](https://github.com/yetone/magpie/blob/31e09dc58831be1ba59b020d078f3cf071c968b5/docs/subsystems/plugin-runtime.md) | Adopt pure-JSON return-value request hooks (`onRequest` vs best-effort `onResponse`), `retireWait` graceful draining, host circuit-breaking, concurrency budgets and separate UI/backend grants; reject embedding an in-process third-party middleware JS engine. |
| [Antigravity MCP Apps](https://antigravity.google/docs/mcp-apps/) | Adopt convention bundle layout, install-time namespacing, offline strict validation, `ontoolresult`/`callServerTool` with `visibility: ['app']` UI-only tools and multi-placement MCP App views (`inline`, panel, `page`, file viewer); extend scope beyond Agent-only bundles to UI slots and providers. |
| [Eve](https://vercel.com/eve) | Adopt filesystem-first Agent directory conventions mapped onto Pi Durable, `SchedulerService`, `ChannelManager` and `@cherrystudio/sandbox`; reject running user `.ts` files unsandboxed in-process. |

External documentation was read during the 2026-12-02 design discussion. Repository references are pinned; live documentation can evolve. Single-sandbox `ELECTRON_RUN_AS_NODE=1` baseline measurements (warm cold-start 93.7–187.7 ms median, idle RSS 64.6 MiB median, 8 MiB streaming 175–466 MiB/s, graceful stop 21.0–82.0 ms) are recorded in [sandbox plugin-host foundation](../../implemented/architecture/2026-12-02-sandbox-plugin-host-foundation.md); multi-worker Bucket 1 (`1 shared sandbox + N worker_threads`) RSS benchmarks and plugin interoperability suites remain pending.

## Alternatives considered

- Add a global plugin manager around current feature imports: rejected because state and lifecycle remain coupled and built-ins bypass the public seam.
- Make every module a separately published plugin: rejected because a coherent internal boundary does not require independent distribution.
- Split every internal Cherry renderer domain into 25+ `packages/ui-*` workspace micro-packages (pure DSH client layout) or create a kitchen-sink `packages/ui-slots` combining Command/Menu/QuickPanel/Slots: rejected because micro-packages inflate workspace count and serial typecheck cost while a kitchen-sink `ui-slots` mixes unrelated subsystems already owned in `src/renderer/`; keep `packages/plugin-sdk` (with a thin `/ui` slot subpath) as the single contract package, isolate real built-in plugins in `plugins/*`, and organize core non-plugin domains under `src/renderer/features/<domain>/`.
- Rebuild Cherry around a Cordis-style everything-is-a-plugin microkernel with cross-service cascading side-effect disposal (DSH): rejected because single-heap reference sharing cannot cross OS/webview isolation boundaries, cascading teardown threatens authoritative domain state and unrelated sessions, and rewriting 100+ existing Electron services adds churn without user value.
- Spawn one dedicated OS sandbox process for every installed third-party plugin (`O(n)` process scaling): rejected because duplicating Node/V8 baselines scales desktop RAM linearly with plugin count; pool ordinary JS plugins in `O(1)` Bucket 1 (`@cherrystudio/sandbox` + per-plugin `worker_threads`) and reserve Bucket 2..k dedicated sandboxes for incompatible OS policies.
- Share one V8 isolate across all third-party plugins without intra-host separation (pure VS Code model): rejected because sibling plugins sharing one V8 heap and one stdio pipe can spoof `pluginId`, crash peers through CPU loops or OOM, and widen OS-level grants.
- Load third-party plugins via startup dynamic `npm`/`bun install` with ambient-authority in-process mutable hooks (OpenCode model): rejected because dynamic package installation breaks immutable integrity checks and offline startup, ambient shell/client handles defeat desktop isolation, and in-place hook mutation cannot cross sandbox RPC safely.
- Execute third-party plugins directly inside the Electron renderer with raw DOM access (Obsidian model) or mount `<webview>` instances for lightweight menu/dropdown/toolbar/QuickPanel actions: rejected because raw renderer execution breaks security isolation and `<webview>` per tiny control breaks memory, focus and keyboard navigation; combine host-rendered declarative/data-driven controls with isolated `<webview>` views only where rich custom rendering is needed.
- Use only declarative UI: insufficient for arbitrary pages and rich previews; combine host-rendered contributions with isolated views.
- Route every page through MCP: rejected because static packaged pages need no server; adapt MCP Apps as one view source.
- Expose the full Pi Durable object as the universal Agent API: rejected because CLI engines retain native semantics and synchronous SQLite folds cannot cross a sandbox unchanged.
- Treat separate Node processes as sandboxes: rejected because privileged host access remains available without enforced OS restrictions (`@cherrystudio/sandbox`).
- Require OS-level `network: { mode: 'proxy' }` as the sole network path for third-party plugins: rejected because although `packages/sandbox` now exempts `198.18.0.0/15` and supports optional `upstreamProxyUrl` on macOS, Windows and Linux remain fail-closed (`POLICY_UNSUPPORTED`) and `proxy` mode still cannot inject host-owned credentials without exposing raw keys; default to `network: 'deny'` plus host-brokered HTTP and keep `proxy` opt-in.

## Acceptance criteria

Verification owners below are module responsibilities, not assigned people. All criteria are pending; documentation checks do not satisfy runtime criteria.

- AC1 — One built-in tool preview can be removed or replaced through its declared contribution without modifying its UI container, and the host fallback remains usable (verification: renderer; owner: UI composition)
- AC2 — Two windows observing the same Agent session share authoritative facts without creating duplicate backend providers or cancelling work when one view closes (verification: Electron; owner: session and view hosts)
- AC3 — The same provider fixture produces equivalent values, errors, stream termination and cancellation through local and `@cherrystudio/sandbox` hosts, without shared mutable object dependencies (verification: unit and Electron; owner: execution hosts)
- AC4 — An untrusted artifact cannot read undeclared files, access other plugin state, use denied network routes or impersonate a caller; unsupported platforms refuse the isolation mode (verification: packaged artifact on supported operating systems; owner: capability boundary)
- AC5 — Disabling or revoking a plugin prevents new unauthorized calls, removes its contributions, releases owned subscriptions and rejects stale-generation messages (verification: Electron; owner: plugin lifecycle)
- AC6 — Existing MiniApp identity, persisted data and granted leaf permissions survive migration; added permissions are not implicitly granted (verification: populated installation migration and Electron; owner: installation)
- AC7 — Packaged pages and MCP Apps work in declared placements with scoped context, and unsupported host extensions produce explicit compatibility results (verification: Electron with real packaged/MCP fixtures; owner: view adapters)
- AC8 — A file-defined Agent runs through Pi Durable, while a Local Agent CLI fixture preserves native session identity, input acknowledgements, approvals and available resume semantics independently of preview rendering (verification: real runtime integration; owner: Agent integration)
- AC9 — Recovery uses the recorded definition/plugin revision and does not blindly repeat an external effect with an uncertain outcome (verification: crash/reopen integration; owner: durable execution)
- AC10 — Invalid paths, incompatible contracts and corrupt artifacts fail before code execution; a crash during update leaves a coherent recoverable installation without unsupported data rollback (verification: packaged artifact; owner: installation)
- AC11 — Native plugin imports report unsupported components and hook semantics rather than silently treating matching names as equivalent (verification: compatibility fixtures; owner: native import adapters)
- AC12 — English and Chinese describe the same proposed boundaries, link inspected sources and distinguish unverified choices from shipped behavior (verification: docs gate and semantic review; owner: Spec author)

## Risks

The `packages/sandbox` foundation upgrades and headless `SandboxService` split have landed ([sandbox plugin-host foundation](../../implemented/architecture/2026-12-02-sandbox-plugin-host-foundation.md)), and the measured single-sandbox `ELECTRON_RUN_AS_NODE=1` idle RSS (64.6 MiB median) confirms `O(n)` per-plugin processes do not scale. Implementing `ExtHostSupervisor` multiplexing and measuring `1 shared sandbox + N worker_threads` RSS and cold-start latency remain prerequisite work for finalizing Bucket 1 idle eviction and worker memory budgets. Inside Bucket 1, `worker_threads` isolates heaps, event loops and RPC identity but is not a kernel boundary against V8 zero-day exploits or external native-buffer allocations outside `maxOldGenerationSizeMb`, and any global `--max-old-space-size` flag would silently override worker heap caps. Current MXC backends do not enforce OS `memoryBytes` or `processCount` quotas, report `tree: 'unverified'` for detached descendants, and require Windows 11 24H2+ BaseContainer or Linux Bubblewrap 0.5.0+ with unprivileged user namespaces. Isolated views also introduce focus, sizing, accessibility and resource costs that need actual Electron measurements.

Too many slots or SDK abstractions can freeze accidental internal structure. Shipping host-rendered UI protocols or pure-data Theme plugins before hardening `@cherrystudio/ui` contracts would bake renderer-side `className` overrides into public UI adapters and fracture theme consistency. Start with concrete consumers and version only public contracts. Protocol normalization may lose native semantics; preserve explicit unsupported/unknown states and namespaced details. Durable version pinning retains old artifacts and complicates updates. Permission revocation, task settlement and data migration must have explicit precedence before public release.
