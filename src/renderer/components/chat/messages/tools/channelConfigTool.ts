import { getToolName, isToolUIPart } from 'ai'

import {
  CHERRY_MCP_SERVER,
  LEGACY_CHERRY_MCP_SERVER,
  matchesCherryServer,
  stripCherryBuiltinPrefixes
} from '@shared/ai/tools/cherryToolIdentity'
import { isDeferredToolOutput } from '@shared/ai/transport'
import type { CherryMessagePart } from '@shared/data/types/message'

import { parseCallToolResult } from './model/normalizeToolOutput'
import { projectToolCall } from './model/projectToolCall'
import { getToolCallRawOutput, type ToolCallView } from './model/toolCallView'

function isChannelConfigTool(view: ToolCallView): boolean {
  const { wireName, mcp } = view.identity
  if (!mcp) return false
  const isWorkspaceServer =
    matchesCherryServer(mcp.serverId, CHERRY_MCP_SERVER.WORKSPACE, [LEGACY_CHERRY_MCP_SERVER.CHERRY_TOOLS]) ||
    stripCherryBuiltinPrefixes(wireName) === 'config'
  return isWorkspaceServer && (mcp.toolName === 'config' || stripCherryBuiltinPrefixes(wireName) === 'config')
}

export function isChannelAuthQrRequest(view: ToolCallView): boolean {
  if (!isChannelConfigTool(view)) return false

  const args = view.input
  if (!args || Array.isArray(args) || typeof args !== 'object') return false
  const record = args as Record<string, unknown>
  if (record.action === 'reconnect_channel') return true
  return record.action === 'add_channel' && record.auth_mode === 'qr'
}

export function getChannelAuthQrResult(view: ToolCallView) {
  if (!isChannelAuthQrRequest(view)) return null

  const result = parseCallToolResult(getToolCallRawOutput(view))
  if (!result) return null

  const images = result.content.flatMap((item) =>
    item.type === 'image' && item.data
      ? [`data:${item.mimeType ?? 'image/png'};base64,${item.data}`]
      : item.type === 'resource_link' &&
          item.mimeType?.startsWith('image/') &&
          item.uri.startsWith('cherry-media://tool-result/')
        ? [item.uri]
        : []
  )
  if (images.length === 0) return null

  return {
    images,
    responseWithoutImages: {
      ...result,
      content: result.content.filter(
        (item) => item.type !== 'image' && !(item.type === 'resource_link' && images.includes(item.uri))
      )
    }
  }
}

export function isChannelAuthQrToolResponse(view: ToolCallView): boolean {
  return getChannelAuthQrResult(view) !== null
}

export function isChannelAuthQrPart(part: CherryMessagePart): boolean {
  if (!isToolUIPart(part)) return false
  const rawName = getToolName(part).trim()
  if (rawName !== 'config' && !rawName.endsWith('__config')) return false
  const view = projectToolCall(part)
  if (!view || !isChannelAuthQrRequest(view)) return false
  return isDeferredToolOutput(getToolCallRawOutput(view)) || getChannelAuthQrResult(view) !== null
}
