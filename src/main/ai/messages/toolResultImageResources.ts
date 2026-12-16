import * as z from 'zod'

import { application } from '@application'
import { fileEntryService } from '@data/services/FileEntryService'
import { isToolOutputMediaEntry } from '@main/ai/contextBuild/toolMediaStore'
import { persistedToolImageRefSchema } from '@shared/ai/toolMediaRef'
import { isPersistedToolOutput, type DeferredToolResultRef } from '@shared/ai/transport'

import { findPersistedToolOutput, resolvePersistedToolOutput, resolveToolResultRead } from './persistedToolOutput'

const inlineImageSchema = z.object({
  type: z.literal('image'),
  data: z.string(),
  mimeType: z.string().startsWith('image/')
})
const toolResultImageSchema = z.union([inlineImageSchema, persistedToolImageRefSchema])
type ToolResultImageNode = z.infer<typeof toolResultImageSchema>

const resourceIdentitySchema = z.object({
  topicId: z.string().min(1),
  messageId: z.string().min(1),
  toolCallId: z.string().min(1),
  partId: z.string().min(1).optional(),
  imageIndex: z
    .string()
    .regex(/^(0|[1-9]\d*)$/)
    .transform(Number)
    .pipe(z.number().int().nonnegative())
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

/** Image bytes stay with their latest-result owner; resource URLs retain no additional payload. */
export function projectToolResultImageResources(output: unknown, ref: DeferredToolResultRef): unknown {
  let imageIndex = 0
  const prefix = [ref.topicId, ref.messageId, ref.toolCallId].map(encodeURIComponent).join('/')
  const visit = (value: unknown, depth: number): unknown => {
    if (depth > 12 || !value || typeof value !== 'object') return value
    const image = toolResultImageSchema.safeParse(value)
    if (image.success) {
      return {
        type: 'resource_link',
        uri: `cherry-media://tool-result/${prefix}/${imageIndex++}${ref.partId ? `?part=${encodeURIComponent(ref.partId)}` : ''}`,
        name: 'image',
        mimeType: image.data.mimeType
      }
    }
    if (Array.isArray(value)) return value.map((item) => visit(item, depth + 1))
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, visit(item, depth + 1)]))
  }
  return visit(output, 0)
}

export async function readToolResultImage(ref: DeferredToolResultRef, imageIndex: number) {
  const { topicId, toolCallId } = ref
  const resolved = resolveToolResultRead(ref)
  if (!resolved) return undefined
  const { live, messageId } = resolved
  const result = live.found ? live : await findPersistedToolOutput(topicId, messageId, toolCallId)
  if (!result.found) return undefined
  let index = 0
  const find = (value: unknown, depth: number): ToolResultImageNode | undefined => {
    if (depth > 12 || !value || typeof value !== 'object') return undefined
    const image = toolResultImageSchema.safeParse(value)
    if (image.success) return index++ === imageIndex ? image.data : undefined
    for (const item of Array.isArray(value) ? value : Object.values(value)) {
      const found = find(item, depth + 1)
      if (found) return found
    }
    return undefined
  }
  const output = isPersistedToolOutput(result.output) ? await resolvePersistedToolOutput(result.output) : result.output
  const image = find(output, 0)
  if (!image) return undefined
  if (image.type === 'image') {
    return { data: Buffer.from(image.data, 'base64'), mimeType: image.mimeType }
  }
  try {
    const entry = fileEntryService.findById(image.fileEntryId)
    if (!entry || !isToolOutputMediaEntry(entry)) return undefined
    const { content } = await application.get('FileManager').read(image.fileEntryId, { encoding: 'binary' })
    return { data: Buffer.from(content), mimeType: image.mimeType }
  } catch {
    return undefined
  }
}
