import { CallToolResultSchema } from '@modelcontextprotocol/core'

import { extractOutputMetadata } from '@renderer/utils/message/toolOutput'
import { isDeferredToolOutput } from '@shared/ai/transport'
import { isPlainRecord } from '@shared/utils/type'

import type { NormalizedToolOutput } from './toolCallView'

export type ParsedCallToolResult = ReturnType<typeof CallToolResultSchema.parse>

const strictCallToolResultCache = new WeakMap<object, ParsedCallToolResult | null>()
const unwrappedCallToolResultCache = new WeakMap<object, ParsedCallToolResult | null>()

function unwrapAcpContentItem(item: unknown): unknown {
  if (
    isPlainRecord(item) &&
    item.type === 'content' &&
    isPlainRecord(item.content) &&
    typeof item.content.type === 'string'
  ) {
    return item.content
  }
  return item
}

function unwrapAcpContentArray(items: readonly unknown[]): readonly unknown[] {
  let changed = false
  const next = items.map((item) => {
    const unwrapped = unwrapAcpContentItem(item)
    if (unwrapped !== item) changed = true
    return unwrapped
  })
  return changed ? next : items
}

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

  let candidate: unknown
  if (isArray) {
    candidate = { content: unwrapAcpContentArray(output) }
  } else {
    const rawContent = (output as { content?: unknown }).content
    if (Array.isArray(rawContent)) {
      const unwrapped = unwrapAcpContentArray(rawContent)
      candidate = unwrapped === rawContent ? output : { ...output, content: unwrapped }
    } else {
      candidate = output
    }
  }
  const parsed = CallToolResultSchema.safeParse(candidate)
  const value = parsed.success ? parsed.data : null
  cache.set(output, value)
  return value
}

function extractTextFromContentArray(content: unknown): string | undefined {
  if (typeof content === 'string') return content.trim() || undefined
  if (!Array.isArray(content)) return undefined

  const text = content
    .map((raw) => {
      const item = unwrapAcpContentItem(raw)
      return isPlainRecord(item) && typeof item.text === 'string' ? item.text : undefined
    })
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

  const texts: string[] = []
  for (const item of parsedData.content) {
    if (item.type === 'text' && item.text.trim()) {
      texts.push(item.text)
    }
  }

  return {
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

  const { text, isError } = normalizeCallToolBlocks(effectiveRaw)
  return {
    storage: 'inline',
    raw: effectiveRaw,
    ...(text !== undefined && { text }),
    isError
  }
}
