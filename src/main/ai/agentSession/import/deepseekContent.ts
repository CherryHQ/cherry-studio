import { createReadStream } from 'node:fs'
import { extname } from 'node:path'
import { Readable } from 'node:stream'

import { type AnyWebReadableStream, fileTypeFromBuffer, fileTypeFromStream } from 'file-type'
import { v7 as uuid } from 'uuid'

import { application } from '@application'
import { t } from '@main/i18n'
import type { CherryMessagePart } from '@shared/data/types/message'
import { withCherryMeta } from '@shared/data/types/uiParts'

import type { DeepseekFile, DeepseekMessage } from './deepseek'

export interface ImportedContent {
  parts: CherryMessagePart[]
}

const SUPPORTED_IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])
// Enough leading bytes to sniff supported image headers before streaming to disk.
const HEADER_SNIFF_BYTES = 4100

// Stream-based detection avoids fileTypeFromFile's non-literal import('strtok3'),
// which fails to resolve when file-type is bundled into the packaged main process.
async function detectFileMediaType(filePath: string, signal?: AbortSignal): Promise<string> {
  const stream = createReadStream(filePath)
  try {
    const detected = await fileTypeFromStream(Readable.toWeb(stream) as AnyWebReadableStream<Uint8Array>, { signal })
    return detected?.mime ?? 'application/octet-stream'
  } finally {
    stream.destroy()
  }
}

async function importAttachmentStream(
  file: DeepseekFile,
  exportPath: string,
  openStream: (name: string) => AsyncIterable<Buffer>,
  signal?: AbortSignal
): Promise<{ entryId: string; mediaType: string } | null> {
  const iterator = openStream(exportPath)[Symbol.asyncIterator]()
  try {
    const headChunks: Buffer[] = []
    let headLength = 0
    let done = false
    while (headLength < HEADER_SNIFF_BYTES) {
      signal?.throwIfAborted()
      const next = await iterator.next()
      if (next.done) {
        done = true
        break
      }
      const chunk = Buffer.isBuffer(next.value) ? next.value : Buffer.from(next.value)
      headChunks.push(chunk)
      headLength += chunk.length
    }
    const header = headChunks.length === 1 ? headChunks[0] : Buffer.concat(headChunks)
    const headerType = await fileTypeFromBuffer(header)
    if (file.is_image && !SUPPORTED_IMAGE_TYPES.has(headerType?.mime ?? '')) {
      // Isolate the failure: caller surfaces this file as missing instead
      // of aborting the whole conversation import.
      return null
    }
    const stream = Readable.from(
      (async function* () {
        for (const chunk of headChunks) yield chunk
        if (!done) {
          while (true) {
            const next = await iterator.next()
            if (next.done) break
            yield next.value
          }
        }
      })()
    )
    const manager = application.get('FileManager')
    const ext = extname(file.file_name).slice(1)
    const entry = await manager.createInternalEntry({
      source: 'stream',
      stream,
      name: file.file_name.replace(/[\\/]/g, '_'),
      ext: ext || null,
      cleanupPolicy: 'manual',
      signal
    })
    try {
      const mediaType = await detectFileMediaType(manager.getPhysicalPath(entry.id), signal)
      if (file.is_image && !SUPPORTED_IMAGE_TYPES.has(mediaType)) {
        await manager.permanentDelete(entry.id).catch(() => undefined)
        return null
      }
      return { entryId: entry.id, mediaType }
    } catch (error) {
      await manager.permanentDelete(entry.id).catch(() => undefined)
      throw error
    }
  } finally {
    await iterator.return?.()
  }
}

