/**
 * MessagePartsRenderer — message parts renderer.
 *
 * Routes CherryMessagePart[] directly to leaf components. No intermediate
 * block conversion — each part type is rendered from its raw data.
 *
 * Process groups and directly visible content follow part order.
 *
 * Within a segment, grouping logic:
 * - Consecutive file parts with image mediaType → image block row
 * - Consecutive tool-* / dynamic-tool parts → nested ToolBlockGroup row
 * - data-video parts with same filePath → video block row
 */
import { isDataUIPart, isFileUIPart, isToolUIPart } from 'ai'
import { maxBy } from 'es-toolkit'
import { AnimatePresence, motion, type Variants } from 'motion/react'
import React, { useCallback, useMemo } from 'react'
import { useTranslation } from 'react-i18next'

import { loggerService } from '@logger'
import type { ChatTokenView } from '@renderer/components/composer/chatTokenView'
import type { ReadOnlyComposerFileTokenPreview } from '@renderer/components/composer/tokenView'
import { ErrorBoundary } from '@renderer/components/ErrorBoundary'
import { StreamStartContext } from '@renderer/components/StreamText'
import { ProjectionLayoutContext } from '@renderer/hooks/agent/ProjectionReaderProvider'
import { ProjectionPartContext, useProjectionPart } from '@renderer/hooks/agent/useProjectionPart'
import { messageProjectionService } from '@renderer/services/aiTransport'
import {
  getCachedMessageUiState,
  subscribeCachedMessageUiState,
  updateCachedMessageUiState
} from '@renderer/services/messageUiStateCache'
import type { InputFilePreview } from '@renderer/types/inputFilePreview'
import type { Citation, ProjectionRowReader, ProjectionPartReader } from '@renderer/types/message'
import { fileHandleFromPart } from '@renderer/utils/file/fileHandle'
import { dataUrlToBlob } from '@renderer/utils/image'
import {
  isCitationSourcePart,
  type MessageCitations,
  resolveCitationMarkerParts,
  type ResolvedCitationMarkers,
  resolveMessageCitations
} from '@renderer/utils/message/citations'
import { readComposerFileTokenIdSuffix } from '@renderer/utils/message/composerFileTokenSource'
import { getDisplayComposerTokens } from '@renderer/utils/message/composerTokens'
import { collect, single, filterProjectionRow, foldLayout, type Range } from '@renderer/utils/message/projectionRange'
import {
  type CitationReferenceView,
  convertReferencesToCitationReferences,
  convertReferencesToCitations
} from '@renderer/utils/partsToBlocks'
import type { CompactionAnchorData } from '@shared/ai/compaction'
import { isCommentaryTextPart } from '@shared/ai/messagePhase'
import type { FileHandle } from '@shared/data/types/file'
import type { CherryMessagePart, ContentReference, ReasoningUIPart } from '@shared/data/types/message'
import {
  type CherryProviderMetadata,
  type ComposerMessageSnapshot,
  type ComposerMessageToken,
  type RetryPartData
} from '@shared/data/types/uiParts'
import { AbsoluteFilePathSchema, type FileUrlString } from '@shared/types/file'
import { fileUrlToPath } from '@shared/utils/file'

import MessageAttachments from '../frame/MessageAttachments'
import ChatMarkdown, { type InlineHtmlPreviewMode } from '../markdown/ChatMarkdown'
import {
  useMessageListActions,
  useOptionalMessageListUiSelectors,
  useMessageListActiveTurnStatus,
  useMessageListItemActivityState,
  useMessagePriorCitationParts,
  useMessageRenderConfig,
  useOptionalMessageTurnDiffStore
} from '../MessageListProvider'
import {
  getLocalWrittenFilePaths,
  isReportArtifactsToolResponse,
  MessageReportArtifacts
} from '../tools/agent/ReportArtifacts'
import ToolPartRenderer from '../tools/frame/ToolPartRenderer'
import { McpAppResultCards } from '../tools/mcp/McpAppResultCards'
import { projectToolCall } from '../tools/model/projectToolCall'
import { settleToolCallView, type ToolCallView } from '../tools/model/toolCallView'
import { canRenderToolCall, resolveToolRoute } from '../tools/registry/resolveToolRoute'
import { isAskUserQuestionToolName } from '../tools/shared/agentToolTypes'
import { hasPartParentToolCallId } from '../tools/toolParentMetadata'
import {
  collectSubagentIdentifiersFromPart,
  getCanonicalToolName,
  isSubagentToolCall,
  shouldAbsorbSubagentControlInStream,
  type ToolRenderItem
} from '../tools/toolResponse'
import type { MessageListItem, OpenAgentToolFlowInput } from '../types'
import { getMessageListPartId } from '../utils/messageListItem'
import {
  EMPTY_LAYOUT,
  isUnsettledProcessPart,
  projectAddressedLayout,
  layoutPart,
  type AddressedEntry,
  type HistoryRun,
  type HistorySection,
  type PartLayout,
  type ProcessDisplayUnit
} from './addressedPartLayout'
import { AgentPlanBlock } from './AgentPlanBlock'
import AgentSessionForkBlock from './AgentSessionForkBlock'
import { useBackgroundShellPartMatcher } from './BackgroundShellContext'
import BlockErrorFallback from './BlockErrorFallback'
import CompactBlock from './CompactBlock'
import CompactionAnchorBlock from './CompactionAnchorBlock'
import ConversationResetBlock from './ConversationResetBlock'
import ErrorBlock from './ErrorBlock'
import { ImportedStatusBlock } from './ImportedStatusBlock'
import { extractMessagePreview, SubagentSessionMessage } from './IncomingAgentMessage'
import MainTextBlock, { buildUserMessagePreview } from './MainTextBlock'
import MessageCompactionStatus from './MessageCompactionStatus'
import MessageImageBlock, { type MessageImageSource } from './MessageImageBlock'
import {
  classifyMessagePart,
  isAskUserQuestionPart,
  findOpenTextTailIndex,
  getPartHistoryKind,
  isEllipsisOnlyTextPart,
  isHiddenPart,
  isInlineResultToolPart,
  isProcessDetailPart,
  isReasoningMessagePart,
  isResultPart,
  isSubagentSessionMessagePart,
  isSubstantiveAnswerPart,
  type MessagePartLayoutItem,
  type PartEntry,
  projectCompletedMessageParts,
  projectLiveMessageParts,
  projectResultsOnly
} from './messagePartLayouts'
import { ToolPartScopeProvider, useMessageParts, useMessagePartsScopeId } from './MessagePartsContext'
import MessageProcessGroup from './MessageProcessGroup'
import { type CellRange, PartRange, PartRuns, reconcileResultCells } from './PartRange'
import PlaceholderBlock, { type PlaceholderStatus } from './PlaceholderBlock'
import RetryStatusBlock from './RetryStatusBlock'
import { SubtasksSection } from './SubtasksSection'
import ThinkingBlock, { ThinkingBlockContent } from './ThinkingBlock'
import {
  AddressedShellRun,
  ToolBlockGroupContent,
  ToolBlockGroupRow,
  ToolStretchFold,
  ToolSubFold
} from './ToolBlockGroup'
import { digestCompletedTools } from './toolGroupDigest'
import { isToolStretchFoldEligible } from './toolGroupFold'
import TranslationBlock from './TranslationBlock'

const logger = loggerService.withContext('MessagePartsRenderer')

// The same references array must convert to the same citation array identities
// across renders: a fresh array here cascades into ChatMarkdown's components
// map and forces the markdown renderer to re-render every markdown block
// on each streaming tick.
const referenceCitationsCache = new WeakMap<
  ContentReference[],
  { citations: Citation[]; citationReferences?: CitationReferenceView[] }
>()

const MessageVideo = React.lazy(() => import('../frame/MessageVideo'))

// A completed process group mounts its whole tool history when it defaults to
// expanded. Ordinary turns stay collapsed (Agent sessions included): the outer
// completed group starts collapsed and an explicit user toggle still wins
// through the disclosure cache. Oversized histories always start collapsed as
// a render-budget guard, independent of the default.
const COMPLETED_HISTORY_AUTO_EXPAND_MAX_ENTRIES = 80
const COMPLETED_HISTORY_AUTO_EXPAND_MAX_TEXT_CHARS = 100 * 1024
// Armed in the message UI store while the turn is active, consumed on
// completion, so a background turn end still collapses on the next mount.
const THOUGHT_AUTO_COLLAPSE_ARMED_KEY = 'thought-auto-collapse-armed'

/**
 * Bounded string-length estimate for a tool part payload. Walks objects without
 * materialising a JSON string so a multi-megabyte output cannot allocate here.
 */
function estimatePayloadLength(value: unknown, budget: number, depth = 0): number {
  if (budget <= 0 || value === null || value === undefined) return 0
  if (typeof value === 'string') return Math.min(value.length, budget)
  if (typeof value === 'number' || typeof value === 'boolean') return String(value).length
  if (depth >= 8) return 0

  if (Array.isArray(value)) {
    let total = 0
    for (const item of value) {
      total += 2 + estimatePayloadLength(item, budget - total, depth + 1)
      if (total >= budget) break
    }
    return total
  }

  if (typeof value === 'object') {
    let total = 0
    const record = value as Record<string, unknown>
    // Enumerated key by key: `Object.entries` reads every value up front, so a wide
    // payload would be fully traversed before the budget below could stop the walk.
    for (const key in record) {
      if (!Object.hasOwn(record, key)) continue
      total += key.length + 4
      total += estimatePayloadLength(record[key], budget - total, depth + 1)
      if (total >= budget) break
    }
    return total
  }

  return 0
}

function isCompletedHistoryOversized(entries: readonly PartEntry[]): boolean {
  if (entries.length > COMPLETED_HISTORY_AUTO_EXPAND_MAX_ENTRIES) return true

  let total = 0
  for (const entry of entries) {
    const part = entry.part as CherryMessagePart & { text?: unknown; input?: unknown; output?: unknown }
    total += estimatePayloadLength(part.text, COMPLETED_HISTORY_AUTO_EXPAND_MAX_TEXT_CHARS - total)
    if (isToolUIPart(entry.part)) {
      total += estimatePayloadLength(part.input, COMPLETED_HISTORY_AUTO_EXPAND_MAX_TEXT_CHARS - total)
      total += estimatePayloadLength(part.output, COMPLETED_HISTORY_AUTO_EXPAND_MAX_TEXT_CHARS - total)
    }
    if (total >= COMPLETED_HISTORY_AUTO_EXPAND_MAX_TEXT_CHARS) return true
  }

  return false
}

// ============================================================================
// Animation shared by message block renderers.
// ============================================================================

const blockWrapperStaticVariant = {
  opacity: 1,
  transition: { duration: 0 }
}

const blockWrapperVariants: Variants = {
  visible: {
    opacity: 1,
    x: 0,
    transition: { duration: 0.3, type: 'spring', bounce: 0 }
  },
  hidden: {
    opacity: 0,
    x: 10
  },
  static: {
    ...blockWrapperStaticVariant,
    x: 0
  }
}

const blockWrapperFadeVariants: Variants = {
  visible: {
    opacity: 1,
    transition: { duration: 0.2 }
  },
  hidden: {
    opacity: 0
  },
  static: blockWrapperStaticVariant
}

const AnimatedBlockWrapper: React.FC<{
  children: React.ReactNode
  enableAnimation: boolean
  className?: string
  animation?: 'slide' | 'fade'
  messagePartId?: string
}> = ({ className, children, enableAnimation, animation = 'slide', messagePartId }) => {
  const wrapperClassName = ['block-wrapper', className].filter(Boolean).join(' ')

  // Latch: Once a block has entered the motion.div branch during streaming (enableAnimation === true),
  // we keep it there forever (hasEverAnimated === true). Returning to a plain <div> when streaming
  // ends changes the React element type, triggering a full subtree remount which would destroy
  // child components' internal state (e.g. ThinkingBlock's timer and fold/unfold state) and cause flicker.
  const [hasEverAnimated, setHasEverAnimated] = React.useState(enableAnimation)

  React.useEffect(() => {
    if (enableAnimation) {
      setHasEverAnimated(true)
    }
  }, [enableAnimation])

  if (!hasEverAnimated) {
    return (
      <div className={wrapperClassName} data-message-part-id={messagePartId}>
        <ErrorBoundary fallbackComponent={BlockErrorFallback}>{children}</ErrorBoundary>
      </div>
    )
  }
  const variants = animation === 'fade' ? blockWrapperFadeVariants : blockWrapperVariants
  return (
    <motion.div
      className={wrapperClassName}
      data-message-part-id={messagePartId}
      variants={variants}
      initial={enableAnimation ? 'hidden' : false}
      animate={enableAnimation ? 'visible' : 'static'}>
      <ErrorBoundary fallbackComponent={BlockErrorFallback}>{children}</ErrorBoundary>
    </motion.div>
  )
}

// ============================================================================
// Props
// ============================================================================

interface Props {
  message: MessageListItem
  /** File attachments are rendered outside this subtree (see `getHoistedAttachments`). */
  hoistAttachments?: boolean
}

// ============================================================================
// Helpers
// ============================================================================

/** Check if a part is an image file part. */
function isImageFilePart(part: CherryMessagePart): boolean {
  return isFileUIPart(part) && part.mediaType.startsWith('image/')
}

/** Extract image URL from a file part. */
function extractImageUrl(part: CherryMessagePart): string | undefined {
  if (part.type !== 'file' || !('url' in part)) return undefined
  const filePart = part as { url?: string; mediaType?: string }
  return filePart.url || undefined
}

function toImageSource(part: CherryMessagePart): MessageImageSource | undefined {
  const url = extractImageUrl(part)
  return url ? { handle: fileHandleFromPart(part), url } : undefined
}

