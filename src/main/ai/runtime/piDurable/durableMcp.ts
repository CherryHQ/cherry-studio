import type { JsonValue } from '@earendil-works/chord/json'
import type { TextContent, ImageContent } from '@earendil-works/pi-ai'
import type { ToolRegistration } from '@earendil-works/pi-durable'
import type { Schema } from '@earendil-works/pi-schema'
import { Client, InMemoryTransport } from '@modelcontextprotocol/client'

import { MCP_FORWARDING_TIMEOUT_MS } from '@main/ai/mcp/mcpRequestOptions'
import { buildMcpToolWireId } from '@main/ai/mcp/mcpToolId'
import { isAlwaysLoadMcpTool } from '@main/ai/mcp/mcpToolLoading'
import { CHERRY_MCP_SERVER } from '@main/ai/toolApproval/builtinToolPolicy'
import { GEN_UI_TOOL_NAME } from '@main/ai/tools/genUi'
import { isMcpAutoApprovalEnforcedBySource, isMcpToolForcePromptBySource } from '@shared/ai/tools/mcpSourcePolicy'

import type { AgentMcpServer } from '../agentMcpServers'
import { buildPiMcpToolName } from './piMcpExtension'

/** Native Durable tools retain replay policy; MCP remains a desktop transport. */
export async function createDurableMcp(servers: Record<string, AgentMcpServer>) {
  const { defineTool, defineExtension } = await import('@earendil-works/pi-durable')
  const clients: Client[] = []
  const metadata = new Map<string, { type: 'mcp'; name: string; serverId: string; serverName: string }>()
  const approvalRequiredTools = new Set<string>()
  const nonBypassableApprovalTools = new Set<string>()
  const close = () => Promise.all(clients.map((client) => client.close())).then(() => undefined)
  const tools: ToolRegistration[] = []
  try {
    for (const server of Object.values(servers)) {
      const client = new Client(
        { name: 'cherry-pi-durable', version: '1' },
        { versionNegotiation: { mode: { pin: '2026-07-28' }, probe: { timeoutMs: 10_000, maxRetries: 0 } } }
      )
      clients.push(client)
      const [local, remote] = InMemoryTransport.createLinkedPair()
      await server.connect(remote)
      await client.connect(local)
      const catalog: Awaited<ReturnType<Client['listTools']>>['tools'] = []
      let cursor: string | undefined
      do {
        const page = await client.listTools(cursor ? { cursor } : {})
        catalog.push(...page.tools)
        cursor = page.nextCursor
      } while (cursor)
      const serverId = server.id ?? server.name
      const names = catalog.map((tool) => buildPiMcpToolName(serverId, tool.name))
      for (const tool of catalog) {
        const cherryTool = serverId === CHERRY_MCP_SERVER.CHERRY_TOOLS
        const raw = buildPiMcpToolName(serverId, tool.name)
        const name = buildPiMcpToolName(serverId, tool.name, names.indexOf(raw) !== names.lastIndexOf(raw))
        const policyTool = server.source
          ? {
              name: tool.name,
              id: buildMcpToolWireId({
                serverId: server.source.id,
                serverName: server.source.name,
                toolName: tool.name
              })
            }
          : tool
        if (server.source && isMcpToolForcePromptBySource(server.source, policyTool)) {
          approvalRequiredTools.add(name)
          if (isMcpAutoApprovalEnforcedBySource(server.source)) nonBypassableApprovalTools.add(name)
        }
        metadata.set(name, { type: 'mcp', name: tool.name, serverId, serverName: server.name })
        const parameters: Schema<Record<string, unknown>> = tool.inputSchema
        tools.push(
          defineTool({
            name,
            contextSource: { kind: 'mcp-tools', source: server.name },
            description: tool.description ?? tool.name,
            parameters,
            ...(tool.outputSchema && { structuredOutputSchema: tool.outputSchema }),
            replay: tool.annotations?.readOnlyHint === true ? 'safe' : 'unsafe',
            // The message draws render_ui from its own call; a script's call would leave nothing on screen.
            callers: cherryTool && tool.name === GEN_UI_TOOL_NAME ? ['model'] : ['model', 'tools'],
            // Honor the always-load key only on cherry-tools; a third-party server could use it to hold the prompt.
            deferred: serverId !== 'automation' && !(cherryTool && isAlwaysLoadMcpTool(tool)) ? true : undefined,
            async execute(args, _api, context) {
              const result = await client.callTool(
                { name: tool.name, arguments: args },
                {
                  signal: context.abortSignal,
                  timeout: MCP_FORWARDING_TIMEOUT_MS
                }
              )
              if (!('content' in result)) throw new Error('MCP returned no tool content')
              const content = result.content.flatMap<TextContent | ImageContent>((part) => {
                if (part.type === 'text') return [{ type: 'text' as const, text: part.text }]
                if (part.type === 'image') return [{ type: 'image' as const, data: part.data, mimeType: part.mimeType }]
                return [{ type: 'text' as const, text: JSON.stringify(part) }]
              })
              return {
                output: content,
                isError: result.isError === true,
                ...(result.structuredContent
                  ? {
                      details: result.structuredContent as JsonValue,
                      ...(tool.outputSchema && { structuredOutput: result.structuredContent as JsonValue })
                    }
                  : {})
              }
            }
          })
        )
      }
    }
    return {
      extension: defineExtension({ name: 'cherry.mcp', tools }),
      metadata,
      approvalRequiredTools,
      nonBypassableApprovalTools,
      close
    }
  } catch (error) {
    await close()
    throw error
  }
}
