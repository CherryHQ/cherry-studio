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
import { fileEntryService } from '@data/services/FileEntryService'
import { loggerService } from '@logger'
import { extractPathFromToolArgs } from '@main/ai/messages/outboundMediaBudget'
import type { Disposable } from '@main/core/lifecycle'
import { hashContent, mimeToExt } from '@main/utils/file'
import type { MessagePartBody } from '@main/utils/MessagePartBody'
import {
  collectToolOutputMediaRefIds,
  hasInlineToolMedia,
  hasPersistedToolMediaRef,
  inlineToolAudioSchema,
  inlineToolImageSchema,
  inlineToolResourceBlobSchema,
  inlineToolVideoSchema,
  isPersistedToolImageRef,
  mapRecognizedToolMediaBlocksAsync,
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
import { KeyedMutex } from '@shared/utils/async'

export {
  collectToolOutputMediaRefIds,
  hasInlineToolMedia,
  hasPersistedToolMediaRef,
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
const persistMediaMutex = new KeyedMutex()
const agentExternalizeMutex = new KeyedMutex()

export interface ToolMediaPersistenceOptions {
  retentions?: Disposable[]
}

export interface HydrateToolMediaOptions {
  strict?: boolean
  modalities?: {
    image?: boolean
    audio?: boolean
    video?: boolean
    resourceBlob?: boolean
  }
}

export function disposeRetentions(retentions: readonly Disposable[]): void {
  for (const retention of retentions) {
    try {
      retention.dispose()
    } catch {
      // Best-effort cleanup of in-memory retention guard.
    }
  }
}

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

export async function persistToolOutputMedia(
  bytes: Uint8Array,
  mimeType: string,
  options?: ToolMediaPersistenceOptions
): Promise<FileEntry> {
  const fileManager = application.get('FileManager')
  const normalizedMime = normalizeMimeType(mimeType)
  const ext = mimeToExt(normalizedMime) ?? 'bin'
  const contentHash = hashContent(bytes)

  return persistMediaMutex.runExclusive(`${contentHash}:${ext}`, async () => {
    const candidates = await fileManager.findInternalByContentHash(contentHash)
    for (const candidate of candidates) {
      if (!isToolOutputMediaEntry(candidate) || candidate.ext !== ext || candidate.size !== bytes.byteLength) continue
      if (options?.retentions) {
        try {
          options.retentions.push(fileManager.retainTemporaryEntry(candidate.id))
          return candidate
        } catch {
          // Stale entry disappeared before retention could be acquired; keep scanning or recreate.
          continue
        }
      }
      return candidate
    }

    const digest = createHash('sha256').update(bytes).digest('hex').slice(0, 16)
    const created = await fileManager.createInternalEntry({
      source: 'bytes',
      data: Buffer.from(bytes),
      name: `tool_media_${digest}`,
      ext,
      cleanupPolicy: 'delete_when_unreferenced'
    })
    if (options?.retentions) {
      options.retentions.push(fileManager.retainTemporaryEntry(created.id))
    }
    return created
  })
}

async function externalizeInlineMediaBlock(
  value: unknown,
  sourcePath?: string,
  options?: ToolMediaPersistenceOptions
): Promise<unknown> {
  const directMedia =
    inlineToolImageSchema.safeParse(value).data ??
    inlineToolAudioSchema.safeParse(value).data ??
    inlineToolVideoSchema.safeParse(value).data
  if (directMedia) {
    const rawBytes = Buffer.from(directMedia.data, 'base64')
    const entry = await persistToolOutputMedia(rawBytes, directMedia.mimeType, options)
    const refType =
      directMedia.type === 'image' ? 'image_ref' : directMedia.type === 'audio' ? 'audio_ref' : 'video_ref'
    return {
      ...omit(directMedia, ['type', 'data', 'mimeType']),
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
    const entry = await persistToolOutputMedia(rawBytes, mimeType, options)
    const nextResource: PersistedToolResourceBlob['resource'] = {
      ...omit(resourceBlob.resource, ['blob']),
      uri: resourceBlob.resource.uri,
      blobRef: { fileEntryId: entry.id, mimeType, bytes: rawBytes.byteLength }
    }
    return { ...resourceBlob, resource: nextResource }
  }

  return value
}

export async function externalizeToolOutputMediaInOutput(
  output: unknown,
  sourcePath?: string,
  options?: ToolMediaPersistenceOptions
): Promise<{ output: unknown; changed: boolean }> {
  return mapRecognizedToolMediaBlocksAsync(output, async (block) => {
    try {
      return await externalizeInlineMediaBlock(block, sourcePath, options)
    } catch (error) {
      logger.warn('Failed to externalize tool output media; retaining inline block', {
        error: error instanceof Error ? error.message : String(error)
      })
      return block
    }
  })
}

export async function readToolMediaAsBase64(fileEntryId: string): Promise<string> {
  const entry = fileEntryService.findById(fileEntryId)
  if (!entry || !isToolOutputMediaEntry(entry)) {
    throw new Error(`Persisted tool media entry ${fileEntryId} is unavailable`)
  }
  const { content } = await application.get('FileManager').read(fileEntryId, { encoding: 'binary' })
  return Buffer.from(content).toString('base64')
}

async function hydrateMediaBlock(block: unknown, options?: HydrateToolMediaOptions): Promise<unknown> {
  const modalities = options?.modalities
  const directRef =
    (modalities?.image !== false ? persistedToolImageRefSchema.safeParse(block).data : undefined) ??
    (modalities?.audio !== false ? persistedToolAudioRefSchema.safeParse(block).data : undefined) ??
    (modalities?.video !== false ? persistedToolVideoRefSchema.safeParse(block).data : undefined)

  if (directRef) {
    const data = await readToolMediaAsBase64(directRef.fileEntryId)
    const inlineType = directRef.type === 'image_ref' ? 'image' : directRef.type === 'audio_ref' ? 'audio' : 'video'
    return {
      ...omit(directRef, ['type', 'fileEntryId', 'mimeType', 'bytes', 'sourcePath', 'width', 'height']),
      type: inlineType,
      data,
      mimeType: directRef.mimeType
    }
  }

  if (modalities?.resourceBlob !== false) {
    const resourceBlob = persistedToolResourceBlobSchema.safeParse(block).data
    if (resourceBlob) {
      const data = await readToolMediaAsBase64(resourceBlob.resource.blobRef.fileEntryId)
      return {
        ...resourceBlob,
        resource: {
          ...omit(resourceBlob.resource, ['blobRef']),
          uri: resourceBlob.resource.uri,
          blob: data
        }
      }
    }
  }

  return block
}

export async function hydrateToolOutputMedia(output: unknown, options?: HydrateToolMediaOptions): Promise<unknown> {
  const { output: hydrated } = await mapRecognizedToolMediaBlocksAsync(output, async (block) => {
    try {
      return await hydrateMediaBlock(block, options)
    } catch (error) {
      if (options?.strict) throw error
      logger.warn('Failed to hydrate persisted tool output media; retaining marker', {
        error: error instanceof Error ? error.message : String(error)
      })
      return block
    }
  })
  return hydrated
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

async function externalizeToolPart(
  part: CherryMessagePart,
  options?: ToolMediaPersistenceOptions
): Promise<CherryMessagePart> {
  if (!isExternalizableToolPart(part)) return part
  const sourcePath = extractPathFromToolArgs(part.input)
  const { output, changed } = await externalizeToolOutputMediaInOutput(part.output, sourcePath, options)
  return changed ? { ...part, output } : part
}

export async function externalizeToolOutputMediaInParts(
  parts: CherryMessagePart[],
  options?: ToolMediaPersistenceOptions
): Promise<CherryMessagePart[]> {
  let changed = false
  const next = await Promise.all(
    parts.map(async (part) => {
      const updated = await externalizeToolPart(part, options)
      if (updated !== part) changed = true
      return updated
    })
  )
  return changed ? next : parts
}

function partsIterable(partsOrBody: MessagePartBody | Iterable<CherryMessagePart>): Iterable<CherryMessagePart> {
  return 'parts' in partsOrBody && typeof partsOrBody.parts === 'function'
    ? partsOrBody.parts()
    : (partsOrBody as Iterable<CherryMessagePart>)
}

export function hasInlineToolOutputMedia(partsOrBody: MessagePartBody | Iterable<CherryMessagePart>): boolean {
  for (const part of partsIterable(partsOrBody)) {
    if (isExternalizableToolPart(part) && hasInlineToolMedia(part.output)) return true
  }
  return false
}

export function needsAgentSessionToolMediaExternalization(
  partsOrBody: MessagePartBody | Iterable<CherryMessagePart>
): boolean {
  for (const part of partsIterable(partsOrBody)) {
    if (!isToolUIPart(part) || part.state !== 'output-available' || isPersistedToolOutput(part.output)) continue
    if (isDeferredToolOutput(part.output) || hasInlineToolMedia(part.output)) return true
  }
  return false
}

export async function externalizePersistedAgentSessionToolMedia(
  sessionId: string,
  messageId: string
): Promise<boolean> {
  return agentExternalizeMutex.runExclusive(`${sessionId}:${messageId}`, async () => {
    const targets = agentSessionMessageService.getToolOutputsForExternalization(sessionId, messageId)
    if (targets.length === 0) return false

    const retentions: Disposable[] = []
    try {
      const replacements: Array<{ partId: string; toolCallId: string; output: unknown }> = []
      for (const target of targets) {
        const { output, changed } = await externalizeToolOutputMediaInOutput(
          target.output,
          extractPathFromToolArgs(target.input),
          { retentions }
        )
        if (changed) replacements.push({ partId: target.partId, toolCallId: target.toolCallId, output })
      }
      if (replacements.length === 0) return false
      return agentSessionMessageService.replaceToolOutputMedia(sessionId, messageId, replacements)
    } finally {
      disposeRetentions(retentions)
    }
  })
}
