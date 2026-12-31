/**
 * Local Runtimes domain API Schema definitions.
 *
 * First-class managed local CLI/SDK runtime connections (`local_runtime` + `agent_provider`).
 * Reads flow through DataApi; mutations flow through IpcApi (`ai.local_runtimes.*`) because
 * they encrypt credentials, manage CLI connections/WebUIs, and reconcile schedules.
 */
import * as z from 'zod'

import { LocalAgentAccountSchema, LocalAgentConfigurationSchema, LocalAgentRuntimeSchema } from '@shared/ai/localAgent'

export const LocalRuntimeEntitySchema = LocalAgentRuntimeSchema.extend({
  id: z.string(),
  name: z.string().min(1),
  createdAt: z.string(),
  updatedAt: z.string(),
  deletedAt: z.string().optional()
})
export type LocalRuntimeEntity = z.infer<typeof LocalRuntimeEntitySchema>

export const ListLocalRuntimesQuerySchema = z.strictObject({
  includeDeleted: z.boolean().optional()
})
export type ListLocalRuntimesQuery = z.infer<typeof ListLocalRuntimesQuerySchema>

export const CreateLocalRuntimeSettingsSchema = LocalAgentConfigurationSchema.extend({
  enabled: LocalAgentConfigurationSchema.shape.enabled.removeDefault().optional(),
  args: LocalAgentConfigurationSchema.shape.args.removeDefault().optional(),
  env: LocalAgentConfigurationSchema.shape.env.removeDefault().optional(),
  account: LocalAgentAccountSchema.optional()
})
export type CreateLocalRuntimeSettingsDto = z.infer<typeof CreateLocalRuntimeSettingsSchema>

export const UpdateLocalRuntimeSettingsSchema = CreateLocalRuntimeSettingsSchema.partial().extend({
  clearEnvironment: z.array(z.string()).optional()
})
export type UpdateLocalRuntimeSettingsDto = z.infer<typeof UpdateLocalRuntimeSettingsSchema>

export type LocalRuntimeSchemas = {
  '/local-runtimes': {
    GET: {
      query?: ListLocalRuntimesQuery
      response: { items: LocalRuntimeEntity[] }
    }
  }
  '/local-runtimes/:runtimeId': {
    GET: {
      params: { runtimeId: string }
      response: LocalRuntimeEntity
    }
  }
}
