import * as z from 'zod'

import { defineRoute } from '../define'

export const vaultPartitionSchema = z.enum(['providers', 'mcp', 'preferences', 'channels', 'plugins'])
export type VaultPartition = z.infer<typeof vaultPartitionSchema>

const secretAddress = {
  partition: vaultPartitionSchema,
  secretKey: z.string()
}
export const vaultRequestSchemas = {
  'vault.secret.reveal': defineRoute({
    input: z.strictObject(secretAddress),
    output: z.strictObject({ value: z.string() })
  })
}
