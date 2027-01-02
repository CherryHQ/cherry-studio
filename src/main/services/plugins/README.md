# Main-Process Plugin Host (`src/main/services/plugins/`)

`PluginRegistryService` owns server registration and activation sessions, including hooks, providers, trusted caller verification, and plugin RPC dispatch. An RPC or Host API IPC call belongs to its sending window and activation generation. Closing or pooling a window, cancelling a call, or deactivating the caller aborts its in-flight calls and cleans up listeners.

Each activation owns a [query client and disposable entries](pluginCache.ts). The [Server](../../../../packages/plugin-sdk/README.md#share-reads-and-save-snapshots) shares live reads across windows. Private memory uses a scope from [CacheService](../../data/CacheService.ts). Persistent snapshots share a per-plugin [disk quota](pluginPersistCache.ts). Clear Cache advances the epoch before resetting live queries and discarding snapshots. Review session ownership lives in durable storage and survives this operation.

[Host API](host/) serves trusted server plugins in process and trusted renderer clients through IpcApi. The renderer binds the plugin ID and generation published by the catalog. Main checks both against the active trusted registration. A delayed call from a previous generation fails even after reactivation. The host page binding is reserved for trusted renderer code. It does not grant access to isolated guests.

- [host/runtime.ts](host/runtime.ts) defines typed oRPC-backed host operations (`defineHostOperation`), error normalization, local transport creation, and runtime path/schema validation with zero business-domain imports.
- [host/ipcTransport.ts](host/ipcTransport.ts) tracks sender-scoped active calls, caller authorization, per-call cancellation, and sender-directed `plugin.host.progress` delivery with zero business-domain imports.
- [host/hostApi.ts](host/hostApi.ts) is the single static composition root wiring domain-owned routers (such as `src/main/ai/agents/agentPluginApi.ts` and `workspacePluginApi.ts`) behind private runtime wiring, exporting only bound factories (`createHostLocalTransport` and `createHostApiDispatcher`). `PluginRegistryService` owns and disposes the active Host API IPC dispatcher on shutdown.

`plugin.rpc.*` targets a plugin's server router. `plugin.host.*` targets the static host API. The sender's managed window determines the interaction context.

### Extend the host API

1. Declare the operation under its domain in [the SDK](../../../../packages/plugin-sdk/src/api/). Its tuple path selects the input, result and optional progress type. Put shared public values in the protocol package.
2. Implement the operation in its owning Main domain. Validate incoming values at the operation boundary and return only public fields. Keep window commands in the renderer.
3. For a new domain, add it to the SDK and [Main composition root](host/hostApi.ts). Adding an operation to an existing domain leaves both transports and the registry unchanged.
4. Run the [type fixtures](../../../../packages/plugin-sdk/tests/boundary/api.consumer.ts) and [transport tests](host/__tests__/hostApi.test.ts). Include a rejected request and verify disposal.

[PluginManagerService](../../features/plugins/PluginManagerService.ts) reserves built-in IDs from the bootstrap list. It combines the stored activation choice with `getRuntime()` to describe each built-in and reads installation rows for external packages. Only the manager publishes catalog revisions. These order changes within a main process, including reinstalls that reset the activation generation.

## Built-in Agent components

Each bundled Agent plugin declares its tools, skills, instructions and adapter keys in
`builtin/<name>/plugin.ts`. Add the declaration to the appropriate group in
[builtinPluginCatalog.ts](builtinPluginCatalog.ts). Keep bundled skill paths and tool names stable across upgrades.

The catalog indexes declarations, shared owners and tool defaults without loading
services or AI runtime modules. [PluginService](../../data/services/PluginService.ts)
owns pure SQLite persistence for built-in `plugin` rows and anchored components.
[builtinPluginState.ts](builtinPluginState.ts) holds the synchronous in-memory
snapshot and policy helpers resolved with `McpToolService`.
[builtinPluginAccess.ts](builtinPluginAccess.ts) backs the `plugin.access.*`
IpcApi routes for built-in component and tool switches.
[builtinAgentPlugins.ts](builtinAgentPlugins.ts) uses those results to assemble
session tools and guidance.

Declare each MCP contribution in `mcpServers` with a stable `key`. Registration,
settings and runtime filtering use that key regardless of array order. Keep
workflows in skills and parameter details in tool descriptions. Use the
`instructions` callback for behavior that depends on a particular tool.
It receives a predicate over the tools available in the current session.
The connection builder captures the component keys, tool names and provider
selection together. Mounting, prompts and connection reuse consume that result.
Execution rechecks current settings and resource access. Declare only
unconditionally read-only operations in `readOnlyTools`. Plan mode denies
other operations even when the user enables automatic approval. Each
runtime consumes the [shared decision](../../../../docs/dev/references/ai/tool-approval.md#mcp-approval-contract).

The plugin owns the settings for its contribution to a domain MCP server.
Only `builtin.browser` and `builtin.computer-use` share the `automation`
transport; every other built-in agent plugin owns its own domain server
(`workspace`, `knowledge`, `schedules`, `extensions`, `files`, `app`,
`web-search`, `image-generation`, `gen-ui`).
Bundled and installed plugins share `plugin` and `plugin_component` rows.
Only installed packages have a `plugin_installation` record. Its digest and
source location describe the package. The parent owns enablement, and each
component keeps its own switch when its parent is disabled.

At registration, `builtinPluginState` passes preset declarations to
`PluginService` and loads a snapshot for synchronous session filters. If a
previously installed package occupies a new built-in ID, it keeps its
components and remains removable. Startup skips that preset and registers the
others. Uninstalling the package frees the ID for the next startup.

Each MCP component has a stable
`mcp_server` ID even when two components use the same session transport.
`mcp_tool` stores each explicit choice under that ID, including values equal
to the current preset. Resetting a switch clears only that field. A null
field inherits its default, and resetting both fields removes the row.
`McpToolService` merges presets with these fields and returns `toolSettings`
keyed by tool name. Discovery owns the title, description and input schema.
The import boundary translates legacy lists. An exact tool setting overrides
the legacy camel-cased alias only for that tool. Other names that normalize
to the same alias still inherit it. Server wildcards and Agent restrictions
continue to apply independently.

The existing Browser, Computer Use and Gen UI application switches remain authoritative. The component
key `mcp` stays stable across transport renames. A parent switch
preserves child choices. A shared tool declares one approval owner through
`sharedApprovalWith`, while each plugin controls its own contribution.
Plugins with mixed bundled skills declare `runtimeOnlySkills` (withheld from
external export) and `standaloneSkills` (kept available even when that domain's
MCP server is disabled).

Declare tools that ask by default in the endpoint’s `promptTools`. Main resolves
these presets with sparse user changes. A reset deletes the override. Built-in
settings pages patch one field through `plugin.access.patch` (IpcApi), while
external MCP servers patch through `/mcp-servers/:id/tool-access` (DataApi).
External MCP servers retain their existing rows. Built-in session tools never
enter the external connection pool.

Keep executable factories separate from catalog imports. AI SDK factories live
in [builtinPluginTools.ts](../../ai/tools/adapters/aiSdk/builtin/builtinPluginTools.ts),
tool registration helpers live in `src/main/ai/mcp/servers/register*.ts`, and
per-domain MCP servers mount from `src/main/ai/mcp/servers/*Server.ts` through
[agentMcpServers.ts](../../ai/runtime/agentMcpServers.ts).
Plugins that share a provider use the same key. The host still checks session scope,
permissions and tool visibility. External manifests cannot supply these factories.

## Rules

1. **Concrete plugins enter in one file only**: `registerBuiltinPlugins.ts` is the sole file under `src/main/**` allowed by Oxlint to import `@cherrystudio/plugin-*` packages.
2. **Zero concrete plugin or domain leaks**: `PluginRegistryService.ts`, `serverPluginApi.ts`, `host/runtime.ts`, `host/ipcTransport.ts`, and `src/main/ipc/handlers/plugin.ts` must stay independent of concrete host business domains and pass the Second-Plugin Test (enforced by `plugin-contract/host-boundary` and `packages/plugin-sdk/tests/boundary/dependencies.test.ts`). Only `host/hostApi.ts` statically composes host domain routers; cross-plugin collaboration uses `defineProvider<T>(id)` tokens via `ctx.getProviders(token)`.
3. **Fixture-only host tests**: write `PluginRegistryService.test.ts` against synthetic `fixture.*` plugins rather than real product plugins.
