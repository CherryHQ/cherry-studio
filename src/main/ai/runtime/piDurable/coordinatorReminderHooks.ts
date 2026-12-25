import type { GenerationHooks } from '@earendil-works/pi-durable'

import { readPiInputReference } from '@cherrystudio/agent-runtime-pi-durable'
import { agentSessionMessageService } from '@data/services/AgentSessionMessageService'
import { ownerScheduleWakeInputs, readOwnerScheduleAwareness } from '@main/ai/agents/paScheduleAwareness'
import { renderScheduleAwareness } from '@main/ai/agents/paScheduleAwarenessPolicy'
import { buildCoordinatorReminder } from '@main/ai/agents/prompt/coordinatorPrompt'
import { readCoordinatorFacts } from '@main/ai/agentSession/paAccess'
import { CRON_TOOL_NAME } from '@shared/ai/builtinTools'

import { coordinatorToolRuntimeName } from './durableCoordinatorTools'

// Existing coordinator histories can contain full plan cards from the former management tools.
const planResults = new Set(
  [CRON_TOOL_NAME, 'list_schedule_plans', 'create_schedule_plan', 'change_schedule_plan'].map(
    coordinatorToolRuntimeName
  )
)

export function coordinatorReminderHooks(
  sessionId: string,
  getRootThreadId: () => string | undefined,
  contextId: string,
  coordinatorRoot = false
): Pick<GenerationHooks, 'beforeRequest'> {
  return {
    beforeRequest({ messages }, api) {
      const isRoot = String(api.conversationId) === getRootThreadId()
      const inputs = messages.map((message) => (message.role === 'user' ? readPiInputReference(message) : undefined))
      const inputIds = inputs.flatMap((input) => (input ? [input.inputId] : []))
      if (isRoot && !inputIds.length) return { messages }
      // Only the root may freeze or replay facts. A fork can inherit the native input keys.
      const reminders = isRoot
        ? agentSessionMessageService.resolveInputReminders(sessionId, contextId, inputIds, (tx, inputId) =>
            [
              buildCoordinatorReminder(readCoordinatorFacts(sessionId, inputId, tx)),
              renderScheduleAwareness(readOwnerScheduleAwareness(sessionId, inputId, contextId, tx))
            ]
              .filter(Boolean)
              .join('\n')
          )
        : undefined
      const wakes = !isRoot && inputIds.length ? ownerScheduleWakeInputs(sessionId, contextId, inputIds) : undefined
      let privateWake = false
      return {
        messages: messages.flatMap<(typeof messages)[number]>((message, index) => {
          // Older transcripts used a dedicated status tool. Ordinary cron results stay visible.
          if (
            !isRoot &&
            message.role === 'toolResult' &&
            (message.toolName === 'schedule_run_status' || (coordinatorRoot && planResults.has(message.toolName)))
          )
            return [{ ...message, content: [{ type: 'text' as const, text: '[]' }] }]
          if (message.role !== 'user') return privateWake && message.role !== 'system' ? [] : [message]
          const input = inputs[index]
          privateWake = Boolean(input && wakes?.has(input.inputId))
          if (privateWake) return []
          if (!input) return [message]
          const { inputId, text } = input
          const reminder = reminders?.get(inputId)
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
