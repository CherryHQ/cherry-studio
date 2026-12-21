import type * as Pi from '@earendil-works/pi-durable'
import { Type } from 'typebox'

import { listOwnerScheduleRunStatus } from '@main/ai/agents/paScheduleAwareness'

import { type DurableToolRoot, matchesDurableRootCall, readDurableRootToolTurn } from './durableRootToolAuthority'

export const PA_SCHEDULE_STATUS_EXTENSION = 'cherry.schedule-status'
export const PA_SCHEDULE_STATUS_TOOL = 'schedule_run_status'

export function createPaScheduleStatusTool(native: typeof Pi, root: DurableToolRoot) {
  return native.defineExtension({
    name: PA_SCHEDULE_STATUS_EXTENSION,
    tools: [
      native.defineTool({
        name: PA_SCHEDULE_STATUS_TOOL,
        description: 'Look up recent scheduled run statuses for plans managed by this conversation.',
        parameters: Type.Object(
          {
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
          if (!current || current.sourceRefs.size !== 1) return { output: [{ type: 'text', text: '[]' }] }
          const result = listOwnerScheduleRunStatus(
            {
              sessionId: root.sessionId,
              inputId: [...current.sourceRefs][0],
              turnRef: current.identity.turnRef,
              interactive: !current.identity.headless
            },
            args
          )
          return { output: [{ type: 'text', text: JSON.stringify(result) }] }
        }
      })
    ]
  })
}
