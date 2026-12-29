---
description: Developer reference for @cherrystudio/agent-runtime* packages — unified AgentRuntime lifecycle, open-time configuration, measured RuntimeCapabilities, MCP resume policy, and per-harness adapters
sources:
  - packages/agent-runtime/src
  - packages/agent-runtime-acp/src
  - packages/agent-runtime-claude-code/src
  - packages/agent-runtime-pi/src
  - packages/agent-runtime-pi-durable/src
  - packages/agent-runtime-codex/src
  - packages/agent-runtime-cursor/src
---

# Agent Runtime Packages

This reference describes how internal and external developers consume and extend the `@cherrystudio/agent-runtime*` packages. For Cherry Desktop's host/driver layer see [Agent Session Runtime](./agent-session-runtime.md); for local CLI settings and desktop process pooling see [Local Agent Runtime](./local-agent-runtime.md).

## Package layout

| Package | Role | Entry points |
|---|---|---|
| `@cherrystudio/agent-runtime` | Harness-neutral contracts (`AgentRuntime`, `ThreadHandle`, `RuntimeCapabilities`), `ThreadFeed`, `RuntimeMessageStream`, `createResourcePool`, Node stdio launcher | `.`, `./cli`, `./stdio`, `./tools` |
| `@cherrystudio/agent-runtime-acp` | ACP v1 runtime (`createAcpRuntime`, `createAcpRuntimePool`), stdio host bridge (`connectAcpStdio`, `connectAcpManagementStdio`), profile descriptors, tool projection | `./v1`, `./profile`, `./tools` |
| `@cherrystudio/agent-runtime-<harness>-acp` | Harness-specific ACP CLI preset (`./cli`) with measured `capabilities` and optional protocol adapter (`.`) | `.`, `./cli` |
| `@cherrystudio/agent-runtime-claude-code` | Claude Agent SDK runtime (`createClaudeCodeRuntime`), `claudeCodeCapabilities`, warm process handoff | `.`, `./cli` |
| `@cherrystudio/agent-runtime-pi` | Native Pi RPC runtime (`createPiRuntime`), `piRuntimeCapabilities`, low-level protocol client (`startPiRpc`) | `.` |
| `@cherrystudio/agent-runtime-pi-durable` | Durable in-process Pi harness runtime (`createPiDurableRuntime`), `piDurableRuntimeCapabilities`, durable recovery/input lookup | `.` |
| `@cherrystudio/agent-runtime-codex` | Codex App Server session & pool (`CodexSession`), `codexRuntimeCapabilities`, tool projection | `.`, `./app-server-client`, `./cli`, `./launcher`, `./tools` |
| `@cherrystudio/agent-runtime-cursor` | Cursor SDK adapter, account/model helpers, `cursorRuntimeCapabilities` | `.`, `./cli`, `./tools` |

Browser-safe CLI metadata and `RuntimeCapabilities` types live under `@cherrystudio/agent-runtime/cli` and `@cherrystudio/agent-runtime-acp/profile` so renderer UIs can read preset declarations without importing Node or AI SDK code.

## Core contract

```ts
interface AgentRuntime<
  CreateOptions = never,
  OpenOptions = CreateOptions,
  Handle extends ThreadHandle = ThreadHandle
> {
  readonly capabilities?: RuntimeCapabilities
  create?(options: CreateOptions): Promise<OperationResult<Handle>>
  open(ref: Thread, options?: OpenOptions): Promise<OperationResult<Handle>>
  shutdown(): Promise<OperationResult<void>>
}
```

### Lifecycle boundaries

- **`Thread { backendId, id }`** — opaque native context identity scoped to a backend. Persist this object to reopen a conversation later.
- **`create(options)`** — starts a new native thread and returns `OperationResult<Handle>`.
- **`open(thread, options?)`** — accesses a live thread or restores a persisted thread using the supplied call-site configuration. Never silently creates a brand-new session when native storage is missing.
- **`ThreadHandle.release()`** — ends only this caller's access and stops its active observations; it does not delete native history or force-kill shared runtime processes.
- **`AgentRuntime.shutdown()`** — retires the runtime instance, drains observations, and joins owned transports. A failed join returns `{ status: 'unknown' }` and may be retried.
- **`OperationResult<T>`** — distinguishes `confirmed`, `rejected`, `unsupported`, and `unknown`. Network/process loss mid-operation yields `unknown`, never a fabricated rejection.

