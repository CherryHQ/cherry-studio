import { fileURLToPath } from 'node:url'

import { getToolName, isToolUIPart } from 'ai'

import { application } from '@application'
import type { ThreadContextUsage } from '@cherrystudio/agent-runtime'
import { computeHeadTailExcerpt } from '@cherrystudio/ai-core'
import { agentSessionContextService as contexts } from '@data/services/AgentSessionContextService'
import { hydrateAgentSessionMessageRowsTx, readStoredAgentSessionPath } from '@data/services/agentSessionMessageTree'
import { isReferenceHistoryRow } from '@data/services/agentSessionRunHistory'
import { matchImportedToolText } from '@data/services/importedHistoryText'
import { spliceTextAtKey } from '@main/ai/contextBuild/toolOutputStore'
import { resolveAgentContextWindow } from '@main/ai/runtime/agentContextWindow'
import { createTextTokenCounter } from '@main/ai/tokens/remoteTextCount'
import { isPersistedToolOutput, PERSIST_HEAD_CHARS, PERSIST_TAIL_CHARS } from '@shared/ai/transport'
import type { CherryMessagePart, FileUIPart } from '@shared/data/types/message'
import type { EndpointType, Model } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'
import { isScheduledRunReportPart, readCherryMeta, stripContextHandoffPart } from '@shared/data/types/uiParts'

import {
  DEFAULT_HANDOFF_MAX_TOKENS,
  estimateFilePartTokens,
  evaluateHandoffBudget,
  type HandoffBudgetDecision
} from './handoffBudget'
import type { HistoryDirective } from './sessionTransition'
import type { RuntimeKind } from './threadOwnership'

export { DEFAULT_HANDOFF_MAX_TOKENS }
const REASONING_HEAD_CHARS = 400
const REASONING_TAIL_CHARS = 600
const ERROR_TEXT_MAX_CHARS = 256
const MAX_HANDOFF_FILE_PARTS = 4
const MAX_HANDOFF_INLINE_DATA_URL_CHARS = 65_536
const MAX_MANIFEST_OMITTED_IDS = 50
const LAZY_HYDRATION_BATCH_SIZE = 24
const LAZY_HYDRATION_TAIL_CHUNK = 16
const BUDGET_OMITTED_MARKER = '[Earlier turns omitted due to handoff context budget]'
const MIDDLE_STEPS_OMITTED_MARKER = '[Middle steps omitted due to handoff context budget]'
const CONTENT_TRUNCATED_MARKER = '[Content truncated; middle omitted]'
const DELTA_HISTORY_HEADER =
  'Conversation updates handled by another agent since your last turn (reference only; historical tool calls are already completed):'
const FULL_HISTORY_HEADER =
  'Previous conversation history (reference only; historical tool calls are already completed):'

export interface ReadSessionHistoryTargetModel {
  readonly provider: Provider
  readonly model: Model
  /** Runtime-selected serving endpoint so token counting and fallback dialect match generation. */
  readonly endpointType?: EndpointType
}

export interface ReadSessionHistoryNativeUsage {
  readonly usedTokens?: number
  readonly contextWindow?: number
}

export interface HandoffOmissionManifest {
  readonly omittedTurnCount: number
  readonly firstOmittedMessageId: string
  readonly lastOmittedMessageId: string
  /** Most recent omitted product message IDs (newest last), capped for downstream readback ergonomics. */
  readonly omittedMessageIds: readonly string[]
}

export interface ReadSessionHistoryResult {
  readonly parts: CherryMessagePart[]
  readonly omissionManifest?: HandoffOmissionManifest
  readonly retainedFileTokens: number
}

export interface ReadSessionHistoryOptions {
  readonly afterMessageId?: string
  readonly maxTokens?: number
  /** Pre-resolved token budget from `evaluateHandoffBudget` (bypasses fallback budget computation). */
  readonly resolvedBudgetTokens?: number
  /** Full budget decision when evaluated upstream by the host admission gate. */
  readonly budgetDecision?: HandoffBudgetDecision
  /** Target provider and model for dynamic context-window capping and remote token counting. */
  readonly targetModel?: ReadSessionHistoryTargetModel
  /** Target runtime kind used when computing fresh static overhead fallback. */
  readonly runtimeKind?: RuntimeKind
  /** Set false to disable outbound provider token-count requests (e.g. local slash commands). */
  readonly allowRemoteCount?: boolean
  /** Confirmed runtime context usage snapshot for unified capacity budgeting. */
  readonly contextUsage?: ThreadContextUsage
  /** Lightweight native context usage fallback when full ThreadContextUsage is absent. */
  readonly nativeUsage?: ReadSessionHistoryNativeUsage
  /** Pre-estimated current-turn user input tokens deducted before serializing history. */
  readonly currentTurnInputTokens?: number
  /** Optional override for authoritative remote token counting (primarily for tests). */
  readonly remoteCountTokens?: (text: string, signal?: AbortSignal) => Promise<number | undefined>
}

interface HistoricalAttachmentRef {
  readonly filename?: string
  readonly path: string
}

type SerializedPart = Record<string, unknown>

interface SerializedHistoryEntry {
  readonly messageId?: string
  readonly role: string
  readonly status: string
  readonly parts: readonly SerializedPart[]
  readonly line: string
  readonly attachments: readonly HistoricalAttachmentRef[]
  readonly files: readonly FileUIPart[]
}

