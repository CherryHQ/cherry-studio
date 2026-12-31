import { CallToolResultSchema } from '@modelcontextprotocol/core'
import { getToolName, isToolUIPart } from 'ai'
import * as z from 'zod'

import { application } from '@application'
import { agentService } from '@data/services/AgentService'
import { agentSessionMessageService } from '@data/services/AgentSessionMessageService'
import { agentSessionService } from '@data/services/AgentSessionService'
import { mcpServerService } from '@data/services/McpServerService'
import { mcpToolService } from '@data/services/McpToolService'
import { hydrateToolOutputMedia } from '@main/ai/contextBuild/toolMediaStore'
import { resolvePersistedToolOutput } from '@main/ai/messages/persistedToolOutput'
import { resolveAgentMcpServerIds } from '@main/ai/runtime/agentMcpServers'
import { buildPiMcpToolName } from '@main/ai/runtime/piDurable/piMcpExtension'
import { isMcpResourceAccessDisabled } from '@main/ai/tools/adapters/aiSdk/mcp/resolveAssistantMcpTools'
import { buildMcpToolWireId } from '@main/utils/mcpToolId'
import { extractAgentSessionId, isAgentSessionTopic } from '@shared/ai/agentSessionTopic'
import { McpAppResultMetadataSchema } from '@shared/ai/mcpApp'
import {
  forEachRecognizedToolMediaNode,
  hasPersistedToolMediaRef,
  persistedToolAudioRefSchema,
  persistedToolImageRefSchema,
  persistedToolResourceBlobSchema,
  persistedToolVideoRefSchema
} from '@shared/ai/toolMediaRef'
import { blobRefsOf, isPersistedToolOutput } from '@shared/ai/transport'
import type { McpServer } from '@shared/data/types/mcpServer'
import type { CherryMessagePart } from '@shared/data/types/message'
import type { InputFor } from '@shared/ipc/types'
import { isBrowserMcpServer } from '@shared/utils/mcp'

import { prepareMcpAppResource } from './mcpAppResource'
import { getMcpAppResourceUri, isMcpToolVisibleTo } from './mcpAppTool'

const appToolOutputSchema = CallToolResultSchema.and(z.object({ metadata: McpAppResultMetadataSchema }))
const appToolInputSchema = z.record(z.string(), z.unknown())
const MAX_APP_RESULT_BYTES = 4 * 1024 * 1024

function loadSourceMessage(
  topicId: string,
  messageId: string
): { sessionId: string; parts: readonly CherryMessagePart[] | undefined } {
  const sessionId = isAgentSessionTopic(topicId) ? extractAgentSessionId(topicId) : topicId
  if (!sessionId) throw new Error('MCP App result is unavailable')
  const message = agentSessionMessageService.getSessionMessage(sessionId, messageId)
  if (message.role !== 'assistant') throw new Error('MCP App result is unavailable')
  return { sessionId, parts: message.data.parts }
}

