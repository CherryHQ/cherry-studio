import { stat } from 'node:fs/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { application } from '@application'
import { loggerService } from '@logger'
import { materializeNativeFilePart } from '@main/ai/messages/fileProcessor'
import { HeifAttachmentError } from '@main/ai/messages/HeifAttachmentError'
import { t } from '@main/i18n'
import type { FileUIPart } from '@shared/data/types/message'
import { isScheduledRunReportPart, readCherryMeta } from '@shared/data/types/uiParts'
import { parseDataUrl } from '@shared/utils/dataUrl'
import { createLocalError } from '@shared/utils/localError'

import { appendAgentAttachmentPaths, withAgentContext, wrapAgentSessionDeliveryContent } from './agentUserContent'
import type { AgentRuntimeUserInput } from './types'

const logger = loggerService.withContext('ai:localContent')

export type LocalContent = { type: 'text'; text: string } | { type: 'image'; mimeType: string; data: string }

export type LocalPromptBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; mimeType: string; data: string; uri?: string }
  | { type: 'audio'; mimeType: string; data: string }

export type LocalPromptCapabilities = {
  images: boolean
  audio: boolean
}

export async function localContent(input: AgentRuntimeUserInput, images: boolean): Promise<LocalContent[]> {
  const blocks = await buildLocalPromptContent(input, { images, audio: false })
  const content: LocalContent[] = []
  for (const block of blocks) {
    if (block.type === 'text') {
      content.push(block)
    } else if (block.type === 'image') {
      content.push({ type: 'image', mimeType: block.mimeType, data: block.data })
    }
  }
  return content
}

export async function buildLocalPromptContent(
  input: AgentRuntimeUserInput,
  capabilities: LocalPromptCapabilities
): Promise<LocalPromptBlock[]> {
  const message = withAgentContext(input.message, input.context)
  const textParts: string[] = []
  const mediaBlocks: Array<Exclude<LocalPromptBlock, { type: 'text' }>> = []
  const attachments: Array<{ filename?: string; path: string }> = []

  for (const part of message.data.parts ?? []) {
    if (part.type === 'data-knowledge-scope') continue
    if (part.type === 'text') {
      textParts.push(part.text)
      continue
    }
    if (isScheduledRunReportPart(part)) {
      textParts.push(part.data.report)
      continue
    }
    if (part.type !== 'file') {
      throw new Error(`Unsupported local agent input: ${part.type}`)
    }

    const rawPath = localFilePath(part)
    const readablePath = rawPath ? await verifyLocalFile(rawPath) : undefined
    const unavailable = () =>
      createLocalError(t('agent.session.attachment.unavailable', { name: part.filename ?? part.mediaType }))
    const kind = part.mediaType.startsWith('image/')
      ? 'image'
      : part.mediaType.startsWith('audio/')
        ? 'audio'
        : undefined

    if (kind) {
      const supported = kind === 'image' ? capabilities.images : capabilities.audio
      if (supported) {
        const inlined = await tryInlineFileContent(part)
        if (inlined) {
          if (kind === 'image') {
            mediaBlocks.push({
              type: 'image',
              ...inlined,
              ...(readablePath ? { uri: pathToFileURL(readablePath).href } : {})
            })
          } else {
            mediaBlocks.push({ type: 'audio', ...inlined })
          }
          if (readablePath) {
            attachments.push({ filename: part.filename, path: readablePath })
          }
          continue
        }
        // Un-inlinable local media (e.g. HEIC/TIFF/SVG) falls back to its local path when available.
        if (readablePath) {
          attachments.push({ filename: part.filename, path: readablePath })
          continue
        }
        throw unavailable()
      }

      if (readablePath) {
        attachments.push({ filename: part.filename, path: readablePath })
        continue
      }
      if (rawPath) {
        throw unavailable()
      }
      throw new Error(
        kind === 'image'
          ? t('agent.session.attachment.image_unsupported')
          : t('agent.session.attachment.audio_unsupported')
      )
    }

    if (!readablePath) {
      throw unavailable()
    }
    attachments.push({ filename: part.filename, path: readablePath })
  }

  const combinedText = wrapAgentSessionDeliveryContent(
    message,
    appendAgentAttachmentPaths(textParts.join('\n'), attachments)
  )
  const content: LocalPromptBlock[] = []
  if (combinedText.length > 0 || (textParts.length > 0 && mediaBlocks.length === 0)) {
    content.push({ type: 'text', text: combinedText })
  }
  content.push(...mediaBlocks)
  return content
}

async function verifyLocalFile(filePath: string): Promise<string | undefined> {
  const metadata = await stat(filePath).catch(() => undefined)
  return metadata?.isFile() ? filePath : undefined
}

// A pasted attachment's write can still be in flight when the send arrives
// (#26967): the read then fails or returns partial bytes and the turn aborts
// with `attachment.unavailable` even though the file lands about a second
// later. Retry the inline briefly before giving up.
const INLINE_RETRY_DELAYS_MS = [150, 300, 600]
// Non-transient HEIF errors will never succeed on retry; skip the backoff and fall back immediately.
const TERMINAL_HEIF_DETAILS = new Set(['heif_detail_too_large', 'heif_detail_unavailable', 'heif_detail_timeout'])

export async function tryInlineFileContent(part: FileUIPart): Promise<{ mimeType: string; data: string } | null> {
  for (let attempt = 0; ; attempt++) {
    let materialized: FileUIPart | null
    try {
      materialized = await materializeNativeFilePart(part)
    } catch (error) {
      if (!(error instanceof HeifAttachmentError)) throw error
      if (TERMINAL_HEIF_DETAILS.has(error.detailI18nKey)) {
        logger.warn('HEIF inline failed with terminal error; falling back to local path', {
          filename: part.filename,
          detailI18nKey: error.detailI18nKey
        })
        return null
      }
      logger.debug('HEIF inline failed; allowing retry before local-path fallback', {
        filename: part.filename,
        detailI18nKey: error.detailI18nKey
      })
      materialized = null
    }
    const parsed = materialized?.url ? parseDataUrl(materialized.url) : null
    if (parsed?.isBase64 && parsed.data) {
      return { mimeType: parsed.mediaType ?? part.mediaType, data: parsed.data }
    }
    const delayMs = INLINE_RETRY_DELAYS_MS[attempt]
    if (delayMs === undefined) return null
    logger.debug('Attachment inline failed; retrying in case the write is still in flight', {
      filename: part.filename,
      attempt: attempt + 1,
      delayMs
    })
    await new Promise((resolve) => setTimeout(resolve, delayMs))
  }
}

export function localFilePath(part: FileUIPart): string | undefined {
  const meta = readCherryMeta(part)
  if (meta?.remoteAttachment && part.url.startsWith('file://')) {
    return fileURLToPath(part.url)
  }
  if (meta?.fileEntryId) {
    try {
      const physicalPath = application.get('FileManager').getPhysicalPath(meta.fileEntryId)
      return typeof physicalPath === 'string' && physicalPath.length > 0 ? physicalPath : undefined
    } catch {
      return undefined
    }
  }
  return part.url.startsWith('file://') ? fileURLToPath(part.url) : undefined
}
