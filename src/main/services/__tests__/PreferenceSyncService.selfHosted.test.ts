import '@data/services/AgentGlobalSkillService'
import { createCipheriv, createHmac, hkdfSync, randomBytes, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { setupTestDatabase } from '@test-helpers/db'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { MockMainDbServiceUtils } from '@test-mocks/main/DbService'
import Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { dialog, safeStorage, shell } from 'electron'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { type WebSocket, WebSocketServer } from 'ws'

import { application } from '@application'
import { preparePreferenceSyncDatabaseRestore } from '@data/db/restore/preferenceSyncRestore'
import { PreferenceSeeder } from '@data/db/seeding/seeders/preferenceSeeder'
import { TranslateLanguageSeeder } from '@data/db/seeding/seeders/translateLanguageSeeder'
import { PreferenceService } from '@data/PreferenceService'
import { readPreferenceSyncState, writePreferenceSyncState } from '@data/preferenceSyncState'
import { agentService } from '@data/services/AgentService'
import { assistantDataService } from '@data/services/AssistantService'
import { groupService } from '@data/services/GroupService'
import { modelService } from '@data/services/ModelService'
import { promptService } from '@data/services/PromptService'
import { providerService } from '@data/services/ProviderService'
import { translateLanguageService } from '@data/services/TranslateLanguageService'
import { BaseService } from '@main/core/lifecycle'
import type * as platform from '@main/core/platform'
import { preferenceSyncHandlers } from '@main/ipc/handlers/preferenceSync'
import { IpcRouter } from '@main/ipc/IpcRouter'
import { parsePersistedLangCode, ThemeMode } from '@shared/data/preference/preferenceTypes'
import { createUniqueModelId, MODEL_CAPABILITY } from '@shared/data/types/model'
import type { CherryCloudStatus } from '@shared/ipc/schemas/cherryCloud'
import { preferenceSyncRequestSchemas, type PreferenceSyncStatus } from '@shared/ipc/schemas/preferenceSync'

import { approveOfficialSyncPairing, OfficialPreferenceSyncPairing } from '../officialPreferenceSyncPairing'
import { PreferenceSyncService } from '../PreferenceSyncService'

vi.unmock('@main/data/PreferenceService')
vi.mock('@main/core/platform', async (importOriginal) => ({
  ...(await importOriginal<typeof platform>()),
  isDev: false
}))

const sealed = Buffer.from('v11-fixture-sealed-value')
const db = setupTestDatabase()
const fetchSync = vi.fn<typeof fetch>()
const enrollment = {
  origin: 'https://sync.example.com',
  instanceId: 'ab'.repeat(16),
  spaceId: 'my-space',
  deviceId: 'my-device',
  token: 'x'.repeat(43),
  spaceKey: 'cd'.repeat(32)
}
const discovery = {
  instanceId: enrollment.instanceId,
  mode: 'self-hosted',
  authentication: 'local-device-token',
  protocolVersions: [1]
}
const binding = {
  instanceId: enrollment.instanceId,
  mode: 'self-hosted',
  spaceId: enrollment.spaceId,
  deviceId: enrollment.deviceId,
  epoch: 1,
  keyVersion: 1
}
const officialTarget = {
  mode: 'official',
  origin: 'https://official-sync.example.com',
  accountId: '551bcaf2-0fd8-403b-accd-258ccd9161d4',
  spaceId: '623608fd-b039-474e-92c5-95034f812e8a',
  deviceId: 'fdc36f37-d43f-4670-90d8-f9f16754162b'
} as const
const officialEnrollment = { ...officialTarget, spaceKey: 'af'.repeat(32) }
const officialGrant = 'g'.repeat(43)
let sync: PreferenceSyncService
let prefs: PreferenceService
let directory: string
let credentials: string
let recovery: string
let bootstrap: string
let pairingDraft: string

function syncState(sqlite = db.sqlite) {
  const row = sqlite.prepare("select value from app_state where key = 'sync.preferences.v1'").get() as {
    value: string
  }
  return JSON.parse(row.value)
}

beforeEach(async () => {
  BaseService.resetInstances()
  new PreferenceSeeder().run(db.db)
  directory = mkdtempSync(join(tmpdir(), 'cherry-self-hosted-sync-'))
  credentials = join(directory, 'credentials', 'sync.enc')
  recovery = join(directory, 'recovery')
  bootstrap = join(directory, 'credentials', 'bootstrap.enc')
  pairingDraft = join(directory, 'credentials', 'pairing.enc')
  vi.spyOn(safeStorage, 'isAsyncEncryptionAvailable').mockResolvedValue(true)
  vi.spyOn(safeStorage, 'isEncryptionAvailable').mockReturnValue(true)
  vi.spyOn(safeStorage, 'getSelectedStorageBackend').mockReturnValue('gnome_libsecret')
  vi.spyOn(safeStorage, 'encryptStringAsync').mockResolvedValue(sealed)
  vi.spyOn(safeStorage, 'decryptStringAsync').mockImplementation(async () => ({
    result: vi.mocked(safeStorage.encryptStringAsync).mock.lastCall![0],
    shouldReEncrypt: false
  }))
  vi.spyOn(application, 'getPath').mockImplementation((key, filename) => {
    if (key === 'feature.preference_sync.credentials_file') return credentials
    if (key === 'feature.preference_sync.bootstrap_file') return bootstrap
    if (key === 'feature.preference_sync.pairing_file') return pairingDraft
    if (key === 'feature.preference_sync.account_hold_file') return join(directory, 'account-hold')
    if (key === 'feature.preference_sync.recovery') return filename ? join(recovery, filename) : recovery
    return db.sqlite.name
  })
  fetchSync.mockReset().mockImplementation(async (target) => {
    const path = new URL(String(target)).pathname
    if (path === '/v1/sync/info') return Response.json(discovery)
    if (path === '/v1/sync/binding') return Response.json(binding)
    if (path === '/v1/capabilities') return Response.json({ protocolVersion: 1, modelWriteVersion: 1 })
    return Response.json({ upper: 0, changes: [] })
  })
  vi.stubGlobal('fetch', fetchSync)
  vi.spyOn(application.get('DbService'), 'createSnapshot').mockImplementation((target) => {
    db.sqlite.prepare('VACUUM INTO ?').run(target)
  })
  prefs = new PreferenceService()
  MockApplicationUtils.setService('PreferenceService', prefs)
  await prefs._doInit()
  sync = new PreferenceSyncService()
  await sync._doInit()
  await vi.waitFor(() => expect(sync.getStatus()).toEqual({ state: 'local' }))
})

afterEach(async () => {
  await sync._doStop()
  await prefs._doStop()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  rmSync(directory, { recursive: true, force: true })
})

function fixtureCloud(accountId: string, deviceId: string = officialTarget.deviceId, token = officialGrant) {
  const observers = new Set<(status: CherryCloudStatus) => void>()
  let sessionId = randomUUID()
  let status: CherryCloudStatus = { accountId, phase: 'signed-in', scopeId: '1', revision: 1, displayName: null }
  const grant = vi.fn(async (url: string, init: { body: string }) => {
    const body = JSON.parse(init.body)
    if (!url.endsWith('/grants'))
      return Response.json({
        audience: officialTarget.origin,
        space_id: body.space_id,
        account_id: accountId,
        device_id: body.target_device_id ?? deviceId
      })
    return Response.json({
      grant: token,
      audience: officialTarget.origin,
      space_id: body.space_id,
      device_id: deviceId,
      expires_at: new Date(Date.now() + 90_000).toISOString()
    })
  })
  MockApplicationUtils.setService('CherryCloudService', {
    getApiOrigin: () => 'https://cloud.example.com',
    getStatus: async () => status,
    isCurrentScope: (scope: string) => status.scopeId === scope,
    getAuthenticatedDeviceId: (scope: string) => (status.scopeId === scope ? deviceId : undefined),
    getAuthenticatedSessionId: (scope: string) => (status.scopeId === scope ? sessionId : undefined),
    authenticatedFetch: grant,
    onStatusChanged: (listener: (value: CherryCloudStatus) => void) => {
      observers.add(listener)
      return { dispose: () => observers.delete(listener) }
    }
  })
  return {
    grant,
    changeAccount(accountId: string | null) {
      sessionId = randomUUID()
      status = {
        ...status,
        accountId,
        phase: accountId ? 'signed-in' : 'signed-out',
        scopeId: String(status.revision + 1),
        revision: status.revision + 1
      }
      for (const notify of observers) notify(status)
    }
  }
}

it('pairs through confirmed IPC after restart and links the device only after its own Cloud grant is accepted', async () => {
  const cloud = fixtureCloud(officialTarget.accountId)
  MockApplicationUtils.setService('PreferenceSyncService', sync)
  const router = new IpcRouter(preferenceSyncRequestSchemas, preferenceSyncHandlers)
  const sender = { senderId: 'settings-window' }
  const create = () =>
    router.dispatch('preference_sync.official.pairing.begin', undefined, sender) as ReturnType<
      PreferenceSyncService['beginOfficialPairing']
    >
  const begin = await create()
  expect(begin).toEqual({ request: begin.request, fingerprint: expect.any(String) })
  expect(readFileSync(pairingDraft)).toEqual(sealed)
  if (process.platform !== 'win32') expect(statSync(pairingDraft).mode & 0o777).toBe(0o600)
  const source = { ...officialEnrollment, deviceId: '2f6ea417-fa10-4faf-ace3-d8dca78cb852' }
  const { response, fingerprint } = await approveOfficialSyncPairing(begin.request, begin.fingerprint, source)
  const finish = (confirmed: boolean) =>
    router.dispatch('preference_sync.official.pairing.finish', { response, fingerprint, confirmed }, sender)

  await expect(finish(false)).rejects.toThrow(/Invalid input/)
  expect(cloud.grant).not.toHaveBeenCalled()
  await sync._doStop()
  await sync._doInit()
  const cloudSession = vi.spyOn(application.get('CherryCloudService'), 'getAuthenticatedSessionId')
  cloudSession.mockReturnValueOnce(randomUUID())
  await expect(finish(true)).rejects.toThrow(/pending request/)
  expect(cloud.grant).not.toHaveBeenCalled()
  await expect(create()).resolves.toEqual(begin)
  cloud.grant.mockResolvedValueOnce(new Response(null, { status: 403 }))
  await expect(finish(true)).rejects.toThrow(/official enrollment is unavailable/)
  expect(existsSync(credentials)).toBe(false)
  expect(existsSync(recovery)).toBe(false)
  expect(readFileSync(pairingDraft)).toEqual(sealed)
  expect(fetchSync).not.toHaveBeenCalled()

  await expect(finish(true)).resolves.toMatchObject({ state: 'active', target: officialTarget })
  expect(sync.getStatus().target).not.toHaveProperty('spaceKey')
  expect(JSON.parse(vi.mocked(safeStorage.encryptStringAsync).mock.lastCall![0]).enrollment).toEqual(officialEnrollment)
  expect(existsSync(pairingDraft)).toBe(false)
  await expect(finish(true)).rejects.toThrow(/already linked/)
})

it('replaces an expired saved pairing request after restart without redeeming it', async () => {
  const cloud = fixtureCloud(officialTarget.accountId)
  const pending = await sync.beginOfficialPairing()
  const source = { ...officialEnrollment, deviceId: randomUUID() }
  const { response, fingerprint } = await approveOfficialSyncPairing(pending.request, pending.fingerprint, source)
  await sync._doStop()
  await sync._doInit()
  const now = vi.spyOn(Date, 'now').mockReturnValue(pending.request.expiresAt)
  try {
    await expect(sync.finishOfficialPairing(response, fingerprint)).rejects.toThrow(/pending request/)
    expect(cloud.grant).not.toHaveBeenCalled()
    expect(existsSync(credentials)).toBe(false)
    const fresh = await sync.beginOfficialPairing()
    expect(fresh.request.requestId).not.toBe(pending.request.requestId)
    expect(fresh.request.expiresAt).toBeGreaterThan(pending.request.expiresAt)
    expect(readFileSync(pairingDraft)).toEqual(sealed)
  } finally {
    now.mockRestore()
  }
})

it('persists the initial space and key before the Cloud call and retries with the same identity after a lost reply', async () => {
  const cloud = fixtureCloud(officialTarget.accountId)
  MockApplicationUtils.setService('PreferenceSyncService', sync)
  const router = new IpcRouter(preferenceSyncRequestSchemas, preferenceSyncHandlers)
  const initialize = (confirmed: boolean) =>
    router.dispatch('preference_sync.official.space.initialize', { confirmed }, { senderId: 'settings-window' })
  await expect(initialize(false)).rejects.toThrow(/Invalid input/)
  expect(cloud.grant).not.toHaveBeenCalled()
  cloud.grant.mockImplementationOnce(async () => {
    expect(readFileSync(bootstrap)).toEqual(sealed)
    throw new Error('fixture response lost')
  })
  await expect(initialize(true)).rejects.toThrow(/response lost/)
  const pending = JSON.parse(vi.mocked(safeStorage.encryptStringAsync).mock.lastCall![0])
  expect(pending).toMatchObject({ accountId: officialTarget.accountId, deviceId: officialTarget.deviceId })
  expect(readdirSync(directory)).toEqual(['credentials'])
  expect(existsSync(credentials)).toBe(false)
  expect(fetchSync).not.toHaveBeenCalled()
  await sync._doStop()
  await sync._doInit()
  await expect(initialize(true)).resolves.toMatchObject({ state: 'active', target: { spaceId: pending.spaceId } })
  const requests = cloud.grant.mock.calls.filter(([url]) => url.endsWith('/spaces'))
  expect(requests.map(([, init]) => JSON.parse(init.body))).toEqual([
    { space_id: pending.spaceId },
    { space_id: pending.spaceId }
  ])
  expect(JSON.parse(vi.mocked(safeStorage.encryptStringAsync).mock.lastCall![0]).enrollment.spaceKey).toBe(
    pending.spaceKey
  )
  expect(existsSync(bootstrap)).toBe(false)
})

it('rejects official enrollment without a grant for the confirmed account and creates no destination or backup', async () => {
  const cloud = fixtureCloud('708106a1-0935-4f4e-9db2-e8feee47ec4c')
  MockApplicationUtils.setService('PreferenceSyncService', sync)
  const router = new IpcRouter(preferenceSyncRequestSchemas, preferenceSyncHandlers)
  const connect = (confirmed: boolean) =>
    router.dispatch(
      'preference_sync.official.connect',
      { enrollment: officialEnrollment, confirmed },
      {
        senderId: 'settings-window'
      }
    )
  await expect(connect(false)).rejects.toThrow(/Invalid input/)
  await expect(connect(true)).rejects.toThrow(/specified Cherry Cloud account/)
  expect(cloud.grant).not.toHaveBeenCalled()
  cloud.changeAccount(officialTarget.accountId)
  cloud.grant.mockResolvedValueOnce(new Response(null, { status: 403 }))
  await expect(connect(true)).rejects.toThrow(/official access is unavailable/)
  expect(fetchSync).not.toHaveBeenCalled()
  expect(readdirSync(directory)).toEqual([])
  expect(sync.getStatus()).toEqual({ state: 'local' })
})

it('restores the sealed official connection and holds its existing edits across a foreign account and restart', async () => {
  const cloud = fixtureCloud(officialTarget.accountId)
  await prefs.set('ui.theme_mode', ThemeMode.dark)
  const status = await sync.connectOfficial(officialEnrollment)
  expect(status).toMatchObject({ state: 'active', target: officialTarget, localPreferenceCount: 1 })
  expect(status.target).toEqual(officialTarget)
  expect(readFileSync(credentials)).toEqual(sealed)
  expect(readdirSync(recovery)).toHaveLength(1)
  const saved = JSON.parse(vi.mocked(safeStorage.encryptStringAsync).mock.lastCall![0])
  expect(saved).toEqual({ version: 2, enabled: true, enrollment: officialEnrollment })
  expect(fetchSync.mock.calls[0][1]?.headers).toMatchObject({ Authorization: 'Bearer ' + officialGrant })
  expect(syncState().pending).toEqual({})

  await sync.setOfficialEnabled(false)
  await prefs.set('ui.theme_mode', ThemeMode.light)
  await sync._doStop()
  await sync._doInit()
  await vi.waitFor(() => expect(sync.getStatus()).toMatchObject({ state: 'paused', pendingConfirmationCount: 1 }))
  await expect(sync.setOfficialEnabled(true)).resolves.toMatchObject({ state: 'active' })
  const pending = syncState().pending
  expect(pending['ui.theme_mode']).toMatchObject({ preference: { value: ThemeMode.light } })

  cloud.changeAccount('708106a1-0935-4f4e-9db2-e8feee47ec4c')
  await prefs.set('ui.theme_mode', ThemeMode.dark)
  expect(syncState().pending).toEqual(pending)
  expect(sync.getStatus()).toMatchObject({ state: 'unavailable', officialAccountConflict: true })
  await sync._doStop()
  cloud.changeAccount(officialTarget.accountId)
  cloud.grant.mockClear()
  fetchSync.mockClear()
  await sync._doInit()
  await vi.waitFor(() =>
    expect(sync.getStatus()).toMatchObject({ state: 'unavailable', officialAccountConflict: true })
  )
  await expect(sync.setOfficialEnabled(true)).rejects.toThrow(/original Cherry Cloud account and profile/)
  await expect(sync.importLocalConfiguration(officialTarget)).rejects.toThrow(/destination changed/)
  expect(cloud.grant).not.toHaveBeenCalled()
  expect(fetchSync).not.toHaveBeenCalled()
  expect(syncState().pending).toEqual(pending)
  expect(prefs.get('ui.theme_mode')).toBe(ThemeMode.dark)
})

it('captures owner edits with the credential store locked and stops capturing immediately for another account', async () => {
  const cloud = fixtureCloud(officialTarget.accountId)
  await sync.connectOfficial(officialEnrollment)
  await sync._doStop()
  cloud.grant.mockClear()
  fetchSync.mockClear()
  vi.mocked(safeStorage.isAsyncEncryptionAvailable).mockResolvedValue(false)
  vi.mocked(safeStorage.isEncryptionAvailable).mockReturnValue(false)

  await sync._doInit()
  await prefs.set('ui.theme_mode', ThemeMode.dark)
  expect(sync.getStatus()).toMatchObject({ state: 'unavailable', pendingConfirmationCount: 1 })
  const pending = syncState().pending
  expect(pending['ui.theme_mode']).toMatchObject({ preference: { value: ThemeMode.dark } })

  cloud.changeAccount('708106a1-0935-4f4e-9db2-e8feee47ec4c')
  await prefs.set('ui.theme_mode', ThemeMode.light)
  expect(sync.getStatus()).toMatchObject({ state: 'unavailable', officialAccountConflict: true })
  expect(syncState().pending).toEqual(pending)
  expect(cloud.grant).not.toHaveBeenCalled()
  expect(fetchSync).not.toHaveBeenCalled()
})

it('keeps a mixed profile isolated after restart when the first quarantine write fails', async () => {
  const cloud = fixtureCloud(officialTarget.accountId)
  await sync.connectOfficial(officialEnrollment)
  await sync.setOfficialEnabled(false)
  await prefs.set('ui.theme_mode', ThemeMode.dark)
  const pending = syncState().pending
  db.sqlite.exec(`
    CREATE TEMP TRIGGER reject_sync_quarantine BEFORE UPDATE ON app_state
    WHEN NEW.key = 'sync.preferences.v1' AND json_extract(NEW.value, '$.officialAccountConflict') = 1
    BEGIN SELECT RAISE(ABORT, 'quarantine temporarily unwritable'); END;
  `)
  try {
    cloud.changeAccount('708106a1-0935-4f4e-9db2-e8feee47ec4c')
    await prefs.set('ui.theme_mode', ThemeMode.light)
    expect(sync.getStatus().officialAccountConflict).toBe(true)
    expect(syncState()).not.toHaveProperty('officialAccountConflict')
    expect(syncState().pending).toEqual(pending)
    await sync._doStop()
    expect(syncState()).not.toHaveProperty('officialAccountConflict')
  } finally {
    db.sqlite.exec('DROP TRIGGER reject_sync_quarantine')
  }

  cloud.changeAccount(officialTarget.accountId)
  cloud.grant.mockClear()
  fetchSync.mockClear()
  await sync._doInit()
  await vi.waitFor(() => expect(sync.getStatus()).toMatchObject({ officialAccountConflict: true }))
  await expect(sync.setOfficialEnabled(true)).rejects.toThrow(/original Cherry Cloud account and profile/)
  expect(syncState().pending).toEqual(pending)
  expect(prefs.get('ui.theme_mode')).toBe(ThemeMode.light)
  expect(cloud.grant).not.toHaveBeenCalled()
  expect(fetchSync).not.toHaveBeenCalled()

  await sync._doStop()
  rmSync(credentials)
  await sync._doInit()
  await expect(sync.connectSelfHosted(enrollment)).rejects.toThrow(/profile requires account recovery/)
  expect(sync.getStatus()).toMatchObject({ state: 'unavailable', officialAccountConflict: true })
  expect(syncState().pending).toEqual(pending)
  expect(fetchSync).not.toHaveBeenCalled()
})

it.each(['official', 'self-hosted'] as const)(
  'keeps a restored backup local despite the existing %s credential',
  async (mode) => {
    const cloud = fixtureCloud(officialTarget.accountId)
    if (mode === 'official') await sync.connectOfficial(officialEnrollment)
    else await sync.connectSelfHosted(enrollment)
    await sync._doStop()
    const recoveryId = randomUUID()
    const prior = syncState()
    db.sqlite.prepare("UPDATE app_state SET value=? WHERE key='sync.preferences.v1'").run(
      JSON.stringify({
        binding: 'backup-restore',
        cursor: 0,
        checkpoint: '',
        revisions: {},
        pending: {},
        frozen: null,
        conflicts: {},
        officialCaptureAccountId: prior.officialCaptureAccountId,
        backupRestore: { recoveryId }
      })
    )
    const file = join(recovery, `before-backup-restore-${recoveryId}`, 'cherrystudio.sqlite')
    const revealFile = vi.spyOn(shell, 'showItemInFolder').mockImplementation(() => {})
    fetchSync.mockClear()
    cloud.grant.mockClear()
    vi.mocked(safeStorage.decryptStringAsync).mockClear()
    await sync._doInit()
    const status = {
      state: 'unavailable',
      backupRestoreHold: true,
      canShowPreRestoreCopy: true,
      ...(mode === 'official' ? { canApproveOfficialRecoveryPairing: true } : {})
    }
    expect(sync.getStatus()).toEqual(status)
    await expect(sync.resumeSelfHosted()).resolves.toEqual(status)
    await expect(sync.connectOfficial(officialEnrollment)).rejects.toThrow(/paused for the restored backup profile/)
    await expect(sync.connectSelfHosted(enrollment)).rejects.toThrow(/paused for the restored backup profile/)
    await prefs.set('ui.theme_mode', ThemeMode.dark)
    expect(syncState().pending).toEqual({})
    expect(existsSync(credentials)).toBe(true)
    expect(vi.mocked(safeStorage.decryptStringAsync)).not.toHaveBeenCalled()
    expect(cloud.grant).not.toHaveBeenCalled()
    expect(fetchSync).not.toHaveBeenCalled()
    sync.showPreRestoreCopy()
    expect(revealFile).toHaveBeenCalledExactlyOnceWith(file)
  }
)

it('authorizes a new device from a restored official profile without enabling data sync', async () => {
  const cloud = fixtureCloud(officialTarget.accountId)
  await sync.connectOfficial(officialEnrollment)
  await sync.setOfficialEnabled(false)
  await prefs.set('ui.theme_mode', ThemeMode.dark)
  const workPath = join(directory, 'work.sqlite')
  db.sqlite.prepare('VACUUM INTO ?').run(workPath)
  await expect(preparePreferenceSyncDatabaseRestore(workPath, randomUUID())).resolves.toBe(true)
  await sync._doStop()
  const work = new Database(workPath, { readonly: true, fileMustExist: true })
  try {
    db.sqlite
      .prepare("UPDATE app_state SET value = ? WHERE key = 'sync.preferences.v1'")
      .run(work.prepare("SELECT value FROM app_state WHERE key = 'sync.preferences.v1'").pluck().get())
  } finally {
    work.close()
  }

  await sync._doInit()
  MockApplicationUtils.setService('PreferenceSyncService', sync)
  const router = new IpcRouter(preferenceSyncRequestSchemas, preferenceSyncHandlers)
  const sender = { senderId: 'settings-window' }
  const identity = { accountId: officialTarget.accountId, deviceId: randomUUID(), scopeId: 'recipient' }
  const recipient = new OfficialPreferenceSyncPairing()
  try {
    const { request, fingerprint } = await recipient.begin(identity, new AbortController().signal)
    const approve = (confirmed: boolean, value = fingerprint) =>
      router.dispatch('preference_sync.official.pairing.approve', { request, fingerprint: value, confirmed }, sender)
    cloud.grant.mockClear()
    fetchSync.mockClear()
    const held = syncState()
    const credentialFile = readFileSync(credentials)
    await expect(approve(false)).rejects.toThrow(/Invalid input/)
    cloud.changeAccount(randomUUID())
    vi.mocked(safeStorage.decryptStringAsync).mockClear()
    await expect(approve(true)).rejects.toThrow(/original Cherry Cloud account/)
    expect(safeStorage.decryptStringAsync).not.toHaveBeenCalled()
    cloud.changeAccount(officialTarget.accountId)
    const accountHold = join(directory, 'account-hold')
    writeFileSync(accountHold, '')
    await expect(approve(true)).rejects.toThrow(/original Cherry Cloud account and profile/)
    rmSync(accountHold)
    const device = vi.spyOn(application.get('CherryCloudService'), 'getAuthenticatedDeviceId')
    device.mockReturnValueOnce(randomUUID())
    await expect(approve(true)).rejects.toThrow(/authorized device/)
    vi.mocked(safeStorage.decryptStringAsync).mockResolvedValueOnce({
      result: JSON.stringify({
        version: 2,
        enabled: false,
        enrollment: { ...officialEnrollment, spaceId: randomUUID() }
      }),
      shouldReEncrypt: false
    })
    await expect(approve(true)).rejects.toThrow(/different sync profile/)
    await expect(approve(true, 'x'.repeat(43))).rejects.toThrow(/does not match the approved device/)
    expect(cloud.grant).not.toHaveBeenCalled()

    cloud.grant.mockResolvedValueOnce(new Response(null, { status: 403 }))
    await expect(approve(true)).rejects.toThrow(/official enrollment is unavailable/)
    const pair = (await approve(true)) as Awaited<ReturnType<PreferenceSyncService['approveOfficialPairing']>>
    await expect(recipient.open(pair.response, pair.fingerprint, identity)).resolves.toMatchObject({
      enrollment: { ...officialEnrollment, deviceId: identity.deviceId }
    })

    const requestStarted = Promise.withResolvers<void>()
    const approvalResponse = Promise.withResolvers<Response>()
    cloud.grant.mockImplementationOnce(async () => {
      requestStarted.resolve()
      return approvalResponse.promise
    })
    const interrupted = expect(approve(true)).rejects.toThrow()
    await requestStarted.promise
    cloud.changeAccount(null)
    approvalResponse.resolve(
      Response.json({
        audience: officialTarget.origin,
        account_id: officialTarget.accountId,
        space_id: officialTarget.spaceId,
        device_id: identity.deviceId
      })
    )
    await interrupted
    expect(cloud.grant.mock.calls.map(([url]) => new URL(url).pathname)).toEqual([
      '/api/v1/sync/pairings',
      '/api/v1/sync/pairings',
      '/api/v1/sync/pairings'
    ])
    expect(fetchSync).not.toHaveBeenCalled()
    expect(readFileSync(credentials)).toEqual(credentialFile)
    expect(syncState()).toEqual(held)
    expect(sync.getStatus()).toMatchObject({
      state: 'unavailable',
      backupRestoreHold: true,
      canApproveOfficialRecoveryPairing: true
    })
  } finally {
    recipient.clear()
  }
})

it.each(['official', 'self-hosted'] as const)(
  'recovers pre-restore pending edits through a separate %s profile after confirmation',
  async (mode) => {
    const archive = join(directory, 'archived.sqlite')
    const receiverPath = join(directory, 'receiver.sqlite')
    db.sqlite.prepare('VACUUM INTO ?').run(archive)
    db.sqlite.prepare('VACUUM INTO ?').run(receiverPath)
    const cloud = mode === 'official' ? fixtureCloud(officialTarget.accountId) : undefined
    if (cloud) {
      await sync.connectOfficial(officialEnrollment)
      await sync.setOfficialEnabled(false)
    } else {
      await sync.connectSelfHosted(enrollment)
      await sync.pauseSelfHosted()
    }
    await prefs.set('ui.theme_mode', ThemeMode.dark)
    const pending = syncState().pending
    expect(pending['ui.theme_mode'].preference.value).toBe('dark')
    const originalSettings = vi.mocked(safeStorage.encryptStringAsync).mock.lastCall![0]
    const recoveryId = randomUUID()
    await expect(preparePreferenceSyncDatabaseRestore(archive, recoveryId)).resolves.toBe(true)
    const applyStagedJournal = () => {
      const staged = new Database(archive, { readonly: true, fileMustExist: true })
      try {
        db.sqlite
          .prepare("UPDATE app_state SET value=? WHERE key='sync.preferences.v1'")
          .run(staged.prepare("SELECT value FROM app_state WHERE key='sync.preferences.v1'").pluck().get())
      } finally {
        staged.close()
      }
    }
    await sync._doStop()
    applyStagedJournal()
    const secondRestoreId = randomUUID()
    await expect(preparePreferenceSyncDatabaseRestore(archive, secondRestoreId)).resolves.toBe(true)
    applyStagedJournal()
    await sync._doInit()
    await prefs.set('ui.theme_mode', ThemeMode.light)
    const restored = syncState()
    expect(restored.pending).toEqual({})
    expect(restored.backupRestore).toEqual({ recoveryId: secondRestoreId, journalRecoveryId: recoveryId })

    MockApplicationUtils.setService('PreferenceSyncService', sync)
    const router = new IpcRouter(preferenceSyncRequestSchemas, preferenceSyncHandlers)
    const sender = { senderId: 'settings-window' }
    const exportCopy = () => router.dispatch('preference_sync.backup_restore.export_recovery', undefined, sender)
    const reveal = vi.spyOn(shell, 'showItemInFolder').mockImplementation(() => {})
    const files = readdirSync(recovery)
    cloud?.grant.mockClear()
    fetchSync.mockClear()
    if (cloud) {
      cloud.changeAccount(randomUUID())
      vi.mocked(safeStorage.decryptStringAsync).mockClear()
      await expect(exportCopy()).rejects.toThrow(/original Cherry Cloud account/)
      expect(vi.mocked(safeStorage.decryptStringAsync)).not.toHaveBeenCalled()
      cloud.changeAccount(officialTarget.accountId)
    } else {
      const wrongSettings = { version: 1, enabled: false, enrollment: { ...enrollment, instanceId: 'ee'.repeat(16) } }
      vi.mocked(safeStorage.decryptStringAsync).mockResolvedValueOnce({
        result: JSON.stringify(wrongSettings),
        shouldReEncrypt: false
      })
      await expect(exportCopy()).rejects.toThrow(/different sync profile/)
    }
    expect(readdirSync(recovery)).toEqual(files)
    vi.mocked(safeStorage.decryptStringAsync).mockResolvedValueOnce({
      result: originalSettings,
      shouldReEncrypt: false
    })
    await expect(exportCopy()).resolves.toMatchObject({ backupRestoreHold: true })
    const payload = JSON.parse(vi.mocked(safeStorage.encryptStringAsync).mock.lastCall![0])
    const source = cloud
      ? officialTarget
      : {
          mode: 'self-hosted',
          origin: enrollment.origin,
          instanceId: enrollment.instanceId,
          spaceId: enrollment.spaceId,
          deviceId: enrollment.deviceId
        }
    expect(payload.target).toEqual(source)
    expect(payload.pending).toEqual(pending)
    const file = reveal.mock.calls[0][0]
    expect(readFileSync(file)).toEqual(sealed)
    expect(fetchSync).not.toHaveBeenCalled()
    expect(cloud?.grant.mock.calls ?? []).toEqual([])
    expect(syncState()).toEqual(restored)
    expect(prefs.get('ui.theme_mode')).toBe(ThemeMode.light)

    await sync._doStop()
    await prefs._doStop()
    const receiver = new Database(receiverPath, { fileMustExist: true })
    MockMainDbServiceUtils.setDb(drizzle({ client: receiver, casing: 'snake_case' }))
    vi.mocked(application.get('DbService').createSnapshot).mockImplementation((target) => {
      receiver.prepare('VACUUM INTO ?').run(target)
    })
    credentials = join(directory, 'receiver', 'credentials.enc')
    const deviceId = randomUUID()
    const published: { seq: number; revision: number }[] = []
    fetchSync.mockImplementation(async (request, init) => {
      const url = new URL(String(request))
      switch (url.pathname) {
        case '/v1/sync/info':
          return Response.json(discovery)
        case '/v1/sync/binding':
          return Response.json({ ...binding, deviceId })
        case '/v1/capabilities':
          return Response.json({ protocolVersion: 1, modelWriteVersion: 1 })
        case '/v1/batches': {
          const [op] = JSON.parse(String(init?.body)).ops
          published.push({ ...op, seq: published.length + 1, revision: op.base + 1 })
          return Response.json({})
        }
        default: {
          const op = published[Number(url.searchParams.get('after'))]
          return Response.json({
            upper: published.length,
            ...(op ? { batch: { first: op.seq, last: op.seq, checkpoint: `checkpoint-${op.seq}` } } : {}),
            changes: op ? [op] : []
          })
        }
      }
    })
    try {
      await prefs._doInit()
      await sync._doInit()
      if (cloud) {
        fixtureCloud(officialTarget.accountId, deviceId)
        await sync.connectOfficial({ ...officialEnrollment, deviceId })
      } else {
        await sync.connectSelfHosted({ ...enrollment, deviceId })
      }
      vi.spyOn(dialog, 'showOpenDialog').mockResolvedValue({ canceled: false, filePaths: [file] })
      const preview = () => router.dispatch('preference_sync.recovery.preview', undefined, sender)
      const differentTarget = { ...source, ...(cloud ? { spaceId: randomUUID() } : { instanceId: 'ee'.repeat(16) }) }
      vi.mocked(safeStorage.decryptStringAsync).mockResolvedValueOnce({
        result: JSON.stringify({ ...payload, target: differentTarget }),
        shouldReEncrypt: false
      })
      await expect(preview()).rejects.toThrow(/different account or space/)
      vi.mocked(safeStorage.decryptStringAsync).mockResolvedValueOnce({
        result: JSON.stringify(payload),
        shouldReEncrypt: false
      })
      const review = (await preview()) as { confirmationId: string }
      expect(review).toMatchObject({ unchanged: 1, alreadyPublished: 0, needsReview: 0 })
      expect(published).toEqual([])
      await expect(
        router.dispatch(
          'preference_sync.recovery.queue',
          { confirmationId: review.confirmationId, confirmed: true },
          sender
        )
      ).resolves.toEqual({ queued: 1, skipped: 0 })
      await vi.waitFor(() => expect(syncState(receiver)).toMatchObject({ cursor: 1, pending: {}, frozen: null }), {
        timeout: 7000
      })
      expect(published).toHaveLength(1)
      expect(prefs.get('ui.theme_mode')).toBe(ThemeMode.dark)
      expect(syncState()).toEqual(restored)
    } finally {
      await sync._doStop()
      await prefs._doStop()
      receiver.close()
      MockMainDbServiceUtils.setDb(db.db)
    }
  }
)

it('exports only the quarantined journal for the original account through settings IPC', async () => {
  const cloud = fixtureCloud(officialTarget.accountId)
  await sync.connectOfficial(officialEnrollment)
  await prefs.set('ui.navbar.position', 'left')
  await vi.waitFor(() => expect(syncState().frozen).toMatchObject({ preference: { key: 'ui.navbar.position' } }), {
    timeout: 4000
  })
  await sync.setOfficialEnabled(false)
  await prefs.set('ui.theme_mode', ThemeMode.dark)
  cloud.changeAccount('708106a1-0935-4f4e-9db2-e8feee47ec4c')
  await prefs.set('ui.theme_mode', ThemeMode.light)
  await prefs.set('ui.tabs.connected', true)

  MockApplicationUtils.setService('PreferenceSyncService', sync)
  const router = new IpcRouter(preferenceSyncRequestSchemas, preferenceSyncHandlers)
  const exportCopy = () =>
    router.dispatch('preference_sync.official.recovery.export', undefined, { senderId: 'settings-window' })
  const revealFile = vi.spyOn(shell, 'showItemInFolder').mockImplementation(() => {})
  const existing = readdirSync(recovery)
  const journal = syncState()
  await expect(exportCopy()).rejects.toThrow(/requires the original Cherry Cloud account/)
  cloud.changeAccount(null)
  await expect(exportCopy()).rejects.toThrow(/requires the original Cherry Cloud account/)
  expect(readdirSync(recovery)).toEqual(existing)
  expect(revealFile).not.toHaveBeenCalled()

  cloud.changeAccount(officialTarget.accountId)
  const protectedCopy = Buffer.from('v11-test-recovery-ciphertext')
  vi.mocked(safeStorage.encryptStringAsync).mockResolvedValueOnce(protectedCopy)
  fetchSync.mockClear()
  await expect(exportCopy()).resolves.toMatchObject({ officialAccountConflict: true, canExportOfficialRecovery: true })
  const original = JSON.parse(vi.mocked(safeStorage.encryptStringAsync).mock.lastCall![0])
  expect(original).toMatchObject({ version: 1, target: officialTarget, frozen: journal.frozen })
  expect(original.pending).toEqual({
    'ui.theme_mode': expect.objectContaining({ preference: { key: 'ui.theme_mode', value: 'dark' } })
  })
  expect(original.target).toEqual(officialTarget)
  expect(JSON.stringify(original)).not.toContain(officialEnrollment.spaceKey)
  const copies = readdirSync(recovery).filter((name) => !existing.includes(name))
  expect(copies).toHaveLength(1)
  const file = join(recovery, copies[0])
  expect(readFileSync(file)).toEqual(protectedCopy)
  expect(revealFile).toHaveBeenCalledExactlyOnceWith(file)
  expect(syncState()).toEqual(journal)
  expect(prefs.get('ui.theme_mode')).toBe(ThemeMode.light)
  expect(fetchSync).not.toHaveBeenCalled()

  const encrypting = Promise.withResolvers<void>()
  const encryption = Promise.withResolvers<Buffer>()
  vi.mocked(safeStorage.encryptStringAsync).mockImplementationOnce(() => {
    encrypting.resolve()
    return encryption.promise
  })
  const interrupted = exportCopy()
  const rejected = expect(interrupted).rejects.toThrow()
  await encrypting.promise
  cloud.changeAccount(null)
  encryption.resolve(protectedCopy)
  await rejected
  expect(readdirSync(recovery).filter((name) => !existing.includes(name))).toEqual(copies)
  expect(revealFile).toHaveBeenCalledTimes(1)
})

function recoveryHistoryOperation(seq: number, key: string, value: string | boolean, base = 0) {
  const spaceKey = Buffer.from(officialEnrollment.spaceKey, 'hex')
  const entityKey = Buffer.from(hkdfSync('sha256', spaceKey, '', 'cherry-sync/v1/entity-id', 32))
  const id = randomUUID()
  const entity = createHmac('sha256', entityKey).update(key).digest('hex')
  const nonce = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', spaceKey, nonce)
  cipher.setAAD(Buffer.from(JSON.stringify([1, officialTarget.spaceId, id, entity, 'preference', base, 1])))
  const ciphertext = Buffer.concat([
    nonce,
    cipher.update(JSON.stringify({ id: key, value })),
    cipher.final(),
    cipher.getAuthTag()
  ])
  return {
    id,
    entity,
    kind: 'preference',
    seq,
    revision: base + 1,
    base,
    keyVersion: 1,
    ciphertext: ciphertext.toString('base64')
  }
}

it('checks recovered edits against published history without replaying them into the destination', async () => {
  fixtureCloud(officialTarget.accountId)
  await sync.connectOfficial(officialEnrollment)
  const initialState = syncState()
  const file = join(directory, 'recovery.enc')
  writeFileSync(file, sealed)
  vi.spyOn(dialog, 'showOpenDialog').mockResolvedValue({ canceled: false, filePaths: [file] })
  MockApplicationUtils.setService('PreferenceSyncService', sync)
  const router = new IpcRouter(preferenceSyncRequestSchemas, preferenceSyncHandlers)
  const preview = () => router.dispatch('preference_sync.recovery.preview', undefined, { senderId: 'settings-window' })
  const navigationPublished = recoveryHistoryOperation(6, 'ui.navbar.position', 'left')
  const peerNavigation = recoveryHistoryOperation(7, 'ui.navbar.position', 'top', 1)
  const peerTheme = recoveryHistoryOperation(8, 'ui.theme_mode', 'light')
  const archive = {
    version: 1,
    target: { ...officialTarget, deviceId: randomUUID() },
    cursor: 5,
    checkpoint: 'archive-checkpoint',
    heldEntities: [],
    revisions: {},
    pending: {
      'ui.theme_mode': { baseRevision: 0, preference: { key: 'ui.theme_mode', value: 'dark' } },
      'chat.message.show_divider': { baseRevision: 0, preference: { key: 'chat.message.show_divider', value: false } }
    },
    deferredBatches: {},
    conflicts: {},
    frozen: {
      baseRevision: 0,
      operationId: navigationPublished.id,
      body: JSON.stringify({ id: randomUUID(), ops: [navigationPublished] }),
      preference: { key: 'ui.navbar.position', value: 'left' }
    }
  }
  const restoreArchive = (value: unknown) =>
    vi
      .mocked(safeStorage.decryptStringAsync)
      .mockResolvedValueOnce({ result: JSON.stringify(value), shouldReEncrypt: false })
  restoreArchive({ ...archive, target: { ...archive.target, spaceId: randomUUID() } })
  fetchSync.mockClear()
  await expect(preview()).rejects.toThrow(/different account or space/)
  expect(fetchSync.mock.calls.every(([target]) => !String(target).includes('after=5'))).toBe(true)

  const replayed: string[] = []
  fetchSync.mockImplementation(async (target, init) => {
    expect(init?.method).toBe('GET')
    const { searchParams } = new URL(String(target))
    const cursor = Number(searchParams.get('after'))
    if (cursor < 5) return Response.json({ upper: 0, changes: [] })
    replayed.push(searchParams.get('afterCheckpoint')!)
    const op = [navigationPublished, peerNavigation, peerTheme][cursor - 5]
    return Response.json({
      upper: 8,
      batch: { first: op.seq, last: op.seq, checkpoint: `checkpoint-${op.seq}` },
      changes: [op]
    })
  })
  restoreArchive(archive)
  await expect(preview()).resolves.toMatchObject({
    unchanged: 1,
    alreadyPublished: 1,
    needsReview: 1,
    confirmationId: expect.any(String),
    conflicts: [{ key: 'ui.theme_mode', id: expect.any(String) }]
  })
  expect(replayed).toEqual(['archive-checkpoint', 'checkpoint-6', 'checkpoint-7'])
  restoreArchive({ ...archive, heldEntities: undefined })
  await expect(preview()).resolves.toMatchObject({
    unchanged: 0,
    alreadyPublished: 1,
    needsReview: 2,
    conflicts: [{ key: 'ui.theme_mode' }]
  })
  const heldDivider = recoveryHistoryOperation(1, 'chat.message.show_divider', false).entity
  restoreArchive({ ...archive, heldEntities: [heldDivider] })
  await expect(preview()).resolves.toMatchObject({
    unchanged: 0,
    alreadyPublished: 1,
    needsReview: 2,
    conflicts: [{ key: 'ui.theme_mode' }]
  })
  expect(syncState()).toEqual(initialState)
  expect(readFileSync(file)).toEqual(sealed)
})

it.each([false, true])(
  'recovers an explicitly reviewed conflict only at the displayed cloud revision (%s)',
  async (changed) => {
    fixtureCloud(officialTarget.accountId)
    const theme = 'ui.theme_mode'
    const history = [recoveryHistoryOperation(1, theme, 'light')]
    const posted: ReturnType<typeof recoveryHistoryOperation>[] = []
    fetchSync.mockImplementation(async (input, init) => {
      const url = new URL(String(input))
      if (url.pathname === '/v1/capabilities') return Response.json({ protocolVersion: 1, modelWriteVersion: 1 })
      if (url.pathname === '/v1/batches') {
        const op = JSON.parse(String(init?.body)).ops[0]
        posted.push(op)
        history.push({ ...op, seq: history.length + 1, revision: op.base + 1 })
        return Response.json({})
      }
      const op = history[Number(url.searchParams.get('after'))]
      return Response.json(
        op
          ? {
              upper: history.length,
              batch: { first: op.seq, last: op.seq, checkpoint: `checkpoint-${op.seq}` },
              changes: [op]
            }
          : { upper: history.length, changes: [] }
      )
    })
    await sync.connectOfficial(officialEnrollment)
    await vi.waitFor(() => expect(syncState().cursor).toBe(1))
    expect(prefs.get(theme)).toBe(ThemeMode.light)

    const file = join(directory, 'archived-conflict.enc')
    writeFileSync(file, sealed)
    vi.spyOn(dialog, 'showOpenDialog').mockResolvedValue({ canceled: false, filePaths: [file] })
    vi.mocked(safeStorage.decryptStringAsync).mockResolvedValueOnce({
      result: JSON.stringify({
        version: 1,
        target: { ...officialTarget, deviceId: randomUUID() },
        cursor: 1,
        checkpoint: 'checkpoint-1',
        revisions: { [theme]: 1 },
        heldEntities: [],
        pending: {},
        frozen: null,
        deferredBatches: {},
        conflicts: { [theme]: { local: { key: theme, value: 'dark' }, remote: { key: theme, value: 'light' } } }
      }),
      shouldReEncrypt: false
    })
    MockApplicationUtils.setService('PreferenceSyncService', sync)
    const router = new IpcRouter(preferenceSyncRequestSchemas, preferenceSyncHandlers)
    const sender = { senderId: 'settings-window' }
    const { confirmationId, conflicts } = (await router.dispatch(
      'preference_sync.recovery.preview',
      undefined,
      sender
    )) as {
      confirmationId: string
      conflicts: { id: string; key: string }[]
    }
    expect(conflicts).toEqual([{ key: theme, id: expect.any(String) }])
    const conflictId = conflicts[0].id
    const queue = () =>
      router.dispatch(
        'preference_sync.recovery.queue',
        { confirmationId, confirmed: true, conflictIds: [conflictId] },
        sender
      )
    await expect(queue()).rejects.toThrow(/requires review/)
    const details = await router.dispatch('preference_sync.recovery.conflict', { confirmationId, conflictId }, sender)
    expect(details).toEqual({ saved: '"dark"', remote: '"light"' })
    expect(posted).toEqual([])
    if (changed) history.push(recoveryHistoryOperation(2, theme, 'system', 1))
    await expect(queue()).resolves.toEqual({ queued: changed ? 0 : 1, skipped: changed ? 1 : 0 })
    await vi.waitFor(() => expect(prefs.get(theme)).toBe(changed ? ThemeMode.system : ThemeMode.dark), {
      timeout: 3600
    })
    expect(posted).toHaveLength(changed ? 0 : 1)
    if (!changed) expect(posted[0].base).toBe(1)
    expect(readFileSync(file)).toEqual(sealed)
  }
)

it.each([false, true])(
  'queues only confirmed recovery edits and preserves a racing peer edit (%s)',
  async (peerWins) => {
    fixtureCloud(officialTarget.accountId)
    await sync.connectOfficial(officialEnrollment)
    const file = join(directory, 'recovery.enc')
    writeFileSync(file, sealed)
    vi.spyOn(dialog, 'showOpenDialog').mockResolvedValue({ canceled: false, filePaths: [file] })
    const divider = 'chat.message.show_divider'
    const providerId = randomUUID()
    const provider = `provider/${providerId}`
    const modelId = createUniqueModelId(providerId, 'recovered-model')
    const model = `model/${modelId}`
    const dividerEntity = recoveryHistoryOperation(1, divider, false).entity
    const archived = {
      version: 1,
      target: { ...officialTarget, deviceId: randomUUID() },
      cursor: 0,
      checkpoint: '',
      revisions: {},
      heldEntities: [],
      pending: {
        [divider]: { baseRevision: 0, preference: { key: divider, value: false } },
        [model]: {
          baseRevision: 0,
          preference: {
            key: model,
            value: {
              name: 'Recovered model',
              capabilities: [],
              supportsStreaming: true,
              contextWindow: null,
              maxInputTokens: null,
              maxOutputTokens: null
            }
          }
        },
        [provider]: { baseRevision: 0, preference: { key: provider, value: { name: 'Recovered provider' } } },
        'ui.theme_mode': { baseRevision: 0, preference: { key: 'ui.theme_mode', value: 'dark' } }
      },
      frozen: null,
      deferredBatches: {},
      conflicts: {}
    }
    vi.mocked(safeStorage.decryptStringAsync).mockResolvedValueOnce({
      result: JSON.stringify(archived),
      shouldReEncrypt: false
    })
    const history: ReturnType<typeof recoveryHistoryOperation>[] = []
    const submitted: ReturnType<typeof recoveryHistoryOperation>[] = []
    fetchSync.mockImplementation(async (url, init) => {
      const endpoint = new URL(String(url))
      if (endpoint.pathname === '/v1/capabilities') return Response.json({ protocolVersion: 1, modelWriteVersion: 1 })
      if (endpoint.pathname === '/v1/batches') {
        const op = JSON.parse(String(init?.body)).ops[0]
        submitted.push(op)
        if (peerWins && op.entity === dividerEntity) {
          history.push(recoveryHistoryOperation(history.length + 1, divider, true))
          return Response.json({}, { status: 409 })
        }
        history.push({ ...op, seq: history.length + 1, revision: op.base + 1 })
        if (op.entity === dividerEntity) throw new TypeError('response lost after publication')
        return Response.json({})
      }
      const cursor = Number(endpoint.searchParams.get('after'))
      const op = history[cursor]
      if (!op) return Response.json({ upper: history.length, changes: [] })
      return Response.json({
        upper: history.length,
        batch: { first: op.seq, last: op.seq, checkpoint: `checkpoint-${op.seq}` },
        changes: [op]
      })
    })

    MockApplicationUtils.setService('PreferenceSyncService', sync)
    const router = new IpcRouter(preferenceSyncRequestSchemas, preferenceSyncHandlers)
    const sender = { senderId: 'settings-window' }
    const preview = (await router.dispatch('preference_sync.recovery.preview', undefined, sender)) as {
      confirmationId: string
    }
    expect(preview).toMatchObject({ unchanged: 4, alreadyPublished: 0, needsReview: 0 })
    expect(submitted).toEqual([])
    const queue = () =>
      router.dispatch(
        'preference_sync.recovery.queue',
        { confirmationId: preview.confirmationId, confirmed: true },
        sender
      )
    history.push(recoveryHistoryOperation(1, 'ui.theme_mode', 'light'))
    await expect(queue()).resolves.toEqual({ queued: 3, skipped: 1 })
    await expect(queue()).rejects.toThrow(/confirmation expired or the profile changed/)
    await vi.waitFor(() => expect(syncState()).toMatchObject({ cursor: 4, frozen: null, pending: {} }), {
      timeout: 7000
    })
    expect(submitted.map(({ entity }) => entity)).toEqual([
      dividerEntity,
      recoveryHistoryOperation(1, provider, false).entity,
      recoveryHistoryOperation(1, model, false).entity
    ])
    expect(providerService.list({})).toContainEqual(
      expect.objectContaining({ id: providerId, name: 'Recovered provider' })
    )
    expect(providerService.getApiKeysForRuntime(providerId)).toEqual([])
    expect(modelService.findByIdTx(db.db, modelId)).toMatchObject({ name: 'Recovered model', isEnabled: false })
    expect(prefs.get('ui.theme_mode')).toBe(ThemeMode.light)
    expect(prefs.get(divider)).toBe(peerWins)
    if (peerWins)
      expect(syncState().conflicts[divider]).toMatchObject({ local: { value: false }, remote: { value: true } })
    else expect(syncState().conflicts).toEqual({})
    expect(readFileSync(file)).toEqual(sealed)
  }
)

it('keeps an owned profile journaling edits across session expiry and reopens transport only for its owner', async () => {
  const cloud = fixtureCloud(officialTarget.accountId)
  await sync.connectOfficial(officialEnrollment)
  cloud.changeAccount(null)
  await sync._doStop()
  cloud.grant.mockClear()
  fetchSync.mockClear()
  await sync._doInit()
  await prefs.set('ui.theme_mode', ThemeMode.dark)

  expect(sync.getStatus()).toMatchObject({ state: 'unavailable', pendingConfirmationCount: 1 })
  expect(syncState().pending['ui.theme_mode']).toMatchObject({ preference: { value: ThemeMode.dark } })
  expect(cloud.grant).not.toHaveBeenCalled()
  expect(fetchSync).not.toHaveBeenCalled()

  cloud.changeAccount(officialTarget.accountId)
  await vi.waitFor(() => expect(cloud.grant).toHaveBeenCalledTimes(1))
  expect(sync.getStatus()).toMatchObject({ state: 'active', pendingConfirmationCount: 1 })
})

it('resumes the original account’s queued configuration after opening an independent account profile', async () => {
  const originalPaths = { credentials, recovery }
  const otherRoot = join(directory, 'work')
  mkdirSync(otherRoot)
  const otherDB = join(otherRoot, 'cherrystudio.sqlite')
  db.sqlite.prepare('VACUUM INTO ?').run(otherDB)
  const otherSqlite = new Database(otherDB)
  const otherPrefs = drizzle({ client: otherSqlite, casing: 'snake_case' })
  const secrets = new Map<string, string>()
  vi.mocked(safeStorage.encryptStringAsync).mockImplementation(async (plaintext) => {
    const identity = 'v11-' + randomUUID()
    secrets.set(identity, plaintext)
    return Buffer.from(identity)
  })
  vi.mocked(safeStorage.decryptStringAsync).mockImplementation(async (ciphertext) => ({
    result: secrets.get(ciphertext.toString())!,
    shouldReEncrypt: false
  }))

  const stop = async () => {
    await sync._doStop()
    await prefs._doStop()
  }
  const start = async () => {
    BaseService.resetInstances()
    prefs = new PreferenceService()
    MockApplicationUtils.setService('PreferenceService', prefs)
    await prefs._doInit()
    sync = new PreferenceSyncService()
    await sync._doInit()
  }

  try {
    fixtureCloud(officialTarget.accountId)
    await sync.connectOfficial(officialEnrollment)
    await sync.setOfficialEnabled(false)
    await prefs.set('ui.theme_mode', ThemeMode.dark)
    const original = syncState()
    await stop()

    credentials = join(otherRoot, 'credentials.enc')
    recovery = join(otherRoot, 'recovery')
    MockMainDbServiceUtils.setDb(otherPrefs)
    vi.mocked(application.get('DbService').createSnapshot).mockImplementation((target) => {
      otherSqlite.prepare('VACUUM INTO ?').run(target)
    })
    const other = { ...officialEnrollment, accountId: randomUUID(), spaceId: randomUUID(), deviceId: randomUUID() }
    const workGrant = 'w'.repeat(43)
    fixtureCloud(other.accountId, other.deviceId, workGrant)
    await start()
    expect(prefs.get('ui.theme_mode')).not.toBe(ThemeMode.dark)
    await sync.connectOfficial(other)
    await sync.setOfficialEnabled(false)
    await prefs.set('ui.theme_mode', ThemeMode.light)
    const work = otherSqlite.prepare("SELECT value FROM app_state WHERE key='sync.preferences.v1'").get()
    expect(syncState()).toEqual(original)
    await stop()

    ;({ credentials, recovery } = originalPaths)
    MockMainDbServiceUtils.setDb(db.db)
    fixtureCloud(officialTarget.accountId)
    fetchSync.mockClear()
    await start()
    await vi.waitFor(() => expect(sync.getStatus()).toMatchObject({ state: 'paused', target: officialTarget }))
    expect(prefs.get('ui.theme_mode')).toBe(ThemeMode.dark)
    expect(syncState().pending).toEqual(original.pending)
    await sync.setOfficialEnabled(true)
    await vi.waitFor(
      () =>
        expect(fetchSync.mock.calls.find(([url]) => String(url).endsWith('/v1/batches'))?.[1]?.headers).toMatchObject({
          Authorization: 'Bearer ' + officialGrant
        }),
      { timeout: 4000 }
    )
    expect(otherSqlite.prepare("SELECT value FROM app_state WHERE key='sync.preferences.v1'").get()).toEqual(work)
  } finally {
    await stop()
    MockMainDbServiceUtils.setDb(db.db)
    otherSqlite.close()
  }
})

it('sends no device token to a server with a different discovered instance', async () => {
  fetchSync.mockResolvedValueOnce(Response.json({ ...discovery, instanceId: 'aa'.repeat(16) }))
  await expect(sync.connectSelfHosted(enrollment)).rejects.toThrow('instance or protocol does not match')
  expect(fetchSync).toHaveBeenCalledExactlyOnceWith(enrollment.origin + '/v1/sync/info', {
    redirect: 'error',
    signal: expect.any(AbortSignal)
  })
  expect(sync.getStatus()).toEqual({ state: 'local' })
  expect(readdirSync(directory)).toEqual([])
})

it('rejects a token bound to another device before reading the journal or persisting credentials', async () => {
  fetchSync.mockResolvedValueOnce(Response.json(discovery))
  fetchSync.mockResolvedValueOnce(Response.json({ ...binding, deviceId: 'other-device' }))
  await expect(sync.connectSelfHosted(enrollment)).rejects.toThrow('does not match the server binding')
  expect(fetchSync).toHaveBeenCalledTimes(2)
  expect(fetchSync.mock.calls[1][1]).toMatchObject({
    redirect: 'error',
    headers: { Authorization: `Bearer ${enrollment.token}`, 'Sync-Instance': enrollment.instanceId }
  })
  expect(sync.getStatus()).toEqual({ state: 'local' })
  expect(readdirSync(directory)).toEqual([])
})

it('supports an explicit first link, storing a recovery point and sealed credentials, then pauses and resumes', async () => {
  await prefs.set('ui.theme_mode', ThemeMode.dark)
  const status = await sync.connectSelfHosted(enrollment)
  expect(status).toEqual({
    state: 'active',
    localPreferenceCount: 1,
    target: {
      origin: enrollment.origin,
      instanceId: enrollment.instanceId,
      spaceId: enrollment.spaceId,
      deviceId: enrollment.deviceId
    }
  })
  expect(readFileSync(credentials)).toEqual(sealed)
  expect(existsSync(recovery)).toBe(true)
  expect(readdirSync(recovery)).toHaveLength(1)
  expect(readdirSync(join(recovery, readdirSync(recovery)[0]))).toEqual(['cherrystudio.sqlite'])
  expect(safeStorage.encryptStringAsync).toHaveBeenCalledWith(expect.stringContaining(enrollment.token))
  expect(await sync.pauseSelfHosted()).toMatchObject({ state: 'paused' })
  const requests = fetchSync.mock.calls.length
  await prefs.set('ui.theme_mode', ThemeMode.light)
  expect(fetchSync).toHaveBeenCalledTimes(requests)
  expect(await sync.resumeSelfHosted()).toMatchObject({ state: 'active' })
  expect(readdirSync(recovery)).toHaveLength(1)
})

it.each(['self-hosted', 'official', 'mismatched device'] as const)(
  'verifies the empty recovery boundary before linking a new desktop (%s)',
  async (mode) => {
    const official = mode === 'official'
    const target = official ? officialTarget : enrollment
    if (official) fixtureCloud(officialTarget.accountId)
    const normal = fetchSync.getMockImplementation()!
    const transitions: string[] = []
    const pulls: Array<{ epoch: string | null; after: string | null }> = []
    fetchSync.mockImplementation(async (input, init) => {
      const url = new URL(String(input))
      const headers = new Headers(init?.headers)
      const epoch = headers.get('Sync-Epoch')
      if (url.pathname === '/v1/recovery/transition') {
        expect(epoch).toBe('1')
        expect(url.searchParams.get('after')).toBe('0')
        expect(url.searchParams.get('afterCheckpoint')).toBe('')
        expect(headers.get('Authorization')).toBe(`Bearer ${official ? officialGrant : enrollment.token}`)
        transitions.push(existsSync(credentials) ? 'registered' : 'preflight')
        return Response.json(
          {
            spaceId: target.spaceId,
            deviceId: mode === 'mismatched device' ? 'other-device' : target.deviceId,
            ...(!official && { instanceId: enrollment.instanceId }),
            keyVersion: 1,
            from: { epoch: 1, after: 0, checkpoint: '' },
            to: { epoch: 3, after: 0, checkpoint: '' },
            erasedEntities: [],
            roots: []
          },
          { headers: { 'Sync-Epoch': '3' } }
        )
      }
      if (url.pathname === '/v1/changes') pulls.push({ epoch, after: url.searchParams.get('after') })
      if ((url.pathname === '/v1/changes' || url.pathname === '/v1/sync/binding') && epoch === '1')
        return Response.json({ error: 'epoch_changed' }, { status: 409, headers: { 'Sync-Epoch': '3' } })
      return normal(input, init)
    })
    const connected = official ? sync.connectOfficial(officialEnrollment) : sync.connectSelfHosted(enrollment)
    if (mode === 'mismatched device') {
      await expect(connected).rejects.toThrow(/recovery transition does not match this profile/)
      expect(transitions).toEqual(['preflight'])
      expect(existsSync(credentials)).toBe(false)
      expect(existsSync(recovery)).toBe(false)
      return
    }
    expect(await connected).toMatchObject({ state: 'active' })
    await vi.waitFor(() => expect(pulls).toContainEqual({ epoch: '3', after: '0' }), { timeout: 5000 })
    expect(transitions).toEqual(['preflight', 'registered'])
    expect(readdirSync(recovery)).toHaveLength(1)
    expect(readPreferenceSyncState(db.db, syncState().binding)).toMatchObject({ epoch: 3, cursor: 0, checkpoint: '' })
  }
)

it('retains a customized local preference on first pull and applies a remote change to a seeded default', async () => {
  await prefs.set('ui.theme_mode', ThemeMode.light)
  await sync.connectSelfHosted(enrollment)
  const { binding: profile } = syncState()
  await prefs.applyPreferenceSyncPage(profile, 0, 'initial-checkpoint', [
    { operationId: 'remote-theme', revision: 1, preference: { key: 'ui.theme_mode', value: ThemeMode.dark } },
    { operationId: 'remote-navigation', revision: 1, preference: { key: 'ui.navbar.position', value: 'left' } }
  ])
  expect(prefs.get('ui.theme_mode')).toBe(ThemeMode.light)
  expect(syncState().conflicts['ui.theme_mode']).toMatchObject({
    local: { value: ThemeMode.light },
    remote: { value: ThemeMode.dark }
  })
  expect(prefs.get('ui.navbar.position')).toBe('left')
  expect(syncState().pending).toEqual({})
})

it('only imports confirmed local preferences that have no value in the bound space', async () => {
  new TranslateLanguageSeeder().run(db.db)
  await prefs.set('ui.theme_mode', ThemeMode.light)
  await prefs.set('ui.navbar.position', 'left')
  await prefs.set('topic.tab.show', false)
  await prefs.set('chat.input.translate.target_language', parsePersistedLangCode('fr-fr'))
  const status = await sync.connectSelfHosted(enrollment)
  expect(status).toMatchObject({ localPreferenceCount: 4 })
  const { binding: profile } = syncState()
  expect(syncState().pending).toEqual({})

  await prefs.applyPreferenceSyncPage(profile, 0, 'initial-checkpoint', [
    { operationId: 'remote-theme', revision: 1, preference: { key: 'ui.theme_mode', value: ThemeMode.dark } }
  ])
  await prefs.set('ui.navbar.position', 'top')
  await expect(sync.importLocalConfiguration({ ...status.target!, spaceId: 'other-space' })).rejects.toThrow(
    'Preference sync destination changed'
  )
  expect(syncState().pending).not.toHaveProperty(['topic.tab.show'])

  expect(await sync.importLocalConfiguration(status.target!)).not.toHaveProperty('localPreferenceCount')
  const afterImport = syncState()
  expect(afterImport.pending['ui.navbar.position'] ?? afterImport.frozen).toMatchObject({
    preference: { key: 'ui.navbar.position', value: 'top' }
  })
  expect(afterImport.pending).toMatchObject({
    'topic.tab.show': { preference: { value: false }, baseRevision: 0 },
    'chat.input.translate.target_language': { preference: { value: 'fr-fr' }, baseRevision: 0 }
  })
  expect(afterImport.pending).not.toHaveProperty(['ui.theme_mode'])
  expect(afterImport.conflicts['ui.theme_mode']).toMatchObject({
    local: { value: ThemeMode.light },
    remote: { value: ThemeMode.dark }
  })
  await sync.importLocalConfiguration(status.target!)
  expect(syncState().pending).toEqual(afterImport.pending)
})

it('stages unlinked local Provider and model data only after confirmation and stops a competing first claim', async () => {
  const id = '8059d8d4-6bda-4d49-9e09-0a2397fd9991'
  const providerKey = `provider/${id}`
  const endpoint = 'openai-chat-completions'
  const endpointKey = `provider_endpoint/${id}/${endpoint}`
  const localOnlyKey = `provider_endpoint/${id}/anthropic-messages`
  const modelKey = `model/${id}::custom-model`
  providerService.create({
    providerId: id,
    name: 'Local configurations',
    endpointConfigs: {
      [endpoint]: { baseUrl: 'https://service.example.invalid/v1' },
      'anthropic-messages': { baseUrl: 'https://other.example.invalid/?key=local-query-value' }
    }
  })
  providerService.addApiKey(id, 'fixture-local-credential')
  modelService.create([{ dto: { providerId: id, modelId: 'custom-model', name: 'Local model', description: 'Notes' } }])
  const status = await sync.connectSelfHosted(enrollment)
  expect(status).toMatchObject({ localProviderModelCount: 2 })
  expect(syncState().pending).toEqual({})

  await sync.importLocalConfiguration(status.target!)
  const staged = syncState()
  expect(staged.pending).toMatchObject({
    [providerKey]: { baseRevision: 0, preference: { value: { name: 'Local configurations' } } },
    [endpointKey]: { baseRevision: 0, preference: { value: 'https://service.example.invalid/v1' } },
    [modelKey]: {
      baseRevision: 0,
      preference: { value: { name: 'Local model', configuration: { description: 'Notes' } } }
    }
  })
  expect(staged.pending).not.toHaveProperty([localOnlyKey])
  expect(JSON.stringify(staged.pending)).not.toContain('fixture-local-credential')

  await prefs.applyPreferenceSyncPage(staged.binding, 0, 'other-device-published', [
    {
      operationId: 'other-operation',
      revision: 1,
      preference: { key: `provider/${id}`, value: { name: 'Local configurations' } }
    }
  ])
  const afterConflict = syncState()
  expect(afterConflict).toMatchObject({ cursor: 1, frozen: null })
  expect(afterConflict.pending).toEqual({})
  expect(afterConflict.providers).not.toHaveProperty([providerKey])
  expect(afterConflict.models).not.toHaveProperty([modelKey])
  expect(providerService.getApiKeysForRuntime(id)).toEqual([
    expect.objectContaining({ key: 'fixture-local-credential' })
  ])
  expect((await sync.importLocalConfiguration(status.target!)).localProviderModelCount).toBeUndefined()
})

it('applies a deferred remote model when the local Provider import receives its own acknowledgement', async () => {
  const providerId = '8059d8d4-6bda-4d49-9e09-0a2397fd9991'
  const modelId = 'published-model'
  const modelKey = `model/${createUniqueModelId(providerId, modelId)}`
  providerService.create({ providerId, name: 'Local provider' })
  providerService.addApiKey(providerId, 'fixture-local-credential')

  const key = Buffer.from(enrollment.spaceKey, 'hex')
  const entityKey = Buffer.from(hkdfSync('sha256', key, '', 'cherry-sync/v1/entity-id', 32))
  const id = randomUUID()
  const entity = createHmac('sha256', entityKey).update(modelKey).digest('hex')
  const kind = 'user_model'
  const nonce = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, nonce)
  cipher.setAAD(Buffer.from(JSON.stringify([1, enrollment.spaceId, id, entity, kind, 0, 1])))
  const value = {
    name: 'Published model',
    capabilities: [],
    supportsStreaming: true,
    contextWindow: 32000,
    maxInputTokens: null,
    maxOutputTokens: 4096
  }
  const ciphertext = Buffer.concat([
    nonce,
    cipher.update(JSON.stringify({ id: modelKey, value })),
    cipher.final(),
    cipher.getAuthTag()
  ]).toString('base64')
  const published: Array<Record<string, unknown>> = [
    { id, entity, kind, ciphertext, keyVersion: 1, base: 0, seq: 1, revision: 1 }
  ]
  const normalFetch = fetchSync.getMockImplementation()!
  fetchSync.mockImplementation(async (url, init) => {
    const target = new URL(String(url))
    if (target.pathname === '/v1/batches') {
      const [operation] = JSON.parse(String(init?.body)).ops
      if (!published.some(({ id }) => id === operation.id)) {
        published.push({ ...operation, seq: published.length + 1, revision: operation.base + 1 })
      }
      return Response.json({})
    }
    if (target.pathname !== '/v1/changes') return normalFetch(url, init)
    const cursor = Number(target.searchParams.get('after'))
    const [next] = published.slice(cursor, cursor + 1)
    return Response.json({
      upper: published.length,
      ...(next ? { batch: { first: next.seq, last: next.seq, checkpoint: String(next.seq) } } : {}),
      changes: next ? [next] : []
    })
  })

  const status = await sync.connectSelfHosted(enrollment)
  await vi.waitFor(() => expect(sync.getStatus().pendingApplicationCount).toBe(1))
  expect(modelService.list({ providerId })).toEqual([])
  expect(syncState().deferredModels[modelKey]).toMatchObject({ value })
  await sync.importLocalConfiguration(status.target!)
  await vi.waitFor(() => expect(syncState().cursor).toBe(2), { timeout: 6000 })
  expect(modelService.list({ providerId })).toEqual([
    expect.objectContaining({
      id: createUniqueModelId(providerId, modelId),
      name: value.name,
      contextWindow: 32000,
      isEnabled: false
    })
  ])
  expect(providerService.getApiKeysForRuntime(providerId)).toEqual([
    expect.objectContaining({ key: 'fixture-local-credential' })
  ])
  expect(sync.getStatus()).not.toHaveProperty('pendingApplicationCount')
  expect(published.map(({ kind }) => kind)).toEqual(['user_model', 'user_provider'])
}, 10_000)