function formatExcerpt(
  { head, tail }: Pick<ReturnType<typeof computeHeadTailExcerpt>, 'head' | 'tail'>,
  marker: string
): string {
  return `${head}\n${marker}\n${tail}`
}

function formatToolExcerpt(excerpt: Pick<ReturnType<typeof computeHeadTailExcerpt>, 'head' | 'tail'>): string {
  return formatExcerpt(excerpt, '[Historical tool output truncated; middle omitted]')
}

function historyToolInput(input: unknown): unknown {
  const text = typeof input === 'string' ? input : JSON.stringify(input)
  if (text === undefined || text.length <= PERSIST_HEAD_CHARS + PERSIST_TAIL_CHARS) return input
  return formatExcerpt(
    computeHeadTailExcerpt(text, PERSIST_HEAD_CHARS, PERSIST_TAIL_CHARS),
    '[Historical tool input truncated; middle omitted]'
  )
}

function historyToolOutput(output: unknown): unknown {
  if (isPersistedToolOutput(output)) {
    const ref = output.$persistedToolOutput
    if (ref.shape !== 'entities') return formatToolExcerpt(ref)
    output = ref.blobRefs.reduce(
      (skeleton, blob) => spliceTextAtKey(skeleton, blob.key, formatToolExcerpt(blob)),
      ref.skeleton
    )
  }
  const text = typeof output === 'string' ? output : JSON.stringify(output)
  if (text === undefined || text.length <= PERSIST_HEAD_CHARS + PERSIST_TAIL_CHARS) return output
  return formatToolExcerpt(computeHeadTailExcerpt(text, PERSIST_HEAD_CHARS, PERSIST_TAIL_CHARS))
}

function historyReasoningText(text: string): string {
  if (text.length <= REASONING_HEAD_CHARS + REASONING_TAIL_CHARS) return text
  return formatExcerpt(
    computeHeadTailExcerpt(text, REASONING_HEAD_CHARS, REASONING_TAIL_CHARS),
    '[Historical reasoning truncated; middle omitted]'
  )
}

function resolveHistoricalFilePath(part: FileUIPart): string | undefined {
  const meta = readCherryMeta(part)
  if (meta?.remoteAttachment && part.url.startsWith('file://')) {
    try {
      return fileURLToPath(part.url)
    } catch {
      return undefined
    }
  }
  if (meta?.fileEntryId) {
    try {
      const physicalPath = application.get('FileManager').getPhysicalPath(meta.fileEntryId)
      if (typeof physicalPath === 'string' && physicalPath.length > 0) return physicalPath
    } catch {
      // Fall back to file:// URL when FileManager is unavailable in lightweight tests.
    }
  }
  if (part.url.startsWith('file://')) {
    try {
      return fileURLToPath(part.url)
    } catch {
      return undefined
    }
  }
  return undefined
}

function makeSerializedEntry(
  role: string,
  status: string,
  parts: readonly SerializedPart[],
  attachments: readonly HistoricalAttachmentRef[],
  files: readonly FileUIPart[] = [],
  messageId?: string
): SerializedHistoryEntry {
  return {
    ...(messageId !== undefined ? { messageId } : {}),
    role,
    status,
    parts,
    line: JSON.stringify({ role, status, parts }),
    attachments,
    files
  }
}

type StoredPathRow = ReturnType<typeof readStoredAgentSessionPath>[number]

const COMPACTION_SUMMARY_PREFIX = '[Compacted conversation summary]\n'

interface CompactionCheckpoint {
  readonly rowIndex: number
  readonly summary: string
  readonly firstKeptMessageId: string
}

function isCompactionCheckpointPart(
  part: CherryMessagePart
): part is Extract<CherryMessagePart, { type: 'data-compaction-anchor' }> {
  return (
    part.type === 'data-compaction-anchor' &&
    part.data.status === 'done' &&
    part.data.phase !== 'in-loop' &&
    typeof part.data.summary === 'string' &&
    part.data.summary.trim().length > 0 &&
    typeof part.data.firstKeptMessageId === 'string' &&
    part.data.firstKeptMessageId.trim().length > 0
  )
}

function findLatestCompactionCheckpoint(rows: readonly StoredPathRow[]): CompactionCheckpoint | undefined {
  for (let rowIndex = rows.length - 1; rowIndex >= 0; rowIndex -= 1) {
    const row = rows[rowIndex]
    if (row.role === 'system' && row.status !== 'success') continue
    if (row.role === 'assistant' && !isReferenceHistoryRow(row)) continue
    if (row.role !== 'system' && row.role !== 'assistant') continue
    const parts = row.data.parts ?? []
    for (let partIndex = parts.length - 1; partIndex >= 0; partIndex -= 1) {
      const part = parts[partIndex]
      if (isCompactionCheckpointPart(part)) {
        return {
          rowIndex,
          summary: part.data.summary!.trim(),
          firstKeptMessageId: part.data.firstKeptMessageId!.trim()
        }
      }
    }
  }
  return undefined
}

function isCandidateHistoryRow(row: StoredPathRow): boolean {
  if (row.role === 'user' || row.role === 'assistant') return isReferenceHistoryRow(row)
  if (row.role === 'system' && row.provenance) {
    return Boolean(row.data.parts?.some((part) => part.type === 'text' && matchImportedToolText(part.text)))
  }
  return false
}

