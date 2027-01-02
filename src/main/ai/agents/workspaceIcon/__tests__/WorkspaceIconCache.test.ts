import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, readdir, realpath, rm, symlink, unlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import sharp from 'sharp'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { isWin } from '@main/core/platform'
import * as files from '@main/utils/file'

import { type CachedIcon, WorkspaceIconCache } from '../WorkspaceIconCache'
import { workspaceIconDecoderService } from '../WorkspaceIconDecoderService'
import { workspaceIconVolumeService } from '../WorkspaceIconVolumeService'

const id = 'private-workspace'
const signal = new AbortController().signal
const timestamps = { identity: '12:34:56', discoveredAt: 100, checkedAt: 200 }
const job = { signal, isCurrent: () => true, verify: async () => true }

function cacheAt(directory: string) {
  return new WorkspaceIconCache((name = '') => join(directory, name))
}

function webp() {
  return sharp({ create: { width: 32, height: 16, channels: 4, background: '#79834580' } })
    .webp({ lossless: true })
    .toBuffer()
}

describe('WorkspaceIconCache', () => {
  let sandbox: string
  let directory: string
  let cache: WorkspaceIconCache
  let icon: Extract<CachedIcon, { status: 'found' }>
  const restore = () => cacheAt(directory).get(id, icon.identity, signal)

  beforeEach(async () => {
    sandbox = await realpath(await mkdtemp(join(tmpdir(), 'cherry-icon-cache-')))
    directory = join(sandbox, 'icons')
    cache = cacheAt(directory)
    icon = {
      ...timestamps,
      status: 'found',
      path: 'public/logo.png',
      fingerprint: '1:2:3:4:5:6',
      thumbnail: await webp()
    }
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    await rm(sandbox, { recursive: true, force: true })
  })

  it('creates cache parents on demand and restores private artwork only for the same root', async () => {
    directory = join(sandbox, 'Cache', 'WorkspaceIcons')
    cache = cacheAt(directory)
    expect(await cache.get(id, icon.identity, signal)).toBeUndefined()
    await cache.remove(id)
    await cache.put(id, icon, { ...job, isCurrent: () => false })
    expect(await readdir(sandbox)).toEqual([])
    await cache.put(id, icon, job)
    expect(await restore()).toEqual(icon)
    const [name] = await readdir(directory)
    expect(name).not.toContain(id)
    const bytes = await readFile(join(directory, name))
    expect(bytes.includes(id)).toBe(false)
    expect(await cacheAt(directory).get(id, 'different-root', signal)).toBeUndefined()
    expect(await restore()).toBeUndefined()
  })

  it('strips disk metadata on restore and isolates thumbnail bytes between viewers', async () => {
    const thumbnail = await sharp(icon.thumbnail)
      .withExif({ IFD0: { Artist: 'private' } })
      .webp()
      .toBuffer()
    await cache.put(id, { ...icon, thumbnail }, job)
    cache = cacheAt(directory)
    const first = await cache.get(id, icon.identity, signal)
    if (first?.status !== 'found') throw new Error('Expected a valid thumbnail')
    expect((await sharp(first.thumbnail).metadata()).exif).toBeUndefined()
    const expected = Buffer.from(first.thumbnail)
    first.thumbnail.fill(0)
    expect(cache.peek(id, icon.identity)).toEqual({ ...icon, thumbnail: expected })
    expect(cache.peek(id, 'different-root')).toBeUndefined()
  })

  it('discards incompatible policies, unsafe paths and damaged WebP instead of serving disk bytes', async () => {
    await cache.put(id, icon, job)
    const file = join(directory, (await readdir(directory))[0])
    const saved = await readFile(file)
    const line = saved.subarray(0, saved.indexOf(10) + 1)
    const header = JSON.parse(line.toString())
    const wrongVersion = Buffer.from(JSON.stringify({ ...header, version: header.version + 1 }) + '\n')
    const cases = [
      Buffer.concat([wrongVersion, icon.thumbnail]),
      ...['../logo.png', 'C:/outside.png', '.git/icon.png', 'app.asar/icon.png'].map((path) =>
        Buffer.concat([Buffer.from(line.toString().replace(icon.path, path)), icon.thumbnail])
      ),
      saved.subarray(0, -8),
      Buffer.alloc(64 * 1024 + 1)
    ]
    for (const bytes of cases) {
      await writeFile(file, bytes)
      expect(await restore()).toBeUndefined()
      expect(await readdir(directory)).toEqual([])
    }
  })

  it('keeps the last committed winner if a fingerprint recheck expires during the atomic write', async () => {
    await cache.put(id, icon, job)
    let active = true
    await cache.put(
      id,
      { ...icon, checkedAt: 300 },
      {
        signal,
        isCurrent: () => active,
        verify: async () => {
          active = false
          return true
        }
      }
    )
    expect(cache.peek(id, icon.identity)).toEqual(icon)
    expect(await restore()).toEqual(icon)
    expect(await readdir(directory)).toHaveLength(1)
  })

  it('orders reads and removal behind a pending replacement so deletion cannot be undone', async () => {
    await cache.put(id, icon, job)
    await cache.retire(id, job)
    const started = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    const empty = { ...timestamps, status: 'missing' } as const
    const replace = cache.put(id, empty, {
      ...job,
      verify: async () => {
        started.resolve()
        await resume.promise
        return true
      }
    })
    await started.promise
    expect(cache.peek(id, icon.identity)).toEqual(icon)
    const read = cache.get(id, icon.identity, signal)
    const remove = cache.remove(id)
    resume.resolve()
    await Promise.all([replace, remove])
    expect(await read).toEqual(empty)
    expect(cache.peek(id, icon.identity)).toBeUndefined()
    expect(await restore()).toBeUndefined()
  })

  it.each(['ambiguous', 'missing'] as const)(
    'never restores an old winner after %s and failed writes',
    async (status) => {
      await cache.put(id, icon, job)
      await cache.retire(id, job)
      const result = { ...timestamps, status }
      vi.spyOn(files, 'prepareAtomicWrite').mockRejectedValueOnce(new Error('read only'))
      await cache.put(id, result, job)
      expect(cache.peek(id, icon.identity)).toEqual(result)
      expect(await restore()).toBeUndefined()
    }
  )

  it('disqualifies the old winner even when saving a tie times out before the write starts', async () => {
    await cache.put(id, icon, job)
    await cache.retire(id, job)
    const gate = Promise.withResolvers<boolean>()
    const blocked = cache.put('other', icon, { ...job, verify: () => gate.promise })
    let active = true
    const pending = cache.put(id, { ...timestamps, status: 'ambiguous' }, { ...job, isCurrent: () => active })
    const duringSave = cache.peek(id, icon.identity)
    active = false
    gate.resolve(true)
    await Promise.all([blocked, pending])

    expect(duringSave).toBeUndefined()
    expect(await cache.get(id, icon.identity, signal)).toBeUndefined()
    expect(await restore()).toBeUndefined()
  })

  it.each(['loaded', 'unreadable'])('blocks a rescan until a locked %s record can be retired', async (state) => {
    await cache.put(id, icon, job)
    const locked = vi.spyOn(files, 'remove').mockRejectedValue(new Error('locked'))
    if (state === 'unreadable') {
      cache = cacheAt(directory)
      vi.spyOn(files, 'openReadableFileSnapshot').mockRejectedValueOnce(new Error('unreadable'))
      expect(await cache.get(id, icon.identity, signal)).toBeUndefined()
    }
    await expect(cache.retire(id, job)).rejects.toThrow()
    expect(await restore()).toEqual(icon)
    locked.mockRestore()
    await cache.retire(id, job)
    expect(await restore()).toBeUndefined()
  })

  function cancelDuringDirectoryCheck() {
    const controller = new AbortController()
    const resolve = files.realpath
    vi.spyOn(files, 'realpath').mockImplementationOnce(async (file) => {
      const result = await resolve(file)
      controller.abort()
      return result
    })
    return { ...job, signal: controller.signal, isCurrent: () => !controller.signal.aborted }
  }

  it('does not decode or discard the winner when the cold read expires', async () => {
    await cache.put(id, icon, job)
    const cold = cacheAt(directory)
    const controller = new AbortController()
    const open = files.openReadableFileSnapshot
    vi.spyOn(files, 'openReadableFileSnapshot').mockImplementationOnce(async (file) => {
      const snapshot = await open(file)
      controller.abort()
      return snapshot
    })
    const decode = vi.spyOn(workspaceIconDecoderService, 'decodeIcon')
    await expect(cold.get(id, icon.identity, controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
    expect(decode).not.toHaveBeenCalled()
    expect(await cold.get(id, icon.identity, signal)).toEqual(icon)
  })

  it('leaves the durable winner intact when retirement is cancelled', async () => {
    await cache.put(id, icon, job)
    await expect(cache.retire(id, cancelDuringDirectoryCheck())).rejects.toMatchObject({ name: 'AbortError' })
    expect(await restore()).toEqual(icon)
  })

  it('does not create a cache directory after cancellation during parent verification', async () => {
    await cache.get(id, icon.identity, signal)
    const interruptedJob = cancelDuringDirectoryCheck()
    await cache.put(id, icon, interruptedJob)
    expect(interruptedJob.signal.aborted).toBe(true)
    expect(await readdir(sandbox)).toEqual([])
    expect(cache.peek(id, icon.identity)).toBeUndefined()
  })

  async function fillCache(record: Buffer) {
    const count = (await readdir(directory)).length
    await Promise.all(
      Array.from({ length: 512 - count }, (_, i) =>
        writeFile(join(directory, i.toString(16).padStart(64, '0') + '.icon'), record)
      )
    )
  }

  it('keeps disk entries bounded while the least recently used file is locked, then retries', async () => {
    await cache.put(id, icon, job)
    const [first] = await readdir(directory)
    const record = await readFile(join(directory, first))
    await utimes(join(directory, first), 1, 1)
    await fillCache(record)
    const full = cacheAt(directory)
    const locked = vi.spyOn(files, 'remove').mockRejectedValue(new Error('locked'))
    await full.remove(id)
    const writes = await Promise.allSettled(['first', 'second'].map((key) => full.put(key, icon, job)))
    expect(await readdir(directory)).toHaveLength(512)
    expect(writes.map((write) => write.status)).toEqual(['rejected', 'rejected'])
    locked.mockRestore()
    await full.put('retry', icon, job)
    expect(await readdir(directory)).toHaveLength(512)
    const restored = cacheAt(directory)
    expect(await restored.get(id, icon.identity, signal)).toBeUndefined()
    expect(await restored.get('retry', icon.identity, signal)).toEqual(icon)
  })

  it('rejects an invalid source or oversized thumbnail without advancing the last winner', async () => {
    await cache.put(id, icon, job)
    await expect(cache.put(id, { ...icon, path: '../outside.png' }, job)).rejects.toThrow()
    await expect(cache.put(id, { ...icon, thumbnail: Buffer.alloc(32 * 1024 + 1) }, job)).rejects.toThrow()
    expect(await cache.get(id, icon.identity, signal)).toEqual(icon)
    expect(await restore()).toEqual(icon)
  })

  it.each([false, true])('checks authority after preparing a write (read only = %s)', async (readOnly) => {
    const prepare = files.prepareAtomicWrite
    let allowed = true
    vi.spyOn(files, 'prepareAtomicWrite').mockImplementationOnce(async (...args) => {
      allowed = false
      if (readOnly) throw new Error('read only')
      return prepare(...args)
    })

    await expect(cache.put(id, icon, { ...job, verify: async () => allowed })).rejects.toThrow()
    expect(await cache.get(id, icon.identity, signal)).toBeUndefined()
    expect(await restore()).toBeUndefined()
  })

  it('checks authority again before falling back to memory after a failed rename', async () => {
    const prepare = files.prepareAtomicWrite
    let allowed = true
    vi.spyOn(files, 'prepareAtomicWrite').mockImplementationOnce(async (...args) => {
      const staged = await prepare(...args)
      vi.spyOn(staged, 'commit').mockImplementation(async () => {
        allowed = false
        throw new Error('locked')
      })
      return staged
    })
    await expect(cache.put(id, icon, { ...job, verify: async () => allowed })).rejects.toThrow()
    expect(cache.peek(id, icon.identity)).toBeUndefined()
    expect(await restore()).toBeUndefined()
  })

  it('removes a result revoked before the filesystem confirms the rename', async () => {
    const prepare = files.prepareAtomicWrite
    let active = true
    vi.spyOn(files, 'prepareAtomicWrite').mockImplementationOnce(async (...args) => {
      const staged = await prepare(...args)
      const commit = staged.commit.bind(staged)
      vi.spyOn(staged, 'commit').mockImplementation(async () => {
        const written = await commit()
        active = false
        return written
      })
      return staged
    })
    await cache.put(id, icon, { ...job, isCurrent: () => active })
    expect(await cache.get(id, icon.identity, signal)).toBeUndefined()
    expect(await restore()).toBeUndefined()
  })

  it('retries cancelled recovery, reclaims interrupted writes and preserves recently used records', async () => {
    const missing = { ...timestamps, status: 'missing' } as const
    await cache.put('oldest', missing, job)
    const [first] = await readdir(directory)
    await cache.put('second', missing, job)
    const second = (await readdir(directory)).find((name) => name !== first)!
    await cache.put('recent', missing, job)
    const record = await readFile(join(directory, first))
    await fillCache(record)
    const stale = join(directory, 'a'.repeat(64) + '.icon')
    await writeFile(stale, record)
    await utimes(stale, 1, 1)
    await utimes(join(directory, first), 2, 2)
    await utimes(join(directory, second), 3, 3)
    const interrupted = first + '.tmp-' + randomUUID()
    await writeFile(join(directory, interrupted), record)
    await writeFile(join(directory, 'b'.repeat(64) + '.icon'), Buffer.alloc(65 * 1024))
    // A hot view of the oldest project should spare it from eviction after restart.
    cache.peek('oldest', icon.identity)
    await cache.get('barrier', icon.identity, signal)
    const restarted = cacheAt(directory)
    await expect(restarted.get('new', icon.identity, cancelDuringDirectoryCheck().signal)).rejects.toMatchObject({
      name: 'AbortError'
    })
    expect(await readdir(directory)).toContain(interrupted)
    expect(await restarted.get('new', icon.identity, signal)).toBeUndefined()
    expect(await readdir(directory)).toHaveLength(512)
    await restarted.put('new', missing, job)
    expect(await restarted.get('second', icon.identity, signal)).toBeUndefined()
    expect(await restarted.get('oldest', icon.identity, signal)).toEqual(missing)
    expect(await readdir(directory)).toHaveLength(512)
  })

  it('avoids recovery, writes and cleanup on a volume that is no longer local', async () => {
    await cache.put(id, icon, job)
    const [name] = await readdir(directory)
    const original = await readFile(join(directory, name))
    vi.spyOn(workspaceIconVolumeService, 'inspect').mockResolvedValue(null)
    const resolve = vi.spyOn(files, 'realpath')
    const open = vi.spyOn(files, 'openReadableFileSnapshot')
    const write = vi.spyOn(files, 'prepareAtomicWrite')
    const remove = vi.spyOn(files, 'remove')
    const cold = cacheAt(directory)
    expect(await cold.get(id, icon.identity, signal)).toBeUndefined()
    await cold.put('other', icon, job)
    await cache.put(id, { ...timestamps, status: 'missing' }, job)
    await cache.remove(id)
    expect(resolve).not.toHaveBeenCalled()
    expect(open).not.toHaveBeenCalled()
    expect(write).not.toHaveBeenCalled()
    expect(remove).not.toHaveBeenCalled()
    expect(await readdir(directory)).toEqual([name])
    expect(await readFile(join(directory, name))).toEqual(original)
  })

  it('never follows an aliased cache directory or redirected record when reading or replacing it', async () => {
    const outside = join(sandbox, 'project')
    await cacheAt(outside).put(id, icon, job)
    const [name] = await readdir(outside)
    const external = join(outside, name)
    const original = await readFile(external)
    await symlink(outside, directory, isWin ? 'junction' : 'dir')
    expect(await cache.get(id, icon.identity, signal)).toBeUndefined()
    await cache.put(id, { ...timestamps, status: 'ambiguous' }, job)
    await cache.remove(id)
    await cacheAt(join(directory, 'linked-child')).put(id, icon, job)
    expect(await readdir(outside)).toEqual([name])
    expect(await readFile(external)).toEqual(original)

    const local = join(sandbox, 'local')
    const safe = cacheAt(local)
    await safe.put(id, icon, job)
    const redirected = join(local, name)
    await unlink(redirected)
    await symlink(external, redirected, 'file')
    await safe.put(id, { ...timestamps, status: 'missing' }, job)
    expect(await readFile(external)).toEqual(original)
  })
})
