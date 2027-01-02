import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  hkdfSync,
  randomBytes,
  randomUUID
} from 'node:crypto'
import { realpathSync } from 'node:fs'
import { isAbsolute, relative, sep } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

import { dialog, powerMonitor, shell } from 'electron'
import { isEqual } from 'es-toolkit/compat'
import WebSocket from 'ws'
import * as z from 'zod'

import { application } from '@application'
import { preRestoreSyncDatabasePath, readPreRestoreSyncState } from '@data/db/restore/preferenceSyncRestore'
import type { DbOrTx } from '@data/db/types'
import {
  isVoiceLanguageReference,
  referencedCustomLanguageCodes,
  syncTranslateLanguage,
  translateLanguageEntityKey,
  translateSelectionKey,
  type VoiceSyncAvailability,
  type VoiceSyncLanguages
} from '@data/preferenceSyncReferences'
import {
  findFrozenSyncEdit,
  getSyncPromptBindingIdentity,
  isSyncPromptBindingBlocked,
  isAgentSyncRecord,
  isAssistantGenerationSyncRecord,
  isAssistantSyncRecord,
  isDeferredModelReady,
  isDeferredModelRestoreReady,
  getPreferenceSchemaVersion,
  getPreferenceSyncWorkCounts,
  getGroupSyncAction,
  type HeldPreferenceSyncBatchRef,
  heldSyncRequirements,
  holdPreferenceSyncBatch,
  isGroupOrderSyncRecord,
  isGroupSyncRecord,
  isModelLifecycleSyncRecord,
  isModelSettingSyncRecord,
  isModelSyncRecord,
  isPresetModelSyncRecord,
  isPromptBindingSyncRecord,
  isPromptLifecycleSyncRecord,
  isPromptOrderSyncRecord,
  isPromptSyncRecord,
  isProviderEndpointSyncRecord,
  isProviderLifecycleSyncRecord,
  isProviderSyncOrderRecord,
  isProviderSettingSyncRecord,
  isProviderSyncRecord,
  isSyncDefaultModel,
  isSyncPreferenceReference,
  type SyncModel,
  type SyncRecovery,
  type SyncPromptOrder,
  type SyncPromptBinding,
  type PreferenceSyncChange,
  type PreferenceSyncState,
  modelSettingId,
  PROMPT_LIFECYCLE_SCHEMA_VERSION,
  PROMPT_PURGE_SCHEMA_VERSION,
  providerEndpointIdentity,
  providerSettingId,
  readHeldPreferenceSyncBatch,
  readPreferenceSyncState,
  readPreferenceSyncCaptureBinding,
  reviewPreferenceSyncConflict,
  syncAgent,
  syncAssistant,
  syncAssistantGeneration,
  syncGroup,
  syncGroupOrder,
  syncModel,
  syncModelLifecycle,
  syncModelSetting,
  syncPresetModel,
  syncPreferenceRecord,
  syncProviderOrder,
  syncRecordEquivalent,
  syncPrompt,
  syncPromptBinding,
  syncPromptLifecycle,
  syncPromptOrder,
  syncRecord,
  syncProvider,
  syncProviderEndpoint,
  syncProviderLifecycle,
  syncProviderSetting,
  writePreferenceSyncState
} from '@data/preferenceSyncState'
import { agentService } from '@data/services/AgentService'
import { assistantDataService } from '@data/services/AssistantService'
import { groupService } from '@data/services/GroupService'
import { modelService } from '@data/services/ModelService'
import { promptService } from '@data/services/PromptService'
import { providerService } from '@data/services/ProviderService'
import { translateLanguageService } from '@data/services/TranslateLanguageService'
import { loggerService } from '@logger'
import { BaseService, DependsOn, type Disposable, Injectable } from '@main/core/lifecycle'
import { DEV_PROFILE_ROOT } from '@main/core/paths/constants'
import { isDev } from '@main/core/platform'
import type {
  OfficialPairingRequest,
  OfficialPairingResponse
} from '@shared/data/preference/officialSyncPairingSchemas'
import {
  type OfficialSyncEnrollment,
  officialSyncEnrollmentSchema,
  type OfficialSyncTarget
} from '@shared/data/preference/officialSyncSchemas'
import {
  type SelfHostedSyncEnrollment,
  selfHostedSyncEnrollmentSchema,
  type SelfHostedSyncTarget,
  type SyncUploadHold
} from '@shared/data/preference/selfHostedSyncSchemas'
import { IpcError } from '@shared/ipc/errors/IpcError'
import { preferenceSyncErrorCodes } from '@shared/ipc/errors/preferenceSync'
import type { CherryCloudStatus } from '@shared/ipc/schemas/cherryCloud'
import {
  preferenceSyncConflictKey,
  type KeepBothSyncDefinitions,
  type SyncRecoveryPreview,
  type PreferenceSyncStatus,
  type PromptOrderSyncConflict,
  type ResolvePreferenceSyncConflict,
  type ResolvePromptOrderSyncConflict,
  type ResolvePromptSyncConflict
} from '@shared/ipc/schemas/preferenceSync'
import { Sequencer } from '@shared/utils/async'

import { createOfficialPreferenceSyncAccess, requestOfficialSyncEnrollment } from './officialPreferenceSyncAccess'
import {
  approveOfficialSyncPairing,
  type OfficialPairingIdentity,
  OfficialPreferenceSyncPairing
} from './officialPreferenceSyncPairing'
import {
  clearOfficialBootstrap,
  clearOfficialPairingDraft,
  hasOfficialSyncAccountHold,
  type OfficialSyncSettings,
  readOfficialBootstrap,
  readOfficialPairingDraft,
  readSyncRecovery,
  readSyncSettings,
  recordOfficialSyncAccountHold,
  saveOfficialBootstrap,
  saveOfficialPairingDraft,
  saveSyncRecovery,
  saveSyncSettings,
  type SelfHostedSyncSettings,
  selfHostedTarget,
  verifySelfHostedEnrollment,
  publishedEpochChange
} from './preferenceSyncEnrollment'
import { probeVoiceSyncAvailability } from './voiceSyncAvailability'

const logger = loggerService.withContext('PreferenceSyncService')
const identifier = z.string().regex(/^[a-zA-Z0-9._/-]{1,128}$/)
const sequence = z.number().int().nonnegative()
const groupRecord = z.union([syncGroup, syncGroupOrder])
const providerRecord = z.union([syncProviderLifecycle, syncProvider, syncProviderEndpoint, syncProviderSetting])

const modelSchemaVersion = z.union([z.literal(1), z.literal(2), z.literal(3)])
const schemaVersion = z.number().int().positive()
const lifecycleSchemaVersion = 14
type ModelSchemaVersion = z.infer<typeof modelSchemaVersion>

const operation = z.strictObject({
  id: identifier,
  entity: identifier,
  kind: z.enum([
    'preference',
    'user_provider',
    'user_model',
    'agent',
    'assistant',
    'group',
    'prompt',
    'prompt_binding'
  ]),
  action: z.enum(['delete', 'restore', 'purge']).optional(),
  schemaVersion: schemaVersion.optional(),
  base: sequence,
  keyVersion: z.literal(1),
  ciphertext: z.string().max(90000)
})
const frozenBatch = z.object({
  erasureScopes: z.record(identifier, z.array(identifier).max(2)).optional(),
  ops: z.tuple([
    z.object({
      kind: operation.shape.kind,
      action: operation.shape.action,
      schemaVersion: operation.shape.schemaVersion
    })
  ])
})

const incomingOperation = operation.extend({ seq: sequence, revision: sequence })
const incomingChanges = z.array(incomingOperation).max(32)
const pageSchema = z.object({
  upper: sequence,
  upperCheckpoint: z.string().optional(),
  batch: z.object({ first: sequence, last: sequence, checkpoint: z.string().min(1) }).optional(),
  changes: incomingChanges
})
const epochCursor = z.strictObject({ epoch: z.number().int().positive(), after: sequence, checkpoint: z.string() })
const transitionSchema = z.strictObject({
  spaceId: identifier,
  deviceId: identifier,
  instanceId: identifier.optional(),
  keyVersion: z.literal(1),
  from: epochCursor,
  to: epochCursor,
  erasedEntities: z.array(identifier),
  roots: z.array(
    z.strictObject({
      entity: identifier,
      kind: z.enum(['user_provider', 'user_model', 'prompt']),
      revision: z.number().int().positive()
    })
  )
})

const configSchema = z.object({
  url: z.url(),
  space: identifier,
  device: identifier,
  key: z.string().regex(/^[0-9a-fA-F]{64}$/)
})

type Operation = z.infer<typeof operation>
type IncomingOperation = z.infer<typeof incomingOperation>
type PullPage = z.infer<typeof pageSchema>
const syncCapabilitiesSchema = z.object({
  protocolVersion: z.literal(1),
  modelWriteVersion: modelSchemaVersion,
  preferenceWriteVersion: schemaVersion.default(1),
  notifications: z.boolean().default(false),
  erasureScopes: z.boolean().default(false),
  promptErasureScopes: z.boolean().default(false)
})
const notificationSchema = z.object({
  type: z.enum(['ready', 'changed']),
  head: sequence
})
type SyncWriteVersions = Pick<
  z.infer<typeof syncCapabilitiesSchema>,
  'modelWriteVersion' | 'preferenceWriteVersion' | 'erasureScopes' | 'promptErasureScopes'
>
type FrozenEdit = NonNullable<PreferenceSyncState['frozen']>

class SyncBatchSuperseded extends Error {}
type RecoveryEdit = Pick<FrozenEdit, 'baseRevision' | 'preference'>
type RecoveryConflict = { edit: RecoveryEdit; remote: PreferenceSyncChange['preference'] }
type TransportTarget = Omit<z.infer<typeof configSchema>, 'key'> & { key: Buffer; instanceId?: string }
type OfficialAccess = ReturnType<typeof createOfficialPreferenceSyncAccess>
type EnrollmentMode = 'self-hosted' | { accountId: string }
type TransportConfig = TransportTarget & ({ token: string; access?: never } | { token?: never; access: OfficialAccess })
type DevelopmentTransport = TransportTarget & ({ accountId: string } | { token: string })
type SyncNotifications = {
  socket?: WebSocket
  connecting?: boolean
  ready: boolean
  deadline: number
  retryAt: number
  retryDelay: number
  pullRetryDelay: number
  pullAt: number
  lastPullAt: number
}

const connectedPullInterval = 5 * 60_000
const disconnectedPullInterval = 15_000
const uploadRetryFallbackMs = 30_000
const maxUploadRetryMs = 24 * 60 * 60 * 1_000

function getUploadHold(response: Response): SyncUploadHold | undefined {
  if (response.status !== 423 && response.status !== 429) return
  const now = Date.now()
  const header = response.headers.get('Retry-After')?.trim() ?? ''
  const serverTime = Date.parse(response.headers.get('Date') ?? '')
  const delay = /^\d+$/.test(header)
    ? Number(header) * 1_000
    : Date.parse(header) - (Number.isFinite(serverTime) ? serverTime : now)
  const boundedDelay = Number.isFinite(delay) && delay > 0 ? Math.min(delay, maxUploadRetryMs) : uploadRetryFallbackMs
  return {
    reason: response.status === 423 ? 'writes_paused' : 'rate_limited',
    retryAt: now + Math.max(1_000, boundedDelay)
  }
}

function loadDevelopmentTransport(): DevelopmentTransport | undefined {
  if (!isDev || !DEV_PROFILE_ROOT || !process.env.CS_DEV_SYNC_URL) return
  const parsed = configSchema.safeParse({
    url: process.env.CS_DEV_SYNC_URL,
    space: process.env.CS_DEV_SYNC_SPACE,
    device: process.env.CS_DEV_SYNC_DEVICE,
    key: process.env.CS_DEV_SYNC_KEY
  })
  if (!parsed.success) throw new Error('Invalid desktop sync configuration')
  const url = new URL(parsed.data.url)
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || parsed.data.url !== url.origin) {
    throw new Error('Development sync requires a loopback origin')
  }
  const target = { ...parsed.data, url: url.origin, key: Buffer.from(parsed.data.key, 'hex') }
  const accountId = process.env.CS_DEV_SYNC_OFFICIAL_ACCOUNT_ID
  if (accountId !== undefined) {
    const uuid = z.uuid()
    if (
      process.env.CS_DEV_SYNC_TOKEN ||
      ![accountId, target.space, target.device].every((id) => uuid.safeParse(id).success)
    ) {
      throw new Error('Invalid official development sync target')
    }
    return { ...target, accountId }
  }
  const token = process.env.CS_DEV_SYNC_TOKEN
  if (!token) throw new Error('Invalid desktop sync configuration')
  return { ...target, token }
}

function hasIsolatedSyncDatabase(profileRoot: string): boolean {
  const relativePath = relative(realpathSync(profileRoot), realpathSync(application.getPath('app.database.file')))
  return (
    relativePath !== '' && !isAbsolute(relativePath) && relativePath !== '..' && !relativePath.startsWith(`..${sep}`)
  )
}

