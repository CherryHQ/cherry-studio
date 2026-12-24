import { randomBytes, timingSafeEqual } from 'node:crypto'

import { and, count, eq, sql } from 'drizzle-orm'

import { application } from '@application'
import { notifyDataApiDataChange } from '@data/dataApiDataChange'
import { appStateTable } from '@data/db/schemas/appState'
import { vaultKeySlotTable, vaultSecretTable } from '@data/db/schemas/vault'
import type { DbOrTx } from '@data/db/types'
import { formatMaskedHint } from '@data/vault/vaultMask'
import {
  clearVaultBusinessRefsTx,
  hasBusinessVaultRefs,
  migrateVaultCredentialsTx,
  readVaultMeta,
  type VaultMeta,
  vaultMetaKey
} from '@data/vault/vaultMigration'
import { assertExpectedVaultRef, isSecretRevealable, isVaultRef, makeVaultRef } from '@data/vault/vaultRefs'
import { loggerService } from '@logger'
import { BaseService, Injectable, Phase, Priority, ServicePhase } from '@main/core/lifecycle'
import { IpcError } from '@shared/ipc/errors/IpcError'
import type { VaultOsKeyStore, VaultPartition, VaultRecoveryKind, VaultStatus } from '@shared/ipc/schemas/vault'

import { OsKeyStore } from './osKeyStore'
import {
  computeVmkFingerprint,
  decryptSecretPayload,
  encryptSecretPayload,
  generateRecoveryCode,
  type VaultSecretIdentity,
  unwrapVmkWithSecret,
  wrapVmkWithSecret
} from './vaultCrypto'

type Slot = typeof vaultKeySlotTable.$inferInsert
const logger = loggerService.withContext('VaultService')

