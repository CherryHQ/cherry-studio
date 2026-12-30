import { toNamespacedPath } from 'node:path'

import { expect, it, vi } from 'vitest'

const move = vi.hoisted(() => vi.fn())
vi.mock('koffi', () => ({ default: { load: () => ({ func: () => ({ async: move }) }) } }))

it('waits for Windows write-through and rejects a failed replacement', async () => {
  const platform = vi.spyOn(process, 'platform', 'get').mockReturnValue('win32')
  try {
    const { moveIdentityFile } = await import('../identityFiles')
    const from = 'C:\\用户\\remote-identity.reset.tmp'
    const to = 'C:\\用户\\remote-identity.reset'
    move.mockImplementation((_from, _to, flags, done) => done(null, flags === 0x9 ? 1 : 0))
    await expect(moveIdentityFile(from, to)).resolves.toBeUndefined()
    expect(move).toHaveBeenCalledWith(toNamespacedPath(from), toNamespacedPath(to), 0x9, expect.any(Function))
    move.mockImplementationOnce((_from, _to, _flags, done) => done(null, 0))
    await expect(moveIdentityFile(from, to)).rejects.toThrow(/durably publish/)
  } finally {
    platform.mockRestore()
  }
})
