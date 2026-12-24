import * as z from 'zod'

import { defineRoute } from '../define'

export const vaultPartitionSchema = z.enum(['providers', 'mcp', 'preferences', 'channels', 'plugins'])
export type VaultPartition = z.infer<typeof vaultPartitionSchema>

const osKeyStoreSchema = z.strictObject({
  available: z.boolean(),
  backend: z.string(),
  reason: z.string().optional()
})
export type VaultOsKeyStore = z.infer<typeof osKeyStoreSchema>

const vaultStatusSchema = z.strictObject({
  status: z.enum(['unlocked', 'locked', 'unavailable']),
  osKeyStore: osKeyStoreSchema
})
export type VaultStatus = z.infer<typeof vaultStatusSchema>

const secretAddress = {
  partition: vaultPartitionSchema,
  secretKey: z.string()
}
export const vaultRequestSchemas = {
  'vault.status.get': defineRoute({ input: z.void(), output: vaultStatusSchema }),
  'vault.secret.reveal': defineRoute({
    input: z.strictObject(secretAddress),
    output: z.strictObject({ value: z.string() })
  })
}

export type VaultEventSchemas = {
  'vault.status_changed': VaultStatus
}
