import { isToolUIPart } from 'ai'
import { and, eq, ne, notExists, sql, isNull } from 'drizzle-orm'

import { application } from '@application'
import { agentSessionTable as sessions } from '@data/db/schemas/agentSession'
import { agentSessionContextTable as contexts } from '@data/db/schemas/agentSessionContext'
import { agentSessionMessageTable as messages } from '@data/db/schemas/agentSessionMessage'
import type { AssistantWorkRow } from '@data/db/schemas/personalAssistant'
import type { DbOrTx } from '@data/db/types'
import { projectMessagePartForRenderer } from '@main/utils/messageOutputProjection'
import { buildAgentSessionTopicId } from '@shared/ai/agentSessionTopic'
import { isDeferredToolOutput, toolResultValue, type DeferredToolResultRef } from '@shared/ai/transport'
import { DataApiErrorFactory, isDataApiError } from '@shared/data/api/errors'
import type { WorkCardData, WorkProcess, WorkProcessQuery } from '@shared/data/api/schemas/personalAssistant'
import type { CherryMessagePart, CherryUIMessage } from '@shared/data/types/message'

import { readChildPage } from './agentSessionChildArchive'
import { agentSessionMessageService } from './AgentSessionMessageService'
import { attachAgentSessionMessagePartsTx } from './agentSessionMessageTree'
import { currentChildWorkTx, readAssignmentTx } from './assistantAssignments'
import { declarationsTx } from './assistantDeclarations'
import { assistantPublicationService as publications } from './AssistantPublicationService'
import { assistantWorkService as works } from './AssistantWorkService'
import { personalAssistantService as pa } from './PersonalAssistantService'
import { parseWorkProcessTopic, workProcessTopic } from './workProcessTopic'

type WorkRun = {
  work: AssistantWorkRow
  title: string
  status: WorkCardData['status']
  messageId?: string
  active?: boolean
  contextId?: string | null
}

function isWorkProcessPart(part: CherryMessagePart): boolean {
  return isToolUIPart(part) || part.type === 'data-agent-task-event' || part.type === 'data-agent-plan'
}

function unavailable(): never {
  throw DataApiErrorFactory.notFound('Work revision')
}

function workerRunTx(tx: DbOrTx, work: AssistantWorkRow, card: WorkCardData): WorkRun {
  const { sessionId, ownerSessionId, deliveryId, parentDeliveryId } = work
  const owner = pa.getCoordinatorBindingTx(tx, ownerSessionId)
  const request = works.verifyTx(tx, work, ownerSessionId, sessionId)
  if (!owner || owner.agentId !== request.envelope.sender.agentId) unavailable()
  if (parentDeliveryId) {
    const source = pa.readCoordinatorReceipt(ownerSessionId, work.sourceId, tx)
    if (
      !source ||
      (source.requestId !== parentDeliveryId &&
        works.byDeliveryTx(tx, source.requestId)?.parentDeliveryId !== parentDeliveryId)
    )
      unavailable()
  } else if (owner.workspaceId && !pa.isProjectUserInputTx(tx, owner, work.sourceId)) unavailable()

  const run = { work, title: card.title, status: card.status }
  const { replyId } = request
  if (!request.status) unavailable()
  if (!replyId || request.status === 'accepted') return run
  const active = request.status === 'delivering'
  if (active || request.status === 'consumed') {
    const claim = tx
      .select({ turnRef: messages.deliveryTurnRef, receipt: messages.delivery })
      .from(messages)
      .where(
        active
          ? eq(messages.id, deliveryId)
          : and(eq(messages.sessionId, ownerSessionId), eq(messages.deliveryInReplyTo, deliveryId))
      )
      .get()
    if ((active ? claim?.turnRef : claim?.receipt?.sourceMessageId) !== replyId) unavailable()
  }
  // A session can be reused. Only a claimed assistant reply owned by this one input can expose its tools.
  const otherInputs = tx
    .select({ id: messages.id })
    .from(messages)
    .where(and(eq(messages.sessionId, sessionId), eq(messages.replyId, replyId), ne(messages.id, deliveryId)))
  const reply = tx
    .select({ id: messages.id, contextId: messages.contextId })
    .from(messages)
    .where(
      and(
        eq(messages.sessionId, sessionId),
        eq(messages.id, replyId),
        eq(messages.role, 'assistant'),
        sql`${messages.data} ->> '$.coordinatedWork' = 1`,
        notExists(otherInputs)
      )
    )
    .get()
  if (!reply) unavailable()
  return { ...run, active, messageId: reply.id, contextId: reply.contextId }
}

