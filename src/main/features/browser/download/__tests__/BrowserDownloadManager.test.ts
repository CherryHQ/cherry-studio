import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { shell } from 'electron'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { BrowserDownloadManager } from '../BrowserDownloadManager'

function createMockDownloadItem(overrides: Partial<Record<string, unknown>> = {}) {
  const emitter = new EventEmitter()
  let savePath = ''
  let receivedBytes = 0
  let state: 'progressing' | 'completed' | 'cancelled' | 'interrupted' = 'progressing'
  const item = Object.assign(emitter, {
    getGuid: () => String(overrides.guid ?? 'guid-1'),
    getURL: () => String(overrides.url ?? 'https://example.com/report.pdf'),
    getOriginalUrl: () => String(overrides.url ?? 'https://example.com/report.pdf'),
    getURLChain: () => [String(overrides.url ?? 'https://example.com/report.pdf')],
    getFilename: () => String(overrides.filename ?? 'report.pdf'),
    getMimeType: () => String(overrides.mimeType ?? 'application/pdf'),
    getTotalBytes: () => Number(overrides.totalBytes ?? 1024),
    getReceivedBytes: () => receivedBytes,
    getState: () => state,
    getDangerType: () => String(overrides.dangerType ?? 'not-dangerous'),
    getInsecureDownloadStatus: () => 'safe',
    getHash: () => String(overrides.sha256 ?? 'a'.repeat(64)),
    setSavePath: vi.fn((p: string) => {
      savePath = p
    }),
    getSavePath: () => savePath,
    cancel: vi.fn(() => {
      state = 'cancelled'
      emitter.emit('done', {}, 'cancelled')
    }),
    _advance: (bytes: number) => {
      receivedBytes = bytes
      emitter.emit('updated', {}, 'progressing')
    },
    _complete: () => {
      state = 'completed'
      emitter.emit('done', {}, 'completed')
    }
  })
  return item
}

