import { getSafeLocalErrorMessage } from '@shared/utils/localError'

export type AgentSessionPartInvariantKind =
  | 'duplicate-part-id'
  | 'part-outside-order'
  | 'part-wrong-message'
  | 'part-length-mismatch'

export interface AgentSessionPartInvariantContext {
  readonly sessionId?: string
  readonly messageId?: string
  readonly partId?: string
}

const INVARIANT_HEADLINES: Record<AgentSessionPartInvariantKind, string> = {
  'duplicate-part-id': 'Agent session message part IDs must be unique',
  'part-outside-order': 'Agent session message part is outside the message order',
  'part-wrong-message': 'Agent session message part ID belongs to a different message',
  'part-length-mismatch': 'Agent session message part IDs must parallel its parts'
}

function formatInvariantMessage(
  kind: AgentSessionPartInvariantKind,
  context: AgentSessionPartInvariantContext
): string {
  // Prose avoids `session:` / `session=` because `redactSecretText` scrubs key-value pairs to end-of-line.
  const location = [
    context.sessionId !== undefined ? `session "${context.sessionId}"` : undefined,
    context.messageId !== undefined ? `message "${context.messageId}"` : undefined,
    context.partId !== undefined ? `part "${context.partId}"` : undefined
  ].filter((part): part is string => part !== undefined)
  const suffix = location.length > 0 ? ` in ${location.join(', ')}` : ''
  return getSafeLocalErrorMessage(`${INVARIANT_HEADLINES[kind]}${suffix}`)
}

/**
 * Local storage/projection invariant violation that must never be misclassified
 * as a provider or network stream interruption.
 */
export class LocalInvariantError extends Error {
  readonly errorSource = 'local' as const

  constructor(
    readonly kind: AgentSessionPartInvariantKind,
    readonly context: AgentSessionPartInvariantContext = {}
  ) {
    super(formatInvariantMessage(kind, context))
    this.name = 'LocalInvariantError'
  }
}