function resolveWorkRunsTx(tx: DbOrTx, ref: string, query: WorkProcessQuery) {
  const card = publications.work(ref, query.workspaceId, tx)
  const root = works.currentTx(tx, ref)
  if (!root || card.blocker === 'unavailable' || card.revision !== query.expectedRevision) unavailable()
  // Project coordinator replies can serve several unrelated assignments in a single turn.
  const runs = readAssignmentTx(tx, root.deliveryId)
    ? currentChildWorkTx(tx, root.deliveryId).flatMap((work) => {
        try {
          return [workerRunTx(tx, work, publications.work(work.workRef, root.workspaceId, tx))]
        } catch (error) {
          if (!isDataApiError(error)) throw error
          return []
        }
      })
    : [workerRunTx(tx, root, card)]
  const selected = runs.filter(({ work }) => query.workerRef === undefined || query.workerRef === work.workRef)
  if (query.workerRef !== undefined && !selected.length) unavailable()
  // Deferred reads only need the verified run. A later user input can explicitly publish this revision.
  return {
    runs: selected,
    get delivered() {
      return (
        !root.parentDeliveryId &&
        declarationsTx(tx, root.ownerSessionId).some(
          (row) =>
            row.kind !== 'progress' &&
            (row.members
              ? row.members.includes(root.deliveryId)
              : row.workRef === root.workRef && row.revision === root.revision)
        )
      )
    }
  }
}

function processMessagesTx(tx: DbOrTx, messageId: string, topicId: string, live?: CherryUIMessage): CherryUIMessage[] {
  const body =
    live?.role === 'assistant' && live.id === messageId && live.partIds?.length === live.parts.length
      ? { data: live, partIds: live.partIds }
      : attachAgentSessionMessagePartsTx(tx, [{ id: messageId, data: {} }], true)[0]
  const parts: CherryMessagePart[] = []
  const partIds: string[] = []
  for (const [i, part] of body.data.parts.entries()) {
    if (!isWorkProcessPart(part)) continue
    const id = body.partIds![i]
    parts.push(projectMessagePartForRenderer(part, topicId, messageId, undefined, id))
    partIds.push(id)
  }
  return parts.length
    ? [{ id: messageId, role: 'assistant', ...(live && { metadata: { status: 'pending' as const } }), parts, partIds }]
    : []
}

function liveReply(run: WorkRun) {
  if (run.active && run.messageId) {
    const reply = application
      .getExisting('AgentSessionRuntimeService')
      ?.readWorkActivity?.(run.work.sessionId, run.messageId)
    if (reply && reply.id === run.messageId && reply.role === 'assistant') return reply
  }
  return undefined
}

// A child belongs to its native parent context. The flattened owner session alone can span several branches.
function childArchiveTx(tx: DbOrTx, run: WorkRun, path: string[]) {
  const live = liveReply(run)
  const input = tx
    .select({ contextId: messages.inputContextId })
    .from(messages)
    .where(and(eq(messages.sessionId, run.work.sessionId), eq(messages.id, run.work.deliveryId)))
    .get()
  const rootContext = run.contextId ?? live?.contextId ?? input?.contextId
  if (input?.contextId && input.contextId !== rootContext) unavailable()
  if (!rootContext || !run.messageId) unavailable()
  let parent = { sessionId: run.work.sessionId, id: rootContext, canSubmit: false }
  for (const [depth, toolCallId] of path.entries()) {
    const calls = agentSessionMessageService.findStoredToolOwnersTx(tx, parent.sessionId, toolCallId)
    const activeSpawn = depth === 0 && live?.parts.some((part) => isToolUIPart(part) && part.toolCallId === toolCallId)
    if (
      calls.length > 1 ||
      (depth === 0 && calls.length && calls[0].messageId !== run.messageId) ||
      (!calls.length && !activeSpawn)
    )
      unavailable()
    const rows = tx
      .select({ id: contexts.id, sessionId: contexts.sessionId })
      .from(contexts)
      .innerJoin(sessions, eq(sessions.id, contexts.sessionId))
      .where(
        and(
          eq(contexts.parentContextId, parent.id),
          eq(contexts.spawnToolCallId, toolCallId),
          eq(sessions.ownerSessionId, run.work.sessionId),
          eq(sessions.type, 'background'),
          isNull(sessions.deletedAt)
        )
      )
      .limit(2)
      .all()
    if (rows.length !== 1) unavailable()
    parent = { ...rows[0], canSubmit: false }
  }
  return parent
}