function serializeHistoryRow(row: StoredPathRow): SerializedHistoryEntry | undefined {
  if (row.role !== 'user' && row.role !== 'assistant') {
    if (row.role === 'system' && row.provenance) {
      const parts = (row.data.parts ?? [])
        .filter(
          (part): part is Extract<CherryMessagePart, { type: 'text' }> =>
            part.type === 'text' && Boolean(matchImportedToolText(part.text))
        )
        .map((part) => ({ type: 'text', text: part.text }))
      if (parts.length > 0) return makeSerializedEntry('tool', row.status, parts, [], [], row.id)
    }
    return undefined
  }
  if (!isReferenceHistoryRow(row)) return undefined

  const attachments: HistoricalAttachmentRef[] = []
  const files: FileUIPart[] = []
  const parts: SerializedPart[] = []
  for (const part of stripContextHandoffPart(row.data.parts ?? [])) {
    if (part.type === 'text') {
      parts.push({ type: 'text', text: part.text })
      continue
    }
    if (part.type === 'reasoning') {
      parts.push({ type: 'reasoning', text: historyReasoningText(part.text) })
      continue
    }
    if (part.type === 'file') {
      const resolvedPath = resolveHistoricalFilePath(part)
      if (resolvedPath) attachments.push({ filename: part.filename, path: resolvedPath })
      // Keep managed/small historical file parts for native vision owners while blocking oversized inline base64 blobs.
      if (!(part.url.startsWith('data:') && part.url.length > MAX_HANDOFF_INLINE_DATA_URL_CHARS)) {
        files.push(part)
      }
      parts.push({
        type: 'file',
        ...(part.filename ? { filename: part.filename } : {}),
        mediaType: part.mediaType,
        ...(resolvedPath ? { path: resolvedPath } : {})
      })
      continue
    }
    if (isScheduledRunReportPart(part)) {
      parts.push({ type: 'text', text: part.data.report })
      continue
    }
    if (isToolUIPart(part)) {
      const errorText =
        part.state === 'output-error' && typeof part.errorText === 'string'
          ? part.errorText.slice(0, ERROR_TEXT_MAX_CHARS)
          : undefined
      parts.push({
        type: part.type,
        toolCallId: part.toolCallId,
        toolName: getToolName(part),
        state: part.state,
        input: historyToolInput(part.input),
        output: part.state === 'output-available' ? historyToolOutput(part.output) : undefined,
        ...(errorText !== undefined ? { errorText } : {})
      })
    }
  }
  return makeSerializedEntry(row.role, row.status, parts, attachments, files, row.id)
}

function compactToolPart(part: SerializedPart): SerializedPart {
  if (typeof part.toolCallId !== 'string') return part
  return {
    type: part.type,
    toolCallId: part.toolCallId,
    toolName: part.toolName,
    state: part.state
  }
}

function truncateTextToTokenBudget(
  text: string,
  role: string,
  status: string,
  maxTokens: number,
  countTokens: (value: string) => number,
  messageId?: string
): SerializedHistoryEntry | undefined {
  const build = (value: string) => makeSerializedEntry(role, status, [{ type: 'text', text: value }], [], [], messageId)
  const minEntry = build(CONTENT_TRUNCATED_MARKER)
  if (countTokens(minEntry.line) > maxTokens) return undefined

  let lo = 0
  let hi = text.length
  let best = minEntry
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1
    if (mid === 0) {
      lo = 1
      continue
    }
    const headChars = Math.max(1, Math.floor(mid * 0.35))
    const tailChars = Math.max(1, mid - headChars)
    const excerpt =
      mid >= text.length
        ? text
        : formatExcerpt(computeHeadTailExcerpt(text, headChars, tailChars), CONTENT_TRUNCATED_MARKER)
    const candidate = build(excerpt)
    if (countTokens(candidate.line) <= maxTokens) {
      best = candidate
      lo = mid + 1
    } else {
      hi = mid - 1
    }
  }
  return best
}

function extractEntryFallbackText(entry: SerializedHistoryEntry): string {
  const textParts = entry.parts
    .filter((part): part is { type: 'text'; text: string } => part.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text)
  if (textParts.length > 0) return textParts.join('\n')
  return JSON.stringify(entry.parts)
}

function truncateTextPartToFit(
  prefixParts: readonly SerializedPart[],
  text: string,
  entry: SerializedHistoryEntry,
  maxTokens: number,
  countTokens: (value: string) => number
): SerializedHistoryEntry | undefined {
  const build = (value: string) =>
    makeSerializedEntry(
      entry.role,
      entry.status,
      [...prefixParts, { type: 'text', text: value }],
      entry.attachments,
      entry.files,
      entry.messageId
    )
  const minEntry = build(CONTENT_TRUNCATED_MARKER)
  if (countTokens(minEntry.line) > maxTokens) return undefined

  let lo = 0
  let hi = text.length
  let best = minEntry
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1
    if (mid === 0) {
      lo = 1
      continue
    }
    const headChars = Math.max(1, Math.floor(mid * 0.35))
    const tailChars = Math.max(1, mid - headChars)
    const excerpt =
      mid >= text.length
        ? text
        : formatExcerpt(computeHeadTailExcerpt(text, headChars, tailChars), CONTENT_TRUNCATED_MARKER)
    const candidate = build(excerpt)
    if (countTokens(candidate.line) <= maxTokens) {
      best = candidate
      lo = mid + 1
    } else {
      hi = mid - 1
    }
  }
  return best
}

