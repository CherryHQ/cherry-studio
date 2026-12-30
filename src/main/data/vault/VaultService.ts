import { randomBytes, timingSafeEqual } from 'node:crypto'

import Database from 'better-sqlite3'
import { and, eq, sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/better-sqlite3'

import { application } from '@application'
import { runDatabaseUpgrade } from '@data/db/databaseUpgrade'
import { checkpointTruncateAssert, vacuumDatabase } from '@data/db/restore/checkpoint'
import { appStateTable } from '@data/db/schemas/appState'
import { vaultKeySlotTable, vaultSecretTable } from '@data/db/schemas/vault'
import type { DbOrTx, DbType } from '@data/db/types'
import { loggerService } from '@logger'
import { BaseService, Injectable, Phase, Priority, ServicePhase } from '@main/core/lifecycle'
import { IpcError } from '@shared/ipc/errors/IpcError'
import { vaultErrorCodes } from '@shared/ipc/errors/vault'
import type { VaultPartition } from '@shared/ipc/schemas/vault'
import { maskMcpUrl, type VaultTarget, encodeVaultSecretKey, MASKED_VAULT_SECRET } from '@shared/utils/vault'
import { isVaultRef, VAULT_REF_PREFIX } from '@shared/utils/vault'

import { PreferenceService } from '../PreferenceService'
import { agentChannelService } from '../services/AgentChannelService'
import { mcpServerService } from '../services/McpServerService'
import { pluginStorageService } from '../services/PluginStorageService'
import { providerService } from '../services/ProviderService'
import { OsKeyStore, type VaultOsKeyStore } from './OsKeyStore'
import {
  computeVmkFingerprint,
  decryptSecretPayload,
  encryptSecretPayload,
  type VaultSecretIdentity
} from './vaultCrypto'
import { maskSecret, formatMaskedHint } from './vaultMask'
import { type TransformVaultCredentials, readVaultMeta, type VaultMeta, vaultMetaKey } from './vaultMigration'
import { assertExpectedVaultRef, isSecretRevealable, makeVaultRef } from './vaultRefs'

const vaultDomains: Record<
  VaultPartition,
  {
    transformTx: (tx: DbOrTx, transform: TransformVaultCredentials) => void
    hasRefsSql: ReturnType<typeof sql>
  }
> = {
  providers: {
    transformTx: providerService.transformVaultCredentialsTx,
    hasRefsSql: sql`EXISTS (SELECT 1 FROM user_provider WHERE instr(api_keys, ${VAULT_REF_PREFIX}) OR instr(auth_config, ${VAULT_REF_PREFIX}) OR instr(provider_settings, ${VAULT_REF_PREFIX}))`
  },
  mcp: {
    transformTx: mcpServerService.transformVaultCredentialsTx,
    hasRefsSql: sql`EXISTS (SELECT 1 FROM mcp_server WHERE instr(env, ${VAULT_REF_PREFIX}) OR instr(headers, ${VAULT_REF_PREFIX}) OR instr(config_sample, ${VAULT_REF_PREFIX}) OR instr(base_url, ${VAULT_REF_PREFIX}) OR instr(oauth, ${VAULT_REF_PREFIX}) OR instr(args, ${VAULT_REF_PREFIX}))`
  },
  preferences: {
    transformTx: PreferenceService.transformVaultCredentialsTx,
    hasRefsSql: sql`EXISTS (SELECT 1 FROM preference WHERE instr(value, ${VAULT_REF_PREFIX}))`
  },
  channels: {
    transformTx: agentChannelService.transformVaultCredentialsTx,
    hasRefsSql: sql`EXISTS (SELECT 1 FROM agent_channel WHERE instr(config, ${VAULT_REF_PREFIX}))`
  },
  plugins: {
    transformTx: pluginStorageService.transformVaultCredentialsTx,
    hasRefsSql: sql`EXISTS (SELECT 1 FROM plugin_secret WHERE instr(secret_value, ${VAULT_REF_PREFIX}))`
  }
}

function hasBusinessVaultRefs(tx: DbOrTx): boolean {
  const conditions = Object.values(vaultDomains).map((domain) => domain.hasRefsSql)
  return tx.all(sql`SELECT 1 WHERE ${sql.join(conditions, sql` OR `)}`).length > 0
}

// Earlier vault builds did not include MCP OAuth in their completed field set.
function hasPlaintextMcpOAuth(db: DbOrTx): boolean {
  return (
    db.all(sql`
    SELECT 1 FROM mcp_server
    WHERE CASE WHEN json_valid(oauth) THEN
      instr(nullif(json_extract(oauth, '$.clientSecret'), ''), ${VAULT_REF_PREFIX}) <> 1
    END
    LIMIT 1
  `).length > 0
  )
}

function transformBusinessCredentialsTx(tx: DbOrTx, visit: (target: VaultTarget, value: string) => string) {
  const transform: TransformVaultCredentials = (partition, id) => (path, schemaType, value) =>
    visit({ partition, secretKey: encodeVaultSecretKey([...id, ...path]), schemaType }, value)
  for (const domain of Object.values(vaultDomains)) domain.transformTx(tx, transform)
}
type Slot = typeof vaultKeySlotTable.$inferInsert
const logger = loggerService.withContext('VaultService')

export class VaultLockedError extends IpcError {
  constructor(unavailable = false) {
    super(
      unavailable ? vaultErrorCodes.VAULT_UNAVAILABLE : vaultErrorCodes.VAULT_LOCKED,
      unavailable
        ? 'System key store unavailable'
        : 'Restore access to the system key store and restart, or restore a backup'
    )
    this.name = 'VaultLockedError'
  }
}

function matchSecret(partition: VaultPartition, secretKey: string) {
  return and(eq(vaultSecretTable.partition, partition), eq(vaultSecretTable.secretKey, secretKey))
}

@Injectable('VaultService')
@ServicePhase(Phase.WhenReady)
@Priority(5)
export class VaultService extends BaseService {
  private vmk: Buffer | null = null
  private status: 'locked' | 'unavailable' | 'unlocked' = 'locked'
  private osStatus: VaultOsKeyStore = { available: false, backend: process.platform }
  private running = false
  constructor(private readonly keyStore = new OsKeyStore()) {
    super()
  }

  private get dbService() {
    return application.get('DbService')
  }

  protected override async onInit() {
    this.running = true
    try {
      await this.initialize()
    } catch (error) {
      if (!this.running || this.status !== 'locked') throw error
      logger.warn('Vault initialization could not complete. Vault remains locked.')
    }
  }

  protected override onStop() {
    this.running = false
    this.forgetKey()
    this.status = 'locked'
  }

  private forgetKey() {
    this.vmk?.fill(0)
    this.vmk = null
  }

  private assertRunning() {
    if (!this.running) throw new IpcError(vaultErrorCodes.VAULT_STOPPED, 'Credential vault has stopped')
  }

  private requireKey() {
    if (!this.vmk) throw new VaultLockedError(this.status === 'unavailable')
    return this.vmk
  }

  private matchesVmk(key: Buffer, meta: VaultMeta) {
    return timingSafeEqual(Buffer.from(computeVmkFingerprint(key), 'hex'), Buffer.from(meta.vmkFingerprint, 'hex'))
  }

  private hasVaultData(tx: DbOrTx) {
    return Boolean(
      tx.select({ kind: vaultKeySlotTable.kind }).from(vaultKeySlotTable).limit(1).get() ||
      tx.select({ secretKey: vaultSecretTable.secretKey }).from(vaultSecretTable).limit(1).get() ||
      hasBusinessVaultRefs(tx)
    )
  }

  private async createOsSlot(key: Buffer): Promise<Slot> {
    const wrappedVmk = await this.keyStore.seal(key)
    const verified = await this.keyStore.unseal(wrappedVmk)
    try {
      if (!key.equals(verified)) throw new Error('Vault OS key store verification failed')
      return { kind: 'os-keychain', wrappedVmk, backendHint: this.osStatus.backend }
    } finally {
      verified.fill(0)
    }
  }

  private async initialize() {
    this.status = 'locked'
    this.osStatus = await this.keyStore.probe()
    this.assertRunning()
    let meta: VaultMeta | undefined
    const db = this.dbService.getDb()
    try {
      meta = readVaultMeta(db)
    } catch {
      logger.warn('Invalid vault metadata. Vault remains locked.')
      return
    }
    if (meta) {
      const osSlot = db.select().from(vaultKeySlotTable).where(eq(vaultKeySlotTable.kind, 'os-keychain')).get()
      if (!osSlot || !this.osStatus.available) return
      const key = await this.keyStore.unseal(osSlot.wrappedVmk)
      try {
        this.assertRunning()
        if (!this.matchesVmk(key, meta)) return
        if (meta.migrationV1CompletedAt === null || hasPlaintextMcpOAuth(db)) await this.migrateLive(key)
        await this.adoptKey(key)
      } finally {
        if (key !== this.vmk) key.fill(0)
      }
      return
    }
    if (this.hasVaultData(db)) return
    if (this.osStatus.available) await this.initializeNew()
    else this.status = 'unavailable'
  }

  private async initializeNew() {
    const key = randomBytes(32)
    try {
      const slot = await this.createOsSlot(key)
      this.assertRunning()
      await this.migrateLive(key, slot)
      await this.adoptKey(key)
    } finally {
      if (key !== this.vmk) key.fill(0)
    }
  }

  private async migrateLive(key: Buffer, slot?: Slot) {
    const db = this.dbService.getDb()
    const sqlite = (db as DbType & { $client: Database.Database }).$client
    const secureDelete = Number(sqlite.pragma('secure_delete', { simple: true }))
    try {
      sqlite.pragma('secure_delete = ON')
      this.dbService.withWriteTx((tx) => {
        if (slot) this.initializeTx(tx, key, slot)
        else {
          // Retry cleanup on restart if the process stops after encryption but before VACUUM.
          const meta = readVaultMeta(tx)!
          if (meta.migrationV1CompletedAt !== null) {
            tx.update(appStateTable)
              .set({ value: { ...meta, migrationV1CompletedAt: null } })
              .where(eq(appStateTable.key, vaultMetaKey))
              .run()
          }
          this.migrateTx(tx, key)
        }
      })
      application.getExisting('PreferenceService')?.loadStorageCache()
    } finally {
      sqlite.pragma(`secure_delete = ${secureDelete}`)
    }
    if (sqlite.memory) {
      vacuumDatabase(sqlite)
    } else {
      const hold = application.preventQuit('Database upgrade')
      try {
        await runDatabaseUpgrade(sqlite, null)
      } finally {
        hold.dispose()
      }
    }
    this.assertRunning()
    this.completeMigration(db)
  }

  private initializeTx(tx: DbOrTx, key: Buffer, slot: Slot) {
    if (readVaultMeta(tx) || this.hasVaultData(tx)) throw new VaultLockedError()
    const value: VaultMeta = { version: 1, vmkFingerprint: computeVmkFingerprint(key), migrationV1CompletedAt: null }
    tx.insert(appStateTable).values({ key: vaultMetaKey, value }).run()
    tx.insert(vaultKeySlotTable).values(slot).run()
    this.migrateTx(tx, key)
  }

  private migrateTx(tx: DbOrTx, key: Buffer) {
    transformBusinessCredentialsTx(tx, (target, value) => {
      if (isVaultRef(value)) {
        assertExpectedVaultRef(value, target.partition, target.secretKey)
        return value
      }
      if (target.schemaType === 'mcp.oauth-client-secret' && value === MASKED_VAULT_SECRET) {
        logger.warn('Ignored a legacy MCP OAuth client secret placeholder. Re-enter the secret to use this client.')
        return ''
      }
      if (!value && target.partition !== 'plugins') return value
      return this.writeSecretTx(tx, key, { ...target, version: 1 }, value)
    })
  }

  private completeMigration(tx: DbOrTx) {
    const meta = readVaultMeta(tx)!
    tx.update(appStateTable)
      .set({ value: { ...meta, migrationV1CompletedAt: Date.now() } })
      .where(eq(appStateTable.key, vaultMetaKey))
      .run()
  }

  async prepareBackupDatabase(path: string, operation: 'export' | 'restore') {
    const sqlite = new Database(path, { fileMustExist: true })
    try {
      sqlite.pragma('secure_delete = ON')
      const db = drizzle({ client: sqlite, casing: 'snake_case' })
      if (operation === 'export') this.exportBackup(db)
      else {
        // Backups from before the vault migration go through the normal preboot migrations.
        if (
          !sqlite
            .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name IN ('vault_secret','vault_key_slot')")
            .get()
        )
          return
        await this.prepareRestore(db, sqlite)
      }
      checkpointTruncateAssert(sqlite)
    } finally {
      sqlite.close()
    }
  }

  // Only the private snapshot may contain portable plaintext. Never export the device key.
  private exportBackup(db: DbType) {
    this.assertWritable()
    db.transaction((tx) => {
      const meta = readVaultMeta(tx)
      if (this.usesLegacyStorage && !meta && !this.hasVaultData(tx)) return
      if (!meta || !this.matchesVmk(this.requireKey(), meta)) throw new VaultLockedError()
      transformBusinessCredentialsTx(tx, (target, value) => this.getSecretTx(tx, target, value))
      if (hasBusinessVaultRefs(tx)) throw new Error('Backup contains unresolved credential references')
      tx.delete(vaultSecretTable).run()
      tx.delete(vaultKeySlotTable).run()
      tx.delete(appStateTable).where(eq(appStateTable.key, vaultMetaKey)).run()
    })
  }

  private async prepareRestore(db: DbType, sqlite: Database.Database) {
    if (readVaultMeta(db) || this.hasVaultData(db)) throw new Error('Backup contains device-bound credentials')
    if (this.usesLegacyStorage) return
    const key = randomBytes(32)
    try {
      const slot = await this.createOsSlot(key)
      this.assertRunning()
      db.transaction((tx) => {
        this.initializeTx(tx, key, slot)
        for (const row of tx.select().from(vaultSecretTable).all()) decryptSecretPayload(key, row, row).fill(0)
      })
      vacuumDatabase(sqlite)
      this.completeMigration(db)
    } finally {
      key.fill(0)
    }
  }

  private async adoptKey(key: Buffer) {
    this.forgetKey()
    this.vmk = key
    this.status = 'unlocked'
    await application.getExisting('PreferenceService')?.refreshVaultPreferences()
  }

  private get usesLegacyStorage() {
    return this.status === 'unavailable' && this.osStatus.reason === 'insecure_backend'
  }

  get canAccessSecrets() {
    return this.status === 'unlocked' || this.usesLegacyStorage
  }
  get isLocked(): boolean {
    return this.status === 'locked'
  }

  assertWritable(): void {
    if (!this.usesLegacyStorage) this.requireKey()
  }

  getSecretTx(tx: Pick<DbType, 'select'>, { partition, secretKey }: VaultTarget, value: string): string {
    if (!value) return value
    this.assertWritable()
    if (!isVaultRef(value)) return value
    assertExpectedVaultRef(value, partition, secretKey)
    return this.readTx(tx, partition, secretKey)
  }
  getMaskedHintTx(tx: Pick<DbType, 'select'>, { partition, secretKey }: VaultTarget) {
    return tx
      .select({ hint: vaultSecretTable.maskedHint })
      .from(vaultSecretTable)
      .where(matchSecret(partition, secretKey))
      .get()?.hint
  }
  setSecretTx(
    tx: Pick<DbType, 'select' | 'insert' | 'delete'>,
    target: VaultTarget,
    value: string | null | undefined,
    previous?: string | null
  ) {
    const { partition, secretKey } = target
    if (value === undefined) return previous ?? undefined
    if (value === null) {
      if (previous != null) this.deleteSecretTx(tx, target)
      return undefined
    }
    if (partition !== 'plugins') {
      if (value === '') return previous || ''
      if (isVaultRef(value)) {
        assertExpectedVaultRef(value, partition, secretKey)
        if (value !== previous) throw new Error('Vault reference is absent from the stored credential field')
        return value
      }
      if (
        value.startsWith(MASKED_VAULT_SECRET) ||
        (target.schemaType === 'mcp.url' && value.includes(MASKED_VAULT_SECRET))
      ) {
        if (!previous) throw new Error('Invalid masked credential')
        if (isVaultRef(previous)) assertExpectedVaultRef(previous, partition, secretKey)
        const hint = partition === 'preferences' ? null : this.getMaskedHintTx(tx, target)
        const expected =
          partition === 'preferences' || target.schemaType === 'mcp.oauth-client-secret'
            ? MASKED_VAULT_SECRET
            : target.schemaType === 'mcp.url' && !isVaultRef(previous)
              ? maskMcpUrl(previous)
              : maskSecret(previous, hint)
        if (value !== expected) throw new Error('Invalid masked credential')
        return previous
      }
    }
    if (this.usesLegacyStorage) return value
    return this.writeSecretTx(tx, this.requireKey(), { ...target, version: 1 }, value)
  }

  private decrypt(row: typeof vaultSecretTable.$inferSelect) {
    const plaintext = decryptSecretPayload(this.requireKey(), row, row)
    try {
      return plaintext.toString('utf8')
    } finally {
      plaintext.fill(0)
    }
  }

  readTx(tx: Pick<DbType, 'select'>, partition: VaultPartition, secretKey: string): string {
    this.requireKey()
    const row = tx.select().from(vaultSecretTable).where(matchSecret(partition, secretKey)).get()
    if (!row) throw new Error('Vault secret is missing')
    return this.decrypt(row)
  }

  revealSecret(partition: VaultPartition, secretKey: string): string {
    if (this.usesLegacyStorage) {
      let result: string | undefined
      const visit: TransformVaultCredentials = (owner, id) => (path, schema, value) => {
        if (
          owner === partition &&
          encodeVaultSecretKey([...id, ...path]) === secretKey &&
          isSecretRevealable(owner, schema) &&
          !isVaultRef(value)
        )
          result = value
        return value
      }
      const db = this.dbService.getDb()
      if (partition !== 'plugins') vaultDomains[partition].transformTx(db, visit)
      if (result !== undefined) return result
      throw new IpcError(vaultErrorCodes.VAULT_REVEAL_FORBIDDEN, 'This credential cannot be revealed')
    }
    this.requireKey()
    const row = this.dbService.getDb().select().from(vaultSecretTable).where(matchSecret(partition, secretKey)).get()
    if (!row || !isSecretRevealable(partition, row.schemaType)) {
      throw new IpcError(vaultErrorCodes.VAULT_REVEAL_FORBIDDEN, 'This credential cannot be revealed')
    }
    return this.decrypt(row)
  }

  private writeSecretTx(tx: Pick<DbType, 'insert'>, key: Buffer, identity: VaultSecretIdentity, value: string) {
    const plaintext = Buffer.from(value)
    try {
      const envelope = encryptSecretPayload(key, identity, plaintext)
      const maskedHint =
        identity.schemaType === 'mcp.url'
          ? maskMcpUrl(value)
          : identity.partition !== 'preferences' &&
              isSecretRevealable(identity.partition, identity.schemaType) &&
              identity.schemaType !== 'mcp.arg' &&
              identity.schemaType !== 'provider.aws' &&
              identity.schemaType !== 'provider.gcp'
            ? formatMaskedHint(value)
            : null
      const updated = { ...identity, ...envelope, maskedHint }
      tx.insert(vaultSecretTable)
        .values(updated)
        .onConflictDoUpdate({
          target: [vaultSecretTable.partition, vaultSecretTable.secretKey],
          set: updated
        })
        .run()
      return makeVaultRef(identity.partition, identity.secretKey)
    } finally {
      plaintext.fill(0)
    }
  }

  deleteSecretTx(
    tx: Pick<DbType, 'delete'>,
    { partition, secretKey }: Pick<VaultTarget, 'partition' | 'secretKey'>
  ): void {
    this.assertWritable()
    tx.delete(vaultSecretTable).where(matchSecret(partition, secretKey)).run()
  }

  deleteSecretScopeTx(tx: Pick<DbType, 'delete'>, partition: VaultPartition, segments: string[]): void {
    const prefix = encodeVaultSecretKey(segments)
    this.assertWritable()
    const { secretKey } = vaultSecretTable
    tx.delete(vaultSecretTable)
      .where(
        and(
          eq(vaultSecretTable.partition, partition),
          sql`(${secretKey} = ${prefix} COLLATE BINARY OR (${secretKey} >= ${prefix} || '/' COLLATE BINARY AND ${secretKey} < ${prefix} || '0' COLLATE BINARY))`
        )
      )
      .run()
  }
}
