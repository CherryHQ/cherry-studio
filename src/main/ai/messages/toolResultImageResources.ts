import * as z from 'zod'

import { application } from '@application'
import { fileEntryService } from '@data/services/FileEntryService'
import { isToolOutputMediaEntry } from '@main/ai/contextBuild/toolMediaStore'
import {
  projectToolResultImageResources,
  projectToolResultMediaForRenderer,
  type ToolResultImageNode,
  toolResultImageSchema
} from '@main/utils/toolResultMediaProjection'
import { forEachRecognizedToolMediaNode } from '@shared/ai/toolMediaRef'
import { type DeferredToolResultRef, isPersistedToolOutput } from '@shared/ai/transport'

import { findPersistedToolOutput, resolvePersistedToolOutput, resolveToolResultRead } from './persistedToolOutput'

export { projectToolResultImageResources, projectToolResultMediaForRenderer }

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

export async function readToolResultImage(ref: DeferredToolResultRef, imageIndex: number) {
  const { topicId, toolCallId } = ref
  const resolved = resolveToolResultRead(ref)
  if (!resolved) return undefined
  const { live, messageId } = resolved
  const result = live.found ? live : await findPersistedToolOutput(topicId, messageId, toolCallId, true, ref.partId)
  if (!result.found) return undefined
  const output = isPersistedToolOutput(result.output) ? await resolvePersistedToolOutput(result.output) : result.output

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
  try {
    const entry = fileEntryService.findById(image.fileEntryId)
    if (!entry || !isToolOutputMediaEntry(entry)) return undefined
    const { content } = await application.get('FileManager').read(image.fileEntryId, { encoding: 'binary' })
    return { data: Buffer.from(content), mimeType: image.mimeType }
  } catch {
    return undefined
  }
}