function childTools(row: CherryUIMessage): CherryUIMessage[] {
  if (row.role !== 'assistant') return []
  const parts = row.parts.filter(isWorkProcessPart)
  const partIds = row.partIds?.filter((_, index) => isWorkProcessPart(row.parts[index]))
  return parts.length
    ? [
        {
          id: row.id,
          role: 'assistant',
          parts,
          partIds,
          ...(row.metadata?.status && { metadata: { status: row.metadata.status } })
        }
      ]
    : []
}

export function readWorkProcess(ref: string, query: WorkProcessQuery): WorkProcess {
  const tx = application.get('DbService').getDb()
  const { delivered, runs } = resolveWorkRunsTx(tx, ref, query)
  let olderCursor: string | undefined
  const visible = runs.map((run) => {
    const { work, title, status, messageId } = run
    const topicId = workProcessTopic(ref, query, work.workRef)
    const base = { workRef: work.workRef, revision: work.revision, title, status, topicId }
    if (query.childPath) {
      const page = readChildPage(childArchiveTx(tx, run, query.childPath), query.before, topicId)
      olderCursor = page.olderCursor
      return { ...base, messages: page.messages.flatMap(childTools) }
    }
    return { ...base, messages: messageId ? processMessagesTx(tx, messageId, topicId, liveReply(run)) : [] }
  })
  return { delivered, runs: visible, ...(olderCursor && { olderCursor }) }
}

// Recheck the assignment even for a cached preview URL or a later page of a large result.
export function resolveWorkTool(ref: DeferredToolResultRef) {
  const scope = parseWorkProcessTopic(ref.topicId)
  if (!scope || (scope.query.workerRef && scope.query.workerRef !== scope.worker)) return
  try {
    const tx = application.get('DbService').getDb()
    const { runs } = resolveWorkRunsTx(tx, scope.ref, scope.query)
    const run = runs.find(({ work }) => work.workRef === scope.worker)
    if (!run?.messageId) return
    const { childPath } = scope.query
    const sessionId = childPath ? childArchiveTx(tx, run, childPath).sessionId : run.work.sessionId
    const topicId = buildAgentSessionTopicId(sessionId)
    if (!childPath) {
      if (ref.messageId !== run.messageId) return
      const live = liveReply(run)
      const item = live?.parts.find(
        (part, index) =>
          isToolUIPart(part) &&
          part.toolCallId === ref.toolCallId &&
          (!ref.partId || live.partIds?.[index] === ref.partId)
      )
      if (item && isToolUIPart(item) && (item.state === 'output-available' || item.state === 'output-error')) {
        const output = toolResultValue(item)
        if (!isDeferredToolOutput(output))
          return { topicId, messageId: run.messageId, live: { found: true as const, output } }
      }
    }
    const messageId = ref.partId
      ? agentSessionMessageService.resolveToolResultMessageId(sessionId, ref.partId, ref.toolCallId)
      : ref.messageId
    if (!messageId || (!childPath && messageId !== run.messageId)) return
    if (
      childPath &&
      !tx
        .select({ id: messages.id })
        .from(messages)
        .where(and(eq(messages.id, messageId), eq(messages.sessionId, sessionId), eq(messages.role, 'assistant')))
        .get()
    )
      return
    if (
      !ref.partId &&
      !agentSessionMessageService
        .findStoredToolOwners(sessionId, ref.toolCallId)
        .some((row) => row.messageId === messageId)
    )
      return
    return { topicId, messageId, live: { found: false as const } }
  } catch (error) {
    if (!isDataApiError(error)) throw error
    return undefined
  }
}
