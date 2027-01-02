import { getToolName, isToolUIPart } from 'ai'

import { getDisplayComposerTokens } from '@renderer/utils/message/composerTokens'
import { REPORT_ARTIFACTS_TOOL_NAME } from '@shared/ai/builtinTools'
import { isCommentaryTextPart, readMessagePhase } from '@shared/ai/messagePhase'
import { CHERRY_CUSTOM_TOOL_TYPE, stripCherryBuiltinPrefixes } from '@shared/ai/tools/cherryToolIdentity'
import type { CherryMessagePart } from '@shared/data/types/message'

import { agentInlineResultPresentationRegistry } from '../tools/agent/agentInlineResultPresentationRegistry'
import { isReadImageResultPart } from '../tools/agent/readToolImages'
import { isChannelAuthQrPart } from '../tools/channelConfigTool'
import { isGenUiResultPart } from '../tools/genUi/genUiToolParts'
import { readCachedCherryMeta } from '../tools/model/cherryMetaCache'
import { isGeneratedImageResultPart } from '../tools/painting/generateImageTool'
import { isAskUserQuestionToolName } from '../tools/shared/agentToolTypes'
import { isMcpMediaResultPart } from '../tools/shared/mcpResultMedia'
import { getCanonicalToolName } from '../tools/toolResponse'
import { isHiddenPart, isVisibleAgentPlan } from './messagePartPresentation'

export { isHiddenPart, isTimelineMarkerPart } from './messagePartPresentation'

export interface PartEntry {
  part: CherryMessagePart
  index: number
  partId?: string
}

export interface ProcessLayoutItem {
  kind: 'process'
  key: string | number
  entries: readonly PartEntry[]
}

export interface InlinePartLayoutItem {
  kind: 'part'
  key: string | number
  entry: PartEntry
}

export type MessagePartLayoutItem = ProcessLayoutItem | InlinePartLayoutItem

export interface CompletedMessagePartLayout {
  items: readonly MessagePartLayoutItem[]
  reportEntries: readonly PartEntry[]
}

interface MessagePartLayoutOptions {
  keepIntermediateAssistantText?: boolean
  /** False for paused replies or pre-steer slices (`isRunBoundary === false`), where text before a trailing tool is mid-turn narration. Defaults to true. */
  promoteFallbackAnswer?: boolean
}

export type MessagePartRole = 'hidden' | 'report' | 'subagent-message' | 'process' | 'inline' | 'content'
export type PartHistoryKind = 'barrier' | 'process' | 'images' | 'video' | 'content'

const ASSOCIATED_RESULT_PART_TYPES = new Set(['data-error', 'data-imported-status', 'file', 'data-video'])

function isIgnorableEmptyContentPart(part: CherryMessagePart): boolean {
  if (part.type === 'text') return isEmptyContentPart(part)
  if (part.type !== 'reasoning') return false
  return part.state !== 'streaming' && isEmptyContentPart(part)
}

function hasVisibleComposerToken(part: CherryMessagePart): boolean {
  if (part.type !== 'text') return false
  const text = part.text ?? ''
  const composer = readCachedCherryMeta(part)?.composer
  if (!composer) return false

  return getDisplayComposerTokens(composer).some((token) => {
    if (!token.promptText) return true
    const offset = Math.max(0, Math.min(text.length, token.textOffset))
    return text.slice(offset, offset + token.promptText.length) === token.promptText
  })
}

export function isEmptyContentPart(part: CherryMessagePart): boolean {
  // Narrow on `part.type` itself; an aliased copy would not discriminate the
  // union, which is what previously forced a `part as { text?: string }` cast.
  if (part.type !== 'text' && part.type !== 'reasoning') return false
  return !part.text?.trim() && !hasVisibleComposerToken(part)
}

export function isEllipsisOnlyTextPart(part: CherryMessagePart): part is Extract<CherryMessagePart, { type: 'text' }> {
  if (part.type !== 'text') return false
  return /^(?:\.{3}|…)$/.test(part.text?.trim() ?? '')
}

function findAdjacentMeaningfulPart(
  entries: readonly PartEntry[],
  position: number,
  direction: -1 | 1
): CherryMessagePart | undefined {
  for (let index = position + direction; index >= 0 && index < entries.length; index += direction) {
    const part = entries[index].part
    if (isHiddenPart(part) || isEmptyContentPart(part) || isEllipsisOnlyTextPart(part)) continue
    return part
  }
  return undefined
}

