import * as z from 'zod'

import type { CherryMessagePart } from '@shared/data/types/message'

export const anthropicInlineImageSchema = z.object({
  type: z.literal('image'),
  source: z.object({
    type: z.literal('base64'),
    media_type: z.string().startsWith('image/'),
    data: z.string().min(1)
  })
})

declare const persistedMessagePartsBrand: unique symbol

/**
 * Message parts prepared for persistence across the tool-media write boundary.
 * Only the persistence writer can construct this wrapper; callers must choose
 * either pre-save externalization or the writer's post-save externalization policy.
 */
export interface PersistedMessageParts {
  readonly [persistedMessagePartsBrand]: true
  readonly parts: CherryMessagePart[]
}

export const persistedToolImageRefSchema = z.looseObject({
  type: z.literal('image_ref'),
  fileEntryId: z.string().min(1),
  mimeType: z.string().startsWith('image/'),
  bytes: z.number().int().nonnegative(),
  width: z.number().int().positive().optional(),
  height: z.number().int().positive().optional(),
  sourcePath: z.string().min(1).optional()
})

export const persistedToolAudioRefSchema = z.looseObject({
  type: z.literal('audio_ref'),
  fileEntryId: z.string().min(1),
  mimeType: z.string().startsWith('audio/'),
  bytes: z.number().int().nonnegative(),
  sourcePath: z.string().min(1).optional()
})

export const persistedToolVideoRefSchema = z.looseObject({
  type: z.literal('video_ref'),
  fileEntryId: z.string().min(1),
  mimeType: z.string().startsWith('video/'),
  bytes: z.number().int().nonnegative(),
  sourcePath: z.string().min(1).optional()
})

export const persistedResourceBlobRefSchema = z.object({
  fileEntryId: z.string().min(1),
  mimeType: z.string().min(1),
  bytes: z.number().int().nonnegative()
})

export const persistedToolResourceBlobSchema = z.looseObject({
  type: z.literal('resource'),
  resource: z.looseObject({
    uri: z.string().min(1),
    mimeType: z.string().min(1).optional(),
    blobRef: persistedResourceBlobRefSchema
  })
})

export type PersistedToolImageRef = z.infer<typeof persistedToolImageRefSchema>
export type PersistedToolAudioRef = z.infer<typeof persistedToolAudioRefSchema>
export type PersistedToolVideoRef = z.infer<typeof persistedToolVideoRefSchema>
export type PersistedResourceBlobRef = z.infer<typeof persistedResourceBlobRefSchema>
export type PersistedToolResourceBlob = z.infer<typeof persistedToolResourceBlobSchema>

export const inlineToolImageSchema = z.looseObject({
  type: z.literal('image'),
  data: z.string().min(1),
  mimeType: z.string().startsWith('image/')
})

export const inlineToolAudioSchema = z.looseObject({
  type: z.literal('audio'),
  data: z.string().min(1),
  mimeType: z.string().startsWith('audio/')
})

export const inlineToolVideoSchema = z.looseObject({
  type: z.literal('video'),
  data: z.string().min(1),
  mimeType: z.string().startsWith('video/')
})

export const inlineToolResourceBlobSchema = z.looseObject({
  type: z.literal('resource'),
  resource: z.looseObject({
    uri: z.string().min(1),
    blob: z.string().min(1),
    mimeType: z.string().min(1).optional()
  })
})

export function isPersistedToolImageRef(value: unknown): value is PersistedToolImageRef {
  return persistedToolImageRefSchema.safeParse(value).success
}