function associatedData(space: string, op: Omit<Operation, 'ciphertext'>): string {
  const fields: (string | number | { schemaVersion: NonNullable<Operation['schemaVersion']> })[] = [
    1,
    space,
    op.id,
    op.entity,
    op.kind,
    op.base,
    op.keyVersion
  ]
  if (op.action !== undefined) fields.push(op.action)
  if (op.schemaVersion !== undefined) fields.push({ schemaVersion: op.schemaVersion })
  return JSON.stringify(fields)
}

@Injectable('PreferenceSyncService')
@DependsOn(['PreferenceService', 'CherryCloudService', 'VaultService'])
export class PreferenceSyncService extends BaseService {
  private config?: TransportConfig
  private binding = ''
  private transportEpoch = 1
  private entityKey?: Buffer
  private shutdown = new AbortController()
  private readonly bindings: Disposable[] = []
  private captureBinding?: string
  private activeTick?: Promise<void>
  private timer?: Disposable
  private resumeListener?: Disposable
  private notifications?: SyncNotifications
  private pullRequested = false
  private pulledCursor = 0
  private lastError?: string
  private writeCapabilities?: { versions: SyncWriteVersions; checkedAt: number }
  private readonly connectionChanges = new Sequencer()
  private lifecycle = new AbortController()
  private selfHostedSettings?: SelfHostedSyncSettings
  private selfHostedUnavailable = false
  private backupRestore?: NonNullable<PreferenceSyncState['backupRestore']> & { officialAccountId?: string }
  private officialSettings?: OfficialSyncSettings
  private officialCapture?: { binding: string; accountId: string }
  private officialStatus?: CherryCloudStatus
  private officialAccountConflict = false
  private officialScope?: AbortController
  private officialListener?: Disposable
  private readonly officialPairing = new OfficialPreferenceSyncPairing()
  private recoveryPreviewId?: string
  private recoveryPlan?: {
    id: string
    config: TransportConfig
    recovery: SyncRecovery
    ready: RecoveryEdit[]
    conflicts: Map<string, RecoveryConflict>
    reviewed: Set<string>
    expiresAt: number
  }

  protected async onInit(): Promise<void> {
    this.lifecycle = new AbortController()
    this.selfHostedUnavailable = false
    this.backupRestore = undefined
    this.selfHostedSettings = undefined
    this.officialSettings = undefined
    this.officialCapture = undefined
    this.officialStatus = undefined
    this.officialAccountConflict = false
    this.officialScope = undefined
    this.officialListener = undefined
    this.recoveryPreviewId = undefined
    this.recoveryPlan = undefined
    try {
      const saved = readPreferenceSyncCaptureBinding(application.get('DbService').getDb())
      if (saved?.backupRestore) {
        this.backupRestore = { ...saved.backupRestore, officialAccountId: saved.officialCaptureAccountId }
        this.selfHostedUnavailable = true
        return
      }
      const config = loadDevelopmentTransport()
      if (config && DEV_PROFILE_ROOT) {
        if (!hasIsolatedSyncDatabase(DEV_PROFILE_ROOT)) {
          logger.warn('Development sync requires a database inside the isolated profile')
          return
        }
        if ('accountId' in config) {
          await this.watchOfficialDevelopmentTransport(config)
        } else {
          const binding = createHash('sha256')
            .update(JSON.stringify([config.url, config.space, config.device, config.key.toString('hex')]))
            .digest('hex')
          this.startTransport(config, binding)
        }
      } else if (!isDev || !process.env.CS_DEV_SYNC_URL) {
        this.officialAccountConflict = Boolean(saved?.officialAccountConflict) || hasOfficialSyncAccountHold()
        this.selfHostedUnavailable = this.officialAccountConflict
        if (saved?.officialCaptureAccountId) {
          this.officialCapture = { binding: saved.binding, accountId: saved.officialCaptureAccountId }
          this.selfHostedUnavailable = true
          await this.observeOfficialAccount()
        } else if (saved?.selfHostedCapture && !this.officialAccountConflict) {
          // The journal can capture local edits while the OS credential store is locked.
          this.startCapture(saved.binding, 'self-hosted')
          this.selfHostedUnavailable = true
        }
        const signal = this.lifecycle.signal
        void this.restoreSelfHosted(signal).catch(() => {
          if (signal.aborted) return
          this.selfHostedUnavailable = true
          logger.warn('Preference sync could not restore this profile')
        })
      }
    } catch {
      this.selfHostedUnavailable = true
      this.stopCapture()
      await this.stopTransport()
      logger.warn('Preference sync could not start for this profile')
    }
  }

  private officialTarget(enrollment: OfficialSyncEnrollment) {
    const { origin, spaceId, deviceId, accountId, spaceKey } = enrollment
    const target = { url: origin, space: spaceId, device: deviceId, key: Buffer.from(spaceKey, 'hex') }
    const binding = createHash('sha256')
      .update(JSON.stringify(['official', origin, accountId, spaceId, deviceId, target.key.toString('hex')]))
      .digest('hex')
    return { target, binding }
  }

  private holdOfficialProfile(binding: string): void {
    this.officialAccountConflict = true
    try {
      recordOfficialSyncAccountHold()
    } catch {
      logger.warn('Preference sync could not save the account hold outside SQLite')
    }
    try {
      application.get('DbService').withWriteTx((tx) => {
        const state = readPreferenceSyncState(tx, binding)
        if (state.officialAccountConflict) return
        state.officialAccountConflict = true
        writePreferenceSyncState(tx, state)
      })
    } catch {
      logger.warn('Preference sync could not persist an official account change')
    }
  }

  private officialStatusChanged(status: CherryCloudStatus): void {
    const cloud = application.get('CherryCloudService')
    if (!cloud.isCurrentScope(status.scopeId) || this.officialStatus?.scopeId === status.scopeId) return
    const lifecycle = this.lifecycle.signal
    if (lifecycle.aborted) return
    this.officialStatus = status
    this.recoveryPlan = undefined
    this.officialPairing.clear()
    this.officialScope?.abort()
    const scope = new AbortController()
    this.officialScope = scope
    const capture = this.officialCapture
    if (!capture) return
    const settings = this.officialSettings
    this.shutdown.abort()

    if (this.officialAccountConflict || (status.phase === 'signed-in' && status.accountId !== capture.accountId)) {
      this.stopCapture()
      this.holdOfficialProfile(capture.binding)
    }

    if (!this.officialAccountConflict) {
      try {
        this.startCapture(capture.binding, { accountId: capture.accountId })
      } catch {
        logger.warn('Preference sync could not capture changes for the current profile')
      }
    }
    if (!settings) return
    void this.connectionChanges
      .queue(async () => {
        await this.stopTransport()
        if (!lifecycle.aborted && !scope.signal.aborted && this.officialSettings === settings)
          this.activateOfficial(settings)
      })
      .catch(() => logger.warn('Preference sync official profile could not start'))
  }

  private async observeOfficialAccount(): Promise<void> {
    const cloud = application.get('CherryCloudService')
    this.officialListener ??= this.registerDisposable(
      cloud.onStatusChanged((status) => this.officialStatusChanged(status))
    )
    this.officialStatusChanged(await cloud.getStatus())
  }

  private officialAccountScope(accountId: string) {
    const cloud = application.get('CherryCloudService')
    const status = this.officialStatus
    const scope = this.officialScope
    if (
      status?.phase === 'signed-in' &&
      status.accountId === accountId &&
      scope &&
      cloud.isCurrentScope(status.scopeId)
    )
      return { scopeId: status.scopeId, signal: scope.signal }
    return undefined
  }

  private officialContext(enrollment: OfficialSyncEnrollment) {
    if (this.officialAccountConflict) return undefined
    const scope = this.officialAccountScope(enrollment.accountId)
    if (!scope) return undefined
    const signal = AbortSignal.any([this.lifecycle.signal, scope.signal])
    signal.throwIfAborted()
    const { target, binding } = this.officialTarget(enrollment)
    const access = createOfficialPreferenceSyncAccess(
      application.get('CherryCloudService'),
      target,
      scope.scopeId,
      signal
    )
    const config = { ...target, access }
    return { config, binding, signal }
  }

  private activateOfficial(settings: OfficialSyncSettings): void {
    const context = this.officialContext(settings.enrollment)
    if (!context) return
    const owner = { accountId: settings.enrollment.accountId }
    if (settings.enabled) this.startTransport(context.config, context.binding, owner)
    else this.startCapture(context.binding, owner)
  }

  exportOfficialRecovery(): Promise<PreferenceSyncStatus> {
    return this.connectionChanges.queue(async () => {
      const enrollment = this.officialSettings?.enrollment
      const capture = this.officialCapture
      const scope = enrollment && this.officialAccountScope(enrollment.accountId)
      if (!this.officialAccountConflict || !enrollment || !capture || !scope)
        throw new Error('Sync recovery requires the original Cherry Cloud account and profile')

      const signal = AbortSignal.any([this.lifecycle.signal, scope.signal])
      signal.throwIfAborted()
      const { binding } = this.officialTarget(enrollment)
      const state = readPreferenceSyncState(application.get('DbService').getDb(), binding)
      if (capture.binding !== binding || state.officialCaptureAccountId !== enrollment.accountId)
        throw new Error('Preference sync profile binding changed')

      const file = await saveSyncRecovery(this.officialRecoveryTarget(enrollment), state, signal)
      signal.throwIfAborted()
      shell.showItemInFolder(file)
      return this.getStatus()
    })
  }

  exportPreRestoreRecovery(): Promise<PreferenceSyncStatus> {
    return this.connectionChanges.queue(async () => {
      const lifecycle = this.lifecycle.signal
      lifecycle.throwIfAborted()
      const recoveryId = this.backupRestore?.journalRecoveryId ?? this.backupRestore?.recoveryId
      if (!recoveryId) throw new Error('No pre-restore sync copy is available')
      const accountId = this.backupRestore?.officialAccountId
      let signal = lifecycle
      if (accountId) {
        await this.observeOfficialAccount()
        const scope = this.officialAccountScope(accountId)
        if (!scope) throw new Error('Sync recovery requires the original Cherry Cloud account and profile')
        signal = AbortSignal.any([lifecycle, scope.signal])
      }

      const saved = await readSyncSettings(signal)
      signal.throwIfAborted()
      if (!saved || (saved.version === 2 ? saved.enrollment.accountId !== accountId : accountId !== undefined))
        throw new Error('Pre-restore copy requires the original sync connection')

      const target: SyncRecovery['target'] =
        saved.version === 2
          ? this.officialRecoveryTarget(saved.enrollment)
          : { mode: 'self-hosted', ...selfHostedTarget(saved.enrollment) }
      const { binding } =
        saved.version === 2 ? this.officialTarget(saved.enrollment) : this.selfHostedTransport(saved.enrollment)
      const state = readPreRestoreSyncState(recoveryId, binding, accountId)
      const file = await saveSyncRecovery(target, state, signal)
      signal.throwIfAborted()
      shell.showItemInFolder(file)
      return this.getStatus()
    })
  }

  private officialRecoveryTarget({ mode, origin, accountId, spaceId, deviceId }: OfficialSyncEnrollment) {
    return { mode, origin, accountId, spaceId, deviceId }
  }

  private recoveryConnection() {
    const config = this.config
    if (!config || this.shutdown.signal.aborted) return
    const official = this.officialSettings?.enrollment
    if (official && this.officialContext(official)) return { config, target: this.officialRecoveryTarget(official) }
    const selfHosted = this.selfHostedSettings
    if (!selfHosted?.enabled) return undefined
    return { config, target: { mode: 'self-hosted' as const, ...selfHostedTarget(selfHosted.enrollment) } }
  }

  async previewRecovery(): Promise<SyncRecoveryPreview | null> {
    const connection = this.recoveryConnection()
    if (!connection) throw new Error('Sync recovery requires a connected profile for the original account and space')
    const { config, target } = connection

    const id = randomUUID()
    this.recoveryPreviewId = id
    this.recoveryPlan = undefined
    const lifetime = AbortSignal.any([this.lifecycle.signal, this.shutdown.signal])
    const selection = await dialog.showOpenDialog({ properties: ['openFile'] })
    if (selection.canceled || !selection.filePaths[0]) return null
    const signal = AbortSignal.any([lifetime, AbortSignal.timeout(60_000)])
    const recovery = await readSyncRecovery(selection.filePaths[0], signal)
    signal.throwIfAborted()
    const { target: saved } = recovery
    if (
      saved.mode !== target.mode ||
      saved.origin !== target.origin ||
      saved.spaceId !== target.spaceId ||
      ('accountId' in saved && (!('accountId' in target) || saved.accountId !== target.accountId)) ||
      ('instanceId' in saved && (!('instanceId' in target) || saved.instanceId !== target.instanceId))
    )
      throw new Error('Sync recovery file belongs to a different account or space')

    const { preview, ready, conflicts } = await this.compareRecoveryHistory(config, recovery, signal)
    signal.throwIfAborted()
    if (id !== this.recoveryPreviewId || this.recoveryConnection()?.config !== config)
      throw new Error('Sync recovery selection changed')
    if (ready.length || conflicts.size) {
      const choices = new Map([...conflicts.values()].map((conflict) => [randomUUID(), conflict] as const))
      this.recoveryPlan = {
        id,
        config,
        recovery,
        ready,
        conflicts: choices,
        reviewed: new Set(),
        expiresAt: Date.now() + 10 * 60_000
      }
      preview.confirmationId = id
      if (choices.size) preview.conflicts = [...choices].map(([id, { edit }]) => ({ id, key: edit.preference.key }))
    }
    return preview
  }

