import { blob, integer, primaryKey, sqliteTable, text } from 'drizzle-orm/sqlite-core'

import type { VaultPartition } from '@shared/ipc/schemas/vault'

import { createUpdateTimestamps } from './_columnHelpers'

export type VaultSlotKind = 'os-keychain' | 'passphrase' | 'recovery-code'

export const vaultKeySlotTable = sqliteTable('vault_key_slot', {
  kind: text().$type<VaultSlotKind>().primaryKey(),
  wrappedVmk: blob({ mode: 'buffer' }).notNull(),
  salt: text(),
  backendHint: text(),
  ...createUpdateTimestamps
})

export const vaultSecretTable = sqliteTable(
  'vault_secret',
  {
    partition: text().$type<VaultPartition>().notNull(),
    secretKey: text().notNull(),
    schemaType: text().notNull(),
    version: integer().notNull().default(1),
    wrappedDek: blob({ mode: 'buffer' }).notNull(),
    cipherAlg: text().notNull().default('aes-256-gcm'),
    ciphertext: blob({ mode: 'buffer' }).notNull(),
    cipherIv: blob({ mode: 'buffer' }).notNull(),
    cipherTag: blob({ mode: 'buffer' }).notNull(),
    maskedHint: text(),
    displayName: text(),
    ...createUpdateTimestamps
  },
  (t) => [primaryKey({ columns: [t.partition, t.secretKey] })]
)

export type VaultKeySlotRow = typeof vaultKeySlotTable.$inferSelect
export type InsertVaultKeySlotRow = typeof vaultKeySlotTable.$inferInsert

export type VaultSecretRow = typeof vaultSecretTable.$inferSelect
export type InsertVaultSecretRow = typeof vaultSecretTable.$inferInsert