export class VaultLockedError extends IpcError {
  constructor(unavailable = false) {
    super(
      unavailable ? 'VAULT_UNAVAILABLE' : 'VAULT_LOCKED',
      unavailable ? 'Set a vault passphrase first' : 'Unlock the credential vault first'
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
  private mutating = false
  private readonly unlockCallbacks = new Set<() => void | Promise<void>>()
  private readonly resetCleaners = new Set<(tx: DbOrTx) => void>()

  constructor(private readonly keyStore = new OsKeyStore()) {
    super()
  }

  private get dbService() {
    return application.get('DbService')
  }

  protected override async onInit() {
    this.running = true
    try {
      await this.change(() => this.initialize())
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
    if (!this.running) throw new IpcError('VAULT_STOPPED', 'Credential vault has stopped')
  }

  private async change<T>(operation: () => Promise<T>): Promise<T> {
    this.assertRunning()
    if (this.mutating) throw new IpcError('VAULT_BUSY', 'A vault operation is in progress')
    this.mutating = true
    try {
      return await operation()
    } finally {
      this.mutating = false
    }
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

  private setSlot(tx: DbOrTx, slot: Slot) {
    tx.insert(vaultKeySlotTable)
      .values(slot)
      .onConflictDoUpdate({
        target: vaultKeySlotTable.kind,
        set: { wrappedVmk: slot.wrappedVmk, salt: slot.salt ?? null, backendHint: slot.backendHint ?? null }
      })
      .run()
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
        await this.adoptKey(key)
      } finally {
        if (key !== this.vmk) key.fill(0)
      }
      return
    }
    if (this.hasVaultData(db)) return
    this.status = 'unavailable'
    if (this.osStatus.available) await this.initializeNew()
  }

  private async initializeNew(passphrase?: string) {
    const key = randomBytes(32)
    try {
      const slots: Slot[] = []
      if (this.osStatus.available) {
        try {
          slots.push(await this.createOsSlot(key))
        } catch {
          this.osStatus = { ...this.osStatus, available: false, reason: 'slot_binding_failed' }
        }
      }
      if (passphrase !== undefined) {
        slots.push({ kind: 'passphrase', ...(await wrapVmkWithSecret(key, passphrase, 'passphrase')) })
      }
      this.assertRunning()
      if (!slots.length) return
      this.dbService.withWriteTx((tx) => {
        if (readVaultMeta(tx) || this.hasVaultData(tx)) throw new VaultLockedError()
        const value: VaultMeta = {
          version: 1,
          vmkFingerprint: computeVmkFingerprint(key),
          migrationV1CompletedAt: null
        }
        tx.insert(appStateTable).values({ key: vaultMetaKey, value }).run()
        for (const slot of slots) this.setSlot(tx, slot)
      })
      await this.adoptKey(key)
    } finally {
      if (key !== this.vmk) key.fill(0)
    }
  }

  private async adoptKey(key: Buffer) {
    this.forgetKey()
    this.vmk = key
    try {
      this.migrateLegacyCredentials()
    } catch (error) {
      this.status = 'locked'
      this.forgetKey()
      throw error
    }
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

  registerResetCleaner(callback: (tx: DbOrTx) => void): () => void {
    this.resetCleaners.add(callback)
    return () => this.resetCleaners.delete(callback)
  }

  migrateLegacyCredentials(): void {
    this.requireKey()
    this.dbService.withWriteTx((tx) =>
      migrateVaultCredentialsTx(tx, (partition, secretKey, schemaType, value) =>
        this.putTx(tx, { partition, secretKey, schemaType, version: 1 }, value)
      )
    )
  }

  get isLocked(): boolean {
    return this.status === 'locked'
  }

  assertWritable(): void {
    this.requireKey()
  }

  readStoredTx(tx: DbOrTx, partition: VaultPartition, secretKey: string, value: string): string {
    if (this.isLocked) throw new VaultLockedError()
    if (!isVaultRef(value)) return value
    assertExpectedVaultRef(value, partition, secretKey)
    return this.readTx(tx, partition, secretKey)
  }

  getMaskedHint(partition: VaultPartition, secretKey: string): string | null {
    return (
      this.dbService
        .getDb()
        .select({ hint: vaultSecretTable.maskedHint })
        .from(vaultSecretTable)
        .where(matchSecret(partition, secretKey))
        .get()?.hint ?? null
    )
  }

  getStatus(): VaultStatus {
    const db = this.dbService.getDb()
    const kinds = new Set(
      db
        .select({ kind: vaultKeySlotTable.kind })
        .from(vaultKeySlotTable)
        .all()
        .map(({ kind }) => kind)
    )
    return {
      status: this.status,
      osKeyStore: { ...this.osStatus },
      hasPassphraseSlot: kinds.has('passphrase'),
      hasRecoveryCodeSlot: kinds.has('recovery-code'),
      secretCount: db.select({ count: count() }).from(vaultSecretTable).get()?.count ?? 0,
      needsRecoveryUnlock: this.status === 'locked'
    }
  }

  private broadcastStatus(): VaultStatus {
    const status = this.getStatus()
    application.get('IpcApiService').broadcast('vault.status_changed', status)
    return status
  }

  listSecrets() {
    const { partition, secretKey, schemaType, displayName, maskedHint, updatedAt } = vaultSecretTable
    return this.dbService
      .getDb()
      .select({ partition, secretKey, schemaType, displayName, maskedHint, updatedAt })
      .from(vaultSecretTable)
      .orderBy(partition, secretKey)
      .all()
      .map((row) => ({
        ...row,
        revealable: isSecretRevealable(row.partition, row.schemaType)
      }))
  }

  private decrypt(row: typeof vaultSecretTable.$inferSelect) {
    const plaintext = decryptSecretPayload(this.requireKey(), row, row)
    try {
      return plaintext.toString('utf8')
    } finally {
      plaintext.fill(0)
    }
  }

  readTx(tx: DbOrTx, partition: VaultPartition, secretKey: string): string {
    this.requireKey()
    const row = tx.select().from(vaultSecretTable).where(matchSecret(partition, secretKey)).get()
    if (!row) throw new Error('Vault secret is missing')
    return this.decrypt(row)
  }

  revealSecret(partition: VaultPartition, secretKey: string): string {
    this.requireKey()
    const row = this.dbService.getDb().select().from(vaultSecretTable).where(matchSecret(partition, secretKey)).get()
    if (!row || !isSecretRevealable(partition, row.schemaType)) {
      throw new IpcError('VAULT_REVEAL_FORBIDDEN', 'This credential cannot be revealed')
    }
    return this.decrypt(row)
  }

  putTx(tx: DbOrTx, identity: VaultSecretIdentity, value: string, displayName: string | null = null): string {
    const key = this.requireKey()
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

  deleteTx(tx: DbOrTx, partition: VaultPartition, secretKey: string): void {
    this.requireKey()
    tx.delete(vaultSecretTable).where(matchSecret(partition, secretKey)).run()
  }

  deletePrefixTx(tx: Pick<DbOrTx, 'delete'>, partition: VaultPartition, prefix: string): void {
    this.requireKey()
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

  private async verifyRecoverySecret(secret: string, kind: VaultRecoveryKind): Promise<Buffer> {
    const db = this.dbService.getDb()
    const slot = this.slot(db, kind)
    let key: Buffer | undefined
    try {
      const meta = readVaultMeta(db)
      if (!slot?.salt || !meta) throw new Error('Recovery slot unavailable')
      key = await unwrapVmkWithSecret(slot.wrappedVmk, slot.salt, secret, kind)
      if (!this.matchesVmk(key, meta)) throw new Error('Recovery key fingerprint mismatch')
      return key
    } catch {
      key?.fill(0)
      throw new IpcError('VAULT_RECOVERY_FAILED', 'The recovery credential could not unlock the vault')
    }
  }

  async unlock(secret: string, kind: VaultRecoveryKind): Promise<VaultStatus> {
    return this.change(async () => {
      const key = await this.verifyRecoverySecret(secret, kind)
      try {
        this.assertRunning()
        this.osStatus = await this.keyStore.probe()
        if (this.osStatus.available) {
          try {
            const slot = await this.createOsSlot(key)
            this.assertRunning()
            this.setSlot(this.dbService.getDb(), slot)
          } catch {
            this.osStatus = { ...this.osStatus, reason: 'slot_binding_failed' }
            logger.warn('Could not bind recovered vault key to the OS key store')
          }
        }
        this.assertRunning()
        await this.adoptKey(key)
        return this.getStatus()
      } finally {
        if (key !== this.vmk) key.fill(0)
      }
    })
  }

  async setPassphrase(passphrase: string, currentPassphrase?: string): Promise<VaultStatus> {
    return this.change(async () => {
      if (this.status === 'unavailable') {
        await this.initializeNew(passphrase)
        return this.getStatus()
      }
      const key = this.requireKey()
      if (this.slot(this.dbService.getDb(), 'passphrase')) {
        if (!currentPassphrase) throw new IpcError('VAULT_PASSPHRASE_REQUIRED', 'Enter the current vault passphrase')
        const verified = await this.verifyRecoverySecret(currentPassphrase, 'passphrase')
        verified.fill(0)
        this.assertRunning()
      }
      const slot = await wrapVmkWithSecret(key, passphrase, 'passphrase')
      this.assertRunning()
      this.setSlot(this.dbService.getDb(), { kind: 'passphrase', ...slot })
      return this.broadcastStatus()
    })
  }

  async removePassphrase(): Promise<VaultStatus> {
    return this.change(async () => {
      const key = this.requireKey()
      const slot = this.slot(this.dbService.getDb(), 'os-keychain')
      try {
        if (!slot) throw new Error('OS key store slot is missing')
        const verified = await this.keyStore.unseal(slot.wrappedVmk)
        try {
          if (!verified.equals(key)) throw new Error('Wrong OS key store key')
        } finally {
          verified.fill(0)
        }
      } catch {
        throw new IpcError('VAULT_KEY_STORE_REQUIRED', 'A working OS key store is required to remove the passphrase')
      }
      this.assertRunning()
      this.dbService.getDb().delete(vaultKeySlotTable).where(eq(vaultKeySlotTable.kind, 'passphrase')).run()
      return this.broadcastStatus()
    })
  }

  async generateRecoveryCode(): Promise<{ recoveryCode: string }> {
    return this.change(async () => {
      const key = this.requireKey()
      const recoveryCode = generateRecoveryCode()
      const slot = await wrapVmkWithSecret(key, recoveryCode, 'recovery-code')
      this.assertRunning()
      this.setSlot(this.dbService.getDb(), { kind: 'recovery-code', ...slot })
      this.broadcastStatus()
      return { recoveryCode }
    })
  }

  async resetVault(): Promise<VaultStatus> {
    return this.change(async () => {
      this.dbService.withWriteTx((tx) => {
        clearVaultBusinessRefsTx(tx)
        for (const clean of this.resetCleaners) clean(tx)
        tx.delete(vaultSecretTable).run()
        tx.delete(vaultKeySlotTable).run()
        tx.delete(appStateTable).where(eq(appStateTable.key, vaultMetaKey)).run()
      })
      this.forgetKey()
      await this.initialize()
      if (this.status !== 'unlocked') await this.coordinateBusinessState()
      notifyDataApiDataChange([
        { endpoint: '/providers', kind: 'projection' },
        { endpoint: '/providers/:providerId' },
        { endpoint: '/providers/:providerId/api-keys' },
        { endpoint: '/providers/:providerId/auth-config' },
        { endpoint: '/agent-channels', kind: 'projection' },
        { endpoint: '/agent-channels/:channelId' },
        { endpoint: '/mcp-servers', kind: 'projection' },
        { endpoint: '/mcp-servers/:id' }
      ])
      return this.getStatus()
    })
  }
}
