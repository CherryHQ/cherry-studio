import * as z from 'zod'

const MAX_TRAVERSAL_DEPTH = 12

export const persistedToolImageRefSchema = z.object({
  type: z.literal('image_ref'),
  fileEntryId: z.string().min(1),
  mimeType: z.string().startsWith('image/'),
  bytes: z.number().int().nonnegative(),
  width: z.number().int().positive().optional(),
  height: z.number().int().positive().optional(),
  sourcePath: z.string().min(1).optional()
})

export const persistedToolAudioRefSchema = z.object({
  type: z.literal('audio_ref'),
  fileEntryId: z.string().min(1),
  mimeType: z.string().startsWith('audio/'),
  bytes: z.number().int().nonnegative(),
  sourcePath: z.string().min(1).optional()
})

export const persistedToolVideoRefSchema = z.object({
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

export const inlineToolImageSchema = z.object({
  type: z.literal('image'),
  data: z.string().min(1),
  mimeType: z.string().startsWith('image/')
})

export const inlineToolAudioSchema = z.object({
  type: z.literal('audio'),
  data: z.string().min(1),
  mimeType: z.string().startsWith('audio/')
})

export const inlineToolVideoSchema = z.object({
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

export function hasInlineToolMedia(value: unknown): boolean {
  const visit = (node: unknown, depth: number): boolean => {
    if (depth > MAX_TRAVERSAL_DEPTH || !node || typeof node !== 'object') return false
    if (
      inlineToolImageSchema.safeParse(node).success ||
      inlineToolAudioSchema.safeParse(node).success ||
      inlineToolVideoSchema.safeParse(node).success ||
      inlineToolResourceBlobSchema.safeParse(node).success
    ) {
      return true
    }
    const children = Array.isArray(node) ? node : Object.values(node)
    return children.some((child) => visit(child, depth + 1))
  }
  return visit(value, 0)
}

export function collectToolOutputMediaRefIds(value: unknown): string[] {
  const ids = new Set<string>()
  const visit = (node: unknown, depth: number): void => {
    if (depth > MAX_TRAVERSAL_DEPTH || !node || typeof node !== 'object') return
    const refId = extractPersistedToolMediaRefId(node)
    if (refId !== undefined) {
      ids.add(refId)
      return
    }
    if (Array.isArray(node)) {
      for (const item of node) visit(item, depth + 1)
      return
    }
    for (const item of Object.values(node)) visit(item, depth + 1)
  }
  visit(value, 0)
  return [...ids]
}
