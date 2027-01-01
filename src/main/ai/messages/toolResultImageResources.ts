import * as z from 'zod'

import { application } from '@application'
import { fileEntryService } from '@data/services/FileEntryService'
import { isToolOutputMediaEntry } from '@main/ai/contextBuild/toolMediaStore'
import {
  getToolResultBlobMimeType,
  projectToolResultImageResources,
  projectToolResultMediaForRenderer,
  type ToolResultBlobNode,
  toolResultBlobSchema,
  type ToolResultImageNode,
  toolResultImageSchema
} from '@main/utils/toolResultMediaProjection'
import {
  forEachRecognizedToolMediaNode,
  inlineToolResourceBlobSchema,
  persistedToolResourceBlobSchema
} from '@shared/ai/toolMediaRef'
import { type DeferredToolResultRef, isPersistedToolOutput } from '@shared/ai/transport'

import { findPersistedToolOutput, resolvePersistedToolOutput, resolveToolResultRead } from './persistedToolOutput'

export { projectToolResultImageResources, projectToolResultMediaForRenderer }

const nonNegativeIndexSchema = z
  .string()
  .regex(/^(0|[1-9]\d*)$/)
  .transform(Number)
  .pipe(z.number().int().nonnegative())

const resourceIdentitySchema = z.object({
  topicId: z.string().min(1),
  messageId: z.string().min(1),
  toolCallId: z.string().min(1),
  partId: z.string().min(1).optional(),
  imageIndex: nonNegativeIndexSchema
})

const blobIdentitySchema = z.object({
  topicId: z.string().min(1),
  messageId: z.string().min(1),
  toolCallId: z.string().min(1),
  partId: z.string().min(1).optional(),
  blobIndex: nonNegativeIndexSchema
})

export function parseToolResultImageUrl(url: URL) {
  const segments = url.pathname.slice(1).split('/')
  if (segments.length !== 4) return undefined
  try {
    const parsed = resourceIdentitySchema.safeParse({
      topicId: decodeURIComponent(segments[0]),
      messageId: decodeURIComponent(segments[1]),
      toolCallId: decodeURIComponent(segments[2]),
      ...(url.searchParams.has('part') && { partId: url.searchParams.get('part') }),
      imageIndex: segments[3]
    })
    return parsed.success ? parsed.data : undefined
  } catch {
    return undefined
  }
}

export function parseToolResultBlobUrl(url: URL) {
  const segments = url.pathname.slice(1).split('/')
  if (segments.length !== 5 || segments[3] !== 'blob') return undefined
  try {
    const parsed = blobIdentitySchema.safeParse({
      topicId: decodeURIComponent(segments[0]),
      messageId: decodeURIComponent(segments[1]),
      toolCallId: decodeURIComponent(segments[2]),
      ...(url.searchParams.has('part') && { partId: url.searchParams.get('part') }),
      blobIndex: segments[4]
    })
    return parsed.success ? parsed.data : undefined
  } catch {
    return undefined
  }
}

async function loadRawToolResultOutput(ref: DeferredToolResultRef): Promise<unknown> {
  const { topicId, toolCallId } = ref
  const resolved = resolveToolResultRead(ref)
  if (!resolved) return undefined
  const { live, messageId } = resolved
  const result = live.found ? live : await findPersistedToolOutput(topicId, messageId, toolCallId, true, ref.partId)
  if (!result.found) return undefined
  return isPersistedToolOutput(result.output) ? await resolvePersistedToolOutput(result.output) : result.output
}

async function readInternalToolMediaFile(fileEntryId: string, mimeType: string) {
  try {
    const entry = fileEntryService.findById(fileEntryId)
    if (!entry || !isToolOutputMediaEntry(entry)) return undefined
    const { content } = await application.get('FileManager').read(fileEntryId, { encoding: 'binary' })
    return { data: Buffer.from(content), mimeType }
  } catch {
    return undefined
  }
}

export async function readToolResultImage(ref: DeferredToolResultRef, imageIndex: number) {
  const output = await loadRawToolResultOutput(ref)
  if (output === undefined) return undefined

  let index = 0
  let image: ToolResultImageNode | undefined
  forEachRecognizedToolMediaNode(output, (node) => {
    if (image !== undefined) return
    const parsed = toolResultImageSchema.safeParse(node)
    if (!parsed.success) return
    if (index++ === imageIndex) image = parsed.data
  })
  if (!image) return undefined
  if (image.type === 'image') {
    const base64 = 'source' in image ? image.source.data : image.data
    const mimeType = 'source' in image ? image.source.media_type : image.mimeType
    return { data: Buffer.from(base64, 'base64'), mimeType }
  }
  return readInternalToolMediaFile(image.fileEntryId, image.mimeType)
}

export async function readToolResultBlob(ref: DeferredToolResultRef, blobIndex: number) {
  const output = await loadRawToolResultOutput(ref)
  if (output === undefined) return undefined

  let index = 0
  let blob: ToolResultBlobNode | undefined
  forEachRecognizedToolMediaNode(output, (node) => {
    if (blob !== undefined) return
    const parsed = toolResultBlobSchema.safeParse(node)
    if (!parsed.success) return
    if (index++ === blobIndex) blob = parsed.data
  })
  if (!blob) return undefined

  const mimeType = getToolResultBlobMimeType(blob)
  if (blob.type === 'audio' || blob.type === 'video') {
    return { data: Buffer.from(blob.data, 'base64'), mimeType }
  }
  if (blob.type === 'audio_ref' || blob.type === 'video_ref') {
    return readInternalToolMediaFile(blob.fileEntryId, mimeType)
  }
  const inlineResource = inlineToolResourceBlobSchema.safeParse(blob)
  if (inlineResource.success) {
    return { data: Buffer.from(inlineResource.data.resource.blob, 'base64'), mimeType }
  }
  const persistedResource = persistedToolResourceBlobSchema.safeParse(blob)
  if (persistedResource.success) {
    return readInternalToolMediaFile(persistedResource.data.resource.blobRef.fileEntryId, mimeType)
  }
  return undefined
}
