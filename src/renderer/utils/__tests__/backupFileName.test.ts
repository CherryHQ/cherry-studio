import { beforeEach, describe, expect, it, vi } from 'vitest'

import { ipcApi } from '@renderer/ipc'

import { createDefaultBackupFileName } from '../backupFileName'

vi.mock('@renderer/ipc', () => ({
  ipcApi: { request: vi.fn() }
}))

describe('createDefaultBackupFileName', () => {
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

    vi.mocked(ipcApi.request).mockImplementation(((route: string) =>
      route === 'system.get_hostname' ? hostname : deviceType) as never)

    const fileName = createDefaultBackupFileName()

    expect(ipcApi.request).toHaveBeenCalledWith('system.get_device_type')
    expect(ipcApi.request).toHaveBeenCalledWith('system.get_hostname')

    resolveHostname('macbook')
    resolveDeviceType('desktop')

    await expect(fileName).resolves.toMatch(/^cherry-studio\.\d{14}\.macbook\.desktop\.zip$/)
  })
})
