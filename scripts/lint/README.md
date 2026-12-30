# Lint rules

`oxlint.config.mts` registers each local plugin directly. Keep a rule's
implementation and its file scopes and options in its topic module. Configure
overlapping import restrictions together in `import-boundaries.mjs` because
later overrides replace the options of earlier matching rules.

## MCP approval

Oxlint restricts named imports from Main’s MCP and native approval gates (including
`nativeDecision`, `nativeInspection`, `pathContainment`, `dependencyGuard`,
`userDataSqliteGuard`, and `commandPolicy`) to the wiring sites in `mcpEntries`.
Runtime adapters may inspect connected metadata and track submitted tasks. The
dispatch rule rejects other literal lookups of execution services.

Run the approval checks from the repository root.

```sh
pnpm test:scripts scripts/lint/__tests__/repository-rules.test.ts scripts/lint/__tests__/mcp-graph.test.ts scripts/__tests__/approvalModel.test.ts
pnpm test:main src/main/ai/runtime/claudeCode/__tests__/settingsBuilder.test.ts src/main/ai/runtime/claudeCode/__tests__/desktopRuntime.integration.test.ts
```

The [dependency test](__tests__/mcp-graph.test.ts) compares callers with the
reviewed set of settings, decision, dispatch and response operations. Inspect
both added and missing edges. Confirm the owner and actual effect before
changing the set. It groups repeated references in one file and cannot count
executions or prove what a callback does. Keep runtime traces for those cases.

The [model tests](../__tests__/approvalModel.test.ts) run the pinned `tla` CLI
in temporary directories. They check the production MCP decision and SDK exposure
(`decision.tla.ts`), the production native tool decision across Pi Durable and
Claude Code profiles (`nativeDecision.tla.ts`), and the [two-call lifecycle
specification](../../tests/fixtures/approval/Approval.tla). They also require
deliberate faults to produce the expected counterexamples. A changed state
count requires reviewing the domain and transitions.

The [trace helper](../../tests/helpers/approvalTrace.ts) checks observed approval
steps against the model's labelled edges. It maps denial, cancellation and
revocation to `Stop`. Restoring a message leaves consent unchanged. The second
call represents a concurrent request or a substituted target. Keep SDK event
order and dispatch counts in the runtime tests since the model omits transport
details.

