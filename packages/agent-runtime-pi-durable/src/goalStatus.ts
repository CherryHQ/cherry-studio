import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { createSession, type Storage } from '@earendil-works/pi-durable'

import { projectGoalStatus } from '@cherrystudio/agent-behavior'
import type { ThreadId } from '@cherrystudio/agent-runtime'

import { conversationId, DurableFolds, readFacts } from './behavior/history'

/** Read a saved goal without creating a Harness or running recovery. Takes ownership of the storage handle. */
export async function readDurableGoalStatus(storage: Storage, thread: ThreadId) {
  const session = createSession(storage)
  try {
    return await session.commit(async (tx) => {
      const id = conversationId(thread)
      if (!(await tx.conversation(id))) return null
      return projectGoalStatus(await readFacts(tx, new DurableFolds(), id))
    }, BACKGROUND_CONTEXT)
  } finally {
    await session.close(BACKGROUND_CONTEXT)
  }
}
