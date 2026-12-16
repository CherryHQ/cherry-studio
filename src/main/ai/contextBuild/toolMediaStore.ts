/**
 * Content-addressed external storage for inline tool-result binary media (images,
 * audio, video, and embedded MCP `resource.blob` payloads).
 *
 * Raw bytes live once in `FileManager` (`origin: 'internal'`,
 * `cleanupPolicy: 'delete_when_unreferenced'`) keyed by `hashContent(bytes)`, while
 * persisted message parts keep compact reference markers (`image_ref`, `audio_ref`,
 * `video_ref`, or `resource.blobRef`). Both `agent_session_message_file_ref` and
 * `chat_message_file_ref` track `role: 'tool_output'` so deletes cascade cleanup.
 */

import { createHash } from 'node:crypto'

import { type DynamicToolUIPart, isToolUIPart, type ToolUIPart } from 'ai'
import { omit } from 'es-toolkit'

import { application } from '@application'
import { agentSessionMessageService } from '@data/services/AgentSessionMessageService'
import { loggerService } from '@logger'
import { extractPathFromToolArgs } from '@main/ai/messages/outboundMediaBudget'
import { hashContent, mimeToExt } from '@main/utils/file'
import type { MessagePartBody } from '@main/utils/MessagePartBody'
import {
  collectToolOutputMediaRefIds,
  hasInlineToolMedia,
  inlineToolAudioSchema,
  inlineToolImageSchema,
  inlineToolResourceBlobSchema,
  inlineToolVideoSchema,
  isPersistedToolImageRef,
  type PersistedToolAudioRef,
  type PersistedToolImageRef,
  type PersistedToolResourceBlob,
  type PersistedToolVideoRef,
  persistedToolAudioRefSchema,
  persistedToolImageRefSchema,
  persistedToolResourceBlobSchema,
  persistedToolVideoRefSchema
} from '@shared/ai/toolMediaRef'
import { isDeferredToolOutput, isPersistedToolOutput } from '@shared/ai/transport'
import type { FileEntry } from '@shared/data/types/file'
import type { CherryMessagePart } from '@shared/data/types/message'

export {
  collectToolOutputMediaRefIds,
  hasInlineToolMedia,
  inlineToolAudioSchema,
  inlineToolImageSchema,
  inlineToolResourceBlobSchema,
  inlineToolVideoSchema,
  isPersistedToolImageRef,
  persistedToolAudioRefSchema,
  persistedToolImageRefSchema,
  persistedToolResourceBlobSchema,
  persistedToolVideoRefSchema,
  type PersistedToolAudioRef,
  type PersistedToolImageRef,
  type PersistedToolResourceBlob,
  type PersistedToolVideoRef
}

const logger = loggerService.withContext('ai:toolMediaStore')
const MAX_TRAVERSAL_DEPTH = 12

export type ToolOutputMediaEntry = Extract<FileEntry, { origin: 'internal' }> & {
  cleanupPolicy: 'delete_when_unreferenced'
}

export function isToolOutputMediaEntry(entry: FileEntry): entry is ToolOutputMediaEntry {
  return entry.origin === 'internal' && entry.cleanupPolicy === 'delete_when_unreferenced'
}

function normalizeMimeType(mimeType?: string): string {
  const normalized = mimeType?.split(';')[0].trim().toLowerCase()
  return normalized && normalized.length > 0 ? normalized : 'application/octet-stream'
}

export async function persistToolOutputMedia(bytes: Uint8Array, mimeType: string): Promise<FileEntry> {
  const fileManager = application.get('FileManager')
  const normalizedMime = normalizeMimeType(mimeType)
  const ext = mimeToExt(normalizedMime) ?? 'bin'
  const candidates = await fileManager.findInternalByContentHash(hashContent(bytes))
  const match = candidates.find(
    (candidate) => isToolOutputMediaEntry(candidate) && candidate.ext === ext && candidate.size === bytes.byteLength
  )
  if (match) return match

  const digest = createHash('sha256').update(bytes).digest('hex').slice(0, 16)
  return fileManager.createInternalEntry({
    source: 'bytes',
    data: Buffer.from(bytes),
    name: `tool_media_${digest}`,
    ext,
    cleanupPolicy: 'delete_when_unreferenced'
  })
}

