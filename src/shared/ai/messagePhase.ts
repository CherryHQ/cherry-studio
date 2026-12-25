import type { CherryMessagePart } from '@shared/data/types/message'

/**
 * Classifies assistant text as mid-turn workflow commentary, a stable partial
 * answer, or a terminal answer. Providers do not emit this consistently, so
 * callers treat `undefined` as "phase unknown" and fall back to positional rules.
 */
export type MessagePhase = 'commentary' | 'partial_answer' | 'final_answer'

function isMessagePhase(value: unknown): value is MessagePhase {
  return value === 'commentary' || value === 'partial_answer' || value === 'final_answer'
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readPhaseField(namespace: unknown): MessagePhase | undefined {
  if (!isRecord(namespace)) return undefined
  return isMessagePhase(namespace.phase) ? namespace.phase : undefined
}

/** Pi stores the same signature on native text blocks and projected provider metadata. */
export function readPiTextSignaturePhase(namespace: unknown): MessagePhase | undefined {
  if (!isRecord(namespace) || typeof namespace.textSignature !== 'string') return undefined
  const signature = namespace.textSignature
  if (!signature.startsWith('{')) return undefined
  try {
    const parsed: unknown = JSON.parse(signature)
    if (!isRecord(parsed) || parsed.v !== 1) return undefined
    return isMessagePhase(parsed.phase) ? parsed.phase : undefined
  } catch {
    return undefined
  }
}

/**
 * Extract normalized `MessagePhase` from a message part's `providerMetadata`.
 * Supports Codex (`codex.phase`), Responses API (`openai`/`azure`/`xai.phase`),
 * Cherry (`cherry.phase`), and Pi Responses signatures (`pi.textSignature`).
 */
export function readMessagePhase(part: CherryMessagePart): MessagePhase | undefined {
  if (part.type !== 'text') return undefined
  const meta = 'providerMetadata' in part ? part.providerMetadata : undefined
  if (!isRecord(meta)) return undefined
  return (
    readPhaseField(meta.codex) ??
    readPhaseField(meta.openai) ??
    readPhaseField(meta.azure) ??
    readPhaseField(meta.xai) ??
    readPhaseField(meta.cherry) ??
    readPiTextSignaturePhase(meta.pi)
  )
}

/** True when a text part is explicitly tagged as mid-turn workflow commentary. */
export function isCommentaryTextPart(part: CherryMessagePart): boolean {
  return readMessagePhase(part) === 'commentary'
}