it('repairs a deferred model left by an older client after the Provider was already linked', async () => {
  const providerId = '8059d8d4-6bda-4d49-9e09-0a2397fd9991'
  const providerKey = `provider/${providerId}` as const
  const modelId = 'previously-deferred'
  const modelKey = `model/${createUniqueModelId(providerId, modelId)}` as const
  providerService.create({ providerId, name: 'Previously synced' })
  await sync.connectSelfHosted(enrollment)
  await sync._doStop()

  const state = readPreferenceSyncState(db.db, syncState().binding)
  state.cursor = 2
  state.checkpoint = 'previous-client-checkpoint'
  state.providers[providerKey] = 'linked'
  state.revisions[providerKey] = 1
  state.revisions[modelKey] = 1
  state.deferredModels[modelKey] = {
    key: modelKey,
    value: {
      name: 'Previously deferred model',
      capabilities: [],
      supportsStreaming: true,
      contextWindow: null,
      maxInputTokens: null,
      maxOutputTokens: null
    }
  }
  writePreferenceSyncState(db.db, state)

  const normalFetch = fetchSync.getMockImplementation()!
  fetchSync.mockImplementation(async (url, init) => {
    const target = new URL(String(url))
    if (target.pathname !== '/v1/changes') return normalFetch(url, init)
    expect(target.searchParams.get('afterCheckpoint')).toBe('previous-client-checkpoint')
    return Response.json({ upper: 2, changes: [] })
  })
  await sync._doInit()
  await vi.waitFor(() =>
    expect(modelService.list({ providerId })).toEqual([
      expect.objectContaining({
        id: createUniqueModelId(providerId, modelId),
        name: 'Previously deferred model',
        isEnabled: false
      })
    ])
  )
  expect(syncState()).toMatchObject({
    cursor: 2,
    checkpoint: 'previous-client-checkpoint'
  })
  expect(syncState().deferredModels).toEqual({})
  expect(sync.getStatus()).not.toHaveProperty('pendingApplicationCount')
  expect(fetchSync.mock.calls.every(([url]) => !String(url).endsWith('/v1/batches'))).toBe(true)
})