export async function deepseekContent(
  source: DeepseekMessage,
  openStream: (name: string) => AsyncIterable<Buffer>,
  files: Record<string, string>,
  saveFile: (sourceId: string, entryId: string) => void,
  signal?: AbortSignal
): Promise<ImportedContent> {
  const parts: CherryMessagePart[] = []
  const text = (value: string) => {
    parts.push({ type: 'text', text: value })
  }
  for (const part of source.fragments) {
    const asRecord = part as Record<string, unknown>
    switch (part.type) {
      case 'REQUEST':
      case 'RESPONSE':
      case 'TEMPLATE_RESPONSE':
      case 'CONTENT_RISK': {
        // Defense in depth: only real string content becomes visible text.
        // Wrongly-typed content (object/array/number) stays inert instead of
        // being stringified to "[object Object]".
        const content = asRecord.content
        if (typeof content !== 'string') break
        text(content)
        break
      }
      case 'THINK': {
        const content = asRecord.content
        if (typeof content !== 'string') break
        // Number(null) / Number('') are 0: only a real number or a non-empty
        // numeric string counts as elapsed; anything else omits thinkingMs
        // instead of fabricating 0.
        const rawElapsed = asRecord.elapsed_secs
        const elapsed =
          typeof rawElapsed === 'number'
            ? rawElapsed
            : typeof rawElapsed === 'string' && rawElapsed.trim() !== ''
              ? Number(rawElapsed)
              : Number.NaN
        parts.push(
          withCherryMeta(
            { type: 'reasoning', text: content, state: 'done' },
            { ...(Number.isFinite(elapsed) && elapsed >= 0 ? { thinkingMs: elapsed * 1000 } : {}) }
          )
        )
        break
      }
      case 'TOOL_SEARCH':
      case 'TOOL_OPEN':
      case 'TOOL_IMAGE_SEARCH': {
        // Never present a tool record as completed on an invented status:
        // fragments without a source-reported string status stay inert.
        if (typeof asRecord.status !== 'string' || asRecord.status.length === 0) break
        if (
          part.type === 'TOOL_SEARCH' &&
          asRecord.queries !== undefined &&
          (!Array.isArray(asRecord.queries) || asRecord.queries.some((item) => typeof item !== 'string'))
        )
          break
        const queries = Array.isArray(asRecord.queries)
          ? asRecord.queries.filter((item): item is string => typeof item === 'string')
          : []
        parts.push({
          type: 'dynamic-tool',
          toolCallId: uuid(),
          toolName:
            part.type === 'TOOL_SEARCH'
              ? 'deepseek_search'
              : part.type === 'TOOL_OPEN'
                ? 'deepseek_open'
                : 'deepseek_image_search',
          state: 'output-available',
          input:
            part.type === 'TOOL_SEARCH'
              ? { queries }
              : part.type === 'TOOL_OPEN'
                ? { url: typeof asRecord.url === 'string' ? asRecord.url : null }
                : {},
          output: part,
          callProviderMetadata: { cherry: { tool: { type: 'provider' } } }
        })
        break
      }
      case 'FILE': {
        const attachments = Array.isArray(asRecord.files) ? (asRecord.files as Array<Record<string, unknown>>) : []
        for (const raw of attachments) {
          signal?.throwIfAborted()
          if (!raw || typeof raw !== 'object') continue
          const attachmentId =
            typeof raw.id === 'string' || (typeof raw.id === 'number' && Number.isFinite(raw.id)) ? String(raw.id) : ''
          const attachmentName =
            typeof raw.file_name === 'string'
              ? raw.file_name
              : typeof raw.file_name === 'number' && Number.isFinite(raw.file_name)
                ? String(raw.file_name)
                : 'file'
          const exportPath = typeof raw.export_path === 'string' ? raw.export_path : null
          const attachmentIsImage = raw.is_image === true
          if (!attachmentId || !attachmentName) continue
          if (exportPath === null) {
            text(t('agent.import.missing_file', { name: attachmentName }))
            continue
          }
          const manager = application.get('FileManager')
          let entryId = Object.hasOwn(files, attachmentId) ? files[attachmentId] : undefined
          let mediaType: string
          if (entryId) {
            mediaType = await detectFileMediaType(manager.getPhysicalPath(entryId), signal)
            if (attachmentIsImage && !SUPPORTED_IMAGE_TYPES.has(mediaType)) {
              text(t('agent.import.missing_file', { name: attachmentName }))
              continue
            }
          } else {
            const imported = await importAttachmentStream(
              {
                id: attachmentId,
                file_name: attachmentName,
                file_size: typeof raw.file_size === 'number' && Number.isFinite(raw.file_size) ? raw.file_size : 0,
                export_path: exportPath,
                is_image: attachmentIsImage
              },
              exportPath,
              openStream,
              signal
            )
            if (!imported) {
              text(t('agent.import.missing_file', { name: attachmentName }))
              continue
            }
            entryId = imported.entryId
            mediaType = imported.mediaType
            saveFile(attachmentId, entryId)
          }
          const url = manager.getUrl(entryId)
          parts.push(
            withCherryMeta({ type: 'file', url, filename: attachmentName, mediaType }, { fileEntryId: entryId })
          )
        }
        break
      }
      default:
        break
    }
  }
  return { parts }
}