function isProcessContentPart(part: CherryMessagePart | undefined): boolean {
  return !!part && (isToolUIPart(part) || part.type === 'reasoning' || isCommentaryTextPart(part))
}

/**
 * Some providers emit a standalone ellipsis immediately before a tool call.
 * Treat it as a projection-only process marker while keeping the raw part.
 * During a live gap, hold a trailing candidate only when process content
 * already precedes it; terminal projection preserves a genuine final "...".
 */
function isProcessFillerText(
  entries: readonly PartEntry[],
  position: number,
  holdTrailingLiveCandidate: boolean
): boolean {
  if (!isEllipsisOnlyTextPart(entries[position].part)) return false

  const nextPart = findAdjacentMeaningfulPart(entries, position, 1)
  if (isProcessContentPart(nextPart)) return true
  if (nextPart || !holdTrailingLiveCandidate) return false

  return isProcessContentPart(findAdjacentMeaningfulPart(entries, position, -1))
}

function getPartToolName(part: CherryMessagePart): string {
  return isToolUIPart(part) ? getToolName(part).trim() : ''
}

function isReportToolPart(part: CherryMessagePart): boolean {
  if (!isToolUIPart(part)) return false
  const canonical = readCachedCherryMeta(part)?.canonicalTool
  if (canonical?.kind === 'custom' && canonical.customType === CHERRY_CUSTOM_TOOL_TYPE.REPORT_ARTIFACTS) {
    return true
  }
  const toolName = getPartToolName(part)
  return (
    stripCherryBuiltinPrefixes(toolName) === REPORT_ARTIFACTS_TOOL_NAME ||
    toolName.endsWith(`__${REPORT_ARTIFACTS_TOOL_NAME}`)
  )
}

export function isAskUserQuestionPart(part: CherryMessagePart): boolean {
  if (!isToolUIPart(part)) return false
  const canonical = readCachedCherryMeta(part)?.canonicalTool
  if (canonical?.kind === 'ask_user_question') return true
  return isAskUserQuestionToolName(getCanonicalToolName(part))
}

export function isInlineResultToolPart(part: CherryMessagePart): boolean {
  return (
    isChannelAuthQrPart(part) ||
    agentInlineResultPresentationRegistry.isResultPart(part) ||
    isGeneratedImageResultPart(part) ||
    isGenUiResultPart(part) ||
    isReadImageResultPart(part) ||
    isMcpMediaResultPart(part)
  )
}

function isVisibleReasoningPart(part: CherryMessagePart): boolean {
  if (part.type !== 'reasoning') return false
  return part.state === 'streaming' || isReasoningMessagePart(part)
}

export function isProcessToolPart(part: CherryMessagePart): boolean {
  if (!isToolUIPart(part) || isReportToolPart(part)) return false
  return !isAskUserQuestionPart(part) && !isInlineResultToolPart(part)
}

export function isSubagentSessionMessagePart(part: CherryMessagePart): boolean {
  return (part.type === 'text' || part.type === 'file') && Boolean(readCachedCherryMeta(part)?.subagentMessage)
}

export function isProcessDetailPart(part: CherryMessagePart): boolean {
  return (
    part.type === 'reasoning' ||
    part.type === 'data-compact' ||
    part.type === 'data-compaction-anchor' ||
    part.type === 'data-retry' ||
    isCommentaryTextPart(part) ||
    (isToolUIPart(part) && part.state !== 'approval-requested' && isProcessToolPart(part))
  )
}

export function projectResultsOnly(entries: readonly PartEntry[], active: boolean): PartEntry[] {
  const results = entries.filter(
    ({ part }, index) =>
      !isHiddenPart(part) && !isProcessDetailPart(part) && !isProcessFillerText(entries, index, active)
  )
  if (active || results.some(({ part }) => !isEmptyContentPart(part) && !isReportToolPart(part))) return results

  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index]
    if (
      !isHiddenPart(entry.part) &&
      isCommentaryTextPart(entry.part) &&
      isSubstantiveAnswerPart(entry.part) &&
      !isProcessFillerText(entries, index, false)
    ) {
      return results.length ? [...results, entry].sort((a, b) => a.index - b.index) : [entry]
    }
  }
  return results
}

