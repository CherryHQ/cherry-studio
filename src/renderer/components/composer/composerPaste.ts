import type { JSONContent } from '@tiptap/core'
import { AllSelection, type EditorState } from '@tiptap/pm/state'

import type { ComposerAttachment } from '@renderer/utils/message/composerAttachment'
import type { ComposerClipboardFragment, ComposerClipboardToken } from '@renderer/utils/message/composerClipboard'
import { createComposerAttachmentFromComposerClipboardToken } from '@renderer/utils/message/composerClipboard'

import {
  type ComposerTokenMarkerRule,
  createComposerPlainTextContent,
  createComposerTokenContent,
  createComposerTokenMarkerInlineContent
} from './composerTokenMarkers'
import { createComposerLinkToken } from './linkToken'
import { findFencedCodeLines, TOKEN_PLACEHOLDER } from './markdownLivePreview/markdownSession'
import { createPromptVariableMarkerRule } from './promptVariables'
import type { ComposerDraftToken } from './tokens'
import { fileToComposerToken } from './variants/shared/composerTokens'

/** Pasted text longer than this (in characters) is offered as a file attachment instead of inlined. */
export const LONG_TEXT_PASTE_THRESHOLD = 1500
export const PASTED_TEXT_FILE_EXTENSION = '.txt'

interface ComposerPlainTextPasteOptions {
  inlineLongText?: boolean
  longTextThreshold?: number
  literalFencedCode?: boolean
  insertionState?: EditorState
  promptVariableStartIndex?: number
  resolveSkillMarker?: (marker: string) => ComposerDraftToken | null | undefined
  resolveKnowledgeBaseMarker?: (marker: string) => ComposerDraftToken | null | undefined
  isClipboardFileSupported?: (file: ComposerAttachment) => boolean
}

interface ComposerClipboardPasteOverride {
  content: JSONContent[]
  files: ComposerAttachment[]
  rejectedFileCount?: number
}

const SKILL_TOKEN_MARKER_PATTERN = /(^|\s)\/([^/\s]+)\/(?=$|\s)/g
const KNOWLEDGE_BASE_TOKEN_MARKER_PATTERN = /(^|\s)#([^#\r\n]+)#/g

function createSkillMarkerRule(
  resolveSkillMarker: NonNullable<ComposerPlainTextPasteOptions['resolveSkillMarker']>
): ComposerTokenMarkerRule {
  return {
    id: 'skill',
    pattern: SKILL_TOKEN_MARKER_PATTERN,
    resolve: (match) => {
      const prefix = match[1] ?? ''
      const marker = match[2]
      const index = match.index ?? 0
      if (!marker) return null

      const token = resolveSkillMarker(marker)
      if (!token) return null

      const markerStart = index + prefix.length
      return { from: markerStart, to: markerStart + marker.length + 2, token }
    }
  }
}

function createKnowledgeBaseMarkerRule(
  resolveKnowledgeBaseMarker: NonNullable<ComposerPlainTextPasteOptions['resolveKnowledgeBaseMarker']>
): ComposerTokenMarkerRule {
  return {
    id: 'knowledge',
    pattern: KNOWLEDGE_BASE_TOKEN_MARKER_PATTERN,
    resolve: (match) => {
      const prefix = match[1] ?? ''
      const marker = match[2]?.trim()
      const index = match.index ?? 0
      if (!marker) return null

      const token = resolveKnowledgeBaseMarker(marker)
      if (!token) return null

      const markerStart = index + prefix.length
      return { from: markerStart, to: markerStart + marker.length + 2, token }
    }
  }
}

export function createComposerPlainTextPasteContent(text: string): JSONContent[] {
  return createComposerPlainTextContent(text)
}

function getPrivateTokenMarker(token: ComposerClipboardToken, prefix: string) {
  return token.id.startsWith(prefix) ? token.id.slice(prefix.length) : token.label
}

function resolvePrivateClipboardToken(
  token: ComposerClipboardToken,
  options: ComposerPlainTextPasteOptions
): { token: ComposerDraftToken; file?: ComposerAttachment } | null {
  if (token.kind === 'skill') {
    const resolvedToken = options.resolveSkillMarker?.(getPrivateTokenMarker(token, 'skill:'))
    return resolvedToken ? { token: resolvedToken } : null
  }

  if (token.kind === 'knowledge') {
    const resolvedToken = options.resolveKnowledgeBaseMarker?.(getPrivateTokenMarker(token, 'knowledge:'))
    return resolvedToken ? { token: resolvedToken } : null
  }

  if (token.kind === 'file') {
    const file = createComposerAttachmentFromComposerClipboardToken(token)
    if (!file) return null

    return { token: { ...fileToComposerToken(file), label: token.label }, file }
  }

  return {
    token: {
      id: token.id,
      kind: token.kind,
      label: token.label,
      ...(token.description && { description: token.description }),
      ...(token.sourceMessageId && { sourceMessageId: token.sourceMessageId }),
      ...(token.promptText && { promptText: token.promptText })
    }
  }
}

