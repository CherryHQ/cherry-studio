import * as z from 'zod'

import { AUTO_BACKUP_TYPES, type AutoBackupEvent } from '@shared/types/backup'

import { defineRoute } from '../define'

const autoBackupTypeSchema = z.enum(AUTO_BACKUP_TYPES)
const eventFields = { id: z.number().int().positive(), type: autoBackupTypeSchema }
const autoBackupEventSchema = z.discriminatedUnion('status', [
  z.object({ ...eventFields, status: z.literal('running') }),
  z.object({ ...eventFields, status: z.literal('stopped') }),
  z.object({ ...eventFields, status: z.literal('succeeded'), timestamp: z.number() }),
  z.object({
    ...eventFields,
    status: z.literal('warning'),
    timestamp: z.number(),
    reason: z.literal('cleanup_failed')
  }),
  z.object({ ...eventFields, status: z.literal('failed'), timestamp: z.number(), errorMessage: z.string() })
])

export const backupRequestSchemas = {
  'backup.nutstore.check_connection': defineRoute({ input: z.void(), output: z.boolean() }),
  'backup.s3.check_connection': defineRoute({
    input: z.strictObject({
      endpoint: z.string(),
      region: z.string(),
      bucket: z.string(),
      accessKeyId: z.string(),
      secretAccessKey: z.string(),
      root: z.string().optional(),
      autoSync: z.boolean(),
      syncInterval: z.number(),
      maxBackups: z.number()
    }),
    output: z.boolean()
  }),
  'backup.get_auto_sync_state': defineRoute({
    input: z.void(),
    output: z.object({ pendingNotifications: z.array(autoBackupEventSchema) })
  }),
  'backup.acknowledge_auto_sync_notification': defineRoute({
    input: z.object({ type: autoBackupTypeSchema, id: z.number().int().positive() }),
    output: z.void()
  }),
  'backup.manual_completion.record': defineRoute({
    input: z.object({ type: autoBackupTypeSchema }),
    output: z.void()
  })
}

export type BackupEventSchemas = {
  'backup.auto_sync_state_changed': AutoBackupEvent
}
