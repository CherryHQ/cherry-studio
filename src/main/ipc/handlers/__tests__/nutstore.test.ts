import { beforeEach, describe, expect, it, vi } from 'vitest'

const { nutstoreService } = vi.hoisted(() => ({
  nutstoreService: {
    getNutstoreSSOUrl: vi.fn(),
    decryptToken: vi.fn(),
    getSavedNutstoreAccount: vi.fn(),
    listSavedNutstoreDirectory: vi.fn()
  }
}))
vi.mock('@main/services/nutstore/NutstoreService', () => nutstoreService)

import { nutstoreHandlers } from '../nutstore'

const ctx = { senderId: 'w1' }

beforeEach(() => {
  vi.clearAllMocks()
})

describe('nutstoreHandlers', () => {
  it('get_directory_contents delegates the path to the saved account', async () => {
    const entries = [
      { filename: '/backups', basename: 'backups', lastmod: '', size: 0, type: 'directory' as const, etag: null }
    ]
    nutstoreService.listSavedNutstoreDirectory.mockResolvedValue(entries)

    await expect(nutstoreHandlers['nutstore.get_directory_contents']({ path: '/cherry-studio' }, ctx)).resolves.toBe(
      entries
    )
    expect(nutstoreService.listSavedNutstoreDirectory).toHaveBeenCalledWith('/cherry-studio')
  })

  it('decrypt_token exposes account identity without returning the WebDAV access token', async () => {
    const account = { username: 'user', userid: '1', access_token: 'access' }
    nutstoreService.decryptToken.mockResolvedValueOnce(account).mockResolvedValueOnce(null)

    await expect(nutstoreHandlers['nutstore.decrypt_token']('encrypted', ctx)).resolves.toEqual({
      username: 'user',
      userid: '1'
    })
    await expect(nutstoreHandlers['nutstore.decrypt_token']('garbage', ctx)).resolves.toBeNull()
    expect(nutstoreService.decryptToken.mock.calls).toEqual([['encrypted'], ['garbage']])

    nutstoreService.getSavedNutstoreAccount.mockResolvedValue(account)
    await expect(nutstoreHandlers['nutstore.decrypt_token'](undefined, ctx)).resolves.toEqual({
      username: 'user',
      userid: '1'
    })
  })
})