function isVisibleProcessPart(part: CherryMessagePart): boolean {
  return (
    (part.type === 'data-compaction-anchor' && part.data.phase === 'in-loop' && part.data.status !== 'skipped') ||
    isVisibleReasoningPart(part) ||
    isProcessToolPart(part) ||
    isSubagentSessionMessagePart(part) ||
    (part.type === 'file' && readCachedCherryMeta(part)?.reasoning === true)
  )
}

export function isInlineLayoutPart(part: CherryMessagePart): boolean {
  if (isToolUIPart(part)) return !isProcessToolPart(part)
  if (isSubagentSessionMessagePart(part)) return false
  return (
    part.type === 'data-agent-session-fork' ||
    (part.type === 'data-agent-plan' && isVisibleAgentPlan(part.data)) ||
    (part.type !== 'text' && isSubstantiveAnswerPart(part))
  )
}

/** Single source of truth for classifying how a message part participates in timeline layout. */
export function classifyMessagePart(
  part: CherryMessagePart,
  options?: { keepIntermediateAssistantText?: boolean }
): MessagePartRole {
  if (isHiddenPart(part)) return 'hidden'
  if (isReportToolPart(part)) return 'report'
  if (isSubagentSessionMessagePart(part)) return 'subagent-message'
  if (isVisibleProcessPart(part)) return 'process'
  if (isCommentaryTextPart(part)) return options?.keepIntermediateAssistantText ? 'inline' : 'process'
  if (readMessagePhase(part) === 'partial_answer') return 'inline'
  if (isInlineLayoutPart(part) || (options?.keepIntermediateAssistantText && part.type === 'text')) return 'inline'
  return 'content'
}

export function getPartHistoryKind(part: CherryMessagePart, isReport = isReportToolPart(part)): PartHistoryKind {
  if (isReport) return 'barrier'
  if (part.type === 'reasoning' || isProcessToolPart(part)) return 'process'
  if (part.type === 'file' && typeof part.mediaType === 'string' && part.mediaType.startsWith('image/')) return 'images'
  if (part.type === 'data-video') return 'video'
  return 'content'
}

function findInlineResultIntroductions(entries: readonly PartEntry[]): Set<PartEntry> {
  const introductions = new Set<PartEntry>()
  let precedesInlineResult = false
  for (let position = entries.length - 1; position >= 0; position--) {
    const entry = entries[position]
    if (entry.part.type !== 'text') {
      precedesInlineResult = isInlineResultToolPart(entry.part)
    } else if (isCommentaryTextPart(entry.part)) {
      precedesInlineResult = false
    } else if (precedesInlineResult) {
      introductions.add(entry)
    }
  }
  return introductions
}

function isOutputTruncationErrorPart(part: CherryMessagePart): boolean {
  return (
    part.type === 'data-error' &&
    (part.data?.i18nKey === 'output_token_limit_reached' || part.data?.finishReason === 'length')
  )
}

function projectOrderedMessageParts(
  entries: readonly PartEntry[],
  keepIntermediateAssistantText: boolean,
  inlineResultIntroductions: ReadonlySet<PartEntry>,
  visibleAnswer?: { start: number; end: number }
): MessagePartLayoutItem[] {
  const lastProcessIndex = entries.findLastIndex(
    ({ part }) => isVisibleProcessPart(part) || (!keepIntermediateAssistantText && isCommentaryTextPart(part))
  )
  const items: MessagePartLayoutItem[] = []
  let process: PartEntry[] = []
  let inlineValue = false
  const flush = () => {
    if (!process.length) return
    const first = process[0]
    items.push({ kind: 'process', key: first.partId ?? first.index, entries: process })
    process = []
  }

  for (const [position, entry] of entries.entries()) {
    const { part } = entry
    const inVisibleAnswer = Boolean(visibleAnswer && position >= visibleAnswer.start && position <= visibleAnswer.end)
    const associated = inlineValue && isAssociatedResultPart(part)
    inlineValue = associated || inVisibleAnswer || (part.type !== 'text' && isSubstantiveAnswerPart(part))
    const role = classifyMessagePart(part, { keepIntermediateAssistantText })
    if (
      (position > lastProcessIndex &&
        role !== 'process' &&
        (!process.length || part.type !== 'data-error' || isOutputTruncationErrorPart(part))) ||
      inVisibleAnswer ||
      associated ||
      role === 'inline' ||
      role === 'report' ||
      inlineResultIntroductions.has(entry)
    ) {
      flush()
      items.push({ kind: 'part', key: entry.partId ?? entry.index, entry })
    } else {
      process.push(entry)
    }
  }
  flush()
  return items
}

