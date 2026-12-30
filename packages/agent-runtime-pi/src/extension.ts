import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import * as z from 'zod'

const DEFAULT_TOOL_CALL_TIMEOUT_MS = 60_000

const configuration = z.object({
  nonce: z.string(),
  servers: z.array(
    z.object({
      name: z.string().regex(/^[\w-]+$/),
      url: z.url({ protocol: /^https?$/ }),
      headers: z.record(z.string(), z.string()).optional(),
      timeoutMs: z.number().int().positive().optional()
    })
  )
})

// Pi reloads extensions on session navigation. Keep headers out of spawned shell environments.
const configKey = Symbol.for('@cherrystudio/agent-runtime-pi/http-tools')
const owner = process as NodeJS.Process & { [configKey]?: z.infer<typeof configuration> }

export default function registerHttpTools(api: unknown) {
  const pi = api as ExtensionAPI
  const raw = process.env.CHERRY_PI_MCP
  delete process.env.CHERRY_PI_MCP
  if (raw) owner[configKey] = configuration.parse(JSON.parse(raw))
  const config = owner[configKey]
  if (!config) return
  const { servers, nonce } = config
  const clients = new Map<Client, StreamableHTTPClientTransport>()
  const close = async () => {
    await Promise.allSettled(
      [...clients].map(async ([client, transport]) => {
        try {
          await transport.terminateSession()
        } finally {
          await client.close()
        }
      })
    )
    clients.clear()
  }
  pi.on('session_shutdown', close)
  pi.on('session_start', async (_, ctx) => {
    const names = new Set<string>()
    try {
      for (const server of servers) {
        const client = new Client({ name: 'cherry-pi', version: '1' })
        const transport = new StreamableHTTPClientTransport(new URL(server.url), {
          requestInit: { headers: server.headers, redirect: 'error' }
        })
        clients.set(client, transport)
        await client.connect(transport)
        let cursor: string | undefined
        do {
          const page = await client.listTools({ cursor })
          for (const tool of page.tools) {
            const name = 'mcp__' + server.name + '__' + tool.name.replace(/[^\w-]/g, '_')
            if (names.has(name)) throw new Error('Duplicate MCP tool name')
            names.add(name)
            pi.registerTool({
              name,
              label: tool.name,
              description: tool.description || tool.name,
              parameters: tool.inputSchema,
              async execute(_, args, signal) {
                const result = await client.callTool(
                  { name: tool.name, arguments: args as Record<string, unknown> },
                  { signal, timeout: server.timeoutMs ?? DEFAULT_TOOL_CALL_TIMEOUT_MS }
                )
                const content = result.content.map((item) =>
                  item.type === 'text' || item.type === 'image'
                    ? item
                    : { type: 'text' as const, text: JSON.stringify(item) }
                )
                if (result.isError)
                  throw new Error(
                    content.map((item) => (item.type === 'text' ? item.text : '')).join('\n') || 'MCP tool failed'
                  )
                return { content, details: result.structuredContent }
              }
            })
          }
          cursor = page.nextCursor
        } while (cursor)
      }
      ctx.ui.notify(nonce + ':ready')
    } catch {
      await close()
      ctx.ui.notify(nonce + ':failed', 'error')
    }
  })
}