/**
 * Fit a single oversized entry into `maxTokens` by keeping its head and tail while omitting the
 * middle: first drop reasoning, then drop middle parts/steps (collapsing tool payloads if needed),
 * ensuring an oversized final answer is truncated into the tail rather than replaced by its
 * preamble, and finally head-tail truncating text so the newest turn is never silently dropped.
 */
function fitSingleEntryToBudget(
  entry: SerializedHistoryEntry,
  maxTokens: number,
  countTokens: (value: string) => number
): SerializedHistoryEntry | undefined {
  if (maxTokens <= 0) return undefined
  if (countTokens(entry.line) <= maxTokens) return entry

  const withoutReasoning = entry.parts.filter((part) => part.type !== 'reasoning')
  const baseParts = withoutReasoning.length > 0 ? withoutReasoning : entry.parts
  const step1 = makeSerializedEntry(
    entry.role,
    entry.status,
    baseParts,
    entry.attachments,
    entry.files,
    entry.messageId
  )
  if (countTokens(step1.line) <= maxTokens) return step1

  const markerPart: SerializedPart = { type: 'text', text: MIDDLE_STEPS_OMITTED_MARKER }
  for (const partsSource of [baseParts, baseParts.map(compactToolPart)]) {
    if (partsSource.length <= 1) continue
    const headPart = partsSource[0]
    const headOnly = makeSerializedEntry(entry.role, entry.status, [headPart, markerPart], [], [], entry.messageId)
    const keepHead = countTokens(headOnly.line) <= Math.floor(maxTokens * 0.45)
    const tailStart = keepHead ? 1 : 0
    const tailReversed: SerializedPart[] = []
    for (let i = partsSource.length - 1; i >= tailStart; i -= 1) {
      const candidateParts = [
        ...(keepHead ? [headPart] : []),
        markerPart,
        ...[...tailReversed, partsSource[i]].reverse()
      ]
      const candidate = makeSerializedEntry(
        entry.role,
        entry.status,
        candidateParts,
        entry.attachments,
        entry.files,
        entry.messageId
      )
      if (countTokens(candidate.line) > maxTokens) break
      tailReversed.push(partsSource[i])
    }
    if (tailReversed.length > 0) {
      const keptParts = [...(keepHead ? [headPart] : []), markerPart, ...tailReversed.reverse()]
      const candidate = makeSerializedEntry(
        entry.role,
        entry.status,
        keptParts,
        entry.attachments,
        entry.files,
        entry.messageId
      )
      if (countTokens(candidate.line) <= maxTokens) return candidate
    }
    // Never accept a preamble-only result when the final part (e.g. a long concluding report)
    // exceeded remaining space: reserve room for a head+tail excerpt of the final text part.
    const lastPart = partsSource[partsSource.length - 1]
    if (lastPart.type === 'text' && typeof lastPart.text === 'string') {
      const headBudget = keepHead ? maxTokens - countTokens(headOnly.line) : 0
      const withHead =
        keepHead && headBudget >= 96
          ? truncateTextPartToFit([headPart, markerPart], lastPart.text, entry, maxTokens, countTokens)
          : undefined
      if (withHead) return withHead
      const tailOnly = truncateTextPartToFit([markerPart], lastPart.text, entry, maxTokens, countTokens)
      if (tailOnly) return tailOnly
    }
  }

  return truncateTextToTokenBudget(
    extractEntryFallbackText(step1),
    entry.role,
    entry.status,
    maxTokens,
    countTokens,
    entry.messageId
  )
}

function formatAttachmentManifest(attachments: readonly HistoricalAttachmentRef[]): string | undefined {
  const seen = new Set<string>()
  const lines: string[] = []
  for (const item of attachments) {
    const key = `${item.filename ?? ''}\0${item.path}`
    if (seen.has(key)) continue
    seen.add(key)
    lines.push(item.filename ? `- ${JSON.stringify(item.filename)}: ${item.path}` : `- ${item.path}`)
  }
  if (lines.length === 0) return undefined
  return `Historical attached files (read them with your tools using these absolute paths if needed):\n${lines.join('\n')}`
}

function assembleHandoffText(
  header: string,
  bodyLines: readonly string[],
  attachments: readonly HistoricalAttachmentRef[],
  footer: string,
  includeAttachments: boolean
): string {
  const manifest = includeAttachments ? formatAttachmentManifest(attachments) : undefined
  return [header, ...bodyLines, ...(manifest ? [manifest] : []), footer].join('\n')
}

function boundHandoffFiles(
  files: readonly FileUIPart[],
  maxFileTokens?: number
): { files: FileUIPart[]; tokens: number } {
  const recent = files.length <= MAX_HANDOFF_FILE_PARTS ? [...files] : files.slice(-MAX_HANDOFF_FILE_PARTS)
  if (recent.length === 0) return { files: [], tokens: 0 }
  const costs = recent.map((file) => estimateFilePartTokens(file))
  let total = costs.reduce((sum, cost) => sum + cost, 0)
  if (maxFileTokens === undefined || total <= maxFileTokens) {
    return { files: recent, tokens: total }
  }
  // Drop oldest retained file parts first when tight budgets cannot hold all historical image tokens.
  let start = 0
  while (start < recent.length && total > maxFileTokens) {
    total -= costs[start]
    start += 1
  }
  return { files: recent.slice(start), tokens: total }
}