export function projectLiveMessageParts(
  entries: readonly PartEntry[],
  { keepIntermediateAssistantText = false }: MessagePartLayoutOptions = {}
): MessagePartLayoutItem[] {
  const content = entries.filter((entry, position) => {
    const addressedStream = entry.partId && entry.part.type === 'text' && entry.part.state === 'streaming'
    return (
      !isHiddenPart(entry.part) &&
      (addressedStream || (!isIgnorableEmptyContentPart(entry.part) && !isProcessFillerText(entries, position, true)))
    )
  })
  return projectOrderedMessageParts(content, keepIntermediateAssistantText, findInlineResultIntroductions(content))
}

/**
 * Finds the original index of the only text/code part eligible for live
 * playout. Text must still be protocol-streaming, and only the final
 * non-hidden part can be open; hidden markers do not seal it.
 */
export function findOpenTextTailIndex(entries: readonly PartEntry[]): number | null {
  for (let position = entries.length - 1; position >= 0; position--) {
    const entry = entries[position]
    if (isHiddenPart(entry.part)) continue

    // Narrow on the part itself, not an aliased `type`, so `state` is typed.
    if (entry.part.type === 'text') {
      return entry.part.state === 'streaming' ? entry.index : null
    }
    return entry.part.type === 'data-code' ? entry.index : null
  }

  return null
}

/**
 * Does this part count as the assistant's actual answer (as opposed to process
 * noise like tool calls and reasoning)? The layout splits the process group at
 * the last such part.
 *
 * Switches on `part.type` directly rather than a `Set.has` + string alias:
 * `CherryMessagePart` is a discriminated union, so each `case` narrows `part`
 * and its payload is typed. Testing membership through an aliased
 * `const partType = part.type` never narrows, which is what forced the
 * `part as { text?: string }` / `part as { data?: … }` casts this replaces.
 */
export function isSubstantiveAnswerPart(part: CherryMessagePart): boolean {
  switch (part.type) {
    // Turn-start / agent-session folds sit on a turn boundary, so they read as a
    // separator and close the process group. An in-loop fold happens BETWEEN
    // tool calls of one continuous loop — treating it as substantive would split
    // that loop's group in two, with a rule drawn through the middle. Keep it
    // inside the group as a status row instead.
    case 'data-compaction-anchor':
      return part.data.phase !== 'in-loop'
    case 'data-conversation-reset':
      return true
    case 'text':
      if (readCachedCherryMeta(part)?.subagentMessage) return false
      return !!part.text?.trim() || hasVisibleComposerToken(part)
    case 'data-code':
    case 'data-compact':
    case 'data-translation':
      return !!part.data?.content?.trim()
    default:
      return false
  }
}

function isAssociatedResultPart(part: CherryMessagePart): boolean {
  if (part.type === 'file') {
    const meta = readCachedCherryMeta(part)
    if (meta?.reasoning === true || meta?.subagentMessage) return false
  }
  return ASSOCIATED_RESULT_PART_TYPES.has(part.type)
}

export function isReasoningMessagePart(part: CherryMessagePart): boolean {
  return part.type === 'reasoning' && !!part.text?.trim()
}

export function isResultPart(part: CherryMessagePart): boolean {
  return isSubstantiveAnswerPart(part) || isAssociatedResultPart(part)
}

function isTrailingMetaPart(part: CherryMessagePart): boolean {
  return part.type === 'reasoning' || part.type === 'data-agent-session-fork' || isOutputTruncationErrorPart(part)
}

function isCompletedTrailingProcessToolPart(part: CherryMessagePart): boolean {
  return (
    isToolUIPart(part) &&
    isProcessToolPart(part) &&
    getPartToolName(part) !== 'historical_tool' &&
    part.state === 'output-available'
  )
}

