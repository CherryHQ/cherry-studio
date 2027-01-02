import * as z from 'zod'

import {
  anthropicInlineImageSchema,
  forEachRecognizedToolMediaNode,
  hasInlineToolMedia,
  inlineToolAudioSchema,
  inlineToolResourceBlobSchema,
  inlineToolVideoSchema,
  mapRecognizedToolMediaBlocks,
  persistedToolAudioRefSchema,
  persistedToolImageRefSchema,
  persistedToolResourceBlobSchema,
  persistedToolVideoRefSchema
} from '@shared/ai/toolMediaRef'
import type { DeferredToolResultRef } from '@shared/ai/transport'
import { tryFileUrlToPath } from '@shared/utils/file'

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

export const toolResultBlobSchema = z.union([
  inlineToolAudioSchema,
  persistedToolAudioRefSchema,
  inlineToolVideoSchema,
  persistedToolVideoRefSchema,
  inlineToolResourceBlobSchema,
  persistedToolResourceBlobSchema
])
export type ToolResultBlobNode = z.infer<typeof toolResultBlobSchema>

/** Returns the image MIME type across Pi/MCP, Anthropic, and persisted image_ref nodes. */
export function getToolResultImageMimeType(node: ToolResultImageNode): string {
  return node.type === 'image' && 'source' in node ? node.source.media_type : node.mimeType
}

/** Returns the MIME type for a non-image binary tool media node (audio, video, or embedded resource blob). */
export function getToolResultBlobMimeType(node: ToolResultBlobNode): string {
  if (node.type === 'resource') {
    const persisted = persistedToolResourceBlobSchema.safeParse(node)
    if (persisted.success) {
      return persisted.data.resource.mimeType ?? persisted.data.resource.blobRef.mimeType
    }
    return node.resource.mimeType ?? 'application/octet-stream'
  }
  return node.mimeType
}

function extractBlockAnnotations(block: unknown, nested?: unknown): Record<string, unknown> | undefined {
  for (const candidate of [block, nested]) {
    if (
      candidate &&
      typeof candidate === 'object' &&
      !Array.isArray(candidate) &&
      'annotations' in candidate &&
      candidate.annotations &&
      typeof candidate.annotations === 'object' &&
      !Array.isArray(candidate.annotations)
    ) {
      return candidate.annotations as Record<string, unknown>
    }
  }
  return undefined
}

function deriveBlobResourceName(uri: string, mimeType?: string): string {
  const filePath = tryFileUrlToPath(uri)
  if (filePath) {
    const base = filePath.split(/[/\\]/).at(-1)
    if (base) return base
  }
  try {
    const parsed = new URL(uri)
    const segment = parsed.pathname.split('/').filter(Boolean).at(-1)
    if (segment) return decodeURIComponent(segment)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:' && parsed.hostname) {
      return decodeURIComponent(parsed.hostname)
    }
  } catch {
    // Non-URL URI; fall back to MIME subtype below.
  }
  const subtype = mimeType?.split('/')[1]?.split('+')[0]
  return subtype ? `resource.${subtype}` : 'resource'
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
  let blobIndex = 0
  const prefix = [ref.topicId, ref.messageId, ref.toolCallId].map(encodeURIComponent).join('/')
  const partSuffix = ref.partId ? `?part=${encodeURIComponent(ref.partId)}` : ''

  return mapRecognizedToolMediaBlocks(output, (block) => {
    const image = toolResultImageSchema.safeParse(block)
    if (image.success) {
      const annotations = extractBlockAnnotations(block)
      return {
        type: 'resource_link',
        uri: `cherry-media://tool-result/${prefix}/${imageIndex++}${partSuffix}`,
        name: 'image',
        mimeType: getToolResultImageMimeType(image.data),
        ...(annotations ? { annotations } : {})
      }
    }
    if (!options.includeNonImageRefs) return block

    const blob = toolResultBlobSchema.safeParse(block)
    if (blob.success) {
      const node = blob.data
      const mimeType = getToolResultBlobMimeType(node)
      const uri = `cherry-media://tool-result/${prefix}/blob/${blobIndex++}${partSuffix}`
      const annotations = extractBlockAnnotations(block, node.type === 'resource' ? node.resource : undefined)
      const name =
        node.type === 'resource'
          ? deriveBlobResourceName(node.resource.uri, mimeType)
          : node.type === 'audio' || node.type === 'audio_ref'
            ? 'audio'
            : 'video'
      return {
        type: 'resource_link',
        uri,
        name,
        mimeType,
        ...(annotations ? { annotations } : {})
      }
    }
    return block
  }).output
}

/** Image bytes stay with their latest-result owner; resource URLs retain no additional payload. */
export function projectToolResultImageResources(output: unknown, ref: DeferredToolResultRef): unknown {
  return projectRecognizedToolResultMedia(output, ref, { includeNonImageRefs: false })
}

/**
 * Projects inline and persisted image/audio/video/resource_blob blocks into lightweight
 * `cherry-media://tool-result/...` resource links so renderer preview transport never truncates binary bytes.
 */
export function projectToolResultMediaForRenderer(output: unknown, ref: DeferredToolResultRef): unknown {
  return projectRecognizedToolResultMedia(output, ref, { includeNonImageRefs: true })
}
