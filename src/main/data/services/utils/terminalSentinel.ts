import type { CherryMessagePart } from '@shared/data/types/message'
import type { SerializedError } from '@shared/types/error'

export type TerminalSentinelKey =
  | 'turn.no_content'
  | 'turn.persist_failed'
  | 'turn.orphaned_by_restart'
  | 'turn.interrupted'

const TERMINAL_SENTINEL_MESSAGES: Record<TerminalSentinelKey, string> = {
  'turn.no_content': 'The assistant completed the turn without producing a response.',
  'turn.persist_failed': 'The response could not be saved.',
  'turn.orphaned_by_restart': 'This turn was interrupted when the app restarted.',
  'turn.interrupted': 'This turn was interrupted before completing.'
}

const TERMINAL_SENTINEL_DETAIL_KEYS: Partial<Record<TerminalSentinelKey, string>> = {
  'turn.no_content': 'turn.no_content_detail'
}

/** Build a localized, locally attributed error payload for a terminalized assistant row. */
export function createTerminalSentinelError(key: TerminalSentinelKey): SerializedError {
  const detailI18nKey = TERMINAL_SENTINEL_DETAIL_KEYS[key]
  return {
    name: 'TurnTerminalError',
    message: TERMINAL_SENTINEL_MESSAGES[key],
    stack: null,
    i18nKey: key,
    ...(detailI18nKey ? { detailI18nKey } : {}),
    errorSource: 'local'
  }
}

/** Build a `data-error` message part carrying a structured terminal sentinel. */
export function createTerminalSentinelPart(key: TerminalSentinelKey): CherryMessagePart {
  return {
    type: 'data-error',
    data: createTerminalSentinelError(key)
  }
}

/**
 * Ensure an errored assistant row carries at least one `data-error` diagnostic part.
 * Returns the existing parts unchanged when a `data-error` part is already present.
 */
export function attachErrorPartIfMissing(
  parts: readonly CherryMessagePart[] | undefined,
  reason: TerminalSentinelKey | SerializedError
): CherryMessagePart[] {
  const existing = parts ? [...parts] : []
  if (existing.some((part) => part.type === 'data-error')) return existing
  const errorPart: CherryMessagePart =
    typeof reason === 'string' ? createTerminalSentinelPart(reason) : { type: 'data-error', data: reason }
  return [...existing, errorPart]
}

/** Idempotently append a terminal sentinel `data-error` part when no error diagnostic exists. */
export function attachTerminalSentinelPart(
  parts: readonly CherryMessagePart[] | undefined,
  key: TerminalSentinelKey
): CherryMessagePart[] {
  return attachErrorPartIfMissing(parts, key)
}
