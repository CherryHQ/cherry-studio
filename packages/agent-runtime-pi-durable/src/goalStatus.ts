import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import {
  createSession,
  type ConversationDocToken,
  type ConversationId,
  type JsonObject,
  type Storage
} from '@earendil-works/pi-durable'

import type { ThreadId } from '@cherrystudio/agent-runtime'

import type { GoalStatus } from './behavior/core/decisions'
import { projectGoalStatus } from './behavior/core/goal/goalStatus'
import { conversationId, DurableFolds, readFacts } from './behavior/history'

/** Read a saved goal without creating a Harness or running recovery. Takes ownership of the storage handle. */
export async function readDurableGoalStatus(storage: Storage, thread: ThreadId): Promise<GoalStatus | null> {
  const session = createSession(storage)
  async function readDocument<T extends JsonObject>({ definition }: ConversationDocToken<T>, id: ConversationId) {
    const address = await storage.findDocument(
      { scope: { kind: 'conversation', conversationId: id }, kind: definition.kind },
      'current',
      BACKGROUND_CONTEXT
    )
    const doc = address && (await storage.document(address.id, 'current', BACKGROUND_CONTEXT))
    // A draft would create missing documents in stores saved before they were introduced.
    if (!doc) return definition.initial()
    if (doc.version === definition.version) return doc.value as T
    if (doc.version < definition.version && definition.migrate) return definition.migrate(doc.value, doc.version)
    throw new Error(`Unsupported ${definition.kind} document version ${doc.version}`)
  }
  try {
    return await session.commit(async (tx) => {
      const id = conversationId(thread)
      if (!(await tx.conversation(id))) return null
      return projectGoalStatus(await readFacts(tx, new DurableFolds(), id, undefined, undefined, readDocument))
    }, BACKGROUND_CONTEXT)
  } finally {
    await session.close(BACKGROUND_CONTEXT)
  }
}
