import type { LanguageModelV3DataContent, LanguageModelV3FilePart, LanguageModelV3Prompt } from '@ai-sdk/provider'
import type { LanguageModelMiddleware } from 'ai'

import { definePlugin } from '@cherrystudio/ai-core'
import { type AttachmentImageCompressionMode, compressImagePayload } from '@main/ai/messages/fileProcessor'
import { matchesPreset } from '@shared/utils/provider'
import { SystemProviderIds } from '@shared/utils/systemProviderId'

import type { RequestFeature } from '../feature'

const COMPRESSIBLE_IMAGE_MIME_RE = /^image\/(?:png|jpeg|webp|gif)$/i

function parseDataUrlBytes(
  rawUrl: string,
  fallbackMediaType: string
): { bytes: Buffer; mediaType: string; originalBase64Length?: number } | null {
  const comma = rawUrl.indexOf(',')
  if (comma < 0) return null
  const header = rawUrl.slice(5, comma)
  const payload = rawUrl.slice(comma + 1)
  const semi = header.indexOf(';')
  const mediaType = (semi >= 0 ? header.slice(0, semi) : header).trim() || fallbackMediaType
  if (!COMPRESSIBLE_IMAGE_MIME_RE.test(mediaType)) return null
  if (/;base64$/i.test(header)) {
    return { bytes: Buffer.from(payload, 'base64'), mediaType, originalBase64Length: payload.length }
  }
  return {
    bytes: Buffer.from(
      payload.replace(/%([0-9a-f]{2})/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16))),
      'binary'
    ),
    mediaType
  }
}

function extractInlineImage(
  data: LanguageModelV3DataContent,
  mediaType: string
): { bytes: Buffer; mediaType: string; originalBase64Length?: number } | null {
  if (data instanceof URL) {
    return data.protocol === 'data:' ? parseDataUrlBytes(data.toString(), mediaType) : null
  }
  if (typeof data === 'string') {
    if (data.startsWith('data:')) return parseDataUrlBytes(data, mediaType)
    if (!COMPRESSIBLE_IMAGE_MIME_RE.test(mediaType)) return null
    if (!data || /^(?:https?:|file-)/i.test(data)) return null
    return { bytes: Buffer.from(data, 'base64'), mediaType, originalBase64Length: data.length }
  }
  if (data instanceof Uint8Array) {
    if (!COMPRESSIBLE_IMAGE_MIME_RE.test(mediaType)) return null
    return { bytes: Buffer.from(data.buffer, data.byteOffset, data.byteLength), mediaType }
  }
  return null
}

async function compressFilePart(
  part: LanguageModelV3FilePart,
  mode: AttachmentImageCompressionMode
): Promise<LanguageModelV3FilePart> {
  const extracted = extractInlineImage(part.data, part.mediaType)
  if (!extracted) return part
  const compressed = await compressImagePayload(extracted.bytes, extracted.mediaType, mode, {
    filename: part.filename,
    originalBase64Length: extracted.originalBase64Length
  })
  if (!compressed) return part
  return { ...part, mediaType: compressed.mediaType, data: compressed.base64 }
}

/**
 * Compresses inline user-message images on the serving CherryIN model only,
 * leaving the upstream prompt untouched so cross-provider fallbacks never
 * receive pre-compressed bytes (and CherryIN fallbacks still compress).
 */
export function createCherryInImageCompressionMiddleware(
  mode: AttachmentImageCompressionMode
): LanguageModelMiddleware {
  return {
    specificationVersion: 'v3',
    transformParams: async ({ params }) => {
      if (!Array.isArray(params.prompt)) return params
      params.abortSignal?.throwIfAborted()

      let promptChanged = false
      const nextPrompt: LanguageModelV3Prompt = await Promise.all(
        params.prompt.map(async (message) => {
          if (message.role !== 'user') return message
          let messageChanged = false
          const nextContent = await Promise.all(
            message.content.map(async (part) => {
              if (part.type !== 'file') return part
              const nextPart = await compressFilePart(part, mode)
              if (nextPart !== part) messageChanged = true
              return nextPart
            })
          )
          if (!messageChanged) return message
          promptChanged = true
          return { ...message, content: nextContent }
        })
      )

      params.abortSignal?.throwIfAborted()
      return promptChanged ? { ...params, prompt: nextPrompt } : params
    }
  }
}

const createCherryInImageCompressionPlugin = (mode: AttachmentImageCompressionMode) =>
  definePlugin({
    name: 'cherryin-image-compression',
    configureContext: (context) => {
      context.middlewares ??= []
      context.middlewares.push(createCherryInImageCompressionMiddleware(mode))
    }
  })

/** Compresses user-message images when the active serving model routes through CherryIN. */
export const cherryInImageCompressionFeature: RequestFeature = {
  name: 'cherryin-image-compression',
  applies: (scope) => matchesPreset(scope.provider, SystemProviderIds.cherryin),
  contributeModelAdapters: (scope) => [
    createCherryInImageCompressionPlugin(scope.request.contextOwner === 'caller' ? 'preserve-geometry' : 'full')
  ]
}
