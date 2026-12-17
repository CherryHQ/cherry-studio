import type { GenerationHooks } from '@earendil-works/pi-durable'

import { readPiInputReference } from '@cherrystudio/agent-runtime-pi-durable'
import { isOwnerScheduleWakeInput, readOwnerScheduleAwareness } from '@main/ai/agents/paScheduleAwareness'
import { renderScheduleAwareness } from '@main/ai/agents/paScheduleAwarenessPolicy'
import { buildCoordinatorReminder } from '@main/ai/agents/prompt/coordinatorPrompt'
import { readCoordinatorFacts } from '@main/ai/agentSession/paAccess'

import { PA_SCHEDULE_STATUS_TOOL } from './paScheduleStatusTool'

export function coordinatorReminderHooks(
  sessionId: string,
  getRootThreadId: () => string | undefined,
  contextId?: string
): Pick<GenerationHooks, 'beforeRequest'> {
  return {
    beforeRequest({ messages }, api) {
      const isRoot = String(api.conversationId) === getRootThreadId()
      let privateWake = false
      return {
        messages: messages.flatMap<(typeof messages)[number]>((message) => {
          if (!isRoot && message.role === 'toolResult' && message.toolName === PA_SCHEDULE_STATUS_TOOL)
            return [{ ...message, content: [{ type: 'text' as const, text: '[]' }] }]
          if (message.role !== 'user') return privateWake && message.role !== 'system' ? [] : [message]
          const input = readPiInputReference(message)
          privateWake = Boolean(
            !isRoot && input && contextId && isOwnerScheduleWakeInput(sessionId, input.inputId, contextId)
          )
          if (privateWake) return []
          if (!input) return [message]
          const { inputId, text } = input
          // A native fork can inherit the input key; only the bound root may resolve it.
          const reminder = isRoot
            ? [
                buildCoordinatorReminder(readCoordinatorFacts(sessionId, inputId)),
                contextId ? renderScheduleAwareness(readOwnerScheduleAwareness(sessionId, inputId, contextId)) : ''
              ]
                .filter(Boolean)
                .join('\n')
            : ''
          return [
            {
              ...message,
              content: reminder
                ? [
                    { type: 'text', text },
                    { type: 'text', text: reminder }
                  ]
                : text
            }
          ]
        })
      }
    }
  }
}