## Verified capabilities and pre-open validation

`RuntimeCapabilities` records only measured facts. Omitted fields mean unverified, never assumed supported.

```ts
interface RuntimeCapabilities {
  readonly refusedOptions?: Partial<Record<RuntimeSessionOptionKey, string>>
  readonly resumeSemantics?: Partial<Record<RuntimeSessionOptionKey, ResumeOptionSemantics>> & {
    readonly mcpServersMode?: 'replace' | 'merge' | 'reuse'
  }
  readonly mcpTransports?: readonly ('stdio' | 'http')[]
  readonly mcpToolsListChanged?: 'full' | 'additions' | 'none'
}
```

### Upfront option refusal

Call `findRefusedRuntimeOption(capabilities, operation, options)` before connecting or spawning a native process. Runtimes that accept `capabilities` (`createAcpRuntime`, `createClaudeCodeRuntime`, `createPiRuntime`) run this check automatically and return:

```ts
{
  status: 'unsupported',
  error: {
    operation: 'create' | 'open',
    code: 'unsupported-option:<key>',
    message: '<declared reason>'
  }
}
```

`refusedOptions.mcpServerCredentials` specifically guards any MCP server entry carrying non-empty HTTP `headers` or stdio `env`.

### MCP resume semantics

Use `canReuseProcessOnResume(capabilities, previousServers, nextServers)` to decide whether an already-live or shared process can safely restore a session when MCP servers change:

| `mcpServersMode` | Unchanged MCP | Add / same-name update | Remove / rename | Typical harnesses |
|---|---|---|---|---|
| `replace` | Reuse | Reuse | Reuse | Copilot, Kimi, MiniMax, Antigravity, Mistral Vibe, Poolside, Codex, Claude Code, Pi |
| `merge` | Reuse | Reuse | **Fresh process** | Goose |
| `reuse` | Reuse | **Fresh process** | **Fresh process** | Qwen, Z Code |
| Omitted (unverified) | Reuse | **Fresh process** | **Fresh process** | All other ACP presets |

## Usage patterns

### ACP runtime with call-site open and MCP resume fallback

```ts
import { runtimeId } from '@cherrystudio/agent-runtime'
import { createAcpRuntime } from '@cherrystudio/agent-runtime-acp/v1'
import { gooseCli } from '@cherrystudio/agent-runtime-goose-acp/cli'

const startRuntime = () =>
  createAcpRuntime({
    backendId: runtimeId<'backend'>('goose'),
    capabilities: gooseCli.capabilities,
    connect: () => host.acquireTransport(),
    callbacks: { permission: (req, ctx) => host.choosePermission(req, ctx) },
    report: console.error
  })

let runtime = startRuntime()

const created = await runtime.create({
  cwd: '/abs/workspace',
  mcpServers: [
    {
      type: 'http',
      name: 'browser',
      url: 'http://127.0.0.1:4101/mcp',
      headers: [{ name: 'Authorization', value: 'Bearer token-1' }]
    }
  ]
})
if (created.status !== 'confirmed') throw new Error(created.error.message)

const savedThread = created.value.thread
const outcome = await created.value.acp.runPrompt({
  inputId: runtimeId<'input'>('turn-1'),
  content: [{ type: 'text', text: 'Inspect the build failure' }]
})
await created.value.release()

// Later, restore with updated MCP configuration
const nextConfig = { cwd: '/abs/workspace', mcpServers: [] }
let reopened = await runtime.open(savedThread, nextConfig)
if (reopened.status === 'rejected' && reopened.error.code === 'fresh-process-required') {
  const fresh = startRuntime()
  reopened = await fresh.open(savedThread, nextConfig)
}
```

Key ACP behaviors:

