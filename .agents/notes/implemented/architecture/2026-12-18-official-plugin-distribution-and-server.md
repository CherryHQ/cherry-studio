# Agent Note: Official plugin distribution, server trust and Agent integration

Status: implemented

English | [中文](2026-12-18-official-plugin-distribution-and-server.zh.md)

The [online update decision](2026-12-29-official-plugin-online-updates.md) allows reviewed releases to switch without a restart after the old instance drains. This note still governs signed releases, revocation, consent and recovery on restart.

The [first-release contract](../simplification/2026-12-28-official-plugin-contract-v1.md) restricts official packages to server entries. Distribution trust and consent stay here.

This record retains the December 18 distribution and server decisions. On December 27 we retired the external React loader design. Sharing host modules would tie independently released UI to renderer exports. Package verification grants no right to execute UI code inside a window. The [host extension decision](2026-12-28-plugin-host-extensions.md) replaces the initial static GitHub bootstrap and cross-owner migration with manual installation and fresh preferences. Verification, consent and repository ownership still apply. [External plugin UI](2026-12-27-plugin-ui-surfaces.md) records the independent package trial and its limits. Migration scenarios and acceptance targets below do not establish delivery.

The [official Git decision](2026-12-28-git-official-package.md) retires the built-in Git exception. Git and GitHub install independently. The existing repository operations and worktree safety guarantees still apply.

## Problem

