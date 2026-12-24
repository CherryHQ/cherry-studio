import { tmpdir } from 'node:os'
import path from 'node:path'

import { beforeEach, describe, expect, it, vi } from 'vitest'

const {
  appGetMock,
  appGetPathMock,
  appRelaunchMock,
  cacheCleanupInspectMock,
  cacheCleanupRunMock,
  inspectTargetMock,
  requestDataResetMock,
  requestRelocationMock,
  localStorageInspectOverviewMock,
  localStorageListEnvironmentsMock,
  localStorageCleanSafeMock,
  localStorageRemoveOrphanMock,
  localStorageRemoveRepoMock
} = vi.hoisted(() => ({
  appGetMock: vi.fn(),
  appGetPathMock: vi.fn(),
  appRelaunchMock: vi.fn(),
  cacheCleanupInspectMock: vi.fn(),
  cacheCleanupRunMock: vi.fn(),
  inspectTargetMock: vi.fn(),
  requestDataResetMock: vi.fn(),
  requestRelocationMock: vi.fn(),
  localStorageInspectOverviewMock: vi.fn(),
  localStorageListEnvironmentsMock: vi.fn(),
  localStorageCleanSafeMock: vi.fn(),
  localStorageRemoveOrphanMock: vi.fn(),
  localStorageRemoveRepoMock: vi.fn()
}))

vi.mock('@application', () => ({
  application: {
    get: appGetMock,
    getPath: appGetPathMock,
    relaunch: appRelaunchMock
  }
}))
vi.mock('@main/services/dataReset', () => ({
  requestDataReset: requestDataResetMock
}))
vi.mock('@main/services/userDataRelocation', () => ({
  inspectUserDataRelocationTarget: inspectTargetMock,
  requestUserDataRelocation: requestRelocationMock
}))
vi.mock('@main/services/cacheCleanup', () => ({
  cacheCleanupService: { inspect: cacheCleanupInspectMock, run: cacheCleanupRunMock }
}))
vi.mock('@main/services/localStorage', () => ({
  localStorageService: {
    inspectOverview: localStorageInspectOverviewMock,
    listEnvironments: localStorageListEnvironmentsMock,
    cleanSafeEnvironments: localStorageCleanSafeMock,
    removeOrphanDirectory: localStorageRemoveOrphanMock,
    removeClonedRepo: localStorageRemoveRepoMock
  }
}))
vi.mock('electron', () => ({
  app: { getVersion: () => '1.0.0', isPackaged: true },
  BrowserWindow: { getAllWindows: () => [] },
  webContents: { getAllWebContents: () => [] }
}))

import { app } from 'electron'

import { appRequestSchemas } from '@shared/ipc/schemas/app'

import { appHandlers } from '../app'

const quitService = { acknowledgePrompt: vi.fn(), respondPrompt: vi.fn() }
const appUpdaterService = {
  checkForUpdates: vi.fn(),
  getReleaseHistory: vi.fn(),
  quitAndInstall: vi.fn()
}
const preferenceService = {
  get: vi.fn()
}

beforeEach(() => {
  vi.clearAllMocks()
  ;(app as { isPackaged: boolean }).isPackaged = true
  appGetPathMock.mockReturnValue('/mock/path')
  inspectTargetMock.mockReturnValue({ valid: true, targetEmpty: true })
  appGetMock.mockImplementation((name: string) => {
    if (name === 'RuntimeQuitConfirmationService') return quitService
    if (name === 'AppUpdaterService') return appUpdaterService
    if (name === 'PreferenceService') return preferenceService
    throw new Error(`Unexpected application.get(${name})`)
  })
})

const ctx = { senderId: 'w1' }

