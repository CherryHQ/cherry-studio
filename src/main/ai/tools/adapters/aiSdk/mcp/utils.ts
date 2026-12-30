/** MCP tool-result formatters. */

import type { ToolResultOutput } from '@ai-sdk/provider-utils'
import type { CallToolResult } from '@modelcontextprotocol/client'

import { mcpModelContent } from '@main/ai/mcp/toolResult'
import { isAutomationObservationToolText, PRESERVE_IMAGE_GEOMETRY_OPTION } from '@main/ai/messages/outboundMediaBudget'
import {
  persistedToolAudioRefSchema,
  persistedToolImageRefSchema,
  persistedToolResourceBlobSchema,
  persistedToolVideoRefSchema
} from '@shared/ai/toolMediaRef'

/** A single item in a tool-result `{type:'content'}` output. */
type ToolResultContentItem = Extract<ToolResultOutput, { type: 'content' }>['value'][number]

/** Describe omitted media without implying the model received it. */
const unseenByModel = (label: string): string => `${label} — the model cannot see this content]`

/** True if the call produced any image / audio / binary resource. */
export function hasMultimodalContent(result: CallToolResult): boolean {
  return (
    Array.isArray(result?.content) &&
    result.content.some(
      (item) =>
        item.type === 'image' ||
        item.type === 'audio' ||
        (item.type === 'resource' && 'blob' in item.resource && Boolean(item.resource.blob))
    )
  )
}

/** Text summary for errors and results that cannot carry structured content. */
export function mcpResultToTextSummary(result: CallToolResult): string {
  if (!result || !result.content || !Array.isArray(result.content)) {
    return JSON.stringify(result)
  }

  const parts: string[] = []
  for (const item of mcpModelContent(result)) {
    const persistedImage = persistedToolImageRefSchema.safeParse(item).data
    if (persistedImage) {
      parts.push(unseenByModel(`[Image: ${persistedImage.mimeType}`))
      continue
    }
    const persistedAudio = persistedToolAudioRefSchema.safeParse(item).data
    if (persistedAudio) {
      parts.push(unseenByModel(`[Audio: ${persistedAudio.mimeType}`))
      continue
    }
    const persistedVideo = persistedToolVideoRefSchema.safeParse(item).data
    if (persistedVideo) {
      parts.push(unseenByModel(`[Video: ${persistedVideo.mimeType}`))
      continue
    }
    const persistedResource = persistedToolResourceBlobSchema.safeParse(item).data
    if (persistedResource) {
      const mime = persistedResource.resource.mimeType || persistedResource.resource.blobRef.mimeType
      parts.push(unseenByModel(`[Resource: ${mime}, uri=${persistedResource.resource.uri}`))
      continue
    }

    switch (item.type) {
      case 'text':
        parts.push(item.text || '')
        break
      case 'image':
        parts.push(unseenByModel(`[Image: ${item.mimeType || 'image/png'}`))
        break
      case 'audio':
        parts.push(unseenByModel(`[Audio: ${item.mimeType || 'audio/mp3'}`))
        break
      case 'resource':
        if ('blob' in item.resource) {
          parts.push(
            unseenByModel(
              `[Resource: ${item.resource.mimeType || 'application/octet-stream'}, uri=${
                item.resource.uri || 'unknown'
              }`
            )
          )
        } else {
          parts.push(item.resource.text || JSON.stringify(item))
        }
        break
      default:
        parts.push(JSON.stringify(item))
        break
    }
  }

  return parts.join('\n')
}

/** Preserve media for request-level routing and expose embedded blobs through the resource reader. */
export function mcpResultToModelOutput(result: CallToolResult, serverId?: string): ToolResultOutput {
  if (!result || !Array.isArray(result.content)) {
    return { type: 'text', value: mcpResultToTextSummary(result) }
  }

  const value = mcpModelContent(result).map((item): ToolResultContentItem => {
    if (item.type === 'image' || item.type === 'audio') {
      if (item.data) {
        const isImage = item.type === 'image'
        return {
          type: isImage ? 'image-data' : 'file-data',
          data: item.data,
          mediaType: item.mimeType || (isImage ? 'image/png' : 'audio/mp3')
        }
      }
      return { type: 'text', text: JSON.stringify(item) }
    }
    const persistedResource = persistedToolResourceBlobSchema.safeParse(item).data
    if (persistedResource && serverId) {
      const { uri, mimeType, blobRef } = persistedResource.resource
      return {
        type: 'text',
        text:
          `Resource ${JSON.stringify(uri)} (${mimeType || blobRef.mimeType || 'application/octet-stream'}): ` +
          `read with mcp_resource_read using ${JSON.stringify({ serverId, uri })}.`
      }
    }
    if (item.type === 'resource' && 'blob' in item.resource && item.resource.blob && serverId && item.resource.uri) {
      const { uri, mimeType } = item.resource
      return {
        type: 'text',
        text:
          `Resource ${JSON.stringify(uri)} (${mimeType || 'application/octet-stream'}): ` +
          `read with mcp_resource_read using ${JSON.stringify({ serverId, uri })}.`
      }
    }
    return { type: 'text', text: mcpResultToTextSummary({ content: [item] }) }
  })

  if (value.every((item) => item.type === 'text')) {
    return { type: 'text', value: value.map((item) => item.text).join('\n') }
  }
  const hasObservation = value.some((item) => item.type === 'text' && isAutomationObservationToolText(item.text))
  return {
    type: 'content',
    value: hasObservation
      ? value.map((item) =>
          item.type === 'image-data'
            ? { ...item, providerOptions: { cherry: { [PRESERVE_IMAGE_GEOMETRY_OPTION]: true } } }
            : item
        )
      : value
  }
}
