import { CallToolResultSchema } from '@modelcontextprotocol/core'
import { getToolName, isToolUIPart } from 'ai'
import * as z from 'zod'

import { application } from '@application'
import { agentService } from '@data/services/AgentService'
import { agentSessionMessageService } from '@data/services/AgentSessionMessageService'
import { agentSessionService } from '@data/services/AgentSessionService'
import { assistantDataService } from '@data/services/AssistantService'
import { mcpServerService } from '@data/services/McpServerService'
import { messageService } from '@data/services/MessageService'
import { topicService } from '@data/services/TopicService'
import { resolvePersistedToolOutput } from '@main/ai/messages/persistedToolOutput'
import { resolveAgentMcpServerIds } from '@main/ai/runtime/agentMcpServers'
import { buildPiMcpToolName } from '@main/ai/runtime/piDurable/piMcpExtension'
import {
  isMcpResourceAccessDisabled,
  resolveServersForAssistant
} from '@main/ai/tools/adapters/aiSdk/mcp/resolveAssistantMcpTools'
import { extractAgentSessionId, isAgentSessionTopic } from '@shared/ai/agentSessionTopic'
import { isMcpToolDisabledBySource } from '@shared/ai/tools/mcpSourcePolicy'
import { blobRefsOf, isPersistedToolOutput } from '@shared/ai/transport'
import { isDataApiNotFoundError } from '@shared/data/api/errors'
import type { McpServer } from '@shared/data/types/mcpServer'
import type { CherryMessagePart } from '@shared/data/types/message'
import type { InputFor } from '@shared/ipc/types'
import { McpAppResultMetadataSchema } from '@shared/types/mcpApp'
import { getEffectiveMcpMode, isBrowserMcpServer } from '@shared/utils/mcp'

import { prepareMcpAppResource } from './mcpAppResource'
import { getMcpAppResourceUri, isMcpToolVisibleTo } from './mcpAppTool'
import { buildMcpToolWireId } from './mcpToolId'

const appToolOutputSchema = CallToolResultSchema.and(z.object({ metadata: McpAppResultMetadataSchema }))
const appToolInputSchema = z.record(z.string(), z.unknown())
const MAX_APP_RESULT_BYTES = 4 * 1024 * 1024

type SourceMessage =
  | { kind: 'topic'; topicId: string; parts: readonly CherryMessagePart[] | undefined }
  | { kind: 'agent-session'; sessionId: string; parts: readonly CherryMessagePart[] | undefined }

function loadSourceMessage(topicId: string, messageId: string): SourceMessage {
  if (isAgentSessionTopic(topicId)) {
    const sessionId = extractAgentSessionId(topicId)
    if (!sessionId) throw new Error('MCP App result is unavailable')
    const message = agentSessionMessageService.getSessionMessage(sessionId, messageId)
    if (message.role !== 'assistant') throw new Error('MCP App result is unavailable')
    return { kind: 'agent-session', sessionId, parts: message.data.parts }
  }

  try {
    const message = messageService.getById(messageId)
    if (message.topicId !== topicId || message.role !== 'assistant') {
      throw new Error('MCP App result is unavailable')
    }
    return { kind: 'topic', topicId, parts: message.data.parts }
  } catch (error) {
    if (!isDataApiNotFoundError(error)) throw error
    const message = agentSessionMessageService.getSessionMessage(topicId, messageId)
    if (message.role !== 'assistant') throw new Error('MCP App result is unavailable')
    return { kind: 'agent-session', sessionId: topicId, parts: message.data.parts }
  }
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
      runtime.getServerKey(server) !== app.serverKey ||
      isMcpResourceAccessDisabled(server) ||
      isMcpToolDisabledBySource(server, { name: app.toolName })
    ) {
      throw new Error('MCP App source is unavailable')
    }
  }

  const partName = getToolName(part)
  const wireName = partName === 'tool_invoke' ? appToolInputSchema.parse(part.input).name : partName
  const verifyToolIdentity = (server: McpServer, allowPiNames: boolean) => {
    const legacyWireId = buildMcpToolWireId({ serverId: server.id, serverName: server.name, toolName: app.toolName })
    if (wireName === legacyWireId) return
    if (
      allowPiNames &&
      (wireName === buildPiMcpToolName(server.name, app.toolName, false) ||
        wireName === buildPiMcpToolName(server.name, app.toolName, true))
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

  if (source.kind === 'agent-session') {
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
      verifyToolIdentity(server, true)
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

  const assistantId = topicService.getById(topicId).assistantId
  if (!assistantId) throw new Error('MCP App source is unavailable')
  const verifySource = () => {
    if (topicService.getById(topicId).assistantId !== assistantId) throw new Error('MCP App source changed')
    const assistant = assistantDataService.getById(assistantId)
    const mode = getEffectiveMcpMode(assistant)
    const server = mcpServerService.getById(app.serverId)
    verifyServerCommon(server)
    if (
      mode === 'disabled' ||
      !resolveServersForAssistant(assistant, mode).some((candidate) => candidate.id === server.id)
    ) {
      throw new Error('MCP App source is unavailable')
    }
    verifyToolIdentity(server, false)
    return server
  }

  const resource = await fetchAndPrepare(verifySource)
  return {
    sourceKind: 'topic' as const,
    assistantId,
    topicId,
    serverId: app.serverId,
    verifySource,
    resource,
    args,
    result: { content, structuredContent, _meta }
  }
}
