import { getToolName, isToolUIPart } from 'ai'
import { and, eq } from 'drizzle-orm'

import { application } from '@application'
import { computeHeadTailExcerpt } from '@cherrystudio/ai-core'
import type { AgentSessionContextRow } from '@data/db/schemas/agentSessionContext'
import { agentSessionMessageTable } from '@data/db/schemas/agentSessionMessage'
import type { DbOrTx } from '@data/db/types'
import { agentSessionContextService as contexts } from '@data/services/AgentSessionContextService'
import { agentSessionMessageService as messages } from '@data/services/AgentSessionMessageService'
import { readAgentSessionPath } from '@data/services/agentSessionMessageTree'
import { isReferenceHistoryRow } from '@data/services/agentSessionRunHistory'
import { matchImportedToolText } from '@data/services/importedHistoryText'
import { spliceTextAtKey } from '@main/ai/contextBuild/toolOutputStore'
import { isPersistedToolOutput, PERSIST_HEAD_CHARS, PERSIST_TAIL_CHARS } from '@shared/ai/transport'
import type { CherryMessagePart } from '@shared/data/types/message'
import { stripContextHandoffPart } from '@shared/data/types/uiParts'

import type { HistoryDirective } from './sessionTransition'
import { inspectTurnBranchTx } from './threadOwnership'

export const DEFAULT_HANDOFF_MAX_TOKENS = 16_000
const CHARS_PER_TOKEN = 4
const BUDGET_OMITTED_MARKER = '[Earlier turns omitted due to handoff context budget]'
const DELTA_HISTORY_HEADER =
  'Conversation updates handled by another agent since your last turn (reference only; historical tool calls are already completed):'
const FULL_HISTORY_HEADER =
  'Previous conversation history (reference only; historical tool calls are already completed):'
const MODEL_HISTORY_EXCLUDED_PART_TYPES = new Set(['data-error', 'data-agent-session-fork'])

export interface ReadSessionHistoryOptions {
  readonly afterMessageId?: string
  readonly maxTokens?: number
}

interface SerializedHistoryEntry {
  readonly role: string
  readonly line: string
  readonly files: CherryMessagePart[]
}