function buildOmissionManifest(
  entries: readonly SerializedHistoryEntry[],
  keptIndices: ReadonlySet<number>,
  unloadedMiddleIds: readonly string[],
  unloadedInsertIndex: number
): HandoffOmissionManifest | undefined {
  const omittedIds: string[] = []
  for (let i = 0; i < entries.length; i += 1) {
    if (i === unloadedInsertIndex) {
      omittedIds.push(...unloadedMiddleIds)
    }
    if (!keptIndices.has(i) && entries[i].messageId) {
      omittedIds.push(entries[i].messageId!)
    }
  }
  if (unloadedInsertIndex >= entries.length) {
    omittedIds.push(...unloadedMiddleIds)
  }
  if (omittedIds.length === 0) return undefined
  return {
    omittedTurnCount: omittedIds.length,
    firstOmittedMessageId: omittedIds[0],
    lastOmittedMessageId: omittedIds[omittedIds.length - 1],
    omittedMessageIds:
      omittedIds.length <= MAX_MANIFEST_OMITTED_IDS ? omittedIds : omittedIds.slice(-MAX_MANIFEST_OMITTED_IDS)
  }
}

function fitEntriesToBudget(
  entries: readonly SerializedHistoryEntry[],
  header: string,
  footer: string,
  tokenBudget: number,
  countTokens: (value: string) => number,
  preserveHead: boolean,
  unloadedMiddleIds: readonly string[],
  unloadedInsertIndex: number
): {
  text: string
  trimmed: boolean
  files: FileUIPart[]
  retainedFileTokens: number
  omissionManifest?: HandoffOmissionManifest
} {
  const hasUnloadedMiddle = unloadedMiddleIds.length > 0
  const maxFileTokens = Math.max(0, Math.floor(tokenBudget * 0.5))
  const fullAttachments = entries.flatMap((entry) => entry.attachments)
  const fullBoundedFiles = boundHandoffFiles(
    entries.flatMap((entry) => entry.files),
    maxFileTokens
  )
  if (!hasUnloadedMiddle) {
    const fullText = assembleHandoffText(
      header,
      entries.map((entry) => entry.line),
      fullAttachments,
      footer,
      true
    )
    if (countTokens(fullText) + fullBoundedFiles.tokens <= tokenBudget) {
      return {
        text: fullText,
        trimmed: false,
        files: fullBoundedFiles.files,
        retainedFileTokens: fullBoundedFiles.tokens
      }
    }
    // If text alone fits, bound historical files into the remaining room before trimming turns.
    const textTokens = countTokens(fullText)
    if (textTokens <= tokenBudget) {
      const fittedFiles = boundHandoffFiles(
        entries.flatMap((entry) => entry.files),
        Math.max(0, tokenBudget - textTokens)
      )
      return {
        text: fullText,
        trimmed: false,
        files: fittedFiles.files,
        retainedFileTokens: fittedFiles.tokens
      }
    }
  }

  const baseOverhead = countTokens([header, BUDGET_OMITTED_MARKER, footer].join('\n')) + 4
  let remaining = Math.max(0, tokenBudget - baseOverhead)

  const hasCompactedHead = entries[0]?.role === 'system' && entries[0]?.status === 'compacted'
  const headIdx = preserveHead ? (hasCompactedHead ? 0 : entries.findIndex((entry) => entry.role === 'user')) : -1
  let headEntry: SerializedHistoryEntry | undefined
  let tailStartBoundary = 0
  if (headIdx >= 0 && remaining > 0) {
    const headRatio = hasCompactedHead ? 0.4 : 0.25
    const headCap =
      entries.length === 1 ? remaining : Math.min(remaining, Math.max(128, Math.floor(remaining * headRatio)))
    const fittedHead = fitSingleEntryToBudget(entries[headIdx], headCap, countTokens)
    if (fittedHead) {
      const headCost = countTokens(fittedHead.line) + 1
      if (headCost <= remaining) {
        headEntry = fittedHead
        remaining -= headCost
        tailStartBoundary = headIdx + 1
      }
    }
  }

  const tailReversed: Array<{ index: number; entry: SerializedHistoryEntry }> = []
  for (let i = entries.length - 1; i >= tailStartBoundary; i -= 1) {
    const entry = entries[i]
    const cost = countTokens(entry.line) + 1
    if (cost > remaining) {
      // Never drop the newest turn (or the latest assistant reply directly before a short newest user turn)
      // just because one turn exceeded the remaining budget — omit its middle instead.
      const shouldShrinkIntoRemaining =
        tailReversed.length === 0 ||
        (tailReversed.length === 1 &&
          tailReversed[0].entry.role === 'user' &&
          entry.role === 'assistant' &&
          remaining >= 96)
      if (shouldShrinkIntoRemaining && remaining > 1) {
        const shrunk = fitSingleEntryToBudget(entry, remaining - 1, countTokens)
        if (shrunk) {
          tailReversed.push({ index: i, entry: shrunk })
          remaining = Math.max(0, remaining - (countTokens(shrunk.line) + 1))
        }
      }
      break
    }
    tailReversed.push({ index: i, entry })
    remaining -= cost
  }
  const tailPairs = tailReversed.reverse()

  const finalize = (
    text: string,
    keptPairs: readonly { index: number; entry: SerializedHistoryEntry }[],
    rawFiles: readonly FileUIPart[]
  ) => {
    const keptIndices = new Set<number>()
    if (headEntry && headIdx >= 0) keptIndices.add(headIdx)
    for (const pair of keptPairs) keptIndices.add(pair.index)
    const remainingForFiles = Math.max(0, tokenBudget - countTokens(text))
    const bounded = boundHandoffFiles(rawFiles, Math.min(maxFileTokens, remainingForFiles))
    return {
      text,
      trimmed: true,
      files: bounded.files,
      retainedFileTokens: bounded.tokens,
      omissionManifest: buildOmissionManifest(entries, keptIndices, unloadedMiddleIds, unloadedInsertIndex)
    }
  }

  const bodyLines: string[] = []
  const keptAttachments: HistoricalAttachmentRef[] = []
  const keptFiles: FileUIPart[] = []
  if (headEntry) {
    bodyLines.push(headEntry.line)
    keptAttachments.push(...headEntry.attachments)
    keptFiles.push(...headEntry.files)
  }
  bodyLines.push(BUDGET_OMITTED_MARKER)
  for (const { entry } of tailPairs) {
    bodyLines.push(entry.line)
    keptAttachments.push(...entry.attachments)
    keptFiles.push(...entry.files)
  }

  const withAttachments = assembleHandoffText(header, bodyLines, keptAttachments, footer, true)
  if (countTokens(withAttachments) <= tokenBudget) {
    return finalize(withAttachments, tailPairs, keptFiles)
  }
  const withoutAttachments = assembleHandoffText(header, bodyLines, keptAttachments, footer, false)
  if (countTokens(withoutAttachments) <= tokenBudget) {
    return finalize(withoutAttachments, tailPairs, keptFiles)
  }
  // Final safety guard: trim tail entries from oldest to newest until the exact assembled text fits.
  const trimmedTail = [...tailPairs]
  while (trimmedTail.length > 0) {
    trimmedTail.shift()
    const nextLines = [
      ...(headEntry ? [headEntry.line] : []),
      BUDGET_OMITTED_MARKER,
      ...trimmedTail.map((pair) => pair.entry.line)
    ]
    const candidate = assembleHandoffText(header, nextLines, [], footer, false)
    if (countTokens(candidate) <= tokenBudget) {
      const survivingFiles = [...(headEntry ? headEntry.files : []), ...trimmedTail.flatMap((pair) => pair.entry.files)]
      return finalize(candidate, trimmedTail, survivingFiles)
    }
  }
  const emptyKept = new Set<number>()
  return {
    text: assembleHandoffText(header, [BUDGET_OMITTED_MARKER], [], footer, false),
    trimmed: true,
    files: [],
    retainedFileTokens: 0,
    omissionManifest: buildOmissionManifest(entries, emptyKept, unloadedMiddleIds, unloadedInsertIndex)
  }
}