async function externalizeInlineMediaNode(value: unknown, sourcePath?: string): Promise<unknown> {
  const directMedia =
    inlineToolImageSchema.safeParse(value).data ??
    inlineToolAudioSchema.safeParse(value).data ??
    inlineToolVideoSchema.safeParse(value).data
  if (directMedia) {
    const rawBytes = Buffer.from(directMedia.data, 'base64')
    const entry = await persistToolOutputMedia(rawBytes, directMedia.mimeType)
    const refType =
      directMedia.type === 'image' ? 'image_ref' : directMedia.type === 'audio' ? 'audio_ref' : 'video_ref'
    return {
      type: refType,
      fileEntryId: entry.id,
      mimeType: directMedia.mimeType,
      bytes: rawBytes.byteLength,
      ...(sourcePath ? { sourcePath } : {})
    }
  }

  const resourceBlob = inlineToolResourceBlobSchema.safeParse(value).data
  if (resourceBlob) {
    const mimeType = normalizeMimeType(resourceBlob.resource.mimeType)
    const rawBytes = Buffer.from(resourceBlob.resource.blob, 'base64')
    const entry = await persistToolOutputMedia(rawBytes, mimeType)
    const nextResource: PersistedToolResourceBlob['resource'] = {
      ...omit(resourceBlob.resource, ['blob']),
      uri: resourceBlob.resource.uri,
      blobRef: { fileEntryId: entry.id, mimeType, bytes: rawBytes.byteLength }
    }
    return { ...resourceBlob, resource: nextResource }
  }

  return undefined
}

export async function externalizeToolOutputMediaInOutput(
  output: unknown,
  sourcePath?: string
): Promise<{ output: unknown; changed: boolean }> {
  let changed = false

  const visit = async (value: unknown, depth: number): Promise<unknown> => {
    if (depth > MAX_TRAVERSAL_DEPTH || !value || typeof value !== 'object') return value
    try {
      const replaced = await externalizeInlineMediaNode(value, sourcePath)
      if (replaced !== undefined) {
        changed = true
        return replaced
      }
    } catch (error) {
      logger.warn('Failed to externalize tool output media; retaining inline block', {
        error: error instanceof Error ? error.message : String(error)
      })
      return value
    }

    if (Array.isArray(value)) {
      let itemChanged = false
      const next = await Promise.all(
        value.map(async (item) => {
          const updated = await visit(item, depth + 1)
          if (updated !== item) itemChanged = true
          return updated
        })
      )
      return itemChanged ? next : value
    }

    let entryChanged = false
    const entries = await Promise.all(
      Object.entries(value).map(async ([key, item]) => {
        const updated = await visit(item, depth + 1)
        if (updated !== item) entryChanged = true
        return [key, updated] as const
      })
    )
    return entryChanged ? Object.fromEntries(entries) : value
  }

  const next = await visit(output, 0)
  return { output: next, changed }
}

type ExternalizableToolPart = (ToolUIPart | DynamicToolUIPart) & { state: 'output-available' }

function isExternalizableToolPart(part: CherryMessagePart): part is ExternalizableToolPart {
  return (
    isToolUIPart(part) &&
    part.state === 'output-available' &&
    !isPersistedToolOutput(part.output) &&
    !isDeferredToolOutput(part.output)
  )
}

async function externalizeToolPart(part: CherryMessagePart): Promise<CherryMessagePart> {
  if (!isExternalizableToolPart(part)) return part
  const sourcePath = extractPathFromToolArgs(part.input)
  const { output, changed } = await externalizeToolOutputMediaInOutput(part.output, sourcePath)
  return changed ? { ...part, output } : part
}

export async function externalizeToolOutputMediaInParts(parts: CherryMessagePart[]): Promise<CherryMessagePart[]> {
  let changed = false
  const next = await Promise.all(
    parts.map(async (part) => {
      const updated = await externalizeToolPart(part)
      if (updated !== part) changed = true
      return updated
    })
  )
  return changed ? next : parts
}

export function hasInlineToolOutputMedia(partBody: MessagePartBody): boolean {
  for (const [, positioned] of partBody) {
    const part = positioned.payload
    if (isExternalizableToolPart(part) && hasInlineToolMedia(part.output)) return true
  }
  return false
}

export async function externalizePersistedAgentSessionToolMedia(
  sessionId: string,
  messageId: string,
  partBody: MessagePartBody
): Promise<boolean> {
  const replacements: Array<{ partId: string; toolCallId: string; output: unknown }> = []
  for (const [partId, positioned] of partBody) {
    const part = positioned.payload
    if (!isExternalizableToolPart(part) || !hasInlineToolMedia(part.output)) continue
    const { output, changed } = await externalizeToolOutputMediaInOutput(
      part.output,
      extractPathFromToolArgs(part.input)
    )
    if (changed) replacements.push({ partId, toolCallId: part.toolCallId, output })
  }
  if (replacements.length === 0) return false
  return agentSessionMessageService.replaceToolOutputMedia(sessionId, messageId, replacements)
}
