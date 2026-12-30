import * as z from 'zod'

import { AgentPermissionModeSchema, AgentSkillUpdateListSchema, AgentToolNameSetSchema } from './agents'
import type { InstalledSkill } from './skills'

export const PaPermissionModeSchema = AgentPermissionModeSchema.exclude(['plan'])
export type PaPermissionMode = z.infer<typeof PaPermissionModeSchema>

export const PaQuietHoursTimeSchema = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/)
export const PaQuietHoursSchema = z.strictObject({
  enabled: z.boolean(),
  start: PaQuietHoursTimeSchema,
  end: PaQuietHoursTimeSchema
})
export type PaQuietHours = z.infer<typeof PaQuietHoursSchema>

export const DEFAULT_PA_QUIET_HOURS: PaQuietHours = {
  enabled: false,
  start: '23:00',
  end: '08:30'
}

export type PaSettings = {
  mcps: string[]
  knowledgeBaseIds: string[]
  disabledTools: string[]
  permissionMode: PaPermissionMode
  skills: InstalledSkill[]
  quietHours?: PaQuietHours
}

export const UpdatePaSettingsSchema = z
  .strictObject({
    mcps: z
      .array(z.string().min(1))
      .transform((ids) => [...new Set(ids)])
      .optional(),
    knowledgeBaseIds: z
      .array(z.string().min(1))
      .transform((ids) => [...new Set(ids)])
      .optional(),
    disabledTools: AgentToolNameSetSchema.optional(),
    permissionMode: PaPermissionModeSchema.optional(),
    skillUpdates: AgentSkillUpdateListSchema.optional(),
    quietHours: PaQuietHoursSchema.optional()
  })
  .refine(
    ({ mcps, knowledgeBaseIds, disabledTools, permissionMode, skillUpdates, quietHours }) =>
      mcps !== undefined ||
      knowledgeBaseIds !== undefined ||
      disabledTools !== undefined ||
      permissionMode !== undefined ||
      !!skillUpdates?.length ||
      quietHours !== undefined
  )
export type UpdatePaSettings = z.infer<typeof UpdatePaSettingsSchema>

export type PaSettingsSchemas = {
  '/pa/settings': {
    GET: { response: PaSettings }
    PATCH: { body: UpdatePaSettings; response: PaSettings }
  }
}