function hasVisibleNonCommentaryAnswer(content: readonly PartEntry[], keepIntermediateAssistantText: boolean): boolean {
  return content.some(({ part }) => {
    if (isCommentaryTextPart(part)) return false
    if (part.type === 'text') {
      return (
        isSubstantiveAnswerPart(part) && (keepIntermediateAssistantText || readMessagePhase(part) === 'partial_answer')
      )
    }
    if (isInlineResultToolPart(part)) return true
    if (part.type === 'data-agent-plan') return isVisibleAgentPlan(part.data)
    if (part.type === 'data-code' || part.type === 'data-compact' || part.type === 'data-translation') {
      return isSubstantiveAnswerPart(part)
    }
    return false
  })
}

function expandContiguousAnswerTextRange(content: readonly PartEntry[], end: number): { start: number; end: number } {
  let start = end
  while (
    content[start - 1]?.part.type === 'text' &&
    !isSubagentSessionMessagePart(content[start - 1].part) &&
    !isCommentaryTextPart(content[start - 1].part)
  ) {
    start--
  }
  return { start, end }
}

function findCompletedVisibleAnswer(
  content: readonly PartEntry[],
  {
    keepIntermediateAssistantText,
    promoteFallbackAnswer
  }: { keepIntermediateAssistantText: boolean; promoteFallbackAnswer: boolean }
): { start: number; end: number } | undefined {
  const lastNonReasoningPosition = content.findLastIndex(({ part }) => !isTrailingMetaPart(part))
  const lastNonReasoningPart = content[lastNonReasoningPosition]?.part
  if (!lastNonReasoningPart) return undefined

  if (
    lastNonReasoningPart.type === 'text' &&
    !isCommentaryTextPart(lastNonReasoningPart) &&
    isSubstantiveAnswerPart(lastNonReasoningPart)
  ) {
    return expandContiguousAnswerTextRange(content, lastNonReasoningPosition)
  }
  if (isSubagentSessionMessagePart(lastNonReasoningPart)) {
    // Keep trailing subagent summaries visible outside the process fold when no main answer follows.
    let start = lastNonReasoningPosition
    while (start > 0 && isSubagentSessionMessagePart(content[start - 1].part)) start--
    return { start, end: lastNonReasoningPosition }
  }

  if (!promoteFallbackAnswer) return undefined

  let candidateIndex = lastNonReasoningPosition
  if (isCompletedTrailingProcessToolPart(lastNonReasoningPart)) {
    candidateIndex--
    while (
      candidateIndex >= 0 &&
      (isTrailingMetaPart(content[candidateIndex].part) ||
        isCompletedTrailingProcessToolPart(content[candidateIndex].part))
    ) {
      candidateIndex--
    }
    while (
      candidateIndex >= 0 &&
      (content[candidateIndex].part.type === 'file' || content[candidateIndex].part.type === 'data-video') &&
      isAssociatedResultPart(content[candidateIndex].part)
    ) {
      candidateIndex--
    }
  }

  const candidate = content[candidateIndex]?.part
  if (!candidate || candidate.type !== 'text' || !isSubstantiveAnswerPart(candidate)) return undefined
  if (!isCommentaryTextPart(candidate)) return expandContiguousAnswerTextRange(content, candidateIndex)
  return hasVisibleNonCommentaryAnswer(content, keepIntermediateAssistantText)
    ? undefined
    : { start: candidateIndex, end: candidateIndex }
}

export function projectCompletedMessageParts(
  entries: readonly PartEntry[],
  { keepIntermediateAssistantText = false, promoteFallbackAnswer = true }: MessagePartLayoutOptions = {}
): CompletedMessagePartLayout {
  const visibleEntries = entries.filter(
    ({ part }, position) =>
      !isHiddenPart(part) && !isEmptyContentPart(part) && !isProcessFillerText(entries, position, false)
  )
  // Report tools still break adjacency even though completed layout renders them separately.
  const inlineResultIntroductions = findInlineResultIntroductions(visibleEntries)
  const reportEntries: PartEntry[] = []
  const content = visibleEntries.filter((entry) => {
    if (!isReportToolPart(entry.part)) return true
    reportEntries.push(entry)
    return false
  })
  const visibleAnswer = findCompletedVisibleAnswer(content, {
    keepIntermediateAssistantText,
    promoteFallbackAnswer
  })
  return {
    items: projectOrderedMessageParts(content, keepIntermediateAssistantText, inlineResultIntroductions, visibleAnswer),
    reportEntries
  }
}
