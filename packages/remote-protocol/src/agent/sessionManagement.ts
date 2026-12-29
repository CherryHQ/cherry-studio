import * as z from 'zod'

import { unicodeText } from '../values'
import { commandMethod, method, sessionCommand, sessionTarget } from './primitives'
import { sessionSchema, workspaceSelectionSchema } from './resources'

export const sessionManagementMethods = {
  'agent.sessions.update': method(
    z
      .strictObject({
        ...sessionTarget,
        title: unicodeText.max(255).optional(),
        pinned: z.boolean().optional(),
        completed: z.boolean().optional()
      })
      .refine(
        (input) => input.title !== undefined || input.pinned !== undefined || input.completed !== undefined,
        'At least one session field must be provided'
      ),
    z.looseObject({ session: sessionSchema })
  ),
  'agent.sessions.delete': commandMethod(z.strictObject(sessionCommand)),
  'agent.sessions.restore': commandMethod(z.strictObject(sessionCommand)),
  'agent.sessions.setWorkspace': method(
    z.strictObject({
      ...sessionTarget,
      workspace: workspaceSelectionSchema
    }),
    z.looseObject({ session: sessionSchema })
  )
}

export type SessionManagementMethod = keyof typeof sessionManagementMethods