- Cold `open(thread, config?)` negotiates `session/resume` by default and falls back to `session/load` (or prefers `session/load` when `harness.preferredRestore === 'load'`). When `config` is omitted, `loadConfiguration(thread)` is consulted.
- `AcpThreadHandle` is unified across all consumers: `observe`, `input.submit`, `acp.runPrompt`, `acp.executeCommand`, `acp.selectModel`, `acp.setMode`, `acp.setConfigOption`, `acp.state`, and `acp.observe` live on one handle interface.
- Callers that prefer synchronous incremental updates (including compaction, native-turn overlap buffering, background tasks, and post-settle continuation) can pass `events: AcpSessionEvents` or `events: 'per-session'` directly to `createAcpRuntime` (and per-call `{ events }` to `create`/`open`), or wrap a stdio stream with `connectAcpStdio`.
- For multiplexed shared processes, wrap `createAcpRuntime` in `createAcpRuntimePool(options, 'shared')` scoped to one backend configuration and trust boundary.

### Claude Code runtime

```ts
import { runtimeId } from '@cherrystudio/agent-runtime'
import { createClaudeCodeRuntime } from '@cherrystudio/agent-runtime-claude-code'

const runtime = createClaudeCodeRuntime({
  backendId: runtimeId<'backend'>('claude'),
  configDir: '/abs/claude-config'
})

const created = await runtime.create({ cwd: '/abs/workspace', mcpServers })
if (created.status !== 'confirmed') throw new Error(created.error.message)
const savedThread = created.value.thread
await runtime.shutdown()

// Cold reopen in a new runtime with call-site options (no load callback required)
const nextRuntime = createClaudeCodeRuntime({
  backendId: runtimeId<'backend'>('claude'),
  configDir: '/abs/claude-config'
})
const reopened = await nextRuntime.open(savedThread, { cwd: '/abs/workspace', mcpServers: updatedMcpServers })
```

### Pi RPC runtime

```ts
import { runtimeId } from '@cherrystudio/agent-runtime'
import { createPiRuntime } from '@cherrystudio/agent-runtime-pi'

const runtime = createPiRuntime({
  backendId: runtimeId<'backend'>('pi'),
  launch: { executable: 'pi', args: [], cwd: '/abs/workspace', env: process.env as Record<string, string> },
  report: console.error
})

const created = await runtime.create({
  mcpServers: [{ name: 'kb', url: 'http://127.0.0.1:3000/mcp', headers: { Authorization: 'Bearer ...' } }]
})

// Reopen an existing Pi session file via `--session`
const reopened = await runtime.open(savedThread, {
  sessionFile: '/abs/path/to/session.jsonl',
  mcpServers: updatedServers
})
await runtime.shutdown()
```

Use `startPiRpc(options)` only when you need direct access to full Pi 1.12.0 native RPC commands (`switch_session`, `fork`, `clone`, `get_tree`, `bash`, etc.) outside the common `AgentRuntime` surface.

### Resource placement and pooling

Use `createResourcePool(requested, preferred, factories)` from `@cherrystudio/agent-runtime` when sharing a multiplexed backend:

- Create one pool per backend configuration, credential set, and trust boundary.
- Return `{ ownership: 'owned', resource, close }` for processes owned by the pool, or `{ ownership: 'borrowed', resource }` for host-managed in-process objects.
- Keep leases open until dispatched work settles; a failed `release()` may be retried on the same lease.

## Adding or updating harness capabilities

1. Measure the real harness CLI or SDK behavior before adding any field to `capabilities` (never infer `replace` from protocol version alone).
2. Declare `capabilities` on the harness CLI preset (`packages/agent-runtime-<harness>-acp/src/cli.ts`) or runtime export (`<name>RuntimeCapabilities`).
3. Keep `processSharing` and `capabilities.resumeSemantics.mcpServersMode` consistent: desktop `AcpConnection` only reuses a shared process on session restore when `mcpServersMode === 'replace'`.
4. Add focused unit tests covering upfront option refusal and resume behavior in the owning package test suite.