export async function loadMcpApp({ topicId, messageId, toolCallId }: InputFor<'mcp.app.open'>, signal: AbortSignal) {
  const source = loadSourceMessage(topicId, messageId)
  const part = source.parts?.find((candidate) => isToolUIPart(candidate) && candidate.toolCallId === toolCallId)
  if (!part || !isToolUIPart(part) || part.state !== 'output-available' || part.preliminary) {
    throw new Error('MCP App result is unavailable')
  }
  let output = part.output
  if (isPersistedToolOutput(output)) {
    const chars = blobRefsOf(output.$persistedToolOutput).reduce((sum, blob) => sum + blob.totalChars, 0)
    if (chars > MAX_APP_RESULT_BYTES) throw new Error('MCP App result is unavailable')
    output = await resolvePersistedToolOutput(output, { allowExcerpt: false })
  }
  if (hasPersistedToolMediaRef(output)) {
    let mediaBytes = 0
    forEachRecognizedToolMediaNode(output, (node) => {
      const direct =
        persistedToolImageRefSchema.safeParse(node).data ??
        persistedToolAudioRefSchema.safeParse(node).data ??
        persistedToolVideoRefSchema.safeParse(node).data
      if (direct) {
        mediaBytes += direct.bytes
        return
      }
      const resourceBlob = persistedToolResourceBlobSchema.safeParse(node).data
      if (resourceBlob) mediaBytes += resourceBlob.resource.blobRef.bytes
    })
    if (mediaBytes > MAX_APP_RESULT_BYTES) throw new Error('MCP App result is unavailable')
    try {
      output = await hydrateToolOutputMedia(output, { strict: true })
    } catch {
      throw new Error('MCP App result is unavailable')
    }
  }
  const { metadata, content, structuredContent, _meta, isError } = appToolOutputSchema.parse(output)
  const args = metadata.appInput
  if (isError || Buffer.byteLength(JSON.stringify([args, content, structuredContent, _meta])) > MAX_APP_RESULT_BYTES) {
    throw new Error('MCP App result is unavailable')
  }

  const app = metadata.app
  const runtime = application.get('McpRuntimeService')

  const verifyServerCommon = (server: McpServer) => {
    if (
      !server.isActive ||
      isBrowserMcpServer(server) ||
      runtime.getTaskServerIdentity(server.id)?.serverKey !== app.serverKey ||
      isMcpResourceAccessDisabled(server) ||
      !mcpToolService.resolveExternal(server, { name: app.toolName }).enabled
    ) {
      throw new Error('MCP App source is unavailable')
    }
  }

  const partName = getToolName(part)
  const wireName = partName === 'tool_invoke' ? appToolInputSchema.parse(part.input).name : partName
  const verifyToolIdentity = (server: McpServer) => {
    const legacyWireId = buildMcpToolWireId({ serverId: server.id, serverName: server.name, toolName: app.toolName })
    if (
      wireName === legacyWireId ||
      wireName === buildPiMcpToolName(server.name, app.toolName, false) ||
      wireName === buildPiMcpToolName(server.name, app.toolName, true)
    ) {
      return
    }
    throw new Error('MCP App tool identity changed')
  }

  const fetchAndPrepare = async (verifySource: () => McpServer) => {
    verifySource()
    const tools = await runtime.listTools(app.serverId, 'refresh')
    const tool = tools.find((candidate) => candidate.name === app.toolName)
    if (!tool || !isMcpToolVisibleTo(tool, 'model') || getMcpAppResourceUri(tool) !== app.resourceUri) {
      throw new Error('MCP App declaration changed')
    }
    signal.throwIfAborted()
    verifySource()
    const { contents } = await runtime.getResource({
      serverId: app.serverId,
      uri: app.resourceUri,
      signal,
      cacheMode: 'refresh'
    })
    verifySource()
    return prepareMcpAppResource(contents, app.resourceUri)
  }

  const agentId = agentSessionService.getById(source.sessionId).agentId
  if (!agentId) throw new Error('MCP App source is unavailable')
  const verifySource = () => {
    if (agentSessionService.getById(source.sessionId).agentId !== agentId) {
      throw new Error('MCP App source changed')
    }
    const agent = agentService.getAgent(agentId)
    if (!agent) throw new Error('MCP App source is unavailable')
    const server = mcpServerService.getById(app.serverId)
    verifyServerCommon(server)
    if (!resolveAgentMcpServerIds(agent).includes(server.id)) {
      throw new Error('MCP App source is unavailable')
    }
    verifyToolIdentity(server)
    return server
  }

  const resource = await fetchAndPrepare(verifySource)
  return {
    sourceKind: 'agent-session' as const,
    agentId,
    sessionId: source.sessionId,
    serverId: app.serverId,
    verifySource,
    resource,
    args,
    result: { content, structuredContent, _meta }
  }
}
