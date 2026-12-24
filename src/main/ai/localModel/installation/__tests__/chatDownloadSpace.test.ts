import { expect, it, vi } from 'vitest'

const { disks } = vi.hoisted(() => ({ disks: new Map<string, { dev: number; free: number }>() }))
vi.mock('node:fs/promises', () => ({
  mkdir: async () => undefined,
  stat: async (dir: string) => ({ dev: disks.get(dir)!.dev }),
  statfs: async (dir: string) => ({ bavail: disks.get(dir)!.free, bsize: 1 })
}))

import { assertChatDownloadSpace } from '../chatDownloadSpace'

it('checks peak use while staging and after archives have been discarded on a shared volume', async () => {
  const size = { weights: 100, archives: 160, extracted: 50 }
  for (const dir of ['models', 'runtime']) disks.set(dir, { dev: 1, free: 209 })
  await expect(assertChatDownloadSpace(size, 'models', 'runtime')).rejects.toMatchObject({ code: 'ENOSPC' })
  for (const dir of ['models', 'runtime']) disks.set(dir, { dev: 1, free: 210 })
  await expect(assertChatDownloadSpace(size, 'models', 'runtime')).resolves.toBeUndefined()
})

it('checks the model volume independently when the runtime lives on another drive', async () => {
  disks.set('models', { dev: 1, free: 90 })
  disks.set('runtime', { dev: 2, free: 1000 })
  await expect(
    assertChatDownloadSpace({ weights: 100, archives: 20, extracted: 40 }, 'models', 'runtime')
  ).rejects.toMatchObject({ code: 'ENOSPC' })
})

it('still checks extraction on the runtime volume when every archive chunk is present', async () => {
  disks.set('models', { dev: 1, free: 1000 })
  disks.set('runtime', { dev: 2, free: 39 })
  await expect(
    assertChatDownloadSpace({ weights: 0, archives: 0, extracted: 40 }, 'models', 'runtime')
  ).rejects.toMatchObject({ code: 'ENOSPC' })
})
