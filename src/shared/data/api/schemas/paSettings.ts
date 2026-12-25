import * as z from 'zod'

import { AgentPermissionModeSchema, AgentSkillUpdateListSchema, AgentToolNameSetSchema } from './agents'
import type { InstalledSkill } from './skills'

export const PaPermissionModeSchema = AgentPermissionModeSchema.exclude(['plan'])
export type PaPermissionMode = z.infer<typeof PaPermissionModeSchema>

export type PaSettings = {
  mcps: string[]
  disabledTools: string[]
  permissionMode: PaPermissionMode
  skills: InstalledSkill[]
}

export const UpdatePaSettingsSchema = z
  .strictObject({
    mcps: z
      .array(z.string().min(1))
      .transform((ids) => [...new Set(ids)])
      .optional(),
    disabledTools: AgentToolNameSetSchema.optional(),
    permissionMode: PaPermissionModeSchema.optional(),
    skillUpdates: AgentSkillUpdateListSchema.optional()
  })
  .refine(
    ({ mcps, disabledTools, permissionMode, skillUpdates }) =>
      mcps !== undefined || disabledTools !== undefined || permissionMode !== undefined || !!skillUpdates?.length
  )
export type UpdatePaSettings = z.infer<typeof UpdatePaSettingsSchema>

export type PaSettingsSchemas = {
  '/pa/settings': {
    GET: { response: PaSettings }
    PATCH: { body: UpdatePaSettings; response: PaSettings }
  }
}
