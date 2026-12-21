import type * as Pi from '@earendil-works/pi-durable'
import { Type } from 'typebox'

import { listOwnerScheduleRunStatus } from '@main/ai/agents/paScheduleAwareness'

import {
  type DurableToolRoot,
  matchesDurableRootCall,
  readDurableRootToolTurn,
  selectRootToolInput
} from './durableRootToolAuthority'

export const PA_SCHEDULE_STATUS_EXTENSION = 'cherry.schedule-status'
export const PA_SCHEDULE_STATUS_TOOL = 'schedule_run_status'

export function createPaScheduleStatusTool(native: typeof Pi, root: DurableToolRoot) {
  return native.defineExtension({
    name: PA_SCHEDULE_STATUS_EXTENSION,
    tools: [
      native.defineTool({
        name: PA_SCHEDULE_STATUS_TOOL,
        description:
          'Look up recent scheduled run statuses for plans managed by this conversation. Select the current input_id when multiple inputs share the turn.',
        parameters: Type.Object(
          {
            input_id: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
            plan_id: Type.Optional(Type.String({ minLength: 1 })),
            run_id: Type.Optional(Type.String({ minLength: 1 }))
          },
          { additionalProperties: false }
        ),
        callers: ['model'],
        replay: 'safe',
        async execute(args, api, context) {
          const current = await readDurableRootToolTurn(
            native,
            root,
            api,
            context,
            matchesDurableRootCall(api, api.callId, PA_SCHEDULE_STATUS_TOOL, 'running')
          )
          if (!current || current.sourceRefs.size === 0) return { output: [{ type: 'text', text: '[]' }] }
          const { input_id, ...filter } = args
          const selected = selectRootToolInput([...current.sourceRefs], input_id)
          if ('error' in selected) throw new Error(selected.error)
          const result = listOwnerScheduleRunStatus(
            {
              sessionId: root.sessionId,
              inputId: selected.sourceRef,
              turnRef: current.identity.turnRef,
              interactive: !current.identity.headless
            },
            filter
          )
          return { output: [{ type: 'text', text: JSON.stringify(result) }] }
        }
      })
    ]
  })
}
