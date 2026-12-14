import { CallToolResultSchema } from '@modelcontextprotocol/core'
import { getToolName, isToolUIPart } from 'ai'

import { isDeferredToolOutput } from '@shared/ai/transport'
import type { CherryMessagePart } from '@shared/data/types/message'

import { projectToolCall } from './model/projectToolCall'
import { getToolCallRawOutput, type ToolCallView } from './model/toolCallView'

const CONFIG_TOOL_NAMES = new Set(['config', 'mcp__cherry-tools__config'])

function isChannelConfigTool(view: ToolCallView): boolean {
  const { wireName, mcp } = view.identity
  if (!mcp) return false
  const isCherryTools = mcp.serverId === 'cherry-tools' || wireName === 'mcp__cherry-tools__config'
  return isCherryTools && (CONFIG_TOOL_NAMES.has(mcp.toolName) || CONFIG_TOOL_NAMES.has(wireName))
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

  const result = CallToolResultSchema.safeParse(getToolCallRawOutput(view))
  if (!result.success) return null

  const images = result.data.content.flatMap((item) =>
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
      ...result.data,
      content: result.data.content.filter(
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