  private getActiveRecoveryPlan(confirmationId: string) {
    const plan = this.recoveryPlan
    if (
      !plan ||
      plan.id !== confirmationId ||
      plan.expiresAt <= Date.now() ||
      plan.config !== this.recoveryConnection()?.config
    )
      throw new Error('Sync recovery confirmation expired or the profile changed')
    return plan
  }

  getRecoveryConflict(confirmationId: string, conflictId: string) {
    const plan = this.getActiveRecoveryPlan(confirmationId)
    const conflict = plan.conflicts.get(conflictId)
    if (!conflict) throw new Error('Sync recovery conflict is unavailable')
    plan.reviewed.add(conflictId)
    return {
      saved: JSON.stringify(conflict.edit.preference.value, null, 2),
      remote: JSON.stringify(conflict.remote.value, null, 2)
    }
  }

  queueRecovery(confirmationId: string, conflictIds: string[]) {
    return this.connectionChanges.queue(async () => {
      const plan = this.getActiveRecoveryPlan(confirmationId)
      const selected = [...new Set(conflictIds)].map((id) => {
        const conflict = plan.conflicts.get(id)
        if (!conflict || !plan.reviewed.has(id)) throw new Error('Sync recovery conflict requires review')
        return conflict
      })
      if (!plan.ready.length && !selected.length) throw new Error('No sync recovery changes selected')

      const signal = AbortSignal.any([this.shutdown.signal, this.lifecycle.signal, AbortSignal.timeout(60_000)])
      const { ready, conflicts } = await this.compareRecoveryHistory(plan.config, plan.recovery, signal)
      signal.throwIfAborted()
      if (this.getActiveRecoveryPlan(confirmationId) !== plan) throw new Error('Sync recovery selection changed')
      const current = new Map(ready.map((edit) => [edit.preference.key, edit]))
      for (const conflict of selected) {
        const key = conflict.edit.preference.key
        if (isEqual(conflicts.get(key), conflict)) current.set(key, conflict.edit)
      }
      const requested = [...plan.ready, ...selected.map(({ edit }) => edit)]
      const db = application.get('DbService')
      const binding = this.binding
      const queued = db.withWriteTx((tx) => {
        const state = readPreferenceSyncState(tx, binding)
        const held = new Set(state.heldPullBatches.flatMap(({ entities }) => entities))
        let count = 0
        for (const edit of requested) {
          const { key } = edit.preference
          if (
            !isEqual(current.get(key), edit) ||
            (state.revisions[key] ?? 0) !== edit.baseRevision ||
            state.pending[key] ||
            findFrozenSyncEdit(state, key) ||
            state.conflicts[key] ||
            Object.hasOwn(state.unassociatedPreferences, key) ||
            Object.hasOwn(state.localOnlyChoices, key) ||
            Object.hasOwn(state.localOnlyPrompts, key) ||
            held.has(this.entity(key))
          )
            continue
          state.pending[key] = { ...edit, recovered: true }
          count++
        }
        if (count) writePreferenceSyncState(tx, state)
        return count
      })
      this.recoveryPlan = undefined
      if (queued) {
        this.pullRequested = true
        void this.scheduleTick()
      }
      return { queued, skipped: requested.length - queued }
    })
  }

  private async compareRecoveryHistory(config: TransportConfig, recovery: SyncRecovery, signal: AbortSignal) {
    if ((recovery.epoch ?? 1) !== this.transportEpoch)
      throw new Error('Preference sync recovery file belongs to a different history epoch')
    const frozen = new Map(
      [recovery.frozen, ...Object.values(recovery.deferredBatches)].flatMap((edit) =>
        edit ? [[edit.preference.key, edit] as const] : []
      )
    )
    const candidates = new Map<PreferenceSyncChange['preference']['key'], RecoveryEdit>(frozen)
    const archivedConflicts = new Set(Object.keys(recovery.conflicts))
    const blocked = new Set(Object.keys(recovery.localOnlyPrompts))
    const review = new Set([...archivedConflicts, ...blocked])
    const latest = new Map<string, Pick<PreferenceSyncChange, 'preference' | 'revision'>>()
    for (const edit of Object.values(recovery.pending)) {
      if (edit) candidates.set(edit.preference.key, edit)
    }
    for (const [key, saved] of Object.entries(recovery.conflicts)) {
      const local = syncRecord.safeParse(saved?.local)
      if (!saved || !local.success || key !== local.data.key || key !== saved.remote.key) {
        blocked.add(key)
        continue
      }
      const revision = recovery.revisions[local.data.key] ?? 0
      candidates.set(local.data.key, { preference: local.data, baseRevision: revision })
      if (revision && recovery.heldEntities) latest.set(key, { preference: saved.remote, revision })
    }
    const tracked = new Map([...candidates.keys()].map((key) => [this.entity(key), key]))
    for (const entity of recovery.heldEntities ?? []) {
      const key = tracked.get(entity)
      if (key) blocked.add(key)
    }
    const published = new Map<string, number>()
    let cursor = recovery.cursor
    let checkpoint = recovery.checkpoint
    let upper: number | undefined
    do {
      const query = new URLSearchParams({ after: String(cursor), afterCheckpoint: checkpoint })
      const response = await this.request(config, '/v1/changes?' + query, undefined, signal)
      if (!response.ok) {
        await response.body?.cancel()
        throw new Error('Preference sync recovery could not verify the original history')
      }
      const page = pageSchema.parse(await response.json())
      signal.throwIfAborted()
      upper ??= page.upper
      if (page.upper < upper) throw new Error('Preference sync history changed while checking recovery')
      const batch = this.validatePullPage({ cursor }, page)
      if (!batch) break
      for (const operation of page.changes) {
        if (operation.seq > upper) break
        const key = tracked.get(operation.entity)
        if (!key) continue
        const payload = this.openOperation(config, operation)
        if (!this.canReadOperation(operation)) {
          blocked.add(key)
          continue
        }
        const change = this.decode(operation, payload)
        latest.set(key, change)
        const original = frozen.get(key)
        if (
          original?.operationId === change.operationId &&
          syncRecordEquivalent(original.preference, change.preference)
        )
          published.set(key, change.revision)
      }
      cursor = batch.last
      checkpoint = batch.checkpoint
    } while (cursor < upper)

    const preview: SyncRecoveryPreview = { unchanged: 0, alreadyPublished: 0, needsReview: 0 }
    const ready: RecoveryEdit[] = []
    const conflicts = new Map<PreferenceSyncChange['preference']['key'], RecoveryConflict>()
    for (const [key, edit] of candidates) {
      if (blocked.has(key)) {
        review.add(key)
        continue
      }
      const remote = latest.get(key)
      const original = frozen.get(key)
      if (
        (original === edit && published.has(key)) ||
        (remote && syncRecordEquivalent(remote.preference, edit.preference))
      ) {
        preview.alreadyPublished++
        review.delete(key)
        continue
      }
      if (
        remote &&
        (isProviderLifecycleSyncRecord(remote.preference) || isModelLifecycleSyncRecord(remote.preference)) &&
        remote.preference.action === 'purge'
      ) {
        review.add(key)
        continue
      }
      const base =
        original?.baseRevision === edit.baseRevision ? (published.get(key) ?? edit.baseRevision) : edit.baseRevision
      if (
        !archivedConflicts.has(key) &&
        (remote || recovery.heldEntities) &&
        (remote?.revision ?? recovery.revisions[key] ?? 0) === base
      ) {
        ready.push({ preference: edit.preference, baseRevision: base })
        continue
      }
      review.add(key)
      if (!remote) continue
      const group = isGroupSyncRecord(edit.preference) ? edit.preference : undefined
      const lifecycle =
        isProviderLifecycleSyncRecord(edit.preference) || isModelLifecycleSyncRecord(edit.preference)
          ? edit.preference
          : undefined
      const restoring = (group && getGroupSyncAction(group) === 'restore') || lifecycle?.action === 'restore'
      if (restoring) {
        const restoreRevision = group?.value.restoreRevision ?? lifecycle?.restoreRevision
        if (restoreRevision !== remote.revision) continue
      }
      if (!restoring && isGroupSyncRecord(remote.preference) && remote.preference.value.deleted) continue
      conflicts.set(key, {
        edit: { preference: edit.preference, baseRevision: remote.revision },
        remote: remote.preference
      })
    }
    preview.unchanged = ready.length
    preview.needsReview = review.size
    return { preview, ready, conflicts }
  }

  beginOfficialPairing() {
    return this.connectionChanges.queue(async () => {
      const { identity, signal } = await this.officialPairingIdentity()
      await this.requireUnlinkedProfile(signal)
      const { sessionId, pending } = await this.resumeOfficialPairing(identity, signal)
      return (
        pending ??
        this.officialPairing.begin(identity, signal, (draft) => saveOfficialPairingDraft(draft, sessionId, signal))
      )
    })
  }

  initializeOfficialSpace(): Promise<PreferenceSyncStatus> {
    return this.connectionChanges.queue(async () => {
      const { identity, signal } = await this.officialPairingIdentity()
      await this.requireUnlinkedProfile(signal)
      const { accountId, deviceId, scopeId } = identity
      const existing = await readOfficialBootstrap(signal)
      if (existing && (existing.accountId !== accountId || existing.deviceId !== deviceId))
        throw new Error('Preference sync setup belongs to another account or device')
      const pending = existing ?? {
        accountId,
        deviceId,
        spaceId: randomUUID(),
        spaceKey: randomBytes(32).toString('hex')
      }
      if (!existing) await saveOfficialBootstrap(pending, signal)
      const cloud = application.get('CherryCloudService')
      const target = await requestOfficialSyncEnrollment(
        cloud,
        'spaces',
        { space_id: pending.spaceId },
        identity,
        scopeId,
        signal
      )
      const status = await this.linkOfficial({ ...target, spaceKey: pending.spaceKey }, signal)
      await clearOfficialBootstrap().catch(() => logger.warn('Preference sync setup credentials could not be removed'))
      return status
    })
  }

  approveOfficialPairing(request: OfficialPairingRequest, fingerprint: string) {
    return this.connectionChanges.queue(async () => {
      this.lifecycle.signal.throwIfAborted()
      const settings = this.officialSettings
      if (!this.backupRestore && (!settings?.enabled || this.officialAccountConflict))
        throw new Error('Sync pairing requires an enabled official connection')
      const { identity, signal } = await this.officialPairingIdentity()
      let enrollment = settings?.enrollment
      if (this.backupRestore)
        enrollment = await this.readRestoredPairingEnrollment(identity.accountId, identity.deviceId, signal)
      else if (this.officialAccountConflict) throw new Error('Sync pairing is unavailable for an account conflict')
      if (!enrollment || identity.deviceId !== enrollment.deviceId || identity.accountId !== enrollment.accountId)
        throw new Error('Sync pairing requires the authorized device')
      const response = await approveOfficialSyncPairing(request, fingerprint, enrollment)
      await requestOfficialSyncEnrollment(
        application.get('CherryCloudService'),
        'pairings',
        {
          space_id: enrollment.spaceId,
          request_id: request.requestId,
          target_device_id: request.deviceId,
          expires_at: new Date(request.expiresAt).toISOString()
        },
        response.response.target,
        identity.scopeId,
        signal
      )
      return response
    })
  }

  private async readRestoredPairingEnrollment(accountId: string, deviceId: string, signal: AbortSignal) {
    const restore = this.backupRestore
    const recoveryId = restore?.journalRecoveryId ?? restore?.recoveryId
    if (!recoveryId || restore?.officialAccountId !== accountId || hasOfficialSyncAccountHold())
      throw new Error('Sync pairing after restore requires the original Cherry Cloud account and profile')
    const saved = await readSyncSettings(signal)
    signal.throwIfAborted()
    if (saved?.version !== 2 || saved.enrollment.accountId !== accountId || saved.enrollment.deviceId !== deviceId)
      throw new Error('Sync pairing requires the authorized device')
    const { binding } = this.officialTarget(saved.enrollment)
    const state = readPreRestoreSyncState(recoveryId, binding, accountId)
    if (state.officialAccountConflict) throw new Error('Sync pairing is unavailable for an account conflict')
    return saved.enrollment
  }

