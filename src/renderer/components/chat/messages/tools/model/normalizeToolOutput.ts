import { CallToolResultSchema } from '@modelcontextprotocol/core'

import { extractOutputMetadata } from '@renderer/utils/message/toolOutput'
import { isDeferredToolOutput } from '@shared/ai/transport'
import { isPlainRecord } from '@shared/utils/type'

import type { NormalizedContentBlock, NormalizedToolOutput } from './toolCallView'

export type ParsedCallToolResult = ReturnType<typeof CallToolResultSchema.parse>

const strictCallToolResultCache = new WeakMap<object, ParsedCallToolResult | null>()
const unwrappedCallToolResultCache = new WeakMap<object, ParsedCallToolResult | null>()

/**
 * Parse an MCP `CallToolResult` envelope (optionally wrapping an array of blocks) once per object reference.
 */
export function parseCallToolResult(
  output: unknown,
  options?: { allowUnwrappedArray?: boolean }
): ParsedCallToolResult | null {
  if (!output || typeof output !== 'object') return null

  const allowUnwrappedArray = options?.allowUnwrappedArray === true
  const cache = allowUnwrappedArray ? unwrappedCallToolResultCache : strictCallToolResultCache
  if (cache.has(output)) {
    return cache.get(output) ?? null
  }

  const isArray = Array.isArray(output)
  if (isArray && !allowUnwrappedArray) {
    cache.set(output, null)
    return null
  }
  if (!isArray && !('content' in output)) {
    cache.set(output, null)
    return null
  }

  const candidate = isArray ? { content: output } : output
  const parsed = CallToolResultSchema.safeParse(candidate)
  const value = parsed.success ? parsed.data : null
  cache.set(output, value)
  return value
}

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
  const parsedData = parseCallToolResult(rawOutput, { allowUnwrappedArray: true })
  if (!parsedData) {
    return {
      text: typeof rawOutput === 'string' ? rawOutput : undefined,
      isError: isPlainRecord(rawOutput) && rawOutput.isError === true
    }
  }

  const blocks: NormalizedContentBlock[] = []
  const texts: string[] = []
  for (const item of parsedData.content) {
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
    isError: parsedData.isError === true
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
    const piParsed = isPlainRecord(piResult)
      ? parseCallToolResult(piResult.structuredContent)
      : Array.isArray(piResult)
        ? parseCallToolResult(piResult, { allowUnwrappedArray: true })
        : null
    if (piParsed) {
      effectiveRaw = piParsed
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
