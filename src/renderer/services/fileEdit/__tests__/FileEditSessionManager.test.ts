import { createHash } from 'node:crypto'

import { mockFileObservationService } from '@test-mocks/renderer/FileObservationService'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { ipcApi } from '@renderer/ipc'
import { ContentHashSchema } from '@shared/data/types/file'
import { fileErrorCodes } from '@shared/ipc/errors/file'
import { IpcError } from '@shared/ipc/errors/IpcError'
import { FILE_EDIT_MAX_SIZE_BYTES, fileEditRequestSchemas, type FileEditRead } from '@shared/ipc/schemas/fileEdit'
import { AbsoluteFilePathSchema } from '@shared/types/file'

import { FileEditSessionManager } from '../FileEditSessionManager'

vi.mock('@renderer/ipc', () => ({ ipcApi: { request: vi.fn(), on: vi.fn(() => () => {}) } }))
const path = AbsoluteFilePathSchema.parse('/notes/A.md')
const handle = { kind: 'path', path } as const
const hash = (value: string) => ContentHashSchema.parse(`sha256:${createHash('sha256').update(value).digest('hex')}`)
let disk: FileEditRead
let manager: FileEditSessionManager
let writes: string[]
let failWrite: boolean
let holdWrite: Promise<void> | undefined

beforeEach(() => {
  vi.useFakeTimers()
  mockFileObservationService.reset()
  disk = snapshot('a')
  writes = []
  failWrite = false
  holdWrite = undefined
  manager = new FileEditSessionManager()
  vi.mocked(ipcApi.request).mockImplementation(async (route, ...args) => {
    const input = args[0]
    if (route === 'file.edit.open') {
      const { handle } = fileEditRequestSchemas[route].input.parse(input)
      if (handle.kind !== 'path') throw new Error('Path fixture required')
      return { editId: crypto.randomUUID() }
    }
    if (route === 'file.edit.read') return disk
    if (route === 'file.edit.close') return undefined
    if (route === 'file.edit.write' && input && typeof input === 'object' && 'expected' in input && 'data' in input) {
      await holdWrite
      const content = new TextDecoder().decode(input.data)
      if (failWrite) throw new IpcError(fileErrorCodes.EDIT_NO_SPACE, 'File save failed')
      if (input.expected.contentHash !== disk.baseline.contentHash) {
        throw new IpcError(fileErrorCodes.STALE_VERSION, 'File changed since the editing baseline')
      }
      writes.push(content)
      disk = snapshot(content)
      return { baseline: disk.baseline, metadataRecoveryPending: false }
    }
    throw new Error(`Unexpected request ${route}`)
  })
})
afterEach(() => {
  vi.useRealTimers()
  vi.clearAllMocks()
})

function snapshot(text: string): FileEditRead {
  const data = new TextEncoder().encode(text)
  return { data, baseline: { version: { mtime: 123, size: data.length }, contentHash: hash(text) } }
}

