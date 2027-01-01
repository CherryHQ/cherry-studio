import { randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, writeFileSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, open, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import { safeStorage } from 'electron'
import * as z from 'zod'

import { application } from '@application'
import { type PreferenceSyncState, type SyncRecovery, syncRecoverySchema } from '@data/preferenceSyncState'
import { officialPairingRequestSchema } from '@shared/data/preference/officialSyncPairingSchemas'
import { officialSyncEnrollmentSchema } from '@shared/data/preference/officialSyncSchemas'
import {
  type SelfHostedSyncEnrollment,
  selfHostedSyncEnrollmentSchema,
  type SelfHostedSyncTarget,
  selfHostedSyncTargetSchema
} from '@shared/data/preference/selfHostedSyncSchemas'
import { IpcError } from '@shared/ipc/errors/IpcError'
import { preferenceSyncErrorCodes } from '@shared/ipc/errors/preferenceSync'

import type { OfficialPairingDraft } from './officialPreferenceSyncPairing'

export function hasOfficialSyncAccountHold(): boolean {
  const marker = application.getPath('feature.preference_sync.account_hold_file')
  return lstatSync(marker, { throwIfNoEntry: false }) !== undefined
}

export function recordOfficialSyncAccountHold(): void {
  if (hasOfficialSyncAccountHold()) return
  const marker = application.getPath('feature.preference_sync.account_hold_file')
  mkdirSync(dirname(marker), { recursive: true, mode: 0o700 })
  writeFileSync(marker, '', { flag: 'wx', mode: 0o600, flush: true })
}

const settingsSchema = z.strictObject({
  version: z.literal(1),
  enabled: z.boolean(),
  enrollment: selfHostedSyncEnrollmentSchema
})
export type SelfHostedSyncSettings = z.infer<typeof settingsSchema>

const officialSettingsSchema = z.strictObject({
  version: z.literal(2),
  enabled: z.boolean(),
  enrollment: officialSyncEnrollmentSchema
})
const syncSettingsSchema = z.discriminatedUnion('version', [settingsSchema, officialSettingsSchema])
export type OfficialSyncSettings = z.infer<typeof officialSettingsSchema>
export type SyncSettings = z.infer<typeof syncSettingsSchema>
const officialBootstrapSchema = officialSyncEnrollmentSchema.omit({ mode: true, origin: true })
export type OfficialBootstrap = z.infer<typeof officialBootstrapSchema>

const discoverySchema = z.object({
  mode: z.literal('self-hosted'),
  authentication: z.literal('local-device-token'),
  instanceId: selfHostedSyncTargetSchema.shape.instanceId,
  protocolVersions: z.array(z.number().int())
})

const bindingSchema = z.strictObject({
  mode: z.literal('self-hosted'),
  instanceId: selfHostedSyncTargetSchema.shape.instanceId,
  spaceId: selfHostedSyncTargetSchema.shape.spaceId,
  deviceId: selfHostedSyncTargetSchema.shape.deviceId,
  epoch: z.number().int().positive(),
  keyVersion: z.literal(1)
})

export function selfHostedTarget({
  origin,
  instanceId,
  spaceId,
  deviceId
}: SelfHostedSyncEnrollment): SelfHostedSyncTarget {
  return { origin, instanceId, spaceId, deviceId }
}

export async function publishedEpochChange(response: Response, epoch: number): Promise<number | undefined> {
  const published = Number(response.headers.get('Sync-Epoch'))
  if (response.status !== 409 || !Number.isSafeInteger(published) || published <= epoch) return undefined
  const body = await response
    .clone()
    .json()
    .catch(() => undefined)
  return body?.error === 'epoch_changed' ? published : undefined
}

export async function verifySelfHostedEnrollment(
  enrollment: SelfHostedSyncEnrollment,
  signal: AbortSignal,
  epoch = 1,
  allowRecovery = false
) {
  const options = { redirect: 'error' as const }
  const discovery = await fetch(enrollment.origin + '/v1/sync/info', {
    ...options,
    signal: AbortSignal.any([signal, AbortSignal.timeout(5000)])
  })
  if (!discovery.ok) {
    await discovery.body?.cancel()
    throw new Error('Self-hosted sync discovery failed')
  }
  const info = discoverySchema.parse(await discovery.json())
  if (info.instanceId !== enrollment.instanceId || !info.protocolVersions.includes(1))
    throw new Error('Self-hosted sync instance or protocol does not match')

  const response = await fetch(enrollment.origin + '/v1/sync/binding', {
    ...options,
    signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
    headers: {
      Authorization: `Bearer ${enrollment.token}`,
      'Sync-Instance': enrollment.instanceId,
      'Sync-Epoch': String(epoch)
    }
  })
  if (!response.ok) {
    const recovery = allowRecovery && (await publishedEpochChange(response, epoch))
    await response.body?.cancel()
    if (recovery) return recovery
    throw new Error('Self-hosted sync device was not authorized')
  }
  const binding = bindingSchema.parse(await response.json())
  if (
    binding.instanceId !== enrollment.instanceId ||
    binding.spaceId !== enrollment.spaceId ||
    binding.deviceId !== enrollment.deviceId ||
    binding.epoch !== epoch
  )
    throw new Error('Self-hosted sync enrollment does not match the server binding')
  return undefined
}

let keyStorePending = false
const keyStoreTimeoutMs = 30_000
const maxRecoveryBytes = 64 * 1024 * 1024

function keyStoreUnavailable(): IpcError {
  return new IpcError(
    preferenceSyncErrorCodes.KEY_STORE_UNAVAILABLE,
    'OS-protected sync credential storage is unavailable'
  )
}

async function withOsKeyStore<T>(signal: AbortSignal, operation: () => Promise<T>): Promise<T> {
  signal.throwIfAborted()
  if (keyStorePending) throw keyStoreUnavailable()
  keyStorePending = true
  const deadline = new AbortController()
  const waiting = AbortSignal.any([signal, deadline.signal])
  const timer = setTimeout(() => deadline.abort(keyStoreUnavailable()), keyStoreTimeoutMs)
  const { promise: interrupted, reject } = Promise.withResolvers<never>()
  const interrupt = () => reject(waiting.reason)
  waiting.addEventListener('abort', interrupt, { once: true })
  const work = async () => {
    try {
      const available =
        process.platform === 'linux'
          ? safeStorage.isEncryptionAvailable() && safeStorage.getSelectedStorageBackend() !== 'basic_text'
          : await safeStorage.isAsyncEncryptionAvailable()
      if (!available || waiting.aborted) throw keyStoreUnavailable()
      return await operation()
    } catch {
      throw keyStoreUnavailable()
    } finally {
      // The command can end before the OS request. Keep other requests out until it settles.
      keyStorePending = false
    }
  }
  try {
    return await Promise.race([work(), interrupted])
  } finally {
    clearTimeout(timer)
    waiting.removeEventListener('abort', interrupt)
  }
}

function requireProtectedSyncCredentials(sealed: Buffer): Buffer {
  if (process.platform === 'linux' && !sealed.subarray(0, 3).equals(Buffer.from('v11')))
    throw new Error('OS-protected sync encryption is unavailable')
  return sealed
}

async function readSealedSyncFile<T extends z.ZodType>(
  file: string,
  schema: T,
  signal: AbortSignal
): Promise<z.output<T> | undefined> {
  let sealed: Buffer
  try {
    sealed = await readFile(file, { signal })
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return
    throw error
  }
  return schema.parse(await openSealedSyncData(sealed, signal))
}

async function openSealedSyncData(sealed: Buffer, signal: AbortSignal): Promise<unknown> {
  const protectedCredentials = requireProtectedSyncCredentials(sealed)
  const { result } = await withOsKeyStore(signal, () => safeStorage.decryptStringAsync(protectedCredentials))
  return JSON.parse(result)
}

export function readSyncSettings(signal: AbortSignal): Promise<SyncSettings | undefined> {
  return readSealedSyncFile(application.getPath('feature.preference_sync.credentials_file'), syncSettingsSchema, signal)
}

export function readOfficialBootstrap(signal: AbortSignal) {
  return readSealedSyncFile(
    application.getPath('feature.preference_sync.bootstrap_file'),
    officialBootstrapSchema,
    signal
  )
}

export function saveOfficialBootstrap(bootstrap: OfficialBootstrap, signal: AbortSignal) {
  return saveSealedSyncFile(application.getPath('feature.preference_sync.bootstrap_file'), bootstrap, signal)
}

export function clearOfficialBootstrap() {
  return rm(application.getPath('feature.preference_sync.bootstrap_file'), { force: true })
}

const officialPairingDraftSchema = z.strictObject({
  version: z.literal(1),
  sessionId: z.uuid(),
  request: officialPairingRequestSchema,
  identity: z.string().min(1).max(8192)
})

export function readOfficialPairingDraft(signal: AbortSignal) {
  return readSealedSyncFile(
    application.getPath('feature.preference_sync.pairing_file'),
    officialPairingDraftSchema,
    signal
  )
}

export function saveOfficialPairingDraft(draft: OfficialPairingDraft, sessionId: string, signal: AbortSignal) {
  const data = officialPairingDraftSchema.parse({ version: 1, sessionId, ...draft })
  return saveSealedSyncFile(application.getPath('feature.preference_sync.pairing_file'), data, signal)
}

export function clearOfficialPairingDraft() {
  return rm(application.getPath('feature.preference_sync.pairing_file'), { force: true })
}

export function saveSyncSettings(
  settings: SyncSettings,
  signal: AbortSignal,
  createRecoveryPoint = false
): Promise<void> {
  return saveSealedSyncFile(
    application.getPath('feature.preference_sync.credentials_file'),
    settings,
    signal,
    createRecoveryPoint
  )
}

export async function saveSyncRecovery(
  target: SyncRecovery['target'],
  state: PreferenceSyncState,
  signal: AbortSignal
): Promise<string> {
  const {
    epoch,
    cursor,
    checkpoint,
    revisions,
    pending,
    frozen,
    deferredBatches,
    conflicts,
    localOnlyPrompts,
    providersAtSchema14,
    modelsAtSchema14,
    deletedProviders,
    purgedProviders,
    needsRebindProviders,
    deletedModels,
    purgedModels,
    needsRebindModels,
    restoreFollowUps,
    purgeFollowUps
  } = state
  const heldEntities = [...new Set(state.heldPullBatches.flatMap(({ entities }) => entities))]
  const destination = application.getPath('feature.preference_sync.recovery', `sync-changes-${randomUUID()}.enc`)
  const data = syncRecoverySchema.parse({
    version: 1,
    ...(epoch > 1 ? { epoch } : {}),
    target,
    cursor,
    checkpoint,
    revisions,
    pending,
    frozen,
    deferredBatches,
    conflicts,
    localOnlyPrompts,
    providersAtSchema14,
    modelsAtSchema14,
    deletedProviders,
    purgedProviders,
    needsRebindProviders,
    deletedModels,
    purgedModels,
    needsRebindModels,
    restoreFollowUps,
    purgeFollowUps,
    heldEntities
  })
  await saveSealedSyncFile(destination, data, signal, false, maxRecoveryBytes)
  return destination
}

export async function readSyncRecovery(path: string, signal: AbortSignal) {
  signal.throwIfAborted()
  const file = await open(path, 'r')
  try {
    const stat = await file.stat()
    if (!stat.isFile() || !stat.size || stat.size > maxRecoveryBytes)
      throw new Error('Invalid preference sync recovery file')
    const sealed = Buffer.allocUnsafe(stat.size + 1)
    const { bytesRead } = await file.read({ buffer: sealed, length: sealed.length, position: 0 })
    if (bytesRead !== stat.size) throw new Error('Preference sync recovery file changed')
    return syncRecoverySchema.parse(await openSealedSyncData(sealed.subarray(0, bytesRead), signal))
  } finally {
    await file.close()
  }
}

async function saveSealedSyncFile(
  file: string,
  data: object,
  signal: AbortSignal,
  createRecoveryPoint = false,
  maxBytes?: number
): Promise<void> {
  const sealed = requireProtectedSyncCredentials(
    await withOsKeyStore(signal, () => safeStorage.encryptStringAsync(JSON.stringify(data)))
  )
  if (maxBytes !== undefined && sealed.length > maxBytes) throw new Error('Preference sync recovery file is too large')
  signal.throwIfAborted()
  if (createRecoveryPoint) await saveSyncEnrollmentRecoveryPoint(signal)
  signal.throwIfAborted()
  await mkdir(dirname(file), { recursive: true, mode: 0o700 })
  const temp = `${file}.${randomUUID()}.tmp`
  try {
    await writeFile(temp, sealed, { flag: 'wx', mode: 0o600, flush: true, signal })
    signal.throwIfAborted()
    await rename(temp, file)
  } finally {
    await rm(temp, { force: true })
  }
}

async function saveSyncEnrollmentRecoveryPoint(signal: AbortSignal): Promise<void> {
  const root = application.getPath('feature.preference_sync.recovery')
  await mkdir(root, { recursive: true, mode: 0o700 })
  const folder = await mkdtemp(join(root, 'before-first-link-'))
  const snapshot = join(folder, 'cherrystudio.sqlite')
  try {
    signal.throwIfAborted()
    application.get('DbService').createSnapshot(snapshot)
    await chmod(snapshot, 0o600)
  } catch (error) {
    await rm(folder, { recursive: true, force: true })
    throw error
  }
}
