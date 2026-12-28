import { expect, it } from 'vitest'

import { lintSources } from './lint-fixture'

function warmErrors(files: Record<string, string>) {
  return lintSources(files, { denyWarnings: true })
    .diagnostics.filter((d) => d.code.startsWith('mcp-warm('))
    .sort((left, right) => left.filename.localeCompare(right.filename) || left.line - right.line)
}

it('rejects direct warmToolsCache calls in src/main/ai outside audited bounded warmers', () => {
  const probe = `export async function start(catalog: { warmToolsCache(id: string): Promise<void> }) {
  await catalog.warmToolsCache('s1')
  await catalog?.warmToolsCache('s2')
  await catalog['warmToolsCache']('s3')
}\n`

  const errors = warmErrors({
    'src/main/ai/runtime/piDurable/probe.ts': probe,
    'src/main/ai/tools/probe.ts': probe,
    'src/main/ai/mcp/McpCatalogService.ts': probe,
    'src/main/ai/runtime/agentMcpServers.ts': probe,
    'src/main/ai/runtime/claudeCode/mcpCatalog.ts': probe,
    'src/main/ai/tools/adapters/aiSdk/mcp/resolveAssistantMcpTools.ts': probe
  })

  expect(errors.map((d) => [d.filename, d.code, d.line])).toEqual([
    ['src/main/ai/runtime/piDurable/probe.ts', 'mcp-warm(no-direct-warm-tools-cache)', 2],
    ['src/main/ai/runtime/piDurable/probe.ts', 'mcp-warm(no-direct-warm-tools-cache)', 3],
    ['src/main/ai/runtime/piDurable/probe.ts', 'mcp-warm(no-direct-warm-tools-cache)', 4],
    ['src/main/ai/tools/probe.ts', 'mcp-warm(no-direct-warm-tools-cache)', 2],
    ['src/main/ai/tools/probe.ts', 'mcp-warm(no-direct-warm-tools-cache)', 3],
    ['src/main/ai/tools/probe.ts', 'mcp-warm(no-direct-warm-tools-cache)', 4]
  ])
})