it('cancels a staged painting model reference when the source Provider is removed before upload', async () => {
  const providerId = '8059d8d4-6bda-4d49-9e09-0a2397fd9991'
  const modelId = 'custom-model'
  const id = createUniqueModelId(providerId, modelId)
  providerService.create({
    providerId,
    name: 'Local configurations',
    endpointConfigs: { 'openai-chat-completions': { baseUrl: 'https://service.example.invalid' } }
  })
  providerService.update(providerId, { isEnabled: true })
  modelService.create([
    { dto: { providerId, modelId, name: 'Local model', capabilities: [MODEL_CAPABILITY.IMAGE_GENERATION] } }
  ])
  modelService.update(providerId, modelId, { isEnabled: true })
  await prefs.set('feature.paintings.default_model_id', id)

  const status = await sync.connectSelfHosted(enrollment)
  await sync.importLocalConfiguration(status.target!)
  expect(syncState().pending['feature.paintings.default_model_id']).toMatchObject({ preference: { value: id } })
  providerService.delete(providerId)
  expect(syncState()).toMatchObject({ cursor: 0, frozen: null })
  expect(syncState().pending).toEqual({})
  expect(fetchSync.mock.calls.every(([url]) => !String(url).endsWith('/v1/batches'))).toBe(true)
})

