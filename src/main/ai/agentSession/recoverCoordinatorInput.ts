import type { ConversationId } from '@earendil-works/pi-durable'

import { runtimeId } from '@cherrystudio/agent-runtime'
import { isManagedScheduleContext, type AgentSessionContextRow } from '@data/db/schemas/agentSessionContext'
import { agentSessionContextService as contexts } from '@data/services/AgentSessionContextService'

import { matchesDurableContext, openDurableStorage } from './durableNativeContext'

type DurableCoordinatorInputResult =
  | { kind: 'absent' }
  | { kind: 'stranded' }
  | { kind: 'withdrawn' }
  | { kind: 'settled'; nativeInputId: string }

function resolveDurableStoreTarget(context: AgentSessionContextRow) {
  const { id, durableStoreId, nativeThreadId } = context
  if (
    (context.status !== 'active' && !(context.status === 'pending' && isManagedScheduleContext(context))) ||
    context.runtimeKind !== 'pi-durable' ||
    context.parentContextId ||
    !durableStoreId ||
    !nativeThreadId
  )
    return undefined
  const thread = Number(nativeThreadId)
  if (!Number.isSafeInteger(thread) || thread <= 0) return undefined
  const store = contexts.durableStore(durableStoreId)
  if (store.state !== 'bound') return undefined
  return { id, durableStoreId, nativeThreadId, thread: thread as ConversationId, store }
}

function isMatchingFollowUpItem(
  item: { id: unknown; mode?: unknown; entry?: { kind?: unknown; data?: unknown } },
  submissionId: string,
  inputId: string
): boolean {
  if (item.mode !== 'followUp') return false
  if (String(item.id) === submissionId) return true
  const data = item.entry?.data
  return (
    item.entry?.kind === 'cherry.user-input' &&
    Boolean(data && typeof data === 'object' && 'cherryInputId' in data && data.cherryInputId === inputId)
  )
}

/** Read conclusive evidence for the original input on its authenticated native root. */
export async function readDurableCoordinatorInputResult(
  context: AgentSessionContextRow,
  inputId: string
): Promise<DurableCoordinatorInputResult | undefined> {
  const target = resolveDurableStoreTarget(context)
  if (!target) return undefined
  const [{ areDurableInputsAbsent, readDurableInput }, { BACKGROUND_CONTEXT }, { InboxDoc, LiveDoc }] =
    await Promise.all([
      import('@cherrystudio/agent-runtime-pi-durable'),
      import('@earendil-works/chord/context'),
      import('@earendil-works/pi-durable')
    ])
  const storage = await openDurableStorage(target.store, 'ro')
  try {
    if (!(await matchesDurableContext(storage, target.thread, target.id, BACKGROUND_CONTEXT))) return undefined
    const root = await storage.conversation(target.thread, BACKGROUND_CONTEXT)
    if (!root || root.owner) return undefined
    const nativeThread = {
      id: runtimeId<'thread'>(target.nativeThreadId),
      backendId: runtimeId<'backend'>(target.durableStoreId)
    }
    const input = await readDurableInput(storage, nativeThread, runtimeId<'input'>(inputId))
    if (input) {
      if (input.outcome && input.nativeInput) {
        if (input.outcome === 'unanswered' && !input.facts.includes('placed')) {
          const submission = await storage.submissionByRequest(target.thread, inputId, BACKGROUND_CONTEXT)
          if (
            submission?.type === 'input' &&
            submission.status === 'unanswered' &&
            submission.reason === 'withdrawn' &&
            submission.entry === undefined
          ) {
            return { kind: 'withdrawn' }
          }
        }
        return { kind: 'settled', nativeInputId: input.nativeInput.id }
      }
      if (input.facts.includes('queued') && !input.facts.includes('placed') && input.nativeInput) {
        const scope = { kind: 'conversation' as const, conversationId: target.thread }
        const [liveAddress, inboxAddress] = await Promise.all([
          storage.findDocument({ scope, kind: LiveDoc.definition.kind }, 'current', BACKGROUND_CONTEXT),
          storage.findDocument({ scope, kind: InboxDoc.definition.kind }, 'current', BACKGROUND_CONTEXT)
        ])
        const [live, inbox] = await Promise.all([
          liveAddress && storage.document(liveAddress.id, 'current', BACKGROUND_CONTEXT),
          inboxAddress && storage.document(inboxAddress.id, 'current', BACKGROUND_CONTEXT)
        ])
        const activeRun =
          live?.value && typeof live.value === 'object' && 'run' in live.value && Boolean(live.value.run)
        const items =
          inbox?.value && typeof inbox.value === 'object' && 'items' in inbox.value && Array.isArray(inbox.value.items)
            ? inbox.value.items
            : []
        const strandedFollowUp = items.some(
          (item) =>
            item &&
            typeof item === 'object' &&
            'id' in item &&
            'mode' in item &&
            String(item.id) === input.nativeInput?.id &&
            item.mode === 'followUp'
        )
        if (!activeRun && strandedFollowUp) return { kind: 'stranded' }
      }
      return undefined
    }
    return (await areDurableInputsAbsent(storage, nativeThread.id, new Set([inputId]))) ? { kind: 'absent' } : undefined
  } finally {
    await storage.close(BACKGROUND_CONTEXT)
  }
}

/** Withdraw a stranded idle follow-up from native storage before marking the product message unsent. */
export async function withdrawStrandedDurableCoordinatorInput(
  context: AgentSessionContextRow,
  inputId: string
): Promise<boolean> {
  const target = resolveDurableStoreTarget(context)
  if (!target) return false
  const [{ recoveryIndex }, { BACKGROUND_CONTEXT }, { createSession, InboxDoc, LiveDoc }] = await Promise.all([
    import('@cherrystudio/agent-runtime-pi-durable'),
    import('@earendil-works/chord/context'),
    import('@earendil-works/pi-durable')
  ])
  const storage = await openDurableStorage(target.store, 'rw')
  const session = createSession(storage)
  try {
    if (!(await matchesDurableContext(storage, target.thread, target.id, BACKGROUND_CONTEXT))) return false
    const root = await storage.conversation(target.thread, BACKGROUND_CONTEXT)
    if (!root || root.owner) return false
    return await session.commit(async (tx) => {
      const live = await tx.doc(LiveDoc, target.thread)
      if (live.run) return false
      const submission = await tx.submissionByRequest(target.thread, inputId)
      if (submission?.type !== 'input' || submission.status !== 'queued' || submission.entry !== undefined) {
        return false
      }
      const inbox = await tx.doc(InboxDoc, target.thread)
      const submissionId = String(submission.id)
      const index = inbox.items.findIndex((item) => isMatchingFollowUpItem(item, submissionId, inputId))
      if (index < 0) return false
      const [item] = inbox.items.splice(index, 1)
      if (inbox.followUpsPaused && !inbox.items.some((entry) => entry.mode === 'followUp')) delete inbox.followUpsPaused
      tx.settleSubmission(item.id, { status: 'unanswered', reason: 'withdrawn' })
      const recovery = await tx.doc(recoveryIndex)
      recovery.followupProjections ??= {}
      recovery.followupProjections[target.nativeThreadId] = {
        ...recovery.followupProjections[target.nativeThreadId],
        [inputId]: true
      }
      return true
    }, BACKGROUND_CONTEXT)
  } finally {
    await session.close(BACKGROUND_CONTEXT)
  }
}
