import { CallToolResultSchema } from '@modelcontextprotocol/core'

import { extractOutputMetadata } from '@renderer/utils/message/toolOutput'
import { isDeferredToolOutput } from '@shared/ai/transport'
import { isPlainRecord } from '@shared/utils/type'

import type { NormalizedContentBlock, NormalizedToolOutput } from './toolCallView'

function extractTextFromContentArray(content: unknown): string | undefined {
  if (typeof content === 'string') return content.trim() || undefined
  if (!Array.isArray(content)) return undefined

  const text = content
    .map((item) => (isPlainRecord(item) && typeof item.text === 'string' ? item.text : undefined))
    .filter((item): item is string => Boolean(item?.trim()))
    .join('\n')
    .trim()

  return text || undefined
}

/**
 * Extract human-readable error text from strings, MCP error envelopes (`{ isError, content }`),
 * or `{ error }` / `{ message }` payloads.
 */
export function extractNormalizedErrorText(output: unknown, fallbackErrorText?: string): string | undefined {
  if (typeof output === 'string' && output.trim()) return output.trim()
  if (isPlainRecord(output)) {
    const contentText = extractTextFromContentArray(output.content)
    if (contentText) return contentText
    if (typeof output.error === 'string' && output.error.trim()) return output.error.trim()
    if (typeof output.message === 'string' && output.message.trim()) return output.message.trim()
  }
  return typeof fallbackErrorText === 'string' && fallbackErrorText.trim() ? fallbackErrorText.trim() : undefined
}

function normalizeCallToolBlocks(rawOutput: unknown): {
  blocks?: readonly NormalizedContentBlock[]
  text?: string
  isError: boolean
} {
  if (typeof rawOutput === 'string') {
    return { text: rawOutput, isError: false }
  }
  if (isPlainRecord(rawOutput) && !Array.isArray(rawOutput.content)) {
    return { isError: rawOutput.isError === true }
  }
  if (Array.isArray(rawOutput)) {
    const first = rawOutput[0]
    if (rawOutput.length === 0 || !isPlainRecord(first) || typeof first.type !== 'string') {
      return { isError: false }
    }
  }
  const candidate = Array.isArray(rawOutput) ? { content: rawOutput } : rawOutput
  const parsed = CallToolResultSchema.safeParse(candidate)
  if (!parsed.success) {
    return {
      text: typeof rawOutput === 'string' ? rawOutput : undefined,
      isError: isPlainRecord(rawOutput) && rawOutput.isError === true
    }
  }

  const blocks: NormalizedContentBlock[] = []
  const texts: string[] = []
  for (const item of parsed.data.content) {
    if (item.type === 'text') {
      blocks.push({ kind: 'text', text: item.text })
      if (item.text.trim()) texts.push(item.text)
    } else if (item.type === 'image' && item.data) {
      blocks.push({
        kind: 'image',
        url: `data:${item.mimeType ?? 'image/png'};base64,${item.data}`,
        mimeType: item.mimeType
      })
    } else if (item.type === 'audio' && item.data) {
      blocks.push({ kind: 'audio', data: item.data, mimeType: item.mimeType ?? 'audio/mpeg' })
    } else if (item.type === 'resource_link') {
      if (item.mimeType?.startsWith('image/') && item.uri.startsWith('cherry-media://tool-result/')) {
        blocks.push({ kind: 'image', url: item.uri, mimeType: item.mimeType, alt: item.name })
      } else {
        blocks.push({ kind: 'link', url: item.uri, label: item.name, mimeType: item.mimeType })
      }
    }
  }

  return {
    blocks: blocks.length > 0 ? blocks : undefined,
    text: texts.length > 0 ? texts.join('\n') : undefined,
    isError: parsed.data.isError === true
  }
}

/**
 * Unwrap a raw part output once (including Pi `structuredContent`/array envelopes and
 * deferred tool references) into a normalized storage descriptor.
 */
export function normalizeToolOutput({
  rawOutput,
  canonicalOutput,
  piResult,
  isPiTransport,
  preExtractedResponse
}: {
  rawOutput: unknown
  canonicalOutput?: unknown
  piResult?: unknown
  isPiTransport?: boolean
  preExtractedResponse?: unknown
}): NormalizedToolOutput | undefined {
  if (isDeferredToolOutput(rawOutput)) {
    return { storage: 'deferred', ref: rawOutput }
  }

  let effectiveRaw =
    preExtractedResponse ?? (rawOutput !== undefined ? extractOutputMetadata(rawOutput).response : undefined)
  if (effectiveRaw === undefined && canonicalOutput !== undefined) {
    effectiveRaw = canonicalOutput
  }

  if (isPiTransport && piResult !== undefined) {
    const piCandidate = isPlainRecord(piResult)
      ? piResult.structuredContent
      : Array.isArray(piResult)
        ? { content: piResult }
        : undefined
    const piParsed = CallToolResultSchema.safeParse(piCandidate)
    if (piParsed.success) {
      effectiveRaw = piParsed.data
    }
  }

  if (effectiveRaw === undefined) return undefined
  if (isDeferredToolOutput(effectiveRaw)) {
    return { storage: 'deferred', ref: effectiveRaw }
  }

  const { blocks, text, isError } = normalizeCallToolBlocks(effectiveRaw)
  return {
    storage: 'inline',
    raw: effectiveRaw,
    ...(text !== undefined && { text }),
    ...(blocks !== undefined && { blocks }),
    isError
  }
}