export interface HoistedFileAttachment {
  key: string
  handle: FileHandle
  inputFilePreview?: InputFilePreview
  name: string
  ext: string
}

function toFileAttachment(part: CherryMessagePart, key: string): HoistedFileAttachment | undefined {
  const handle = fileHandleFromPart(part)
  if (!handle) return undefined

  const name = (part as { filename?: string }).filename ?? ''
  const preview = readOnlyFileTokenPreviewFromPart(part)
  const previewPath = getPreviewPathFromFileUrl(preview?.url)
  const inputFilePreview =
    preview && previewPath
      ? {
          displayName: name,
          previewPath,
          fileEntryId: preview.fileEntryId,
          originalPath: preview.originalPath,
          mediaType: preview.mediaType,
          composerFileKind: preview.composerFileKind
        }
      : undefined
  return { key, handle, name, ext: name.match(/\.[^.]+$/)?.[0] ?? '', inputFilePreview }
}

// Must agree with what the hoisting container actually renders, or a dropped entry
// leaves no attachment at all.
function isHoistableFilePart(part: CherryMessagePart, hoistNonImageFiles: boolean): boolean {
  if ((part.type as string) !== 'file') return false
  if (isImageFilePart(part)) return !!extractImageUrl(part)
  return hoistNonImageFiles && !!fileHandleFromPart(part)
}

/** Attachments a hoisting container renders in place of the inline file blocks. */
export function getHoistedAttachments(
  parts: readonly CherryMessagePart[],
  messageId: string,
  hoistNonImageFiles = false
) {
  const images: MessageImageSource[] = []
  const files: HoistedFileAttachment[] = []

  parts.forEach((part, index) => {
    if (!isHoistableFilePart(part, hoistNonImageFiles)) return
    if (isImageFilePart(part)) {
      const source = toImageSource(part)
      if (source) images.push(source)
      return
    }
    const attachment = toFileAttachment(part, `${messageId}-part-${index}`)
    if (attachment) files.push(attachment)
  })

  return { images, files }
}

/** Get video filePath from a data-video part. */
function getVideoFilePath(part: CherryMessagePart): string | undefined {
  if (isDataUIPart(part) && part.type === 'data-video') {
    return part.data.filePath
  }
  return undefined
}

// ============================================================================
// Part grouping
// ============================================================================

type GroupedEntry = PartEntry | PartEntry[]

interface RenderGroupedEntryOptions {
  inlineHtmlPreviewMode?: InlineHtmlPreviewMode
  enableAnimation?: boolean
  expandLiveToolGroups?: boolean
  thoughtAutoCollapse?: boolean
  expandedTextPartIds?: ReadonlySet<string>
  messageCitations?: MessageCitations
  citationProjectionByPart?: ReadonlyMap<CherryMessagePart, ResolvedCitationMarkers>
  readOnlyFilePreviews?: ReadonlyMap<string, ReadOnlyComposerFileTokenPreview>
  onReadOnlyFilePreviewActivate?: (
    preview: ReadOnlyComposerFileTokenPreview,
    token: ChatTokenView
  ) => void | Promise<void>
  hiddenComposerTokens?: ReadonlySet<ComposerMessageToken>
  onTextPlayoutSettledChange?: (partId: string, settled: boolean) => void
  onTextPartExpandedChange?: (partId: string, expanded: boolean) => void
  reasoningDisplay?: 'content' | 'disclosure'
  foldToolStretches?: boolean
  isBackgroundItem?: (item: ToolRenderItem) => boolean
  settleActiveTools?: boolean
  settleStreamingReasoning?: boolean
  waitingForInput?: boolean
  openAgentToolFlow?: (input: OpenAgentToolFlowInput) => void
}

const EMPTY_CITATION_PROJECTIONS: ReadonlyMap<CherryMessagePart, ResolvedCitationMarkers> = new Map()
const EMPTY_HIDDEN_COMPOSER_TOKENS: ReadonlySet<ComposerMessageToken> = new Set()
const EMPTY_EXPANDED_TEXT_PART_IDS: ReadonlySet<string> = new Set()

function groupPartEntries(entries: readonly PartEntry[], groupTools = true): GroupedEntry[] {
  return entries.reduce<GroupedEntry[]>((acc, entry) => {
    const { part } = entry

    if (isImageFilePart(part)) {
      const prev = acc[acc.length - 1]
      if (Array.isArray(prev) && isImageFilePart(prev[0].part)) {
        prev.push(entry)
      } else {
        acc.push([entry])
      }
    } else if (groupTools && isToolUIPart(part)) {
      if (isAskUserQuestionPart(part) || isInlineResultToolPart(part)) {
        acc.push(entry)
        return acc
      }
      const prev = acc[acc.length - 1]
      if (Array.isArray(prev) && isToolUIPart(prev[0].part)) {
        prev.push(entry)
      } else {
        acc.push([entry])
      }
    } else if (isDataUIPart(part) && part.type === 'data-video') {
      const filePath = getVideoFilePath(part)
      const prev = acc[acc.length - 1]
      if (
        Array.isArray(prev) &&
        isDataUIPart(prev[0].part) &&
        prev[0].part.type === 'data-video' &&
        getVideoFilePath(prev[0].part) === filePath
      ) {
        prev.push(entry)
      } else {
        acc.push([entry])
      }
    } else {
      acc.push(entry)
    }

    return acc
  }, [])
}

interface VisibleComposerFileToken {
  token: ComposerMessageToken
  sourceId?: string
  names: Set<string>
}

function isComposerTokenVisibleInText(token: ComposerMessageToken, text: string): boolean {
  if (!token.promptText) return true
  const offset = Math.max(0, Math.min(text.length, token.textOffset))
  return text.slice(offset, offset + token.promptText.length) === token.promptText
}

function getComposerFileTokenNames(token: ComposerMessageToken): Set<string> {
  const names = [token.payload?.origin_name, token.payload?.name, token.label].filter((name): name is string => !!name)
  return new Set(names)
}

function getComposerTokenDisplayText(
  part: CherryMessagePart,
  message: MessageListItem,
  partId: string,
  expandedTextPartIds: ReadonlySet<string>,
  composer: ComposerMessageSnapshot
): string {
  const text = (part as { text?: string }).text ?? ''
  if (message.role !== 'user' || expandedTextPartIds.has(partId)) return text

  return buildUserMessagePreview(text, composer).content
}

function getVisibleComposerFileTokens(
  parts: readonly CherryMessagePart[],
  message: MessageListItem,
  expandedTextPartIds: ReadonlySet<string>
): VisibleComposerFileToken[] {
  return parts.flatMap((part, index) => {
    if ((part.type as string) !== 'text') return []
    const composer = getCherryMeta(part)?.composer
    if (!composer) return []
    const partId = getMessageListPartId(message, index)
    const text = getComposerTokenDisplayText(part, message, partId, expandedTextPartIds, composer)

    return getDisplayComposerTokens(composer).flatMap((token) => {
      if (token.kind !== 'file' || !isComposerTokenVisibleInText(token, text)) return []
      return [{ token, sourceId: readComposerFileTokenIdSuffix(token.id), names: getComposerFileTokenNames(token) }]
    })
  })
}

function getFileEntrySourceId(entry: PartEntry): string | undefined {
  return getCherryMeta(entry.part)?.fileTokenSourceId
}