export function resolveHandoffTokenBudget(isDelta: boolean, options?: ReadSessionHistoryOptions): number {
  if (typeof options?.resolvedBudgetTokens === 'number' && Number.isFinite(options.resolvedBudgetTokens)) {
    return Math.max(0, Math.floor(options.resolvedBudgetTokens))
  }
  if (options?.budgetDecision) {
    const budget =
      isDelta && options.budgetDecision.mode === 'rollover-fresh'
        ? options.budgetDecision.existingThreadBudget
        : options.budgetDecision.tokenBudget
    return Math.max(0, Math.floor(budget))
  }
  const modelContextWindow = options?.targetModel ? resolveAgentContextWindow(options.targetModel.model) : undefined
  const decision = evaluateHandoffBudget({
    mode: isDelta ? 'delta' : 'fresh',
    modelContextWindow,
    maxTokensCap: options?.maxTokens ?? DEFAULT_HANDOFF_MAX_TOKENS,
    contextUsage: options?.contextUsage,
    nativeUsage: options?.nativeUsage,
    runtimeKind: options?.runtimeKind,
    currentTurnInputTokens: options?.currentTurnInputTokens
  })
  return isDelta && decision.mode === 'rollover-fresh' ? decision.existingThreadBudget : decision.tokenBudget
}

function hydrateAndSerializeCandidates(
  db: ReturnType<ReturnType<typeof application.get<'DbService'>>['getDb']>,
  candidates: readonly StoredPathRow[],
  tokenBudget: number,
  countTokens: (value: string) => number,
  preserveFirstUser: boolean
): { entries: SerializedHistoryEntry[]; unloadedMiddleIds: string[]; unloadedInsertIndex: number } {
  if (candidates.length <= LAZY_HYDRATION_BATCH_SIZE) {
    const hydrated = hydrateAgentSessionMessageRowsTx(db, [...candidates])
    const entries = hydrated
      .map(serializeHistoryRow)
      .filter((entry): entry is SerializedHistoryEntry => entry !== undefined)
    return { entries, unloadedMiddleIds: [], unloadedInsertIndex: 0 }
  }

  const headIndex = preserveFirstUser ? candidates.findIndex((row) => row.role === 'user') : -1
  let headEntry: SerializedHistoryEntry | undefined
  if (headIndex >= 0) {
    const [hydratedHead] = hydrateAgentSessionMessageRowsTx(db, [candidates[headIndex]])
    headEntry = serializeHistoryRow(hydratedHead)
  }

  const minTailIndex = headIndex >= 0 ? headIndex + 1 : 0
  const tailEntriesReversed: SerializedHistoryEntry[] = []
  let tailTokens = 0
  let cursor = candidates.length
  const targetStopTokens = Math.max(tokenBudget * 2, tokenBudget + 2_000)

  while (cursor > minTailIndex && tailTokens <= targetStopTokens) {
    const start = Math.max(minTailIndex, cursor - LAZY_HYDRATION_TAIL_CHUNK)
    const slice = candidates.slice(start, cursor)
    const hydrated = hydrateAgentSessionMessageRowsTx(db, slice)
    for (let i = hydrated.length - 1; i >= 0; i -= 1) {
      const entry = serializeHistoryRow(hydrated[i])
      if (!entry) continue
      tailEntriesReversed.push(entry)
      tailTokens += countTokens(entry.line) + 1
    }
    cursor = start
  }

  const unloadedMiddleIds = cursor > minTailIndex ? candidates.slice(minTailIndex, cursor).map((row) => row.id) : []
  const entries = [...(headEntry ? [headEntry] : []), ...tailEntriesReversed.reverse()]
  return { entries, unloadedMiddleIds, unloadedInsertIndex: headEntry ? 1 : 0 }
}

