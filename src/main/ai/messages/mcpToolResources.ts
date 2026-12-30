import { EmbeddedResourceSchema } from '@modelcontextprotocol/core'
import { isToolUIPart, type UIMessage } from 'ai'

import type { McpResource, McpServerOrigin } from '@cherrystudio/protocol/domain/mcp'
import { persistedToolResourceBlobSchema, type PersistedResourceBlobRef } from '@shared/ai/toolMediaRef'

export type McpToolResource = McpResource & { blobRef?: PersistedResourceBlobRef }

export function mcpToolResourceKey(serverId: string, uri: string): string {
  return JSON.stringify([serverId, uri])
}

export function registerMcpToolResources(
  resources: Map<string, McpToolResource>,
  output: unknown,
  source: McpServerOrigin
): void {
  if (!output || typeof output !== 'object' || !('content' in output) || !Array.isArray(output.content)) return
  if ('isError' in output && output.isError) return
  for (const item of output.content) {
    const parsed = EmbeddedResourceSchema.safeParse(item)
    if (parsed.success) {
      const resource = parsed.data.resource
      resources.set(mcpToolResourceKey(source.serverId, resource.uri), {
        ...resource,
        ...source,
        name: resource.uri
      })
      continue
    }
    const persisted = persistedToolResourceBlobSchema.safeParse(item)
    if (!persisted.success) continue
    const { uri, mimeType, blobRef } = persisted.data.resource
    resources.set(mcpToolResourceKey(source.serverId, uri), {
      uri,
      mimeType: mimeType ?? blobRef.mimeType,
      blobRef,
      ...source,
      name: uri
    })
  }
}

/** Only assistant tool results grant access; user text and tool arguments never do. */
export function collectMcpToolResources(messages: UIMessage[]): Map<string, McpToolResource> {
  const resources = new Map<string, McpToolResource>()
  for (const message of messages) {
    if (message.role !== 'assistant') continue
    for (const part of message.parts) {
      if (!isToolUIPart(part) || part.state !== 'output-available') continue
      const output = part.output
      if (!output || typeof output !== 'object' || !('metadata' in output)) continue
      const metadata = output.metadata
      if (!metadata || typeof metadata !== 'object' || !('type' in metadata) || metadata.type !== 'mcp') continue
      if (!('serverId' in metadata) || typeof metadata.serverId !== 'string') continue
      if (!('serverName' in metadata) || typeof metadata.serverName !== 'string') continue
      registerMcpToolResources(resources, output, { serverId: metadata.serverId, serverName: metadata.serverName })
    }
  }
  return resources
}