it('imports existing definitions, preserving local execution settings and isolating a competing group', async () => {
  const group = groupService.create({ entityType: 'assistant', name: 'Planning' })
  const topicGroup = groupService.create({ entityType: 'topic', name: 'Private topics' })
  const assistant = assistantDataService.create({ name: 'Planner', modelId: null, groupId: group.id })
  await prefs.set('feature.quick_assistant.assistant_id', assistant.id)
  const agentId = 'd1f8ed71-cbb5-444d-ab92-1f763dc09dbc'
  providerService.create({ providerId: 'anthropic', presetProviderId: 'anthropic', name: 'Anthropic' })
  modelService.create([{ dto: { providerId: 'anthropic', modelId: 'claude-sonnet-4-6', name: 'Sonnet' } }])
  agentService.createAgentWithId(agentId, {
    type: 'claude-code',
    name: 'Reviewer',
    instructions: 'Review the current plan.',
    model: createUniqueModelId('anthropic', 'claude-sonnet-4-6'),
    configuration: { permission_mode: 'default', env_vars: { USER_LOCAL_CONFIG: 'private-value' } }
  })
  const status = await sync.connectSelfHosted(enrollment)
  expect(status).toMatchObject({ localDefinitionCount: 3 })
  expect(syncState().pending).toEqual({})

  await sync.importLocalConfiguration(status.target!)
  const staged = syncState()
  const groupKey = `group/${group.id}` as const
  const assistantKey = `assistant/${assistant.id}` as const
  const agentKey = `agent/${agentId}` as const
  expect(staged.pending).toMatchObject({
    [groupKey]: { preference: { value: { name: 'Planning' } } },
    [assistantKey]: { preference: { value: { name: 'Planner', groupId: group.id } } },
    'feature.quick_assistant.assistant_id': { preference: { value: assistant.id } },
    [agentKey]: { preference: { value: { instructions: 'Review the current plan.' } } }
  })
  expect(staged.pending).not.toHaveProperty([`group/${topicGroup.id}`])
  expect(JSON.stringify(staged.pending)).not.toContain('private-value')

  await prefs.applyPreferenceSyncPage(staged.binding, 0, 'competing-group', [
    {
      operationId: 'remote-group',
      revision: 1,
      preference: { key: groupKey, value: { entityType: 'assistant', name: 'Planning' } }
    }
  ])
  expect(syncState().assistantGroups[groupKey]).toMatchObject({ status: 'blocked' })
  expect(syncState().pending[assistantKey].preference.value).not.toHaveProperty('groupId')
  const pendingAfterGroup = syncState().pending
  await prefs.applyPreferenceSyncPage(staged.binding, 1, 'competing-definitions', [
    { operationId: 'remote-assistant', revision: 1, preference: pendingAfterGroup[assistantKey].preference },
    { operationId: 'remote-agent', revision: 1, preference: pendingAfterGroup[agentKey].preference },
    {
      operationId: 'remote-agent-edit',
      revision: 2,
      preference: { key: agentKey, value: { ...pendingAfterGroup[agentKey].preference.value, name: 'Their reviewer' } }
    }
  ])
  expect(syncState()).toMatchObject({
    cursor: 4,
    assistantDefinitions: { [assistantKey]: { status: 'blocked' } },
    agentDefinitions: { [agentKey]: { status: 'blocked', value: { name: 'Their reviewer' } } }
  })
  expect(syncState().pending).toEqual({})
  expect(assistantDataService.getById(assistant.id).groupId).toBe(group.id)
  expect(agentService.getAgent(agentId)).toMatchObject({
    name: 'Reviewer',
    configuration: { env_vars: { USER_LOCAL_CONFIG: 'private-value' } }
  })
})