/** Pure serializer for a resolved history slice; callers own handoff eligibility decisions. */
async function serializeSessionHistory(
  sessionId: string,
  beforeMessageId: string,
  params: {
    includeBoundary?: boolean
    cutoffMessageId?: string
    afterMessageId?: string
    options?: Omit<ReadSessionHistoryOptions, 'afterMessageId'>
    rejectBoundPrefix?: boolean
  }
): Promise<ReadSessionHistoryResult | undefined> {
  const isDelta = params.afterMessageId !== undefined
  const db = application.get('DbService').getDb()
  const path = readStoredAgentSessionPath(db, sessionId, beforeMessageId)
  const before = path.findIndex((row) => row.id === beforeMessageId)
  if (before < 0) return

  const maxEnd = before + Number(params.includeBoundary === true)
  const cutoffIndex =
    !isDelta && params.cutoffMessageId !== undefined ? path.findIndex((row) => row.id === params.cutoffMessageId) : -1
  const sliceEnd = cutoffIndex >= 0 ? Math.min(cutoffIndex + 1, maxEnd) : maxEnd
  const boundary = path.findLastIndex(
    (row, index) => index < sliceEnd && row.data.parts?.some((part) => part.type === 'data-clear')
  )
  const afterIndex = isDelta ? path.findIndex((row) => row.id === params.afterMessageId) : -1
  if (isDelta && (afterIndex < 0 || afterIndex < boundary)) return

  let locallyHandled = false
  const prefix = path.slice(boundary + 1, sliceEnd).filter((row, index) => {
    if (row.role === 'user') locallyHandled = row.data.locallyHandled === true
    if (isDelta && boundary + 1 + index <= afterIndex) return false
    if (row.role === 'system' && row.data.parts?.some(isCompactionCheckpointPart)) return true
    return !locallyHandled
  })
  if (params.rejectBoundPrefix && prefix.some((row) => Boolean(row.contextId || row.inputContextId))) {
    return
  }

  const checkpoint = findLatestCompactionCheckpoint(prefix)
  const firstKeptIdx = checkpoint ? prefix.findIndex((row) => row.id === checkpoint.firstKeptMessageId) : -1
  let checkpointEntry: SerializedHistoryEntry | undefined
  let candidates: StoredPathRow[]
  if (checkpoint && firstKeptIdx >= 0 && firstKeptIdx <= checkpoint.rowIndex) {
    checkpointEntry = makeSerializedEntry(
      'system',
      'compacted',
      [{ type: 'text', text: `${COMPACTION_SUMMARY_PREFIX}${checkpoint.summary}` }],
      []
    )
    // Fold only rows strictly before the verified native cut point so unsummarized retained turns stay intact.
    candidates = prefix.slice(firstKeptIdx).filter(isCandidateHistoryRow)
  } else {
    candidates = prefix.filter(isCandidateHistoryRow)
  }
  if (!checkpointEntry && !candidates.length) return

  const tokenBudget = resolveHandoffTokenBudget(isDelta, params.options)
  if (tokenBudget <= 0) return

  const counter = await createTextTokenCounter({
    provider: params.options?.targetModel?.provider,
    model: params.options?.targetModel?.model,
    endpointType: params.options?.targetModel?.endpointType,
    allowRemoteCount: params.options?.allowRemoteCount,
    remoteCountTokens: params.options?.remoteCountTokens
  })

  const hydrated = candidates.length
    ? hydrateAndSerializeCandidates(db, candidates, tokenBudget, counter.localCount, !isDelta && !checkpointEntry)
    : { entries: [] as SerializedHistoryEntry[], unloadedMiddleIds: [] as string[], unloadedInsertIndex: 0 }
  const entries = checkpointEntry ? [checkpointEntry, ...hydrated.entries] : hydrated.entries
  const unloadedMiddleIds = hydrated.unloadedMiddleIds
  const unloadedInsertIndex = checkpointEntry ? hydrated.unloadedInsertIndex + 1 : hydrated.unloadedInsertIndex
  if (!entries.length) return

  const header = isDelta ? DELTA_HISTORY_HEADER : FULL_HISTORY_HEADER
  const footer = isDelta
    ? 'End of conversation updates. Continue with the new user message below.'
    : 'End of previous conversation. Continue with the new user message below.'

  const preserveHead = !isDelta || Boolean(checkpointEntry)
  let fitted = fitEntriesToBudget(
    entries,
    header,
    footer,
    tokenBudget,
    counter.localCount,
    preserveHead,
    unloadedMiddleIds,
    unloadedInsertIndex
  )
  const localTokens = counter.localCount(fitted.text)

  if (
    counter.remoteCount &&
    (fitted.trimmed || localTokens + fitted.retainedFileTokens > Math.floor(tokenBudget * 0.5))
  ) {
    const remoteTokens = await counter.remoteCount(fitted.text)
    if (remoteTokens !== undefined) {
      if (remoteTokens + fitted.retainedFileTokens > tokenBudget) {
        const scale = (remoteTokens / Math.max(1, localTokens)) * 1.03
        fitted = fitEntriesToBudget(
          entries,
          header,
          footer,
          tokenBudget,
          (text) => Math.ceil(counter.localCount(text) * scale),
          preserveHead,
          unloadedMiddleIds,
          unloadedInsertIndex
        )
      }
    } else if (
      counter.fallbackScale > 1 &&
      Math.ceil(localTokens * counter.fallbackScale) + fitted.retainedFileTokens > tokenBudget
    ) {
      fitted = fitEntriesToBudget(
        entries,
        header,
        footer,
        tokenBudget,
        (text) => Math.ceil(counter.localCount(text) * counter.fallbackScale),
        preserveHead,
        unloadedMiddleIds,
        unloadedInsertIndex
      )
    }
  } else if (
    !counter.remoteCount &&
    counter.fallbackScale > 1 &&
    Math.ceil(localTokens * counter.fallbackScale) + fitted.retainedFileTokens > tokenBudget
  ) {
    fitted = fitEntriesToBudget(
      entries,
      header,
      footer,
      tokenBudget,
      (text) => Math.ceil(counter.localCount(text) * counter.fallbackScale),
      preserveHead,
      unloadedMiddleIds,
      unloadedInsertIndex
    )
  }

  return {
    parts: [{ type: 'text', text: fitted.text }, ...fitted.files],
    ...(fitted.omissionManifest ? { omissionManifest: fitted.omissionManifest } : {}),
    retainedFileTokens: fitted.retainedFileTokens
  }
}

