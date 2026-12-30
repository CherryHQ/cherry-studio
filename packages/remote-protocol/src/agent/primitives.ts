import * as z from 'zod'

import { remoteFailureSchema } from '../errors'
import { opaqueId, timestamp } from '../values'

export const commandReceiptSchema = z.looseObject({
  commandId: opaqueId,
  method: opaqueId,
  status: z.enum(['accepted', 'applied', 'rejected', 'interrupted']),
  admittedAt: timestamp,
  sessionId: opaqueId.optional(),
  executionId: opaqueId.optional(),
  result: z.json().optional(),
  error: remoteFailureSchema.optional()
})
export type CommandReceipt = z.infer<typeof commandReceiptSchema>

export const sessionTarget = { sessionId: opaqueId }
export const commandBase = { commandId: opaqueId }
export const sessionCommand = { ...commandBase, ...sessionTarget }
export const subscriptionTarget = { subscriptionId: opaqueId }

export const method = <P extends z.ZodType, R extends z.ZodType>(params: P, result: R) => ({
  params,
  result,
  errors: remoteFailureSchema,
  kind: 'query' as const
})

export const commandMethod = <P extends z.ZodType<{ commandId: string }>>(params: P) => ({
  params,
  result: commandReceiptSchema,
  errors: remoteFailureSchema,
  kind: 'command' as const
})