export function extractPersistedToolMediaRefId(value: unknown): string | undefined {
  if (!value || typeof value !== 'object') return undefined
  const img = persistedToolImageRefSchema.safeParse(value)
  if (img.success) return img.data.fileEntryId
  const audio = persistedToolAudioRefSchema.safeParse(value)
  if (audio.success) return audio.data.fileEntryId
  const video = persistedToolVideoRefSchema.safeParse(value)
  if (video.success) return video.data.fileEntryId
  const resource = persistedToolResourceBlobSchema.safeParse(value)
  if (resource.success) return resource.data.resource.blobRef.fileEntryId
  return undefined
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isAcpContentWrapper(value: unknown): value is Record<string, unknown> & { type: 'content'; content: unknown } {
  return isObjectRecord(value) && value.type === 'content' && 'content' in value && isObjectRecord(value.content)
}

/**
 * Visits only recognized tool-media container positions (direct block, ACP `{ type: 'content', content }`,
 * top-level content arrays, or `{ content: [...] }` envelopes). Never descends into `structuredContent`,
 * `metadata`, `details`, or arbitrary application objects.
 */
export function forEachRecognizedToolMediaNode(output: unknown, visitor: (node: unknown) => void): void {
  if (!output || typeof output !== 'object') return

  const visitItem = (item: unknown): void => {
    if (!item || typeof item !== 'object') return
    visitor(isAcpContentWrapper(item) ? item.content : item)
  }

  if (Array.isArray(output)) {
    for (const item of output) visitItem(item)
    return
  }

  if (isObjectRecord(output) && Array.isArray(output.content)) {
    for (const item of output.content) visitItem(item)
    return
  }

  visitItem(output)
}

export function mapRecognizedToolMediaBlocks(
  output: unknown,
  transform: (block: unknown) => unknown
): { output: unknown; changed: boolean } {
  if (!output || typeof output !== 'object') return { output, changed: false }

  const mapItem = (item: unknown): unknown => {
    if (!item || typeof item !== 'object') return item
    if (isAcpContentWrapper(item)) {
      const nextInner = transform(item.content)
      return nextInner !== item.content ? { ...item, content: nextInner } : item
    }
    return transform(item)
  }

  if (Array.isArray(output)) {
    let changed = false
    const next = output.map((item) => {
      const updated = mapItem(item)
      if (updated !== item) changed = true
      return updated
    })
    return { output: changed ? next : output, changed }
  }

  if (isObjectRecord(output) && Array.isArray(output.content)) {
    let changed = false
    const nextContent = output.content.map((item) => {
      const updated = mapItem(item)
      if (updated !== item) changed = true
      return updated
    })
    return { output: changed ? { ...output, content: nextContent } : output, changed }
  }

  const next = mapItem(output)
  return { output: next, changed: next !== output }
}

export async function mapRecognizedToolMediaBlocksAsync(
  output: unknown,
  transform: (block: unknown) => Promise<unknown>
): Promise<{ output: unknown; changed: boolean }> {
  if (!output || typeof output !== 'object') return { output, changed: false }

  const mapItem = async (item: unknown): Promise<unknown> => {
    if (!item || typeof item !== 'object') return item
    if (isAcpContentWrapper(item)) {
      const nextInner = await transform(item.content)
      return nextInner !== item.content ? { ...item, content: nextInner } : item
    }
    return transform(item)
  }

  if (Array.isArray(output)) {
    let changed = false
    const next = await Promise.all(
      output.map(async (item) => {
        const updated = await mapItem(item)
        if (updated !== item) changed = true
        return updated
      })
    )
    return { output: changed ? next : output, changed }
  }

  if (isObjectRecord(output) && Array.isArray(output.content)) {
    let changed = false
    const nextContent = await Promise.all(output.content.map(mapItem))
    changed = nextContent.some((item, index) => item !== (output.content as unknown[])[index])
    return { output: changed ? { ...output, content: nextContent } : output, changed }
  }

  const next = await mapItem(output)
  return { output: next, changed: next !== output }
}

export function hasInlineToolMedia(value: unknown): boolean {
  let found = false
  forEachRecognizedToolMediaNode(value, (node) => {
    if (found) return
    if (
      inlineToolImageSchema.safeParse(node).success ||
      inlineToolAudioSchema.safeParse(node).success ||
      inlineToolVideoSchema.safeParse(node).success ||
      inlineToolResourceBlobSchema.safeParse(node).success
    ) {
      found = true
    }
  })
  return found
}

export function hasPersistedToolMediaRef(value: unknown): boolean {
  let found = false
  forEachRecognizedToolMediaNode(value, (node) => {
    if (found) return
    if (extractPersistedToolMediaRefId(node) !== undefined) {
      found = true
    }
  })
  return found
}

function isOutputAvailableToolPart(value: unknown): value is { output: unknown } {
  return (
    isObjectRecord(value) &&
    typeof value.type === 'string' &&
    (value.type === 'dynamic-tool' || value.type.startsWith('tool-')) &&
    value.state === 'output-available' &&
    'output' in value
  )
}

export function collectToolOutputMediaRefIds(value: unknown): string[] {
  const ids = new Set<string>()
  const collectFromOutput = (output: unknown): void => {
    forEachRecognizedToolMediaNode(output, (node) => {
      const refId = extractPersistedToolMediaRefId(node)
      if (refId !== undefined) ids.add(refId)
    })
  }

  if (Array.isArray(value)) {
    for (const item of value) {
      if (isOutputAvailableToolPart(item)) {
        collectFromOutput(item.output)
      }
    }
  } else if (isOutputAvailableToolPart(value)) {
    collectFromOutput(value.output)
    return [...ids]
  }

  collectFromOutput(value)
  return [...ids]
}