it('keeps trashing a local assistant authoritative while its first upload is waiting', async () => {
  const assistant = assistantDataService.create({ name: 'Private coordinator', modelId: null })
  await prefs.set('feature.quick_assistant.assistant_id', assistant.id)
  const status = await sync.connectSelfHosted(enrollment)
  await sync.importLocalConfiguration(status.target!)
  expect(syncState().pending).toHaveProperty([`assistant/${assistant.id}`])
  expect(syncState().pending).toHaveProperty(['feature.quick_assistant.assistant_id'])

  expect(assistantDataService.delete(assistant.id)).toMatchObject({ deleted: true })
  expect(assistantDataService.getById(assistant.id, { includeDeleted: true }).deletedAt).toBeTruthy()
  expect(syncState().pending).toEqual({})
  expect(syncState().assistantDefinitions).not.toHaveProperty([`assistant/${assistant.id}`])
})

it('stages existing prompts only after confirmation and cancels a restricted prompt when its last staged target is unbound', async () => {
  const assistant = assistantDataService.create({ name: 'Research', modelId: null })
  const target = { type: 'assistant', id: assistant.id } as const
  const open = promptService.create({ title: 'Global', content: 'List the next steps.', visibility: 'global' })
  const restricted = promptService.create({
    title: 'Research only',
    content: 'Summarize study results.',
    visibility: 'restricted',
    bindingTarget: target
  })
  const orphan = promptService.create({ title: 'Unassigned', content: 'Standalone draft.', visibility: 'restricted' })
  const status = await sync.connectSelfHosted(enrollment)
  expect(status).toMatchObject({ localPromptCount: 3 })
  expect(syncState().pending).toEqual({})

  await sync.importLocalConfiguration(status.target!)
  const root = `prompt/${restricted.id}`
  const binding = `prompt_binding/${restricted.id}/assistant/${assistant.id}`
  expect(syncState().pending).toMatchObject({
    [`prompt/${open.id}`]: { preference: { value: { visibility: 'global' } } },
    [root]: { preference: { value: { visibility: 'restricted' } } },
    [binding]: { preference: { value: { prompt_id: restricted.id, target_id: assistant.id } } }
  })
  expect(syncState().pending).not.toHaveProperty([`prompt/${orphan.id}`])

  promptService.unbindFromTarget(restricted.id, target)
  expect(syncState().pending).not.toHaveProperty([binding])
  expect(syncState().pending).not.toHaveProperty([root])
  expect(promptService.getById(restricted.id)).toMatchObject({
    visibility: 'restricted',
    content: 'Summarize study results.'
  })
  expect(syncState().pending).toHaveProperty([`prompt/${open.id}`])
})

it('keeps local restricted prompts and bindings when another device claims either imported identity', async () => {
  const first = assistantDataService.create({ name: 'First assistant', modelId: null })
  const second = assistantDataService.create({ name: 'Second assistant', modelId: null })
  const firstTarget = { type: 'assistant', id: first.id } as const
  const secondTarget = { type: 'assistant', id: second.id } as const
  const blockedTarget = promptService.create({
    title: 'First prompt',
    content: 'Use the first list.',
    visibility: 'restricted',
    bindingTarget: firstTarget
  })
  const blockedPrompt = promptService.create({
    title: 'Second prompt',
    content: 'Use the second list.',
    visibility: 'restricted',
    bindingTarget: secondTarget
  })
  const status = await sync.connectSelfHosted(enrollment)
  await sync.importLocalConfiguration(status.target!)
  const { binding, pending } = syncState()
  const firstRoot = `prompt/${blockedTarget.id}` as const
  const secondRoot = `prompt/${blockedPrompt.id}` as const
  const firstBinding = `prompt_binding/${blockedTarget.id}/assistant/${first.id}`
  const secondBinding = `prompt_binding/${blockedPrompt.id}/assistant/${second.id}`
  expect(pending).toHaveProperty([firstBinding])
  expect(pending).toHaveProperty([secondBinding])
  await prefs.applyPreferenceSyncPage(binding, 0, 'competing-imports', [
    { operationId: 'remote-assistant', revision: 1, preference: pending[`assistant/${first.id}`].preference },
    { operationId: 'remote-prompt', revision: 1, preference: pending[secondRoot].preference }
  ])
  expect(syncState().pending).not.toHaveProperty([firstRoot])
  expect(syncState().pending).not.toHaveProperty([firstBinding])
  expect(syncState().pending).not.toHaveProperty([secondRoot])
  expect(syncState().pending).not.toHaveProperty([secondBinding])
  expect(syncState().prompts[secondRoot]).toBe('blocked')
  expect(syncState().conflicts[secondRoot]).toMatchObject({
    local: { value: { content: 'Use the second list.' } },
    remote: { value: { content: 'Use the second list.' } }
  })
  expect(promptService.list({ targetType: 'assistant', targetId: first.id, includeGlobal: false })).toEqual([
    expect.objectContaining({ id: blockedTarget.id, visibility: 'restricted' })
  ])
  expect(promptService.list({ targetType: 'assistant', targetId: second.id, includeGlobal: false })).toEqual([
    expect.objectContaining({ id: blockedPrompt.id, visibility: 'restricted' })
  ])
})

it('imports existing custom languages with their preferences and preserves the local definition when another device claims the code', async () => {
  new TranslateLanguageSeeder().run(db.db)
  const canadian = parsePersistedLangCode('fr-ca')
  const esperanto = parsePersistedLangCode('eo')
  const en = parsePersistedLangCode('en-us')
  const selection = 'feature.translate.page.target_language'
  const pair = 'feature.translate.action.language_pair'
  translateLanguageService.create({ langCode: canadian, value: 'French in Canada', emoji: '🇨🇦' })
  translateLanguageService.create({ langCode: esperanto, value: 'Esperanto', emoji: '🌐' })
  await prefs.setMultiple({
    [selection]: canadian,
    'feature.translate.action.preferred_lang': canadian,
    'feature.translate.action.alter_lang': en
  })

  const status = await sync.connectSelfHosted(enrollment)
  expect(status).toMatchObject({ localTranslationLanguageCount: 2 })
  expect(syncState().pending).toEqual({})
  await sync.importLocalConfiguration(status.target!)
  const { binding, pending } = syncState()
  expect(pending).toMatchObject({
    'translate_language/fr-ca': { preference: { value: { value: 'French in Canada', emoji: '🇨🇦' } } },
    'translate_language/eo': { preference: { value: { value: 'Esperanto' } } },
    [selection]: { preference: { value: canadian } },
    [pair]: { preference: { value: [canadian, en] } }
  })
  expect(pending).not.toHaveProperty(['translate_language/en-us'])

  await sync.pauseSelfHosted()
  await sync._doStop()
  await sync._doInit()
  await vi.waitFor(() => expect(sync.getStatus().state).toBe('paused'))
  expect(syncState().pending).toMatchObject({
    [selection]: { preference: { value: canadian } },
    [pair]: { preference: { value: [canadian, en] } }
  })
  await sync.resumeSelfHosted()

  translateLanguageService.delete(esperanto)
  expect(syncState().pending).not.toHaveProperty(['translate_language/eo'])
  await prefs.applyPreferenceSyncPage(binding, 0, 'other-language', [
    {
      operationId: 'competing-create',
      revision: 1,
      schemaVersion: 10,
      preference: { key: 'translate_language/fr-ca', value: { value: 'Canadian French', emoji: '🇫🇷' } }
    }
  ])
  expect(syncState().heldTranslateLanguages['translate_language/fr-ca']).toMatchObject({
    value: { value: 'Canadian French' }
  })
  expect(syncState().pending).toEqual({})
  expect(prefs.get(selection)).toBe(canadian)
  expect(translateLanguageService.getByLangCode(canadian)).toMatchObject({ value: 'French in Canada', emoji: '🇨🇦' })
})

it('only imports custom translation choices without an existing revision in an already connected profile', async () => {
  new TranslateLanguageSeeder().run(db.db)
  const canadian = parsePersistedLangCode('fr-ca')
  const german = parsePersistedLangCode('de-de')
  const selection = 'feature.translate.page.target_language'
  const miniSelection = 'feature.translate.mini_window.target_lang'
  translateLanguageService.create({ langCode: canadian, value: 'French in Canada', emoji: '🇨🇦' })
  await prefs.setMultiple({ [selection]: canadian, [miniSelection]: canadian })
  const status = await sync.connectSelfHosted(enrollment)
  await prefs.applyPreferenceSyncPage(syncState().binding, 0, 'remote-choice', [
    { operationId: 'other-selection', revision: 1, preference: { key: selection, value: german }, schemaVersion: 4 }
  ])
  expect(prefs.get(selection)).toBe(canadian)
  expect(syncState().localOnlyChoices[selection]).toMatchObject({ remote: { value: german } })

  await sync.importLocalConfiguration(status.target!)
  expect(syncState().pending).not.toHaveProperty([selection])
  expect(syncState().pending).toMatchObject({
    'translate_language/fr-ca': { preference: { value: { value: 'French in Canada' } } },
    [miniSelection]: { preference: { value: canadian } }
  })
  expect(syncState().localOnlyChoices[selection]).toMatchObject({ remote: { value: german } })
})

it('journals changes without network access after restarting a paused connection', async () => {
  await sync.connectSelfHosted(enrollment)
  const { binding: profile } = syncState()
  await prefs.applyPreferenceSyncPage(profile, 0, 'known-checkpoint', [
    { operationId: 'nav-left', revision: 1, preference: { key: 'ui.navbar.position', value: 'left' } }
  ])
  await sync.pauseSelfHosted()
  const requests = fetchSync.mock.calls.length
  await prefs.set('ui.theme_mode', ThemeMode.light)
  expect(syncState().pending['ui.theme_mode']).toMatchObject({ preference: { value: ThemeMode.light } })

  await sync._doStop()
  await sync._doInit()
  await vi.waitFor(() => expect(sync.getStatus()).toMatchObject({ state: 'paused' }))
  await prefs.set('ui.navbar.position', 'top')
  expect(fetchSync).toHaveBeenCalledTimes(requests)
  expect(syncState().pending['ui.navbar.position']).toMatchObject({ baseRevision: 1, preference: { value: 'top' } })
})

it('reports unpublished changes, locally deferred updates and retained conflicts across a paused restart', async () => {
  const linked = await sync.connectSelfHosted(enrollment)
  expect(linked).not.toHaveProperty('pendingConfirmationCount')
  await prefs.set('ui.theme_mode', ThemeMode.dark)
  await vi.waitFor(() => expect(syncState().frozen).toMatchObject({ preference: { key: 'ui.theme_mode' } }))
  expect(sync.getStatus()).toMatchObject({ state: 'active', pendingConfirmationCount: 1 })
  await prefs.set('ui.theme_mode', ThemeMode.light)
  expect(sync.getStatus()).toMatchObject({ state: 'active', pendingConfirmationCount: 1 })

  await sync.pauseSelfHosted()
  await prefs.set('ui.navbar.position', 'left')
  const profile = syncState().binding
  await prefs.applyPreferenceSyncPage(profile, 0, 'remote-page', [
    { operationId: 'remote-navigation', revision: 1, preference: { key: 'ui.navbar.position', value: 'top' } },
    {
      operationId: 'remote-assistant-reference',
      revision: 1,
      preference: { key: 'feature.quick_assistant.assistant_id', value: '66666666-6666-4666-8666-666666666666' }
    }
  ])
  expect(prefs.get('ui.navbar.position')).toBe('left')

  await sync._doStop()
  await sync._doInit()
  await vi.waitFor(() =>
    expect(sync.getStatus()).toMatchObject({
      state: 'paused',
      pendingConfirmationCount: 1,
      pendingApplicationCount: 1,
      retainedConflictCount: 1
    })
  )
  const { frozen } = syncState()
  await prefs.applyPreferenceSyncPage(profile, 2, 'published-theme', [
    { operationId: frozen.operationId, revision: 1, preference: frozen.preference }
  ])
  expect(sync.getStatus()).toMatchObject({ pendingConfirmationCount: 1 })
  await prefs.applyPreferenceSyncPage(profile, 3, 'matched-theme', [
    { operationId: 'matched-theme', revision: 2, preference: { key: 'ui.theme_mode', value: ThemeMode.light } }
  ])
  expect(sync.getStatus()).not.toHaveProperty('pendingConfirmationCount')
})

it('resolves reviewed preferences without losing a conflicting version or accepting a stale choice', async () => {
  await sync.connectSelfHosted(enrollment)
  await sync.pauseSelfHosted()
  await prefs.setMultiple({ 'ui.theme_mode': ThemeMode.light, 'ui.navbar.position': 'left' })
  const { binding: profile } = syncState()
  await prefs.applyPreferenceSyncPage(profile, 0, 'first-review', [
    { operationId: 'remote-theme', revision: 1, preference: { key: 'ui.theme_mode', value: ThemeMode.dark } },
    { operationId: 'remote-nav', revision: 1, preference: { key: 'ui.navbar.position', value: 'top' } }
  ])
  MockApplicationUtils.setService('PreferenceSyncService', sync)
  const router = new IpcRouter(preferenceSyncRequestSchemas, preferenceSyncHandlers)
  const sender = { senderId: 'settings-window' }
  const status = () => router.dispatch('preference_sync.status.get', undefined, sender) as Promise<PreferenceSyncStatus>
  const choose = (key: string, version: string, choice: 'local' | 'remote') =>
    router.dispatch('preference_sync.preference_conflict.resolve', { key, version, choice }, sender)
  const review = await status()
  expect(review.preferenceConflicts).toEqual([
    { key: 'ui.theme_mode', local: ThemeMode.light, remote: ThemeMode.dark, version: expect.any(String) },
    { key: 'ui.navbar.position', local: 'left', remote: 'top', version: expect.any(String) }
  ])
  const [theme, navigation] = review.preferenceConflicts!
  await prefs.applyPreferenceSyncPage(profile, 2, 'updated-review', [
    { operationId: 'newer-theme', revision: 2, preference: { key: 'ui.theme_mode', value: ThemeMode.system } }
  ])
  await expect(choose(theme.key, theme.version, 'remote')).rejects.toThrow('The reviewed preference has changed')
  expect(prefs.get('ui.theme_mode')).toBe(ThemeMode.light)
  const [latest] = (await status()).preferenceConflicts!
  await choose(latest.key, latest.version, 'remote')
  await choose(navigation.key, navigation.version, 'local')
  await expect(choose(navigation.key, navigation.version, 'local')).rejects.toThrow(
    'The reviewed preference has changed'
  )

  expect(prefs.get('ui.theme_mode')).toBe(ThemeMode.system)
  expect(prefs.get('ui.navbar.position')).toBe('left')
  expect(syncState()).toMatchObject({ cursor: 3, checkpoint: 'updated-review', conflicts: {} })
  expect(syncState().pending).toEqual({
    'ui.navbar.position': { baseRevision: 1, preference: { key: 'ui.navbar.position', value: 'left' } }
  })
  const recovered = db.sqlite
    .prepare("SELECT value FROM app_state WHERE key LIKE 'sync.preference-conflict-recovery.v1.%'")
    .all() as { value: string }[]
  expect(recovered.map(({ value }) => JSON.parse(value))).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        binding: profile,
        key: theme.key,
        revision: 2,
        local: ThemeMode.light,
        remote: ThemeMode.system
      }),
      expect.objectContaining({ binding: profile, key: navigation.key, revision: 1, local: 'left', remote: 'top' })
    ])
  )
  expect((await status()).preferenceConflicts).toBeUndefined()
})

it('uses authenticated notifications, keeps idle pulls infrequent, and falls back after a dropped connection', async () => {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0, path: '/v1/notifications' })
  const sockets: WebSocket[] = []
  const pullReply = Promise.withResolvers<Response>()
  server.on('connection', (socket, request) => {
    expect(request.url).toBe('/v1/notifications')
    expect(request.headers.authorization).toBe(`Bearer ${enrollment.token}`)
    expect(request.headers['sync-instance']).toBe(enrollment.instanceId)
    sockets.push(socket)
    socket.send(JSON.stringify({ type: 'ready', head: 0 }))
  })
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('listening', resolve)
      server.once('error', reject)
    })
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Expected a TCP address')
    let now = 0
    let delayedPull: Promise<Response> | undefined
    vi.spyOn(performance, 'now').mockImplementation(() => now)
    const normalFetch = fetchSync.getMockImplementation()!
    fetchSync.mockImplementation((url, init) => {
      if (new URL(String(url)).pathname === '/v1/capabilities')
        return Promise.resolve(Response.json({ protocolVersion: 1, modelWriteVersion: 1, notifications: true }))
      if (new URL(String(url)).pathname === '/v1/changes' && delayedPull) {
        const response = delayedPull
        delayedPull = undefined
        return response
      }
      return normalFetch(url, init)
    })
    const pulls = () => fetchSync.mock.calls.filter(([url]) => String(url).includes('/v1/changes?')).length
    await sync.connectSelfHosted({ ...enrollment, origin: `http://127.0.0.1:${address.port}` })
    await vi.waitFor(() => expect(sockets).toHaveLength(1), { timeout: 2000 })
    const initial = pulls()
    await new Promise((resolve) => setTimeout(resolve, 1200))
    expect(pulls()).toBe(initial)
    delayedPull = pullReply.promise
    sockets[0].send(JSON.stringify({ type: 'changed', head: 1 }))
    await vi.waitFor(() => expect(pulls()).toBe(initial + 1))
    const transport = sync as unknown as { notifications: { ready: boolean; socket: WebSocket } }
    const hintDelivered = new Promise<void>((resolve) =>
      transport.notifications.socket.once('message', () => resolve())
    )
    sockets[0].send(JSON.stringify({ type: 'changed', head: 2 }))
    await hintDelivered
    expect(pulls()).toBe(initial + 1)
    pullReply.resolve(Response.json({ upper: 0, changes: [] }))
    await vi.waitFor(() => expect(pulls()).toBe(initial + 2), { timeout: 2500 })

    for (let renewal = 1; renewal <= 4; renewal++) {
      now += 60_000
      sockets[renewal - 1].terminate()
      await vi.waitFor(() => expect(transport.notifications.ready).toBe(false))
      now += 2000
      await vi.waitFor(() => expect(transport.notifications.ready).toBe(true), { timeout: 2500 })
      expect(sockets).toHaveLength(renewal + 1)
      expect(pulls()).toBe(initial + 2)
    }
    now = 5 * 60_000
    await vi.waitFor(() => expect(pulls()).toBe(initial + 3), { timeout: 2500 })

    sockets.at(-1)!.terminate()
    await new Promise<void>((resolve) => server.close(() => resolve()))
    await vi.waitFor(() => expect(transport.notifications.ready).toBe(false))
    now += 60_000
    await vi.waitFor(() => expect(pulls()).toBeGreaterThan(initial + 3), { timeout: 3500 })
    for (const [url] of fetchSync.mock.calls.filter(([url]) => String(url).includes('/v1/changes?')))
      expect(new URL(String(url)).searchParams.get('after')).toBe('0')
    expect(syncState().cursor).toBe(0)
  } finally {
    pullReply.resolve(Response.json({ upper: 0, changes: [] }))
    await sync._doStop()
    for (const socket of server.clients) socket.terminate()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
}, 20_000)