Run `node scripts/validation/approvalAudit.mjs` separately for fault injection
and strict replay. It runs 19 controls, changes one module at a time in memory
across 21 single-fault checks, verifies the expected assertion, reruns the
controls without changes, and checks 9 strict replay traces. Strict replay
reuses a Claude tool call ID (or omits it) through a second in-process client
and re-binds a spent Chat approval into a fresh request context; all replays
must be rejected and stay inside `Approval.tla`.
Exit 1 reports a failed check, including a replay outside the model. Exit 2
means the audit could not collect the required evidence.
See [Tool approval](../../docs/dev/references/ai/tool-approval.md#module-boundaries).

## Native platform tests

`native-platform/explicit-tags` requires `native/macos` and `native/windows`
tags to appear in `.native.test` or `.native.spec` TypeScript files. A Vitest
`runIf` or `skipIf` on a direct `process.platform` or `os.platform()` predicate
needs a tag on the case or an enclosing suite, including in ordinary test files.
Use a single-registration suppression with a reason for fixture compatibility,
Linux-only cases, or contracts selected by a dedicated workflow.
Run native tests locally with `pnpm check --all --group platform` on the host under test.

`native-platform/no-posix-path-mock` rejects hardcoded POSIX-rooted
strings returned by direct Vitest overrides of `application.getPath()` in
Application and file service tests. Use `mkdtemp(join(tmpdir(), prefix))`
for filesystem fixtures, build paths with `node:path`, and remove the temporary
directory after the test. Explicit `path.posix` and `path.win32` assertions
can still describe platform-specific path strings.

## Structured cloning

The built-in Oxlint rules `no-restricted-globals` and `no-restricted-properties`
reject `structuredClone`, including static access and destructuring through
`globalThis`, `window`, `self`, and `global`. The restriction also applies to tests
within the existing lint scope. It does not resolve global-object aliases or dynamic
property names; this is a code-review guardrail, not a security boundary.

Prefer explicit construction or structural sharing. Do not mechanically replace a
deep copy with another deep-copy helper or JSON serialization. When isolation or
transfer semantics require this API, suppress only the specific call and explain
the preserved boundary, expected frequency and data size. Remaining
exceptions preserve explicit isolation or transfer boundaries; they do not certify
that the copy is inexpensive. Streaming paths must select changed data before copying.

```ts
// oxlint-disable-next-line no-restricted-globals -- Capture the small form once per save while editing continues.
const submitted = structuredClone(form.getValues())
```

Qualified access uses `no-restricted-properties` in the suppression instead.
Reasons are required by review convention; the built-in rules do not validate
comment descriptions. Avoid file-wide or directory-wide exceptions.

Run `pnpm test:scripts scripts/lint/__tests__/structured-clone.test.ts` to check
the actual repository configuration against rejected accesses, single-line
exceptions and unrelated local identifiers.

`copy/no-json-roundtrip` rejects direct `JSON.parse(JSON.stringify(value))`
calls in application, package and tooling code. Share immutable data, construct
the fields the caller owns, or encode once at the wire boundary. The rule has
no autofix. JSON normalization can drop fields and invoke `toJSON`.

The rule recognizes the global JSON methods, including static bracket and
qualified global access. A replacer or reviver can intentionally transform the
data. Standalone encoding and decoding, wire tests and the generated provider
compatibility validators remain valid. Aliases and calls split across
statements are outside this syntactic check. Existing boundaries that need the
round trip document the reason with a single-call suppression.

## UI rules

`scroll-area.mjs` is the Oxlint JavaScript plugin for the shared ScrollArea.
Its `no-native-scroll` rule flags vertical or two-axis scrolling on native JSX containers
in Tailwind classes and inline styles. Horizontal-only scrolling and editable controls
are exempt. Each literal in `native-scroll-baseline.mjs` exempts one existing occurrence
in its file. Remove the corresponding entry when migrating a container.

The `no-container-padding` rule checks the scroll boundary.
It reports padding in `className` and `viewportProps.className` on recognized imports from
`@cherrystudio/ui`, the shared scroll-area module, or `SettingsContentColumn` from
`@renderer/components/SettingsPrimitives`. Content spacing belongs in
`contentProps.className`; ancestors may still have padding for intentionally inset scroll regions.
The primitive's internal scrollbar track padding is outside this consumer rule.

The same rule checks `DynamicVirtualList`, `GroupedVirtualList`, and
`GroupedSortableVirtualList` from `@renderer/components/VirtualList` or their direct modules.
Their `className` and `scrollerStyle` target the viewport; `scrollAreaClassName` targets
the root. Content spacing uses `contentProps`, which also accounts for the list's offset
when navigating to an item. An explicit `externalScrollElement` delegates the scroll
boundary to its host and is exempt from the wrapper check.

The rule handles named aliases, namespace imports, same-file const values, conditional classes,
known class helpers, literal templates, and resolvable prop/object spreads. It recognizes standard
Tailwind variants, arbitrary padding values/properties, and explicit inline padding styles.
Arbitrary selector variants are skipped because those can style descendants. It does not resolve
re-export chains, imported class maps, unknown function results, or runtime mutations.
It cannot decide whether an ancestor's inset is intentional. It reports without an automatic fix:
class movement can affect nested layouts, virtual lists, and scroll anchoring.

The `no-viewport-overflow-hide` rule prevents desynchronizing Radix custom scrollbars from
viewport scrollability. It rejects hiding overflow (`overflow-hidden`, `overflow-clip`,
`overflow-y-hidden`, `overflow-x-hidden`, or equivalent inline styles) on an active scroll axis of
`ScrollArea`, `SettingsContentColumn`, or virtual list wrappers, and rejects CSS slot overrides
that hide `[data-slot="scroll-area-scrollbar"]` or hide overflow on `[data-slot="scroll-area-viewport"]`.
Pass `orientation="none"` (or narrow `orientation` to the active scroll axis) so Radix unmounts
inactive scrollbars and sets viewport overflow atomically.

Run the rule tests with `pnpm test:scripts scripts/lint/__tests__/scroll-area.test.ts`.
Use `pnpm exec oxlint --deny-warnings <changed-files>` for integration checks.

`ui-composition.mjs` is the Oxlint JavaScript plugin that prevents ad-hoc UI composition regressions:
- `cherry-ui/explicit-nested-button-icon-size` requires an explicit size for Lucide icons inside DOM wrappers in `Button` and `InputGroupButton`. See [Button icon sizes](../../packages/ui/README.md#icon-sizes).
- `cherry-ui/no-popover-menu` rejects `<MenuList>` / `<MenuItem>` nested inside `<PopoverContent>` from `@cherrystudio/ui`; use `<DropdownMenu>` (`<DropdownMenuItem>`, `<DropdownMenuRadioGroup>`, or `<DropdownMenuCheckboxItem>`) for native ARIA menu roles, keyboard navigation, and shared menu tokens.
- `cherry-ui/dropdown-consistent-inset` requires `inset` (or a leading icon child) on plain `<DropdownMenuSubTrigger>` / `<DropdownMenuItem>` siblings inside any `<DropdownMenuContent>` or `<DropdownMenuSubContent>` that also renders `<DropdownMenuCheckboxItem>` or `<DropdownMenuRadioItem>`, keeping text aligned on one left axis.
- `cherry-ui/no-header-in-setting-group` rejects `<SettingsPageHeader>` nested inside `<SettingGroup>`; render `<SettingsPageHeader>` directly inside `<SettingsContentColumn>` above the first card.
- `cherry-ui/no-dark-variant-shadowing` rejects bare `dark:<color>` utilities paired with un-darked interactive/state utilities on the same color property slot (`bg`, `text`, `border`, `ring`, `fill`, `stroke`) without a matching `dark:<state>` override, because `@custom-variant dark (&:is(.dark *))` shadows state variants in dark mode. Scope the dark base to the mutually exclusive state (e.g., `dark:data-[state=off]:...`), add a paired `dark:<state>` utility, or use a semantic token.
- `cherry-ui/no-bare-span-element-wrapper` rejects unstyled `<span>` wrappers around JSX elements (or local JSX variables) inside flex containers or non-`asChild` `<Tooltip>` components, where the blockified `<span>` creates an inline formatting context with an inherited `line-height` strut that shifts `inline-flex`/icon children vertically. Remove the redundant `<span>` or style it as `inline-flex items-center`.
- `cherry-ui/no-inline-box-in-nonflex-wrapper` rejects wrapping explicit `inline-flex` or `inline-block` elements inside a non-flex `<div>`/`<span>` wrapper (in horizontal flex rows or `inline-block` wrappers) or a default `inline-block` non-`asChild` `<Tooltip>`. Add `flex items-center` / `inline-flex items-center` to the wrapper, pass `asChild` / `classNames={{ placeholder: '... inline-flex items-center' }}` on `<Tooltip>`, or remove the wrapper.

Run the rule tests with `pnpm test:scripts scripts/lint/__tests__/ui-composition.test.ts`.

`chat-row-layout.mjs` guards conditional row slots:
- `chat-row-layout/no-empty-slot-gap` rejects conditional `div` slot wrappers (`shrink-0`) inside a `gap-*` flex container unless they include `empty:hidden`. A React element is truthy even when it renders `null`, so an empty wrapper still consumes gap space. Render slots with `empty:hidden` wrappers (or avoid the wrapper) in chat and composer components.

Run the rule tests with `pnpm test:scripts scripts/lint/__tests__/chat-row-layout.test.ts`.

`composer-boundaries.mjs` enforces compositional isolation on conversation and composer hot paths instead of prop-drilling behind `React.memo`:
- `composer-boundaries/no-volatile-composer-props` rejects drilling volatile streaming, context-usage, quota/suggestion, per-turn target, or local-session props (`messages`, `uiMessages`, `liveAssistants`, `activeLiveReply`, `partsByMessageId`, `streamingLayers`, `contextUsage`, `localView`, `providerQuotaExhausted`, `suggestSubscriptionModel`, `lastUsedModelId`, `lastUsedModelPending`, `chatTarget`, `queuedSessionDeliveries`, `promptSuggestionMessages`) into composer slots, variants, or `ComposerSurface`, and also rejects passing whole business-entity or resolved-query props (`topic`, `session`, `activeAgent`, `activeModel`, `assistantContext`, `providers`, `workspaceWarning`) into `ChatComposerSlot` or `AgentComposerSlot`. Pass primitive IDs and subscribe inside leaf islands via `ChatComposerStateProvider`, `AgentComposerStateProvider`, or selector hooks instead.
- `composer-boundaries/no-inline-surface-render-props` rejects inline functions passed to `ComposerSurface` render props (`sendAccessory`, `renderLeftControls`, `renderAboveControls`, `renderBelowControls`, `renderCompactControls`, `renderPrimaryAction`) so fresh closures cannot trigger redundant surface re-renders.
- `composer-boundaries/no-memo-defeated-props` rejects inline functions, objects, or arrays passed directly to memoized conversation/composer slots (`ChatComposerSlot`, `AgentComposerSlot`, `ChatMain`, `AgentChatMain`), where fresh references silently defeat `React.memo`.
- `composer-boundaries/no-unselected-volatile-subscriptions` rejects calling whole-snapshot volatile hooks (`useLocalAgentSessionInfo`, `useCherryCloudReceipt`) directly inside conversation/composer shell components (`ChatContentInner`, `AgentChat`, `AgentComposerInner`, `ChatComposerInner`, `ComposerSurface`, `ComposerSurfaceRuntime`); use narrow selector hooks or move the subscription into a leaf island component.

Run the rule tests with `pnpm test:scripts scripts/lint/__tests__/composer-boundaries.test.ts`.

The shadcn plugin is installed and enforces `shadcn/no-restyle` contracts on floating menu surfaces (`DropdownMenuContent`, `DropdownMenuSubContent`, `ContextMenuContent`, `ContextMenuSubContent`), `PopoverContent`, `Switch`, `Checkbox`, `RadioGroupItem`, `ControlRow`, and `ControlSlot`, preventing consumers from overriding shared radius, shadow, border, ring, background, padding (for menus), switch dimensions, manual vertical alignment offsets (`m-*`, `mt-*`, `mb-*`, `my-*`, `translate-y-*`, `self-*`) on `Checkbox` and `RadioGroupItem`, `items-*` overrides on `ControlRow`, or height/alignment/offset overrides on `ControlSlot` via `className`. Align inline controls with `ControlRow` or `ControlSlot` from `@cherrystudio/ui`. Use `surface="bare"` on `PopoverContent` when rendering a custom surface inside. `no-raw-colors` and `no-unknown-classes` remain disabled while existing callers are audited incrementally. The ScrollArea padding and UI composition rules remain errors. Re-enabling shadcn warnings will block CI under `--deny-warnings`. Exact class exceptions retained in `oxlint.config.mts` cover existing global CSS and DOM hooks; they do not allow arbitrary Tailwind utilities. `outline-dot` and `outline-text` are descendant selector hooks, not raw outline colors. Undefined color utilities must use the semantic tokens in DESIGN.md.

## Derived state

`derived-state.mjs` rejects effect bodies that call a `useState` setter whose state was initialized from a prop when the effect depends on that prop, including components wrapped in `memo(...)`. Derive the value during render (for example `const active = activated || selected`) or reset the state with a `key`; keep `useEffect` for external synchronization. Existing occurrences are recorded in `derived-state-baseline.mjs`; remove entries when their owner migrates.

Run the rule tests with `pnpm test:scripts scripts/lint/__tests__/derived-state.test.ts`.

## Renderer performance guardrails

`renderer-perf.mjs` enforces six static performance and memory guardrails across `src/renderer/**`, `packages/ui/src/**`, and `packages/file-preview/src/**` (existing pre-ratchet occurrences and per-cluster ceilings live in `renderer-perf-baseline.mjs`; remove entries or lower ceilings as owners migrate and never add new entries or raise ceilings; see [Renderer performance guardrails Agent Note](../../.agents/notes/implemented/process/2026-12-30-renderer-perf-guardrails.md)):

- `renderer-perf/no-broad-transition-or-layer-promotion` rejects `transition-all` (including conditional and static array-join expressions such as `[...].filter(Boolean).join(' ')`) and unconditional compositor layer-promotion utilities (`will-change-transform`, `will-change-scroll`, `will-change-contents`, non-variable arbitrary `will-change-[...]`, `transform-[translateZ(0)]`, `[transform:translateZ(0)]`, `translate-z-0`, `transform-gpu`). Narrow transitions to explicit properties (`transition-colors`, `transition-opacity`, `transition-[color,background-color,opacity]`), and gate `will-change` via a visibility CSS variable (`will-change-[var(--visible-animation-will-change,auto)]`) or a runtime active-motion condition (such as `isDragging && 'will-change-transform'`).
- `renderer-perf/no-sync-layout-read-in-layout-effect` rejects synchronous DOM geometry/style reads (`getBoundingClientRect`, `getClientRects`, `getComputedStyle`, `offset*`, `client*`, `scrollWidth`, `scrollHeight`) inside `useLayoutEffect` (following synchronously invoked same-file local, enclosing `useCallback`, and module helpers while allowing deferred `requestAnimationFrame` / `ResizeObserver` callbacks) and rejects dependency-less `useLayoutEffect` calls whose bodies perform work beyond pure `.current = ...` ref synchronization. Defer layout measurements into `requestAnimationFrame`, `ResizeObserver`, or `useEffect`.
- `renderer-perf/no-chained-callback-cluster` rejects single components or hooks defining 8 or more `useCallback` declarations with 4 or more distinct intra-component callback-to-callback references, which can create V8 shared-context closure chains retaining stale renders. Baselined clusters record `{ callbacks, refs }` ceilings and reject growth above either count. Extract action factories to module scope with a single `depsRef` or isolate state in a child component/store.
- `renderer-perf/no-constructed-context-value` rejects unmemoized objects, arrays, functions, or `new` instances constructed during render and passed to React 19 `<*Context value={...}>` or React 18 `<*.Provider value={...}>` providers (including local render-scope variables bound to constructed literals). Wrap context values in `useMemo` or hoist static constants to module scope.
- `renderer-perf/no-render-phase-ref-mutation` rejects unconditional `ref.current` / `ref.current.*` mutations during render (including inside `useMemo`) and synchronous render-phase calls to `depsRef`-backed controller instances, which violate React 19 Concurrent Mode and `<Activity>` render purity or read stale previous-commit values. Sync refs inside `useLayoutEffect` with explicit dependencies (or guard one-time lazy initialization with `if (!ref.current)` / `??=`), and compute render-phase derivations via pure module functions.
- `renderer-perf/prefer-class-for-stateful-controller` rejects module-scope stateful controller factories that close over 3 or more mutable `let` bindings across 8 or more nested/returned closures (returning at least 2 methods). Use a prototype `class` so methods share one V8 prototype and instances appear by class name in heap snapshots.

CSS compositor animations across `src/renderer/**/*.css` and `packages/ui/src/**/*.css` are guarded by `src/renderer/assets/styles/__tests__/cssCompositorContract.test.ts`, which `scripts/validation/plan.mjs` automatically selects as the `css-compositor` repository check whenever any audited stylesheet or the contract test changes.

Run the rule and contract tests with `pnpm test:scripts scripts/lint/__tests__/renderer-perf.test.ts` and `pnpm test:renderer src/renderer/assets/styles/__tests__/cssCompositorContract.test.ts`.

## Tool media persistence boundary

`tool-media-boundary.mjs` keeps agent-session message persistence behind `AgentSessionMessageWriter` so tool-media externalization cannot be forgotten on a new write path:

- `tool-media/no-raw-message-write` rejects direct calls to `saveMessage`, `saveMessagesTx`, `saveMessageTx`, `saveCompletedMessageParts`, and `replaceMessageParts` outside `AgentSessionMessageService` and the writer. Use either a `*WithDeferredToolMedia` writer (synchronous save plus post-save externalization) or `preparePersistedMessageParts` + `savePreparedMessagesTx` (pre-save externalization).
- `tool-media/no-persisted-parts-cast` rejects casting to `PersistedMessageParts` outside the writer; the brand is only produced by the writer's preparation helpers.
- `tool-media/no-raw-message-table-sql` rejects raw SQL against `agent_session_message*` / `agent_session_tool_output` outside `src/main/data/`. Add a method to `AgentSessionMessageService` instead.

Run the rule tests with `pnpm test:scripts scripts/lint/__tests__/tool-media-boundary.test.ts`.

## Import layout

Oxlint's `import/first` keeps imports before exports and other statements.
Test files (`*.test.*`, `*.spec.*`, and `__tests__/**`) are exempt so mock setup
can remain next to the tested import.

`import-layout/no-block-comments-between-imports` rejects block comments between
adjacent import declarations, including type imports. It also applies to tests.
Keep file documentation before the import group and API documentation on its
actual declaration. Line comments and comments inside import specifiers remain
allowed. The rule deliberately has no automatic fix: moving documentation or
lint directives requires checking their intended scope.

Run `pnpm test:scripts scripts/lint/__tests__/import-layout.test.ts` for rule and
repository configuration coverage.

## Plugin client ownership and host boundaries

`plugin-contract/client-owner` reserves client factories and Host API domain contract declarations (`AgentHostContract`, `WorkspaceHostContract`, `HostApiContract`) for `packages/plugin-sdk/src/api`.
Host adapters supply a typed `HostApiTransport` to `createPluginApi`. The rule flags known factory declarations, retired flat host interfaces (`AgentHost`, `WorkspaceHost`, `PluginHost`), inline client objects combining Agent sessions and turns with Workspace, retired client aliases in SDK declarations and exports, retired plugin escape hatches (`useHostActions`, `PluginHostActions`, `sendAgentPrompt`, `PluginHostBridge`, `PluginSessionHost`, `useRegisterPluginSender`), host-assembly symbols re-exported from `plugin-sdk/src/ui`, and host-assembly symbols imported by plugins.

`plugin-contract/contract-owner` and `import-boundaries` also block plugins from importing `@cherrystudio/plugin-sdk/host`, using `window.dispatchEvent`, or reading `window.localStorage` in production plugin modules.

`plugin-contract/host-boundary` enforces host runtime and transport boundaries:
- Keeps `PluginRegistryService.ts`, `serverPluginApi.ts`, `src/main/services/plugins/host/runtime.ts`, `src/main/services/plugins/host/ipcTransport.ts`, `src/main/ipc/handlers/plugin.ts`, `rendererPluginApi.ts`, and `hostApiTransport.ts` free of concrete host business-domain imports (only `src/main/services/plugins/host/hostApi.ts` statically composes domain routers).
- Forbids deriving Main domain Host API contracts from `@shared/ipc/schemas/*` in `src/main/ai/agents/*PluginApi.ts`.
- Rejects untyped escape hatches across Main and Renderer: direct or statically resolved (`const`, template literal, concatenation, object property) `plugin.host.*` IPC calls outside `hostApiTransport.ts`, `invokeWire` member/destructuring/import access anywhere in `src/main/**` or `src/renderer/**` outside the host IPC runtime/transport, `any`, double assertions through `unknown` and casts to `never` in Host API contracts, runtime, transports and handlers, and `sessions` internals inside `packages/plugin-sdk/src/api/index.ts`.

Run the [boundary fixtures](__tests__/plugin-isolation-boundary.test.ts) and [SDK command tests](../../packages/plugin-sdk/tests/unit/api.test.ts) together.

## Session readiness boundaries

`session-readiness-boundary.mjs` keeps agent-session busy and idle checks routed through the single owner (`AgentSessionRuntimeService.getSessionBusyState(sessionId, { scope })` in Main and `useAgentSessionReadiness(sessionId)` in Renderer):

- `session-readiness/no-deprecated-busy-shorthand` rejects `.isSessionBusy(...)` and `.isSessionBusyForArchive(...)` in production Main modules outside `AgentSessionRuntimeService.ts`.
- `session-readiness/no-ad-hoc-busy-primitives` rejects direct calls to `isAgentSessionRuntimeBusy`, `hasAgentSessionRuntimeBackgroundWork`, `toolApprovalRegistry.hasSession`, and `.hasQueuedItemsForSession` outside their owning modules.
- `session-readiness/no-raw-readiness-cache` rejects direct `AGENT_SESSION_READINESS_CACHE_KEY` access in production Renderer modules outside `useAgentSessionReadiness.ts`.

Run `pnpm test:scripts scripts/lint/__tests__/session-readiness-boundary.test.ts` to verify the rule fixtures.

## MCP catalog warming boundary

`mcp-warm-boundary.mjs` prevents AI runtime and tool-resolution paths from awaiting `McpCatalogService.warmToolsCache()` directly (upstream MCP connect timeout floor is 180 s):

- `mcp-warm/no-direct-warm-tools-cache` rejects `.warmToolsCache(...)` calls across production `src/main/ai/**` modules outside `McpCatalogService.ts` and the audited bounded warmers (`agentMcpServers.ts`, `claudeCode/mcpCatalog.ts`, `resolveAssistantMcpTools.ts`). Use `warmAgentMcpToolCatalogs(mcpIds, { timeoutMs })` and handle pending servers lazily.

Run `pnpm test:scripts scripts/lint/__tests__/mcp-warm-boundary.test.ts` to verify the rule fixtures.

## MCP runtime and catalog contract boundaries

`mcp-contract-boundary.mjs` enforces four MCP safety invariants across Main and Pi runtime adapters:

- `mcp-contract/no-connecting-mcp-in-hot-path` rejects connecting MCP queries (`getServerCapabilities`, `getServerVersion`, and `application.get('McpRuntimeService').listTools`) in `src/main/ai/runtime/**`, `src/main/ai/toolApproval/**`, and `src/main/ai/tools/**`; use cache-only `McpCatalogService.listTools` or `getConnectedServerCapabilities` instead.
- `mcp-contract/no-raw-mcp-tools-cache` rejects direct `CacheService` access to `mcp.tools.*` keys outside `McpCatalogService.ts` so `audience` and `includeDisabled` filtering cannot be bypassed.
- `mcp-contract/require-call-tool-timeout` requires MCP SDK `client.callTool(...)` forwarding calls in `src/main/ai/**` and `packages/agent-runtime-pi/src/**` to pass an explicit `timeout` option (e.g. `MCP_FORWARDING_TIMEOUT_MS`) instead of relying on the SDK's silent 60 s default.
- `mcp-contract/no-discarded-mcp-subscription` rejects discarded return values from `onToolsCacheUpdated`, `onCatalogChanged`, and `onResourceUpdated` across production Main modules so listener `Disposable` handles are stored or registered for teardown.

Run `pnpm test:scripts scripts/lint/__tests__/mcp-contract-boundary.test.ts` to verify the rule fixtures.