/** Reuse product history with structured omission metadata for downstream readback tools. */
export async function readSessionHistoryWithManifest(
  sessionId: string,
  beforeMessageId: string,
  contextId?: string,
  includeBoundary = false,
  options?: ReadSessionHistoryOptions
): Promise<ReadSessionHistoryResult | undefined> {
  if (options?.afterMessageId !== undefined) {
    return serializeSessionHistory(sessionId, beforeMessageId, {
      includeBoundary,
      afterMessageId: options.afterMessageId,
      options
    })
  }
  if (contextId !== undefined) {
    const contextRow = contexts.context(contextId)
    if (contextRow.handoffStatus !== 'pending' || contextRow.handoffCutoffMessageId === null) {
      return undefined
    }
    return serializeSessionHistory(sessionId, beforeMessageId, {
      includeBoundary,
      cutoffMessageId: contextRow.handoffCutoffMessageId,
      options
    })
  }
  return serializeSessionHistory(sessionId, beforeMessageId, {
    includeBoundary,
    options,
    rejectBoundPrefix: true
  })
}

/** Reuse product history before native input, or read a delta slice after `afterMessageId`. */
export async function readSessionHistory(
  sessionId: string,
  beforeMessageId: string,
  contextId?: string,
  includeBoundary = false,
  options?: ReadSessionHistoryOptions
): Promise<CherryMessagePart[] | undefined> {
  const result = await readSessionHistoryWithManifest(sessionId, beforeMessageId, contextId, includeBoundary, options)
  return result?.parts
}

/** Read history parts and omission metadata explicitly directed by the turn handover contract without re-gating. */
export async function readHistoryForDirectiveWithManifest(
  sessionId: string,
  beforeMessageId: string,
  directive: HistoryDirective,
  options?: Omit<ReadSessionHistoryOptions, 'afterMessageId' | 'maxTokens'>,
  includeBoundary = false
): Promise<ReadSessionHistoryResult | undefined> {
  if (directive.kind === 'none') return undefined
  if (directive.kind === 'delta') {
    return serializeSessionHistory(sessionId, beforeMessageId, {
      includeBoundary,
      afterMessageId: directive.afterMessageId,
      options: { ...options, maxTokens: directive.maxTokens }
    })
  }
  return serializeSessionHistory(sessionId, beforeMessageId, {
    includeBoundary,
    cutoffMessageId: directive.cutoffMessageId,
    options: { ...options, maxTokens: directive.maxTokens }
  })
}

/** Read history parts explicitly directed by the turn handover contract without re-gating on context state. */
export async function readHistoryForDirective(
  sessionId: string,
  beforeMessageId: string,
  directive: HistoryDirective,
  options?: Omit<ReadSessionHistoryOptions, 'afterMessageId' | 'maxTokens'>,
  includeBoundary = false
): Promise<CherryMessagePart[] | undefined> {
  if (directive.kind === 'none') return undefined
  const result = await readHistoryForDirectiveWithManifest(
    sessionId,
    beforeMessageId,
    directive,
    options,
    includeBoundary
  )
  return result?.parts
}