describe('BrowserDownloadManager', () => {
  const dirs: string[] = []
  const makeDir = () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'cherry-dl-mgr-'))
    dirs.push(dir)
    return dir
  }

  afterEach(() => {
    while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true })
  })

  it('applies DetermineDownloadTarget policy only to agent-controlled guests without Save Dialogs', async () => {
    const downloadDir = makeDir()
    let registeredHandler: ((details: any) => Promise<any>) | null = null
    const ses = Object.assign(new EventEmitter(), {
      setDownloadPolicyHandler: vi.fn((handler) => {
        registeredHandler = handler
      })
    }) as unknown as Electron.Session

    const agentGuest = {
      id: 101,
      isDestroyed: () => false,
      getURL: () => 'https://example.com/docs'
    } as unknown as Electron.WebContents
    const humanGuest = {
      id: 202,
      isDestroyed: () => false,
      getURL: () => 'https://example.com/docs'
    } as unknown as Electron.WebContents

    const manager = new BrowserDownloadManager(() => downloadDir)
    const dispose = manager.attachSession(ses, (wc) => wc.id === agentGuest.id)

    const itemAgent = createMockDownloadItem()
    const itemHuman = createMockDownloadItem({ guid: 'guid-2' })
    ses.emit('will-download', {}, itemAgent, agentGuest)
    ses.emit('will-download', {}, itemHuman, humanGuest)

    const humanDecision = await registeredHandler!({
      guid: 'guid-2',
      url: 'https://example.com/report.pdf',
      urlChain: ['https://example.com/report.pdf'],
      suggestedFilename: 'report.pdf',
      mimeType: 'application/pdf',
      totalBytes: 100,
      webContentsId: humanGuest.id,
      dangerType: 'not-dangerous',
      insecureStatus: 'safe'
    })
    expect(humanDecision).toEqual({ action: 'prompt' })

    const safeDecision = await registeredHandler!({
      guid: 'guid-1',
      url: 'https://example.com/report.pdf',
      urlChain: ['https://example.com/report.pdf'],
      suggestedFilename: '../../evil.pdf',
      mimeType: 'application/pdf',
      totalBytes: 100,
      webContentsId: agentGuest.id,
      dangerType: 'not-dangerous',
      insecureStatus: 'safe'
    })
    expect(safeDecision.action).toBe('allow')
    expect(safeDecision.savePath).toBe(path.join(downloadDir, 'evil.pdf'))

    const exeDecision = await registeredHandler!({
      guid: 'guid-3',
      url: 'https://example.com/malware.dmg',
      urlChain: ['https://example.com/malware.dmg'],
      suggestedFilename: 'malware.dmg',
      mimeType: 'application/x-apple-diskimage',
      totalBytes: 100,
      webContentsId: agentGuest.id,
      dangerType: 'not-dangerous',
      insecureStatus: 'safe'
    })
    expect(exeDecision.action).toBe('cancel')

    dispose()
    expect(
      (ses as unknown as { setDownloadPolicyHandler: ReturnType<typeof vi.fn> }).setDownloadPolicyHandler
    ).toHaveBeenLastCalledWith(null)
  })

  it('tracks active downloads via webContents.download(), sanitizes collisions, and supports cancelDownload()', async () => {
    const downloadDir = makeDir()
    const manager = new BrowserDownloadManager(() => downloadDir)

    const items: ReturnType<typeof createMockDownloadItem>[] = []
    const guest = Object.assign(new EventEmitter(), {
      id: 77,
      isDestroyed: () => false,
      getURL: () => 'https://example.com/reports',
      download: vi.fn(async (opts: { url: string; savePath?: string }) => {
        const item = createMockDownloadItem({
          guid: `guid-${items.length + 1}`,
          url: opts.url,
          filename: path.basename(opts.savePath ?? 'report.pdf')
        })
        if (opts.savePath) item.setSavePath(opts.savePath)
        items.push(item)
        queueMicrotask(() => item._complete())
        return item
      })
    }) as unknown as Electron.WebContents

    const first = await manager.downloadFromGuest(guest, 'https://example.com/q1.pdf')
    const second = await manager.downloadFromGuest(guest, 'https://example.com/q1.pdf')
    expect(first.savedPath).toBe(path.join(downloadDir, 'q1.pdf'))
    expect(second.savedPath).toBe(path.join(downloadDir, 'q1-1.pdf'))
    expect(first.state).toBe('completed')
    expect(manager.listDownloads(guest.id)).toHaveLength(2)

    await expect(manager.downloadFromGuest(guest, 'https://other.com/q1.pdf')).rejects.toThrow('approval_required')
    await expect(manager.downloadFromGuest(guest, 'https://example.com/app.exe')).rejects.toThrow('download_blocked')

    // Verify cancellation of an in-progress download.
    const pendingItem = createMockDownloadItem({ guid: 'guid-pending' })
    const slowGuest = Object.assign(new EventEmitter(), {
      id: 88,
      isDestroyed: () => false,
      getURL: () => 'https://example.com/reports',
      download: vi.fn(async () => pendingItem)
    }) as unknown as Electron.WebContents

    const pendingPromise = manager.downloadFromGuest(slowGuest, 'https://example.com/slow.pdf')
    await new Promise((r) => setTimeout(r, 10))
    const list = manager.listDownloads(slowGuest.id)
    expect(list).toHaveLength(1)
    expect(manager.cancelDownload(list[0].downloadId)).toBe(true)
    const cancelledSummary = await pendingPromise
    expect(cancelledSummary.state).toBe('cancelled')
  })

  it('tracks standalone user downloads without charging agent byte quota and supports open/reveal/clear', async () => {
    const downloadDir = makeDir()
    let registeredHandler: ((details: any) => Promise<any>) | null = null
    const ses = Object.assign(new EventEmitter(), {
      setDownloadPolicyHandler: vi.fn((handler) => {
        registeredHandler = handler
      })
    }) as unknown as Electron.Session

    const manager = new BrowserDownloadManager(() => downloadDir)
    const events: number[] = []
    const unsubscribe = manager.subscribe((list) => events.push(list.length))
    const dispose = manager.attachSession(ses, () => false)

    const humanGuest = {
      id: 303,
      isDestroyed: () => false,
      getURL: () => 'https://example.com/'
    } as Electron.WebContents
    const item = createMockDownloadItem({ guid: 'guid-user-1', totalBytes: 500_000_000 })
    item.setSavePath(path.join(downloadDir, 'big-archive.zip'))
    ses.emit('will-download', {}, item, humanGuest)

    const decision = await registeredHandler!({
      guid: 'guid-user-1',
      url: 'https://example.com/big-archive.zip',
      urlChain: ['https://example.com/big-archive.zip'],
      suggestedFilename: 'big-archive.zip',
      mimeType: 'application/zip',
      totalBytes: 500_000_000,
      webContentsId: humanGuest.id,
      dangerType: 'not-dangerous',
      insecureStatus: 'safe'
    })
    expect(decision).toEqual({ action: 'prompt' })

    const listedBeforeDone = manager.listDownloads()
    expect(listedBeforeDone).toHaveLength(1)
    const downloadId = listedBeforeDone[0].downloadId
    expect(await manager.openDownload(downloadId)).toBe(false)

    item._complete()
    expect(manager.listDownloads()[0].state).toBe('completed')

    const openSpy = vi.spyOn(shell, 'openPath').mockResolvedValue('')
    const revealSpy = vi.spyOn(shell, 'showItemInFolder').mockImplementation(() => {})
    expect(await manager.openDownload(downloadId)).toBe(true)
    expect(openSpy).toHaveBeenCalledWith(path.join(downloadDir, 'big-archive.zip'))
    expect(manager.showDownloadInFolder(downloadId)).toBe(true)
    expect(revealSpy).toHaveBeenCalledWith(path.join(downloadDir, 'big-archive.zip'))

    expect(manager.clearCompletedDownloads()).toBe(1)
    expect(manager.listDownloads()).toEqual([])
    expect(events.length).toBeGreaterThanOrEqual(3)

    unsubscribe()
    dispose()
  })
})
