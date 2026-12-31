import { omit } from 'es-toolkit'
import * as z from 'zod'

import {
  anthropicInlineImageSchema,
  forEachRecognizedToolMediaNode,
  hasInlineToolMedia,
  mapRecognizedToolMediaBlocks,
  persistedToolAudioRefSchema,
  persistedToolImageRefSchema,
  persistedToolResourceBlobSchema,
  persistedToolVideoRefSchema
} from '@shared/ai/toolMediaRef'
import type { DeferredToolResultRef } from '@shared/ai/transport'

const inlineImageSchema = z.object({
  type: z.literal('image'),
  data: z.string().min(1),
  mimeType: z.string().startsWith('image/')
})

export const toolResultImageSchema = z.union([
  inlineImageSchema,
  anthropicInlineImageSchema,
  persistedToolImageRefSchema
])
export type ToolResultImageNode = z.infer<typeof toolResultImageSchema>

/** Returns the image MIME type across Pi/MCP, Anthropic, and persisted image_ref nodes. */
export function getToolResultImageMimeType(node: ToolResultImageNode): string {
  return node.type === 'image' && 'source' in node ? node.source.media_type : node.mimeType
}

/** Whether a tool output contains inline media that can be projected to lightweight resource links. */
export function hasProjectableInlineToolMedia(output: unknown): boolean {
  if (hasInlineToolMedia(output)) return true
  let found = false
  forEachRecognizedToolMediaNode(output, (node) => {
    if (found) return
    if (anthropicInlineImageSchema.safeParse(node).success) {
      found = true
    }
  })
  return found
}

function projectRecognizedToolResultMedia(
  output: unknown,
  ref: DeferredToolResultRef,
  options: { includeNonImageRefs: boolean }
): unknown {
  let imageIndex = 0
  const prefix = [ref.topicId, ref.messageId, ref.toolCallId].map(encodeURIComponent).join('/')
  const partSuffix = ref.partId ? `?part=${encodeURIComponent(ref.partId)}` : ''

  return mapRecognizedToolMediaBlocks(output, (block) => {
    const image = toolResultImageSchema.safeParse(block)
    if (image.success) {
      const annotations =
        block &&
        typeof block === 'object' &&
        !Array.isArray(block) &&
        'annotations' in block &&
        block.annotations &&
        typeof block.annotations === 'object' &&
        !Array.isArray(block.annotations)
          ? (block.annotations as Record<string, unknown>)
          : undefined
      return {
        type: 'resource_link',
        uri: `cherry-media://tool-result/${prefix}/${imageIndex++}${partSuffix}`,
        name: 'image',
        mimeType: getToolResultImageMimeType(image.data),
        ...(annotations ? { annotations } : {})
      }
    }
    if (!options.includeNonImageRefs) return block

    const audio = persistedToolAudioRefSchema.safeParse(block)
    if (audio.success) {
      return { type: 'text', text: `[Audio: ${audio.data.mimeType}]` }
    }
    const video = persistedToolVideoRefSchema.safeParse(block)
    if (video.success) {
      return { type: 'text', text: `[Video: ${video.data.mimeType}]` }
    }
    const resourceBlob = persistedToolResourceBlobSchema.safeParse(block)
    if (resourceBlob.success) {
      return {
        ...resourceBlob.data,
        resource: {
          ...omit(resourceBlob.data.resource, ['blobRef']),
          uri: resourceBlob.data.resource.uri,
          text: ''
        }
      }
    }
    return block
  }).output
}

/** Image bytes stay with their latest-result owner; resource URLs retain no additional payload. */
export function projectToolResultImageResources(output: unknown, ref: DeferredToolResultRef): unknown {
  return projectRecognizedToolResultMedia(output, ref, { includeNonImageRefs: false })
}

/** Projects stored image/audio/video/resource_blob markers into renderer- and MCP-schema-valid preview content. */
export function projectToolResultMediaForRenderer(output: unknown, ref: DeferredToolResultRef): unknown {
  return projectRecognizedToolResultMedia(output, ref, { includeNonImageRefs: true })
}
