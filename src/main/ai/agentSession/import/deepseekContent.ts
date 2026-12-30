import { createReadStream } from 'node:fs'
import { extname } from 'node:path'
import { Readable } from 'node:stream'

import { type AnyWebReadableStream, fileTypeFromBuffer, fileTypeFromStream } from 'file-type'
import { v7 as uuid } from 'uuid'

import { application } from '@application'
import { t } from '@main/i18n'
import { isDataApiResourceNotFoundError } from '@shared/data/api/errors'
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
  // Cancelling a later attachment must not cancel a reader the detector has already released.
  const stream = createReadStream(filePath, { signal })
  try {
    const detected = await fileTypeFromStream(Readable.toWeb(stream) as AnyWebReadableStream<Uint8Array>)
    return detected?.mime ?? 'application/octet-stream'
  } finally {
    stream.destroy()
  }
}

async function stagedMediaType(entryId: string, signal?: AbortSignal): Promise<string | undefined> {
  try {
    return await detectFileMediaType(application.get('FileManager').getPhysicalPath(entryId), signal)
  } catch (error) {
    // The user may have removed the staged copy while the import was stopped.
    if (isDataApiResourceNotFoundError(error, 'FileEntry') || (error as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return undefined
    }
    throw error
  }
}

async function importAttachmentStream(
  file: DeepseekFile,
  exportPath: string,
  openStream: (name: string) => AsyncIterable<Buffer>,
  signal?: AbortSignal
): Promise<{ entryId: string; mediaType: string }> {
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
      throw new Error('Unsupported DeepSeek image')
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
        throw new Error('Unsupported DeepSeek image')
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
    switch (part.type) {
      case 'REQUEST':
      case 'RESPONSE':
      case 'TEMPLATE_RESPONSE':
      case 'CONTENT_RISK':
        text(part.content)
        break
      case 'THINK':
        parts.push(
          withCherryMeta(
            { type: 'reasoning', text: part.content, state: 'done' },
            { ...(part.elapsed_secs != null && { thinkingMs: part.elapsed_secs * 1000 }) }
          )
        )
        break
      case 'TOOL_SEARCH':
      case 'TOOL_OPEN':
      case 'TOOL_IMAGE_SEARCH':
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
              ? { queries: part.queries }
              : part.type === 'TOOL_OPEN'
                ? { url: part.url }
                : {},
          output: part,
          callProviderMetadata: { cherry: { tool: { type: 'provider' } } }
        })
        break
      case 'FILE':
        for (const file of part.files) {
          signal?.throwIfAborted()
          if (file.export_path === null) {
            text(t('agent.import.missing_file', { name: file.file_name }))
            continue
          }
          let entryId = Object.hasOwn(files, file.id) ? files[file.id] : undefined
          let mediaType = entryId ? await stagedMediaType(entryId, signal) : undefined
          if (entryId && mediaType) {
            if (file.is_image && !SUPPORTED_IMAGE_TYPES.has(mediaType)) {
              throw new Error('Unsupported DeepSeek image')
            }
          } else {
            const imported = await importAttachmentStream(file, file.export_path, openStream, signal)
            entryId = imported.entryId
            mediaType = imported.mediaType
            saveFile(file.id, entryId)
          }
          const url = application.get('FileManager').getUrl(entryId)
          parts.push(
            withCherryMeta({ type: 'file', url, filename: file.file_name, mediaType }, { fileEntryId: entryId })
          )
        }
    }
  }
  return { parts }
}
