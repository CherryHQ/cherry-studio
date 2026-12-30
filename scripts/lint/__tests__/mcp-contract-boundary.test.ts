import { expect, it } from 'vitest'

import { lintSources } from './lint-fixture'

function contractErrors(files: Record<string, string>) {
  return lintSources(files, { denyWarnings: true })
    .diagnostics.filter((d) => d.code.startsWith('mcp-contract('))
    .sort((left, right) => left.filename.localeCompare(right.filename) || left.line - right.line)
}

it('rejects connecting MCP queries on runtime, approval, and tool hot paths', () => {
  const probe = `export async function probe(
  application: { get(name: 'McpRuntimeService'): { listTools(id: string): Promise<unknown>; getServerCapabilities(id: string): Promise<unknown>; getServerVersion(id: string, opts: { mode: 'connect' | 'connected-only' }): Promise<unknown>; getConnectedServerCapabilities(id: string): unknown } }
) {
  const runtime = application.get('McpRuntimeService')
  runtime.getConnectedServerCapabilities('s1')
  await runtime.getServerVersion('s1', { mode: 'connected-only' })
  await runtime.getServerCapabilities('s1')
  await runtime.getServerVersion('s1', { mode: 'connect' })
  await runtime.listTools('s1')
  await application.get('McpRuntimeService').listTools('s1')
}\n`

  const errors = contractErrors({
    'src/main/ai/runtime/piDurable/probe.ts': probe,
    'src/main/ai/toolApproval/probe.ts': probe,
    'src/main/features/apiGateway/probe.ts': probe
  })

  expect(errors.map((d) => [d.filename, d.code, d.line])).toEqual([
    ['src/main/ai/runtime/piDurable/probe.ts', 'mcp-contract(no-connecting-mcp-in-hot-path)', 7],
    ['src/main/ai/runtime/piDurable/probe.ts', 'mcp-contract(no-connecting-mcp-in-hot-path)', 8],
    ['src/main/ai/runtime/piDurable/probe.ts', 'mcp-contract(no-connecting-mcp-in-hot-path)', 9],
    ['src/main/ai/runtime/piDurable/probe.ts', 'mcp-contract(no-connecting-mcp-in-hot-path)', 10],
    ['src/main/ai/toolApproval/probe.ts', 'mcp-contract(no-connecting-mcp-in-hot-path)', 7],
    ['src/main/ai/toolApproval/probe.ts', 'mcp-contract(no-connecting-mcp-in-hot-path)', 8],
    ['src/main/ai/toolApproval/probe.ts', 'mcp-contract(no-connecting-mcp-in-hot-path)', 9],
    ['src/main/ai/toolApproval/probe.ts', 'mcp-contract(no-connecting-mcp-in-hot-path)', 10]
  ])
})

it('rejects raw mcp.tools.* shared cache reads outside McpCatalogService', () => {
  const probe = `export function read(cache: { getShared(key: string): unknown }, id: string) {
  cache.getShared('mcp.tools.static')
  cache.getShared(\`mcp.tools.\${id}\`)
  cache.getShared('other.key')
}\n`

  const errors = contractErrors({
    'src/main/ai/runtime/probe.ts': probe,
    'src/main/ai/mcp/McpCatalogService.ts': probe
  })

  expect(errors.map((d) => [d.filename, d.code, d.line])).toEqual([
    ['src/main/ai/runtime/probe.ts', 'mcp-contract(no-raw-mcp-tools-cache)', 2],
    ['src/main/ai/runtime/probe.ts', 'mcp-contract(no-raw-mcp-tools-cache)', 3]
  ])
})

it('requires an explicit timeout option on MCP SDK client.callTool calls', () => {
  const probe = `export async function invoke(
  client: { callTool(params: Record<string, unknown>, options?: Record<string, unknown>): Promise<unknown> },
  runtime: { callTool(args: { serverId: string; name: string }): Promise<unknown> },
  signal: AbortSignal
) {
  await client.callTool({ name: 'echo' })
  await client.callTool({ name: 'echo' }, { signal })
  await client.callTool({ name: 'echo' }, { signal, timeout: 60_000 })
  await runtime.callTool({ serverId: 's1', name: 'echo' })
}\n`

  const errors = contractErrors({
    'src/main/ai/runtime/piDurable/probe.ts': probe,
    'packages/agent-runtime-pi/src/probe.ts': probe
  })

  expect(errors.map((d) => [d.filename, d.code, d.line])).toEqual([
    ['packages/agent-runtime-pi/src/probe.ts', 'mcp-contract(require-call-tool-timeout)', 6],
    ['packages/agent-runtime-pi/src/probe.ts', 'mcp-contract(require-call-tool-timeout)', 7],
    ['src/main/ai/runtime/piDurable/probe.ts', 'mcp-contract(require-call-tool-timeout)', 6],
    ['src/main/ai/runtime/piDurable/probe.ts', 'mcp-contract(require-call-tool-timeout)', 7]
  ])
})

it('rejects discarded MCP event subscriptions while allowing retained disposables', () => {
  const probe = `export function bind(
  catalog: { onToolsCacheUpdated(fn: () => void): { dispose(): void } },
  runtime: { onCatalogChanged(fn: () => void): { dispose(): void }; onResourceUpdated(fn: () => void): { dispose(): void } },
  registerDisposable: (d: { dispose(): void }) => void
) {
  catalog.onToolsCacheUpdated(() => {})
  runtime.onCatalogChanged(() => {})
  runtime.onResourceUpdated(() => {})
  const sub = catalog.onToolsCacheUpdated(() => {})
  registerDisposable(runtime.onCatalogChanged(() => {}))
  return sub
}\n`

  const errors = contractErrors({
    'src/main/ai/runtime/piDurable/probe.ts': probe
  })

  expect(errors.map((d) => [d.filename, d.code, d.line])).toEqual([
    ['src/main/ai/runtime/piDurable/probe.ts', 'mcp-contract(no-discarded-mcp-subscription)', 6],
    ['src/main/ai/runtime/piDurable/probe.ts', 'mcp-contract(no-discarded-mcp-subscription)', 7],
    ['src/main/ai/runtime/piDurable/probe.ts', 'mcp-contract(no-discarded-mcp-subscription)', 8]
  ])
})
