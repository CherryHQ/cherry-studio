import type { ToolResultPart } from 'ai'

import { tokenxTokenizer } from '@main/ai/tokens/textTokenizer'
import { toolResultImageSchema } from '@main/utils/toolResultMediaProjection'
import { mapRecognizedToolMediaBlocks } from '@shared/ai/toolMediaRef'
import { isDataUrl } from '@shared/utils/dataUrl'

import type { TurnContent } from './types'

const IMAGE_NODE_TYPES = new Set(['image', 'image_url', 'input_image'])
// A prompt can start with "Data:" and contain a comma. Only attachment fields carry media URLs.
const MEDIA_URL_KEYS = new Set(['url', 'image_url', 'file_url', 'file_data', 'fileUri'])
const MEDIA_PAYLOAD_KEYS = new Set(['data', 'file_data'])
const MEDIA_STRING_MIN_LENGTH = 1_000
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/

interface MessagePart {
  type?: unknown
  state?: unknown
  text?: unknown
  mediaType?: unknown
  input?: unknown
  output?: unknown
}

function partsOf(message: unknown): MessagePart[] {
  const { parts, content } = (message ?? {}) as { parts?: unknown; content?: unknown }
  if (Array.isArray(parts)) return parts as MessagePart[]
  if (typeof content === 'string') return [{ type: 'text', text: content }]
  return Array.isArray(content) ? (content as MessagePart[]) : []
}

function isImagePart(part: MessagePart): boolean {
  return part.type === 'image' || (part.type === 'file' && String(part.mediaType).startsWith('image/'))
}

// Inspect only tool content, leaving inputs and structured metadata as ordinary text.
function toolOutputForRouting(part: MessagePart, turn: TurnContent): unknown {
  if (part.state === 'output-available') {
    return mapRecognizedToolMediaBlocks(part.output, (block) => {
      if (!toolResultImageSchema.safeParse(block).success) return block
      turn.sendsImages = true
      return { type: 'image' }
    }).output
  }

  const result = part.output as ToolResultPart['output']
  if (part.type === 'tool-result' && result?.type === 'content' && Array.isArray(result.value)) {
    const value = result.value.map((item) => {
      if (item.type !== 'image-data' && item.type !== 'image-url' && item.type !== 'image-file-id') return item
      turn.sendsImages = true
      return { type: item.type }
    })
    return { ...result, value }
  }

  return part.output
}

/** Measures UI or model messages plus an optional prompt, leaving media bytes out. */
export function measureTurnMessages(
  messages: ReadonlyArray<unknown> | undefined,
  prompt: string | undefined,
  system: string | undefined
): TurnContent {
  const turn = {
    inputTokens: tokenxTokenizer.count(prompt ?? '') + tokenxTokenizer.count(system ?? ''),
    sendsImages: false
  }
  for (const part of (messages ?? []).flatMap(partsOf)) {
    if (isImagePart(part)) turn.sendsImages = true
    if (typeof part.text === 'string') {
      turn.inputTokens += tokenxTokenizer.count(part.text)
      continue
    }
    const payload = [part.input, toolOutputForRouting(part, turn)].filter((value) => value !== undefined)
    if (payload.length) turn.inputTokens += tokenxTokenizer.count(JSON.stringify(payload))
  }
  return turn
}

function isImageNode(node: Record<string, unknown>): boolean {
  if (typeof node.type === 'string' && IMAGE_NODE_TYPES.has(node.type)) return true
  // Gemini inline data carries no type, only a MIME type.
  return typeof node.mimeType === 'string' && node.mimeType.startsWith('image/')
}

/**
 * Measures a wire request body or an agent context in any dialect, including system prompt and tool
 * definitions, without media bytes.
 */
export function measureTurnBody(params: unknown): TurnContent {
  let sendsImages = false
  const text = JSON.stringify(params, (key, value: unknown) => {
    if (typeof value === 'string') {
      const media =
        (MEDIA_URL_KEYS.has(key) && isDataUrl(value)) ||
        (MEDIA_PAYLOAD_KEYS.has(key) && value.length > MEDIA_STRING_MIN_LENGTH && BASE64.test(value))
      return media ? '' : value
    }
    if (value && typeof value === 'object' && !Array.isArray(value) && isImageNode(value as Record<string, unknown>)) {
      sendsImages = true
    }
    return value
  })
  return { inputTokens: tokenxTokenizer.count(text ?? ''), sendsImages }
}
