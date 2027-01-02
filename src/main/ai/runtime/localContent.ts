import { stat } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'

import { loggerService } from '@logger'
import { materializeNativeFilePart } from '@main/ai/messages/fileProcessor'
import { t } from '@main/i18n'
import type { FileUIPart } from '@shared/data/types/message'
import { isScheduledRunReportPart } from '@shared/data/types/uiParts'
import { parseDataUrl } from '@shared/utils/dataUrl'
import { createLocalError } from '@shared/utils/localError'

import { classifyInlineSlashCommand } from '../agentSession/inlineHandoffGuard'
import {
  appendAgentAttachmentPaths,
  localFilePath,
  withAgentContext,
  wrapAgentSessionDeliveryContent
} from './agentUserContent'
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
  const contextCount = input.context?.length ?? 0
  const appendedContext =
    contextCount > 0 &&
    (input.contextPlacement !== undefined
      ? input.contextPlacement === 'append'
      : classifyInlineSlashCommand(input.message.data?.parts) === 'prompt')
  const message = withAgentContext(input.message, input.context, input.contextPlacement)
  const totalParts = message.data.parts?.length ?? 0
  const textParts: string[] = []
  const mediaBlocks: Array<Exclude<LocalPromptBlock, { type: 'text' }>> = []
  const attachments: Array<{ filename?: string; path: string }> = []

  for (const [index, part] of (message.data.parts ?? []).entries()) {
    if (part.type === 'data-knowledge-scope' || part.type === 'data-channel-context') continue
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

    // withAgentContext prepends history on ordinary turns and appends it after prompt slash commands.
    const historical = appendedContext ? index >= totalParts - contextCount : index < contextCount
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
      } else if (!rawPath && !historical) {
        throw new Error(
          kind === 'image'
            ? t('agent.session.attachment.image_unsupported')
            : t('agent.session.attachment.audio_unsupported')
        )
      }
    }

    if (!readablePath) {
      if (historical) {
        textParts.push(`Unavailable historical attachment: ${JSON.stringify(part.filename || part.mediaType)}`)
        continue
      }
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

export async function tryInlineFileContent(part: FileUIPart): Promise<{ mimeType: string; data: string } | null> {
  for (let attempt = 0; ; attempt++) {
    const materialized = await materializeNativeFilePart(part)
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
