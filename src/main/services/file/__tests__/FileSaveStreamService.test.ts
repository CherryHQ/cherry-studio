import { mkdir, mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { MockApplicationUtils } from '@test-mocks/main/application'
import { dialog } from 'electron'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { BaseService } from '@main/core/lifecycle'
import type { WindowId } from '@shared/ipc/types'

import { FileSaveStreamService } from '../FileSaveStreamService'

describe('FileSaveStreamService', () => {
  let root: string
  let managedDir: string
  let service: FileSaveStreamService
  let destroyedListener: ((payload: { id: WindowId }) => void) | undefined
  const owner = 'window-a' as WindowId
  const otherOwner = 'window-b' as WindowId

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'file-save-stream-'))
    managedDir = path.join(root, 'managed')
    await mkdir(managedDir)

    vi.spyOn(application, 'getPath').mockImplementation((key, filename) => {
      const base = key === 'feature.files.data' ? managedDir : root
      return filename ? path.join(base, filename) : base
    })

    destroyedListener = undefined
    MockApplicationUtils.setService('WindowManager', {
      getWindow: vi.fn(() => undefined),
      onWindowDestroyed: vi.fn((listener: (payload: { id: WindowId }) => void) => {
        destroyedListener = listener
        return { dispose: vi.fn() }
      })
    })

    BaseService.resetInstances()
    service = new FileSaveStreamService()
    await service._doInit()
  })

  afterEach(async () => {
    await service._doStop()
    MockApplicationUtils.resetServices()
    vi.restoreAllMocks()
    await rm(root, { recursive: true, force: true })
  })

  it('writes multiple chunks to a temp file and atomically renames on finish', async () => {
    const targetPath = path.join(root, 'usage.csv')
    vi.mocked(dialog.showSaveDialog).mockResolvedValueOnce({ canceled: false, filePath: targetPath })

    const opened = await service.open(owner, { name: 'usage.csv', filters: [{ name: 'CSV', extensions: ['csv'] }] })
    expect(opened).not.toBeNull()
    const streamId = opened!.streamId

    await service.write(owner, streamId, new TextEncoder().encode('\uFEFFModel,Tokens\r\n'))
    await service.write(owner, streamId, new TextEncoder().encode('gpt-5,1200'))

    const saved = await service.finish(owner, streamId)
    expect(saved).toBe(targetPath)
    expect(await readFile(targetPath, 'utf8')).toBe('\uFEFFModel,Tokens\r\ngpt-5,1200')
    expect(await readdir(root)).not.toEqual(expect.arrayContaining([expect.stringMatching(/\.tmp$/)]))
  })

  it('returns null when the save dialog is canceled', async () => {
    vi.mocked(dialog.showSaveDialog).mockResolvedValueOnce({ canceled: true, filePath: '' })
    await expect(service.open(owner, { name: 'usage.xlsx' })).resolves.toBeNull()
  })

  it('rejects destinations inside managed storage', async () => {
    vi.mocked(dialog.showSaveDialog).mockResolvedValueOnce({
      canceled: false,
      filePath: path.join(managedDir, 'blocked.csv')
    })

    await expect(service.open(owner, { name: 'blocked.csv' })).rejects.toThrow(/FileManager-owned storage/)
  })

  it('rejects writes, finishes, and aborts from another window', async () => {
    const targetPath = path.join(root, 'owned.csv')
    vi.mocked(dialog.showSaveDialog).mockResolvedValueOnce({ canceled: false, filePath: targetPath })

    const opened = await service.open(owner, { name: 'owned.csv' })
    const streamId = opened!.streamId

    await expect(service.write(otherOwner, streamId, new Uint8Array([1, 2]))).rejects.toThrow(/unavailable/)
    await expect(service.finish(otherOwner, streamId)).rejects.toThrow(/unavailable/)
    await expect(service.abort(otherOwner, streamId)).rejects.toThrow(/another window/)

    await service.abort(owner, streamId)
  })

  it('cleans up temp files on abort and when the owning window is destroyed', async () => {
    const abortedPath = path.join(root, 'aborted.csv')
    vi.mocked(dialog.showSaveDialog).mockResolvedValueOnce({ canceled: false, filePath: abortedPath })
    const first = await service.open(owner, { name: 'aborted.csv' })
    await service.write(owner, first!.streamId, new TextEncoder().encode('partial'))
    await service.abort(owner, first!.streamId)
    expect(await readdir(root)).not.toEqual(expect.arrayContaining([expect.stringMatching(/\.tmp$/)]))

    const destroyedPath = path.join(root, 'destroyed.csv')
    vi.mocked(dialog.showSaveDialog).mockResolvedValueOnce({ canceled: false, filePath: destroyedPath })
    const second = await service.open(owner, { name: 'destroyed.csv' })
    await service.write(owner, second!.streamId, new TextEncoder().encode('partial'))

    expect(destroyedListener).toBeDefined()
    destroyedListener!({ id: owner })
    await vi.waitFor(async () => {
      const files = await readdir(root)
      expect(files.some((name) => name.endsWith('.tmp'))).toBe(false)
    })
  })
})
