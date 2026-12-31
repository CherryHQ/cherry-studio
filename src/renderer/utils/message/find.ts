/**
 * `Message` content readers.
 *
 * Plain-text extractors over `Message.parts` for export / copy / context
 * building. Pure — no Redux, no DataApi, no v1 block shapes. Parts are the
 * single source of truth.
 */
import { getToolName, isToolUIPart } from 'ai'

import { type GenUiMarkdownOptions, genUiToMarkdown, isGenUiToolName, readGenUi } from '@cherrystudio/gen-ui-protocol'
import type { Citation } from '@renderer/types/message'
import type { ExportableMessage } from '@renderer/types/messageExport'
import { stripKnownNumberedCitationMarkers } from '@renderer/utils/citation'
import { convertReferencesToCitations } from '@renderer/utils/partsToBlocks'
import { isCommentaryTextPart } from '@shared/ai/messagePhase'
import type { CherryMessagePart, ContentReference } from '@shared/data/types/message'
import type { CodePartData, ErrorPartData, TranslationPartData } from '@shared/data/types/uiParts'
import { readCherryMeta } from '@shared/data/types/uiParts'

import { resolveMessageCitations, stripCitationMarkers, toExportableCitations } from './citations'

function getParts(message: ExportableMessage): CherryMessagePart[] {
  return message.parts ?? []
}

function getDataPart<T>(part: CherryMessagePart): Partial<T> | undefined {
  if ('data' in part && part.data && typeof part.data === 'object') {
    return part.data as Partial<T>
  }
  return undefined
}

function formatCodePart(data: Partial<CodePartData> | undefined): string {
  const content = data?.content ?? ''
  if (!content.trim()) return ''
  const language = data?.language ?? ''
  return `\`\`\`${language}\n${content}\n\`\`\``
}

function formatErrorPart(data: Partial<ErrorPartData> | undefined): string {
  if (!data) return ''
  return [data.name, data.code, data.message].filter(Boolean).join('\n')
}

/**
 * Canonical Markdown serialization for text-like parts and completed GenUI. Every export path
 * must go through this so a code part keeps its fences and language tag.
 */
export function getRenderableTextContent(part: CherryMessagePart, genUi?: GenUiMarkdownOptions): string {
  switch (part.type) {
    case 'text':
      return part.text ?? ''
    case 'data-code':
      return formatCodePart(getDataPart<CodePartData>(part))
    case 'data-translation':
      return getDataPart<TranslationPartData>(part)?.content ?? ''
    case 'data-error':
      return formatErrorPart(getDataPart<ErrorPartData>(part))
    default:
      if (isToolUIPart(part) && part.state === 'output-available' && isGenUiToolName(getToolName(part))) {
        const document = readGenUi(part.input)
        if (document) return genUiToMarkdown(document, genUi)
      }
      return ''
  }
}

// Auxiliary part types whose text belongs in a full export but must NOT steer
// the topic-naming / summary prompt — error dumps and raw translations would
// pollute the generated title.
const NAMING_EXCLUDED_PART_TYPES = new Set<CherryMessagePart['type']>(['data-error', 'data-translation'])

function collectText(parts: CherryMessagePart[], genUi?: GenUiMarkdownOptions): string {
  return parts
    .map((part) => getRenderableTextContent(part, genUi))
    .filter((t) => t.trim().length > 0)
    .join('\n\n')
}

// ── Public API ───────────────────────────────────────────────────────

export const getMainTextContent = (message: ExportableMessage, genUi?: GenUiMarkdownOptions): string =>
  collectText(getParts(message), genUi)

/**
 * Clean plain text for paths that want the answer only — topic-naming / summary
 * prompts and copy-to-clipboard. Same as `getMainTextContent` but drops
 * tool, `data-error` and `data-translation` parts and mid-turn commentary when a final
 * answer exists, so working notes don't pollute titles or the clipboard.
 * Full-fidelity **export** keeps `getMainTextContent`.
 */
export const getNamingTextContent = (message: ExportableMessage): string => {
  const parts = getParts(message).filter((part) => !NAMING_EXCLUDED_PART_TYPES.has(part.type) && !isToolUIPart(part))
  return collectText(parts.filter((part) => !isCommentaryTextPart(part))) || collectText(parts)
}

export const getThinkingContent = (message: ExportableMessage): string => {
  return getParts(message)
    .filter((p): p is Extract<CherryMessagePart, { type: 'reasoning' }> => p.type === 'reasoning')
    .map((p) => p.text ?? '')
    .filter((t) => t.trim().length > 0)
    .join('\n\n')
}

const formatCitationLine = (citation: Citation): string => {
  const title = citation.title || citation.url || ''
  return citation.url
    ? `[${citation.number}] [${title}](${citation.url.slice(0, 1999)})`
    : `[${citation.number}] ${title}`
}

export const getCitationContent = (message: ExportableMessage): string => {
  const references = getParts(message).flatMap((part) =>
    part.type === 'text' ? (readCherryMeta(part)?.references ?? []) : []
  )
  const lines = convertReferencesToCitations(references as ContentReference[]).map(formatCitationLine)
  // Older flat references carry the URL directly and are not handled by the chat's citation converter.
  for (const ref of references as Array<{ category?: string; url?: string; title?: string; number?: number }>) {
    if (ref.category !== 'citation' || !ref.url) continue
    const number = ref.number ?? lines.length + 1
    const url = ref.url.slice(0, 1999)
    lines.push(`[${number}] [${ref.title || url}](${url})`)
  }
  return lines.join('\n\n')
}

/**
 * Export / copy view of a message whose citations come from its own tool results
 * and, via `priorCitationParts`, those of earlier messages in the conversation.
 *
 * These carry no `providerMetadata.cherry.references`: the model writes `[cite:id]`
 * markers straight into the text (see `./citations`). Both halves therefore have to
 * be derived here — the text with each marker rewritten to a plain `[N]`, and the
 * matching sources list, which {@link getCitationContent} cannot produce.
 */
export const getToolCitationExport = (
  message: ExportableMessage,
  content: string,
  hideMarkers = false
): { content: string; citation: string } => {
  // Legacy reference metadata wins, mirroring MainTextBlock: those messages number
  // their `[N]` markers from the stored references, so resolving them here would
  // renumber the text by first appearance and drift from that sources list.
  //
  // Only references recognized by the chat renderer determine the numbering of body markers.
  const legacyCitations = getParts(message).flatMap((part) => {
    if (part.type !== 'text') return []
    const references = readCherryMeta(part)?.references as ContentReference[] | undefined
    return references?.length ? convertReferencesToCitations(references) : []
  })
  if (legacyCitations.length > 0) {
    return {
      content: hideMarkers
        ? stripKnownNumberedCitationMarkers(
            stripCitationMarkers(content),
            new Map(legacyCitations.map((c) => [c.number, c]))
          )
        : content,
      citation: ''
    }
  }
  if (hideMarkers)
    return {
      content: stripKnownNumberedCitationMarkers(
        stripCitationMarkers(content),
        resolveMessageCitations(getParts(message)).byMarkerNumber
      ),
      citation: ''
    }
  const priorParts = 'priorCitationParts' in message ? (message.priorCitationParts ?? []) : []
  const { content: exported, cited } = toExportableCitations(content, getParts(message), priorParts)
  return { content: exported, citation: cited.map(formatCitationLine).join('\n\n') }
}
