import type { GenerationHooks } from '@earendil-works/pi-durable'

import { readPiInputReference } from '@cherrystudio/agent-runtime-pi-durable'
import { buildCoordinatorReminder } from '@main/ai/agents/prompt/coordinatorPrompt'
import { readCoordinatorFacts } from '@main/ai/agentSession/paAccess'

export function coordinatorReminderHooks(
  sessionId: string,
  getRootThreadId: () => string | undefined
): Pick<GenerationHooks, 'beforeRequest'> {
  return {
    beforeRequest({ messages }, api) {
      const isRoot = String(api.conversationId) === getRootThreadId()
      return {
        messages: messages.map((message) => {
          if (message.role !== 'user') return message
          const input = readPiInputReference(message)
          if (!input) return message
          const { inputId, text } = input
          // A native fork can inherit the input key; only the bound root may resolve it.
          const reminder = isRoot ? buildCoordinatorReminder(readCoordinatorFacts(sessionId, inputId)) : ''
          return {
            ...message,
            content: reminder
              ? [
                  { type: 'text', text },
                  { type: 'text', text: reminder }
                ]
              : text
          }
        })
      }
    }
  }
}
