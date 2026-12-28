import { normalizeQuoteTokenPromptText } from '@renderer/components/composer/quoteToken'
import {
  COMPOSER_INPUT_TOKEN_KINDS,
  type ComposerInputTokenKind,
  type ComposerTokenKind,
  isComposerTokenKind
} from '@renderer/utils/composerTokenPolicy'

export type ComposerDraftTokenKind = ComposerTokenKind

export const ACTIVE_COMPOSER_INPUT_TOKEN_KINDS = COMPOSER_INPUT_TOKEN_KINDS

export type ActiveComposerInputTokenKind = ComposerInputTokenKind

export interface ComposerDraftToken {
  id: string
  kind: ComposerDraftTokenKind
  label: string
  icon?: string
  description?: string
  sourceMessageId?: string
  promptText?: string
  payload?: unknown
}

export type ActiveComposerInputToken = ComposerDraftToken & { kind: ActiveComposerInputTokenKind }
export type PromptVariableComposerInputToken = ActiveComposerInputToken & { kind: 'promptVariable' }

export interface ComposerSerializedToken extends ComposerDraftToken {
  index: number
  textOffset: number
}

export interface ComposerSerializedDraft {
  text: string
  tokens: ComposerSerializedToken[]
}

export function createComposerSkillCommandToken(command: string, description?: string): ComposerDraftToken {
  return {
    id: `skill:${command}`,
    kind: 'skill',
    label: command.replace(/^\/(?:skill:|\$)?/, ''),
    description,
    promptText: command
  }
}

export function isSameComposerSerializedDraft(a: ComposerSerializedDraft, b: ComposerSerializedDraft) {
  if (a.text !== b.text || a.tokens.length !== b.tokens.length) return false
  return a.tokens.every((token, index) => {
    const other = b.tokens[index]
    return (
      token.id === other.id &&
      token.kind === other.kind &&
      token.label === other.label &&
      token.icon === other.icon &&
      token.description === other.description &&
      token.sourceMessageId === other.sourceMessageId &&
      token.promptText === other.promptText
    )
  })
}

export function isComposerDraftTokenKind(value: unknown): value is ComposerDraftTokenKind {
  return isComposerTokenKind(value)
}

function readString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

function readPayload(value: unknown): unknown | undefined {
  return value == null ? undefined : value
}

function normalizePromptText(kind: ComposerDraftTokenKind, value: unknown): string | undefined {
  const promptText = readString(value)
  if (!promptText) return undefined
  if (kind === 'quote') return normalizeQuoteTokenPromptText(promptText)
  return promptText
}

export function normalizeComposerTokenAttrs(attrs: Record<string, unknown>): ComposerDraftToken {
  const kindValue = attrs.kind
  const kind = isComposerDraftTokenKind(kindValue) ? kindValue : 'reference'
  const label = readString(attrs.label) ?? ''
  const payload = readPayload(attrs.payload)
  const promptText = normalizePromptText(kind, attrs.promptText)
  const sourceMessageId = kind === 'quote' || kind === 'reply' ? readString(attrs.sourceMessageId) : undefined

  return {
    id: readString(attrs.id) ?? label,
    kind,
    label,
    ...(readString(attrs.icon) && { icon: readString(attrs.icon) }),
    ...(readString(attrs.description) && { description: readString(attrs.description) }),
    ...(promptText && { promptText }),
    ...(sourceMessageId && { sourceMessageId }),
    ...(payload !== undefined && { payload })
  }
}

function getRestoredTextSuffix(payload: unknown): string {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return ''

  const restoredTextSuffix = (payload as Record<string, unknown>).restoredTextSuffix
  return typeof restoredTextSuffix === 'string' ? restoredTextSuffix : ''
}

/** The serialized text a composer token contributes: its prompt text plus any restored suffix. */
export function getComposerTokenSerializedText(token: ComposerDraftToken): string {
  return (token.promptText ?? '') + getRestoredTextSuffix(token.payload)
}