describe('file editing lifetime', () => {
  it('checks disk explicitly while preserving a draft, detects conflict, and reports read failure separately from saving', async () => {
    const lease = await manager.acquire('manual-refresh', handle)
    lease.setAutoSave(false)
    lease.acceptEdit('local draft')
    await lease.refresh()
    expect(lease.getSnapshot()).toMatchObject({ draft: 'local draft', conflict: false, isDirty: true })
    disk = snapshot('external version')
    await lease.refresh()
    expect(lease.getSnapshot()).toMatchObject({ draft: 'local draft', conflict: true })
    expect(writes).toEqual([])
    vi.mocked(ipcApi.request).mockRejectedValueOnce(new Error('Read unavailable'))
    await expect(lease.refresh()).rejects.toThrow('File refresh failed')
    expect(lease.getSnapshot()).toMatchObject({ draft: 'local draft', conflict: true })
    expect(lease.getSnapshot().saveError).toBeUndefined()
  })

  it('retains a failed draft after release and rejects callbacks from the previous attachment', async () => {
    const first = await manager.acquire('notes', handle)
    failWrite = true
    first.acceptEdit('b')
    await expect(first.flush()).rejects.toThrow()
    first.release()
    const next = await manager.acquire('notes', handle)
    expect(next.getSnapshot().draft).toBe('b')
    expect(first.acceptEdit('stale')).toBe(false)
    failWrite = false
    await next.flush()
    expect(new TextDecoder().decode(disk.data)).toBe('b')
  })

  it('releases observation after a detached save fails while keeping the draft recoverable', async () => {
    const lease = await manager.acquire('artifact', handle)
    const observation = mockFileObservationService.get(handle)
    failWrite = true
    lease.acceptEdit('retained draft')
    lease.release()
    await vi.advanceTimersByTimeAsync(1_000)
    expect(observation.subscriberCount).toBe(1)
    await vi.advanceTimersByTimeAsync(10_000)

    expect(observation.subscriberCount).toBe(0)
    expect(manager.getSnapshot()).toEqual([expect.objectContaining({ draft: 'retained draft', isDirty: true })])
    failWrite = false
    await manager.recover(lease.getSnapshot().sessionId, 'retry')
    expect(new TextDecoder().decode(disk.data)).toBe('retained draft')
    await vi.waitFor(() => expect(manager.listRetained()).toEqual([]))
  })

  it('keeps different owners editable and reports a conflict without losing either draft', async () => {
    const [first, second] = await Promise.all([manager.acquire('notes', handle), manager.acquire('artifact', handle)])
    expect(first.writable).toBe(true)
    expect(second.writable).toBe(true)
    first.acceptEdit('notes edit')
    second.acceptEdit('artifact edit')
    expect(first.getSnapshot().draft).toBe('notes edit')
    expect(second.getSnapshot().draft).toBe('artifact edit')
    await first.flush()
    await expect(second.flush()).rejects.toThrow('external changes')
    expect(second.getSnapshot()).toMatchObject({ draft: 'artifact edit', conflict: true, isDirty: true })
    expect(new TextDecoder().decode(disk.data)).toBe('notes edit')
  })

  it('joins same-owner acquisitions and retires a replaced binding', async () => {
    const [first, second] = await Promise.all([manager.acquire('notes', handle), manager.acquire('notes', handle)])
    expect(first.getSnapshot().sessionId).toBe(second.getSnapshot().sessionId)
    expect(first.acceptEdit('stale')).toBe(false)
    expect(second.acceptEdit('current')).toBe(true)
    await second.flush()
    expect(new TextDecoder().decode(disk.data)).toBe('current')
  })

  it('keeps an undo available to save while an older write is pending', async () => {
    const lease = await manager.acquire('notes', handle)
    const gate = Promise.withResolvers<void>()
    holdWrite = gate.promise
    lease.acceptEdit('b')
    const first = lease.flush()
    await Promise.resolve()
    lease.acceptEdit('a')
    expect(lease.getSnapshot().isDirty).toBe(true)
    const undo = lease.flush()
    lease.acceptEdit('c')
    gate.resolve()
    await Promise.all([first, undo])
    expect(writes).toEqual(['b', 'a'])
    expect(new TextDecoder().decode(disk.data)).toBe('a')
    expect(lease.getSnapshot()).toMatchObject({ draft: 'c', isDirty: true })
    await lease.flush()
    expect(writes).toEqual(['b', 'a', 'c'])
  })

  it('saves an undo on release even with autosave off and a write in flight', async () => {
    const lease = await manager.acquire('artifact', handle)
    lease.setAutoSave(false)
    const gate = Promise.withResolvers<void>()
    holdWrite = gate.promise
    lease.acceptEdit('b')
    const saving = lease.flush()
    await Promise.resolve()
    lease.acceptEdit('a')
    lease.release()
    gate.resolve()
    await saving

    await vi.waitFor(() => expect(lease.getSnapshot().isSaving).toBe(false))
    expect(writes).toEqual(['b', 'a'])
    expect(manager.listRetained()).toEqual([])
  })

  it('holds edits until an explicit flush while autosave is off, and saves pending edits when it turns back on', async () => {
    const lease = await manager.acquire('artifact', handle)
    lease.setAutoSave(false)
    lease.acceptEdit('b')
    await vi.advanceTimersByTimeAsync(5_000)
    expect(writes).toEqual([])
    expect(lease.getSnapshot()).toMatchObject({ draft: 'b', isDirty: true })

    await lease.flush()
    expect(writes).toEqual(['b'])

    lease.acceptEdit('c')
    await vi.advanceTimersByTimeAsync(5_000)
    expect(writes).toEqual(['b'])
    lease.setAutoSave(true)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(writes).toEqual(['b', 'c'])
  })

  it('treats a committed write whose reply was lost as saved on the next flush', async () => {
    const lease = await manager.acquire('notes', handle)
    const original = vi.mocked(ipcApi.request).getMockImplementation()!
    vi.mocked(ipcApi.request).mockImplementationOnce(async (route, ...args) => {
      await original(route, ...args)
      throw new Error('reply lost')
    })
    lease.acceptEdit('b')
    await expect(lease.flush()).rejects.toThrow('reply lost')
    await lease.flush()
    expect(writes).toEqual(['b'])
    expect(lease.getSnapshot()).toMatchObject({ savedContent: 'b', isDirty: false, conflict: false })
  })

  it('preserves the draft on an external change and only replaces it on explicit reload', async () => {
    const lease = await manager.acquire('notes', handle)
    lease.acceptEdit('b')
    disk = snapshot('c')
    await lease.invalidate()
    expect(lease.getSnapshot()).toMatchObject({ conflict: true, draft: 'b', documentEpoch: 1 })
    await expect(lease.flush()).rejects.toThrow()
    await lease.reload()
    expect(lease.getSnapshot()).toMatchObject({ conflict: false, draft: 'c', documentEpoch: 2, isDirty: false })
    expect(writes).toEqual([])
  })

  it('pauses a pending autosave on conflict without manufacturing a save failure', async () => {
    const lease = await manager.acquire('artifact', handle)
    lease.acceptEdit('local draft')
    disk = snapshot('external edit')
    await lease.invalidate()
    await vi.advanceTimersByTimeAsync(1_000)

    expect(new TextDecoder().decode(disk.data)).toBe('external edit')
    expect(lease.getSnapshot()).toMatchObject({ draft: 'local draft', conflict: true })
    expect(lease.getSnapshot().saveError).toBeUndefined()
    lease.release()
  })

  it('rejects a delayed clean read after a local edit and reports the conflict on save', async () => {
    const lease = await manager.acquire('notes', handle)
    const read = Promise.withResolvers<FileEditRead>()
    vi.mocked(ipcApi.request).mockImplementationOnce(() => read.promise)
    const refreshing = lease.invalidate()
    lease.acceptEdit('local edit')
    disk = snapshot('external edit')
    read.resolve(disk)
    await refreshing
    expect(lease.getSnapshot()).toMatchObject({ draft: 'local edit', savedContent: 'a', isDirty: true })
    await expect(lease.flush()).rejects.toThrow('external changes')
    expect(lease.getSnapshot()).toMatchObject({ draft: 'local edit', conflict: true })
    expect(new TextDecoder().decode(disk.data)).toBe('external edit')
  })

  it.each(['autosave', 'release'] as const)('continues %s after an observation read recovers', async (action) => {
    const lease = await manager.acquire('notes', handle)
    const original = vi.mocked(ipcApi.request).getMockImplementation()!
    vi.mocked(ipcApi.request).mockImplementationOnce(async () => {
      throw new Error('temporary read failure')
    })
    await lease.invalidate()
    expect(lease.getSnapshot().freshness).toBe('unknown')
    vi.mocked(ipcApi.request).mockImplementation(original)
    await lease.invalidate()
    expect(lease.getSnapshot().saveError).toBeUndefined()
    lease.acceptEdit('recovered edit')
    if (action === 'release') lease.release()
    await vi.advanceTimersByTimeAsync(1000)
    expect(new TextDecoder().decode(disk.data)).toBe('recovered edit')
    if (action === 'autosave') lease.release()
    await vi.waitFor(() => expect(manager.listRetained()).toEqual([]))
  })

  it('keeps a genuine write error through failed and successful observation reads', async () => {
    const lease = await manager.acquire('notes', handle)
    lease.acceptEdit('unsaved')
    failWrite = true
    await expect(lease.flush()).rejects.toThrow('File save failed')
    const writeError = lease.getSnapshot().saveError
    const original = vi.mocked(ipcApi.request).getMockImplementation()!
    vi.mocked(ipcApi.request).mockImplementationOnce(async () => {
      throw new Error('temporary read failure')
    })
    await lease.invalidate()
    vi.mocked(ipcApi.request).mockImplementation(original)
    await lease.invalidate()
    expect(lease.getSnapshot().saveError).toBe(writeError)
    failWrite = false
    lease.acceptEdit('still needs retry')
    await vi.advanceTimersByTimeAsync(1000)
    expect(new TextDecoder().decode(disk.data)).toBe('a')
    await lease.flush()
    expect(new TextDecoder().decode(disk.data)).toBe('still needs retry')
    lease.release()
  })

  it.each(['write failure', 'lost reply'] as const)(
    'pauses a newer autosave timer after an in-flight %s',
    async (failure) => {
      const lease = await manager.acquire('artifact', handle)
      const started = Promise.withResolvers<void>()
      const finish = Promise.withResolvers<void>()
      const original = vi.mocked(ipcApi.request).getMockImplementation()!
      let interrupt = true
      vi.mocked(ipcApi.request).mockImplementation(async (route, ...args) => {
        if (route !== 'file.edit.write' || !interrupt) return original(route, ...args)
        interrupt = false
        if (failure === 'lost reply') await original(route, ...args)
        started.resolve()
        await finish.promise
        throw new Error('Save interrupted')
      })
      lease.acceptEdit('first draft')
      const saving = lease.flush()
      await started.promise
      lease.acceptEdit('newer draft')
      finish.resolve()
      await expect(saving).rejects.toThrow('Save interrupted')

      await vi.advanceTimersByTimeAsync(1_000)
      expect(new TextDecoder().decode(disk.data)).toBe(failure === 'lost reply' ? 'first draft' : 'a')
      expect(lease.getSnapshot()).toMatchObject({ draft: 'newer draft', isDirty: true })
      expect(lease.getSnapshot().saveError?.message).toBe('Save interrupted')

      if (failure === 'lost reply') await lease.keepLocal()
      else await lease.flush()
      expect(new TextDecoder().decode(disk.data)).toBe('newer draft')
      expect(lease.getSnapshot()).toMatchObject({ isDirty: false, saveError: undefined })
      lease.release()
    }
  )

  it('reconciles an invalidation received after commit but before the save receipt returns', async () => {
    const lease = await manager.acquire('notes', handle)
    const original = vi.mocked(ipcApi.request).getMockImplementation()!
    vi.mocked(ipcApi.request).mockImplementation(async (route, ...args) => {
      const result = await original(route, ...args)
      if (route === 'file.edit.write') {
        disk = snapshot('c')
        await lease.invalidate()
      }
      return result
    })
    lease.acceptEdit('b')
    await lease.flush()
    await vi.waitFor(() => expect(lease.getSnapshot().draft).toBe('c'))
    expect(writes).toEqual(['b'])
    expect(lease.getSnapshot().isDirty).toBe(false)
  })

  it('discards against the baseline established by an already accepted save', async () => {
    const lease = await manager.acquire('notes', handle)
    const gate = Promise.withResolvers<void>()
    holdWrite = gate.promise
    lease.acceptEdit('b')
    const saved = lease.flush()
    lease.acceptEdit('c')
    const discarded = lease.discard()
    expect(lease.acceptEdit('d')).toBe(false)
    gate.resolve()
    await Promise.all([saved, discarded])
    expect(lease.getSnapshot()).toMatchObject({ draft: 'b', isDirty: false })
    expect(writes).toEqual(['b'])
  })

  it('flushes the window before mutation and retires callbacks even when the operation is cancelled', async () => {
    const lease = await manager.acquire('notes', handle)
    const old = lease.getSnapshot()
    lease.acceptEdit('b')
    const prepared = await manager.prepareMutation()
    expect(new TextDecoder().decode(disk.data)).toBe('b')
    expect(lease.acceptEdit('during mutation')).toBe(false)
    await prepared.finish()
    expect(lease.acceptEdit('stale', old.documentEpoch, old.bindingEpoch)).toBe(false)
    expect(lease.acceptEdit('current')).toBe(true)
    expect(lease.getSnapshot().documentEpoch).toBe(old.documentEpoch)
  })

  it('keeps a disappeared target non-writable and releases waiting acquisitions after a partial mutation', async () => {
    const lease = await manager.acquire('notes', handle)
    const prepared = await manager.prepareMutation()
    const original = vi.mocked(ipcApi.request).getMockImplementation()!
    vi.mocked(ipcApi.request).mockImplementationOnce(async () => {
      throw new Error('missing after move')
    })
    const waiting = manager.acquire('artifact', handle)
    await prepared.finish()
    expect(lease.getSnapshot()).toMatchObject({ sealed: false, readError: expect.any(Error) })
    expect(lease.acceptEdit('wrong target')).toBe(false)
    vi.mocked(ipcApi.request).mockImplementation(original)
    const next = await waiting
    expect(next.acceptEdit('new instance')).toBe(true)
    await next.flush()
    expect(new TextDecoder().decode(disk.data)).toBe('new instance')
  })

  it('does not re-read or publish a read error for a session the mutation moved or removed', async () => {
    const lease = await manager.acquire('notes', handle)
    const prepared = await manager.prepareMutation()
    // The mutation renamed the active note away; reading the old path would fail.
    const original = vi.mocked(ipcApi.request).getMockImplementation()!
    vi.mocked(ipcApi.request).mockImplementation(async (route, ...args) => {
      if (route === 'file.edit.read') throw new Error('missing after rename')
      return original(route, ...args)
    })
    const readCalls = () => vi.mocked(ipcApi.request).mock.calls.filter(([route]) => route === 'file.edit.read').length
    const before = readCalls()
    await prepared.finish({ displacedPaths: [path] })
    expect(readCalls()).toBe(before)
    expect(lease.writable).toBe(false)
    expect(lease.acceptEdit('edit after rename')).toBe(false)
    await expect(lease.flush()).rejects.toThrow('no longer writable')
    expect(lease.getSnapshot().readError).toBeUndefined()
    // A later observation invalidation of the old path is ignored as well.
    mockFileObservationService.get(handle).invalidate()
    await vi.advanceTimersByTimeAsync(1000)
    expect(readCalls()).toBe(before)
    expect(lease.getSnapshot().readError).toBeUndefined()
    vi.mocked(ipcApi.request).mockImplementation(original)
  })

  it('retires an already detached draft under a moved folder without overwriting a replacement at its old path', async () => {
    const lease = await manager.acquire('notes', handle)
    const { sessionId } = lease.getSnapshot()
    lease.acceptEdit('unsaved draft')
    failWrite = true
    await expect(lease.flush()).rejects.toThrow('File save failed')
    lease.release()
    await vi.waitFor(() => expect(manager.getSnapshot()[0].isSaving).toBe(false))

    const prepared = await manager.prepareMutation()
    await expect(manager.recover(sessionId, 'retry')).rejects.toThrow('transition')
    const completed = prepared.finish({ displacedPaths: [AbsoluteFilePathSchema.parse('/notes')] })
    expect(prepared.finish()).toBe(completed)
    await completed
    expect(manager.getSnapshot()).toEqual([
      expect.objectContaining({ sessionId, draft: 'unsaved draft', target: 'retired' })
    ])
    expect(mockFileObservationService.get(handle).subscriberCount).toBe(0)

    failWrite = false
    const replacement = await manager.acquire('notes', handle)
    expect(replacement.getSnapshot().sessionId).not.toBe(sessionId)
    expect(replacement.getSnapshot().draft).toBe('a')
    await expect(manager.recover(sessionId, 'retry')).rejects.toThrow('unavailable')
    expect(writes).toEqual([])
    await manager.recover(sessionId, 'discard')
    expect(manager.getSnapshot()).toEqual([])
  })

  it('keeps a reopened draft non-writable until its own read reconciles a changed baseline', async () => {
    const lease = await manager.acquire('notes', handle)
    failWrite = true
    lease.acceptEdit('retained draft')
    await expect(lease.flush()).rejects.toThrow('File save failed')
    lease.release()

    const olderRead = Promise.withResolvers<FileEditRead>()
    const olderStarted = Promise.withResolvers<void>()
    const currentRead = Promise.withResolvers<FileEditRead>()
    const currentStarted = Promise.withResolvers<void>()
    const original = vi.mocked(ipcApi.request).getMockImplementation()!
    let readingOld = true
    vi.mocked(ipcApi.request).mockImplementation((route, ...args) => {
      if (route !== 'file.edit.read') return original(route, ...args)
      if (readingOld) {
        readingOld = false
        olderStarted.resolve()
        return olderRead.promise
      }
      currentStarted.resolve()
      return currentRead.promise
    })
    const observing = lease.invalidate()
    await olderStarted.promise
    const reopened = manager.acquire('notes', handle)
    let eligibleBeforeCheck = false
    void reopened.then((binding) => {
      eligibleBeforeCheck = binding.writable
    })
    olderRead.resolve(snapshot('a'))
    await currentStarted.promise
    expect(eligibleBeforeCheck).toBe(false)
    expect(lease.acceptEdit('stale edit')).toBe(false)
    currentRead.resolve(snapshot('external version'))
    const newBinding = await reopened
    await observing
    expect(newBinding.getSnapshot()).toMatchObject({ draft: 'retained draft', conflict: true })
    await expect(newBinding.flush()).rejects.toThrow('external changes')
    expect(writes).toEqual([])
  })

  it('keeps an uncertain target unwritable after a transient read error and resumes it on a successful check', async () => {
    const lease = await manager.acquire('notes', handle)
    const prepared = await manager.prepareMutation()
    vi.mocked(ipcApi.request).mockRejectedValueOnce(new Error('Temporarily unreadable'))
    await prepared.finish()
    expect(lease.writable).toBe(false)
    expect(lease.acceptEdit('unverified')).toBe(false)
    await expect(lease.flush()).rejects.toThrow('no longer writable')
    await lease.refresh()
    expect(lease.acceptEdit('verified')).toBe(true)
    await lease.flush()
    expect(new TextDecoder().decode(disk.data)).toBe('verified')
  })

  it('retries an acquisition interrupted by a mutation without publishing its stale read', async () => {
    const reading = Promise.withResolvers<void>()
    const gate = Promise.withResolvers<FileEditRead>()
    const original = vi.mocked(ipcApi.request).getMockImplementation()!
    let firstRead = true
    vi.mocked(ipcApi.request).mockImplementation((route, ...args) => {
      if (route === 'file.edit.read' && firstRead) {
        firstRead = false
        reading.resolve()
        return gate.promise
      }
      return original(route, ...args)
    })
    const acquiring = manager.acquire('notes', handle)
    await reading.promise
    const mutation = await manager.prepareMutation()
    await mutation.finish()
    disk = snapshot('new')
    gate.resolve(snapshot('stale'))
    const lease = await acquiring
    expect(lease.getSnapshot().draft).toBe('new')
    expect(lease.acceptEdit('after mutation')).toBe(true)
    await lease.flush()
    expect(new TextDecoder().decode(disk.data)).toBe('after mutation')
    lease.release()
  })

  it('releases detached clean sessions after mutation settlement', async () => {
    const openLeases = new Set<string>()
    const original = vi.mocked(ipcApi.request).getMockImplementation()!
    vi.mocked(ipcApi.request).mockImplementation(async (route, ...args) => {
      const result = await original(route, ...args)
      if (route === 'file.edit.open') {
        openLeases.add(fileEditRequestSchemas[route].output.parse(result).editId)
      } else if (route === 'file.edit.close') {
        openLeases.delete(fileEditRequestSchemas[route].input.parse(args[0]).editId)
      }
      return result
    })
    const lease = await manager.acquire('notes', handle)
    const mutation = await manager.prepareMutation()
    lease.release()
    expect(openLeases.size).toBe(1)
    await mutation.finish()
    await vi.waitFor(() => expect(openLeases.size).toBe(0))
    expect(manager.listRetained()).toEqual([])
  })

  it('retains a detached failed mutation for recovery and releases queued acquisitions', async () => {
    const lease = await manager.acquire('notes', handle)
    lease.acceptEdit('unsaved')
    const gate = Promise.withResolvers<void>()
    holdWrite = gate.promise
    failWrite = true
    const preparing = manager.prepareMutation()
    const rejected = expect(preparing).rejects.toThrow('File save failed')
    const next = manager.acquire('notes', { kind: 'path', path: AbsoluteFilePathSchema.parse('/notes/B.md') })
    const acquired = expect(next).resolves.toMatchObject({ writable: true })
    lease.release()
    gate.resolve()
    await rejected
    await acquired
    expect(manager.getSnapshot()).toEqual([
      expect.objectContaining({
        locator: path,
        draft: 'unsaved',
        isDirty: true,
        sealed: false,
        saveError: expect.any(Error)
      })
    ])
    const nextLease = await next
    nextLease.release()
    await manager.recover(lease.getSnapshot().sessionId, 'discard')
    await vi.waitFor(() => expect(manager.listRetained()).toEqual([]))
  })

  it('does not let a conflicted session block mutations or flushes of other files', async () => {
    const other = AbsoluteFilePathSchema.parse('/notes/B.md')
    const files = new Map<string, FileEditRead>([
      [path, snapshot('a')],
      [other, snapshot('b')]
    ])
    const ids = new Map<string, string>()
    vi.mocked(ipcApi.request).mockImplementation(async (route, ...args) => {
      const input = args[0] as Record<string, any>
      if (route === 'file.edit.open') {
        const editId = crypto.randomUUID()
        ids.set(editId, input.handle.path)
        return { editId }
      }
      const target = ids.get(input?.editId)!
      if (route === 'file.edit.read') return files.get(target)
      if (route === 'file.edit.close') return undefined
      if (route === 'file.edit.write') {
        if (input.expected.contentHash !== files.get(target)!.baseline.contentHash)
          throw new IpcError(fileErrorCodes.STALE_VERSION, 'stale')
        files.set(target, snapshot(new TextDecoder().decode(input.data)))
        return { baseline: files.get(target)!.baseline, metadataRecoveryPending: false }
      }
      throw new Error(`Unexpected request ${route}`)
    })
    const conflicted = await manager.acquire('notes', handle)
    conflicted.acceptEdit('local A')
    files.set(path, snapshot('external A'))
    await expect(conflicted.flush()).rejects.toThrow('external changes')
    conflicted.release()
    const editing = await manager.acquire('notes', { kind: 'path', path: other })
    editing.acceptEdit('B edit')

    const prepared = await manager.prepareMutation()
    await prepared.finish()

    expect(new TextDecoder().decode(files.get(other)!.data)).toBe('B edit')
    expect(new TextDecoder().decode(files.get(path)!.data)).toBe('external A')
    expect(manager.getSnapshot()).toEqual([
      expect.objectContaining({ locator: path, draft: 'local A', conflict: true })
    ])
    editing.release()
  })

  it('refuses file mutations during composition without discarding accepted text', async () => {
    const lease = await manager.acquire('notes', handle)
    lease.acceptEdit('b')
    manager.setComposing(true)
    await expect(manager.prepareMutation()).rejects.toThrow('transition')
    expect(lease.acceptEdit('c')).toBe(true)
    manager.setComposing(false)
    const prepared = await manager.prepareMutation()
    expect(new TextDecoder().decode(disk.data)).toBe('c')
    await prepared.finish()
  })

  it('retires an open session when revalidation hits EDIT_UNSUPPORTED and stops watcher re-reads', async () => {
    const lease = await manager.acquire('notes', handle)
    const original = vi.mocked(ipcApi.request).getMockImplementation()!
    let readsAfterOversize = 0
    vi.mocked(ipcApi.request).mockImplementation((route, ...args) => {
      if (route === 'file.edit.read') {
        readsAfterOversize++
        return Promise.reject(
          new IpcError(fileErrorCodes.EDIT_UNSUPPORTED, 'File cannot be edited', { reason: 'size' })
        )
      }
      return original(route, ...args)
    })

    mockFileObservationService.get(handle).invalidate()
    await vi.waitFor(() => expect(lease.getSnapshot().target).toBe('retired'))
    expect(lease.getSnapshot().readError).toMatchObject({
      code: fileErrorCodes.EDIT_UNSUPPORTED,
      data: { reason: 'size' }
    })
    expect(lease.writable).toBe(false)
    expect(mockFileObservationService.get(handle).subscriberCount).toBe(0)
    expect(readsAfterOversize).toBe(1)

    mockFileObservationService.get(handle).invalidate()
    await Promise.resolve()
    expect(readsAfterOversize).toBe(1)
    vi.mocked(ipcApi.request).mockImplementation(original)
  })

  it('keeps an active session writable after saving past 8 MiB across focus revalidation and mutation settlement', async () => {
    const lease = await manager.acquire('notes', handle)
    const original = vi.mocked(ipcApi.request).getMockImplementation()!
    let readsAfterSave = 0
    let diskSize = disk.baseline.version.size
    let saveCounter = 0

    vi.mocked(ipcApi.request).mockImplementation(async (route, ...args) => {
      const input = args[0]
      if (route === 'file.edit.write' && input && typeof input === 'object' && 'data' in input) {
        const text = new TextDecoder().decode(input.data as Uint8Array)
        saveCounter++
        // Simulate Main persisting a payload larger than FILE_EDIT_MAX_SIZE_BYTES without allocating 8 MiB strings.
        diskSize = text.startsWith('oversized') ? FILE_EDIT_MAX_SIZE_BYTES + saveCounter : text.length
        const baseline = { version: { mtime: 200 + saveCounter, size: diskSize }, contentHash: hash(text) }
        disk = { data: input.data as Uint8Array, baseline }
        writes.push(text)
        return { baseline, metadataRecoveryPending: false }
      }
      if (route === 'file.edit.read') {
        readsAfterSave++
        if (diskSize > FILE_EDIT_MAX_SIZE_BYTES) {
          throw new IpcError(fileErrorCodes.EDIT_UNSUPPORTED, 'File cannot be edited', { reason: 'size' })
        }
        return disk
      }
      return original(route, ...args)
    })

    // 1. Grow open session past 8 MiB and save.
    expect(lease.acceptEdit('oversized-v1')).toBe(true)
    await lease.flush()
    expect(lease.getSnapshot()).toMatchObject({
      target: 'ready',
      savedSizeBytes: FILE_EDIT_MAX_SIZE_BYTES + 1,
      isDirty: false
    })

    // 2. Focus / watcher invalidation revalidates the disk target and does NOT retire the self-grown session
    // when Main rejects the read for size.
    mockFileObservationService.get(handle).invalidate()
    await vi.waitFor(() => expect(readsAfterSave).toBe(1))
    await vi.runAllTimersAsync()
    expect(lease.getSnapshot()).toMatchObject({ target: 'ready', freshness: 'unknown' })
    expect(lease.getSnapshot().readError).toBeUndefined()
    expect(lease.writable).toBe(true)

    // 3. Editor stays writable and can persist a second oversized edit.
    expect(lease.acceptEdit('oversized-v2')).toBe(true)
    await lease.flush()
    expect(writes).toEqual(['oversized-v1', 'oversized-v2'])
    expect(lease.getSnapshot().target).toBe('ready')

    // 4. Non-displaced mutation settlement checks the target and keeps the self-grown oversized session ready.
    const prepared = await manager.prepareMutation()
    await prepared.finish()
    expect(readsAfterSave).toBe(2)
    expect(lease.getSnapshot()).toMatchObject({ target: 'ready', freshness: 'unknown' })
    expect(lease.getSnapshot().readError).toBeUndefined()
    expect(lease.writable).toBe(true)

    // 5. External modification that shrinks the file below 8 MiB is observed on invalidation (clean refresh).
    disk = snapshot('external-small')
    diskSize = disk.baseline.version.size
    mockFileObservationService.get(handle).invalidate()
    await vi.waitFor(() => expect(lease.getSnapshot().draft).toBe('external-small'))
    expect(lease.getSnapshot()).toMatchObject({
      target: 'ready',
      freshness: 'known',
      savedSizeBytes: 'external-small'.length
    })

    // 6. Grow oversized again, keep a dirty draft, then externally shrink and modify -> conflict is detected.
    expect(lease.acceptEdit('oversized-v3')).toBe(true)
    await lease.flush()
    lease.setAutoSave(false)
    expect(lease.acceptEdit('oversized-v3-dirty')).toBe(true)
    disk = snapshot('external-conflict')
    diskSize = disk.baseline.version.size
    mockFileObservationService.get(handle).invalidate()
    await vi.waitFor(() => expect(lease.getSnapshot().conflict).toBe(true))
    expect(lease.getSnapshot().draft).toBe('oversized-v3-dirty')

    // 7. Re-growing oversized and then externally deleting the file retires the session.
    const missingHandle = { kind: 'path', path: AbsoluteFilePathSchema.parse('/notes/B.md') } as const
    const lease2 = await manager.acquire('notes', missingHandle)
    expect(lease2.acceptEdit('oversized-del')).toBe(true)
    await lease2.flush()
    let missing = false
    const withOversize = vi.mocked(ipcApi.request).getMockImplementation()!
    vi.mocked(ipcApi.request).mockImplementation(async (route, ...args) => {
      if (route === 'file.edit.read' && missing) {
        throw new IpcError(fileErrorCodes.EDIT_MISSING, 'File not found')
      }
      return withOversize(route, ...args)
    })
    missing = true
    mockFileObservationService.get(missingHandle).invalidate()
    await vi.waitFor(() => expect(lease2.getSnapshot().target).toBe('retired'))
    expect(lease2.getSnapshot().readError).toMatchObject({ code: fileErrorCodes.EDIT_MISSING })

    lease.release()
    lease2.release()
    vi.mocked(ipcApi.request).mockImplementation(original)
  })
})

vi.mock('@renderer/services/fileObservation', async () => {
  const { mockFileObservationService } = await import('@test-mocks/renderer/FileObservationService')
  return { fileObservationService: mockFileObservationService }
})

it('observes clean and dirty editing instances independently while the directory tree is absent', async () => {
  const clean = await manager.acquire('notes', handle)
  const dirty = await manager.acquire('agent', handle)
  dirty.setAutoSave(false)
  dirty.acceptEdit('local draft')
  disk = snapshot('external')
  mockFileObservationService.get(handle).invalidate()
  await vi.waitFor(() => expect(clean.getSnapshot().draft).toBe('external'))
  expect(clean.getSnapshot().isDirty).toBe(false)
  await vi.waitFor(() => expect(dirty.getSnapshot().conflict).toBe(true))
  expect(dirty.getSnapshot().draft).toBe('local draft')
  expect(writes).toEqual([])
  clean.release()
  dirty.release()
})
