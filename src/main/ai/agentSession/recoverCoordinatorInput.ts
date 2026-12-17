import type { ConversationId } from '@earendil-works/pi-durable'

import { runtimeId } from '@cherrystudio/agent-runtime'
import type { AgentSessionContextRow } from '@data/db/schemas/agentSessionContext'
import { agentSessionContextService as contexts } from '@data/services/AgentSessionContextService'

import { matchesDurableContext, openDurableStorage } from './durableNativeContext'

/** A missing or mismatched store cannot prove that a bound input was never admitted. */
export async function isDurableCoordinatorInputAbsent(
  context: AgentSessionContextRow,
  inputId: string
): Promise<boolean> {
  const { id, durableStoreId, nativeThreadId } = context
  if (
    context.status !== 'active' ||
    context.runtimeKind !== 'pi-durable' ||
    context.parentContextId ||
    !durableStoreId ||
    !nativeThreadId
  )
    return false
  const thread = Number(nativeThreadId)
  if (!Number.isSafeInteger(thread) || thread <= 0) return false
  const store = contexts.durableStore(durableStoreId)
  if (store.state !== 'bound') return false
  const [{ areDurableInputsAbsent }, { BACKGROUND_CONTEXT }] = await Promise.all([
    import('@cherrystudio/agent-runtime-pi-durable'),
    import('@earendil-works/chord/context')
  ])
  const storage = await openDurableStorage(store, 'ro')
  try {
    return (
      (await matchesDurableContext(storage, thread as ConversationId, id, BACKGROUND_CONTEXT)) &&
      (await areDurableInputsAbsent(storage, runtimeId(nativeThreadId), new Set([inputId])))
    )
  } finally {
    await storage.close(BACKGROUND_CONTEXT)
  }
}