Before the cutover, GitHub shipped through the [server bootstrap](https://github.com/CherryHQ/cherry-studio/blob/dce0c7e904feea3a3b9ed938a31139f21df83c74/src/main/services/plugins/registerBuiltinPlugins.ts) and [window bootstrap](https://github.com/CherryHQ/cherry-studio/blob/dce0c7e904feea3a3b9ed938a31139f21df83c74/src/renderer/services/plugins/registerBuiltinUiPlugins.ts). Moving only its files outside the application loses its trusted module identity, styles and checkout path. Treating a downloaded manifest as a built-in would let an ordinary import request execution privileges.

A user should be able to install GitHub, review a PR with a selected Agent, edit the same draft from chat or the PR page, and archive the review after merge. Closing the page, changing accounts, losing a notification or updating the plugin must not redirect work, replay a write or remove a checkout.

## Decision
### Scope and identity

Both Git and GitHub use the signed catalog. GitHub hosts source review, builds, schemas, discovery, revocation and issue reports. npm distributes versioned packages. Installation and execution stay local and require neither a website nor a prior `gh` login.

This proposal extends the native server execution model in [module boundaries](2026-12-02-plugin-module-boundaries.md) to explicitly approved first-party packages. It extends [plugin ownership](2026-12-16-plugin-ownership-and-lifecycle.md) for that source, changes the distribution and review binding in [Git and GitHub](../feature/2026-12-03-git-github-plugins.md), and moves input assembly from the [Agent client](2026-12-17-agent-plugin-client.md) to the Harness boundary. Ordinary imported UI stays declarative. Third-party code follows the [sandbox proposal](2026-12-12-sandbox-plugin-process.md). All new names, versions and URLs below are proposed.

| Identity | Authority and lookup |
| --- | --- |
| `pluginId` | Generate Server, UI and release identities from `plugin.json` name and version. The workspace package name only locates source. Reserve `builtin.*` and `cherry.*` on every import, override, restore and upgrade path. Never inherit an unknown occupant's data or grants. |
| Git | `plugins/vcs` builds `cherry.git`. Resolve `vcs.repository` by token, owner and `providerId`. The Git implementation ID derives from its plugin ID. One plugin may provide several implementations. Resolve `worktree` by owner and provisioner ID. |
| MCP | Map `(pluginId, componentKey)` to a stable `serverId` through `plugin_component`. Use `serverKey` to distinguish effective connection configuration, account scope and compatible implementation. Invalidate on uncertainty. |

### Ownership and persistence

Each row names the only writer for that fact. Readers may request a change through its owner. Keep [plugin persistence](2026-12-03-plugin-persistence.md) and [package projections](../../implemented/architecture/2026-12-12-skill-mcp-plugin-migration.md).

| Fact | Writer | Readers and lifetime |
| --- | --- | --- |
| Signed catalog and security floors | Protected release workflow | Clients cache verified metadata, highest sequence and revocations across uninstalls. The catalog cannot enable a plugin. |
| Installed digest, version, source, enablement and candidate | [PluginManagerService](../../../../src/main/features/plugins/PluginManagerService.ts) through installation data services | Settings and execution hosts read `plugin_installation` and one pending descriptor per ID. Built-ins use Preference. An absent instance says nothing about intent. |
| Approved host access | Host settings through Preference | API, registry, input and dispatch gates read the approved publisher, ID and scope. Plugin storage cannot grant access. Reinstallation requires fresh consent. |
| Activation and calls | [PluginRegistryService](../../../../src/main/services/plugins/PluginRegistryService.ts) | The activation owns RPC, providers, hooks, subscriptions and disposables. Each call owns its cancellation. Never reuse an activation identity after unregistering the same ID. |
| Published UI | Per-window [UiPluginRegistry](../../../../src/renderer/services/plugins/uiPluginRegistry.ts) | Views, commands and menus read a single snapshot. Main orders catalog changes by process revision. Windows reject old revisions even after removal. |
| PR associations, drafts and handling state | GitHub Server | Its UI, MCP and automation share plugin KV or entity records. Cache is disposable. GitHub remains authoritative for published changes. |
| Session provenance, turns, approvals, history and archive | Agent domain through [AgentLifecycleService](../../../../src/main/ai/agents/AgentLifecycleService.ts) and session services | Clients receive scoped summaries and delivery outcomes. Host records creation source and purpose even without a worktree. Plugin removal retains conversations. |
| Environment bindings and release | [WorkspaceEnvironmentService](../../../../src/main/ai/agents/WorkspaceEnvironmentService.ts) | Git provisions and compensates external resources. The host owns commit and reference checks. User checkouts survive clear-data and uninstall. |
| MCP preference, connections and catalog | McpServerService writes user choice, McpRuntimeService owns connections, McpCatalogService publishes discovery | Agent bridges see enabled, mounted, authorized tools only. Parent disablement never overwrites individual choices. |
| Task monitoring and event checkpoints | McpTaskService writes `job` tracking state. McpEventSubscriptionService writes `job_schedule` subscriptions and delivery checkpoints. | Servers own execution and event sources. AgentSessionDeliveryService owns admission to a conversation. Recheck identity before recovery. |

### Service dependencies and shutdown

Arrows point from caller to dependency. These are selected existing `WhenReady` container edges. The second group shows calls, including proposed connections. It creates no new lifecycle edges.

```text
@DependsOn (selected)
  PluginManagerService -> PluginRegistryService, McpCatalogService, McpRuntimeService
  McpCatalogService -> McpRuntimeService -> WindowManager, BrowserSessionService
  McpAppViewService -> McpRuntimeService
  McpTaskService -> DbService, McpRuntimeService, AgentSessionDeliveryService, IpcApiService
  McpEventSubscriptionService -> DbService, McpRuntimeService, AgentSessionDeliveryService,
                                 AgentSessionRuntimeService, IpcApiService
  AgentLifecycleService -> PluginRegistryService, AgentSessionRuntimeService,
                           AgentSessionDeliveryService, TerminalService

Calls
  plugin IPC -> PluginManagerService -> verifier / installation transaction
  window host -> UiPluginRegistry -> scoped API / RPC -> main dispatch
  Agent adapter -> MCP bridge -> McpTaskService -> McpRuntimeService -> endpoint factory
  GitHub automation -> scoped Agent API -> AgentLifecycleService
  WorkspaceEnvironmentService -> PluginRegistryService -> Git provisioner
```

The manager recovers removals and candidates, reserves built-in IDs, reads intent and publishes verified registrations. Provide MCP with a revocable endpoint lookup, never a callback into manager startup. Catalog prewarming skips unavailable factories. Recovery after readiness retries when registration arrives. A delayed first window must not block main readiness. Never wait for UI, network or plugin code inside a database transaction.

On shutdown the manager stops mutations before its dependencies stop. Close admission first. Pause delivery and new connections, cancel activation work and drain tracked compensation while provider handles are valid. Fence late completions, dispose resources in reverse order and report cleanup failures independently. Task and subscription monitors quiesce their own writes for backup, restore and shutdown. Sibling services cannot assume a stop order.

### Manifest, schema and package

Use the [Agent Plugins 1.1.0 root](https://agent-plugins.org/specification). The GitHub example declares the required server. Official packages reject `native.ui` and hosted MCP declarations. Community preview still inspects both without execution.

```json
{
  "$schema": "https://agent-plugins.org/schemas/1.1.0/plugin.schema.json",
  "name": "cherry.github",
  "version": "1.0.0",
  "displayName": "GitHub",
  "extensions": {
    "com.cherryai.studio": {
      "$schema": "https://raw.githubusercontent.com/CherryHQ/cherry-studio-plugins/refs/tags/schema-v1.0.0/extension.schema.json",
      "engines": { "sdk": "^1.0.0", "cherry": ">=2.2.12 <3" },
      "native": {
        "server": "./com.cherryai.studio/server/index.mjs"
      },
      "hostAccess": ["agent.context.provide"]
    }
  }
}
```

1. Pin the [upstream schema](https://agent-plugins.org/schemas/1.1.0/plugin.schema.json) by version and digest. Derive SDK types, extension and catalog schemas from data-only Zod inputs and the host capability directory. CI emits `extension.schema.json`, a composed `plugin.schema.json`, `catalog.schema.json` and examples. Compare repeated builds, positive and negative vectors and compatibility with the prior release. Changed output needs a new schema version.
2. The nested `$schema` selects a known Cherry contract. Explicitly associate the composed schema in authoring tools. Do not assume automatic nested editor support. CLI, CI and host validate root and extension separately offline and report stage and JSON Pointer. Reject duplicate keys, unknown native versions, undeclared entries and incompatible host or SDK versions. Never resolve arbitrary URLs or fall back to a legacy execution path. Keep legacy imports and standalone Skills compatible.
3. Each plugin owns its source layout, dependencies and build command. GitHub uses the optional `cherryPlugin()` adapter from `@cherrystudio/plugin-cli/vite`. It checks private imports before bundling and marks host modules external. Other tools can check their own source graphs and supply the same finished directory. Source checks help authors catch mistakes and provide no sandbox. The platform accepts one root `plugin.json` and one flat ESM file per declared entry under `com.cherryai.studio/`. Translations, SVGs, HTML pages with inline styles and [slot Workers](2026-12-27-plugin-slot-web-worker.md) are optional. Pack and verify check the manifest, file layout and server linkage without executing entries or reading source configuration. CI compares independent builds before publication. Run the selected plugin’s own `build` script with `node --run build`. The script must include any setup or cleanup it needs. Stage the generated `package.json`, manifest and build outputs in a clean directory. After writing each staged file, set its mode to `0644` so the runner’s `umask` cannot change the tar headers. Leave the build directory and process `umask` unchanged. Pack the staged files in memory with `libnpmpack` offline and lifecycle scripts disabled. Only publication requires the npm CLI. Compare the resulting tarballs byte for byte. Exclude install scripts, runtime package installation and arbitrary binaries. Unpack and verify the result.
4. The SDK owns the per-side host module list in `@cherrystudio/plugin-sdk/build`. The CLI and runtime share one linker that checks finished entries against this list without loading Vite. The [linker](../../../../src/main/features/plugins/package/official/link.ts) checks server exports against live server modules. Keep build tools and host assembly APIs outside the allowed imports. A second SDK instance has different WeakSets and fails host checks. These checks do not authenticate a package. Main authorizes immutable resources by window, digest and activation. Forbid arbitrary imports, renderer Node access and global CSP relaxation. Test without scanning GitHub sources in [host Tailwind](../../../../src/renderer/assets/styles/tailwind.css). Remove styles, portals and locales on disposal.
5. A plugin can export public types, tokens and pure helpers from `./contract` in its own npm package. Consumers declare the package in `package.json` and initially resolve it through the workspace. Bundle that export and its pure dependencies into the consumer's bundled entries, keeping the SDK on the host. Check direct and transitive imports for peer implementations and private paths. npm supplies the package. The distribution repository supplies the catalog and schemas without installing npm dependencies on user devices.
6. In `plugin.json`, use `engines` for host and SDK compatibility. Reject the old `contracts` field. Consumers call `ctx.getProviders(token)` on demand for both built-in and independently downloaded providers. Build dependencies never trigger installation, activation or consent. Missing or disabled providers affect only dependent actions. Independent builds can run against different versions. Check for optional methods before use and assign a new token to breaking changes. Providers may register both tokens during migration.

Each plugin tests its own built behavior, including actions, settings, UI contributions and resources. The release CLI compares two independent archives per manifest and verifies the second against the first digest. CI invokes this shared procedure once per plugin in a verification run. Runtime tests exercise the production linker and loaders with controlled fixtures. They check SDK identity and registration without depending on any plugin's slot inventory. Only plugin tests and trusted runtime trials execute entries.

### Publication and trust

The package tooling owns the npm layout, file limits and integrity checks. It can pack and verify a local build without a publisher, network access or an installed plugin. The publisher signs catalog entries for those bytes. The downloader, installer and activation service consume them unchanged. Only the host decides whether to admit a package.

Anyone may submit source through a PR. Only reviewed plugin source merged under `plugins/` on protected `CherryHQ/cherry-studio` main and released by `plugin-release.yml` is eligible. A manifest, external artifact URL, npm owner or package name alone grants no official status. CI generates discovery data in `CherryHQ/cherry-studio-plugins` from approved releases. No publisher registry or second hand-edited list is required.

Select exactly one checked-in `plugins/*/plugin.json` by ID. Run its reviewed build twice against the approved commit and locked dependencies with fresh `CHERRY_PLUGIN_OUT_DIR` paths and no publishing credentials. Keep tool choice local to the plugin. Reviewers must verify that remote builds use this commit and validate provenance before accepting remote output. Repeating a download cannot establish origin. Compare archives byte for byte and recheck the manifest before publication. Dispatch accepts no commands, paths or URLs. Catalog maintenance skips builds.

| Order | Publication contract |
| --- | --- |
| Schema | CI commits generated files to a snapshot, tags the version in [distribution.json](../../../../src/main/features/plugins/package/official/distribution.json) and verifies anonymous raw downloads, references and hashes. Use explicit `refs/tags/` paths in schema URLs so a later branch with the same name cannot change the reference. Never overwrite published tags. An Actions artifact alone has no stable raw address. |
| Package | Derive `@cherrystudio/official-github@1.0.0` from `cherry.github` and its version. Publish the exact tested `.tgz` containing `package.json`, `plugin.json` and the declared plugin tree. Keep SDK and contract exports separate. Publish with provenance in a protected job using the [official npm authorization decision](../bug-fix/2026-12-30-official-plugin-npm-auth.md). Verify the public tarball against the local bytes before admission. Only identical bytes permit retry. |
| Catalog | Sign and publish `catalog.json` on the protected `catalog` branch last. Serialize updates against the latest catalog. Bind sequence, expiry, channel, source SHA, platform, compatibility, capability digest, npm SHA-512 integrity and tarball length, minimum safe version and revocations. Derive the registry URL from the ID and exact version. Failed publication leaves the previous catalog usable until expiry. |

The host pins one catalog key. The catalog authenticates one npm tarball. Use its integrity value for revocation. Separate npm publication from catalog authorization. Verify npm integrity before reading the bounded tarball. Match npm name and version to the manifest and catalog. Read bounded regular files under `package/` in memory. Reject links, duplicates and unexpected entries. Never install dependencies, follow dist-tags or run package scripts on the client. Require reviewed key rotation and emergency revocation drills before production. Development keys work only in isolated profiles.

Startup refresh and manual checks share one conditional request to `https://raw.githubusercontent.com/CherryHQ/cherry-studio-plugins/catalog/catalog.json`. Verify before selecting a compatible version. Reject rollback of metadata, expired targets and replacement bytes for the same version. Bound HTTPS redirects, hosts, time, concurrency and bytes. Download into private staging with proxy, progress, cancellation and retry support. Check length and digest before extraction. Reject traversal, absolute paths, links, special files, collisions including case and Unicode, extra files and excessive entry counts, expansion or compression ratios. Recheck containment, signature and actual bytes before loading.

Offline startup may use verified installed bytes subject to locally known revocations. Show last refresh time. Offline import requires a matching unexpired cached target. Otherwise allow static inspection only. Delisting prevents new installs. Security revocation also disables activation and fallback. A client offline cannot know about new revocations.

### Access and interaction contracts

Native server code executes in the main process under whole-package trust after signature verification and explicit consent. This is a release decision with real residual risk. Host controls cover mediated calls only. GitHub can execute `gh` via Node with a login environment. Never promise enforceable filesystem isolation or a universal `github.read` switch. Centralize managed writes in the GitHub adapter. If hard isolation is required, delay native rollout until a restricted process, UI and CLI bridge exist.

| Mechanism | Contract |
| --- | --- |
| `ctx`, `ctx.api`, `CallContext` | Activation scope holds storage, registration and disposal. Its API is a scoped business client. UI uses `usePluginApi()`. Per-call identity, generation, request ID and cancellation come from the host. Plugin UI uses its own RPC for plugin data. |
| `ctx.hooks.tap` | The owning domain defines observation, collection, transformation or policy, a deadline and failure behavior. Git baseline capture may need to finish before editing begins. A plugin may narrow an approval, never widen it. |
| `ctx.events.emit/on` | Extend current Server-to-UI delivery with Server subscriptions. Validate publishers, subscribers, typed payloads, scope and visibility. Publish facts after commit. Failures do not roll back the producer. Dispose subscriptions with activation. No durable delivery guarantee. |
| `ctx.registerProvider` and UI `ctx.contribute` | Implement an owned service contract or register a window contribution. Resolve optional providers on demand. Missing Git disables local actions while remote review remains available. |

`hostAccess` bounds requests. Effective access intersects declaration, user grants, policy, resource and live activation. Default deny new capabilities and preview upgrade differences. Check registration and dispatch across main, IPC, renderer overrides, callbacks and background jobs. Separate embedding a selected conversation, creating a session, submitting a turn, attaching context, registering a user-chosen workspace and archiving a plugin-created review. Disable only affected actions. Protect host-only SDK paths, executable lookup and environment access separately. Neither plugin consent nor App visibility confers Agent approval or child inheritance.

The host capability directory names each protected operation, scope, denial result and disposal rule. For GitHub, turning off `agent.context.provide` stops all automatic attachments but leaves manual input available. `agent.conversation.embed` permits the review surface for linked or selected sessions. It never implies `agent.sessions.create`, `agent.turns.submit` or `agent.sessions.archive`. Archiving defaults off. Denying `workspace.register` retains existing workspaces. Prefer these enforceable choices to generic required/optional permission groups. A denied optional action must degrade locally.

### Lifecycle and recovery

Serialize by plugin ID. Keep one active digest and at most one staged candidate. Atomically write the downloaded bytes to `<pluginId>/<digest>.tgz`. A retry ignores temporary files left by interrupted writes and re-verifies an existing archive before reuse. Preserve unrelated files. Recheck the signed length and integrity before loading on restart or rollback. Derive paths through the application path registry. Reuse the installation row, component projections and an atomically replaced pending descriptor. No version history, operation journal, event log or grant table.

| Transition | Commit point and failure behavior |
| --- | --- |
| Install | Verify before static preview. Bind preview to sender, expiry, ID, digest and approved access. Under the plugin lock, persist the archive, verify its bytes against current policy, then commit installation and MCP projections together. Files alone never authorize execution. Activation failure retains intent and exposes retry, disable and uninstall. |
| Enable | Verify again, register the server and publish only committed contributions. Distinguish verified native modules from built-ins and declarative packages. Revert partial registration on error. Never relax `readUiManifest` to import executable modules. |
| Disable | Commit intent and effective projections together. Reject new calls even if teardown fails. Withdraw UI and tools, revoke handles, pause subscriptions, drain compensation and dispose. A closed drawer does not cancel an accepted turn. Pre-commit provisioning rolls back. After commit retain sessions and environments. Report dispatched writes with uncertain results as unknown and reconcile before retry. |
| Update | Rejection keeps the eligible version. On approval persist the base and candidate digests, grant digest and phase. Recheck policy and the base before activation. Wait for explicit enablement on disabled installations. Switch reviewed, idle releases after draining the old instance. Otherwise wait for a clean start. Mark the trial before loading candidate code. Never run both versions. |
| Switch or recover | On health success use one synchronous `withWriteTx` to switch installation and component projections, then publish, invalidate old connections and clear pending files. The committed row decides recovery. Interrupted trial with old row discards the candidate and revalidates the old package on clean restart. New row finishes cleanup. Never roll back to revoked bytes. Missing grants fail closed. Ship a higher version for post-commit regressions. |
| Uninstall | Explain affected drafts and tasks. Drain, invalidate approvals and candidate, remove projections and private state via existing staged uninstall recovery. Retry locked file cleanup on restart. Keep history, repositories, worktrees and `gh` credentials. Separate clear-cache from clear-data. Restart can release residual in-process code. Provide startup without installed native modules and diagnostics without secrets or PR content. |

Show available, installed, disabled, awaiting consent, pending restart, incompatible, revoked, failed and recovering states from metadata without executing code. Keep package selection, user intent and live instance state separate. On inconsistent Preference and database commits enforce the narrower approved scope. Cache clearing may lose display hints. Clear-data and uninstall remove private drafts and secrets only after disclosure. A missing user-assets mapping must never redirect a clone into disposable storage.

### Agent input, output and Harness ownership

Choose `AgentChatSlot` for a resource, `AgentConversation` for a known session, or headless `api.agent.turns.submit` for a command. Submission acknowledges admission only. Today the server collects workspace context through `agentContextProviderHook`, while the [PR drawer](../../../../plugins/github/src/ui/GitHubPrAgentDrawer.tsx) and [headless submission](../../../../src/main/ai/agents/agentPluginApi.ts) can flatten page data into user text. Turning off the server hook alone leaves the second path open.

1. Capture PR, selection and revision when the user submits. Bind structured snapshots to plugin, generation, session and input ID in the host. Never rematch by text or current focus. Collect live workspace data separately with a budget and cancellation. Deduplicate by source, bound size and label untrusted content.
2. The [Harness adapter](2026-10-17-agent-harness-boundaries.md) checks authorization at request assembly, including queued inputs, retries and background runs. On revocation abort collection, drop late data and refresh cached sections or rebuild at a safe boundary. Sent content and history cannot be recalled. Verify Claude Code session prompts and single-input handling separately. Offer manual attachment where Codex, ACP or another adapter lacks a reliable boundary.
3. Limit transient actions such as jumping to a diff to the originating window and view. Return unavailable when closed. Persist tool summaries with the actual call. Save a draft through the GitHub service using `reviewId` and expected revision. Notify after commit and re-read on reopen. Reject concurrent edits and recheck account, PR and head OID before publishing. UI-only metadata stays out of model input.

Keep [Pi Durable assembly](../../../../src/main/ai/runtime/piDurable/durableDesktop.ts) in the Agent adapter. Offer an optional `server/agent/pi-durable` factory for bounded sections and observers. Resolve by runtime, Agent, session, workspace, permission, child scope and extension revision. Namespace installed extensions and include their fingerprint in connection reuse. Use actual submission-to-entry mapping for each input, including tool continuations. Child Agents inherit only explicitly allowed contributions. Never expose raw Harness, synchronous transactions or approval overrides. Pin compatible revisions or pause unfinished work. Defer unrestricted transforms, wraps, durable documents and native task registration until fork, retry, retirement and recovery semantics are proven.

### MCP contributions

Official packages still reject hosted MCP declarations. The [per-Agent mounting decision](./2026-12-29-official-plugin-hosted-mcp.md) covers runtime registration and Tools. GitHub registers `review` for read-only PR lookups. Independent servers in other package formats keep their existing `mcp.json`, historical `mcpServers`, stdio, Streamable HTTP, SSE and MCPB/DXT import paths.

The host creates and closes connections on demand without opening a public listener. Reject duplicate component keys. Do not retain a mutable current session in shared services. Installing a server does not mount it for any Agent.

The diagram and table describe future extensions. Official packages currently support Tools through the Agent bridge. Resources, Prompts, Apps, Tasks and Events remain deferred.

```text
PR page -> plugin RPC --------> GitHub domain service <------ hosted review server
                                         |                          ^
                                  commit draft                      |
                                         |                  scoped tool call
                              notify -> re-read                     |
                                         |                          |
                                      PR page           Agent bridge / MCP App
```

| Capability | Execution and fallback |
| --- | --- |
| Tools, Resources, Prompts | Negotiate per connection. Use the [Agent bridge](../../../../src/main/ai/mcp/createMcpBridgeServer.ts) for one model-visible route per operation, PR reads, scoped diff resources and opt-in templates. Recheck user, model and App audiences independently. Never silently broaden access when support is missing. |
| [Apps](../feature/2026-11-24-desktop-mcp-apps.md) | Bind isolated HTML to the recorded call, conversation, server identity and declared resource. Restrict App-only actions and network origins. Reopening reads the UI without repeating a write. Keep plain summaries when disabled. The native page and App edit one draft. |
| [Tasks](../feature/2026-12-16-mcp-tasks-agent-native.md) | For a long scan, monitor the handle, wait briefly or detach, handle input, expiry, cancellation and wakeup. A saved handle alone cannot recover an in-memory server task. Reattach only to a verifiable execution. Initially return `reviewId` and use read-only `open_review` for the App. Direct asynchronous App binding requires durable call provenance. |
| [Events](../feature/2026-12-16-mcp-events-agent-native.md) | Expose selected facts with filter and payload schemas, account scope and stable event IDs. Support once, limited lifetime and persistent subscriptions via stream or poll. Deduplicate, checkpoint, throttle and treat payloads as untrusted. Desktop delivery needs no webhook. Pause on identity changes. |

An MCP task tracks an operation already submitted. An event reports a fact that may happen later. Agent tasks express user goals, Pi tasks run Harness steps and Cherry jobs schedule or monitor work. Correlate identifiers instead of scheduling the same operation repeatedly. Plugin disablement closes App interaction and stops new delivery. Distinguish remote continuation, confirmed cancellation and unknown outcome. Never resubmit a write just because a connection closed.

The original sketch tied a typed provider to a manifest-generated component reference so the host could reject undeclared factories. That path never shipped. The new proposal binds the factory to a verified activation and keeps one server instance per connection with access to the shared GitHub service.

Keep [MCP Apps](https://modelcontextprotocol.io/extensions/apps/overview), [Tasks](https://modelcontextprotocol.github.io/ext-tasks/specification/2026-07-28/tasks.html) and [Events Beta](https://github.com/modelcontextprotocol/ext-events/blob/main/specification/beta/events/events.mdx) protocol details in adapters. A missing extension preserves plain tool output or reports the unsupported operation. No automatic public port, remote callback, or grant to another desktop client.

### Merge, summarize and archive

GitHub owns a single PR observation per account, host and repository identity. Reconcile tracked reviews on activation, refresh, network recovery, bounded background sync and idle. The page may be closed. Only confirmed `MERGED` qualifies, including web and queued merges eventually observed. `accepted`, `queued`, closed without merge and failed reads never qualify. Publish one MCP source per fact, either the plugin server or an explicit adapter to [cherry-events](../../../../src/main/ai/mcp/events/internalEventRegistry.ts). Never mirror the entire internal bus or echo events back.

1. User opt-in authorizes automatic archive only for dedicated reviews created through this plugin. Move binding and progress out of `pr_agent_sessions` cache. Key work by account, repository, PR, merge identity, session and binding revision. Persist pending intent before notification. Legacy cache only aids display. Reconcile interrupted creation against host provenance. Missing or conflicting evidence requires manual handling.
2. Deterministic cleanup needs no model call. If a matching subscription requests a final summary in this session, the subscription owner must first record pending delivery and coordinate admission with the Agent domain. Wait for the resulting work to settle. Emitting an event is not proof of delivery. Without a reliable checkpoint, leave the review pending, never race a timeout. A persistent trigger opening a separate session has its own lifecycle.
3. A proposed scoped `api.agent.sessions.archive` command shares coordination with new work admission. Under the session lock recheck grants, provenance, unchanged purpose and binding, linked tasks, child work, terminals, approvals, pending delivery and MCP wakeups. Busy means retry after reconciliation without cancellation. A turn ending alone is insufficient. Never call the permanent `requestDeletion` dialog. Record completion with the archive commit so a crash or manual restore cannot archive twice. Rebinding needs new consent.
4. Preserve [environment references](2026-12-03-plugin-derived-workspaces.md) throughout recoverable archive. Only after purge and zero references may automatic cleanup ask Git to release an unclaimed managed path without force. Retain on dirty files, unpushed commits, submodule risks, locks, unknown state or unavailable Git. Never delete a remote branch here. Ignored files can be lost on clean removal. Immediate release requires a separate restore decision covering history-only access and explicit replacement of the execution directory.

### Migration, enforcement and evolution

1. Freeze contracts and generate schemas. Prove loading in a packaged, isolated profile before distribution. Exclude Git and GitHub from both static bootstraps, host aliases and source scans in that build. Keep the stable build unchanged during trials. Test SDK identity, rules against internal imports, styling, portals, settings, translations, commands, Issues, PR inbox, diff, header, drawer and right panel.
2. Exercise local lifecycle, then GitHub releases, two compatible versions, interrupted updates and emergency revocation. Develop structured input and a read-only hosted tool in parallel after contract review. Add shared drafts and Apps, then tasks, subscriptions and archive. Keep unsupported optional capabilities off. A second plugin should supply a manifest, endpoint and domain implementation without adding a manager switch or a Harness-specific tool duplicate.
3. Before removing static registration, verify release history. For known `builtin.github` installations preserve disabled intent. Offer consent before downloading and executing the verified successor. Keep data and retry on refusal, conflicts or offline startup. Migrate settings, entity references and protected secrets idempotently, never old grants. Keep `CHERRY_HOME/repos` and Git's worktrees through host-owned path mapping. Remove the `data/repos` fallback. Never move user repositories. Reject duplicate registration.

## Alternatives considered

- An inner ZIP duplicates packaging, verification and storage formats. Keeping the downloaded npm bytes also supports offline use. Old experimental nested packages require a fresh install.
- Separate API packages add release coordination. Host mappings for contract IDs and modules tie each new domain to a host release. Bundling public exports duplicates some code and requires rebuilding consumers to pick up contract fixes.
- Bundling GitHub indefinitely couples fixes to client releases. Fully isolated execution reduces trust but needs separate React, filesystem and CLI integration. A signature alone cannot supply isolation.
- The first release used a signed catalog and restart activation to keep one recoverable commit point. Reviewed live updates reuse that point. A separate marketplace, per-plugin polling and a version ledger would add infrastructure and failure modes.
- Routing every page through MCP or every change through a blocking hook ties view lifetime to execution. Broadcasting cleanup commands loses admission and retry semantics. Prefer explicit domain commands, scoped notifications and state reconciliation.

## Verification

These entries retain the original acceptance targets and verification owners. [External plugin UI](2026-12-27-plugin-ui-surfaces.md) owns the independent UI scenario in AC6. Do not restore external React linking to meet it.

- AC1 — A single manifest determines IDs across both modules, npm distribution and catalog. Conflicting ownership, duplicate components and incompatible host or SDK versions fail before activation. Consumers load without host domain mappings. Builds reject direct and transitive imports of peer implementations. Server and UI loaders reject modules created outside the host SDK even when ID and version match. (verification: contract tests, SDK owner)
- AC2 — Repeated CI builds produce identical schemas. With identical inputs and source revision, CI must produce byte-identical tarballs under `umask 022` and `umask 077`. Anonymous tag reads succeed. CLI, CI and offline host agree on valid and invalid fixtures including unknown native versions. CI selects two different plugins by manifest ID. Unknown or duplicate IDs, changed manifests and nonidentical archives fail before publication. A finished server without build metadata passes. Invalid module imports fail during packing and archive verification. The Vite adapter and the independent linker agree on server imports. A build without Vite passes the same artifact checks. (verification: release workflow, build owner)
- AC3 — Tampered bytes, stale catalogs, wrong npm identities or integrity values, untrusted catalog signatures, development keys, duplicate JSON keys, traversal and expansion attacks fail before execution. (verification: adversarial package fixtures, release security owner)
- AC4 — The installed tarball matches the download byte for byte. Concurrent install confirmations commit once. Cancellation, offline restart, disable, re-enable and uninstall preserve user files. Parent toggles preserve server choices. Every window rejects stale handles. (verification: SQLite and Electron, platform owner)
- AC5 — Declining expanded access keeps the old release. Interrupting staging, trial, commit and cleanup yields one consistent installation and MCP projection or a safe disabled state. Revoked releases never start. (verification: fault injection, installation owner)
- AC6 — A packaged host without static GitHub loads the independent UI once, preserves all review surfaces in two windows and both themes, and supports remote browsing without Git. (verification: before and after Electron captures, GitHub UI owner)
- AC7 — Unique markers in actual Harness requests show no cross-input, retry, child, navigation or revocation leaks. Cover queued inputs, identical text, restart and Pi extension replacement. (verification: runtime request traces, Agent owner)
- AC8 — A mounted Agent and its delegated tasks each see the tool once. Child calls follow normal MCP approval. Unmounted Agents, App-only actions and changed accounts cannot bypass authorization. (verification: Pi and Claude Code integration, MCP policy owner)
- AC9 — Closing the page during a scan still allows one wakeup. Restart reattaches without resubmission when supported. App edits survive reopening the native page. History never repeats a write. (verification: task and App integration, MCP owner)
- AC10 — Local, web, queued and duplicate merge observations converge after interruption. Basic archive makes no model call. Requested summaries finish first. Restore does not trigger a second archive. (verification: delivery races, GitHub and Agent owners)
- AC11 — Active work and linked tasks block automatic archive. Recoverable, shared, dirty, unpushed or unverifiable worktrees survive cleanup. (verification: real Git repositories and SQLite, Workspace owner)
- AC12 — Migration retries preserve disabled intent, associations with verified provenance, checkouts and history. Conflicts do not transfer ownership. Reinstallation requests fresh consent. (verification: populated profile upgrade, migration owner)

## Consequences
A compromised signing environment could authorize native code. Production requires separate npm and catalog authority, rotation, expiry and revocation drills. Offline clients can retain vulnerable versions. Shared host exports constrain independent upgrades. Require a compatible client before expanding that surface. No automatic archive ships without durable provenance and delivery coordination. A disconnected external task may require manual recovery. Locking, ignored files and shared checkouts make aggressive worktree deletion unsafe.
