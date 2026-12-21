import type { McpServer } from '@shared/data/types/mcpServer'
import { BuiltinMcpServerNames } from '@shared/utils/mcp'

// Only dedicated service origins. Paths and queries can contain credentials and must stay in Main.
const hosted = {
  'https://mcp.tavily.com': 'tavily',
  'https://mcp.exa.ai': 'exa',
  'https://mcp.firecrawl.dev': 'firecrawl',
  'https://mcp.jina.ai': 'jina',
  'https://search-mcp.parallel.ai': 'parallel',
  'https://task-mcp.parallel.ai': 'parallel',
  'https://mcp.qveris.ai': 'qveris'
} as const

const local = {
  [BuiltinMcpServerNames.braveSearch]: 'brave',
  [BuiltinMcpServerNames.difyKnowledge]: 'dify',
  [BuiltinMcpServerNames.didiMcp]: 'didi',
  [BuiltinMcpServerNames.fetch]: 'fetch',
  [BuiltinMcpServerNames.filesystem]: 'filesystem',
  [BuiltinMcpServerNames.memory]: 'memory',
  [BuiltinMcpServerNames.python]: 'python',
  [BuiltinMcpServerNames.sequentialThinking]: 'sequentialThinking',
  [BuiltinMcpServerNames.browser]: 'browser',
  [BuiltinMcpServerNames.hub]: 'hub'
} as const

export type McpConnector = (typeof hosted)[keyof typeof hosted] | (typeof local)[keyof typeof local] | 'kling' | 'flomo'

/** Display attribution for a configured server snapshot. Never use it to route or authorize a call. */
export function resolveMcpConnector(server: Pick<McpServer, 'name' | 'type' | 'baseUrl'>): McpConnector | undefined {
  if (server.type === 'inMemory' && Object.hasOwn(local, server.name)) return local[server.name as keyof typeof local]
  if (!server.baseUrl || (server.type !== 'streamableHttp' && server.type !== 'sse')) return
  const url = URL.parse(server.baseUrl)
  if (!url || url.protocol !== 'https:' || url.username || url.password) return
  if (Object.hasOwn(hosted, url.origin)) return hosted[url.origin as keyof typeof hosted]
  if (url.origin === 'https://flomoapp.com' && url.pathname === '/mcp') return 'flomo'
  if ((url.origin === 'https://kling.ai' || url.origin === 'https://klingai.com') && url.pathname === '/mcp/plugin')
    return 'kling'
  return undefined
}
