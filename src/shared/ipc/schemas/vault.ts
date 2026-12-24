import * as z from 'zod'

import { defineRoute } from '../define'

export const vaultPartitionSchema = z.enum(['providers', 'mcp', 'preferences', 'channels', 'plugins'])
export type VaultPartition = z.infer<typeof vaultPartitionSchema>

const recoveryKindSchema = z.enum(['passphrase', 'recovery-code'])
export type VaultRecoveryKind = z.infer<typeof recoveryKindSchema>

const osKeyStoreSchema = z.strictObject({
  available: z.boolean(),
  backend: z.string(),
  reason: z.string().optional()
})
export type VaultOsKeyStore = z.infer<typeof osKeyStoreSchema>

const vaultStatusSchema = z.strictObject({
  status: z.enum(['unlocked', 'locked', 'unavailable']),
  osKeyStore: osKeyStoreSchema,
  hasPassphraseSlot: z.boolean(),
  hasRecoveryCodeSlot: z.boolean(),
  secretCount: z.number().int().nonnegative(),
  needsRecoveryUnlock: z.boolean()
})
export type VaultStatus = z.infer<typeof vaultStatusSchema>

const secretAddress = {
  partition: vaultPartitionSchema,
  secretKey: z.string()
}
const secretMetadata = z.strictObject({
  ...secretAddress,
  schemaType: z.string(),
  displayName: z.string().nullable(),
  maskedHint: z.string().nullable(),
  revealable: z.boolean(),
  updatedAt: z.number()
})
const recoverySecret = z.string().min(1).max(1024)

export const vaultRequestSchemas = {
  'vault.status.get': defineRoute({ input: z.void(), output: vaultStatusSchema }),
  'vault.secrets.list': defineRoute({ input: z.void(), output: z.array(secretMetadata) }),
  'vault.secret.reveal': defineRoute({
    input: z.strictObject(secretAddress),
    output: z.strictObject({ value: z.string() })
  }),
  'vault.passphrase.set': defineRoute({
    input: z.strictObject({ passphrase: recoverySecret, currentPassphrase: recoverySecret.optional() }),
    output: vaultStatusSchema
  }),
  'vault.passphrase.remove': defineRoute({ input: z.void(), output: vaultStatusSchema }),
  'vault.recovery_code.generate': defineRoute({
    input: z.void(),
    output: z.strictObject({ recoveryCode: z.string() })
  }),
  'vault.unlock': defineRoute({
    input: z.strictObject({ secret: recoverySecret, kind: recoveryKindSchema }),
    output: vaultStatusSchema
  }),
  'vault.reset': defineRoute({
    input: z.strictObject({ confirmed: z.literal(true) }),
    output: vaultStatusSchema
  })
}

export type VaultEventSchemas = {
  'vault.status_changed': VaultStatus
}
