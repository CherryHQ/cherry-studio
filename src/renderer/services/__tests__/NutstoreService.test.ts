import { beforeEach, describe, expect, it, vi } from 'vitest'

import { preferenceService } from '@data/PreferenceService'

import { restoreFromNutstore } from '../NutstoreService'

const mocks = vi.hoisted(() => ({
  ipcRequest: vi.fn(),
  restoreFromWebdav: vi.fn()
}))

vi.mock('@renderer/ipc', () => ({
  ipcApi: { request: mocks.ipcRequest }
}))

describe('restoreFromNutstore', () => {
  beforeEach(async () => {
    vi.clearAllMocks()
    await preferenceService.set('data.backup.nutstore.token', 'encrypted-token')
    await preferenceService.set('data.backup.nutstore.path', '/cherry-studio')
    mocks.ipcRequest.mockResolvedValue({ username: 'user', userid: '1', access_token: 'access-token' })
    Object.assign(window.api, {
      backup: { restoreFromWebdav: mocks.restoreFromWebdav }
    })
  })

  it('propagates restore failures to the backup manager UI', async () => {
    const error = new Error('Unsupported backup version')
    mocks.restoreFromWebdav.mockRejectedValue(error)

    await expect(restoreFromNutstore('backup.zip')).rejects.toBe(error)
  })
})