function formatToolExcerpt({ head, tail }: Pick<ReturnType<typeof computeHeadTailExcerpt>, 'head' | 'tail'>) {
  return `${head}\n[Historical tool output truncated; middle omitted]\n${tail}`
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

function fitEntriesToBudget(
  entries: readonly SerializedHistoryEntry[],
  header: string,
  footer: string,
  charBudget: number,
  preserveFirstUser: boolean
): { lines: string[]; files: CherryMessagePart[] } {
  const fullLines = entries.map((entry) => entry.line)
  if ([header, ...fullLines, footer].join('\n').length <= charBudget) {
    return {
      lines: [header, ...fullLines, footer],
      files: entries.flatMap((entry) => entry.files)
    }
  }

  const baseOverhead = header.length + 1 + BUDGET_OMITTED_MARKER.length + 1 + footer.length
  let remaining = charBudget - baseOverhead

  const firstUserIdx = preserveFirstUser ? entries.findIndex((entry) => entry.role === 'user') : -1
  let headEntry: SerializedHistoryEntry | undefined
  let tailStartBoundary = 0
  if (firstUserIdx >= 0 && entries[firstUserIdx].line.length + 1 <= remaining) {
    headEntry = entries[firstUserIdx]
    remaining -= headEntry.line.length + 1
    tailStartBoundary = firstUserIdx + 1
  }

  const tailReversed: SerializedHistoryEntry[] = []
  for (let i = entries.length - 1; i >= tailStartBoundary; i -= 1) {
    const entry = entries[i]
    const cost = (tailReversed.length > 0 ? 1 : 0) + entry.line.length
    if (cost > remaining) break
    tailReversed.push(entry)
    remaining -= cost
  }
  const tailEntries = tailReversed.reverse()

  const lines: string[] = [header]
  const files: CherryMessagePart[] = []
  if (headEntry) {
    lines.push(headEntry.line)
    files.push(...headEntry.files)
  }
  lines.push(BUDGET_OMITTED_MARKER)
  for (const entry of tailEntries) {
    lines.push(entry.line)
    files.push(...entry.files)
  }
  lines.push(footer)
  return { lines, files }
}

/** Reuse product history before native input, or read a delta slice after `afterMessageId`. */
export async function readSessionHistory(
  sessionId: string,
  beforeMessageId: string,
  contextId?: string,
  includeBoundary = false,
  options?: ReadSessionHistoryOptions
): Promise<CherryMessagePart[] | undefined> {
  const isDelta = options?.afterMessageId !== undefined
  if (!isDelta && contextId && messages.hasContextModelInput(sessionId, contextId)) return
  const path = readAgentSessionPath(application.get('DbService').getDb(), sessionId, beforeMessageId)
  const before = path.findIndex((row) => row.id === beforeMessageId)
  if (before < 0) return
  const contextRow = contextId ? contexts.context(contextId) : undefined
  if (!isDelta && contextRow?.handoffStatus === 'delivered') return
  const hasPendingHandoff =
    !isDelta && contextRow?.handoffStatus === 'pending' && contextRow.handoffCutoffMessageId !== null
  const maxEnd = before + Number(includeBoundary)
  const cutoffIndex = hasPendingHandoff ? path.findIndex((row) => row.id === contextRow.handoffCutoffMessageId!) : -1
  const sliceEnd = cutoffIndex >= 0 ? Math.min(cutoffIndex + 1, maxEnd) : maxEnd
  const boundary = path.findLastIndex(
    (row, index) => index < sliceEnd && row.data.parts?.some((part) => part.type === 'data-clear')
  )
  const afterIndex = isDelta ? path.findIndex((row) => row.id === options.afterMessageId) : -1
  if (isDelta && (afterIndex < 0 || afterIndex < boundary)) return

  let locallyHandled = false
  const prefix = path.slice(boundary + 1, sliceEnd).filter((row, index) => {
    if (row.role === 'user') locallyHandled = row.data.locallyHandled === true
    if (isDelta && boundary + 1 + index <= afterIndex) return false
    return !locallyHandled
  })
  if (!isDelta && prefix.some((row) => Boolean(row.contextId || row.inputContextId)) && !hasPendingHandoff) {
    return
  }

  const entries: SerializedHistoryEntry[] = []
  for (const row of prefix) {
    if (row.role !== 'user' && row.role !== 'assistant') {
      if (row.role === 'system' && row.provenance) {
        const parts = row.data.parts?.filter((part) => part.type === 'text' && matchImportedToolText(part.text))
        if (parts?.length) {
          entries.push({
            role: 'tool',
            line: JSON.stringify({ role: 'tool', status: row.status, parts }),
            files: []
          })
        }
      }
      continue
    }
    if (!isReferenceHistoryRow(row)) continue
    const rowFiles: CherryMessagePart[] = []
    const parts = stripContextHandoffPart(row.data.parts ?? [])
      .filter((part) => !MODEL_HISTORY_EXCLUDED_PART_TYPES.has(part.type))
      .map((part) => {
        if (part.type === 'file') rowFiles.push(part)
        if (!isToolUIPart(part)) return part
        return {
          type: part.type,
          toolCallId: part.toolCallId,
          toolName: getToolName(part),
          state: part.state,
          input: part.input,
          output: part.state === 'output-available' ? historyToolOutput(part.output) : undefined,
          errorText: part.state === 'output-error' ? part.errorText.slice(0, 256) : undefined
        }
      })
    entries.push({
      role: row.role,
      line: JSON.stringify({ role: row.role, status: row.status, parts }),
      files: rowFiles
    })
  }
  if (!entries.length) return

  const header = isDelta ? DELTA_HISTORY_HEADER : FULL_HISTORY_HEADER
  const footer = isDelta
    ? 'End of conversation updates. Continue with the new user message below.'
    : 'End of previous conversation. Continue with the new user message below.'
  const maxTokens = options?.maxTokens ?? DEFAULT_HANDOFF_MAX_TOKENS
  const { lines, files } = fitEntriesToBudget(
    entries,
    header,
    footer,
    Math.max(0, maxTokens * CHARS_PER_TOKEN),
    !isDelta
  )
  return [{ type: 'text', text: lines.join('\n') }, ...files]
}

/** Read history parts explicitly directed by the turn handover contract. */
export async function readHistoryForDirective(
  sessionId: string,
  beforeMessageId: string,
  directive: HistoryDirective,
  contextId?: string
): Promise<CherryMessagePart[] | undefined> {
  if (directive.kind === 'none') return undefined
  if (directive.kind === 'delta') {
    return readSessionHistory(sessionId, beforeMessageId, contextId, false, {
      afterMessageId: directive.afterMessageId,
      maxTokens: directive.maxTokens
    })
  }
  return readSessionHistory(sessionId, beforeMessageId, contextId, false, { maxTokens: directive.maxTokens })
}

interface ExpectedHistoryContext {
  contextId?: string
  handoffStatus?: string | null
  handoffCutoffMessageId?: string | null
}

function historyContextExpectation(row: AgentSessionContextRow): ExpectedHistoryContext {
  return {
    contextId: row.id,
    handoffStatus: row.handoffStatus,
    handoffCutoffMessageId: row.handoffCutoffMessageId
  }
}

function hasContextModelInputOnDb(db: DbOrTx, sessionId: string, contextId: string): boolean {
  const rows = db
    .select({ data: agentSessionMessageTable.data })
    .from(agentSessionMessageTable)
    .where(
      and(eq(agentSessionMessageTable.sessionId, sessionId), eq(agentSessionMessageTable.inputContextId, contextId))
    )
    .all()
  return rows.some((row) => (row.data as { locallyHandled?: unknown } | null)?.locallyHandled !== true)
}

/**
 * The context `readSessionHistory` will replay under at admission. An explicit
 * `contextId` (edit transactions reserve the branch context up front) is used
 * as-is. Otherwise the branch the new turn will open on is inspected the same
 * way `prepareDurableBranch`/`prepareClaudeBranch` do at connect time: a
 * reusable context for this runtime (a Claude config-dir switch is predicted
 * as reuse, so that narrower case still relies on `admitTurn`) or a fresh context whose
 * pending-handoff cutoff is the settled head. Without either hint, no context
 * is assumed and marker rows suppress replay, matching a context-less replay.
 */
function resolveExpectedHistoryContext(
  db: DbOrTx,
  sessionId: string,
  parentMessageId: string,
  opts?: { contextId?: string; runtimeKind?: string }
): ExpectedHistoryContext {
  if (opts?.contextId) return historyContextExpectation(contexts.contextTx(db, opts.contextId))
  const kind = opts?.runtimeKind
  if (kind !== 'claude-code' && kind !== 'pi-durable') return {}
  const view = inspectTurnBranchTx(db, sessionId, parentMessageId, kind)
  const existing = view.branchContext?.row
  if (existing && existing.status !== 'reclaimable' && existing.runtimeKind === kind)
    return historyContextExpectation(existing)
  const cutoff = view.hasVisibleHistory ? view.settledHead : null
  return {
    handoffStatus: cutoff ? 'pending' : 'none',
    handoffCutoffMessageId: cutoff
  }
}

/**
 * History file parts for pre-send image-limit validation (#20030 follow-up).
 *
 * Mirrors `readSessionHistory` for the context the turn will replay under
 * (see `resolveExpectedHistoryContext`): native-owned branches return
 * `undefined` so callers fall back to fresh-send validation only, while a
 * pending-handoff context replays its settled prefix and
 * those files count. The prefix stops at the expected handoff cutoff and
 * after the last `data-clear` boundary, like production replay. Fail-open
 * (`undefined`) on any read failure so a history lookup can never block an
 * otherwise valid send.
 */
export function readHistoryFilePartsForImageLimit(
  db: DbOrTx,
  sessionId: string,
  parentMessageId: string,
  opts?: { contextId?: string; runtimeKind?: string }
): CherryMessagePart[] | undefined {
  try {
    const path = readAgentSessionPath(db, sessionId, parentMessageId)
    if (!path.length) return []
    // Prediction failures degrade to the context-less legacy rules instead of
    // discarding the history files the path read already returned.
    let expected: ExpectedHistoryContext = {}
    try {
      expected = resolveExpectedHistoryContext(db, sessionId, parentMessageId, opts)
    } catch {
      expected = {}
    }
    let hasNativeInput = false
    try {
      hasNativeInput = expected.contextId ? hasContextModelInputOnDb(db, sessionId, expected.contextId) : false
    } catch {
      hasNativeInput = false
    }
    if (hasNativeInput) return undefined
    if (expected.handoffStatus === 'delivered') return undefined
    const cutoffIndex =
      expected.handoffStatus === 'pending' && expected.handoffCutoffMessageId
        ? path.findIndex((row) => row.id === expected.handoffCutoffMessageId)
        : -1
    const sliceEnd = cutoffIndex >= 0 ? cutoffIndex + 1 : path.length
    const boundary = path.findLastIndex(
      (row, index) => index < sliceEnd && row.data.parts?.some((part) => part.type === 'data-clear')
    )
    let locallyHandled = false
    const prefix = path.slice(boundary + 1, sliceEnd).filter((row) => {
      if (row.role === 'user') locallyHandled = (row.data as { locallyHandled?: unknown }).locallyHandled === true
      return !locallyHandled
    })
    if (prefix.some((row) => Boolean(row.contextId || row.inputContextId)) && expected.handoffStatus !== 'pending')
      return undefined
    const files: CherryMessagePart[] = []
    for (const row of prefix) {
      if (!isReferenceHistoryRow(row)) continue
      for (const part of row.data.parts ?? []) {
        if (part.type === 'file') files.push(part)
      }
    }
    return files
  } catch {
    return undefined
  }
}
