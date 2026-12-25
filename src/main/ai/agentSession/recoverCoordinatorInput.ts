import type { ConversationId } from '@earendil-works/pi-durable'

import { runtimeId } from '@cherrystudio/agent-runtime'
import { isManagedScheduleContext, type AgentSessionContextRow } from '@data/db/schemas/agentSessionContext'
import { agentSessionContextService as contexts } from '@data/services/AgentSessionContextService'

import { matchesDurableContext, openDurableStorage } from './durableNativeContext'

type DurableCoordinatorInputResult = { kind: 'absent' } | { kind: 'settled'; nativeInputId: string }

/** Read conclusive evidence for the original input on its authenticated native root. */
export async function readDurableCoordinatorInputResult(
  context: AgentSessionContextRow,
  inputId: string
): Promise<DurableCoordinatorInputResult | undefined> {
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
  const [{ areDurableInputsAbsent, readDurableInput }, { BACKGROUND_CONTEXT }] = await Promise.all([
    import('@cherrystudio/agent-runtime-pi-durable'),
    import('@earendil-works/chord/context')
  ])
  const storage = await openDurableStorage(store, 'ro')
  try {
    if (!(await matchesDurableContext(storage, thread as ConversationId, id, BACKGROUND_CONTEXT))) return undefined
    const root = await storage.conversation(thread as ConversationId, BACKGROUND_CONTEXT)
    if (!root || root.owner) return undefined
    const nativeThread = { id: runtimeId<'thread'>(nativeThreadId), backendId: runtimeId<'backend'>(durableStoreId) }
    const input = await readDurableInput(storage, nativeThread, runtimeId<'input'>(inputId))
    if (input) {
      if (input.outcome && input.nativeInput) return { kind: 'settled', nativeInputId: input.nativeInput.id }
      return undefined
    }
    return (await areDurableInputsAbsent(storage, nativeThread.id, new Set([inputId]))) ? { kind: 'absent' } : undefined
  } finally {
    await storage.close(BACKGROUND_CONTEXT)
  }
}
