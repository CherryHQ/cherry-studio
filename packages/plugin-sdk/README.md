# `@cherrystudio/plugin-sdk`

Contract-only host platform SDK defining Cherry Studio's plugin runtime boundaries, typed Hook Tokens, typed Slot Tokens, typed Provider Tokens, oRPC helpers, and anchored host extension points.

## Choose the contract by who calls whom

| Intent | Where to look | Who owns the behavior |
| --- | --- | --- |
| Register a plugin, exchange RPC messages or manage storage | SDK root, `./server` and `./ui` | Plugin platform |
| Ask the host to perform an operation | The domain client supplied by the host | Host domain |
| Render host UI inside a page | Component exports under `./ui` or `./ui/agent` | Host UI |
| Let the host call your plugin | The slot, hook, provisioner or extension point declared by the host | Host declaring the call site |
| Use another plugin's capability | That plugin's published `./contract` entry | Providing plugin |
| Change one plugin's workflow or CLI invocation | Its own server or UI implementation | Consuming plugin |

Check [package exports](package.json) before importing. Use `@cherrystudio/plugin-sdk/api` for [host business contracts](../../.agents/notes/proposed/architecture/2026-12-02-plugin-module-boundaries.md). The entry exports types only. A trusted React page obtains the host client with `useAgentClient()` from `@cherrystudio/plugin-sdk/ui/agent`. If the hook returns `null`, disable dependent actions. Pass the required capability to plain TypeScript code. See the [Agent client proposal](../../.agents/notes/proposed/architecture/2026-12-17-agent-plugin-client.md) for session submission, component choices and migration. Importing a type never grants permission to call the host.

```ts
import type { AgentApi, AgentPageContext } from '@cherrystudio/plugin-sdk/api'

export function review(turns: AgentApi['turns'], sessionId: string, selection: AgentPageContext) {
  return turns.submit(sessionId, 'Review this selection', [selection])
}
```

The hook returns an `AgentClient` with Agent operations plus `workspaces` (`WorkspaceApi`) and `ui` (`UiApi`). The existing `./ui/agent` type exports forward to the same definitions. A successful submission indicates acceptance. Use the host conversation for live output.

A component can render a diff in a plugin page. A source registered with `agentDiffSourcePoint` lets the host request diff data. A plugin can use either path without exposing its private adapter. Follow the [renderer bridge rules](../../src/renderer/components/plugins/README.md) and the [main host lifecycle](../../src/main/services/plugins/README.md).

## Architectural invariants (Second-Plugin Test & Zero Drift)

Before changing any file in this package, verify that adding a second unrelated plugin (for example, a different VCS tool, a different code hosting vendor, or a non-coding domain plugin) requires **zero** edits to `packages/plugin-sdk`:

1. **Host-owned contracts only**: `packages/plugin-sdk` exports only host runtime primitives, domain clients and host-owned surfaces that have active host call sites (never speculative unanchored hooks, and never business-domain SPIs such as VCS or code hosting — those live in their owning plugin's `./contract` subpath).
2. **Single source of truth via `@cherrystudio/protocol`**: shared public value types and enums (such as right-panel presets/readiness and session scope projections) live in `packages/protocol` (zero runtime dependencies) and are consumed by both host code (`src/renderer`, `src/main`) and `packages/plugin-sdk` via `import type` / `export type`, preventing drift without making host core depend on `plugin-sdk`.
3. **Unified Token extensibility**: add hooks with `define*Hook`, UI slots with `defineSlot`, and server providers with `defineProvider<T>(id)` (exported from `.` so `./contract` subpaths stay runtime-neutral). Never introduce monolithic global maps (`ServerHookMap`, `UiSlotMap`, `ServerProviderMap`).
4. **Automatic plugin-scoped namespacing**: context keys (`plugin.<pluginId>.<key>`), i18n namespaces (`plugin:<pluginId>`), and persist caches (`plugin:<pluginId>:<key>`) are always scoped by `pluginId` in the host bridge rather than prefix allowlists.
5. **Fixture-only foundation tests**: keep unit and boundary tests free of real product plugin names; `tests/boundary/dependencies.test.ts` mechanically enforces dependency allowlists, sealed exports, zero runtime protocol imports, and zero domain or concrete plugin leaks across every file in `src/`.

## Checks for a new capability

- **Second consumer** — Show how another page supplies different context through the same API without a page-specific method.
- **Without chat UI** — Exercise the client with a session identifier and no mounted conversation. Check cancellation and rejected submission as well as success.
- **Ownership** — Disable the contributing plugin. Unrelated host operations and alternative providers must remain usable.
- **Enforcement** — Pair a rejected private import or copied type with a passing public-contract fixture. Use integration tests for behavior that static checks cannot infer.