function getFileEntryName(entry: PartEntry): string {
  const filePart = entry.part as { filename?: string; url?: string }
  return (
    filePart.filename ||
    filePart.url
      ?.split(/[\\/]/)
      .pop()
      ?.replace(/^file:\/\//, '') ||
    ''
  )
}

const EMPTY_ASSOCIATED_READ_ONLY_FILE_PREVIEWS: ReadonlyMap<string, ReadOnlyComposerFileTokenPreview> = new Map()

function readOnlyFileTokenPreviewFromPart(part: CherryMessagePart): ReadOnlyComposerFileTokenPreview | undefined {
  if (!isFileUIPart(part)) return undefined

  const cherryMeta = getCherryMeta(part)
  const originalPath = cherryMeta?.originalPath
    ? AbsoluteFilePathSchema.safeParse(cherryMeta.originalPath).data
    : undefined

  return {
    url: part.url,
    ...(cherryMeta?.fileEntryId && { fileEntryId: cherryMeta.fileEntryId }),
    mediaType: part.mediaType,
    ...(originalPath && { originalPath }),
    ...(cherryMeta?.composerFileKind && { composerFileKind: cherryMeta.composerFileKind })
  }
}

function getReadOnlyFileTokenPreviews(
  parts: readonly CherryMessagePart[]
): ReadonlyMap<string, ReadOnlyComposerFileTokenPreview> {
  const previews = new Map<string, ReadOnlyComposerFileTokenPreview>()

  for (const part of parts) {
    const sourceId = getCherryMeta(part)?.fileTokenSourceId
    if (!sourceId) continue
    const preview = readOnlyFileTokenPreviewFromPart(part)
    if (preview) previews.set(sourceId, preview)
  }

  return previews
}

function getPreviewPathFromFileUrl(url: string | undefined) {
  if (!url) return null
  try {
    const parsed = fileUrlToPath(url as FileUrlString)
    return AbsoluteFilePathSchema.safeParse(parsed).data ?? null
  } catch {
    return null
  }
}

function findUniqueVisibleFileTokenIndex(
  tokens: readonly VisibleComposerFileToken[],
  usedTokenIndexes: ReadonlySet<number>,
  matches: (token: VisibleComposerFileToken) => boolean
): number | undefined {
  const matchingIndexes = tokens.flatMap((token, index) =>
    !usedTokenIndexes.has(index) && matches(token) ? [index] : []
  )
  return matchingIndexes.length === 1 ? matchingIndexes[0] : undefined
}

// A blank text part still counts as content while it carries a visible token chip. Once every
// one of its tokens is hoisted away, rendering it leaves an empty line inside the bubble.
function rendersOnlyHoistedTokens(entry: PartEntry, hiddenTokens: ReadonlySet<ComposerMessageToken>): boolean {
  const { part } = entry
  if (part.type !== 'text' || part.text?.trim()) return false

  const composer = getCherryMeta(part)?.composer
  if (!composer) return false
  const tokens = getDisplayComposerTokens(composer)
  return tokens.length > 0 && tokens.every((token) => hiddenTokens.has(token))
}

function getDisplayProjection(
  entries: readonly PartEntry[],
  message: MessageListItem,
  visibleComposerFileTokens: readonly VisibleComposerFileToken[],
  hoistAttachments: boolean,
  hoistNonImageFiles: boolean
): {
  entries: PartEntry[]
  hiddenImageTokens: ReadonlySet<ComposerMessageToken>
  associatedReadOnlyFilePreviews: ReadonlyMap<string, ReadOnlyComposerFileTokenPreview>
} {
  const isHoistedEntry = (entry: PartEntry) => hoistAttachments && isHoistableFilePart(entry.part, hoistNonImageFiles)

  if (message.role !== 'user' || visibleComposerFileTokens.length === 0) {
    return {
      entries: entries.filter((entry) => !isHoistedEntry(entry)),
      hiddenImageTokens: EMPTY_HIDDEN_COMPOSER_TOKENS,
      associatedReadOnlyFilePreviews: EMPTY_ASSOCIATED_READ_ONLY_FILE_PREVIEWS
    }
  }

  const fileEntryNameCounts = new Map<string, number>()
  for (const entry of entries) {
    if ((entry.part.type as string) !== 'file') continue

    const name = getFileEntryName(entry)
    if (name) fileEntryNameCounts.set(name, (fileEntryNameCounts.get(name) ?? 0) + 1)
  }

  // Explicit source ids claim their tokens before any filename fallback, independent of part order.
  const explicitTokenIndexes = new Set<number>()
  for (const entry of entries) {
    if ((entry.part.type as string) !== 'file') continue
    const sourceId = getFileEntrySourceId(entry)
    if (!sourceId) continue
    const matchIndex = findUniqueVisibleFileTokenIndex(
      visibleComposerFileTokens,
      explicitTokenIndexes,
      (token) => token.sourceId === sourceId
    )
    if (matchIndex !== undefined) explicitTokenIndexes.add(matchIndex)
  }

  const usedTokenIndexes = new Set<number>()
  const displayEntries: PartEntry[] = []
  const hiddenImageTokens = new Set<ComposerMessageToken>()
  const associatedReadOnlyFilePreviews = new Map<string, ReadOnlyComposerFileTokenPreview>()
  for (const entry of entries) {
    if ((entry.part.type as string) !== 'file') {
      displayEntries.push(entry)
      continue
    }

    const sourceId = getFileEntrySourceId(entry)
    let matchIndex = sourceId
      ? findUniqueVisibleFileTokenIndex(
          visibleComposerFileTokens,
          usedTokenIndexes,
          (token) => token.sourceId === sourceId
        )
      : undefined

    if (matchIndex === undefined) {
      const name = getFileEntryName(entry)
      const filenameExcluded = new Set<number>([...usedTokenIndexes, ...explicitTokenIndexes])
      matchIndex =
        name && fileEntryNameCounts.get(name) === 1
          ? findUniqueVisibleFileTokenIndex(visibleComposerFileTokens, filenameExcluded, (token) =>
              token.names.has(name)
            )
          : undefined
    }

    if (matchIndex === undefined) {
      if (!isHoistedEntry(entry)) displayEntries.push(entry)
      continue
    }

    const matchedToken = visibleComposerFileTokens[matchIndex]
    const hoisted = isHoistedEntry(entry)
    const mappedPreview =
      !hoisted && matchedToken.sourceId && !isImageFilePart(entry.part)
        ? readOnlyFileTokenPreviewFromPart(entry.part)
        : undefined
    const imageKeepsOwnControl = hoisted || (isImageFilePart(entry.part) && !!extractImageUrl(entry.part))
    // A filename hit with no token key must not drop the only remaining control.
    if (!mappedPreview && !imageKeepsOwnControl) {
      if (!isHoistedEntry(entry)) displayEntries.push(entry)
      continue
    }

    usedTokenIndexes.add(matchIndex)
    if (mappedPreview && matchedToken.sourceId) {
      associatedReadOnlyFilePreviews.set(matchedToken.sourceId, mappedPreview)
    }
    if (isHoistedEntry(entry)) {
      hiddenImageTokens.add(matchedToken.token)
    } else if (isImageFilePart(entry.part) && extractImageUrl(entry.part)) {
      displayEntries.push(entry)
      hiddenImageTokens.add(matchedToken.token)
    }
  }

  return {
    entries: displayEntries.filter((entry) => !rendersOnlyHoistedTokens(entry, hiddenImageTokens)),
    hiddenImageTokens,
    associatedReadOnlyFilePreviews:
      associatedReadOnlyFilePreviews.size === 0
        ? EMPTY_ASSOCIATED_READ_ONLY_FILE_PREVIEWS
        : associatedReadOnlyFilePreviews
  }
}

function getProcessingPlaceholderStatus(entries: readonly PartEntry[]): PlaceholderStatus {
  for (let index = entries.length - 1; index >= 0; index--) {
    const { part } = entries[index]
    if (isToolUIPart(part)) return 'usingTools'
    if ((part.type as string) === 'reasoning' && (part as ReasoningUIPart).state === 'streaming') return 'thinking'
    if (isReasoningMessagePart(part)) return 'thinking'
    if ((part.type as string) === 'text' || (part.type as string) === 'data-code') return 'generating'
    if (isResultPart(part)) return 'generating'
  }

  return 'preparing'
}

function isPotentiallyVisibleEntry(entry: PartEntry, messageId: string): boolean {
  const { part } = entry
  return visiblePart(part, entry.partId ?? `${messageId}-part-${entry.index}`)
}

function visiblePart(part: CherryMessagePart, id: string): boolean {
  const partType = part.type as string
  if (isHiddenPart(part)) return false
  if (partType === 'reasoning') return isReasoningMessagePart(part)
  if (isSubagentSessionMessagePart(part)) {
    return partType === 'file'
      ? Boolean((part as { url?: string }).url || fileHandleFromPart(part))
      : Boolean(part.type === 'text' && part.text?.trim())
  }
  if (
    partType === 'text' ||
    partType === 'data-code' ||
    partType === 'data-compact' ||
    partType === 'data-translation'
  ) {
    return isSubstantiveAnswerPart(part)
  }
  if (isToolUIPart(part)) {
    const cached = getCachedToolProjection(part, id)
    if (!cached.view) return false
    return canRenderToolCall(cached.view) || resolveToolRoute(cached.view).kind === 'report-artifacts'
  }
  if (partType === 'file') return Boolean((part as { url?: string }).url || fileHandleFromPart(part))
  if (partType === 'data-video' || partType === 'data-error') return 'data' in part && !!part.data
  return true
}

// ============================================================================
// Render helpers — Batch 1 stable components
// ============================================================================

/** Extract CherryProviderMetadata from a part. */
function getCherryMeta(part: CherryMessagePart): CherryProviderMetadata | undefined {
  if ('providerMetadata' in part && part.providerMetadata) {
    return part.providerMetadata.cherry
  }
  return undefined
}

// Keep normalized error identity stable across parent renders.
const ErrorPartView = React.memo(function ErrorPartView({
  partId,
  part,
  message
}: {
  partId: string
  part: Extract<CherryMessagePart, { type: 'data-error' }>
  message: MessageListItem
}) {
  const rawData = part.data
  const error = useMemo(
    () => ({
      ...rawData,
      name: rawData.name ?? null,
      message: rawData.message ?? null,
      stack: rawData.stack ?? null
    }),
    [rawData]
  )
  return <ErrorBlock partId={partId} error={error} message={message} />
})

const TranslationPartView = React.memo(function TranslationPartView({
  content,
  id,
  isStreaming,
  messageId
}: {
  content: string
  id: string
  isStreaming: boolean
  messageId: string
}) {
  const translating = useOptionalMessageListUiSelectors()?.isMessageTranslating?.(messageId)
  const { removeMessageTranslation, notifySuccess } = useMessageListActions()
  const { t } = useTranslation()
  const handleRemoveTranslation = React.useCallback(async () => {
    await removeMessageTranslation?.(messageId)
    notifySuccess?.(t('translate.closed'))
  }, [messageId, notifySuccess, removeMessageTranslation, t])

  return (
    <TranslationBlock
      id={id}
      content={content}
      isStreaming={translating ?? isStreaming}
      onDelete={removeMessageTranslation ? handleRemoveTranslation : undefined}
    />
  )
})

function AudioFileBlock({ url }: { url: string }) {
  const ref = React.useRef<HTMLAudioElement>(null)
  React.useEffect(() => {
    if (!url.startsWith('data:')) {
      if (ref.current) ref.current.src = url
      return
    }
    const blobUrl = URL.createObjectURL(dataUrlToBlob(url))
    if (ref.current) ref.current.src = blobUrl
    return () => URL.revokeObjectURL(blobUrl)
  }, [url])
  return <audio ref={ref} controls preload="none" className="max-w-full" />
}

function DownloadResourceLink({ url, filename }: { url: string; filename?: string }) {
  const { t } = useTranslation()
  return (
    <a
      className="inline-block text-sm text-link hover:underline focus-visible:underline focus-visible:outline-hidden"
      download={filename || 'resource'}
      href={url}>
      {filename || t('common.download')}
    </a>
  )
}

/**
 * Render a single part directly from CherryMessagePart — no MessageBlock conversion.
 *
 * Data extraction happens HERE — leaf components receive pure view props only.
 */
function renderPart(
  part: CherryMessagePart,
  partId: string,
  message: MessageListItem,
  isStreaming: boolean,
  options?: RenderGroupedEntryOptions
): React.ReactNode {
  const partType = part.type
  const inlineHtmlPreviewMode =
    message.role === 'assistant'
      ? (options?.inlineHtmlPreviewMode ?? (message.status === 'success' ? 'ready' : undefined))
      : undefined

  switch (partType) {
    case 'data-imported-status':
      return <ImportedStatusBlock key={partId} status={part.data.status} />
    case 'reasoning': {
      const reasoningPart = part
      const isReasoningStreaming = !options?.settleStreamingReasoning && reasoningPart.state === 'streaming'
      if (options?.reasoningDisplay === 'content') {
        return (
          <ThinkingBlockContent
            key={partId}
            id={partId}
            content={reasoningPart.text || ''}
            livePart={isReasoningStreaming ? reasoningPart : undefined}
            isStreaming={isReasoningStreaming}
          />
        )
      }
      return (
        <ThinkingBlock
          key={partId}
          id={partId}
          content={reasoningPart.text || ''}
          livePart={isReasoningStreaming ? reasoningPart : undefined}
          isStreaming={isReasoningStreaming}
          showTitlePreview
        />
      )
    }

    case 'data-compact': {
      const compactData = (part as { data: { content: string; compactedContent: string } }).data
      return (
        <CompactBlock
          key={partId}
          id={partId}
          content={compactData.content}
          compactedContent={compactData.compactedContent}
        />
      )
    }

    case 'data-agent-plan':
      return <AgentPlanBlock key={partId} data={part.data} live={message.status === 'pending'} />

    case 'data-compaction-anchor':
      return <CompactionAnchorBlock key={partId} data={(part as { data?: CompactionAnchorData }).data} />

    case 'data-conversation-reset':
      return <ConversationResetBlock key={partId} />

    case 'data-agent-session-fork':
      return <AgentSessionForkBlock key={partId} sourceSessionId={part.data.sourceSessionId} />

    case 'data-translation': {
      const translationData = (part as { data: { content: string } }).data
      return (
        <TranslationPartView
          key={partId}
          id={partId}
          content={translationData.content}
          isStreaming={isStreaming}
          messageId={message.id}
        />
      )
    }

    case 'text': {
      const cherryMeta = getCherryMeta(part)
      const references = cherryMeta?.references as ContentReference[] | undefined
      let converted = references ? referenceCitationsCache.get(references) : undefined
      if (references && !converted) {
        converted = {
          citations: convertReferencesToCitations(references),
          citationReferences: convertReferencesToCitationReferences(references, partId)
        }
        referenceCitationsCache.set(references, converted)
      }
      const textNode = (
        <MainTextBlock
          key={partId}
          id={partId}
          content={part.text || ''}
          livePart={isStreaming && message.role === 'assistant' ? part : undefined}
          isStreaming={isStreaming}
          citations={converted?.citations}
          citationReferences={converted?.citationReferences}
          inlineHtmlPreviewMode={inlineHtmlPreviewMode}
          messageCitations={message.role === 'assistant' ? options?.messageCitations : undefined}
          toolCitationProjection={options?.citationProjectionByPart?.get(part)}
          role={message.role}
          composer={cherryMeta?.composer}
          readOnlyFilePreviews={options?.readOnlyFilePreviews}
          onReadOnlyFilePreviewActivate={options?.onReadOnlyFilePreviewActivate}
          hiddenComposerTokens={options?.hiddenComposerTokens}
          userContentExpanded={message.role === 'user' ? options?.expandedTextPartIds?.has(partId) : undefined}
          onPlayoutSettledChange={options?.onTextPlayoutSettledChange}
          onUserContentExpandedChange={
            message.role === 'user' && options?.onTextPartExpandedChange
              ? (expanded) => options.onTextPartExpandedChange?.(partId, expanded)
              : undefined
          }
        />
      )
      return cherryMeta?.subagentMessage ? (
        <SubagentSessionMessage
          key={partId}
          partId={partId}
          meta={cherryMeta.subagentMessage}
          previewText={extractMessagePreview(part.text)}
          openAgentToolFlow={options?.openAgentToolFlow}>
          {textNode}
        </SubagentSessionMessage>
      ) : (
        textNode
      )
    }

    case 'data-code': {
      const codeData = (part as { data: { content: string; language?: string } }).data
      return (
        <MainTextBlock
          key={partId}
          id={partId}
          content={codeData.content}
          codeLanguage={codeData.language ?? ''}
          inlineHtmlPreviewMode={inlineHtmlPreviewMode}
          isStreaming={isStreaming}
          role={message.role}
          onPlayoutSettledChange={options?.onTextPlayoutSettledChange}
        />
      )
    }

    case 'data-error': {
      const errorPart = part
      if (!errorPart.data) return null
      return <ErrorPartView key={partId} partId={partId} part={errorPart} message={message} />
    }

    case 'data-video': {
      const rawData = 'data' in part ? part.data : undefined
      if (!rawData) return null
      return (
        <React.Suspense key={partId} fallback={null}>
          <MessageVideo url={rawData.url} filePath={rawData.filePath} />
        </React.Suspense>
      )
    }

    case 'data-retry': {
      const rawData = 'data' in part ? part.data : undefined
      if (!rawData) return null
      return <RetryStatusBlock key={partId} data={rawData} />
    }

    case 'data-agent-task-event':
      // Agent task events are hidden inline state consumed by the agent status panes.
      return null

    case 'data-knowledge-scope':
      // User-turn capability scope is consumed by Main and never rendered inline.
      return null

    case 'data-clear':
      // Context boundaries render at the message-frame level as a divider.
      return null

    case 'data-handoff':
      // Context handoff dividers render at the message-frame level above the triggering user message.
      return null

    case 'data-scheduled-run-report':
      // Scheduled run reports render at the message-frame level via ScheduledRunReportCard.
      return null

    case 'file': {
      const filePart = part as { url?: string; mediaType?: string; filename?: string }
      const subagentMeta = getCherryMeta(part)?.subagentMessage
      let fileNode: React.ReactNode = null
      if (filePart.mediaType?.startsWith('image/')) {
        const source = toImageSource(part)
        if (!source) return null
        fileNode = (
          <MessageImageBlock key={partId} sources={[source]} isSingle={true} thumbnail={message.role === 'user'} />
        )
      } else if (filePart.mediaType?.startsWith('audio/') && filePart.url) {
        fileNode = <AudioFileBlock key={partId} url={filePart.url} />
      } else {
        const attachment = toFileAttachment(part, partId)
        if (attachment) {
          fileNode = (
            <MessageAttachments
              key={partId}
              handle={attachment.handle}
              inputFilePreview={attachment.inputFilePreview}
              name={attachment.name}
              ext={attachment.ext}
              createdAt={message.createdAt}
            />
          )
        } else if (filePart.url?.startsWith('data:')) {
          fileNode = <DownloadResourceLink key={partId} url={filePart.url} filename={filePart.filename} />
        } else {
          logger.warn('File part addresses no file, skipping', { filename: filePart.filename })
          return null
        }
      }
      return subagentMeta ? (
        <SubagentSessionMessage
          key={partId}
          partId={partId}
          meta={subagentMeta}
          previewText={filePart.filename?.trim() || undefined}
          openAgentToolFlow={options?.openAgentToolFlow}>
          {fileNode}
        </SubagentSessionMessage>
      ) : (
        fileNode
      )
    }

    case 'source-url':
    case 'source-document':
    case 'step-start':
      return null

    default: {
      if (isToolUIPart(part)) {
        return renderToolPart(part, partId, options?.settleActiveTools)
      }

      logger.warn('Unknown part type in MessagePartsRenderer', { type: partType })
      return null
    }
  }
}

interface CachedToolProjection {
  view: ToolCallView | null
  renderItem?: ToolRenderItem
}

const toolProjectionCache = new WeakMap<object, Map<string, CachedToolProjection>>()

function getCachedToolProjection(part: CherryMessagePart, partId: string): CachedToolProjection {
  const cacheKey = part as object
  let projectionsById = toolProjectionCache.get(cacheKey)
  if (!projectionsById) {
    projectionsById = new Map()
    toolProjectionCache.set(cacheKey, projectionsById)
  }

  const cached = projectionsById.get(partId)
  if (cached) return cached

  const view = projectToolCall(part, partId)
  const projection: CachedToolProjection = { view }
  if (view && canRenderToolCall(view)) {
    projection.renderItem = { id: partId, part, view }
  }
  projectionsById.set(partId, projection)
  return projection
}

const ToolPartView = React.memo(function ToolPartView({
  part: fallback,
  partId,
  settleActiveTools
}: {
  part: CherryMessagePart
  partId: string
  settleActiveTools?: boolean
}) {
  const messageId = useMessagePartsScopeId()
  const part = useProjectionPart(partId, fallback) ?? fallback
  const view = getCachedToolProjection(part, partId).view
  if (!view) return null
  return (
    <ToolPartScopeProvider messageId={messageId} part={part}>
      <ToolPartRenderer view={settleActiveTools ? settleToolCallView(view) : view} />
    </ToolPartScopeProvider>
  )
})

function renderToolPart(part: CherryMessagePart, partId: string, settleActiveTools?: boolean): React.ReactNode {
  return <ToolPartView key={partId} part={part} partId={partId} settleActiveTools={settleActiveTools} />
}

function isWaitingQuestion(item?: ToolRenderItem) {
  const view = item?.view
  return view?.execution.phase === 'awaiting-approval' || (view?.execution.phase === 'running' && !view.approval)
}

function settleToolRenderItem(item: ToolRenderItem): ToolRenderItem {
  const view = settleToolCallView(item.view)
  return view === item.view ? item : { ...item, view }
}

function buildToolRenderItems(
  entries: readonly PartEntry[],
  messageId: string,
  settleActiveTools = false
): ToolRenderItem[] {
  return entries.flatMap((e): ToolRenderItem[] => {
    const id = e.partId ?? `${messageId}-part-${e.index}`
    const renderItem = getCachedToolProjection(e.part, id).renderItem
    return renderItem ? [settleActiveTools ? settleToolRenderItem(renderItem) : renderItem] : []
  })
}

function getReportArtifactToolViews(entries: readonly PartEntry[], messageId: string): ToolCallView[] {
  return entries.flatMap((entry) => {
    const view = getCachedToolProjection(entry.part, entry.partId ?? `${messageId}-part-${entry.index}`).view
    return view && isReportArtifactsToolResponse(view) ? [view] : []
  })
}

function isReportArtifactEntry(entry: PartEntry, messageId: string): boolean {
  const view = getCachedToolProjection(entry.part, entry.partId ?? `${messageId}-part-${entry.index}`).view
  return !!view && isReportArtifactsToolResponse(view)
}

function useStableItemArray<T>(items: T[]): T[] {
  const stableRef = React.useRef(items)
  if (stableRef.current.length !== items.length || stableRef.current.some((item, index) => item !== items[index])) {
    stableRef.current = items
  }
  return stableRef.current
}

function areReadOnlyFilePreviewsEqual(
  previous: ReadonlyMap<string, ReadOnlyComposerFileTokenPreview>,
  next: ReadonlyMap<string, ReadOnlyComposerFileTokenPreview>
): boolean {
  if (previous.size !== next.size) return false
  for (const [key, prev] of previous) {
    const current = next.get(key)
    if (
      !current ||
      current.url !== prev.url ||
      current.mediaType !== prev.mediaType ||
      current.composerFileKind !== prev.composerFileKind
    ) {
      return false
    }
  }
  return true
}

// Keeps the preview map identity stable across streaming ticks so render memoization holds when file tokens are unchanged.
function useStableReadOnlyFilePreviews(
  previews: ReadonlyMap<string, ReadOnlyComposerFileTokenPreview>
): ReadonlyMap<string, ReadOnlyComposerFileTokenPreview> {
  const stableRef = React.useRef(previews)
  if (!areReadOnlyFilePreviewsEqual(stableRef.current, previews)) {
    stableRef.current = previews
  }
  return stableRef.current
}

function renderGroupedEntry(
  entry: GroupedEntry,
  message: MessageListItem,
  isStreaming: boolean,
  options?: RenderGroupedEntryOptions
): React.ReactNode {
  const enableAnimation = options?.enableAnimation ?? isStreaming

  if (Array.isArray(entry)) {
    const groupKey = entry.map((e) => e.partId ?? `${message.id}-part-${e.index}`).join('-')
    const firstPart = entry[0].part

    if (isImageFilePart(firstPart)) {
      const images = entry.map((e) => toImageSource(e.part)).filter((s) => s !== undefined)
      if (images.length === 0) return null

      const thumbnail = message.role === 'user'
      if (images.length === 1) {
        return (
          <AnimatedBlockWrapper key={groupKey} enableAnimation={enableAnimation}>
            <MessageImageBlock sources={images} isSingle={true} thumbnail={thumbnail} />
          </AnimatedBlockWrapper>
        )
      }
      return (
        <AnimatedBlockWrapper key={groupKey} enableAnimation={enableAnimation}>
          <MessageImageBlock sources={images} isSingle={false} thumbnail={thumbnail} />
        </AnimatedBlockWrapper>
      )
    }

    if (isToolUIPart(firstPart)) {
      const toolItems = buildToolRenderItems(entry, message.id, options?.settleActiveTools)
      if (toolItems.length === 0) return null

      const stableGroupKey = `tool-group-${message.id}-part-${entry[0].partId ?? entry[0].index}`
      return (
        <AnimatedBlockWrapper key={stableGroupKey} enableAnimation={enableAnimation} animation="fade">
          <ToolBlockGroupContent items={toolItems} />
        </AnimatedBlockWrapper>
      )
    }

    if (isDataUIPart(firstPart) && firstPart.type === 'data-video') {
      const firstEntry = entry[0]
      const partId = firstEntry.partId ?? `${message.id}-part-${firstEntry.index}`
      return (
        <AnimatedBlockWrapper key={groupKey} enableAnimation={enableAnimation}>
          {renderPart(firstEntry.part, partId, message, isStreaming, options)}
        </AnimatedBlockWrapper>
      )
    }

    return null
  }

  const partId = entry.partId ?? `${message.id}-part-${entry.index}`
  return renderSingleEntry(entry.part, partId, message, isStreaming, { ...options, enableAnimation })
}

function renderSingleEntry(
  part: CherryMessagePart,
  partId: string,
  message: MessageListItem,
  isStreaming: boolean,
  options: RenderGroupedEntryOptions
): React.ReactNode {
  const rendered = renderPart(part, partId, message, isStreaming, options)
  if (!rendered) return null

  const wrapperClassName =
    part.type === 'text' ? 'text-foreground' : isReasoningMessagePart(part) ? 'message-thought-wrapper' : undefined

  return (
    <AnimatedBlockWrapper
      key={partId}
      enableAnimation={options.enableAnimation ?? isStreaming}
      className={wrapperClassName}
      messagePartId={part.type === 'text' ? partId : undefined}>
      {rendered}
    </AnimatedBlockWrapper>
  )
}

function findLastProcessItemIndex(items: readonly MessagePartLayoutItem[]): number {
  for (let index = items.length - 1; index >= 0; index--) {
    if (items[index].kind === 'process') return index
  }
  return -1
}

type NestedHistoryItem =
  | { kind: 'process'; key: string | number; entries: PartEntry[] }
  | { kind: 'content'; key: string | number; entry: GroupedEntry }

function groupNestedHistoryEntries(entries: readonly PartEntry[]): NestedHistoryItem[] {
  const result: NestedHistoryItem[] = []
  let contentEntries: PartEntry[] = []
  let processEntries: PartEntry[] = []

  const flushContent = () => {
    for (const entry of groupPartEntries(contentEntries)) {
      const firstEntry = Array.isArray(entry) ? entry[0] : entry
      result.push({ kind: 'content', key: firstEntry.partId ?? firstEntry.index, entry })
    }
    contentEntries = []
  }

  const flushProcess = () => {
    if (processEntries.length > 0) {
      result.push({
        kind: 'process',
        key: processEntries[0].partId ?? processEntries[0].index,
        entries: processEntries
      })
    }
    processEntries = []
  }

  for (const entry of entries) {
    if (isHiddenPart(entry.part)) continue

    if (isToolUIPart(entry.part) && isAskUserQuestionToolName(getCanonicalToolName(entry.part))) {
      flushProcess()
      flushContent()
      result.push({ kind: 'content', key: entry.partId ?? entry.index, entry })
      continue
    }

    if ((entry.part.type as string) === 'reasoning' || isToolUIPart(entry.part)) {
      flushContent()
      processEntries.push(entry)
    } else {
      flushProcess()
      contentEntries.push(entry)
    }
  }

  flushProcess()
  flushContent()
  return result
}

function splitToolEntriesForStretch(
  entries: readonly PartEntry[],
  message: MessageListItem,
  options: RenderGroupedEntryOptions
): Array<{ entries: PartEntry[]; foldable: boolean }> {
  const segments: Array<{ entries: PartEntry[]; foldable: boolean }> = []
  let current: PartEntry[] = []
  let currentFoldable = false
  const flush = () => {
    if (!current.length) return
    segments.push({ entries: current, foldable: currentFoldable })
    current = []
  }
  for (const entry of entries) {
    const partId = entry.partId ?? `${message.id}-part-${entry.index}`
    const cached = getCachedToolProjection(entry.part, partId).renderItem
    const item = cached && options.settleActiveTools ? settleToolRenderItem(cached) : cached
    const foldable = !!item && isToolStretchFoldEligible(item, options.isBackgroundItem?.(item) ?? false)
    if (current.length && foldable !== currentFoldable) flush()
    if (!current.length) currentFoldable = foldable
    current.push(entry)
  }
  flush()
  return segments
}

function renderNestedHistory(
  entries: readonly PartEntry[],
  message: MessageListItem,
  options: RenderGroupedEntryOptions
): React.ReactNode {
  const nested = groupNestedHistoryEntries(entries)
  const renderEntry = (entry: GroupedEntry) =>
    renderGroupedEntry(entry, message, false, { ...options, enableAnimation: false, reasoningDisplay: 'disclosure' })
  return nested.map((item) => {
    if (item.kind === 'content') return renderGroupedEntry(item.entry, message, false, options)
    const groups = groupPartEntries(item.entries)
    return (
      <React.Fragment key={item.key}>
        {groups.flatMap((entry) => {
          if (!options.foldToolStretches || !Array.isArray(entry) || !isToolUIPart(entry[0].part)) {
            return [renderEntry(entry)]
          }
          return splitToolEntriesForStretch(entry, message, options).map((segment) => {
            if (!segment.foldable || segment.entries.length < 2) return renderEntry(segment.entries)
            const toolItems = buildToolRenderItems(segment.entries, message.id, options.settleActiveTools)
            if (toolItems.length < 2) return renderEntry(segment.entries)
            const groupKey = segment.entries.map((e) => e.partId ?? `${message.id}-part-${e.index}`).join('-')
            return <ToolStretchFold key={`tool-stretch-${groupKey}`} items={toolItems} />
          })
        })}
      </React.Fragment>
    )
  })
}

function arePartEntriesEqual(previous: readonly PartEntry[], next: readonly PartEntry[]): boolean {
  return (
    previous.length === next.length &&
    previous.every(
      (entry, index) =>
        entry.index === next[index].index && entry.partId === next[index].partId && entry.part === next[index].part
    )
  )
}

function areGroupedEntriesEqual(previous: GroupedEntry, next: GroupedEntry): boolean {
  if (Array.isArray(previous) !== Array.isArray(next)) return false
  if (!Array.isArray(previous) || !Array.isArray(next)) {
    return !Array.isArray(previous) && !Array.isArray(next) && arePartEntriesEqual([previous], [next])
  }
  return arePartEntriesEqual(previous, next)
}

const MessageContentEntryView = React.memo(
  function MessageContentEntryView({
    enableAnimation,
    entry,
    isStreaming,
    message,
    renderOptions
  }: {
    enableAnimation: boolean
    entry: GroupedEntry
    isStreaming: boolean
    message: MessageListItem
    renderOptions: RenderGroupedEntryOptions
  }) {
    return renderGroupedEntry(entry, message, isStreaming, {
      ...renderOptions,
      enableAnimation
    })
  },
  (previous, next) =>
    previous.enableAnimation === next.enableAnimation &&
    previous.isStreaming === next.isStreaming &&
    previous.message.id === next.message.id &&
    previous.message.role === next.message.role &&
    previous.message.createdAt === next.message.createdAt &&
    previous.message.modelId === next.message.modelId &&
    previous.message.model === next.message.model &&
    previous.renderOptions === next.renderOptions &&
    areGroupedEntriesEqual(previous.entry, next.entry)
)

type ActiveRetryData = Extract<RetryPartData, { state: 'retrying' }>

function getActiveRetryData(parts: readonly CherryMessagePart[]): ActiveRetryData | undefined {
  for (let index = parts.length - 1; index >= 0; index--) {
    const part = parts[index]
    if (part.type !== 'data-retry') continue
    return part.data?.state === 'retrying' ? part.data : undefined
  }
  return undefined
}

function ProcessHistory({
  entries,
  groupId,
  collapseHistory,
  message,
  options,
  active,
  latest,
  live,
  retry,
  hasTrailingAnswer = false
}: {
  entries: readonly PartEntry[]
  groupId: string | number
  collapseHistory: boolean
  message: MessageListItem
  options: RenderGroupedEntryOptions
  active: boolean
  latest: boolean
  live: boolean
  retry?: ActiveRetryData
  hasTrailingAnswer?: boolean
}) {
  const { expandToolSteps, thoughtAutoCollapse } = useMessageRenderConfig()
  const isBackgroundPart = useBackgroundShellPartMatcher()
  const unsettled =
    active &&
    entries.some(({ part, partId, index }) =>
      isUnsettledProcessPart(
        part,
        isToolUIPart(part)
          ? getCachedToolProjection(part, partId ?? `${message.id}-part-${index}`).renderItem
          : undefined,
        isBackgroundPart
      )
    )
  const running = active && (unsettled || (latest && !message.isBeforeLatestRunInput))
  const toolItems = useMemo(() => buildToolRenderItems(entries, message.id, !running), [entries, message.id, running])
  const digestItems = useMemo(
    () => toolItems.filter((item) => !item.part || !isBackgroundPart(item.part)),
    [isBackgroundPart, toolItems]
  )
  const digest = useMemo(() => (running ? undefined : digestCompletedTools(digestItems)), [digestItems, running])
  const last = entries.at(-1)
  const reasoning = entries.some((entry) => isReasoningMessagePart(entry.part))
  // Only pure-reasoning stretches inherit thoughtAutoCollapse; mixed tool groups own their own folding lifecycle.
  const reasoningOnly = reasoning && toolItems.length === 0
  const childIds = useMemo(() => {
    const ids = new Set<string>()
    for (const entry of entries) {
      ids.add(entry.partId ?? `${message.id}-part-${entry.index}`)
      if (isToolUIPart(entry.part) && entry.part.toolCallId) ids.add(entry.part.toolCallId)
    }
    return ids
  }, [entries, message.id])
  const containsChild = useCallback(
    (leafKey: string) => {
      const colon = leafKey.indexOf(':')
      return colon >= 0 && childIds.has(leafKey.slice(colon + 1))
    },
    [childIds]
  )
  const render = () =>
    renderNestedHistory(entries, message, {
      ...options,
      settleStreamingReasoning: !live,
      settleActiveTools: !running,
      foldToolStretches: !active && entries.some((entry) => isCommentaryTextPart(entry.part)),
      isBackgroundItem: (item) => !!item.part && isBackgroundPart(item.part)
    })
  if (!running && !entries.some((entry) => isPotentiallyVisibleEntry(entry, message.id))) return null
  if (!running && !collapseHistory) return render()
  // A separate result such as an output-limit notice must not reopen the preceding process.
  const error = entries.some((entry) => entry.part.type === 'data-error')
  const latestEntry =
    running && !retry
      ? entries.findLast(
          (entry) => isPotentiallyVisibleEntry(entry, message.id) && !isReportArtifactEntry(entry, message.id)
        )
      : undefined
  const livePreview = latestEntry
    ? renderNestedHistory([latestEntry], message, {
        ...options,
        settleStreamingReasoning: !live,
        settleActiveTools: !running,
        foldToolStretches: !active && entries.some((entry) => isCommentaryTextPart(entry.part)),
        isBackgroundItem: (item) => !!item.part && isBackgroundPart(item.part)
      })
    : null
  return (
    <MessageProcessGroup
      groupId={groupId}
      containsChild={containsChild}
      syncReasoning={!running && reasoningOnly ? !thoughtAutoCollapse : undefined}
      waitingForInput={latest && running && options.waitingForInput}
      phase={running ? 'active' : 'completed'}
      collapsedContent={running ? livePreview : null}
      digest={digest}
      outcome={error ? 'error' : 'success'}
      showElapsed={latest && !message.isBeforeLatestRunInput}
      defaultExpanded={
        (reasoningOnly && !thoughtAutoCollapse) ||
        (running
          ? options.expandLiveToolGroups
          : (expandToolSteps || (message.status !== 'paused' && error && !hasTrailingAnswer)) &&
            !isCompletedHistoryOversized(entries))
      }
      thinkingPart={live && last?.part.type === 'reasoning' ? last : undefined}
      retry={latest && running ? retry : undefined}
      message={message}
      toolItems={digestItems}>
      {render}
    </MessageProcessGroup>
  )
}

/**
 * Stable shell shared by active and terminal projections. The projections stay
 * separate, but a final text leaf keeps the same keyed component across the
 * terminal frame so markdown selection, focus, and local block state survive.
 */
const MessageProcessLayout = React.memo(function MessageProcessLayout({
  activeRetry,
  collapseHistory,
  entries,
  hasTrailingContent,
  hideProcessDetails,
  isActive,
  liveLayout,
  isStreamLive,
  keepIntermediateAssistantText,
  message,
  projectedLiveItems,
  renderOptions
}: {
  activeRetry?: ActiveRetryData
  collapseHistory: boolean
  entries: readonly PartEntry[]
  hasTrailingContent: boolean
  hideProcessDetails: boolean
  isActive: boolean
  liveLayout?: PartLayout
  isStreamLive: boolean
  keepIntermediateAssistantText: boolean
  message: MessageListItem
  projectedLiveItems: readonly MessagePartLayoutItem[]
  renderOptions: RenderGroupedEntryOptions
}) {
  const completedLayout = useMemo(
    () =>
      isActive || hideProcessDetails ? null : projectCompletedMessageParts(entries, { keepIntermediateAssistantText }),
    [entries, hideProcessDetails, isActive, keepIntermediateAssistantText]
  )
  const items = completedLayout?.items ?? projectedLiveItems
  const boundary = useMemo(() => findLastProcessItemIndex(items), [items])
  const tail = useMemo(
    () => items.slice(boundary + 1).flatMap((item) => (item.kind === 'part' ? [item.entry] : [])),
    [boundary, items]
  )
  const results = useMemo(
    () => (hideProcessDetails ? groupPartEntries(entries, false) : groupPartEntries(tail)),
    [entries, hideProcessDetails, tail]
  )
  const completedRenderOptions = useMemo(
    () => ({ ...renderOptions, settleActiveTools: true, settleStreamingReasoning: true }),
    [renderOptions]
  )
  const activeResultRenderOptions = useMemo<RenderGroupedEntryOptions>(
    () => ({ ...renderOptions, inlineHtmlPreviewMode: 'generating' }),
    [renderOptions]
  )
  const resultOptions = isActive ? activeResultRenderOptions : completedRenderOptions
  const openTextTailIndex = isActive && isStreamLive && !liveLayout ? findOpenTextTailIndex(entries) : null

  return (
    <>
      {liveLayout && !hideProcessDetails ? (
        <AddressedProcessHistory
          layout={liveLayout}
          collapseHistory={collapseHistory}
          isStreamLive={isStreamLive}
          message={message}
          retry={activeRetry}
          options={renderOptions}
        />
      ) : (
        items.slice(0, boundary + 1).map((item, position) => {
          if (item.kind === 'part') {
            return (
              <MessageContentEntryView
                key={item.key}
                entry={item.entry}
                enableAnimation={false}
                isStreaming={false}
                message={message}
                renderOptions={resultOptions}
              />
            )
          }
          return (
            <ProcessHistory
              key={item.key}
              groupId={item.key}
              active={isActive}
              latest={position === boundary}
              live={isActive && isStreamLive && position === boundary && !hasTrailingContent}
              retry={position === boundary ? activeRetry : undefined}
              hasTrailingAnswer={items
                .slice(position + 1)
                .some(
                  (next) =>
                    next.kind === 'part' &&
                    isSubstantiveAnswerPart(next.entry.part) &&
                    !isCommentaryTextPart(next.entry.part)
                )}
              entries={item.entries}
              collapseHistory={collapseHistory}
              message={message}
              options={resultOptions}
            />
          )
        })
      )}
      <MessageResultParts
        key="results"
        addressed={liveLayout?.tail}
        entries={results}
        openTextTailIndex={openTextTailIndex}
        openPartId={liveLayout?.openTail}
        enableAnimation={isActive && isStreamLive}
        message={message}
        options={resultOptions}
      />
    </>
  )
})

interface MessagePartsRendererContentProps extends Props {
  collapseCompletedToolHistory: boolean
  hideProcessDetails: boolean
  isActiveTurnProcessing: boolean
  isStreamLive: boolean
  keepIntermediateAssistantText: boolean
  liveKeepIntermediateAssistantText: boolean
  messageParts: CherryMessagePart[]
  priorCitationParts: readonly CherryMessagePart[]
  auxiliary?: readonly AddressedEntry[]
  liveLayout?: PartLayout
}

const ActiveTurnStatusView = ({ fallback }: { fallback: React.ReactNode }) => {
  const activeTurnStatus = useMessageListActiveTurnStatus()
  return activeTurnStatus ? activeTurnStatus(fallback) : fallback
}

function PendingPartContent({
  ids,
  placeholder,
  children
}: {
  ids: readonly string[]
  placeholder: React.ReactNode
  children: React.ReactNode
}) {
  const reader = React.use(ProjectionPartContext)
  const [started, setStarted] = React.useState(false)
  const notifyStart = useCallback(() => setStarted(true), [])
  const visible = React.useSyncExternalStore(
    useCallback(
      (listener) => {
        const subscriptions = ids.map((id) => reader?.subscribe(id, listener))
        return () => {
          for (const unsubscribe of subscriptions) unsubscribe?.()
        }
      },
      [ids, reader]
    ),
    useCallback(() => {
      for (const id of ids) {
        const part = reader?.read(id)
        if ((part?.type === 'text' || part?.type === 'reasoning') && part.text.trimStart()) return part.type
      }
      return null
    }, [ids, reader])
  )
  // A raw text suffix may not yet contain a complete display unit.
  const pendingText = !!placeholder && visible !== 'reasoning' && !started
  return (
    <StreamStartContext value={pendingText ? notifyStart : null}>
      {pendingText && placeholder}
      {(!ids.length || visible) && children}
    </StreamStartContext>
  )
}

const MessagePartsRendererContent = React.memo(function MessagePartsRendererContent({
  collapseCompletedToolHistory,
  hideProcessDetails,
  hoistAttachments,
  isActiveTurnProcessing,
  isStreamLive,
  keepIntermediateAssistantText,
  liveKeepIntermediateAssistantText,
  message,
  messageParts,
  priorCitationParts,
  auxiliary,
  liveLayout
}: MessagePartsRendererContentProps) {
  const { expandLiveToolSteps, subagentListTitle, thoughtAutoCollapse, userMessageDefaultExpanded } =
    useMessageRenderConfig()
  const { openAgentToolFlow, openDiffReview, openFile, previewFile, previewInputFile } = useMessageListActions('tool')
  const hasHostDiffReview = Boolean(openDiffReview)
  const turnDiffStore = useOptionalMessageTurnDiffStore()
  const hasTurnDiff = Boolean(hasHostDiffReview && turnDiffStore?.hasTurnDiff(message.id))
  const hoistNonImageFiles = !!hoistAttachments && !!(previewInputFile || previewFile || openFile)
  const isUserMessage = message.role === 'user'
  const subscribeDisclosures = React.useCallback(
    (listener: () => void) => (isUserMessage ? subscribeCachedMessageUiState(message.id, listener) : () => {}),
    [isUserMessage, message.id]
  )
  const getDisclosures = React.useCallback(
    () => (isUserMessage ? getCachedMessageUiState(message.id).disclosures : undefined),
    [isUserMessage, message.id]
  )
  const disclosures = React.useSyncExternalStore(subscribeDisclosures, getDisclosures, getDisclosures)
  const expandedTextPartIds = useMemo(() => {
    if (message.role !== 'user') return EMPTY_EXPANDED_TEXT_PART_IDS
    return new Set(
      messageParts.flatMap((part, index) => {
        const partId = getMessageListPartId(message, index)
        return part.type === 'text' && (disclosures?.[partId] ?? userMessageDefaultExpanded) ? [partId] : []
      })
    )
  }, [disclosures, message, messageParts, userMessageDefaultExpanded])
  const [unsettledTextPlayoutPartIds, setUnsettledTextPlayoutPartIds] = React.useState<ReadonlySet<string>>(
    () => new Set()
  )
  const handleTextPartExpandedChange = React.useCallback(
    (partId: string, expanded: boolean) => {
      updateCachedMessageUiState(message.id, (current) => {
        if (current.disclosures?.[partId] === expanded) return current
        return { ...current, disclosures: { ...current.disclosures, [partId]: expanded } }
      })
    },
    [message.id]
  )
  const handleTextPlayoutSettledChange = React.useCallback((partId: string, settled: boolean) => {
    setUnsettledTextPlayoutPartIds((current) => {
      const isUnsettled = current.has(partId)
      if (isUnsettled === !settled) return current

      const next = new Set(current)
      if (settled) {
        next.delete(partId)
      } else {
        next.add(partId)
      }
      return next
    })
  }, [])

  const partEntries = useMemo(() => {
    const shownErrors = new Set<string>()
    const turnStartFailures = new Set<CompactionAnchorData['reason']>()
    return messageParts.flatMap((part, index) => {
      if (hasPartParentToolCallId(part)) return []
      if (!isActiveTurnProcessing && part.type === 'data-compaction-anchor' && part.data) {
        const { status, phase, reason, trigger } = part.data
        if (status === 'done') turnStartFailures.clear()
        if (status === 'failed' && trigger !== 'manual' && reason) {
          if (phase === 'turn-start') turnStartFailures.add(reason)
          if (phase === 'in-loop' && turnStartFailures.has(reason)) return []
        }
      }
      if (part.type === 'data-error') {
        // Older builds could persist one failure twice; each distinct error gets one card.
        const errorKey = JSON.stringify(part.data)
        if (shownErrors.has(errorKey)) return []
        shownErrors.add(errorKey)
      }
      return [
        {
          part,
          index,
          partId: auxiliary?.[index]?.key ?? messageProjectionService.getPartId(part) ?? message.partIds?.[index]
        }
      ]
    })
  }, [auxiliary, isActiveTurnProcessing, messageParts, message.partIds])
  const placeholderStatus = useMemo(
    () => (hideProcessDetails ? 'preparing' : (liveLayout?.status ?? getProcessingPlaceholderStatus(partEntries))),
    [hideProcessDetails, liveLayout?.status, partEntries]
  )
  const reader = React.use(ProjectionPartContext)
  const runtimeStatusEntry = useMemo(() => {
    for (let i = partEntries.length - 1; i >= 0; i--) {
      if (partEntries[i].part.type === 'data-runtime-status') return partEntries[i]
    }
    return undefined
  }, [partEntries])
  const runtimeStatusPartId = liveLayout ? runtimeStatusEntry?.partId : undefined
  const liveRuntimeStatusPart = React.useSyncExternalStore(
    useCallback(
      (listener) => (runtimeStatusPartId && reader ? reader.subscribe(runtimeStatusPartId, listener) : () => {}),
      [reader, runtimeStatusPartId]
    ),
    useCallback(
      () => (runtimeStatusPartId && reader ? reader.read(runtimeStatusPartId) : runtimeStatusEntry?.part),
      [reader, runtimeStatusEntry?.part, runtimeStatusPartId]
    )
  )
  const { promptProgress, runtimeStatus } = useMemo(() => {
    const hasSemanticOutput = liveLayout
      ? Boolean(liveLayout.visible)
      : messageParts.some((part) => {
          if (part.type === 'text' || part.type === 'reasoning') return Boolean(part.text?.trim())
          return (
            part.type === 'file' ||
            part.type === 'data-video' ||
            part.type.startsWith('tool-') ||
            part.type === 'dynamic-tool'
          )
        })
    const runtimeStatusPart = liveLayout
      ? liveRuntimeStatusPart
      : messageParts.findLast((part) => part.type === 'data-runtime-status')
    const resolvedRuntimeStatus =
      !hasSemanticOutput && runtimeStatusPart?.type === 'data-runtime-status'
        ? (runtimeStatusPart.data ?? undefined)
        : undefined
    if (liveLayout) return { promptProgress: undefined, runtimeStatus: resolvedRuntimeStatus }
    const progressPart = messageParts.findLast((part) => part.type === 'data-prompt-progress')
    return {
      promptProgress:
        !hasSemanticOutput && progressPart?.type === 'data-prompt-progress'
          ? (progressPart.data ?? undefined)
          : undefined,
      runtimeStatus: resolvedRuntimeStatus
    }
  }, [liveLayout, liveRuntimeStatusPart, messageParts])
  const nextReportArtifactToolResponses = useMemo(
    () => getReportArtifactToolViews(partEntries, message.id),
    [partEntries, message.id]
  )
  const changedPaths = useMemo(() => getLocalWrittenFilePaths(messageParts), [messageParts])
  const reportArtifactToolResponses = useStableItemArray(nextReportArtifactToolResponses)
  const explicitReadOnlyFilePreviews = useMemo(() => getReadOnlyFileTokenPreviews(messageParts), [messageParts])
  const handleReadOnlyFilePreviewActivate = useCallback(
    (preview: ReadOnlyComposerFileTokenPreview, token: ChatTokenView) => {
      if (!previewInputFile) return
      const previewPath = getPreviewPathFromFileUrl(preview.url)
      if (!previewPath) return

      return previewInputFile({
        displayName: token.label,
        previewPath,
        ...(preview.fileEntryId && { fileEntryId: preview.fileEntryId }),
        ...(preview.originalPath && { originalPath: preview.originalPath }),
        ...(preview.mediaType && { mediaType: preview.mediaType }),
        ...(preview.composerFileKind && { composerFileKind: preview.composerFileKind })
      })
    },
    [previewInputFile]
  )
  const visibleComposerFileTokens = useMemo(
    () => getVisibleComposerFileTokens(messageParts, message, expandedTextPartIds),
    [expandedTextPartIds, message, messageParts]
  )
  const displayProjection = useMemo(
    () => getDisplayProjection(partEntries, message, visibleComposerFileTokens, !!hoistAttachments, hoistNonImageFiles),
    [hoistAttachments, hoistNonImageFiles, message, partEntries, visibleComposerFileTokens]
  )
  const nextReadOnlyFilePreviews = useMemo(() => {
    const associated = displayProjection.associatedReadOnlyFilePreviews
    if (associated.size === 0) return explicitReadOnlyFilePreviews

    const merged = new Map(explicitReadOnlyFilePreviews)
    for (const [sourceId, preview] of associated) merged.set(sourceId, preview)
    return merged
  }, [displayProjection.associatedReadOnlyFilePreviews, explicitReadOnlyFilePreviews])
  const readOnlyFilePreviews = useStableReadOnlyFilePreviews(nextReadOnlyFilePreviews)
  const subagentEntries = useMemo(
    () =>
      openAgentToolFlow && !hideProcessDetails
        ? displayProjection.entries.filter((entry) => {
            if (!isToolUIPart(entry.part)) return false
            const view = getCachedToolProjection(entry.part, entry.partId ?? `${message.id}-part-${entry.index}`).view
            return isSubagentToolCall(view)
          })
        : [],
    [displayProjection.entries, hideProcessDetails, message.id, openAgentToolFlow]
  )
  const ownSubagentIds = useMemo(() => {
    const ids = new Set<string>()
    if (!subagentEntries.length) return ids
    const spawnCallIds = new Set<string>()
    for (const entry of subagentEntries) {
      if (isToolUIPart(entry.part) && typeof entry.part.toolCallId === 'string' && entry.part.toolCallId) {
        spawnCallIds.add(entry.part.toolCallId)
      }
      for (const id of collectSubagentIdentifiersFromPart(entry.part)) {
        ids.add(id)
      }
    }
    for (const part of messageParts) {
      if (part.type !== 'data-agent-task-event' || !part.data.toolUseId || !part.data.taskId) continue
      if (spawnCallIds.has(part.data.toolUseId)) {
        ids.add(part.data.taskId)
      }
    }
    return ids
  }, [messageParts, subagentEntries])
  const activeRetry = useMemo(
    () => (isActiveTurnProcessing ? getActiveRetryData(messageParts) : undefined),
    [isActiveTurnProcessing, messageParts]
  )
  const displayEntries = useMemo(() => {
    if (hideProcessDetails) {
      return projectResultsOnly(displayProjection.entries, isActiveTurnProcessing).filter(
        (entry) => !isReportArtifactEntry(entry, message.id)
      )
    }
    const subtasks = openAgentToolFlow ? new Set(subagentEntries) : undefined
    return displayProjection.entries.filter((entry) => {
      if (entry.part.type === 'data-retry') return false
      if (subtasks?.has(entry)) return false
      if (!openAgentToolFlow || !isToolUIPart(entry.part)) return true
      const view = getCachedToolProjection(entry.part, entry.partId ?? `${message.id}-part-${entry.index}`).view
      return !shouldAbsorbSubagentControlInStream(view, ownSubagentIds)
    })
  }, [
    displayProjection.entries,
    hideProcessDetails,
    isActiveTurnProcessing,
    message.id,
    openAgentToolFlow,
    ownSubagentIds,
    subagentEntries
  ])
  React.useEffect(() => {
    if (!thoughtAutoCollapse) {
      const cached = getCachedMessageUiState(message.id)
      if (cached.disclosures?.[THOUGHT_AUTO_COLLAPSE_ARMED_KEY]) {
        updateCachedMessageUiState(message.id, (current) => {
          if (!current.disclosures?.[THOUGHT_AUTO_COLLAPSE_ARMED_KEY]) return current
          const disclosures = { ...current.disclosures }
          delete disclosures[THOUGHT_AUTO_COLLAPSE_ARMED_KEY]
          return { ...current, disclosures }
        })
      }
      return
    }
    if (isActiveTurnProcessing) {
      const cached = getCachedMessageUiState(message.id)
      if (!cached.disclosures?.[THOUGHT_AUTO_COLLAPSE_ARMED_KEY]) {
        updateCachedMessageUiState(message.id, (current) => {
          if (current.disclosures?.[THOUGHT_AUTO_COLLAPSE_ARMED_KEY]) return current
          return {
            ...current,
            disclosures: { ...current.disclosures, [THOUGHT_AUTO_COLLAPSE_ARMED_KEY]: true }
          }
        })
      }
      return
    }
    // Simplified presentation filters reasoning out of displayEntries, so it
    // cannot identify the disclosures to fold; keep the arm until reasoning is
    // rendered again instead of consuming it as a no-op.
    if (hideProcessDetails) return
    const cached = getCachedMessageUiState(message.id)
    if (!cached.disclosures?.[THOUGHT_AUTO_COLLAPSE_ARMED_KEY]) return
    try {
      const reasoningLeafKey = (entry: PartEntry) => `reasoning:${entry.partId ?? `${message.id}-part-${entry.index}`}`
      const collectReasoningGroups = (items: readonly MessagePartLayoutItem[]) => {
        const groups: {
          outerLeafKey: string
          reasoningLeafKeys: string[]
          reasoningOnly: boolean
        }[] = []
        for (const item of items) {
          if (item.kind !== 'process') continue
          const reasoningEntries = item.entries.filter(
            (entry) => isPotentiallyVisibleEntry(entry, message.id) && isReasoningMessagePart(entry.part)
          )
          if (!reasoningEntries.length) continue
          groups.push({
            outerLeafKey: `completed-process:${String(item.key)}`,
            reasoningLeafKeys: reasoningEntries.map(reasoningLeafKey),
            // Mirror ProcessHistory/AddressedProcessSection: only pure-reasoning
            // stretches sync with thoughtAutoCollapse; mixed tool groups own
            // their outer folding lifecycle, so the turn-end reset must not
            // close them. Their inner reasoning still folds (below).
            reasoningOnly: buildToolRenderItems(item.entries, message.id, true).length === 0
          })
        }
        return groups
      }
      const settledGroups = collectReasoningGroups(
        projectCompletedMessageParts(displayEntries, { keepIntermediateAssistantText }).items
      )
      // Live grouping can split groups the settled layout merges (Agent
      // sessions keep intermediate text inline only while the turn runs), so
      // disclosures opened live may sit under live outer keys the settled
      // layout never mounts. Both projections must be folded.
      const liveGroups = collectReasoningGroups(
        projectLiveMessageParts(displayEntries, { keepIntermediateAssistantText: liveKeepIntermediateAssistantText })
      )
      const settledOuterKeys = new Set(settledGroups.map((group) => group.outerLeafKey))
      const settledGroupedLeafKeys = new Set(settledGroups.flatMap((group) => group.reasoningLeafKeys))
      const standaloneReasoningLeafKeys = displayEntries
        .filter(
          (entry) =>
            isPotentiallyVisibleEntry(entry, message.id) &&
            isReasoningMessagePart(entry.part) &&
            !settledGroupedLeafKeys.has(reasoningLeafKey(entry))
        )
        .map(reasoningLeafKey)
      updateCachedMessageUiState(message.id, (current) => {
        if (!current.disclosures?.[THOUGHT_AUTO_COLLAPSE_ARMED_KEY]) return current
        const disclosures = { ...current.disclosures }
        // Disclosure choices may be stored under a scope path; group them by
        // leaf the same way useMessageDisclosureState resolves them, and only
        // fold keys the user actually opened. Absent keys keep the mount
        // default, and every scoped copy of an opened leaf is folded.
        const leafOf = (key: string) => key.slice(key.lastIndexOf('\0') + 1)
        const keysByLeaf = new Map<string, string[]>()
        for (const key of Object.keys(disclosures)) {
          const leaf = leafOf(key)
          const keys = keysByLeaf.get(leaf)
          if (keys) keys.push(key)
          else keysByLeaf.set(leaf, [key])
        }
        const foldLeaf = (leafKey: string) => {
          for (const key of keysByLeaf.get(leafKey) ?? []) {
            if (disclosures[key] === true) disclosures[key] = false
          }
        }
        for (const leafKey of standaloneReasoningLeafKeys) foldLeaf(leafKey)
        // Live-only outer keys never mount again after regrouping, but a
        // leftover `true` would keep the settled parent open through the
        // descendant rule in useMessageDisclosureState. Fold pure-reasoning
        // ones; mixed ones keep their lifecycle (see settled groups below).
        for (const group of liveGroups) {
          if (settledOuterKeys.has(group.outerLeafKey)) continue
          if (group.reasoningOnly) foldLeaf(group.outerLeafKey)
        }
        for (const group of settledGroups) {
          // Inner reasoning folds for every group, with or without an
          // explicit outer choice. Expands made from the compact live
          // preview (and under default-expanded groups) record no outer
          // choice, and closing the group unmounts ThinkingBlock so its
          // streaming-end fold cannot run — gating the inner fold on an
          // outer choice would leave those thoughts expanded after the
          // turn ends. Only the outer disclosure is scoped to
          // pure-reasoning groups: mixed groups keep their outer (and
          // nested tool) disclosure, so explicitly opened tool steps stay
          // visible while the thought folds. Folding the inner leaf also
          // releases an implicit parent that was held open solely by that
          // descendant, letting it settle to its default.
          if (group.reasoningOnly) foldLeaf(group.outerLeafKey)
          for (const leafKey of group.reasoningLeafKeys) foldLeaf(leafKey)
        }
        delete disclosures[THOUGHT_AUTO_COLLAPSE_ARMED_KEY]
        return { ...current, disclosures }
      })
    } catch {
      // Ignore layout errors during turn finalization; defaults already collapse.
    }
  }, [
    displayEntries,
    hideProcessDetails,
    isActiveTurnProcessing,
    keepIntermediateAssistantText,
    liveKeepIntermediateAssistantText,
    message.id,
    thoughtAutoCollapse
  ])
  const hasVisibleNonArtifactEntry = useMemo(
    () =>
      displayEntries.some(
        (entry) => isPotentiallyVisibleEntry(entry, message.id) && !isReportArtifactEntry(entry, message.id)
      ),
    [displayEntries, message.id]
  )
  const projectedLiveItems = useMemo(
    () =>
      isActiveTurnProcessing && !liveLayout && !hideProcessDetails
        ? projectLiveMessageParts(displayEntries, {
            keepIntermediateAssistantText: liveKeepIntermediateAssistantText
          }).filter((item) => item.kind !== 'part' || !isReportArtifactEntry(item.entry, message.id))
        : [],
    [
      displayEntries,
      hideProcessDetails,
      isActiveTurnProcessing,
      liveKeepIntermediateAssistantText,
      liveLayout,
      message.id
    ]
  )
  const hasActiveProcessGroup =
    isActiveTurnProcessing &&
    (liveLayout ? Boolean(liveLayout.history) : projectedLiveItems.some((item) => item.kind === 'process'))
  // A process group can contain parts newer than the intermediate prose rendered after it.
  const liveTail = useMemo(
    () =>
      maxBy(projectedLiveItems, (item) =>
        item.kind === 'part' ? item.entry.index : (item.entries.at(-1)?.index ?? -1)
      ),
    [projectedLiveItems]
  )
  // Settled tool parts keep their identity across streaming chunks, so citations only re-resolve
  // when a source part changes, not on every text delta.
  const nextCitationSourceParts = useMemo(() => messageParts.filter(isCitationSourcePart), [messageParts])
  const citationSourceParts = useStableItemArray(nextCitationSourceParts)
  const messageCitations = useMemo(
    () => resolveMessageCitations(citationSourceParts, message.role === 'assistant' ? priorCitationParts : undefined),
    [citationSourceParts, message.role, priorCitationParts]
  )
  const citationProjectionByPart = useMemo(() => {
    if (message.role !== 'assistant' || messageCitations.all.length === 0) return EMPTY_CITATION_PROJECTIONS
    const textParts = messageParts.filter((part) => {
      if (part.type !== 'text') return false
      const references = getCherryMeta(part)?.references as ContentReference[] | undefined
      return !references?.length || convertReferencesToCitations(references).length === 0
    })
    const projections = resolveCitationMarkerParts(
      textParts.map((part) => (part.type === 'text' ? part.text || '' : '')),
      messageCitations
    )
    return new Map(textParts.map((part, index) => [part, projections[index]]))
  }, [message.role, messageCitations, messageParts])
  const waitingForInput =
    isActiveTurnProcessing &&
    (liveLayout?.waitingForInput ??
      displayEntries.some(
        ({ part, partId, index }) =>
          isAskUserQuestionPart(part) &&
          isWaitingQuestion(getCachedToolProjection(part, partId ?? `${message.id}-part-${index}`).renderItem)
      ))
  const renderOptions = useMemo(
    () => ({
      citationProjectionByPart,
      waitingForInput,
      expandLiveToolGroups: expandLiveToolSteps,
      thoughtAutoCollapse,
      expandedTextPartIds,
      messageCitations,
      readOnlyFilePreviews,
      onReadOnlyFilePreviewActivate: previewInputFile ? handleReadOnlyFilePreviewActivate : undefined,
      hiddenComposerTokens: displayProjection.hiddenImageTokens,
      onTextPlayoutSettledChange: handleTextPlayoutSettledChange,
      onTextPartExpandedChange: handleTextPartExpandedChange,
      openAgentToolFlow
    }),
    [
      expandLiveToolSteps,
      waitingForInput,
      thoughtAutoCollapse,
      expandedTextPartIds,
      citationProjectionByPart,
      handleTextPartExpandedChange,
      handleTextPlayoutSettledChange,
      messageCitations,
      readOnlyFilePreviews,
      handleReadOnlyFilePreviewActivate,
      previewInputFile,
      displayProjection.hiddenImageTokens,
      openAgentToolFlow
    ]
  )
  const canRenderReportArtifacts =
    !isActiveTurnProcessing &&
    unsettledTextPlayoutPartIds.size === 0 &&
    (reportArtifactToolResponses.length > 0 || (changedPaths.length > 0 && !hasHostDiffReview) || hasTurnDiff)
  const placeholder = isActiveTurnProcessing ? (
    <AnimatedBlockWrapper key="message-loading-placeholder" enableAnimation={true}>
      {activeRetry ? (
        <>
          <RetryStatusBlock data={activeRetry} />
          {promptProgress && (
            <PlaceholderBlock
              isProcessing={true}
              createdAt={message.createdAt}
              status={placeholderStatus}
              progress={promptProgress}
            />
          )}
        </>
      ) : (
        <PlaceholderBlock
          isProcessing={true}
          createdAt={message.createdAt}
          status={placeholderStatus}
          progress={promptProgress}
          runtimeStatus={runtimeStatus}
        />
      )}
    </AnimatedBlockWrapper>
  ) : null

  const empty =
    !liveLayout?.visible && !hasVisibleNonArtifactEntry && !canRenderReportArtifacts && !subagentEntries.length
  const pendingIds = useMemo(
    () =>
      !empty || !isActiveTurnProcessing
        ? []
        : liveLayout
          ? collect(liveLayout.pending)
          : displayEntries.flatMap(({ part, partId }) =>
              partId && (part.type === 'text' || part.type === 'reasoning') && part.state === 'streaming'
                ? [partId]
                : []
            ),
    [displayEntries, empty, isActiveTurnProcessing, liveLayout]
  )
  const renderTurnStatus = (fallback: React.ReactNode) =>
    hideProcessDetails ? fallback : <MessageCompactionStatus messageId={message.id} fallback={fallback} />
  const firstPart = displayEntries.length === 1 ? displayEntries[0].part : undefined
  const awaitingText = liveLayout
    ? !!liveLayout.openTail && !liveLayout.history && !liveLayout.side
    : firstPart?.type === 'text' && firstPart.state === 'streaming'
  const emptyPlaceholder = (empty || awaitingText) && isActiveTurnProcessing && (
    <AnimatePresence mode="sync">{renderTurnStatus(<ActiveTurnStatusView fallback={placeholder} />)}</AnimatePresence>
  )
  if (empty && !pendingIds.length) {
    if (isActiveTurnProcessing)
      return (
        <PendingPartContent ids={pendingIds} placeholder={emptyPlaceholder}>
          {null}
        </PendingPartContent>
      )
    return renderTurnStatus(
      message.role === 'assistant' && message.status === 'paused' ? (
        <ChatMarkdown block={{ id: `${message.id}-paused`, content: '', status: 'paused' }} />
      ) : null
    )
  }

  const content = (
    <AnimatePresence mode="sync">
      <MessageProcessLayout
        key={`process-layout-${message.id}`}
        activeRetry={hasActiveProcessGroup ? activeRetry : undefined}
        collapseHistory={collapseCompletedToolHistory}
        entries={displayEntries}
        hasTrailingContent={liveTail?.kind === 'part'}
        hideProcessDetails={hideProcessDetails}
        isActive={isActiveTurnProcessing}
        liveLayout={liveLayout}
        isStreamLive={isStreamLive}
        keepIntermediateAssistantText={keepIntermediateAssistantText}
        message={message}
        projectedLiveItems={projectedLiveItems}
        renderOptions={renderOptions}
      />
      {activeRetry && !hasActiveProcessGroup && (
        <AnimatedBlockWrapper key={`retry-status-${message.id}`} enableAnimation={false} animation="fade">
          <RetryStatusBlock data={activeRetry} />
        </AnimatedBlockWrapper>
      )}
      {message.role === 'assistant' && message.status !== 'pending' && (
        <McpAppResultCards key={`mcp-apps-${message.id}`} messageId={message.id} parts={messageParts} />
      )}
      {canRenderReportArtifacts && (
        <AnimatedBlockWrapper key={`report-artifacts-${message.id}`} enableAnimation={false} animation="fade">
          <MessageReportArtifacts
            messageId={message.id}
            toolResponses={reportArtifactToolResponses}
            changedPaths={changedPaths}
          />
        </AnimatedBlockWrapper>
      )}
      {subagentEntries.length > 0 && (
        <AnimatedBlockWrapper
          key={`subagents-${message.id}`}
          enableAnimation={false}
          animation="fade"
          className="mt-1!">
          <SubtasksSection
            messageId={message.id}
            entries={subagentEntries}
            title={subagentListTitle}
            isActiveTurnProcessing={isActiveTurnProcessing}
            getToolCall={(part, partId) => getCachedToolProjection(part, partId).view ?? undefined}
            renderEntry={({ part, partId, index }) =>
              renderToolPart(part, partId ?? `${message.id}-part-${index}`, !isActiveTurnProcessing)
            }
          />
        </AnimatedBlockWrapper>
      )}
      {renderTurnStatus(isActiveTurnProcessing ? <ActiveTurnStatusView fallback={null} /> : null)}
    </AnimatePresence>
  )
  return (
    <PendingPartContent ids={pendingIds} placeholder={emptyPlaceholder}>
      {content}
    </PendingPartContent>
  )
})

const NO_TOOLS: ToolRenderItem[] = []
const renderToolRow = (item: ToolRenderItem) => <ToolBlockGroupRow key={item.id} item={item} />
const AddressedHistoryRun = React.memo(function AddressedHistoryRun({
  run,
  message,
  options
}: {
  run: HistoryRun
  message: MessageListItem
  options: RenderGroupedEntryOptions
}) {
  const renderEntry = useCallback(
    ({ key, part }: AddressedEntry) => {
      if (isToolUIPart(part) && run.kind === 'process') {
        const item = getCachedToolProjection(part, key).renderItem
        return item ? renderToolRow(item) : null
      }
      return renderSingleEntry(part, key, message, false, options)
    },
    [message, options, run.kind]
  )
  const renderDisplayUnit = useCallback(
    (unit: ProcessDisplayUnit) => {
      if (unit.kind === 'entry') return renderEntry(unit.entry)
      if (unit.items.size <= 1) return renderToolRow(unit.first)
      if (unit.kind === 'shell-run') return <AddressedShellRun key={unit.key} items={unit.items} />
      return <ToolSubFold key={unit.key} summary={unit.summary} firstItem={unit.first} items={unit.items} />
    },
    [renderEntry]
  )
  if (run.kind === 'barrier') return null
  if (run.kind === 'images') {
    const sources = collect(run.entries)
      .map(({ part }) => toImageSource(part))
      .filter((source) => source !== undefined)
    return (
      sources.length > 0 && (
        <AnimatedBlockWrapper enableAnimation={false}>
          <MessageImageBlock sources={sources} isSingle={sources.length === 1} thumbnail={false} />
        </AnimatedBlockWrapper>
      )
    )
  }
  if (run.kind === 'video' || run.kind === 'content') return renderEntry(run.end)
  if (run.kind === 'process' && run.displayUnits) {
    return <PartRuns runs={run.displayUnits} render={renderDisplayUnit} />
  }
  return <PartRange range={run.entries} render={renderEntry} />
})

type ProcessHistorySection = Extract<HistorySection, { kind: 'process' }>

const AddressedProcessSection = React.memo(function AddressedProcessSection({
  section,
  last,
  hasTail,
  collapseHistory,
  isStreamLive,
  message,
  retry,
  options,
  renderHistory
}: {
  section: ProcessHistorySection
  last: boolean
  hasTail: boolean
  collapseHistory: boolean
  isStreamLive: boolean
  message: MessageListItem
  retry?: ActiveRetryData
  options: RenderGroupedEntryOptions
  renderHistory: (run: HistoryRun) => React.ReactNode
}) {
  const { expandToolSteps } = useMessageRenderConfig()
  const isBackgroundPart = useBackgroundShellPartMatcher()
  const completed = (!last || message.isBeforeLatestRunInput) && !section.hasUnsettledPart
  const reasoningOnly = section.hasReasoning && !section.hasTools
  const render = () => (
    <PartRuns runs={section.runs} render={renderHistory} last={last && isStreamLive && !hasTail && !completed} />
  )
  if (completed && !collapseHistory) return render()
  // Only materialize a settled projection when an error needs retry reconciliation.
  let digest = section.digest
  if (completed && digest?.errorCount) {
    const { first, middle, last: end } = section.runs
    const entries = [first, ...collect(middle), ...(end ? [end] : [])]
      .flatMap((run) => collect(run.entries))
      .map(({ key, part }, index) => ({ partId: key, part, index }))
    digest = digestCompletedTools(
      buildToolRenderItems(entries, message.id, true),
      (item) => !!item.part && isBackgroundPart(item.part)
    )
  }
  const thinkingPart =
    last && isStreamLive && !hasTail && section.lastThinkingEntry
      ? { partId: section.lastThinkingEntry.key, part: section.lastThinkingEntry.part }
      : undefined
  return (
    <MessageProcessGroup
      phase={completed ? 'completed' : 'active'}
      syncReasoning={completed && reasoningOnly ? !options.thoughtAutoCollapse : undefined}
      waitingForInput={!completed && last && options.waitingForInput}
      collapsedContent={completed ? null : !retry && section.lastRun ? renderHistory(section.lastRun) : null}
      outcome={section.hasError ? 'error' : 'success'}
      defaultExpanded={
        (reasoningOnly && !options.thoughtAutoCollapse) ||
        (!completed
          ? options.expandLiveToolGroups
          : expandToolSteps || (message.status !== 'paused' && section.hasError && !hasTail))
      }
      digest={digest}
      groupId={section.key}
      message={message}
      retry={!completed && last ? retry : undefined}
      showElapsed={last && !message.isBeforeLatestRunInput}
      thinkingPart={thinkingPart}
      toolItems={NO_TOOLS}>
      {render}
    </MessageProcessGroup>
  )
})

function AddressedProcessHistory({
  layout,
  collapseHistory,
  message,
  isStreamLive,
  retry,
  options
}: {
  layout: PartLayout
  collapseHistory: boolean
  message: MessageListItem
  isStreamLive: boolean
  retry?: ActiveRetryData
  options: RenderGroupedEntryOptions
}) {
  const historyOptions = useMemo(
    () => ({ ...options, enableAnimation: false, settleStreamingReasoning: !isStreamLive }),
    [options, isStreamLive]
  )
  const renderHistory = useCallback(
    (run: HistoryRun) => <AddressedHistoryRun run={run} message={message} options={historyOptions} />,
    [message, historyOptions]
  )
  const hasTail = !!layout.tail
  const renderSection = useCallback(
    (section: HistorySection, last: boolean) => {
      if (section.kind === 'inline') {
        return (
          <MessageContentEntryView
            entry={{ part: section.entry.part, partId: section.entry.key, index: 0 }}
            enableAnimation={false}
            isStreaming={false}
            message={message}
            renderOptions={options}
          />
        )
      }
      return (
        <AddressedProcessSection
          section={section}
          last={last}
          hasTail={hasTail}
          collapseHistory={collapseHistory}
          isStreamLive={isStreamLive}
          message={message}
          retry={retry}
          options={options}
          renderHistory={renderHistory}
        />
      )
    },
    [collapseHistory, hasTail, isStreamLive, message, options, renderHistory, retry]
  )
  return layout.history && <PartRuns runs={layout.history} render={renderSection} last />
}

function MessageResultParts({
  addressed,
  entries,
  openTextTailIndex,
  openPartId,
  enableAnimation,
  message,
  options
}: {
  addressed?: Range<AddressedEntry>
  entries: readonly GroupedEntry[]
  openTextTailIndex: number | null
  openPartId?: string
  enableAnimation: boolean
  message: MessageListItem
  options: RenderGroupedEntryOptions
}) {
  type Result = AddressedEntry | GroupedEntry
  const previous = React.useRef<CellRange<Result>>(undefined)
  const range = useMemo(
    () =>
      addressed ??
      reconcileResultCells(previous.current, entries, (entry) => {
        const first = Array.isArray(entry) ? entry[0] : entry
        return first.partId ?? `${message.id}-part-${first.index}`
      }),
    [addressed, entries, message.id]
  )
  React.useLayoutEffect(() => {
    previous.current = range
  }, [range])
  const render = useCallback(
    (entry: Result, last: boolean) => {
      const addressed = 'key' in entry
      const grouped = addressed ? { part: entry.part, partId: entry.key, index: 0 } : entry
      const streaming = addressed
        ? last && (entry.part.type === 'data-code' || (entry.part.type === 'text' && entry.part.state === 'streaming'))
        : !Array.isArray(entry) && entry.index === openTextTailIndex
      return (
        <MessageContentEntryView
          entry={grouped}
          enableAnimation={enableAnimation}
          isStreaming={enableAnimation && streaming}
          message={message}
          renderOptions={options}
        />
      )
    },
    [enableAnimation, message, openTextTailIndex, options]
  )
  return <PartRange range={range} render={render} last={enableAnimation && openPartId !== undefined} />
}

const noSubscription = () => () => {}
const noLayout = () => undefined

interface SubagentOwnership {
  readonly spawnCallIds: readonly string[]
  readonly directIds: readonly string[]
  readonly taskEvents: ReadonlyArray<{ readonly toolUseId: string; readonly taskId: string }>
}

const EMPTY_SUBAGENT_OWNERSHIP: SubagentOwnership = {
  spawnCallIds: [],
  directIds: [],
  taskEvents: []
}

function concatNonEmpty<T>(left: readonly T[], right: readonly T[]): readonly T[] {
  if (!left.length) return right
  if (!right.length) return left
  return [...left, ...right]
}

function collectPartSubagentOwnership(part: CherryMessagePart | undefined, partId: string): SubagentOwnership {
  if (!part || hasPartParentToolCallId(part)) return EMPTY_SUBAGENT_OWNERSHIP
  if (part.type === 'data-agent-task-event') {
    return part.data.toolUseId && part.data.taskId
      ? { spawnCallIds: [], directIds: [], taskEvents: [{ toolUseId: part.data.toolUseId, taskId: part.data.taskId }] }
      : EMPTY_SUBAGENT_OWNERSHIP
  }
  if (!isToolUIPart(part)) return EMPTY_SUBAGENT_OWNERSHIP
  const view = getCachedToolProjection(part, partId).view
  if (!isSubagentToolCall(view)) return EMPTY_SUBAGENT_OWNERSHIP
  const spawnCallId = typeof part.toolCallId === 'string' && part.toolCallId ? [part.toolCallId] : []
  const directIds = collectSubagentIdentifiersFromPart(part)
  return spawnCallId.length || directIds.length
    ? { spawnCallIds: spawnCallId, directIds, taskEvents: [] }
    : EMPTY_SUBAGENT_OWNERSHIP
}

function useAddressedMessageParts(
  row: ProjectionRowReader | undefined,
  reader: ProjectionPartReader | undefined,
  keepIntermediateAssistantText: boolean,
  hideProcessDetails: boolean,
  hoistAttachments?: boolean
) {
  const { openAgentToolFlow, openFile, previewInputFile, previewFile } = useMessageListActions('tool')
  const hoistFiles = !!(openFile || previewInputFile || previewFile)
  const isBackgroundPart = useBackgroundShellPartMatcher()
  const hasTaskList = !!openAgentToolFlow && !hideProcessDetails
  const tree = React.useSyncExternalStore(row?.subscribe ?? noSubscription, row?.getSnapshot ?? noLayout)
  const foldSubagents = useMemo(
    () =>
      foldLayout<SubagentOwnership>(
        ({ partId }) => collectPartSubagentOwnership(reader?.read(partId), partId),
        (left, right) => {
          if (left === EMPTY_SUBAGENT_OWNERSHIP) return right
          if (right === EMPTY_SUBAGENT_OWNERSHIP) return left
          return {
            spawnCallIds: concatNonEmpty(left.spawnCallIds, right.spawnCallIds),
            directIds: concatNonEmpty(left.directIds, right.directIds),
            taskEvents: concatNonEmpty(left.taskEvents, right.taskEvents)
          }
        },
        EMPTY_SUBAGENT_OWNERSHIP
      ),
    [reader]
  )
  const subagentIdsKey = useMemo(() => {
    if (!tree || !hasTaskList) return ''
    const ownership = foldSubagents(tree)
    const ids = new Set<string>(ownership.directIds)
    if (ownership.spawnCallIds.length && ownership.taskEvents.length) {
      const spawnCallIds = new Set(ownership.spawnCallIds)
      for (const event of ownership.taskEvents) {
        if (spawnCallIds.has(event.toolUseId)) ids.add(event.taskId)
      }
    }
    return [...ids].sort().join('\0')
  }, [foldSubagents, hasTaskList, tree])
  const ownSubagentIds = useMemo(() => new Set(subagentIdsKey ? subagentIdsKey.split('\0') : []), [subagentIdsKey])
  const project = useMemo(
    () =>
      projectAddressedLayout((partId) => {
        const part = reader?.read(partId)
        if (!part || hasPartParentToolCallId(part)) return { layout: EMPTY_LAYOUT }
        const entry: AddressedEntry = { key: partId, part }
        const source = isCitationSourcePart(part)
        if (hideProcessDetails && isProcessDetailPart(part)) {
          const process =
            part.type === 'reasoning' || isToolUIPart(part) || isCommentaryTextPart(part) ? 'process' : undefined
          return { layout: source ? { side: single(partId, entry) } : EMPTY_LAYOUT, first: process, last: process }
        }
        if (part.type === 'data-retry' || part.type === 'data-runtime-status') {
          return { layout: { side: single(partId, entry) } }
        }
        if (isHiddenPart(part))
          return {
            layout: source || part.type === 'data-agent-task-event' ? { side: single(partId, entry) } : EMPTY_LAYOUT
          }
        const cached = isToolUIPart(part) ? getCachedToolProjection(part, partId) : undefined
        const tool = cached?.renderItem
        const view = cached?.view
        if (hasTaskList && isSubagentToolCall(view)) return { layout: { side: single(partId, entry), visible: true } }
        if (hasTaskList && shouldAbsorbSubagentControlInStream(view, ownSubagentIds)) {
          return { layout: EMPTY_LAYOUT }
        }
        if (hoistAttachments && isHoistableFilePart(part, hoistFiles))
          return { layout: { side: single(partId, entry) } }
        const text = part.type === 'text' || part.type === 'reasoning'
        const blank = text && !part.text.trim() && !isSubstantiveAnswerPart(part)
        if (blank && part.state !== 'streaming') return { layout: { lastBody: partId } }
        const report = !!view && isReportArtifactsToolResponse(view)
        const role = classifyMessagePart(part, { keepIntermediateAssistantText })
        const isSubagentMsg = role === 'subagent-message'
        const isProcessCommentary = !hideProcessDetails && role === 'process' && part.type === 'text'
        const historyKind = getPartHistoryKind(part, report)
        const kind = hideProcessDetails && historyKind === 'process' ? 'content' : historyKind
        const visible = !blank && !report && visiblePart(part, partId)
        const result = layoutPart(
          entry,
          kind,
          !report && role === 'inline',
          tool,
          isSubagentMsg || isProcessCommentary,
          visible && kind !== 'barrier',
          isBackgroundPart
        )
        if (isAskUserQuestionPart(part) && isWaitingQuestion(tool)) result.waitingForInput = true
        if (
          source ||
          report ||
          (cached && getLocalWrittenFilePaths([part]).length > 0) ||
          (!isSubagentMsg && part.type === 'text' && (part.text.includes('[') || part.text.includes('【')))
        )
          result.side = single(partId, entry)
        result.status =
          cached || isSubagentMsg
            ? 'usingTools'
            : part.type === 'reasoning'
              ? 'thinking'
              : isResultPart(part) || text
                ? 'generating'
                : undefined
        if (blank) result.pending = single(partId, partId)
        else result.visible = visible
        const ellipsis = isEllipsisOnlyTextPart(part)
        if (ellipsis || blank)
          return {
            layout: result,
            beforeProcess: ellipsis && part.state !== 'streaming' ? { lastBody: partId } : undefined
          }
        const meaningful =
          part.type === 'reasoning' || isToolUIPart(part) || isSubagentMsg || isProcessCommentary
            ? 'process'
            : 'content'
        return { layout: result, first: meaningful, last: meaningful }
      }),
    [
      hasTaskList,
      hideProcessDetails,
      hoistAttachments,
      hoistFiles,
      keepIntermediateAssistantText,
      ownSubagentIds,
      reader,
      isBackgroundPart
    ]
  )
  const layout = tree && project(tree)
  const auxiliary = useMemo(() => collect(layout?.side), [layout?.side])
  const sideParts = useMemo(() => auxiliary.map((entry) => entry.part), [auxiliary])
  return { layout, auxiliary, sideParts }
}

const MessagePartsRenderer: React.FC<Props> = ({ message, hoistAttachments }) => {
  const messageParts = useMessageParts(message.id)
  const { isActiveTurnProcessing, isStreamLive } = useMessageListItemActivityState(message)
  const priorCitationParts = useMessagePriorCitationParts(message.id)
  const {
    collapseCompletedToolHistory,
    keepIntermediateAssistantText,
    keepLiveIntermediateAssistantText,
    presentation
  } = useMessageRenderConfig()
  const liveKeepIntermediateAssistantText = keepLiveIntermediateAssistantText ?? keepIntermediateAssistantText
  const hideProcessDetails = presentation === 'simplified'

  const reader = React.use(ProjectionPartContext)
  const layouts = React.use(ProjectionLayoutContext)
  const sourceRow =
    isActiveTurnProcessing && message.role === 'assistant'
      ? layouts?.row(message.sourceMessageId ?? message.id)
      : undefined
  const filteredPartIds = message.isFilteredSlice ? message.partIds : undefined
  const row = useMemo(
    () => (sourceRow && filteredPartIds ? filterProjectionRow(sourceRow, filteredPartIds) : sourceRow),
    [sourceRow, filteredPartIds]
  )
  const { layout, auxiliary, sideParts } = useAddressedMessageParts(
    row,
    reader,
    liveKeepIntermediateAssistantText,
    hideProcessDetails,
    hoistAttachments
  )
  const currentParts = useMemo(
    () =>
      !isActiveTurnProcessing && messageProjectionService.ownsRowParts(messageParts)
        ? messageProjectionService.readParts(messageParts)
        : messageParts,
    [isActiveTurnProcessing, messageParts]
  )
  return (
    <ProjectionPartContext value={isActiveTurnProcessing ? reader : undefined}>
      <MessagePartsRendererContent
        collapseCompletedToolHistory={collapseCompletedToolHistory}
        hideProcessDetails={hideProcessDetails}
        keepIntermediateAssistantText={keepIntermediateAssistantText}
        liveKeepIntermediateAssistantText={liveKeepIntermediateAssistantText}
        hoistAttachments={hoistAttachments}
        isActiveTurnProcessing={isActiveTurnProcessing}
        isStreamLive={isStreamLive}
        message={message}
        messageParts={layout ? sideParts : currentParts}
        liveLayout={layout}
        auxiliary={layout && auxiliary}
        priorCitationParts={priorCitationParts}
      />
    </ProjectionPartContext>
  )
}

export default React.memo(MessagePartsRenderer)