describe('appHandlers', () => {
  it.each(['w1', null])('uses the trusted quit prompt sender %s', async (senderId) => {
    const requestId = 'attempt'
    quitService.acknowledgePrompt.mockReturnValue(senderId !== null)
    await expect(appHandlers['app.quit_confirmation.ack']({ requestId }, { senderId })).resolves.toBe(senderId !== null)
    expect(quitService.acknowledgePrompt).toHaveBeenCalledWith(requestId, senderId)
    await appHandlers['app.quit_confirmation.respond']({ requestId, decision: 'quit' }, { senderId })
    expect(quitService.respondPrompt).toHaveBeenCalledWith(requestId, 'quit', senderId)
  })

  it('rejects empty quit IDs and unknown decisions at the IPC boundary', () => {
    expect(appRequestSchemas['app.quit_confirmation.ack'].input.safeParse({ requestId: '' }).success).toBe(false)
    const { input } = appRequestSchemas['app.quit_confirmation.respond']
    expect(input.safeParse({ requestId: '', decision: 'quit' }).success).toBe(false)
    expect(input.safeParse({ requestId: 'attempt', decision: 'yes' }).success).toBe(false)
  })

  it('path.resolve expands a leading tilde to the home directory and returns an absolute path', async () => {
    appGetPathMock.mockReturnValue('/home/tester')

    await expect(appHandlers['app.path.resolve']('~/backups', ctx)).resolves.toBe(path.resolve('/home/tester/backups'))
    await expect(appHandlers['app.path.resolve']('relative/dir', ctx)).resolves.toBe(path.resolve('relative/dir'))
  })

  it('path.is_inside accepts the parent itself and nested paths but not a sibling sharing the prefix', async () => {
    const isInside = (childPath: string) =>
      appHandlers['app.path.is_inside']({ childPath, parentPath: '/data/app' }, ctx)

    await expect(isInside('/data/app/backups')).resolves.toBe(true)
    await expect(isInside('/data/app')).resolves.toBe(true)
    await expect(isInside('/data/app-2/backups')).resolves.toBe(false)
    await expect(isInside('/data')).resolves.toBe(false)
  })

  it('path.has_write_permission tells a writable directory from a missing one', async () => {
    await expect(appHandlers['app.path.has_write_permission'](tmpdir(), ctx)).resolves.toBe(true)
    await expect(
      appHandlers['app.path.has_write_permission'](path.join(tmpdir(), 'cherry-missing-dir', 'nested'), ctx)
    ).resolves.toBe(false)
  })

  it('inspects relocation targets through the domain validation', async () => {
    const result = await appHandlers['app.user_data_relocation.inspect']({ path: '/new/data' }, ctx)

    expect(inspectTargetMock).toHaveBeenCalledWith('/new/data')
    expect(result).toEqual({ valid: true, targetEmpty: true })
  })

  it('delegates relocation requests to the domain in packaged builds', async () => {
    const result = await appHandlers['app.user_data_relocation.request']({ path: '/new/data', copy: true }, ctx)

    expect(requestRelocationMock).toHaveBeenCalledWith('/new/data', true)
    expect(result).toBeUndefined()
  })

  it('rejects relocation requests from unpackaged development runs', async () => {
    ;(app as { isPackaged: boolean }).isPackaged = false

    await expect(
      appHandlers['app.user_data_relocation.request']({ path: '/new/data', copy: true }, ctx)
    ).rejects.toMatchObject({ code: 'USER_DATA_RELOCATION_UNAVAILABLE' })
    expect(requestRelocationMock).not.toHaveBeenCalled()
  })

  it('delegates cache cleanup inspection to the service', async () => {
    const expected = {
      results: [
        {
          group: 'normal_cache' as const,
          size: { bytes: 128, accuracy: 'estimated' as const, completeness: 'complete' as const }
        }
      ]
    }
    cacheCleanupInspectMock.mockResolvedValue(expected)

    const result = await appHandlers['app.cache_cleanup.inspect']({ groups: ['normal_cache'] }, ctx)

    expect(cacheCleanupInspectMock).toHaveBeenCalledWith(['normal_cache'])
    expect(result).toEqual(expected)
  })

  it('delegates cache cleanup execution to the service', async () => {
    const expected = { results: [{ group: 'site_data' as const, status: 'cleared' as const }] }
    cacheCleanupRunMock.mockResolvedValue(expected)

    const result = await appHandlers['app.cache_cleanup.run']({ groups: ['site_data'] }, ctx)

    expect(cacheCleanupRunMock).toHaveBeenCalledWith(['site_data'])
    expect(result).toEqual(expected)
  })

  it('propagates data reset rejections to the caller', async () => {
    requestDataResetMock.mockRejectedValueOnce(new Error('EACCES: permission denied'))

    await expect(appHandlers['app.data_reset.request'](undefined, ctx)).rejects.toThrow('EACCES')
  })

  it('delegates local storage routes to localStorageService', async () => {
    const overview = { totalBytes: 0 }
    localStorageInspectOverviewMock.mockResolvedValueOnce(overview)
    await expect(appHandlers['app.local_storage.inspect_overview'](undefined, ctx)).resolves.toBe(overview)

    const snapshot = { worktreesRoot: '/wt', environments: [], orphanDirectories: [] }
    localStorageListEnvironmentsMock.mockResolvedValueOnce(snapshot)
    await expect(appHandlers['app.local_storage.list_environments'](undefined, ctx)).resolves.toBe(snapshot)

    const cleanResult = { releasedCount: 1, failedCount: 0, freedBytes: 128 }
    localStorageCleanSafeMock.mockResolvedValueOnce(cleanResult)
    await expect(appHandlers['app.local_storage.clean_safe_environments'](undefined, ctx)).resolves.toBe(cleanResult)

    await appHandlers['app.local_storage.remove_orphan_directory']({ path: '/wt/orphan', pluginId: 'builtin.vcs' }, ctx)
    expect(localStorageRemoveOrphanMock).toHaveBeenCalledWith('/wt/orphan', 'builtin.vcs')

    await appHandlers['app.local_storage.remove_cloned_repo']({ path: '/repos/r' }, ctx)
    expect(localStorageRemoveRepoMock).toHaveBeenCalledWith('/repos/r', undefined)
  })
})
