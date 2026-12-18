import { omit } from 'es-toolkit'
import * as z from 'zod'

import {
  mapRecognizedToolMediaBlocks,
  persistedToolAudioRefSchema,
  persistedToolImageRefSchema,
  persistedToolResourceBlobSchema,
  persistedToolVideoRefSchema
} from '@shared/ai/toolMediaRef'
import type { DeferredToolResultRef } from '@shared/ai/transport'

const inlineImageSchema = z.object({
  type: z.literal('image'),
  data: z.string(),
  mimeType: z.string().startsWith('image/')
})

export const toolResultImageSchema = z.union([inlineImageSchema, persistedToolImageRefSchema])
export type ToolResultImageNode = z.infer<typeof toolResultImageSchema>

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
      return {
        type: 'resource_link',
        uri: `cherry-media://tool-result/${prefix}/${imageIndex++}${partSuffix}`,
        name: 'image',
        mimeType: image.data.mimeType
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
