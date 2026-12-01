import { CallToolResultSchema } from '@modelcontextprotocol/core'

import type { McpToolResponse, NormalToolResponse } from '@renderer/types/mcpTool'
import { isDeferredToolOutput } from '@shared/ai/transport'
import type { CherryMessagePart } from '@shared/data/types/message'

import { buildToolResponseFromPart } from './toolResponse'

const CONFIG_TOOL_NAMES = new Set(['config', 'mcp__cherry-tools__config'])

type ChannelConfigToolResponse = McpToolResponse | NormalToolResponse

function isChannelConfigTool(toolResponse: ChannelConfigToolResponse): boolean {
  const { tool } = toolResponse

  const isCherryTools =
    ('serverId' in tool && tool.serverId === 'cherry-tools') || tool.name === 'mcp__cherry-tools__config'

  return tool.type === 'mcp' && isCherryTools && CONFIG_TOOL_NAMES.has(tool.name)
}

export function isChannelAuthQrRequest(toolResponse: ChannelConfigToolResponse): toolResponse is NormalToolResponse {
  if (!isChannelConfigTool(toolResponse) || typeof toolResponse.toolCallId !== 'string') return false

  const args = toolResponse.arguments

  if (!args || Array.isArray(args) || typeof args !== 'object' || !('action' in args)) return false

  if (args.action === 'reconnect_channel') return true

  return args.action === 'add_channel' && 'auth_mode' in args && args.auth_mode === 'qr'
}

export function getChannelAuthQrResult(toolResponse: ChannelConfigToolResponse) {
  if (!isChannelAuthQrRequest(toolResponse) || typeof toolResponse.toolCallId !== 'string') return null

  const result = CallToolResultSchema.safeParse(toolResponse.response)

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

export function isChannelAuthQrToolResponse(toolResponse: ChannelConfigToolResponse): boolean {
  return getChannelAuthQrResult(toolResponse) !== null
}

export function isChannelAuthQrPart(part: CherryMessagePart): boolean {
  const toolResponse = buildToolResponseFromPart(part)

  if (!toolResponse || !isChannelAuthQrRequest(toolResponse)) return false

  return isDeferredToolOutput(toolResponse.response) || getChannelAuthQrResult(toolResponse) !== null
}