export function getComposerClipboardPasteOverride(
  fragment: ComposerClipboardFragment | null,
  options: ComposerPlainTextPasteOptions
): ComposerClipboardPasteOverride | null {
  if (!fragment?.segments.length) return null

  const content: JSONContent[] = []
  const files: ComposerAttachment[] = []
  let rejectedFileCount = 0

  for (const segment of fragment.segments) {
    if (segment.type === 'text') {
      for (const node of createComposerPlainTextContent(segment.text)) content.push(node)
      continue
    }

    const resolved = resolvePrivateClipboardToken(segment.token, options)
    const rejectedFile =
      resolved?.file && options.isClipboardFileSupported ? !options.isClipboardFileSupported(resolved.file) : false
    if (!resolved || rejectedFile) {
      if (rejectedFile) rejectedFileCount++
      for (const node of createComposerPlainTextContent(segment.fallbackText)) content.push(node)
      continue
    }

    content.push(createComposerTokenContent(resolved.token))
    if (resolved.file) files.push(resolved.file)
  }

  return content.length || rejectedFileCount > 0
    ? { content, files, ...(rejectedFileCount > 0 && { rejectedFileCount }) }
    : null
}

export function createComposerMarkedTextPasteContent(
  text: string,
  resolveSkillMarker: NonNullable<ComposerPlainTextPasteOptions['resolveSkillMarker']>
): JSONContent[] | null {
  const result = createComposerTokenMarkerInlineContent(text, [createSkillMarkerRule(resolveSkillMarker)])

  return result.hasToken ? result.content : null
}

function createPlainTextPasteMarkerRules(options: ComposerPlainTextPasteOptions): ComposerTokenMarkerRule[] {
  const rules = [createPromptVariableMarkerRule({ startIndex: options.promptVariableStartIndex ?? 0 })]

  if (options.resolveKnowledgeBaseMarker) {
    rules.push(createKnowledgeBaseMarkerRule(options.resolveKnowledgeBaseMarker))
  }

  if (options.resolveSkillMarker) {
    rules.push(createSkillMarkerRule(options.resolveSkillMarker))
  }

  return rules
}

function createComposerLinkPasteContent(text: string): JSONContent[] | null {
  const url = text.trim()
  const token = createComposerLinkToken(url)
  if (!token) return null

  const start = text.indexOf(url)
  return [
    ...createComposerPlainTextContent(text.slice(0, start)),
    createComposerTokenContent(token),
    ...createComposerPlainTextContent(text.slice(start + url.length))
  ]
}

function findPastedFencedCodeLines(text: string, state?: EditorState): ReadonlySet<number> {
  const insertedLines = text.split(/\r\n?|\n/)
  if (!state || state.selection instanceof AllSelection) return findFencedCodeLines(insertedLines)

  const { $from, $to } = state.selection
  const lines: string[] = []
  state.doc.forEach((node) => lines.push(node.textBetween(0, node.content.size, undefined, TOKEN_PLACEHOLDER)))
  insertedLines[0] = lines[$from.index(0)].slice(0, $from.parentOffset) + insertedLines[0]
  insertedLines[insertedLines.length - 1] += lines[$to.index(0)].slice($to.parentOffset)
  lines.splice($from.index(0), $to.index(0) - $from.index(0) + 1, ...insertedLines)
  return new Set([...findFencedCodeLines(lines)].map((line) => line - $from.index(0)))
}

export function getComposerPlainTextPasteOverride(text: string, options: ComposerPlainTextPasteOptions) {
  if (!text) return null

  const threshold = options.longTextThreshold ?? LONG_TEXT_PASTE_THRESHOLD
  if (!options.inlineLongText && text.length > threshold) {
    return null
  }

  const fencedLines = options.literalFencedCode ? findPastedFencedCodeLines(text, options.insertionState) : undefined
  const linkContent = fencedLines?.has(0) ? null : createComposerLinkPasteContent(text)
  if (linkContent) return linkContent

  const markedTextContent = createComposerTokenMarkerInlineContent(text, createPlainTextPasteMarkerRules(options), {
    fencedLines
  })
  if (markedTextContent.hasToken) return markedTextContent.content

  return createComposerPlainTextPasteContent(text)
}
