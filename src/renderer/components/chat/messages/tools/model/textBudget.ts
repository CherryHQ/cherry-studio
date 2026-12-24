import { parse as parsePartialJson } from 'partial-json'

export const DEFAULT_TOOL_TEXT_BUDGET = 50_000
export const MAX_PARTIAL_JSON_LENGTH = 20_000
export const MAX_ARG_VALUE_LENGTH = 4_000
export const MAX_ARG_OBJECT_KEYS = 24
export const MAX_ARG_ARRAY_ITEMS = 24

export interface TruncatedToolText {
  readonly text: string
  readonly truncated: boolean
  readonly originalLength: number
}

/**
 * Parse partial streaming tool JSON safely within an explicit character budget
 * so large streaming payloads (e.g. multi-kilobyte writes) never cause O(L^2) stalls.
 */
export function parsePartialToolInput(raw: string | undefined): unknown {
  if (!raw || raw.length > MAX_PARTIAL_JSON_LENGTH) return undefined
  try {
    return parsePartialJson(raw)
  } catch {
    return undefined
  }
}

/** Truncate tool text deterministically once at the display/normalization boundary. */
export function truncateToolText(text: string, maxLength = DEFAULT_TOOL_TEXT_BUDGET): TruncatedToolText {
  if (text.length <= maxLength) {
    return { text, truncated: false, originalLength: text.length }
  }
  return {
    text: text.slice(0, maxLength),
    truncated: true,
    originalLength: text.length
  }
}
