import { beforeEach, describe, expect, it, vi } from 'vitest'

const { nutstoreService } = vi.hoisted(() => ({
  nutstoreService: {
    getNutstoreSSOUrl: vi.fn(),
    decryptToken: vi.fn(),
    getDirectoryContents: vi.fn()
  }
}))
vi.mock('@main/services/nutstore/NutstoreService', () => nutstoreService)

import { nutstoreHandlers } from '../nutstore'

const ctx = { senderId: 'w1' }

beforeEach(() => {
  vi.clearAllMocks()
})

describe('nutstoreHandlers', () => {
  it('get_directory_contents lists the requested path with the WebDAV credential', async () => {
    const entries = [
      { filename: '/backups', basename: 'backups', lastmod: '', size: 0, type: 'directory' as const, etag: null }
    ]
    nutstoreService.getDirectoryContents.mockResolvedValue(entries)

    await expect(
      nutstoreHandlers['nutstore.get_directory_contents']({ token: 'dXNlcjpwYXNz', path: '/cherry-studio' }, ctx)
    ).resolves.toBe(entries)
    expect(nutstoreService.getDirectoryContents).toHaveBeenCalledWith('dXNlcjpwYXNz', '/cherry-studio')
  })

  it('decrypt_token passes the stored token through and keeps null for an undecryptable one', async () => {
    const account = { username: 'user', userid: '1', access_token: 'access' }
    nutstoreService.decryptToken.mockResolvedValueOnce(account).mockResolvedValueOnce(null)

    await expect(nutstoreHandlers['nutstore.decrypt_token']('encrypted', ctx)).resolves.toBe(account)
    await expect(nutstoreHandlers['nutstore.decrypt_token']('garbage', ctx)).resolves.toBeNull()
    expect(nutstoreService.decryptToken.mock.calls).toEqual([['encrypted'], ['garbage']])
  })
})