it('automatically recovers a saved connection after starting offline', async () => {
  await sync.connectSelfHosted(enrollment)
  await sync._doStop()
  fetchSync.mockRejectedValueOnce(new TypeError('Network unavailable'))
  await sync._doInit()
  await vi.waitFor(() => expect(sync.getStatus()).toMatchObject({ state: 'unavailable' }))
  await prefs.set('ui.theme_mode', ThemeMode.dark)
  expect(syncState().pending['ui.theme_mode']).toMatchObject({ preference: { value: ThemeMode.dark } })
  await vi.waitFor(() => expect(sync.getStatus()).toMatchObject({ state: 'active' }), { timeout: 4000 })
  expect(fetchSync.mock.calls.filter(([url]) => String(url).endsWith('/v1/sync/info'))).toHaveLength(3)
})

it('reports a failed pull on an enabled connection and recovers when retried', async () => {
  await sync.connectSelfHosted(enrollment)
  const onlineFetch = fetchSync.getMockImplementation()!
  let offline = true
  fetchSync.mockImplementation(async (url, options) => {
    if (offline && new URL(String(url)).pathname === '/v1/changes') throw new TypeError('Network unavailable')
    return onlineFetch(url, options)
  })
  await vi.waitFor(() => expect(sync.getStatus()).toMatchObject({ state: 'unavailable' }), { timeout: 2500 })
  offline = false
  expect(await sync.resumeSelfHosted()).toMatchObject({ state: 'active' })
  expect(readdirSync(recovery)).toHaveLength(1)
})

it.each([
  {
    status: 429,
    reason: 'rate_limited',
    headers: new Headers({ 'Retry-After': 'Wed, 23 Dec 2026 01:30:00 GMT', Date: 'Wed, 23 Dec 2026 00:30:00 GMT' }),
    delay: 3_600_000
  },
  { status: 429, reason: 'rate_limited', headers: new Headers({ 'Retry-After': '75' }), delay: 75_000 },
  { status: 429, reason: 'rate_limited', headers: new Headers({ 'Retry-After': 'invalid' }), delay: 30_000 },
  { status: 423, reason: 'writes_paused', headers: new Headers(), delay: 30_000 }
])('retains throttled uploads on HTTP $status and keeps pulling across restart ($delay ms)', async (policy) => {
  const start = Date.parse('2026-12-23T00:00:00Z')
  let now = start
  vi.spyOn(Date, 'now').mockImplementation(() => now)
  const normalFetch = fetchSync.getMockImplementation()!
  const bodies: Array<BodyInit | null | undefined> = []
  const retryAt = start + policy.delay
  fetchSync.mockImplementation(async (url, init) => {
    if (new URL(String(url)).pathname !== '/v1/batches') return normalFetch(url, init)
    bodies.push(init?.body)
    return Response.json(
      {},
      {
        status: now < retryAt ? policy.status : 200,
        headers: policy.headers
      }
    )
  })

  await sync.connectSelfHosted(enrollment)
  await prefs.set('ui.theme_mode', ThemeMode.dark)
  await vi.waitFor(() => expect(bodies).toHaveLength(1))
  expect(sync.getStatus()).toMatchObject({
    state: 'active',
    uploadHold: { reason: policy.reason, retryAt },
    pendingConfirmationCount: 1
  })
  const frozen = syncState().frozen
  await prefs.set('ui.navbar.position', 'left')
  await sync._doStop()
  const reads = fetchSync.mock.calls.filter(([url]) => String(url).includes('/v1/changes?')).length
  await sync._doInit()
  await vi.waitFor(() => {
    expect(sync.getStatus()).toMatchObject({ state: 'active', uploadHold: { retryAt }, pendingConfirmationCount: 2 })
    expect(fetchSync.mock.calls.filter(([url]) => String(url).includes('/v1/changes?')).length).toBeGreaterThan(
      reads + 1
    )
  })
  expect(bodies).toEqual([frozen.body])
  expect(syncState().frozen).toEqual(frozen)
  expect(prefs.get('ui.navbar.position')).toBe('left')

  now = retryAt
  await vi.waitFor(() => expect(bodies).toEqual([frozen.body, frozen.body]))
  expect(sync.getStatus()).not.toHaveProperty('uploadHold')
  expect(syncState().frozen).toEqual(frozen)
  expect(syncState().pending['ui.navbar.position']).toMatchObject({ preference: { value: 'left' } })
})

it.each([false, true])(
  'syncs compatible edits and restores a blocked batch (receipt before retry: %s)',
  async (earlyReceipt) => {
    const normalFetch = fetchSync.getMockImplementation()!
    const sent: string[] = []
    const published: Array<Record<string, unknown>> = []
    let preferenceWriteVersion = 2
    fetchSync.mockImplementation(async (url, init) => {
      const target = new URL(String(url))
      if (target.pathname === '/v1/capabilities')
        return Response.json({ protocolVersion: 1, modelWriteVersion: 1, preferenceWriteVersion })
      if (target.pathname === '/v1/batches') {
        const body = String(init?.body)
        sent.push(body)
        const {
          ops: [operation]
        } = JSON.parse(body)
        if (sent.length === 1) preferenceWriteVersion = 1
        if ((operation.schemaVersion ?? 1) > preferenceWriteVersion)
          return Response.json({ error: 'schema_write_not_permitted' }, { status: 409 })
        const seq = published.length + 1
        published.push({ ...operation, seq, revision: operation.base + 1 })
        return Response.json({})
      }
      if (target.pathname === '/v1/changes') {
        const next = Number(target.searchParams.get('after')) + 1
        const operation = published[next - 1]
        return Response.json({
          upper: published.length,
          ...(operation ? { batch: { first: next, last: next, checkpoint: `checkpoint-${next}` } } : {}),
          changes: operation ? [operation] : []
        })
      }
      return normalFetch(url, init)
    })

    await sync.connectSelfHosted(enrollment)
    await prefs.set('app.language', 'zh-CN')
    await vi.waitFor(() => expect(sent).toHaveLength(1))
    const original = sent[0]
    expect(JSON.parse(original).ops[0]).toMatchObject({ base: 0, schemaVersion: 2 })

    await prefs.set('app.language', 'en-US')
    await prefs.set('ui.theme_mode', ThemeMode.dark)
    await vi.waitFor(() => expect(syncState().cursor).toBe(1), { timeout: 4500 })
    expect(sent).toHaveLength(2)
    expect(published[0]).not.toHaveProperty('schemaVersion')
    expect(sync.getStatus()).toMatchObject({ state: 'active', pendingConfirmationCount: 1 })

    await sync._doStop()
    if (earlyReceipt) {
      const {
        ops: [operation]
      } = JSON.parse(original)
      published.push({ ...operation, seq: 2, revision: 1 })
      await sync._doInit()
      await vi.waitFor(() => expect(syncState().cursor).toBe(2), { timeout: 4500 })
      expect(sent).toHaveLength(2)
      expect(syncState().conflicts).toEqual({})
      await sync._doStop()
    }
    preferenceWriteVersion = 2
    await sync._doInit()
    await vi.waitFor(() => expect(syncState().cursor).toBe(3), { timeout: 4500 })
    expect(sent).toHaveLength(earlyReceipt ? 3 : 4)
    if (!earlyReceipt) expect(sent[2]).toBe(original)
    expect(published[2]).toMatchObject({ base: 1, schemaVersion: 2 })
    expect(prefs.get('app.language')).toBe('en-US')
    expect(sync.getStatus()).not.toHaveProperty('pendingConfirmationCount')
  },
  15_000
)

it('advertises the current read capability and waits for write capability 13 before publishing Provider order', async () => {
  const normalFetch = fetchSync.getMockImplementation()!
  const history: Array<Record<string, unknown>> = []
  const batches: Array<Record<string, unknown>> = []
  const headersSeen: Headers[] = []
  let preferenceWriteVersion = 12
  fetchSync.mockImplementation(async (url, init) => {
    const target = new URL(String(url))
    if (target.pathname === '/v1/capabilities' || target.pathname === '/v1/changes') {
      headersSeen.push(new Headers(init?.headers))
    }
    if (target.pathname === '/v1/capabilities') {
      return Response.json({ protocolVersion: 1, modelWriteVersion: 1, preferenceWriteVersion })
    }
    if (target.pathname === '/v1/batches') {
      const { ops } = JSON.parse(String(init?.body)) as { ops: Array<Record<string, unknown>> }
      const [op] = ops
      batches.push(op)
      history.push({ ...op, seq: history.length + 1, revision: (op.base as number) + 1 })
      return Response.json({})
    }
    if (target.pathname === '/v1/changes') {
      const cursor = Number(target.searchParams.get('after'))
      const op = history[cursor]
      return Response.json({
        upper: history.length,
        ...(op ? { batch: { first: op.seq, last: op.seq, checkpoint: `checkpoint-${op.seq}` }, changes: [op] } : {}),
        changes: op ? [op] : []
      })
    }
    return normalFetch(url, init)
  })
  const first = randomUUID()
  const second = randomUUID()
  providerService.create({ providerId: first, name: 'Order first' })
  providerService.create({ providerId: second, name: 'Order second' })
  const status = await sync.connectSelfHosted(enrollment)
  await sync.importLocalConfiguration(status.target!)
  await vi.waitFor(() => expect(syncState().cursor).toBe(2), { timeout: 6000 })
  expect(batches).toHaveLength(2)
  expect(batches.every((op) => Number(op.schemaVersion ?? 1) < 13)).toBe(true)
  const waiting = readPreferenceSyncState(db.db, syncState().binding)
  expect(waiting.frozen).toBeNull()
  expect(waiting.pending['provider_order/custom']?.preference.value).toHaveLength(2)
  expect(waiting.pending['provider_order/custom']?.preference.value).toEqual(expect.arrayContaining([first, second]))
  expect(headersSeen.length).toBeGreaterThan(0)
  for (const headers of headersSeen) {
    expect(headers.get('sync-preference-read-version')).toBe('19')
    expect(headers.get('sync-preference-read')).toBe('2')
    expect(headers.get('sync-preference-read-max')).toBe('3')
  }

  preferenceWriteVersion = 13
  await vi.waitFor(() => expect(syncState().cursor).toBe(3), { timeout: 7000 })
  expect(batches).toHaveLength(3)
  expect(batches[2]).toMatchObject({ kind: 'preference', schemaVersion: 13, base: 0 })
  expect(batches[2]).not.toHaveProperty('action')
  const published = readPreferenceSyncState(db.db, syncState().binding)
  expect(published.pending).toEqual({})
  expect(published.revisions['provider_order/custom']).toBe(1)
  expect(published.providerOrder).toEqual(expect.arrayContaining([first, second]))
  expect(published.providerOrder).toHaveLength(2)
}, 15_000)

it('holds Provider order until every member has established space membership without blocking compatible edits', async () => {
  const normalFetch = fetchSync.getMockImplementation()!
  const history: Array<Record<string, unknown>> = []
  const batches: Array<Record<string, unknown>> = []
  fetchSync.mockImplementation(async (url, init) => {
    const target = new URL(String(url))
    if (target.pathname === '/v1/capabilities') {
      return Response.json({ protocolVersion: 1, modelWriteVersion: 1, preferenceWriteVersion: 13 })
    }
    if (target.pathname === '/v1/batches') {
      const { ops } = JSON.parse(String(init?.body)) as { ops: Array<Record<string, unknown>> }
      const [op] = ops
      batches.push(op)
      history.push({ ...op, seq: history.length + 1, revision: (op.base as number) + 1 })
      return Response.json({})
    }
    if (target.pathname === '/v1/changes') {
      const cursor = Number(target.searchParams.get('after'))
      const op = history[cursor]
      return Response.json({
        upper: history.length,
        ...(op ? { batch: { first: op.seq, last: op.seq, checkpoint: `checkpoint-${op.seq}` }, changes: [op] } : {}),
        changes: op ? [op] : []
      })
    }
    return normalFetch(url, init)
  })
  const first = randomUUID()
  const second = randomUUID()
  providerService.create({ providerId: first, name: 'Waiting import' })
  providerService.create({ providerId: second, name: 'Waiting revision' })
  await sync.connectSelfHosted(enrollment)
  await sync._doStop()
  const state = readPreferenceSyncState(db.db, syncState().binding)
  state.providers[`provider/${first}`] = 'importing'
  state.providers[`provider/${second}`] = 'linked'
  state.providerOrder = [first, second]
  state.pending = {
    'provider_order/custom': {
      baseRevision: 0,
      preference: { key: 'provider_order/custom', value: [first, second] }
    },
    'ui.theme_mode': {
      baseRevision: 0,
      preference: { key: 'ui.theme_mode', value: ThemeMode.dark }
    }
  }
  writePreferenceSyncState(db.db, state)
  await sync._doInit()
  await vi.waitFor(() => expect(syncState().cursor).toBe(1), { timeout: 6000 })
  expect(batches).toHaveLength(1)
  expect(Number(batches[0].schemaVersion ?? 1)).toBeLessThan(13)
  const waiting = readPreferenceSyncState(db.db, syncState().binding)
  expect(waiting.pending).toHaveProperty(['provider_order/custom'])
  expect(waiting.pending).not.toHaveProperty(['ui.theme_mode'])

  await sync._doStop()
  const ready = readPreferenceSyncState(db.db, syncState().binding)
  ready.providers[`provider/${first}`] = 'linked'
  ready.providers[`provider/${second}`] = 'linked'
  ready.revisions[`provider/${first}`] = 1
  ready.revisions[`provider/${second}`] = 1
  writePreferenceSyncState(db.db, ready)
  await sync._doInit()
  await vi.waitFor(() => expect(syncState().cursor).toBe(2), { timeout: 6000 })
  expect(batches).toHaveLength(2)
  expect(batches[1]).toMatchObject({ kind: 'preference', schemaVersion: 13, base: 0 })
  const published = readPreferenceSyncState(db.db, syncState().binding)
  expect(published.pending).toEqual({})
  expect(published.revisions['provider_order/custom']).toBe(1)
}, 15_000)

it('publishes Provider order with missing, removed, and held-conflict members without reviving records or blocking the queue', async () => {
  const normalFetch = fetchSync.getMockImplementation()!
  const history: Array<Record<string, unknown>> = []
  const batches: Array<Record<string, unknown>> = []
  fetchSync.mockImplementation(async (url, init) => {
    const target = new URL(String(url))
    if (target.pathname === '/v1/capabilities') {
      return Response.json({ protocolVersion: 1, modelWriteVersion: 1, preferenceWriteVersion: 13 })
    }
    if (target.pathname === '/v1/batches') {
      const { ops } = JSON.parse(String(init?.body)) as { ops: Array<Record<string, unknown>> }
      const [op] = ops
      batches.push(op)
      history.push({ ...op, seq: history.length + 1, revision: (op.base as number) + 1 })
      return Response.json({})
    }
    if (target.pathname === '/v1/changes') {
      const cursor = Number(target.searchParams.get('after'))
      const op = history[cursor]
      return Response.json({
        upper: history.length,
        ...(op ? { batch: { first: op.seq, last: op.seq, checkpoint: `checkpoint-${op.seq}` }, changes: [op] } : {}),
        changes: op ? [op] : []
      })
    }
    return normalFetch(url, init)
  })
  const first = randomUUID()
  const removed = randomUUID()
  const unbound = randomUUID()
  const missing = randomUUID()
  providerService.create({ providerId: first, name: 'Known member' })
  providerService.create({ providerId: removed, name: 'Removed member' })
  providerService.create({ providerId: unbound, name: 'Local collision' })
  await sync.connectSelfHosted(enrollment)
  await sync._doStop()
  db.sqlite.prepare('DELETE FROM user_provider WHERE provider_id = ?').run(removed)
  const state = readPreferenceSyncState(db.db, syncState().binding)
  state.providers[`provider/${first}`] = 'linked'
  state.revisions[`provider/${first}`] = 1
  state.providers[`provider/${removed}`] = 'removed'
  state.heldProviders[`provider/${unbound}`] = { key: `provider/${unbound}`, value: { name: 'Remote collision' } }
  state.providerOrder = [missing, removed, unbound, first]
  state.pending = {
    'provider_order/custom': {
      baseRevision: 0,
      preference: { key: 'provider_order/custom', value: [missing, removed, unbound, first] }
    }
  }
  writePreferenceSyncState(db.db, state)
  await sync._doInit()
  await vi.waitFor(() => expect(syncState().cursor).toBe(1), { timeout: 6000 })
  expect(batches).toHaveLength(1)
  expect(batches[0]).toMatchObject({ kind: 'preference', schemaVersion: 13, base: 0 })
  const published = readPreferenceSyncState(db.db, syncState().binding)
  expect(published.pending).toEqual({})
  expect(published.revisions['provider_order/custom']).toBe(1)
  expect(published.heldProviders).toHaveProperty([`provider/${unbound}`])
  const row = (id: string) =>
    db.sqlite.prepare('SELECT 1 FROM user_provider WHERE provider_id = ?').get(id) as object | undefined
  expect(row(first)).toBeDefined()
  expect(row(unbound)).toBeDefined()
  expect(row(removed)).toBeUndefined()
  expect(row(missing)).toBeUndefined()
}, 15_000)

