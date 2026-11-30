import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { ipcApi } from '@renderer/ipc'
import { backup } from '@renderer/services/BackupService'

import { createDefaultBackupFileName } from '../backupFileName'

vi.mock('@renderer/ipc', () => ({
  ipcApi: { request: vi.fn() }
}))

describe('manual backup filenames', () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('starts independent device metadata reads concurrently', async () => {
    let resolveDeviceType!: (value: string) => void
    let resolveHostname!: (value: string) => void
    const deviceType = new Promise<string>((resolve) => {
      resolveDeviceType = resolve
    })
    const hostname = new Promise<string>((resolve) => {
      resolveHostname = resolve
    })

    vi.mocked(ipcApi.request).mockReturnValue(deviceType as never)
    vi.stubGlobal('window', {
      ...window,
      api: {
        ...window.api,
        system: { ...window.api.system, getHostname: vi.fn(() => hostname) }
      }
    })

    const fileName = createDefaultBackupFileName()

    expect(ipcApi.request).toHaveBeenCalledWith('system.get_device_type')
    expect(window.api.system.getHostname).toHaveBeenCalledOnce()

    resolveHostname('macbook')
    resolveDeviceType('desktop')

    await expect(fileName).resolves.toMatch(/^cherry-studio\.\d{17}\.macbook\.desktop\.zip$/)
  })

  it('keeps full and slim folder backups started in the same minute distinct', async () => {
    const writeBackup = vi.fn()
    vi.stubGlobal('api', { file: { selectFolder: async () => '/backups' }, backup: { backup: writeBackup } })
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date(2026, 0, 2, 10, 30, 5, 100))
    await backup(false)
    vi.setSystemTime(new Date(2026, 0, 2, 10, 30, 25, 200))
    await backup(true)

    expect(writeBackup.mock.calls).toEqual([
      ['cherry-studio.20260102103005100.zip', '/backups', false],
      ['cherry-studio.20260102103025200.zip', '/backups', true]
    ])
  })
})
