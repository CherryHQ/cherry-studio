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
import { matchImportedToolText } from '@data/services/importedHistoryText'
import { spliceTextAtKey } from '@main/ai/contextBuild/toolOutputStore'
import { isPersistedToolOutput, PERSIST_HEAD_CHARS, PERSIST_TAIL_CHARS } from '@shared/ai/transport'
import type { CherryMessagePart } from '@shared/data/types/message'

import { inspectTurnBranchTx } from './threadOwnership'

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

/** Reuse product history only before this branch has submitted native input. */
export async function readSessionHistory(
  sessionId: string,
  beforeMessageId: string,
  contextId?: string,
  includeBoundary = false
): Promise<CherryMessagePart[] | undefined> {
  if (contextId && messages.hasContextModelInput(sessionId, contextId)) return
  const path = readAgentSessionPath(application.get('DbService').getDb(), sessionId, beforeMessageId)
  const before = path.findIndex((row) => row.id === beforeMessageId)
  if (before < 0) return
  const contextRow = contextId ? contexts.context(contextId) : undefined
  if (contextRow?.handoffStatus === 'delivered') return
  const hasPendingHandoff = contextRow?.handoffStatus === 'pending' && contextRow.handoffCutoffMessageId !== null
  const maxEnd = before + Number(includeBoundary)
  const cutoffIndex = hasPendingHandoff ? path.findIndex((row) => row.id === contextRow.handoffCutoffMessageId!) : -1
  const sliceEnd = cutoffIndex >= 0 ? Math.min(cutoffIndex + 1, maxEnd) : maxEnd
  let locallyHandled = false
  const boundary = path.findLastIndex(
    (row, index) => index < sliceEnd && row.data.parts?.some((part) => part.type === 'data-clear')
  )
  const prefix = path.slice(boundary + 1, sliceEnd).filter((row) => {
    if (row.role === 'user') locallyHandled = row.data.locallyHandled === true
    return !locallyHandled
  })
  if (
    prefix.some((row) => Boolean(row.contextId || row.inputContextId)) &&
    !(contextRow?.handoffStatus === 'pending' || contextRow?.projectionState?.referenceHistory)
  )
    return
  const history: string[] = []
  const files: CherryMessagePart[] = []
  for (const row of prefix) {
    if (
      row.status === 'pending' ||
      row.status === 'streaming' ||
      (row.deliveryStatus && row.deliveryStatus !== 'consumed')
    )
      continue
    if (row.role !== 'user' && row.role !== 'assistant') {
      if (row.role === 'system' && row.provenance) {
        const parts = row.data.parts?.filter((part) => part.type === 'text' && matchImportedToolText(part.text))
        if (parts?.length) history.push(JSON.stringify({ role: 'tool', status: row.status, parts }))
      }
      continue
    }
    const parts = (row.data.parts ?? []).map((part) => {
      if (part.type === 'file') files.push(part)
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
    history.push(JSON.stringify({ role: row.role, status: row.status, parts }))
  }
  if (!history.length) return
  return [
    {
      type: 'text',
      text: [
        'Previous conversation history (reference only; historical tool calls are already completed):',
        ...history,
        'End of previous conversation. Continue with the new user message below.'
      ].join('\n')
    },
    ...files
  ]
}

interface ExpectedHistoryContext {
  contextId?: string
  handoffStatus?: string | null
  handoffCutoffMessageId?: string | null
  referenceHistory?: boolean
}

function historyContextExpectation(row: AgentSessionContextRow): ExpectedHistoryContext {
  return {
    contextId: row.id,
    handoffStatus: row.handoffStatus,
    handoffCutoffMessageId: row.handoffCutoffMessageId,
    referenceHistory: row.projectionState?.referenceHistory === true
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
    handoffCutoffMessageId: cutoff,
    referenceHistory: true
  }
}

/**
 * History file parts for pre-send image-limit validation (#20030 follow-up).
 *
 * Mirrors `readSessionHistory` for the context the turn will replay under
 * (see `resolveExpectedHistoryContext`): native-owned branches return
 * `undefined` so callers fall back to fresh-send validation only, while a
 * pending-handoff/reference-history context replays its settled prefix and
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
    if (
      prefix.some((row) => Boolean(row.contextId || row.inputContextId)) &&
      expected.handoffStatus !== 'pending' &&
      !expected.referenceHistory
    )
      return undefined
    const files: CherryMessagePart[] = []
    for (const row of prefix) {
      if (
        (row.role !== 'user' && row.role !== 'assistant') ||
        row.status === 'pending' ||
        row.status === 'streaming' ||
        (row.deliveryStatus && row.deliveryStatus !== 'consumed')
      )
        continue
      for (const part of row.data.parts ?? []) {
        if (part.type === 'file') files.push(part)
      }
    }
    return files
  } catch {
    return undefined
  }
}