it('preserves an entire batch with a future preference format and applies a later independent setting', async () => {
  const normalFetch = fetchSync.getMockImplementation()!
  const spaceKey = Buffer.from(enrollment.spaceKey, 'hex')
  const entityKey = Buffer.from(hkdfSync('sha256', spaceKey, '', 'cherry-sync/v1/entity-id', 32))
  const seal = (key: string, value: unknown, seq: number, schemaVersion?: number, base = 0) => {
    const id = randomUUID()
    const entity = createHmac('sha256', entityKey).update(key).digest('hex')
    const nonce = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', spaceKey, nonce)
    const aad = [1, enrollment.spaceId, id, entity, 'preference', base, 1]
    cipher.setAAD(Buffer.from(JSON.stringify(schemaVersion ? [...aad, { schemaVersion }] : aad)))
    const ciphertext = Buffer.concat([
      nonce,
      cipher.update(JSON.stringify({ id: key, value })),
      cipher.final(),
      cipher.getAuthTag()
    ]).toString('base64')
    return { id, entity, ciphertext, base, keyVersion: 1, kind: 'preference', schemaVersion, seq, revision: base + 1 }
  }
  const future = seal('app.language', { future: 'zh-CN' }, 1, 20)
  const sameBatch = seal('ui.navbar.position', 'left', 2)
  const sameEntity = seal('ui.navbar.position', 'top', 3, undefined, 1)
  const independent = seal('ui.theme_mode', ThemeMode.dark, 4)
  const sent: unknown[] = []
  fetchSync.mockImplementation(async (url, init) => {
    const target = new URL(String(url))
    if (target.pathname === '/v1/batches') {
      sent.push(init?.body)
      return Response.json({})
    }
    if (target.pathname !== '/v1/changes') return normalFetch(url, init)
    const after = Number(target.searchParams.get('after'))
    if (after === 0)
      return Response.json({
        upper: 4,
        batch: { first: 1, last: 2, checkpoint: 'first-page' },
        changes: [future, sameBatch]
      })
    if (after === 2)
      return Response.json({
        upper: 4,
        batch: { first: 3, last: 3, checkpoint: 'second-page' },
        changes: [sameEntity]
      })
    if (after === 3)
      return Response.json({
        upper: 4,
        batch: { first: 4, last: 4, checkpoint: 'third-page' },
        changes: [independent]
      })
    return Response.json({ upper: 4, changes: [] })
  })
  const previousNavbar = prefs.get('ui.navbar.position')
  db.sqlite.exec(`
    CREATE TRIGGER deny_held_pull_index BEFORE INSERT ON app_state
    WHEN NEW.key = 'sync.preference-held-pull-index.v1'
    BEGIN SELECT RAISE(ABORT, 'simulated held batch journal write failure'); END
  `)
  try {
    await sync.connectSelfHosted(enrollment)
    await vi.waitFor(() => expect(sync.getStatus()).toMatchObject({ state: 'unavailable' }))
    expect(syncState().cursor).toBe(0)
    expect(
      db.sqlite.prepare("select key from app_state where key glob 'sync.preference-held-pull.v1.*'").all()
    ).toEqual([])
  } finally {
    db.sqlite.exec('DROP TRIGGER deny_held_pull_index')
  }
  await vi.waitFor(() => expect(syncState().cursor).toBe(4), { timeout: 5500 })
  const held = db.sqlite
    .prepare("select value from app_state where key glob 'sync.preference-held-pull.v1.*' order by key")
    .all() as { value: string }[]
  expect(held.map(({ value }) => JSON.parse(value))).toEqual(
    JSON.parse(JSON.stringify([[future, sameBatch], [sameEntity]]))
  )
  expect(prefs.get('ui.navbar.position')).toBe(previousNavbar)
  expect(prefs.get('ui.theme_mode')).toBe(ThemeMode.dark)
  expect(sync.getStatus()).toMatchObject({ pendingApplicationCount: 2 })

  await sync._doStop()
  await sync._doInit()
  await vi.waitFor(() => expect(sync.getStatus()).toMatchObject({ state: 'active', pendingApplicationCount: 2 }))
  await prefs.set('ui.navbar.position', previousNavbar === 'left' ? 'top' : 'left')
  await vi.waitFor(() => {
    expect(sync.getStatus()).toMatchObject({ state: 'active', pendingApplicationCount: 2, pendingConfirmationCount: 1 })
  })
  const reads = fetchSync.mock.calls.filter(([url]) => String(url).includes('/v1/changes?')).length
  await vi.waitFor(
    () => {
      expect(
        fetchSync.mock.calls.filter(([url]) => String(url).includes('/v1/changes?')).length
      ).toBeGreaterThanOrEqual(reads + 2)
      expect(sync.getStatus()).toMatchObject({
        state: 'active',
        pendingApplicationCount: 2,
        pendingConfirmationCount: 1
      })
    },
    { timeout: 3500 }
  )
  expect(sent).toEqual([])
}, 15_000)

it('holds schema14 provider metadata and lifecycle pages for reader13 and applies them after upgrade', async () => {
  const normalFetch = fetchSync.getMockImplementation()!
  const spaceKey = Buffer.from(enrollment.spaceKey, 'hex')
  const entityKey = Buffer.from(hkdfSync('sha256', spaceKey, '', 'cherry-sync/v1/entity-id', 32))
  const seal = (
    key: string,
    value: unknown,
    seq: number,
    options: { kind: string; base: number; action?: string; schemaVersion?: number }
  ) => {
    const id = randomUUID()
    const entity = createHmac('sha256', entityKey).update(key).digest('hex')
    const nonce = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', spaceKey, nonce)
    const aad: unknown[] = [1, enrollment.spaceId, id, entity, options.kind, options.base, 1]
    if (options.action) aad.push(options.action)
    if (options.schemaVersion) aad.push({ schemaVersion: options.schemaVersion })
    cipher.setAAD(Buffer.from(JSON.stringify(aad)))
    const ciphertext = Buffer.concat([
      nonce,
      cipher.update(JSON.stringify({ id: key, value })),
      cipher.final(),
      cipher.getAuthTag()
    ]).toString('base64')
    return {
      id,
      entity,
      ciphertext,
      base: options.base,
      keyVersion: 1,
      kind: options.kind,
      ...(options.action ? { action: options.action } : {}),
      ...(options.schemaVersion ? { schemaVersion: options.schemaVersion } : {}),
      seq,
      revision: options.base + 1
    }
  }
  const providerId = randomUUID()
  const providerKey = `provider/${providerId}`
  const initial = seal(providerKey, { name: 'Before schema14' }, 1, { kind: 'user_provider', base: 0 })
  const metadata = seal(providerKey, { name: 'After schema14' }, 2, {
    kind: 'user_provider',
    base: 1,
    schemaVersion: 14
  })
  const lifecycle = seal(providerKey, null, 3, {
    kind: 'user_provider',
    base: 2,
    action: 'delete',
    schemaVersion: 14
  })
  fetchSync.mockImplementation(async (url, init) => {
    const target = new URL(String(url))
    if (target.pathname !== '/v1/changes') return normalFetch(url, init)
    const after = Number(target.searchParams.get('after'))
    if (after === 0)
      return Response.json({ upper: 3, batch: { first: 1, last: 1, checkpoint: 'initial' }, changes: [initial] })
    if (after === 1)
      return Response.json({
        upper: 3,
        batch: { first: 2, last: 2, checkpoint: 'schema14-metadata' },
        changes: [metadata]
      })
    if (after === 2)
      return Response.json({
        upper: 3,
        batch: { first: 3, last: 3, checkpoint: 'schema14-lifecycle' },
        changes: [lifecycle]
      })
    return Response.json({ upper: 3, changes: [] })
  })
  const internal = sync as unknown as { readVersions(): { preferenceVersion: number; modelVersion: number } }
  const readVersions = vi.spyOn(internal, 'readVersions').mockReturnValue({ preferenceVersion: 13, modelVersion: 3 })
  const readState = () => readPreferenceSyncState(db.db, syncState().binding)
  const row = () =>
    db.sqlite.prepare('SELECT name, deleted_at FROM user_provider WHERE provider_id = ?').get(providerId) as
      | { name: string; deleted_at: number | null }
      | undefined

  await sync.connectSelfHosted(enrollment)
  await vi.waitFor(() => expect(syncState().cursor).toBe(3), { timeout: 6000 })
  await vi.waitFor(() => expect(sync.getStatus()).toMatchObject({ state: 'active', pendingApplicationCount: 1 }))
  expect(
    db.sqlite.prepare("select key from app_state where key glob 'sync.preference-held-pull.v1.*'").all()
  ).toHaveLength(2)
  let state = readState()
  expect(state.providers[providerKey]).toBe('linked')
  expect(state.revisions[providerKey]).toBe(1)
  expect(state.providersAtSchema14[providerKey]).toBeUndefined()
  expect(state.deletedProviders[providerKey]).toBeUndefined()
  expect(row()).toEqual({ name: 'Before schema14', deleted_at: null })

  await sync._doStop()
  readVersions.mockRestore()
  await sync._doInit()
  await vi.waitFor(
    () => {
      const upgraded = readState()
      expect(upgraded.revisions[providerKey]).toBe(3)
      expect(upgraded.deletedProviders[providerKey]).toBe(3)
      expect(upgraded.providersAtSchema14[providerKey]).toBe(true)
      expect(sync.getStatus()).not.toHaveProperty('pendingApplicationCount')
    },
    { timeout: 6000 }
  )
  state = readState()
  expect(state.pending).toEqual({})
  expect(row()).toEqual({ name: 'After schema14', deleted_at: expect.any(Number) })
}, 15_000)

it('keeps a frozen endpoint edit through model archival and resumes it after restore is confirmed', async () => {
  const providerId = '452f5632-7f04-42cc-b888-6a69a9dc053f'
  const id = createUniqueModelId(providerId, 'owner/sample')
  const key = `model_setting/${id}/endpoints` as const
  const modelKey = `model/${id}` as const
  const normalFetch = fetchSync.getMockImplementation()!
  type Sent = { id: string; kind: string; base: number; action?: string }
  const history: Array<Sent & { seq: number; revision: number }> = []
  const attempted: Sent[] = []
  let connectedHistory = false
  fetchSync.mockImplementation(async (target, init) => {
    const url = new URL(String(target))
    if (url.pathname === '/v1/capabilities')
      return Response.json({ protocolVersion: 1, modelWriteVersion: 3, preferenceWriteVersion: 16 })
    if (url.pathname === '/v1/changes' && connectedHistory) {
      const after = Number(url.searchParams.get('after'))
      const op = history[after - 2]
      return Response.json({
        upper: 2 + history.length,
        ...(op ? { batch: { first: op.seq, last: op.seq, checkpoint: `archive-${op.seq}` } } : {}),
        changes: op ? [op] : []
      })
    }
    if (url.pathname === '/v1/batches') {
      const [op] = JSON.parse(String(init?.body)).ops as [Sent]
      attempted.push(op)
      if (op.kind === 'preference' && !history.some(({ action }) => action === 'restore')) {
        return Response.json({ error: 'retry after connection recovers' }, { status: 503 })
      }
      history.push({ ...op, seq: history.length + 3, revision: op.base + 1 })
      return Response.json({})
    }
    return normalFetch(target, init)
  })
  expect((await sync.connectSelfHosted(enrollment)).state).toBe('active')
  const { binding: profile } = syncState()
  const state = () => readPreferenceSyncState(db.db, profile)
  await prefs.applyPreferenceSyncPage(profile, 0, 'linked-model', [
    { operationId: 'provider', revision: 1, preference: { key: `provider/${providerId}`, value: { name: 'Shared' } } },
    {
      operationId: 'model',
      revision: 1,
      preference: {
        key: modelKey,
        value: {
          name: 'Example',
          capabilities: [],
          supportsStreaming: true,
          contextWindow: null,
          maxInputTokens: null,
          maxOutputTokens: null
        }
      }
    }
  ])
  connectedHistory = true
  modelService.update(providerId, 'owner/sample', { endpointTypes: ['openai-responses'] })

  await vi.waitFor(() => expect(attempted[0]?.kind).toBe('preference'), { timeout: 5000 })
  modelService.delete(providerId, 'owner/sample')
  await vi.waitFor(() => expect(state().deletedModels[modelKey]).toBe(2), { timeout: 5000 })
  expect(state().deferredBatches[key]?.operationId).toBe(attempted[0].id)
  expect(attempted.map(({ action }) => action)).toEqual([undefined, 'delete'])

  modelService.restore(providerId, 'owner/sample')
  await vi.waitFor(() => expect(state().revisions[key]).toBe(1), { timeout: 5000 })
  expect(attempted.map(({ action }) => action)).toEqual([undefined, 'delete', 'restore', undefined])
  expect(attempted.at(-1)?.id).toBe(attempted[0].id)
  expect(state().deferredBatches[key]).toBeUndefined()
  expect(modelService.findByIdTx(db.db, id)?.endpointTypes).toEqual(['openai-responses'])
}, 20_000)

it('does not send a frozen model setting removed while an official upload awaits authorization', async () => {
  fixtureCloud(officialTarget.accountId)
  const providerId = '452f5632-7f04-42cc-b888-6a69a9dc053f'
  const id = createUniqueModelId(providerId, 'owner/sample')
  const key = `model_setting/${id}/endpoints` as const
  const normalFetch = fetchSync.getMockImplementation()!
  const posted: Array<{ id: string; kind: string; action?: string }> = []
  fetchSync.mockImplementation(async (target, init) => {
    const url = new URL(String(target))
    if (url.pathname === '/v1/capabilities') {
      return Response.json({ protocolVersion: 1, modelWriteVersion: 3, preferenceWriteVersion: 16 })
    }
    if (url.pathname === '/v1/changes') {
      return Response.json({ upper: Number(url.searchParams.get('after') ?? 0), changes: [] })
    }
    if (url.pathname === '/v1/batches') {
      posted.push(...JSON.parse(String(init?.body)).ops)
      return Response.json({})
    }
    return normalFetch(target, init)
  })
  expect((await sync.connectOfficial(officialEnrollment)).state).toBe('active')
  const { binding: profile } = syncState()
  await prefs.applyPreferenceSyncPage(profile, 0, 'linked-cloud-model', [
    { operationId: 'provider', revision: 1, preference: { key: `provider/${providerId}`, value: { name: 'Shared' } } },
    {
      operationId: 'model',
      revision: 1,
      preference: {
        key: `model/${id}`,
        value: {
          name: 'Example',
          capabilities: [],
          supportsStreaming: true,
          contextWindow: null,
          maxInputTokens: null,
          maxOutputTokens: null
        }
      }
    }
  ])
  const { config } = sync as unknown as { config: { access: { get: (signal: AbortSignal) => Promise<string> } } }
  const token = config.access.get.bind(config.access)
  const pausedAtAuthorization = Promise.withResolvers<string>()
  const unblock = Promise.withResolvers<void>()
  vi.spyOn(config.access, 'get').mockImplementation(async (signal) => {
    const frozen = readPreferenceSyncState(db.db, profile).frozen
    if (frozen?.preference.key === key) {
      pausedAtAuthorization.resolve(frozen.operationId)
      await unblock.promise
    }
    return token(signal)
  })
  let canceledId: string | undefined
  try {
    modelService.update(providerId, 'owner/sample', { endpointTypes: ['openai-responses'] })
    await vi.waitFor(() => expect(readPreferenceSyncState(db.db, profile).frozen?.preference.key).toBe(key), {
      timeout: 5000
    })
    canceledId = await pausedAtAuthorization.promise
    modelService.delete(providerId, 'owner/sample')
    modelService.delete(providerId, 'owner/sample', { permanent: true })
    expect(readPreferenceSyncState(db.db, profile).frozen).toBeNull()
  } finally {
    unblock.resolve()
  }
  await vi.waitFor(() => expect(posted.some((op) => op.kind === 'user_model' && op.action === 'delete')).toBe(true), {
    timeout: 5000
  })
  expect(posted.map(({ id }) => id)).not.toContain(canceledId)
})

it('preserves the linked desktop cursor and model drafts while an erasure baseline changes epoch', async () => {
  const providerId = '452f5632-7f04-42cc-b888-6a69a9dc053f'
  const id = createUniqueModelId(providerId, 'owner/sample')
  const key = `model_setting/${id}/endpoints` as const
  const cfg = await sync.connectSelfHosted(enrollment)
  expect(cfg.state).toBe('active')
  const { binding: profile } = syncState()
  const normalFetch = fetchSync.getMockImplementation()!
  const gateReads: Array<{ epoch: string | null; after: string | null; checkpoint: string | null }> = []
  let gate = 'erasure_baseline_pending'
  fetchSync.mockClear().mockImplementation(async (target, init) => {
    const url = new URL(String(target))
    if (url.pathname === '/v1/changes') {
      gateReads.push({
        epoch: new Headers(init?.headers).get('Sync-Epoch'),
        after: url.searchParams.get('after'),
        checkpoint: url.searchParams.get('afterCheckpoint')
      })
      return Response.json(
        { error: gate },
        { status: 409, headers: { 'Sync-Epoch': gate === 'epoch_changed' ? '2' : '1' } }
      )
    }
    return normalFetch(target, init)
  })
  await prefs.applyPreferenceSyncPage(profile, 0, 'published-model', [
    {
      operationId: 'published-provider',
      revision: 1,
      preference: {
        key: `provider/${providerId}`,
        value: { name: 'Existing provider' }
      }
    },
    {
      operationId: 'published-model',
      revision: 1,
      preference: {
        key: `model/${id}`,
        value: {
          name: 'Existing model',
          capabilities: [],
          supportsStreaming: true,
          contextWindow: null,
          maxInputTokens: null,
          maxOutputTokens: null
        }
      }
    }
  ])
  modelService.update(providerId, 'owner/sample', { endpointTypes: ['openai-responses'] })

  const verifyLocalState = () => {
    const state = readPreferenceSyncState(db.db, profile)
    expect(state).toMatchObject({ binding: profile, cursor: 2, checkpoint: 'published-model', frozen: null })
    expect(state.pending[key]?.preference.value).toEqual(['openai-responses'])
    expect(modelService.findByIdTx(db.db, id)).toMatchObject({
      name: 'Existing model',
      endpointTypes: ['openai-responses']
    })
    expect(gateReads.at(-1)).toEqual({ epoch: '1', after: '2', checkpoint: 'published-model' })
    expect(fetchSync.mock.calls.some(([url]) => String(url).endsWith('/v1/batches'))).toBe(false)
  }

  await sync._doStop()
  await sync._doInit()
  await vi.waitFor(
    () => {
      expect(gateReads).not.toHaveLength(0)
      expect(sync.getStatus().state).toBe('unavailable')
    },
    { timeout: 4000 }
  )
  verifyLocalState()

  await sync._doStop()
  gate = 'epoch_changed'
  const opened = gateReads.length
  await sync._doInit()
  await vi.waitFor(
    () => {
      expect(gateReads.length).toBeGreaterThan(opened)
      expect(sync.getStatus().state).toBe('unavailable')
    },
    { timeout: 4000 }
  )
  verifyLocalState()
})

