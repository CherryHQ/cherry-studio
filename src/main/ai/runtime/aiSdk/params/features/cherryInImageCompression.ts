import { createHash } from 'node:crypto'

import type {
  LanguageModelV3DataContent,
  LanguageModelV3FilePart,
  LanguageModelV3Prompt,
  LanguageModelV3StreamPart
} from '@ai-sdk/provider'
import type { LanguageModelMiddleware } from 'ai'

import { definePlugin } from '@cherrystudio/model-runtime/runtime'
import { type AttachmentImageCompressionMode, compressImagePayload } from '@main/ai/messages/fileProcessor'
import { matchesPreset } from '@shared/utils/provider'
import { SystemProviderIds } from '@shared/utils/systemProviderId'

import { getTerminalModelError } from '../../../../utils/retryError'
import type { RequestFeature } from '../feature'

const COMPRESSIBLE_IMAGE_MIME_RE = /^image\/(?:png|jpeg|webp|gif)$/i

// The retry wrapper sees the original prompt, while the provider rejects the compressed bytes.
const promptCompressedImageHashes = new WeakMap<LanguageModelV3Prompt, ReadonlyMap<string, string>>()
const errorCompressedImageHashes = new WeakMap<object, ReadonlyMap<string, string>>()

export function getCompressedUserImageHashAliases(error: unknown): ReadonlyMap<string, string> | undefined {
  const terminal = getTerminalModelError(error)
  return terminal && typeof terminal === 'object' ? errorCompressedImageHashes.get(terminal) : undefined
}

function recordCompressedUserImageHashAliases(error: unknown, aliases: ReadonlyMap<string, string>) {
  const terminal = getTerminalModelError(error)
  if (terminal && typeof terminal === 'object') errorCompressedImageHashes.set(terminal, aliases)
}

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
    if (/^data:/i.test(data)) return parseDataUrlBytes(data, mediaType)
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
  mode: AttachmentImageCompressionMode,
  hashAliases: Map<string, string>
): Promise<LanguageModelV3FilePart> {
  const extracted = extractInlineImage(part.data, part.mediaType)
  if (!extracted) return part
  const compressed = await compressImagePayload(extracted.bytes, extracted.mediaType, mode, {
    filename: part.filename,
    originalBase64Length: extracted.originalBase64Length
  })
  if (!compressed) return part
  const originalHash = createHash('sha256').update(extracted.bytes).digest('hex')
  const compressedHash = createHash('sha256').update(compressed.base64, 'base64').digest('hex')
  if (originalHash !== compressedHash) hashAliases.set(originalHash, compressedHash)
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

      const hashAliases = new Map<string, string>()
      let promptChanged = false
      const nextPrompt: LanguageModelV3Prompt = await Promise.all(
        params.prompt.map(async (message) => {
          if (message.role !== 'user') return message
          let messageChanged = false
          const nextContent = await Promise.all(
            message.content.map(async (part) => {
              if (part.type !== 'file') return part
              const nextPart = await compressFilePart(part, mode, hashAliases)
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
      if (!promptChanged) return params
      if (hashAliases.size) promptCompressedImageHashes.set(nextPrompt, hashAliases)
      return { ...params, prompt: nextPrompt }
    },
    async wrapGenerate({ params, doGenerate }) {
      const aliases = promptCompressedImageHashes.get(params.prompt)
      if (!aliases) return doGenerate()
      try {
        return await doGenerate()
      } catch (error) {
        recordCompressedUserImageHashAliases(error, aliases)
        throw error
      }
    },
    async wrapStream({ params, doStream }) {
      const aliases = promptCompressedImageHashes.get(params.prompt)
      if (!aliases) return doStream()
      try {
        const result = await doStream()
        const boundary = new TransformStream<LanguageModelV3StreamPart, LanguageModelV3StreamPart>({
          transform(part, controller) {
            if (part.type === 'error') recordCompressedUserImageHashAliases(part.error, aliases)
            controller.enqueue(part)
          }
        })
        void result.stream.pipeTo(boundary.writable, { preventAbort: true }).catch((error: unknown) => {
          recordCompressedUserImageHashAliases(error, aliases)
          return boundary.writable.abort(error).catch(() => {})
        })
        return { ...result, stream: boundary.readable }
      } catch (error) {
        recordCompressedUserImageHashAliases(error, aliases)
        throw error
      }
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