  finishOfficialPairing(response: OfficialPairingResponse, fingerprint: string): Promise<PreferenceSyncStatus> {
    return this.connectionChanges.queue(async () => {
      const { identity, signal } = await this.officialPairingIdentity()
      await this.requireUnlinkedProfile(signal)
      const { pending } = await this.resumeOfficialPairing(identity, signal)
      if (!pending) throw new Error('Sync pairing response does not match the pending request')
      const { enrollment, expiresAt } = await this.officialPairing.open(response, fingerprint, identity)
      signal.throwIfAborted()
      const remaining = expiresAt - Date.now()
      if (remaining <= 0) throw new Error('Sync pairing request expired')
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(remaining)])
      await requestOfficialSyncEnrollment(
        application.get('CherryCloudService'),
        'pairings/redeem',
        { space_id: enrollment.spaceId, request_id: response.requestId },
        enrollment,
        identity.scopeId,
        deadline
      )
      return this.linkOfficial(enrollment, deadline)
    })
  }

  private async resumeOfficialPairing(identity: OfficialPairingIdentity, signal: AbortSignal) {
    const sessionId = application.get('CherryCloudService').getAuthenticatedSessionId(identity.scopeId)
    if (!sessionId) throw new Error('Sync pairing requires a signed-in device')
    const draft = await readOfficialPairingDraft(signal)
    signal.throwIfAborted()
    const pending = draft?.sessionId === sessionId ? this.officialPairing.resume(draft, identity) : undefined
    return { sessionId, pending }
  }

  private async officialPairingIdentity() {
    const lifecycle = this.lifecycle.signal
    lifecycle.throwIfAborted()
    await this.observeOfficialAccount()
    const cloud = application.get('CherryCloudService')
    const status = this.officialStatus
    const deviceId = status?.phase === 'signed-in' ? cloud.getAuthenticatedDeviceId(status.scopeId) : undefined
    if (!status?.accountId || !deviceId || !this.officialScope)
      throw new Error('Sync pairing requires a signed-in device')
    const signal = AbortSignal.any([lifecycle, this.officialScope.signal])
    signal.throwIfAborted()
    return { identity: { accountId: status.accountId, deviceId, scopeId: status.scopeId }, signal }
  }

  private async requireUnlinkedProfile(signal: AbortSignal): Promise<void> {
    if (this.backupRestore) throw new Error('Sync is paused for the restored backup profile')
    const previous = await readSyncSettings(signal)
    signal.throwIfAborted()
    if (
      previous ||
      this.config ||
      this.captureBinding ||
      this.officialCapture ||
      this.officialAccountConflict ||
      hasOfficialSyncAccountHold()
    )
      throw new Error('Preference sync profile is already linked')
  }

  connectOfficial(input: OfficialSyncEnrollment): Promise<PreferenceSyncStatus> {
    const lifecycle = this.lifecycle.signal
    return this.connectionChanges.queue(() => this.linkOfficial(input, lifecycle))
  }

  private async linkOfficial(input: OfficialSyncEnrollment, commandSignal: AbortSignal): Promise<PreferenceSyncStatus> {
    const lifecycle = this.lifecycle.signal
    commandSignal.throwIfAborted()
    await this.requireUnlinkedProfile(commandSignal)
    const enrollment = officialSyncEnrollmentSchema.parse(input)
    await this.observeOfficialAccount()
    const context = this.officialContext(enrollment)
    if (!context) throw new Error('Preference sync requires the specified Cherry Cloud account')
    const { config, binding } = context
    const signal = AbortSignal.any([commandSignal, context.signal])
    const state = readPreferenceSyncState(application.get('DbService').getDb(), binding)
    const epoch = await this.verifySyncHistory(config, state, signal, true)
    if (epoch) await this.verifyFirstLinkEpoch(config, state, epoch, signal)
    const settings: OfficialSyncSettings = { version: 2, enabled: true, enrollment }
    let foreignAccount = false
    const change = application.get('CherryCloudService').onStatusChanged(({ phase, accountId }) => {
      if (phase === 'signed-in' && accountId !== enrollment.accountId) foreignAccount = true
    })
    try {
      await saveSyncSettings(settings, signal, true)
    } finally {
      change.dispose()
    }
    this.officialPairing.clear()
    this.officialSettings = settings
    const owner = { accountId: enrollment.accountId }
    this.officialCapture = { binding, ...owner }
    if (foreignAccount) this.holdOfficialProfile(binding)
    if (this.officialStatus && context.signal.aborted && !lifecycle.aborted) {
      // The credential file may have been saved as the account changed.
      const status = this.officialStatus
      this.officialStatus = undefined
      this.officialStatusChanged(status)
    }
    context.signal.throwIfAborted()
    this.startTransport(config, binding, owner)
    await clearOfficialPairingDraft().catch(() => logger.warn('Sync pairing draft could not be removed'))
    return this.getStatus()
  }

  setOfficialEnabled(enabled: boolean): Promise<PreferenceSyncStatus> {
    const signal = this.lifecycle.signal
    return this.connectionChanges.queue(async () => {
      signal.throwIfAborted()
      const settings = this.officialSettings
      if (!settings) return this.getStatus()
      if (enabled && !this.officialContext(settings.enrollment))
        throw new Error('Preference sync requires the original Cherry Cloud account and profile')
      if (settings.enabled !== enabled) {
        const next = { ...settings, enabled }
        await saveSyncSettings(next, signal)
        signal.throwIfAborted()
        this.officialSettings = next
        if (!enabled) await this.stopTransport()
        else this.activateOfficial(next)
      } else if (enabled) {
        if (!this.config) this.activateOfficial(settings)
        else if (this.lastError) await this.scheduleTick()
      }
      return this.getStatus()
    })
  }

  private async watchOfficialDevelopmentTransport(target: TransportTarget & { accountId: string }): Promise<void> {
    const cloud = application.get('CherryCloudService')
    const lifecycle = this.lifecycle.signal
    const binding = createHash('sha256')
      .update(
        JSON.stringify([
          'official',
          target.url,
          target.accountId,
          target.space,
          target.device,
          target.key.toString('hex')
        ])
      )
      .digest('hex')
    let scopeId: string | undefined
    let scope: AbortController | undefined
    const update = (status: CherryCloudStatus) => {
      if (lifecycle.aborted || !cloud.isCurrentScope(status.scopeId) || scopeId === status.scopeId) return
      scopeId = status.scopeId
      scope?.abort()
      const current = new AbortController()
      scope = current
      this.shutdown.abort()
      this.stopCapture()
      void this.connectionChanges
        .queue(async () => {
          await this.stopTransport()
          if (lifecycle.aborted || current.signal.aborted || !cloud.isCurrentScope(status.scopeId)) return
          if (status.phase !== 'signed-in' || status.accountId !== target.accountId) return
          const signal = AbortSignal.any([lifecycle, current.signal])
          const access = createOfficialPreferenceSyncAccess(cloud, target, status.scopeId, signal)
          this.startTransport({ ...target, access }, binding)
        })
        .catch(() => {
          if (lifecycle.aborted || current.signal.aborted) return
          this.stopCapture()
          logger.warn('Preference sync official profile could not start')
        })
    }
    this.registerDisposable(cloud.onStatusChanged(update))
    this.registerDisposable(() => scope?.abort())
    update(await cloud.getStatus())
  }

  private startTransport(config: TransportConfig, binding: string, mode?: EnrollmentMode): void {
    this.startCapture(binding, mode)
    this.binding = binding
    this.entityKey = Buffer.from(hkdfSync('sha256', config.key, '', 'cherry-sync/v1/entity-id', 32))
    this.config = config
    this.shutdown = new AbortController()
    this.writeCapabilities = undefined
    this.lastError = undefined
    const state = readPreferenceSyncState(application.get('DbService').getDb(), binding)
    this.transportEpoch = state.epoch
    this.pulledCursor = state.cursor
    this.pullRequested = false
    const resume = () => {
      this.notifications?.socket?.terminate()
      this.pullRequested = true
      void this.scheduleTick()
    }
    powerMonitor.on('resume', resume)
    this.resumeListener = this.registerDisposable(() => powerMonitor.removeListener('resume', resume))
    this.timer = this.registerInterval(() => this.maintainTransport(config), 1000)
    void this.scheduleTick()
  }

  getStatus(): PreferenceSyncStatus {
    if (this.backupRestore) {
      return {
        state: 'unavailable',
        backupRestoreHold: true,
        ...(this.backupRestore.officialAccountId && this.backupRestore.recoveryId
          ? { canApproveOfficialRecoveryPairing: true }
          : {}),
        ...(this.backupRestore.recoveryId ? { canShowPreRestoreCopy: true } : {})
      }
    }
    const settings = this.selfHostedSettings
    const official = this.officialSettings
    let state: PreferenceSyncStatus['state'] = this.selfHostedUnavailable ? 'unavailable' : 'local'
    const enabled = (official ?? settings)?.enabled
    let target: SelfHostedSyncTarget | OfficialSyncTarget | undefined
    if (official) {
      const { mode, origin, accountId, spaceId, deviceId } = official.enrollment
      target = { mode, origin, accountId, spaceId, deviceId }
    } else if (settings) {
      target = selfHostedTarget(settings.enrollment)
    }
    if (enabled !== undefined) {
      const active = this.config && !this.lastError && !this.shutdown.signal.aborted
      state = enabled ? (active ? 'active' : 'unavailable') : 'paused'
    }
    if (this.officialAccountConflict) state = 'unavailable'
    const binding = this.officialCapture?.binding ?? this.captureBinding
    if (!target && !binding)
      return { state, ...(this.officialAccountConflict ? { officialAccountConflict: true } : {}) }
    const db = application.get('DbService').getDb()
    const journal = binding ? readPreferenceSyncState(db, binding) : undefined
    const work =
      journal && (this.officialCapture || journal.selfHostedCapture) ? getPreferenceSyncWorkCounts(journal) : undefined
    const preferenceConflicts =
      journal && (official ? this.captureBinding === binding : journal.selfHostedCapture)
        ? preferenceSyncConflictKey.options.flatMap((key) => reviewPreferenceSyncConflict(journal, key) ?? [])
        : []
    const activePromptJournal =
      journal && this.captureBinding === binding && !this.officialAccountConflict ? journal : undefined
    const promptConflicts = activePromptJournal ? promptService.listSyncConflicts(activePromptJournal) : []
    const promptOrderConflicts = activePromptJournal
      ? promptService.listSyncOrderConflicts(db, activePromptJournal)
      : []
    const uploadHold = journal?.uploadHold
    const counts =
      state === 'active' && journal
        ? application.get('PreferenceService').getLocalConfigurationImportCounts(db, journal)
        : null
    return {
      state,
      ...(target ? { target } : {}),
      ...(this.officialAccountConflict ? { officialAccountConflict: true } : {}),
      ...(this.officialAccountConflict &&
      official &&
      journal?.officialCaptureAccountId === official.enrollment.accountId &&
      this.officialAccountScope(official.enrollment.accountId)
        ? { canExportOfficialRecovery: true }
        : {}),
      ...(enabled && uploadHold && uploadHold.retryAt > Date.now() ? { uploadHold } : {}),
      ...(work?.pendingConfirmationCount ? { pendingConfirmationCount: work.pendingConfirmationCount } : {}),
      ...(work?.pendingApplicationCount ? { pendingApplicationCount: work.pendingApplicationCount } : {}),
      ...(work?.retainedConflictCount ? { retainedConflictCount: work.retainedConflictCount } : {}),
      ...(preferenceConflicts.length ? { preferenceConflicts } : {}),
      ...(promptConflicts.length ? { promptConflicts } : {}),
      ...(promptOrderConflicts.length ? { promptOrderConflicts } : {}),
      ...(counts?.preferenceCount ? { localPreferenceCount: counts.preferenceCount } : {}),
      ...(counts?.providerModelCount ? { localProviderModelCount: counts.providerModelCount } : {}),
      ...(counts?.definitionCount ? { localDefinitionCount: counts.definitionCount } : {}),
      ...(counts?.promptCount ? { localPromptCount: counts.promptCount } : {}),
      ...(counts?.translationLanguageCount ? { localTranslationLanguageCount: counts.translationLanguageCount } : {})
    }
  }

  resolvePreferenceConflict(input: ResolvePreferenceSyncConflict): Promise<PreferenceSyncStatus> {
    const signal = this.lifecycle.signal
    return this.connectionChanges.queue(async () => {
      signal.throwIfAborted()
      await application.get('PreferenceService').resolvePreferenceSyncConflict(input)
      return this.getStatus()
    })
  }

  getPromptConflict(id: string) {
    if (!this.captureBinding || this.officialAccountConflict || this.backupRestore) return null
    return promptService.getSyncConflict(id)
  }

  resolvePromptConflict(input: ResolvePromptSyncConflict): Promise<PreferenceSyncStatus> {
    const signal = this.lifecycle.signal
    return this.connectionChanges.queue(async () => {
      signal.throwIfAborted()
      if (!this.captureBinding || this.officialAccountConflict || this.backupRestore)
        throw new IpcError(preferenceSyncErrorCodes.CONFLICT_CHANGED, 'The reviewed prompt has changed')
      promptService.resolveSyncConflict(input)
      return this.getStatus()
    })
  }

  getPromptOrderConflict(key: PromptOrderSyncConflict['key']) {
    if (!this.captureBinding || this.officialAccountConflict || this.backupRestore) return null
    return promptService.getSyncOrderConflict(key)
  }

  keepBothDefinitions({ kind, id, token }: KeepBothSyncDefinitions): Promise<{ localId: string }> {
    const signal = this.lifecycle.signal
    return this.connectionChanges.queue(async () => {
      signal.throwIfAborted()
      const binding = this.captureBinding
      if (!binding || this.officialAccountConflict || this.backupRestore)
        throw new IpcError(preferenceSyncErrorCodes.CONFLICT_CHANGED, 'The reviewed definition has changed')
      const localId = application.get('PreferenceService').keepBothSyncDefinitions(binding, kind, id, token)
      this.pullRequested = true
      void this.scheduleTick()
      return { localId }
    })
  }

  resolvePromptOrderConflict(input: ResolvePromptOrderSyncConflict): Promise<PreferenceSyncStatus> {
    const signal = this.lifecycle.signal
    return this.connectionChanges.queue(async () => {
      signal.throwIfAborted()
      if (!this.captureBinding || this.officialAccountConflict || this.backupRestore)
        throw new IpcError(preferenceSyncErrorCodes.CONFLICT_CHANGED, 'The reviewed prompt order has changed')
      promptService.resolveSyncOrderConflict(input)
      return this.getStatus()
    })
  }

  importLocalConfiguration(target: SelfHostedSyncTarget | OfficialSyncTarget): Promise<PreferenceSyncStatus> {
    const signal = this.lifecycle.signal
    return this.connectionChanges.queue(async () => {
      signal.throwIfAborted()
      const status = this.getStatus()
      const current = status.target
      if (
        status.state !== 'active' ||
        current?.origin !== target.origin ||
        current.spaceId !== target.spaceId ||
        current.deviceId !== target.deviceId ||
        ('mode' in target
          ? !('mode' in current) || current.accountId !== target.accountId
          : !('instanceId' in current) || current.instanceId !== target.instanceId)
      ) {
        throw new Error('Preference sync destination changed')
      }
      application.get('PreferenceService').enqueueLocalConfigurationImport(this.binding)
      return this.getStatus()
    })
  }

  connectSelfHosted(input: SelfHostedSyncEnrollment): Promise<PreferenceSyncStatus> {
    const signal = this.lifecycle.signal
    return this.connectionChanges.queue(async () => {
      signal.throwIfAborted()
      if (this.backupRestore) throw new Error('Sync is paused for the restored backup profile')
      if (this.officialAccountConflict || hasOfficialSyncAccountHold())
        throw new Error('Preference sync profile requires account recovery')
      if (this.config) throw new Error('Pause the current sync connection before connecting')
      const enrollment = selfHostedSyncEnrollmentSchema.parse(input)
      const previous = this.selfHostedSettings ?? (await readSyncSettings(signal))
      if (previous?.version === 2) throw new Error('Preference sync profile is already linked to Cherry Cloud')
      const { config, binding } = await this.prepareSelfHosted(enrollment, signal, !previous)
      signal.throwIfAborted()
      await this.enableSelfHosted(enrollment, config, binding, signal, !previous)
      return this.getStatus()
    })
  }

  pauseSelfHosted(): Promise<PreferenceSyncStatus> {
    const signal = this.lifecycle.signal
    return this.connectionChanges.queue(async () => {
      signal.throwIfAborted()
      if (!this.selfHostedSettings?.enabled) return this.getStatus()
      const next = { ...this.selfHostedSettings, enabled: false }
      await saveSyncSettings(next, signal)
      signal.throwIfAborted()
      this.selfHostedSettings = next
      await this.stopTransport()
      return this.getStatus()
    })
  }

  resumeSelfHosted(): Promise<PreferenceSyncStatus> {
    const signal = this.lifecycle.signal
    return this.connectionChanges.queue(async () => {
      signal.throwIfAborted()
      if (!this.selfHostedSettings && this.selfHostedUnavailable) {
        const saved = await this.loadSelfHostedProfile(signal)
        if (!saved?.settings.enabled) return this.getStatus()
      }
      const settings = this.selfHostedSettings
      if (!settings) return this.getStatus()
      if (this.config) {
        if (this.lastError) await this.scheduleTick()
        return this.getStatus()
      }
      const { config, binding } = await this.prepareSelfHosted(settings.enrollment, signal)
      await this.enableSelfHosted(settings.enrollment, config, binding, signal)
      return this.getStatus()
    })
  }

  private async loadSelfHostedProfile(signal: AbortSignal) {
    signal.throwIfAborted()
    if (this.backupRestore) return undefined
    const settings = await readSyncSettings(signal)
    signal.throwIfAborted()
    this.officialAccountConflict ||= hasOfficialSyncAccountHold()
    if (this.officialAccountConflict && settings?.version !== 2) return undefined
    if (!settings) {
      this.selfHostedUnavailable = false
      return undefined
    }
    if (settings.version === 2) {
      const { binding } = this.officialTarget(settings.enrollment)
      const capture = this.officialCapture
      if (capture && (capture.binding !== binding || capture.accountId !== settings.enrollment.accountId))
        throw new Error('Preference sync profile binding changed')
      this.officialAccountConflict ||= Boolean(
        readPreferenceSyncState(application.get('DbService').getDb(), binding).officialAccountConflict
      )
      this.officialCapture = { binding, accountId: settings.enrollment.accountId }
      this.officialSettings = settings
      const observed = this.officialStatus
      await this.observeOfficialAccount()
      if (observed && observed === this.officialStatus) {
        if (observed.phase === 'signed-in' && observed.accountId !== settings.enrollment.accountId) {
          this.officialStatus = undefined
          this.officialStatusChanged(observed)
        } else if (!this.config) {
          this.activateOfficial(settings)
        }
      }
      this.selfHostedUnavailable = false
      return undefined
    }
    const transport = this.selfHostedTransport(settings.enrollment)
    this.startCapture(transport.binding, 'self-hosted')
    this.selfHostedSettings = settings
    this.selfHostedUnavailable = false
    return { settings, ...transport }
  }

  showPreRestoreCopy(): void {
    this.lifecycle.signal.throwIfAborted()
    const id = this.backupRestore?.recoveryId
    if (!id) throw new Error('No pre-restore sync copy is available')
    shell.showItemInFolder(preRestoreSyncDatabasePath(id))
  }

  private async restoreSelfHosted(signal: AbortSignal): Promise<void> {
    const saved = await this.connectionChanges.queue(() => this.loadSelfHostedProfile(signal))
    if (!saved?.settings.enabled) return

    const { settings, config, binding } = saved
    for (let backoff = 1000; !signal.aborted; backoff = Math.min(backoff * 2, 60_000)) {
      const retry = await this.connectionChanges.queue(async () => {
        if (signal.aborted || this.selfHostedSettings !== settings || this.config) return false
        try {
          await this.verifySelfHostedTransport(settings.enrollment, config, binding, signal)
          this.startTransport(config, binding, 'self-hosted')
          this.selfHostedUnavailable = false
          return false
        } catch {
          if (signal.aborted) return false
          if (!this.selfHostedUnavailable) logger.warn('Self-hosted sync is waiting to reconnect')
          this.selfHostedUnavailable = true
          return true
        }
      })
      if (!retry) return
      await delay(backoff * (1 + Math.random() * 0.25), undefined, { signal, ref: false })
    }
  }

  private async enableSelfHosted(
    enrollment: SelfHostedSyncEnrollment,
    config: TransportConfig,
    binding: string,
    signal: AbortSignal,
    createRecoveryPoint = false
  ): Promise<void> {
    const settings: SelfHostedSyncSettings = { version: 1, enabled: true, enrollment }
    await saveSyncSettings(settings, signal, createRecoveryPoint)
    signal.throwIfAborted()
    this.selfHostedSettings = settings
    this.startTransport(config, binding, 'self-hosted')
    this.selfHostedUnavailable = false
  }

  private async prepareSelfHosted(enrollment: SelfHostedSyncEnrollment, signal: AbortSignal, firstLink = false) {
    const transport = this.selfHostedTransport(enrollment)
    await this.verifySelfHostedTransport(enrollment, transport.config, transport.binding, signal, firstLink)
    return transport
  }

  private selfHostedTransport(enrollment: SelfHostedSyncEnrollment) {
    const config: TransportConfig = {
      url: enrollment.origin,
      instanceId: enrollment.instanceId,
      space: enrollment.spaceId,
      device: enrollment.deviceId,
      token: enrollment.token,
      key: Buffer.from(enrollment.spaceKey, 'hex')
    }
    const binding = createHash('sha256')
      .update(
        JSON.stringify(['self-hosted', config.instanceId, config.space, config.device, config.key.toString('hex')])
      )
      .digest('hex')
    return { config, binding }
  }

  private async verifySelfHostedTransport(
    enrollment: SelfHostedSyncEnrollment,
    config: TransportConfig,
    binding: string,
    signal: AbortSignal,
    firstLink = false
  ): Promise<void> {
    signal.throwIfAborted()
    const state = readPreferenceSyncState(application.get('DbService').getDb(), binding)
    const allowRecovery = firstLink || Boolean(state.selfHostedCapture)
    const bindingEpoch = await verifySelfHostedEnrollment(enrollment, signal, state.epoch, allowRecovery)
    const epoch = bindingEpoch ?? (await this.verifySyncHistory(config, state, signal, allowRecovery))
    if (firstLink && epoch) await this.verifyFirstLinkEpoch(config, state, epoch, signal)
  }

  private async verifySyncHistory(
    config: TransportConfig,
    { cursor, checkpoint, epoch }: Pick<PreferenceSyncState, 'cursor' | 'checkpoint' | 'epoch'>,
    signal: AbortSignal,
    allowRecovery = false
  ): Promise<number | undefined> {
    const query = new URLSearchParams({ after: String(cursor), afterCheckpoint: checkpoint })
    const response = await this.request(config, '/v1/changes?' + query, undefined, signal, undefined, epoch)
    const recovery = allowRecovery ? await publishedEpochChange(response, epoch) : undefined
    await response.body?.cancel()
    if (!response.ok && !recovery) throw new Error('Preference sync history does not match the local profile')
    signal.throwIfAborted()
    return recovery
  }

  private async verifyFirstLinkEpoch(
    config: TransportConfig,
    state: PreferenceSyncState,
    epoch: number,
    signal: AbortSignal
  ) {
    if (
      state.epoch !== 1 ||
      state.cursor !== 0 ||
      state.checkpoint !== '' ||
      readPreferenceSyncCaptureBinding(application.get('DbService').getDb())
    )
      throw new Error('Preference sync recovery requires the original linked profile')
    await this.readEpochTransition(config, state, epoch, signal)
  }

  private startCapture(binding: string, mode?: EnrollmentMode): void {
    if (this.captureBinding === binding) return
    if (this.captureBinding) throw new Error('Preference sync profile binding changed')
    try {
      this.bindCapture(binding, mode)
      this.captureBinding = binding
    } catch (error) {
      this.stopCapture()
      throw error
    }
  }

  private bindCapture(binding: string, mode?: EnrollmentMode): void {
    const unbindPreference = application.get('PreferenceService').bindPreferenceSync(
      binding,
      {
        agents: agentService,
        assistants: assistantDataService,
        groups: groupService,
        prompts: promptService
      },
      mode
    )
    this.bindings.push(this.registerDisposable(unbindPreference))
    this.bindings.push(this.registerDisposable(providerService.bindProviderSync(binding)))
    this.bindings.push(this.registerDisposable(modelService.bindModelSync(binding)))
    this.bindings.push(this.registerDisposable(agentService.bindAgentSync(binding)))
    this.bindings.push(this.registerDisposable(assistantDataService.bindAssistantSync(binding)))
    this.bindings.push(this.registerDisposable(groupService.bindGroupSync(binding)))
    this.bindings.push(this.registerDisposable(promptService.bindPromptSync(binding)))
    this.bindings.push(this.registerDisposable(translateLanguageService.bindTranslateLanguageSync(binding)))
  }

  private stopCapture(): void {
    while (this.bindings.length) this.bindings.pop()!.dispose()
    this.captureBinding = undefined
  }

  protected async onStop(): Promise<void> {
    this.lifecycle.abort()
    this.officialScope?.abort()
    this.officialPairing.clear()
    this.stopCapture()
    await this.stopTransport()
    await this.connectionChanges.queue(() => undefined)
    if (this.officialAccountConflict && this.officialCapture) this.holdOfficialProfile(this.officialCapture.binding)
  }

  private async stopTransport(): Promise<void> {
    this.config = undefined
    this.recoveryPlan = undefined
    this.shutdown.abort()
    this.timer?.dispose()
    this.timer = undefined
    this.resumeListener?.dispose()
    this.resumeListener = undefined
    const socket = this.notifications?.socket
    this.notifications = undefined
    socket?.terminate()
    await this.activeTick
    this.entityKey = undefined
    this.binding = ''
  }

  private scheduleTick(): Promise<void> | undefined {
    if (!this.activeTick && this.config) {
      this.pullRequested = false
      this.activeTick = this.tick().finally(() => {
        this.activeTick = undefined
        const notifications = this.notifications
        if (notifications) {
          const idleInterval = notifications.ready ? connectedPullInterval : disconnectedPullInterval
          const interval = this.lastError ? notifications.pullRetryDelay : idleInterval
          notifications.pullRetryDelay = this.lastError ? Math.min(interval * 2, disconnectedPullInterval) : 1000
          notifications.lastPullAt = performance.now()
          notifications.pullAt = notifications.lastPullAt + interval
        }
      })
    }
    return this.activeTick
  }

  private maintainTransport(config: TransportConfig): Promise<void> | undefined {
    if (config !== this.config) return
    const notifications = this.notifications
    if (!notifications) return this.scheduleTick()
    const now = performance.now()
    if (notifications.socket && now >= notifications.deadline) notifications.socket.terminate()
    if (!notifications.socket && now >= notifications.retryAt) this.connectNotifications(config, notifications)
    if (this.activeTick) return
    if (now >= notifications.pullAt || (this.pullRequested && !this.lastError)) return this.scheduleTick()
    if (this.lastError) return

    const db = application.get('DbService').getDb()
    const journal = readPreferenceSyncState(db, this.binding)
    if (
      this.nextReplayableBatch(journal) ||
      this.hasDeferredProjections(journal) ||
      this.hasPendingUpload(db, journal, now)
    )
      return this.scheduleTick()
    return undefined
  }

  private hasPendingUpload(tx: DbOrTx, state: PreferenceSyncState, now: number): boolean {
    if (state.uploadHold && state.uploadHold.retryAt > Date.now()) return false
    const cache = this.writeCapabilities
    const refreshVersions = !cache || now - cache.checkedAt >= 3000
    const held = new Set(state.heldPullBatches.flatMap(({ entities }) => entities))
    const eligible = (key: string) => held.size === 0 || !held.has(this.entity(key))
    return (
      [state.frozen, ...Object.values(state.deferredBatches)].some(
        (edit) =>
          edit &&
          eligible(edit.preference.key) &&
          this.canPublishConnectionSettingsTx(tx, state, edit.preference) &&
          (state.revisions[edit.preference.key] ?? 0) === edit.baseRevision &&
          (refreshVersions || this.canPublishFrozen(edit, cache.versions))
      ) ||
      Object.values(state.pending).some(
        (edit) =>
          edit &&
          eligible(edit.preference.key) &&
          this.canPublishConnectionSettingsTx(tx, state, edit.preference) &&
          !findFrozenSyncEdit(state, edit.preference.key) &&
          (refreshVersions || this.canPublishVersion(state, edit.preference, cache.versions))
      )
    )
  }

  private authHeaders(config: TransportTarget, token: string, epoch = this.transportEpoch): Record<string, string> {
    return {
      Authorization: `Bearer ${token}`,
      'Sync-Epoch': String(epoch),
      ...(config.instanceId ? { 'Sync-Instance': config.instanceId } : {})
    }
  }

  private connectNotifications(config: TransportConfig, notifications: SyncNotifications): void {
    if (!config.access) {
      this.openNotificationSocket(config, notifications, config.token)
      return
    }
    if (notifications.connecting) return
    notifications.connecting = true
    const signal = this.shutdown.signal
    void config.access
      .get(signal)
      .then((token) => {
        if (notifications === this.notifications && !signal.aborted)
          this.openNotificationSocket(config, notifications, token)
      })
      .catch(() => {
        notifications.retryAt = performance.now() + disconnectedPullInterval
      })
      .finally(() => {
        notifications.connecting = false
      })
  }

  private openNotificationSocket(config: TransportConfig, notifications: SyncNotifications, token: string): void {
    const url = new URL('/v1/notifications', config.url)
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
    const socket = new WebSocket(url, {
      headers: this.authHeaders(config, token),
      followRedirects: false,
      handshakeTimeout: 5000,
      perMessageDeflate: false,
      maxPayload: 1024
    })
    notifications.deadline = performance.now() + 5000
    notifications.socket = socket
    socket.on('error', () => socket.terminate())
    socket.on('close', (code) => {
      if (code === 1008) config.access?.invalidate(token)
      if (notifications !== this.notifications || notifications.socket !== socket) return
      notifications.socket = undefined
      if (notifications.ready)
        notifications.pullAt = Math.min(notifications.pullAt, performance.now() + disconnectedPullInterval)
      notifications.ready = false
      notifications.retryAt = performance.now() + notifications.retryDelay * (1 + Math.random() * 0.25)
      notifications.retryDelay = Math.min(notifications.retryDelay * 2, 30_000)
    })
    socket.on('message', (data, binary) => {
      if (notifications !== this.notifications || notifications.socket !== socket) return
      let notice: z.infer<typeof notificationSchema> | undefined
      try {
        if (!binary) notice = notificationSchema.safeParse(JSON.parse(String(data))).data
      } catch {
        // A malformed hint is handled by reconnect and normal HTTP reconciliation.
      }
      if (!notice || notice.type !== (notifications.ready ? 'changed' : 'ready')) {
        socket.terminate()
        return
      }
      if (notice.type === 'ready') {
        notifications.ready = true
        notifications.retryDelay = 1000
        notifications.deadline = performance.now() + 75_000
        if (!this.lastError) notifications.pullAt = notifications.lastPullAt + connectedPullInterval
        if (notice.head === this.pulledCursor) return
      } else if (notice.head <= this.pulledCursor) {
        return
      }
      this.pullRequested = true
      if (!this.lastError) void this.scheduleTick()
    })
  }

  private entity(key: string): string {
    return createHmac('sha256', this.entityKey!).update(key).digest('hex')
  }

  private async request(
    config: TransportConfig,
    path: string,
    body?: string,
    signal = this.shutdown.signal,
    uploadStillCurrent?: () => boolean,
    epoch = this.transportEpoch
  ): Promise<Response> {
    const { preferenceVersion } = this.readVersions()
    const token = config.access ? await config.access.get(signal) : config.token
    signal.throwIfAborted()
    if (uploadStillCurrent && !uploadStillCurrent()) throw new SyncBatchSuperseded()
    const response = await fetch(config.url + path, {
      method: body === undefined ? 'GET' : 'POST',
      body,
      headers: {
        ...this.authHeaders(config, token, epoch),
        'Content-Type': 'application/json',
        ...(preferenceVersion >= 2 ? { 'Sync-Preference-Read': '2' } : {}),
        ...(preferenceVersion >= 3 ? { 'Sync-Preference-Read-Max': '3' } : {}),
        'Sync-Preference-Read-Version': String(preferenceVersion),
        ...(path.startsWith('/v1/changes?') ? { 'Sync-Retain-Pages': '1' } : {})
      },
      redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(5000)])
    })
    if (response.status === 401 || response.status === 403) config.access?.invalidate(token)
    return response
  }

  private readVersions() {
    return { preferenceVersion: PROMPT_PURGE_SCHEMA_VERSION, modelVersion: 3 }
  }

  private canReadOperation(op: IncomingOperation): boolean {
    const versions = this.readVersions()
    const version = op.schemaVersion ?? 1
    if (op.kind === 'user_provider') {
      if (version === 1) return true
      if (version === lifecycleSchemaVersion) return version <= versions.preferenceVersion
      throw new Error('Preference sync operation kind does not support this schema version')
    }
    if (op.kind === 'user_model') {
      if (op.action !== undefined) {
        if (version !== lifecycleSchemaVersion) throw new Error('Preference sync lifecycle schema is invalid')
        return version <= versions.preferenceVersion
      }
      if (version === lifecycleSchemaVersion) return version <= versions.preferenceVersion
      return version <= versions.modelVersion
    }
    if (op.kind === 'preference' || op.kind === 'prompt') return version <= versions.preferenceVersion
    if (version !== 1) throw new Error('Preference sync operation kind does not support this schema version')
    return true
  }

  private openOperation(config: TransportConfig, op: IncomingOperation) {
    const encrypted = Buffer.from(op.ciphertext, 'base64')
    if (encrypted.length < 28 || op.revision !== op.base + 1) throw new Error('Invalid preference sync operation')
    const decipher = createDecipheriv('aes-256-gcm', config.key, encrypted.subarray(0, 12))
    decipher.setAAD(Buffer.from(associatedData(config.space, op)))
    decipher.setAuthTag(encrypted.subarray(-16))
    const plaintext = Buffer.concat([decipher.update(encrypted.subarray(12, -16)), decipher.final()]).toString()
    const payload = z.strictObject({ id: z.string(), value: z.unknown() }).parse(JSON.parse(plaintext))
    if (op.entity !== this.entity(payload.id) || !Object.hasOwn(payload, 'value'))
      throw new Error('Preference sync entity mismatch or incomplete payload')
    return payload
  }

  private decode(
    op: IncomingOperation,
    payload: ReturnType<PreferenceSyncService['openOperation']>
  ): PreferenceSyncChange {
    const recordSchema = {
      preference: z.union([
        syncPreferenceRecord,
        syncTranslateLanguage,
        syncProviderOrder,
        syncAssistantGeneration,
        syncModelSetting,
        syncPromptOrder
      ]),
      user_provider: providerRecord,
      user_model:
        op.schemaVersion === 3
          ? syncPresetModel
          : op.schemaVersion === lifecycleSchemaVersion && op.action
            ? syncModelLifecycle
            : syncModel,
      agent: syncAgent,
      assistant: syncAssistant,
      group: groupRecord,
      prompt: op.action ? syncPromptLifecycle : syncPrompt,
      prompt_binding: syncPromptBinding
    }[op.kind]
    const lifecycleFields =
      (op.kind === 'user_provider' || op.kind === 'user_model' || op.kind === 'prompt') && op.action
        ? { action: op.action, ...(op.action === 'restore' ? { restoreRevision: op.base } : {}) }
        : {}
    const preference = recordSchema.parse({ key: payload.id, value: payload.value, ...lifecycleFields })
    const isModelV2 = isModelSyncRecord(preference) && preference.value.configuration !== undefined
    const schemaVersion = op.schemaVersion ?? 1
    const expectedVersion =
      isPromptLifecycleSyncRecord(preference) && preference.action === 'purge'
        ? PROMPT_PURGE_SCHEMA_VERSION
        : isPromptLifecycleSyncRecord(preference) ||
            (isPromptSyncRecord(preference) && schemaVersion === PROMPT_LIFECYCLE_SCHEMA_VERSION)
          ? PROMPT_LIFECYCLE_SCHEMA_VERSION
          : op.kind === 'preference'
            ? getPreferenceSchemaVersion(preference.key, preference.value)
            : isProviderLifecycleSyncRecord(preference) || isModelLifecycleSyncRecord(preference)
              ? lifecycleSchemaVersion
              : isPresetModelSyncRecord(preference)
                ? 3
                : (op.kind === 'user_provider' || op.kind === 'user_model') && schemaVersion === lifecycleSchemaVersion
                  ? lifecycleSchemaVersion
                  : isModelV2
                    ? 2
                    : 1
    const translationSelection = translateSelectionKey.safeParse(preference.key).data
    if (
      schemaVersion !== expectedVersion &&
      !(schemaVersion === 8 && isSyncDefaultModel(preference)) &&
      !(schemaVersion === 10 && translationSelection)
    )
      throw new Error('Preference sync record schema version mismatch')
    if (
      isProviderLifecycleSyncRecord(preference) ||
      isModelLifecycleSyncRecord(preference) ||
      isPromptLifecycleSyncRecord(preference)
    ) {
      if (
        preference.action !== op.action ||
        (preference.action === 'restore' && preference.restoreRevision !== op.base)
      )
        throw new Error('Preference sync lifecycle action mismatch')
    } else if (isPromptBindingSyncRecord(preference)) {
      if ((preference.value === null) !== (op.action === 'delete'))
        throw new Error('Preference sync binding action mismatch')
    } else if (isGroupSyncRecord(preference)) {
      if (
        getGroupSyncAction(preference) !== op.action ||
        (op.action === 'restore' && preference.value.restoreRevision !== op.base)
      )
        throw new Error('Preference sync group action mismatch')
    } else if (op.action !== undefined) {
      throw new Error('Preference sync action is not supported for this kind')
    }
    return {
      preference,
      operationId: op.id,
      revision: op.revision,
      ...(isSyncDefaultModel(preference) ||
      translationSelection ||
      schemaVersion === lifecycleSchemaVersion ||
      isPromptSyncRecord(preference) ||
      isPromptLifecycleSyncRecord(preference)
        ? { schemaVersion }
        : {})
    }
  }

  private preferenceWriteVersion(state: PreferenceSyncState, record: PreferenceSyncChange['preference']) {
    if (isPromptLifecycleSyncRecord(record) && record.action === 'purge') return PROMPT_PURGE_SCHEMA_VERSION
    if (isPromptLifecycleSyncRecord(record) || (isPromptSyncRecord(record) && state.promptsAtSchema18[record.key]))
      return PROMPT_LIFECYCLE_SCHEMA_VERSION
    if (isProviderLifecycleSyncRecord(record) || isModelLifecycleSyncRecord(record)) return lifecycleSchemaVersion
    if (isProviderSyncRecord(record) && state.providersAtSchema14[record.key]) return lifecycleSchemaVersion
    if (isModelSyncRecord(record) && state.modelsAtSchema14[record.key]) return lifecycleSchemaVersion
    if (isSyncDefaultModel(record) && state.defaultsAtSchema8[record.key]) return 8
    const selection = translateSelectionKey.safeParse(record.key).data
    if (selection && state.translateSelectionsAtSchema10[selection]) return 10
    return getPreferenceSchemaVersion(record.key, record.value)
  }

  private modelWriteVersion(
    state: PreferenceSyncState,
    record: PreferenceSyncChange['preference']
  ): ModelSchemaVersion {
    if (isPresetModelSyncRecord(record)) return 3
    if (
      isModelSyncRecord(record) &&
      (record.value.configuration !== undefined || state.modelsAtSchema2[record.key] === true)
    )
      return 2
    return 1
  }

  private canPublishVersion(
    state: PreferenceSyncState,
    record: PreferenceSyncChange['preference'],
    versions: SyncWriteVersions
  ): boolean {
    if (isPromptLifecycleSyncRecord(record) && record.action === 'purge' && !versions.promptErasureScopes) return false
    return (
      this.modelWriteVersion(state, record) <= versions.modelWriteVersion &&
      this.preferenceWriteVersion(state, record) <= versions.preferenceWriteVersion
    )
  }

  private canPublishFrozen(edit: FrozenEdit, versions: SyncWriteVersions): boolean {
    const {
      erasureScopes,
      ops: [op]
    } = frozenBatch.parse(JSON.parse(edit.body))
    if (erasureScopes && !versions.erasureScopes) return false
    if (erasureScopes && (op.kind === 'prompt' || op.kind === 'prompt_binding') && !versions.promptErasureScopes)
      return false
    const schemaVersion = op.schemaVersion ?? 1
    const preferenceGated =
      (op.kind === 'user_provider' || op.kind === 'user_model') &&
      (op.action !== undefined || schemaVersion === lifecycleSchemaVersion)
    const supported =
      preferenceGated || op.kind !== 'user_model' ? versions.preferenceWriteVersion : versions.modelWriteVersion
    return schemaVersion <= supported
  }

  private async negotiateWriteVersions(
    config: TransportConfig,
    state: PreferenceSyncState
  ): Promise<SyncWriteVersions> {
    const cache = this.writeCapabilities
    const versions: SyncWriteVersions = cache?.versions ?? {
      modelWriteVersion: 1,
      preferenceWriteVersion: 1,
      erasureScopes: false,
      promptErasureScopes: false
    }
    const waiting =
      [state.frozen, ...Object.values(state.deferredBatches)].some(
        (edit) => edit && !this.canPublishFrozen(edit, versions)
      ) ||
      Object.values(state.pending).some((entry) => entry && !this.canPublishVersion(state, entry.preference, versions))
    if (cache && performance.now() - cache.checkedAt < (waiting ? 3000 : 30000)) return versions

    let negotiated: SyncWriteVersions = {
      modelWriteVersion: 1,
      preferenceWriteVersion: 1,
      erasureScopes: false,
      promptErasureScopes: false
    }
    try {
      const response = await this.request(
        config,
        '/v1/capabilities',
        JSON.stringify({ protocolVersion: 1, modelReadVersion: 3, modelWriteVersion: 3 })
      )
      if (response.ok) {
        const policy = syncCapabilitiesSchema.safeParse(await response.json())
        if (policy.success) {
          negotiated = policy.data
          if (policy.data.notifications && !this.notifications && !this.shutdown.signal.aborted) {
            const notifications = {
              ready: false,
              deadline: 0,
              retryAt: 0,
              retryDelay: 1000,
              pullRetryDelay: 1000,
              pullAt: 0,
              lastPullAt: performance.now()
            }
            this.notifications = notifications
            this.connectNotifications(config, notifications)
          }
        }
      } else {
        await response.body?.cancel()
      }
    } catch {
      // Legacy writes can proceed when the capability endpoint is unavailable.
    }
    this.writeCapabilities = { versions: negotiated, checkedAt: performance.now() }
    return negotiated
  }

  private erasureParents(record: PreferenceSyncChange['preference']): string[] | undefined {
    if (isProviderSyncRecord(record) || isProviderLifecycleSyncRecord(record)) return []
    if (isProviderEndpointSyncRecord(record)) {
      return [this.entity(`provider/${providerEndpointIdentity(record.key).providerId}`)]
    }
    if (isProviderSettingSyncRecord(record)) return [this.entity(`provider/${providerSettingId(record.key)}`)]
    if (isModelSettingSyncRecord(record)) {
      const id = modelSettingId(record.key)
      const [providerId] = id.split('::', 1)
      return [this.entity(`model/${id}`), this.entity(`provider/${providerId}`)]
    }
    if (isModelSyncRecord(record) || isModelLifecycleSyncRecord(record)) {
      const [providerId] = record.key.slice('model/'.length).split('::', 1)
      return [this.entity(`provider/${providerId}`)]
    }
    return undefined
  }

  private promptErasureScopes(state: PreferenceSyncState, record: PreferenceSyncChange['preference']) {
    if (isPromptBindingSyncRecord(record)) {
      const { promptId } = getSyncPromptBindingIdentity(record.key)
      return { [this.entity(record.key)]: [this.entity(`prompt/${promptId}`)] }
    }
    if (!isPromptSyncRecord(record) && !isPromptLifecycleSyncRecord(record)) return
    const scopes: Record<string, string[]> = { [this.entity(record.key)]: [] }
    if (isPromptLifecycleSyncRecord(record) && record.action === 'purge') {
      // Use only associations whose original operations were accepted in this space.
      for (const key of Object.keys(state.revisions)) {
        if (!key.startsWith('prompt_binding/')) continue
        const { promptId } = getSyncPromptBindingIdentity(key as SyncPromptBinding['key'])
        const parent = `prompt/${promptId}` as const
        if (state.purgedPrompts[parent] === undefined) scopes[this.entity(key)] = [this.entity(parent)]
      }
    }
    return scopes
  }

  private canPublishConnectionSettingsTx(
    tx: DbOrTx,
    state: PreferenceSyncState,
    record: PreferenceSyncChange['preference']
  ): boolean {
    if (isModelSettingSyncRecord(record)) return modelService.canPublishModelSettingTx(tx, state, record)
    if (isProviderEndpointSyncRecord(record)) {
      return providerService.canPublishProviderSettingsTx(tx, state, providerEndpointIdentity(record.key).providerId)
    }
    if (isProviderSettingSyncRecord(record)) {
      return providerService.canPublishProviderSettingsTx(tx, state, providerSettingId(record.key))
    }
    return true
  }

  private freeze(
    tx: DbOrTx,
    config: TransportConfig,
    state: PreferenceSyncState,
    versions: SyncWriteVersions
  ): FrozenEdit | undefined {
    const heldEntities = new Set(state.heldPullBatches.flatMap(({ entities }) => entities))
    if (state.frozen) {
      const key = state.frozen.preference.key
      if (
        !heldEntities.has(this.entity(key)) &&
        this.canPublishFrozen(state.frozen, versions) &&
        this.canPublishConnectionSettingsTx(tx, state, state.frozen.preference)
      )
        return state.frozen
      state.deferredBatches[key] = state.frozen
      state.frozen = null
    }
    for (const edit of Object.values(state.deferredBatches)) {
      if (
        !edit ||
        !this.canPublishFrozen(edit, versions) ||
        !this.canPublishConnectionSettingsTx(tx, state, edit.preference)
      )
        continue
      const key = edit.preference.key
      // A legacy client may have advanced the local revision without seeing this batch.
      if (heldEntities.has(this.entity(key)) || (state.revisions[key] ?? 0) !== edit.baseRevision) continue
      delete state.deferredBatches[key]
      state.frozen = edit
      return edit
    }
    const pending = Object.values(state.pending)
    const detachingPrompts = new Set(
      pending.flatMap((entry) => {
        const record = entry?.preference
        return record && isPromptBindingSyncRecord(record) && record.value === null
          ? [getSyncPromptBindingIdentity(record.key).promptId]
          : []
      })
    )
    let preparedPromptOrder: SyncPromptOrder | undefined
    const edit = pending.find((entry) => {
      if (!entry) return false
      const { preference } = entry
      if (
        heldEntities.has(this.entity(preference.key)) ||
        findFrozenSyncEdit(state, preference.key) ||
        (entry.recovered && (state.revisions[preference.key] ?? 0) !== entry.baseRevision) ||
        !this.canPublishVersion(state, preference, versions) ||
        !this.canPublishConnectionSettingsTx(tx, state, preference)
      )
        return false
      if (isProviderLifecycleSyncRecord(preference)) {
        return state.providers[preference.key] !== undefined && (state.revisions[preference.key] ?? 0) > 0
      }
      if (isModelLifecycleSyncRecord(preference)) {
        const [providerId] = preference.key.slice('model/'.length).split('::', 1)
        const providerKey = `provider/${providerId}` as const
        return (
          state.providers[providerKey] !== undefined &&
          (state.revisions[providerKey] ?? 0) > 0 &&
          (state.models[preference.key] !== undefined || state.deletedModels[preference.key] !== undefined) &&
          (state.revisions[preference.key] ?? 0) > 0
        )
      }
      if (isModelSyncRecord(preference)) {
        const [providerId] = preference.key.slice('model/'.length).split('::', 1)
        const key = `provider/${providerId}` as const
        return state.providers[key] === 'linked' && state.revisions[key] !== undefined
      }
      if (isAssistantGenerationSyncRecord(preference))
        return assistantDataService.canPublishGenerationTx(tx, state, preference)
      if (isAssistantSyncRecord(preference) && preference.value.groupId) {
        const key = `group/${preference.value.groupId}` as const
        const membership = state.assistantGroups[key]?.status
        if (entry.recovered) return membership === 'linked' && state.revisions[key] !== undefined
        return (
          membership === 'blocked' ||
          membership === 'removed' ||
          (membership === 'linked' && state.revisions[key] !== undefined)
        )
      }
      if (isSyncPreferenceReference(preference) && !isVoiceLanguageReference(preference)) {
        if (
          preference.key === 'feature.quick_assistant.assistant_id' &&
          preference.value &&
          !state.revisions[`assistant/${preference.value}`]
        )
          return false
        if (
          referencedCustomLanguageCodes(preference.key, preference.value).some(
            (code) => state.revisions[translateLanguageEntityKey(code)] === undefined
          )
        )
          return false
        return application.get('PreferenceService').canResolveSyncReference(tx, state, preference)
      }
      if (isSyncDefaultModel(preference) && preference.value && typeof preference.value === 'object') {
        return modelService.canApplyPresetDefaultModelSyncTx(
          tx,
          preference.value,
          preference.key === 'feature.paintings.default_model_id'
        )
      }
      if (isSyncDefaultModel(preference) && typeof preference.value === 'string') {
        const key = `model/${preference.value}` as const
        return state.models[key] === 'linked' && state.revisions[key] !== undefined
      }
      if (isPresetModelSyncRecord(preference)) return modelService.canPublishPresetModelSyncTx(tx, preference)
      if (isProviderSyncOrderRecord(preference)) {
        return preference.value.every((providerId) => {
          const key = `provider/${providerId}` as const
          const membership = state.providers[key]
          if (membership === 'linked') return state.revisions[key] !== undefined
          return membership !== 'importing'
        })
      }
      if (isPromptBindingSyncRecord(preference)) return promptService.canPublishPromptBindingTx(tx, state, preference)
      if (isPromptLifecycleSyncRecord(preference)) {
        if (state.prompts[preference.key] !== 'linked' || !state.revisions[preference.key]) return false
        const deleted = state.deletedPrompts[preference.key]
        return preference.action === 'restore'
          ? deleted === entry.baseRevision && deleted === preference.restoreRevision
          : preference.action === 'purge'
            ? deleted === entry.baseRevision
            : deleted === undefined
      }
      if (isPromptOrderSyncRecord(preference)) {
        preparedPromptOrder = promptService.preparePromptOrderTx(tx, state, preference)
        return preparedPromptOrder !== undefined
      }
      if (isGroupOrderSyncRecord(preference))
        return preference.value.every(
          (id) => state.revisions[`group/${id}`] && !state.deletedAssistantGroups[`group/${id}`]
        )
      if (isGroupSyncRecord(preference) && preference.value.deleted) return entry.baseRevision > 0
      if (isPromptSyncRecord(preference) && preference.value.visibility === 'global')
        return !detachingPrompts.has(preference.key.slice('prompt/'.length))
      if (isPromptSyncRecord(preference) && state.prompts[preference.key] === 'importing')
        return promptService.hasReadyPromptImportTargetTx(tx, state, preference)
      return true
    })
    if (!edit) return

    const preferenceVersion = this.preferenceWriteVersion(state, edit.preference)
    const writeVersion = preferenceVersion > 1 ? preferenceVersion : this.modelWriteVersion(state, edit.preference)
    let preference =
      preparedPromptOrder ??
      (isModelSyncRecord(edit.preference) &&
      (writeVersion === 2 ||
        (writeVersion === lifecycleSchemaVersion && state.modelsAtSchema2[edit.preference.key] === true))
        ? {
            ...edit.preference,
            value: { ...edit.preference.value, configuration: edit.preference.value.configuration ?? {} }
          }
        : edit.preference)
    if (isAssistantSyncRecord(preference) && preference.value.groupId) {
      const membership = state.assistantGroups[`group/${preference.value.groupId}`]?.status
      if (membership === 'blocked' || membership === 'removed') {
        preference = { ...preference, value: { ...preference.value, groupId: undefined } }
      }
    }
    const { key, value } = preference
    let kind: Operation['kind'] = 'preference'
    if (
      isProviderSyncRecord(edit.preference) ||
      isProviderEndpointSyncRecord(edit.preference) ||
      isProviderSettingSyncRecord(edit.preference) ||
      isProviderLifecycleSyncRecord(edit.preference)
    )
      kind = 'user_provider'
    if (
      isModelSyncRecord(edit.preference) ||
      isPresetModelSyncRecord(edit.preference) ||
      isModelLifecycleSyncRecord(edit.preference)
    )
      kind = 'user_model'
    if (isAgentSyncRecord(edit.preference)) kind = 'agent'
    if (isAssistantSyncRecord(edit.preference)) kind = 'assistant'
    if (isGroupSyncRecord(edit.preference) || isGroupOrderSyncRecord(edit.preference)) kind = 'group'
    if (isPromptSyncRecord(edit.preference) || isPromptLifecycleSyncRecord(edit.preference)) kind = 'prompt'
    let action: Operation['action']
    if (isProviderLifecycleSyncRecord(edit.preference) || isModelLifecycleSyncRecord(edit.preference))
      action = edit.preference.action
    if (isGroupSyncRecord(edit.preference)) action = getGroupSyncAction(edit.preference)
    if (isPromptLifecycleSyncRecord(edit.preference)) action = edit.preference.action
    if (isPromptBindingSyncRecord(edit.preference)) {
      kind = 'prompt_binding'
      if (edit.preference.value === null) action = 'delete'
      else if (state.confirmedPromptBindings[edit.preference.key] === false) action = 'restore'
    }
    const op = {
      id: randomUUID(),
      entity: this.entity(key),
      kind,
      ...(action === undefined ? {} : { action }),
      ...(writeVersion > 1 ? { schemaVersion: writeVersion } : {}),
      base: edit.baseRevision,
      keyVersion: 1 as const
    }
    const nonce = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', config.key, nonce)
    cipher.setAAD(Buffer.from(associatedData(config.space, op)))
    const ciphertext = Buffer.concat([
      nonce,
      cipher.update(JSON.stringify({ id: key, value })),
      cipher.final(),
      cipher.getAuthTag()
    ])
    const parents = versions.erasureScopes ? this.erasureParents(preference) : undefined
    const scopes =
      parents !== undefined
        ? { [op.entity]: parents }
        : versions.promptErasureScopes
          ? this.promptErasureScopes(state, preference)
          : undefined
    const body = JSON.stringify({
      id: randomUUID(),
      ops: [{ ...op, ciphertext: ciphertext.toString('base64') }],
      ...(scopes === undefined ? {} : { erasureScopes: scopes })
    })
    state.frozen = { ...edit, preference, operationId: op.id, body }
    delete state.pending[key]
    return state.frozen
  }

  private async applyPulledChanges(
    before: PreferenceSyncState,
    checkpoint: string,
    changes: readonly PreferenceSyncChange[],
    signal: AbortSignal,
    replayedBatch?: HeldPreferenceSyncBatchRef
  ): Promise<void> {
    const preferences = application.get('PreferenceService')
    const targets: VoiceSyncLanguages = {}
    for (const record of [
      ...Object.values(before.deferredReferences),
      ...changes
        .filter(
          ({ operationId, preference }) => operationId !== findFrozenSyncEdit(before, preference.key)?.operationId
        )
        .map(({ preference }) => preference)
    ]) {
      if (record && isVoiceLanguageReference(record)) targets[record.key] = record.value
    }
    let availability: VoiceSyncAvailability | undefined
    if (Object.values(targets).some(Boolean)) {
      // Native resource checks complete outside the transaction that applies the page.
      const settings = preferences.readVoiceSyncSettings(application.get('DbService').getDb())
      availability = { settings, languages: await probeVoiceSyncAvailability(settings, targets, signal) }
    }
    signal.throwIfAborted()
    await preferences.applyPreferenceSyncPage(
      this.binding,
      before.cursor,
      checkpoint,
      changes,
      availability,
      replayedBatch
    )
  }

  private validatePullPage(before: Pick<PreferenceSyncState, 'cursor'>, page: PullPage) {
    const { batch, changes, upper } = page
    if (!changes.length) {
      if (batch || upper !== before.cursor) throw new Error('Preference sync received a missing batch')
      return
    }
    if (
      !batch ||
      batch.first !== before.cursor + 1 ||
      batch.last !== before.cursor + changes.length ||
      batch.last > upper ||
      changes.some((change, index) => change.seq !== batch.first + index) ||
      new Set(changes.map(({ entity }) => entity)).size !== changes.length
    )
      throw new Error('Preference sync received a partial or invalid batch')
    return batch
  }

  private nextReplayableBatch(before: PreferenceSyncState) {
    const read = this.readVersions()
    const blocked = new Set<string>()
    for (const batch of before.heldPullBatches) {
      if (
        batch.preferenceVersion > read.preferenceVersion ||
        batch.modelVersion > read.modelVersion ||
        batch.entities.some((entity) => blocked.has(entity))
      ) {
        batch.entities.forEach((entity) => blocked.add(entity))
        continue
      }
      return batch
    }
    return undefined
  }

  private async replayHeldBatch(
    config: TransportConfig,
    before: PreferenceSyncState,
    signal: AbortSignal
  ): Promise<boolean> {
    const batch = this.nextReplayableBatch(before)
    if (!batch) return false
    const db = application.get('DbService').getDb()
    const received = incomingChanges.parse(readHeldPreferenceSyncBatch(db, batch))
    if (received.some((op) => !this.canReadOperation(op)))
      throw new Error('Preference sync retained batch does not match its index')
    const decoded = received.map((op) => this.decode(op, this.openOperation(config, op)))
    await this.applyPulledChanges(before, before.checkpoint, decoded, signal, batch)
    return true
  }

  private hasDeferredProjections(state: PreferenceSyncState): boolean {
    return (
      Object.values(state.deferredModels).some((record) => record && isDeferredModelReady(state, record)) ||
      (Object.keys(state.deferredModelRestores) as SyncModel['key'][]).some((key) =>
        isDeferredModelRestoreReady(state, key)
      ) ||
      Object.values(state.deferredPromptBindings).some(
        (record) => record?.value && !isSyncPromptBindingBlocked(state, record.key)
      ) ||
      [
        state.deferredDefaults,
        state.deferredReferences,
        state.deferredAssistantGroups,
        state.deferredPresetModels
      ].some((records) => Object.keys(records).length > 0)
    )
  }

  private async readEpochTransition(
    config: TransportConfig,
    before: PreferenceSyncState,
    minimumEpoch: number,
    signal: AbortSignal
  ) {
    const query = new URLSearchParams({ after: String(before.cursor), afterCheckpoint: before.checkpoint })
    const response = await this.request(
      config,
      '/v1/recovery/transition?' + query,
      undefined,
      signal,
      undefined,
      before.epoch
    )
    if (!response.ok) {
      await response.body?.cancel()
      throw new Error('Preference sync could not verify the new recovery epoch')
    }
    const transition = transitionSchema.parse(await response.json())
    signal.throwIfAborted()
    const { from, to, erasedEntities, roots } = transition
    const excluded = new Set(erasedEntities)
    if (
      transition.spaceId !== config.space ||
      transition.deviceId !== config.device ||
      transition.instanceId !== config.instanceId ||
      from.epoch !== before.epoch ||
      from.after !== before.cursor ||
      from.checkpoint !== before.checkpoint ||
      to.epoch < minimumEpoch ||
      to.after > from.after ||
      String(to.epoch) !== response.headers.get('Sync-Epoch') ||
      (to.after === 0) !== (to.checkpoint === '') ||
      roots.some(({ entity }) => !excluded.has(entity)) ||
      new Set(roots.map(({ entity }) => entity)).size !== roots.length
    ) {
      throw new Error('Preference sync recovery transition does not match this profile')
    }
    return transition
  }

  private async recoverEpoch(
    config: TransportConfig,
    before: PreferenceSyncState,
    minimumEpoch: number,
    signal: AbortSignal
  ) {
    const { from, to, erasedEntities, roots } = await this.readEpochTransition(config, before, minimumEpoch, signal)
    signal.throwIfAborted()
    if (this.config !== config) throw new Error('Preference sync recovery profile changed')
    await application
      .get('PreferenceService')
      .applyPreferenceSyncPage(this.binding, before.cursor, to.checkpoint, [], undefined, undefined, {
        from,
        to,
        erasedEntities,
        roots,
        entityId: (key) => this.entity(key)
      })
    signal.throwIfAborted()
    this.reconnectAtEpoch(to.epoch, to.after)
    this.lastError = undefined
    this.pullRequested = true
  }

  private reconnectAtEpoch(epoch: number, cursor: number): void {
    this.transportEpoch = epoch
    this.pulledCursor = cursor
    const socket = this.notifications?.socket
    this.notifications = undefined
    socket?.terminate()
    this.writeCapabilities = undefined
  }

  private async tick(): Promise<void> {
    const config = this.config
    const signal = this.shutdown.signal
    if (!config || signal.aborted) return
    try {
      const db = application.get('DbService')
      let before = readPreferenceSyncState(db.getDb(), this.binding)
      if (before.epoch !== this.transportEpoch) this.reconnectAtEpoch(before.epoch, before.cursor)
      const query = new URLSearchParams({ after: String(before.cursor), afterCheckpoint: before.checkpoint })
      const response = await this.request(config, '/v1/changes?' + query)
      if (!response.ok) {
        const epoch = await publishedEpochChange(response, before.epoch)
        await response.body?.cancel()
        if (epoch) {
          await this.recoverEpoch(config, before, epoch, signal)
          return
        }
        throw new Error(`Preference sync pull returned ${response.status}`)
      }
      const page = pageSchema.parse(await response.json())
      signal.throwIfAborted()
      const batch = this.validatePullPage(before, page)
      if (await this.replayHeldBatch(config, before, signal)) before = readPreferenceSyncState(db.getDb(), this.binding)
      signal.throwIfAborted()

      if (batch) {
        const heldEntities = new Set(before.heldPullBatches.flatMap(({ entities }) => entities))
        const decoded = page.changes.flatMap((op) => {
          const payload = this.openOperation(config, op)
          return this.canReadOperation(op) ? [this.decode(op, payload)] : []
        })
        if (decoded.length !== page.changes.length || page.changes.some(({ entity }) => heldEntities.has(entity))) {
          db.withWriteTx((tx) => {
            const state = readPreferenceSyncState(tx, this.binding)
            holdPreferenceSyncBatch(
              tx,
              state,
              {
                first: batch.first,
                entities: page.changes.map(({ entity }) => entity),
                ...heldSyncRequirements(page.changes)
              },
              batch.checkpoint,
              page.changes
            )
          })
        } else {
          await this.applyPulledChanges(before, batch.checkpoint, decoded, signal)
        }
        this.pulledCursor = batch.last
        if (batch.last !== page.upper) {
          this.lastError = undefined
          this.pullRequested = true
          return
        }
      } else if (this.hasDeferredProjections(before)) {
        await this.applyPulledChanges(before, before.checkpoint, [], signal)
      }
      this.shutdown.signal.throwIfAborted()
      const current = readPreferenceSyncState(db.getDb(), this.binding)
      if (current.uploadHold && current.uploadHold.retryAt > Date.now()) {
        if (!this.writeCapabilities) await this.negotiateWriteVersions(config, current)
        signal.throwIfAborted()
        this.lastError = undefined
        return
      }
      const versions = await this.negotiateWriteVersions(config, current)
      this.shutdown.signal.throwIfAborted()

      const frozen = db.withWriteTx((tx) => {
        const state = readPreferenceSyncState(tx, this.binding)
        const previous = state.frozen
        const batch = this.freeze(tx, config, state, versions)
        if (batch) delete state.uploadHold
        if (batch || previous !== state.frozen) writePreferenceSyncState(tx, state)
        return batch
      })
      if (frozen) {
        const uploadStillCurrent = () => {
          const tx = db.getDb()
          const state = readPreferenceSyncState(tx, this.binding)
          return (
            state.frozen?.operationId === frozen.operationId &&
            this.canPublishConnectionSettingsTx(tx, state, frozen.preference)
          )
        }
        const pushed = await this.request(config, '/v1/batches', frozen.body, signal, uploadStillCurrent)
        await pushed.body?.cancel()
        signal.throwIfAborted()
        if (!pushed.ok && !uploadStillCurrent()) throw new SyncBatchSuperseded()
        const uploadHold = getUploadHold(pushed)
        if (uploadHold) {
          db.withWriteTx((tx) => {
            const state = readPreferenceSyncState(tx, this.binding)
            state.uploadHold = uploadHold
            writePreferenceSyncState(tx, state)
          })
        } else if (!pushed.ok) {
          if (
            frozenBatch.parse(JSON.parse(frozen.body)).erasureScopes ||
            isModelSyncRecord(frozen.preference) ||
            isPresetModelSyncRecord(frozen.preference) ||
            isModelLifecycleSyncRecord(frozen.preference) ||
            isProviderLifecycleSyncRecord(frozen.preference) ||
            isSyncDefaultModel(frozen.preference) ||
            this.preferenceWriteVersion(current, frozen.preference) > 1
          )
            this.writeCapabilities = undefined
          throw new Error(`Preference sync push returned ${pushed.status}`)
        }
      }
      this.lastError = undefined
    } catch (error) {
      if (this.shutdown.signal.aborted) return
      if (error instanceof SyncBatchSuperseded) {
        this.lastError = undefined
        this.pullRequested = true
        return
      }
      const failure =
        error instanceof Error && error.message.startsWith('Preference sync')
          ? error.message
          : 'Preference sync unavailable'
      if (this.lastError !== failure) logger.warn(failure)
      this.lastError = failure
    }
  }
}
