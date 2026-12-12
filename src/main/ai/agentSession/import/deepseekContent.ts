import { extname } from 'node:path'

import { fileTypeFromBuffer } from 'file-type'
import { v7 as uuid } from 'uuid'

import { application } from '@application'
import { t } from '@main/i18n'
import type { CherryMessagePart } from '@shared/data/types/message'
import { withCherryMeta } from '@shared/data/types/uiParts'

import type { DeepseekMessage } from './deepseek'

export interface ImportedContent {
  parts: CherryMessagePart[]
}

export async function deepseekContent(
  source: DeepseekMessage,
  read: (name: string) => Promise<Buffer>,
  files: Record<string, string>,
  saveFile: (sourceId: string, entryId: string) => void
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
        const content = typeof asRecord.content === 'string' ? asRecord.content : String(asRecord.content ?? '')
        text(content)
        break
      }
      case 'THINK': {
        const content = typeof asRecord.content === 'string' ? asRecord.content : String(asRecord.content ?? '')
        const elapsed =
          typeof asRecord.elapsed_secs === 'number' ? asRecord.elapsed_secs : Number(asRecord.elapsed_secs)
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
        const queries = Array.isArray(asRecord.queries)
          ? asRecord.queries.map((item) => (typeof item === 'string' ? item : String(item)))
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
          const attachmentId = typeof raw.id === 'string' || typeof raw.id === 'number' ? String(raw.id) : ''
          const attachmentName = typeof raw.file_name === 'string' ? raw.file_name : String(raw.file_name ?? 'file')
          const exportPath = typeof raw.export_path === 'string' ? raw.export_path : null
          const attachmentIsImage = Boolean(raw.is_image)
          if (!attachmentId || !attachmentName) continue
          if (exportPath === null) {
            text(t('agent.import.missing_file', { name: attachmentName }))
            continue
          }
          const bytes = await read(exportPath)
          const mediaType = (await fileTypeFromBuffer(bytes))?.mime ?? 'application/octet-stream'
          if (attachmentIsImage && !['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(mediaType)) {
            text(t('agent.import.missing_file', { name: attachmentName }))
            continue
          }
          const manager = application.get('FileManager')
          let entryId = Object.hasOwn(files, attachmentId) ? files[attachmentId] : undefined
          if (!entryId) {
            const ext = extname(attachmentName).slice(1)
            const entry = await manager.createInternalEntry({
              source: 'bytes',
              data: bytes,
              name: attachmentName.replace(/[\\/]/g, '_'),
              ext: ext || null,
              cleanupPolicy: 'manual'
            })
            entryId = entry.id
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