it.each(['verified', 'storage-failure'] as const)(
  'preserves unrelated retained batches across a recovery epoch (%s)',
  async (mode) => {
    const normalFetch = fetchSync.getMockImplementation()!
    const spaceKey = Buffer.from(enrollment.spaceKey, 'hex')
    const entityKey = Buffer.from(hkdfSync('sha256', spaceKey, '', 'cherry-sync/v1/entity-id', 32))
    const seal = (key: string, value: unknown, seq: number, schemaVersion?: number) => {
      const id = randomUUID()
      const entity = createHmac('sha256', entityKey).update(key).digest('hex')
      const nonce = randomBytes(12)
      const cipher = createCipheriv('aes-256-gcm', spaceKey, nonce)
      const aad = [1, enrollment.spaceId, id, entity, 'preference', 0, 1]
      cipher.setAAD(Buffer.from(JSON.stringify(schemaVersion ? [...aad, { schemaVersion }] : aad)))
      const ciphertext = Buffer.concat([
        nonce,
        cipher.update(JSON.stringify({ id: key, value })),
        cipher.final(),
        cipher.getAuthTag()
      ]).toString('base64')
      return { id, entity, ciphertext, base: 0, keyVersion: 1, kind: 'preference', schemaVersion, seq, revision: 1 }
    }
    const erased = seal(
      'model_setting/452f5632-7f04-42cc-b888-6a69a9dc053f::owner/gone/endpoints',
      ['openai-responses'],
      1,
      16
    )
    const keep = seal('ui.navbar.position', 'left', 2)
    const future = seal('app.language', { future: 'zh-CN' }, 3, 17)
    const newFuture = seal('ui.theme_mode', { future: 'dark' }, 3, 17)
    let recover = false
    let requests = 0
    fetchSync.mockImplementation(async (input, init) => {
      const url = new URL(String(input))
      const epoch = new Headers(init?.headers).get('Sync-Epoch')
      if (url.pathname === '/v1/recovery/transition') {
        requests++
        return Response.json(
          {
            spaceId: enrollment.spaceId,
            deviceId: enrollment.deviceId,
            instanceId: enrollment.instanceId,
            keyVersion: 1,
            from: { epoch: 1, after: 3, checkpoint: 'old-tail' },
            to: { epoch: 2, after: 2, checkpoint: 'new-tail' },
            roots: [],
            erasedEntities: [erased.entity]
          },
          { headers: { 'Sync-Epoch': '2' } }
        )
      }
      if (url.pathname === '/v1/sync/binding' && epoch === '2') return Response.json({ ...binding, epoch: 2 })
      if (url.pathname !== '/v1/changes') return normalFetch(input, init)
      if (recover && epoch === '1')
        return Response.json({ error: 'epoch_changed' }, { status: 409, headers: { 'Sync-Epoch': '2' } })
      const after = Number(url.searchParams.get('after'))
      if (after === 0)
        return Response.json({
          upper: 3,
          batch: { first: 1, last: 2, checkpoint: 'old-mixed' },
          changes: [erased, keep]
        })
      if (after === 2 && epoch === '1')
        return Response.json({ upper: 3, batch: { first: 3, last: 3, checkpoint: 'old-tail' }, changes: [future] })
      if (after === 2 && epoch === '2')
        return Response.json({
          upper: 3,
          batch: { first: 3, last: 3, checkpoint: 'after-recovery' },
          changes: [newFuture]
        })
      return Response.json({ upper: 3, changes: [] })
    })
    const internal = sync as unknown as { readVersions(): { preferenceVersion: number; modelVersion: number } }
    vi.spyOn(internal, 'readVersions').mockReturnValue({ preferenceVersion: 15, modelVersion: 3 })
    await sync.connectSelfHosted(enrollment)
    await vi.waitFor(() => expect(syncState().cursor).toBe(3), { timeout: 5000 })
    const profile = syncState().binding
    const old = readPreferenceSyncState(db.db, profile)
    expect(old.heldPullBatches.map(({ first }) => first)).toEqual([1, 3])
    const raw = db.sqlite.prepare(
      "SELECT key,value FROM app_state WHERE key like 'sync.preference-held-pull.v%' ORDER BY key"
    )
    const saved = raw.all()
    await sync._doStop()
    recover = true
    if (mode === 'storage-failure')
      db.sqlite.exec(`CREATE TRIGGER reject_held_cutover BEFORE INSERT ON app_state
        WHEN NEW.key = 'sync.preference-epoch.v1' BEGIN SELECT RAISE(ABORT, 'cannot save recovery epoch'); END;`)
    try {
      await sync._doInit()
      await vi.waitFor(() => expect(requests).toBeGreaterThan(0), { timeout: 4000 })
      if (mode === 'storage-failure') {
        await vi.waitFor(() => expect(sync.getStatus().state).toBe('unavailable'))
        expect(readPreferenceSyncState(db.db, profile)).toMatchObject({ epoch: 1, cursor: 3, checkpoint: 'old-tail' })
        expect(raw.all()).toEqual(saved)
        return
      }
      await vi.waitFor(
        () => {
          expect(readPreferenceSyncState(db.db, profile)).toMatchObject({
            epoch: 2,
            cursor: 3,
            checkpoint: 'after-recovery'
          })
          expect(prefs.get('ui.navbar.position')).toBe('left')
        },
        { timeout: 5000 }
      )
      const rows = raw.all() as { key: string; value: string }[]
      expect(rows.map(({ key }) => key)).toEqual(['sync.preference-held-pull.v1.3', 'sync.preference-held-pull.v2.2.3'])
      expect(rows.map(({ value }) => JSON.parse(value)[0].ciphertext)).toEqual([
        future.ciphertext,
        newFuture.ciphertext
      ])
      expect(sync.getStatus()).toMatchObject({ state: 'active', pendingApplicationCount: 2 })
      await sync._doStop()
      await sync._doInit()
      await vi.waitFor(() => expect(sync.getStatus()).toMatchObject({ state: 'active', pendingApplicationCount: 2 }))
    } finally {
      await sync._doStop()
      db.sqlite.exec('DROP TRIGGER IF EXISTS reject_held_cutover')
    }
  }
)

it.each(['verified', 'wrong-device', 'storage-failure', 'post-commit-error'] as const)(
  'recovers an epoch only with a matching published transition (%s)',
  async (mode) => {
    const providerId = '452f5632-7f04-42cc-b888-6a69a9dc053f'
    const id = createUniqueModelId(providerId, 'owner/removed')
    const modelKey = `model/${id}` as const
    const setting = `model_setting/${id}/endpoints` as const
    const normalFetch = fetchSync.getMockImplementation()!
    expect((await sync.connectSelfHosted(enrollment)).state).toBe('active')
    const profile = syncState().binding
    const from = { epoch: 1, after: 2, checkpoint: 'old-boundary' }
    const to = { epoch: 2, after: 1, checkpoint: 'new-boundary' }
    const entityKey = Buffer.from(
      hkdfSync('sha256', Buffer.from(enrollment.spaceKey, 'hex'), '', 'cherry-sync/v1/entity-id', 32)
    )
    const removed = createHmac('sha256', entityKey).update(modelKey).digest('hex')
    const removedSetting = createHmac('sha256', entityKey).update(setting).digest('hex')
    let requests = 0
    const resumed: URL[] = []
    const uploadEpochs: Array<string | null> = []
    fetchSync.mockImplementation(async (target, init) => {
      const url = new URL(String(target))
      const epoch = new Headers(init?.headers).get('Sync-Epoch')
      if (url.pathname === '/v1/recovery/transition') {
        requests++
        return Response.json(
          {
            spaceId: enrollment.spaceId,
            instanceId: enrollment.instanceId,
            deviceId: mode === 'wrong-device' ? 'other-device' : enrollment.deviceId,
            keyVersion: 1,
            from,
            to,
            erasedEntities: [removed, removedSetting],
            roots: [{ entity: removed, kind: 'user_model', revision: 3 }]
          },
          { headers: { 'Sync-Epoch': '2' } }
        )
      }
      if (url.pathname === '/v1/changes' && epoch === '2') {
        resumed.push(url)
        return Response.json({ upper: to.after, changes: [] })
      }
      if (url.pathname === '/v1/sync/binding' && epoch === '2') return Response.json({ ...binding, epoch: 2 })
      if (url.pathname === '/v1/changes' || url.pathname === '/v1/sync/binding') {
        return Response.json({ error: 'epoch_changed' }, { status: 409, headers: { 'Sync-Epoch': '2' } })
      }
      if (url.pathname === '/v1/batches') uploadEpochs.push(epoch)
      return normalFetch(target, init)
    })
    await prefs.applyPreferenceSyncPage(profile, 0, from.checkpoint, [
      { operationId: 'provider', revision: 1, preference: { key: `provider/${providerId}`, value: { name: 'Kept' } } },
      {
        operationId: 'model',
        revision: 1,
        preference: {
          key: modelKey,
          value: {
            name: 'Removed',
            capabilities: [],
            supportsStreaming: true,
            contextWindow: null,
            maxInputTokens: null,
            maxOutputTokens: null
          }
        }
      }
    ])
    modelService.update(providerId, 'owner/removed', { endpointTypes: ['openai-responses'] })
    await prefs.set('ui.theme_mode', ThemeMode.dark)
    await sync._doStop()
    if (mode === 'wrong-device' || mode === 'storage-failure') {
      if (mode === 'storage-failure') {
        db.sqlite.exec(`CREATE TRIGGER reject_epoch_write BEFORE INSERT ON app_state
          WHEN NEW.key = 'sync.preference-epoch.v1' BEGIN SELECT RAISE(ABORT, 'cannot save recovery epoch'); END;`)
      }
      try {
        await sync._doInit()
        await vi.waitFor(
          () => {
            expect(requests).toBeGreaterThan(0)
            expect(sync.getStatus().state).toBe('unavailable')
          },
          { timeout: 4000 }
        )
        const current = readPreferenceSyncState(db.db, profile)
        expect(current).toMatchObject({ epoch: 1, cursor: from.after, checkpoint: from.checkpoint })
        expect(current.pending[setting]?.preference.value).toEqual(['openai-responses'])
        expect(modelService.findByIdTx(db.db, id)).toMatchObject({ name: 'Removed' })
        expect(uploadEpochs).toEqual([])
      } finally {
        await sync._doStop()
        db.sqlite.exec('DROP TRIGGER IF EXISTS reject_epoch_write')
      }
      return
    }
    if (mode === 'post-commit-error') {
      const apply = prefs.applyPreferenceSyncPage.bind(prefs)
      vi.spyOn(prefs, 'applyPreferenceSyncPage').mockImplementationOnce(async (...args) => {
        await apply(...args)
        throw new Error('test notification failure after recovery committed')
      })
    }
    await sync._doInit()
    await vi.waitFor(() => expect(uploadEpochs).toContain('2'), { timeout: 5000 })
    expect(resumed[0]?.searchParams.get('after')).toBe('1')
    expect(resumed[0]?.searchParams.get('afterCheckpoint')).toBe(to.checkpoint)
    expect(modelService.findByIdTx(db.db, id)).toBeNull()
    expect(readPreferenceSyncState(db.db, profile)).toMatchObject({ epoch: 2, cursor: 1, checkpoint: to.checkpoint })
    expect(readPreferenceSyncState(db.db, profile).pending[setting]).toBeUndefined()
    expect(prefs.get('ui.theme_mode')).toBe(ThemeMode.dark)
    expect(uploadEpochs).not.toContain('1')
    await sync._doStop()
    const previousReads = resumed.length
    await sync._doInit()
    await vi.waitFor(() => expect(resumed.length).toBeGreaterThan(previousReads), { timeout: 4000 })
  }
)

it('records edits while the key store is locked and rejects a different restored profile without sending them', async () => {
  await sync.connectSelfHosted(enrollment)
  const { binding: profile } = syncState()
  await prefs.applyPreferenceSyncPage(profile, 0, 'published', [
    { operationId: 'remote-navigation', revision: 1, preference: { key: 'ui.navbar.position', value: 'left' } }
  ])
  await sync.pauseSelfHosted()
  await sync._doStop()

  const requests = fetchSync.mock.calls.length
  const asyncAvailability = vi.mocked(safeStorage.isAsyncEncryptionAvailable).mockClear().mockResolvedValue(false)
  const availability = vi.mocked(safeStorage.isEncryptionAvailable).mockClear().mockReturnValue(false)
  await sync._doInit()
  await vi.waitFor(() => expect(sync.getStatus()).toEqual({ state: 'unavailable' }))
  await prefs.set('ui.navbar.position', 'top')
  expect(syncState().pending['ui.navbar.position']).toMatchObject({
    baseRevision: 1,
    preference: { value: 'top' }
  })
  expect(sync.getStatus()).toEqual({ state: 'unavailable', pendingConfirmationCount: 1 })
  expect(fetchSync).toHaveBeenCalledTimes(requests)

  await vi.waitFor(() =>
    expect(asyncAvailability.mock.calls.length + availability.mock.calls.length).toBeGreaterThan(0)
  )
  vi.mocked(safeStorage.isAsyncEncryptionAvailable).mockResolvedValue(true)
  vi.mocked(safeStorage.isEncryptionAvailable).mockReturnValue(true)
  vi.mocked(safeStorage.decryptStringAsync).mockResolvedValueOnce({
    result: JSON.stringify({ version: 1, enabled: true, enrollment: { ...enrollment, spaceId: 'other-space' } }),
    shouldReEncrypt: false
  })
  await expect(sync.resumeSelfHosted()).rejects.toThrow('profile binding changed')
  expect(fetchSync).toHaveBeenCalledTimes(requests)
  expect(await sync.resumeSelfHosted()).toMatchObject({ state: 'paused', target: { deviceId: enrollment.deviceId } })
  expect(fetchSync).toHaveBeenCalledTimes(requests)
  expect(prefs.get('ui.navbar.position')).toBe('top')
})

it('keeps linked profile edits local until the original space is explicitly enrolled again', async () => {
  await sync.connectSelfHosted(enrollment)
  await sync._doStop()
  rmSync(credentials)
  const requests = fetchSync.mock.calls.length
  await sync._doInit()
  await vi.waitFor(() => expect(sync.getStatus()).toEqual({ state: 'local' }))
  await prefs.set('ui.theme_mode', ThemeMode.dark)

  expect(sync.getStatus()).toEqual({ state: 'local', pendingConfirmationCount: 1 })
  await expect(sync.connectSelfHosted({ ...enrollment, spaceId: 'other-space' })).rejects.toThrow(
    'profile binding changed'
  )
  expect(fetchSync).toHaveBeenCalledTimes(requests)
  expect(await sync.connectSelfHosted(enrollment)).toMatchObject({ state: 'active', pendingConfirmationCount: 1 })
  expect(prefs.get('ui.theme_mode')).toBe(ThemeMode.dark)
})

it('ends an enrollment that is waiting on the key store without activating it when encryption completes late', async () => {
  const pending = Promise.withResolvers<Buffer>()
  const encrypting = Promise.withResolvers<void>()
  vi.mocked(safeStorage.encryptStringAsync).mockImplementationOnce(() => {
    encrypting.resolve()
    return pending.promise
  })
  await prefs.set('ui.theme_mode', ThemeMode.dark)
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const attempt = sync.connectSelfHosted(enrollment).catch((error: unknown) => error)
  try {
    await encrypting.promise
    await vi.advanceTimersByTimeAsync(30_000)
    await expect(Promise.race([attempt, Promise.resolve('still waiting')])).resolves.toMatchObject({
      code: 'PREFERENCE_SYNC_KEY_STORE_UNAVAILABLE'
    })

    expect(sync.getStatus()).toEqual({ state: 'local' })
    expect(existsSync(credentials)).toBe(false)
    expect(existsSync(recovery)).toBe(false)
    await expect(sync.connectSelfHosted(enrollment)).rejects.toMatchObject({
      code: 'PREFERENCE_SYNC_KEY_STORE_UNAVAILABLE'
    })
    expect(safeStorage.encryptStringAsync).toHaveBeenCalledTimes(1)

    pending.resolve(sealed)
    await vi.advanceTimersByTimeAsync(0)
    expect(sync.getStatus()).toEqual({ state: 'local' })
    expect(existsSync(credentials)).toBe(false)
    expect(prefs.get('ui.theme_mode')).toBe(ThemeMode.dark)
  } finally {
    pending.resolve(sealed)
    await attempt
    vi.useRealTimers()
  }

  expect(await sync.connectSelfHosted(enrollment)).toMatchObject({ state: 'active' })
  expect(readFileSync(credentials)).toEqual(sealed)
  expect(readdirSync(recovery)).toHaveLength(1)
})

it('stops a pending enrollment before the OS credential request completes and discards the result', async () => {
  const encrypting = Promise.withResolvers<void>()
  const late = Promise.withResolvers<Buffer>()
  vi.mocked(safeStorage.encryptStringAsync).mockImplementationOnce(() => {
    encrypting.resolve()
    return late.promise
  })
  await prefs.set('ui.theme_mode', ThemeMode.dark)
  const attempt = sync.connectSelfHosted(enrollment).catch((error: unknown) => error)
  await encrypting.promise

  let stopped = false
  const stopping = sync._doStop().then(() => (stopped = true))
  try {
    await vi.waitFor(() => expect(stopped).toBe(true))
    await expect(attempt).resolves.toMatchObject({ name: 'AbortError' })
    expect(existsSync(credentials)).toBe(false)
    expect(existsSync(recovery)).toBe(false)

    await sync._doInit()
    await expect(sync.connectSelfHosted(enrollment)).rejects.toMatchObject({
      code: 'PREFERENCE_SYNC_KEY_STORE_UNAVAILABLE'
    })
    expect(safeStorage.encryptStringAsync).toHaveBeenCalledTimes(1)

    late.resolve(sealed)
    await new Promise<void>(setImmediate)
    expect(sync.getStatus()).toEqual({ state: 'local' })
    expect(existsSync(credentials)).toBe(false)
    expect(prefs.get('ui.theme_mode')).toBe(ThemeMode.dark)
    expect(await sync.connectSelfHosted(enrollment)).toMatchObject({ state: 'active' })
    expect(readdirSync(recovery)).toHaveLength(1)
  } finally {
    late.resolve(sealed)
    await attempt
    await stopping
  }
})

it('stops while reading protected settings and never restarts a paused connection with a late result', async () => {
  await sync.connectSelfHosted(enrollment)
  await sync.pauseSelfHosted()
  await sync._doStop()
  const requests = fetchSync.mock.calls.length
  const decrypting = Promise.withResolvers<void>()
  const late = Promise.withResolvers<{ result: string; shouldReEncrypt: boolean }>()
  const recovered = { result: JSON.stringify({ version: 1, enabled: false, enrollment }), shouldReEncrypt: false }
  vi.mocked(safeStorage.decryptStringAsync).mockImplementationOnce(() => {
    decrypting.resolve()
    return late.promise
  })
  await sync._doInit()
  await decrypting.promise
  await prefs.set('ui.theme_mode', ThemeMode.dark)

  let stopped = false
  const stopping = sync._doStop().then(() => (stopped = true))
  try {
    await vi.waitFor(() => expect(stopped).toBe(true))
    expect(fetchSync).toHaveBeenCalledTimes(requests)
    expect(syncState().pending['ui.theme_mode']).toMatchObject({ preference: { value: ThemeMode.dark } })
  } finally {
    late.resolve(recovered)
    await stopping
  }

  await sync._doInit()
  await vi.waitFor(() => expect(sync.getStatus()).toMatchObject({ state: 'paused', pendingConfirmationCount: 1 }))
  expect(fetchSync).toHaveBeenCalledTimes(requests)
  expect(readFileSync(credentials)).toEqual(sealed)
})

it('discards a late credential store availability check', async () => {
  vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin')
  const checking = Promise.withResolvers<void>()
  const availability = Promise.withResolvers<boolean>()
  vi.mocked(safeStorage.isAsyncEncryptionAvailable).mockImplementationOnce(() => {
    checking.resolve()
    return availability.promise
  })
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const attempt = sync.connectSelfHosted(enrollment).catch((error: unknown) => error)
  try {
    await checking.promise
    await vi.advanceTimersByTimeAsync(30_000)
    const result = await Promise.race([attempt, Promise.resolve('still waiting')])
    expect(result).toMatchObject({ code: 'PREFERENCE_SYNC_KEY_STORE_UNAVAILABLE' })
    availability.resolve(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(safeStorage.encryptStringAsync).not.toHaveBeenCalled()
    expect(existsSync(credentials)).toBe(false)
    expect(sync.getStatus()).toEqual({ state: 'local' })
  } finally {
    availability.resolve(true)
    await attempt
    vi.useRealTimers()
  }
})
