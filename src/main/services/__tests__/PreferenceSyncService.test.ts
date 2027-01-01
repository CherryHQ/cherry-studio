import { mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'

import { setupTestDatabase } from '@test-helpers/db'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { appStateTable } from '@data/db/schemas/appState'
import { PreferenceService } from '@data/PreferenceService'
import { enqueuePreferenceSync } from '@data/preferenceSyncState'
import { modelService } from '@data/services/ModelService'
import { BaseService } from '@main/core/lifecycle'
import type * as pathConstants from '@main/core/paths/constants'
import type * as platform from '@main/core/platform'
import { ThemeMode } from '@shared/data/preference/preferenceTypes'

import { PreferenceSyncService } from '../PreferenceSyncService'

const { profile } = vi.hoisted(() => ({ profile: { root: undefined as string | undefined } }))

vi.unmock('@main/data/PreferenceService')
vi.mock('@main/core/paths/constants', async (importOriginal) => ({
  ...(await importOriginal<typeof pathConstants>()),
  get DEV_PROFILE_ROOT() {
    return profile.root
  }
}))
vi.mock('@main/core/platform', async (importOriginal) => ({
  ...(await importOriginal<typeof platform>()),
  isDev: true
}))

describe('Preference sync development profile lifecycle', () => {
  const db = setupTestDatabase({ wal: true })
  const fetchSync = vi.fn<typeof fetch>()
  let preferences: PreferenceService
  let sync: PreferenceSyncService

  function snapshot() {
    return db.db
      .select({ value: appStateTable.value })
      .from(appStateTable)
      .where(eq(appStateTable.key, 'sync.preferences.v1'))
      .get()?.value
  }

  beforeEach(async () => {
    BaseService.resetInstances()
    profile.root = dirname(db.sqlite.name)
    vi.stubEnv('CS_DEV_PROFILE_ROOT', profile.root)
    vi.stubEnv('CS_DEV_SYNC_URL', 'http://127.0.0.1:12345')
    vi.stubEnv('CS_DEV_SYNC_TOKEN', 'fixture-token')
    vi.stubEnv('CS_DEV_SYNC_SPACE', 'fixture-space')
    vi.stubEnv('CS_DEV_SYNC_DEVICE', 'fixture-device')
    vi.stubEnv('CS_DEV_SYNC_KEY', '3b'.repeat(32))
    vi.spyOn(application, 'getPath').mockReturnValue(db.sqlite.name)
    fetchSync.mockReset().mockImplementation(async () => Response.json({ upper: 0, changes: [] }))
    vi.stubGlobal('fetch', fetchSync)
    preferences = new PreferenceService()
    MockApplicationUtils.setService('PreferenceService', preferences)
    await preferences._doInit()
    sync = new PreferenceSyncService()
  })

  afterEach(async () => {
    await sync._doStop()
    await preferences._doStop()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
  })

  it('keeps a blank profile root local even when sync connection variables are present', async () => {
    vi.stubEnv('CS_DEV_PROFILE_ROOT', '   ')
    profile.root = undefined
    await sync._doInit()
    await preferences.set('ui.theme_mode', ThemeMode.dark)
    expect(preferences.get('ui.theme_mode')).toBe(ThemeMode.dark)
    expect(snapshot()).toBeUndefined()
    expect(fetchSync).not.toHaveBeenCalled()
  })

  it('keeps writes local when the configured database resolves outside the isolated profile', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'cherry-sync-profile-'))
    try {
      const link = join(directory, 'database')
      symlinkSync(dirname(db.sqlite.name), link, 'junction')
      profile.root = directory
      vi.stubEnv('CS_DEV_PROFILE_ROOT', directory)
      vi.mocked(application.getPath).mockReturnValue(join(link, basename(db.sqlite.name)))

      await sync._doInit()
      await preferences.set('ui.theme_mode', ThemeMode.dark)
      expect(preferences.get('ui.theme_mode')).toBe(ThemeMode.dark)
      expect(snapshot()).toBeUndefined()
      expect(fetchSync).not.toHaveBeenCalled()
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  it('preserves a different binding and its pending changes without interrupting local edits', async () => {
    enqueuePreferenceSync(db.db, 'other-profile-binding', { key: 'ui.theme_mode', value: ThemeMode.light })
    const original = snapshot()

    await sync._doInit()
    await preferences.set('ui.theme_mode', ThemeMode.dark)
    expect(preferences.get('ui.theme_mode')).toBe(ThemeMode.dark)
    expect(snapshot()).toEqual(original)
    expect(fetchSync).not.toHaveBeenCalled()
  })

  it('undoes a partial sync activation and leaves the profile editable', async () => {
    vi.spyOn(modelService, 'bindModelSync').mockImplementationOnce(() => {
      throw new Error('Fixture model capture unavailable')
    })
    await sync._doInit()
    const original = snapshot()

    await preferences.set('ui.theme_mode', ThemeMode.dark)
    expect(preferences.get('ui.theme_mode')).toBe(ThemeMode.dark)
    expect(snapshot()).toEqual(original)
    expect(fetchSync).not.toHaveBeenCalled()

    await sync._doStop()
    await sync._doInit()
    expect(fetchSync).toHaveBeenCalledTimes(1)
  })

  it('detaches local writes while a stopped request settles and resumes the same binding on restart', async () => {
    const pending = Promise.withResolvers<Response>()
    fetchSync.mockImplementationOnce(() => pending.promise)
    await sync._doInit()
    const original = snapshot()
    expect(original).toMatchObject({ cursor: 0, pending: {} })
    const stopped = vi.fn()
    const stopping = sync._doStop().then(stopped)
    try {
      expect(fetchSync.mock.calls[0][1]?.signal?.aborted).toBe(true)
      await preferences.set('ui.theme_mode', ThemeMode.dark)
      expect(snapshot()).toEqual(original)
      expect(stopped).not.toHaveBeenCalled()
    } finally {
      pending.resolve(Response.json({ upper: 0, changes: [] }))
      await stopping
    }
    expect(fetchSync).toHaveBeenCalledTimes(1)

    await sync._doInit()
    expect(fetchSync).toHaveBeenCalledTimes(2)
    await preferences.set('ui.theme_mode', ThemeMode.light)
    expect(snapshot()).toMatchObject({
      pending: { 'ui.theme_mode': { preference: { key: 'ui.theme_mode', value: ThemeMode.light } } }
    })
  })

  it('decodes schema14 lifecycle actions and schema14 provider/model metadata', () => {
    const internal = sync as unknown as {
      decode(
        op: Record<string, unknown>,
        payload: { id: string; value: unknown }
      ): { preference: Record<string, unknown>; operationId: string; revision: number; schemaVersion?: number }
    }
    const providerId = '30000000-0000-4000-8000-000000000001'
    const providerKey = `provider/${providerId}`
    const modelKey = `model/${providerId}::schema14-model`

    expect(
      internal.decode(
        { id: 'provider-delete', kind: 'user_provider', base: 1, revision: 2, schemaVersion: 14, action: 'delete' },
        { id: providerKey, value: null }
      )
    ).toEqual({
      preference: { key: providerKey, value: null, action: 'delete' },
      operationId: 'provider-delete',
      revision: 2,
      schemaVersion: 14
    })
    expect(
      internal.decode(
        { id: 'model-restore', kind: 'user_model', base: 2, revision: 3, schemaVersion: 14, action: 'restore' },
        { id: modelKey, value: null }
      )
    ).toEqual({
      preference: { key: modelKey, value: null, action: 'restore', restoreRevision: 2 },
      operationId: 'model-restore',
      revision: 3,
      schemaVersion: 14
    })
    expect(
      internal.decode(
        { id: 'provider-metadata', kind: 'user_provider', base: 3, revision: 4, schemaVersion: 14 },
        { id: providerKey, value: { name: 'Bound after restore' } }
      )
    ).toEqual({
      preference: { key: providerKey, value: { name: 'Bound after restore' } },
      operationId: 'provider-metadata',
      revision: 4,
      schemaVersion: 14
    })
    const modelValue = {
      name: 'Schema14 model',
      capabilities: [],
      supportsStreaming: true,
      contextWindow: null,
      maxInputTokens: null,
      maxOutputTokens: null
    }
    expect(
      internal.decode(
        { id: 'model-metadata', kind: 'user_model', base: 3, revision: 4, schemaVersion: 14 },
        { id: modelKey, value: modelValue }
      )
    ).toEqual({
      preference: { key: modelKey, value: modelValue },
      operationId: 'model-metadata',
      revision: 4,
      schemaVersion: 14
    })
  })

  it('rejects schema14 lifecycle and metadata operations for a reader13 profile', () => {
    const internal = sync as unknown as {
      canReadOperation(op: Record<string, unknown>): boolean
      readVersions(): { preferenceVersion: number; modelVersion: number }
    }
    const readVersions = vi.spyOn(internal, 'readVersions').mockReturnValue({ preferenceVersion: 13, modelVersion: 3 })
    const providerMetadata = { kind: 'user_provider', schemaVersion: 14 }
    const providerLifecycle = { kind: 'user_provider', schemaVersion: 14, action: 'delete' }
    const modelMetadata = { kind: 'user_model', schemaVersion: 14 }
    const modelLifecycle = { kind: 'user_model', schemaVersion: 14, action: 'delete' }

    expect(internal.canReadOperation(providerMetadata)).toBe(false)
    expect(internal.canReadOperation(providerLifecycle)).toBe(false)
    expect(internal.canReadOperation(modelMetadata)).toBe(false)
    expect(internal.canReadOperation(modelLifecycle)).toBe(false)
    expect(internal.canReadOperation({ kind: 'user_provider', schemaVersion: 1 })).toBe(true)
    expect(internal.canReadOperation({ kind: 'user_model', schemaVersion: 2 })).toBe(true)
    expect(internal.canReadOperation({ kind: 'user_model', schemaVersion: 4 })).toBe(false)

    readVersions.mockReturnValue({ preferenceVersion: 14, modelVersion: 3 })
    expect(internal.canReadOperation(providerMetadata)).toBe(true)
    expect(internal.canReadOperation(providerLifecycle)).toBe(true)
    expect(internal.canReadOperation(modelMetadata)).toBe(true)
    expect(internal.canReadOperation(modelLifecycle)).toBe(true)
    expect(internal.canReadOperation({ kind: 'user_provider', schemaVersion: 1 })).toBe(true)
  })

  it('writes schema14 metadata after a provider or model entity has received schema14', () => {
    const internal = sync as unknown as {
      preferenceWriteVersion(state: Record<string, unknown>, record: Record<string, unknown>): number
    }
    const providerKey = 'provider/30000000-0000-4000-8000-000000000003'
    const modelKey = 'model/30000000-0000-4000-8000-000000000003::schema14-model'
    const state: Record<string, unknown> = {
      providersAtSchema14: { [providerKey]: true },
      modelsAtSchema14: { [modelKey]: true },
      defaultsAtSchema8: {},
      translateSelectionsAtSchema10: {}
    }
    expect(internal.preferenceWriteVersion(state, { key: providerKey, value: { name: 'Updated' } })).toBe(14)
    expect(
      internal.preferenceWriteVersion(state, {
        key: modelKey,
        value: {
          name: 'Updated',
          capabilities: [],
          supportsStreaming: true,
          contextWindow: null,
          maxInputTokens: null,
          maxOutputTokens: null
        }
      })
    ).toBe(14)
    expect(
      internal.preferenceWriteVersion(state, {
        key: 'provider/30000000-0000-4000-8000-000000000004',
        value: { name: 'Untouched' }
      })
    ).not.toBe(14)
  })
})
