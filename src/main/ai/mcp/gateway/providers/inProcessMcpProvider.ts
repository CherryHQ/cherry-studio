import { Client } from '@modelcontextprotocol/client'
import {
  type CallToolResult,
  InMemoryTransport,
  type McpServer,
  type Server,
  type Tool
} from '@modelcontextprotocol/server'

import type { GatewayCallContext } from '../types'
import {
  DEFAULT_GATEWAY_IDLE_TIMEOUT_MS,
  DEFAULT_GATEWAY_MAX_TOTAL_TIMEOUT_MS,
  GatewayCallWaitTimer
} from '../waitTimer'

interface ConnectedServer {
  readonly server: McpServer | Server
  readonly client: Client
  dispose(): Promise<void>
}

/**
 * Connect one `McpServer` or `Server` to an in-process MCP `Client` once per gateway lease.
 * Avoids rebuilding MCP servers on every HTTP request while preserving exact Zod schemas and handlers.
 */
export async function connectInProcessMcpServer(
  name: string,
  createServer: () => McpServer | Server
): Promise<ConnectedServer> {
  const server = createServer()
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  const client = new Client({ name: `cherry-gateway-${name}`, version: '1.0.0' })
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)])

  let disposed = false
  const dispose = async () => {
    if (disposed) return
    disposed = true
    await Promise.allSettled([client.close(), server.close()])
  }
  return { server, client, dispose }
}

/** List tools from a connected in-process MCP server, normalizing `Tool` entries safely. */
export async function listInProcessTools(client: Client): Promise<Tool[]> {
  const result = await client.listTools()
  return result.tools
}

/** Invoke a tool on a connected in-process MCP server with progress forwarding and idle/total timeouts. */
export async function callInProcessTool(
  client: Client,
  name: string,
  args: Record<string, unknown>,
  signal: AbortSignal,
  options?: {
    readonly onProgress?: GatewayCallContext['onProgress']
    readonly idleTimeoutMs?: number
    readonly maxTotalTimeoutMs?: number
  }
): Promise<CallToolResult> {
  const idleTimeoutMs = options?.idleTimeoutMs ?? DEFAULT_GATEWAY_IDLE_TIMEOUT_MS
  const maxTotalTimeoutMs = Math.max(idleTimeoutMs, options?.maxTotalTimeoutMs ?? DEFAULT_GATEWAY_MAX_TOTAL_TIMEOUT_MS)
  const timer = new GatewayCallWaitTimer({ signal, idleTimeoutMs, maxTotalTimeoutMs, label: name })
  try {
    return await client.callTool(
      { name, arguments: args },
      {
        signal: timer.signal,
        timeout: maxTotalTimeoutMs,
        resetTimeoutOnProgress: true,
        maxTotalTimeout: maxTotalTimeoutMs,
        onprogress: (progress) => {
          timer.touch()
          void options?.onProgress?.(progress)
        }
      }
    )
  } finally {
    timer.dispose()
  }
}
