import { normalizeQuoteTokenPromptText } from '@renderer/components/composer/quoteToken'
import type { ComposerDraftToken as BaseComposerDraftToken, ComposerDraftTokenKind } from '@renderer/types/composer'
import {
  COMPOSER_INPUT_TOKEN_KINDS,
  type ComposerInputTokenKind,
  isComposerTokenKind
} from '@renderer/utils/composerTokenPolicy'

export type { ComposerDraftTokenKind } from '@renderer/types/composer'

export const ACTIVE_COMPOSER_INPUT_TOKEN_KINDS = COMPOSER_INPUT_TOKEN_KINDS

export type ActiveComposerInputTokenKind = ComposerInputTokenKind

export type ComposerDraftToken = {
  [Kind in ComposerDraftTokenKind]: Extract<BaseComposerDraftToken, { kind: Kind }> & {
    sourceMessageId?: string
  }
}[ComposerDraftTokenKind]

export type ActiveComposerInputToken = Extract<ComposerDraftToken, { kind: ActiveComposerInputTokenKind }>

export type PromptVariableComposerInputToken = Extract<ComposerDraftToken, { kind: 'promptVariable' }>

export type ComposerSerializedToken = ComposerDraftToken & {
  index: number
  textOffset: number
}

export interface ComposerSerializedDraft {
  text: string
  tokens: ComposerSerializedToken[]
}

export function isComposerDraftTokenKind(value: unknown): value is ComposerDraftTokenKind {
  return isComposerTokenKind(value)
}

function readString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

function normalizePromptText(kind: ComposerDraftTokenKind, promptText: string | undefined): string | undefined {
  if (!promptText) return undefined

  if (kind === 'quote') return normalizeQuoteTokenPromptText(promptText)

  return promptText
}

// oxlint-disable-next-line quality/no-unsafe-dictionary-type -- Tiptap and restored attributes include raw extension fields; the readers below validate only supported token values.
export function normalizeComposerTokenAttrs(attrs: Record<string, unknown>): ComposerDraftToken {
  const kindValue = attrs.kind
  const kind = isComposerDraftTokenKind(kindValue) ? kindValue : 'reference'
  const label = readString(attrs.label) ?? ''
  const payload = attrs.payload ?? undefined
  const promptText = normalizePromptText(kind, readString(attrs.promptText))
  const sourceMessageId = kind === 'quote' ? readString(attrs.sourceMessageId) : undefined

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
