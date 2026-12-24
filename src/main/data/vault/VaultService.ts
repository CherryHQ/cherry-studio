import { randomBytes, timingSafeEqual } from 'node:crypto'

import Database from 'better-sqlite3'
import { and, eq, sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/better-sqlite3'

import { application } from '@application'
import { checkpointTruncateAssert } from '@data/db/restore/checkpoint'
import { appStateTable } from '@data/db/schemas/appState'
import { vaultKeySlotTable, vaultSecretTable } from '@data/db/schemas/vault'
import type { DbOrTx, DbType } from '@data/db/types'
import { loggerService } from '@logger'
import { BaseService, Injectable, Phase, Priority, ServicePhase } from '@main/core/lifecycle'
import { IpcError } from '@shared/ipc/errors/IpcError'
import { VaultErrorCode } from '@shared/ipc/errors/vault'
import type { VaultOsKeyStore, VaultPartition, VaultStatus } from '@shared/ipc/schemas/vault'
import { type VaultTarget, encodeVaultSecretKey, MASKED_VAULT_SECRET } from '@shared/utils/vault'
import { isVaultRef, makeVaultRef } from '@shared/utils/vault'

import { PreferenceService } from '../PreferenceService'
import { agentChannelService } from '../services/AgentChannelService'
import { mcpServerService } from '../services/McpServerService'
import { pluginStorageService } from '../services/PluginStorageService'
import { providerService } from '../services/ProviderService'
import { OsKeyStore } from './OsKeyStore'
import {
  computeVmkFingerprint,
  decryptSecretPayload,
  encryptSecretPayload,
  type VaultSecretIdentity
} from './vaultCrypto'
import { maskSecret, formatMaskedHint } from './vaultMask'
import {
  type TransformVaultCredentials,
  hasBusinessVaultRefs,
  migrateVaultCredentialsTx,
  readVaultMeta,
  type VaultMeta,
  vaultMetaKey
} from './vaultMigration'
import { assertExpectedVaultRef, isSecretRevealable } from './vaultRefs'

function transformBusinessCredentialsTx(tx: DbOrTx, transform: TransformVaultCredentials) {
  providerService.transformVaultCredentialsTx(tx, transform)
  mcpServerService.transformVaultCredentialsTx(tx, transform)
  PreferenceService.transformVaultCredentialsTx(tx, transform)
  agentChannelService.transformVaultCredentialsTx(tx, transform)
  pluginStorageService.transformVaultCredentialsTx(tx, transform)
}
type Slot = typeof vaultKeySlotTable.$inferInsert
const logger = loggerService.withContext('VaultService')

export class VaultLockedError extends IpcError {
  constructor(unavailable = false) {
    super(
      unavailable ? VaultErrorCode.VAULT_UNAVAILABLE : VaultErrorCode.VAULT_LOCKED,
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
  private status: VaultStatus['status'] = 'locked'
  private osStatus: VaultOsKeyStore = { available: false, backend: process.platform }
  private running = false
  private readonly unlockCallbacks = new Set<() => void | Promise<void>>()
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
      this.broadcastStatus()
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
    if (!this.running) throw new IpcError(VaultErrorCode.VAULT_STOPPED, 'Credential vault has stopped')
  }

  private requireKey() {
    if (!this.vmk) throw new VaultLockedError(this.status === 'unavailable')
    return this.vmk
  }

  private matchesVmk(key: Buffer, meta: VaultMeta) {
    return timingSafeEqual(Buffer.from(computeVmkFingerprint(key), 'hex'), Buffer.from(meta.vmkFingerprint, 'hex'))
  }

  private slot(tx: DbOrTx, kind: Slot['kind']) {
    return tx.select().from(vaultKeySlotTable).where(eq(vaultKeySlotTable.kind, kind)).get()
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
    const osSlot = this.slot(db, 'os-keychain')
    if (meta) {
      if (!osSlot || !this.osStatus.available) return
      let key: Buffer
      try {
        key = await this.keyStore.unseal(osSlot.wrappedVmk)
      } catch {
        this.osStatus = { ...this.osStatus, reason: 'slot_unlock_failed' }
        return
      }
      try {
        this.assertRunning()
        if (!this.matchesVmk(key, meta)) return
        if (meta.migrationV1CompletedAt === null) this.dbService.withWriteTx((tx) => this.migrateTx(tx, key))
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
      this.dbService.withWriteTx((tx) => this.initializeTx(tx, key, slot))
      await this.adoptKey(key)
    } finally {
      if (key !== this.vmk) key.fill(0)
    }
  }

  private initializeTx(tx: DbOrTx, key: Buffer, slot: Slot) {
    if (readVaultMeta(tx) || this.hasVaultData(tx)) throw new VaultLockedError()
    const value: VaultMeta = { version: 1, vmkFingerprint: computeVmkFingerprint(key), migrationV1CompletedAt: null }
    tx.insert(appStateTable).values({ key: vaultMetaKey, value }).run()
    tx.insert(vaultKeySlotTable).values(slot).run()
    this.migrateTx(tx, key)
  }

  private migrateTx(tx: DbOrTx, key: Buffer) {
    migrateVaultCredentialsTx(
      tx,
      (partition, secretKey, schemaType, value) =>
        this.writeSecretTx(tx, key, { partition, secretKey, schemaType, version: 1 }, value),
      transformBusinessCredentialsTx
    )
  }

  async prepareBackupDatabase(path: string, operation: 'export' | 'restore') {
    const sqlite = new Database(path, { fileMustExist: true })
    try {
      sqlite.pragma('secure_delete = ON')
      const db = drizzle({ client: sqlite, casing: 'snake_case' })
      if (operation === 'export') this.exportBackup(db)
      else {
        // Backups from before migration 0066 go through the normal preboot migrations.
        if (
          !sqlite
            .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name IN ('vault_secret','vault_key_slot')")
            .get()
        )
          return
        await this.prepareRestore(db)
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
      transformBusinessCredentialsTx(
        tx,
        (partition, id) => (path, schemaType, value) =>
          this.getSecretTx(tx, { partition, secretKey: encodeVaultSecretKey([...id, ...path]), schemaType }, value)
      )
      if (hasBusinessVaultRefs(tx)) throw new Error('Backup contains unresolved credential references')
      tx.delete(vaultSecretTable).run()
      tx.delete(vaultKeySlotTable).run()
      tx.delete(appStateTable).where(eq(appStateTable.key, vaultMetaKey)).run()
    })
  }

  private async prepareRestore(db: DbType) {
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
    } finally {
      key.fill(0)
    }
  }

  private async adoptKey(key: Buffer) {
    this.forgetKey()
    this.vmk = key
    this.status = 'unlocked'
    await this.coordinateBusinessState()
  }

  private async coordinateBusinessState() {
    const notifyPreferences = application.getExisting('PreferenceService')?.refreshVaultPreferences()
    for (const callback of this.unlockCallbacks) {
      if (!this.running) return
      try {
        await callback()
      } catch {
        logger.warn('Vault unlock coordination failed')
      }
    }
    if (this.running) {
      this.broadcastStatus()
      await notifyPreferences?.()
    }
  }

  registerOnUnlocked(callback: () => void | Promise<void>): () => void {
    this.unlockCallbacks.add(callback)
    return () => this.unlockCallbacks.delete(callback)
  }

  migrateLegacyCredentials(): void {
    this.dbService.withWriteTx((tx) => this.migrateTx(tx, this.requireKey()))
  }

  private get usesLegacyStorage() {
    return this.status === 'unavailable' && this.osStatus.reason === 'insecure_backend'
  }

  get canBackUpRemotely() {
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
      if (value.startsWith(MASKED_VAULT_SECRET)) {
        if (!previous) throw new Error('Invalid masked credential')
        if (isVaultRef(previous)) assertExpectedVaultRef(previous, partition, secretKey)
        const hint = partition === 'preferences' ? null : this.getMaskedHintTx(tx, target)
        if (value !== maskSecret(previous, hint)) throw new Error('Invalid masked credential')
        return previous
      }
    }
    if (this.usesLegacyStorage) return value
    return this.putTx(tx, { ...target, version: 1 }, value)
  }
  getStatus(): VaultStatus {
    return { status: this.status, osKeyStore: { ...this.osStatus } }
  }

  private broadcastStatus(): VaultStatus {
    const status = this.getStatus()
    application.get('IpcApiService').broadcast('vault.status_changed', status)
    return status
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
    this.requireKey()
    const row = this.dbService.getDb().select().from(vaultSecretTable).where(matchSecret(partition, secretKey)).get()
    if (!row || !isSecretRevealable(partition, row.schemaType)) {
      throw new IpcError(VaultErrorCode.VAULT_REVEAL_FORBIDDEN, 'This credential cannot be revealed')
    }
    return this.decrypt(row)
  }

  putTx(
    tx: Pick<DbType, 'insert'>,
    identity: VaultSecretIdentity,
    value: string,
    displayName: string | null = null
  ): string {
    return this.writeSecretTx(tx, this.requireKey(), identity, value, displayName)
  }

  private writeSecretTx(
    tx: Pick<DbType, 'insert'>,
    key: Buffer,
    identity: VaultSecretIdentity,
    value: string,
    displayName: string | null = null
  ) {
    const plaintext = Buffer.from(value)
    try {
      const envelope = encryptSecretPayload(key, identity, plaintext)
      const maskedHint =
        isSecretRevealable(identity.partition, identity.schemaType) &&
        identity.schemaType !== 'mcp.url' &&
        identity.schemaType !== 'mcp.arg' &&
        identity.schemaType !== 'provider.aws' &&
        identity.schemaType !== 'provider.gcp'
          ? formatMaskedHint(value)
          : null
      const updated = { ...identity, ...envelope, displayName, maskedHint }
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
          sql`(${secretKey} = ${prefix} COLLATE BINARY OR substr(${secretKey}, 1, length(${prefix}) + 1) = ${prefix} || '/' COLLATE BINARY)`
        )
      )
      .run()
  }
}
