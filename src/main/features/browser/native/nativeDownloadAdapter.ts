import { randomUUID } from 'node:crypto'

import type {
  NativeDownloadOptions,
  NativeDownloadPolicyDecision,
  NativeDownloadPolicyDetails,
  NativeSessionDownloads
} from './browserApiContract'

type ForkDownloadItem = Electron.DownloadItem & {
  getGuid?: () => string
  getDangerType?: () => string
  getInsecureDownloadStatus?: () => string
  getHash?: () => string
  getOriginalUrl?: () => string
  getTargetDisposition?: () => string
  getReceivedBytes?: () => number
  getTotalBytes?: () => number
  getMimeType?: () => string
  getURL?: () => string
  getURLChain?: () => string[]
  getState?: () => 'progressing' | 'completed' | 'cancelled' | 'interrupted'
  getSavePath?: () => string
}

type ForkWebContents = Electron.WebContents & {
  download?: (options: NativeDownloadOptions) => Promise<Electron.DownloadItem>
}

type ForkSession = Electron.Session & {
  setDownloadPolicyHandler?: (
    handler:
      | ((details: NativeDownloadPolicyDetails) => Promise<NativeDownloadPolicyDecision> | NativeDownloadPolicyDecision)
      | null
  ) => void
  downloads?: NativeSessionDownloads
}

export interface NativeDownloadMetadata {
  guid: string
  url: string
  originalUrl: string
  filename: string
  mimeType: string
  savedPath: string
  state: 'progressing' | 'completed' | 'cancelled' | 'interrupted'
  totalBytes: number
  receivedBytes: number
  dangerType: string
  insecureStatus: string
  sha256: string
}

export function readNativeDownloadMetadata(item: Electron.DownloadItem, fallbackId?: string): NativeDownloadMetadata {
  const forkItem = item as ForkDownloadItem
  const guid = typeof forkItem.getGuid === 'function' ? forkItem.getGuid() : (fallbackId ?? randomUUID())
  const url = typeof forkItem.getURL === 'function' ? forkItem.getURL() : ''
  const originalUrl = typeof forkItem.getOriginalUrl === 'function' ? forkItem.getOriginalUrl() : url
  const savedPath = typeof forkItem.getSavePath === 'function' ? forkItem.getSavePath() : ''
  const rawState = typeof forkItem.getState === 'function' ? forkItem.getState() : 'progressing'
  const state =
    rawState === 'completed' || rawState === 'cancelled' || rawState === 'interrupted' ? rawState : 'progressing'

  return {
    guid,
    url,
    originalUrl,
    filename: typeof forkItem.getFilename === 'function' ? forkItem.getFilename() : 'download',
    mimeType: typeof forkItem.getMimeType === 'function' ? forkItem.getMimeType() : '',
    savedPath,
    state,
    totalBytes: typeof forkItem.getTotalBytes === 'function' ? Math.max(0, forkItem.getTotalBytes()) : 0,
    receivedBytes: typeof forkItem.getReceivedBytes === 'function' ? Math.max(0, forkItem.getReceivedBytes()) : 0,
    dangerType: typeof forkItem.getDangerType === 'function' ? forkItem.getDangerType() : 'not-dangerous',
    insecureStatus:
      typeof forkItem.getInsecureDownloadStatus === 'function' ? forkItem.getInsecureDownloadStatus() : 'unknown',
    sha256: typeof forkItem.getHash === 'function' ? forkItem.getHash() : ''
  }
}

export function attachMaxBytesWatcher(item: Electron.DownloadItem, maxBytes: number): () => void {
  if (maxBytes <= 0) return () => {}
  const check = () => {
    const received = typeof item.getReceivedBytes === 'function' ? item.getReceivedBytes() : 0
    const total = typeof item.getTotalBytes === 'function' ? item.getTotalBytes() : 0
    if (received > maxBytes || (total > 0 && total > maxBytes)) {
      item.cancel()
    }
  }
  const onUpdated = () => check()
  const onDone = () => cleanup()
  const cleanup = () => {
    item.removeListener('updated', onUpdated)
    item.removeListener('done', onDone)
  }
  item.on('updated', onUpdated)
  item.once('done', onDone)
  check()
  return cleanup
}

export function installDownloadPolicyHandler(
  ses: Electron.Session,
  handler: (
    details: NativeDownloadPolicyDetails
  ) => Promise<NativeDownloadPolicyDecision> | NativeDownloadPolicyDecision
): () => void {
  const forkSession = ses as ForkSession
  if (typeof forkSession.setDownloadPolicyHandler === 'function') {
    forkSession.setDownloadPolicyHandler(handler)
    return () => {
      forkSession.setDownloadPolicyHandler?.(null)
    }
  }

  // Fallback for upstream Electron: synchronously assign savePath/cancel in will-download
  // when handler returns a synchronous decision, preventing blocking OS save dialogs.
  const onWillDownload = (_event: Electron.Event, item: Electron.DownloadItem, wc: Electron.WebContents) => {
    if (typeof item.getSavePath === 'function' && item.getSavePath()) return
    const meta = readNativeDownloadMetadata(item)
    const forkItem = item as ForkDownloadItem
    const details: NativeDownloadPolicyDetails = {
      guid: meta.guid,
      url: meta.url,
      urlChain: typeof forkItem.getURLChain === 'function' ? forkItem.getURLChain() : meta.url ? [meta.url] : [],
      suggestedFilename: meta.filename,
      mimeType: meta.mimeType,
      totalBytes: meta.totalBytes,
      webContentsId: wc && !wc.isDestroyed() ? wc.id : undefined,
      dangerType: meta.dangerType,
      insecureStatus: meta.insecureStatus
    }
    const result = handler(details)
    if (result instanceof Promise) {
      void result
        .then((decision) => {
          if (decision.action === 'allow') {
            if (decision.savePath) item.setSavePath(decision.savePath)
            if (decision.maxBytes) attachMaxBytesWatcher(item, decision.maxBytes)
          } else if (decision.action === 'cancel') {
            item.cancel()
          }
        })
        .catch(() => item.cancel())
      return
    }
    if (result.action === 'allow') {
      if (result.savePath) item.setSavePath(result.savePath)
      if (result.maxBytes) attachMaxBytesWatcher(item, result.maxBytes)
    } else if (result.action === 'cancel') {
      item.cancel()
    }
  }

  ses.on('will-download', onWillDownload)
  return () => {
    ses.removeListener('will-download', onWillDownload)
  }
}

export async function startWebContentsDownload(
  wc: Electron.WebContents,
  options: NativeDownloadOptions,
  signal?: AbortSignal
): Promise<Electron.DownloadItem> {
  signal?.throwIfAborted()
  const forkWc = wc as ForkWebContents
  if (typeof forkWc.download === 'function') {
    const downloadPromise = forkWc.download(options)
    if (!signal) {
      return downloadPromise
    }

    return new Promise<Electron.DownloadItem>((resolve, reject) => {
      let settled = false
      const onAbort = () => {
        if (settled) return
        settled = true
        void downloadPromise
          .then((item) => {
            try {
              item.cancel()
            } catch {
              // Ignore cancellation failure if item already settled.
            }
          })
          .catch(() => {})
        reject(signal.reason ?? new Error('Download aborted'))
      }
      signal.addEventListener('abort', onAbort, { once: true })
      downloadPromise.then(
        (item) => {
          signal.removeEventListener('abort', onAbort)
          if (settled) {
            try {
              item.cancel()
            } catch {
              // Ignore cancellation failure if item already settled.
            }
            return
          }
          settled = true
          resolve(item)
        },
        (error) => {
          signal.removeEventListener('abort', onAbort)
          if (settled) return
          settled = true
          reject(error)
        }
      )
    })
  }

  return new Promise<Electron.DownloadItem>((resolve, reject) => {
    const ses = wc.session
    const timer = setTimeout(() => {
      cleanup()
      reject(new Error(`Timed out waiting for download to start: ${options.url}`))
    }, 10_000)

    const onAbort = () => {
      cleanup()
      reject(signal?.reason ?? new Error('Download aborted'))
    }

    const onWillDownload = (_event: Electron.Event, item: Electron.DownloadItem, guest: Electron.WebContents) => {
      if (guest !== wc) return
      if (options.savePath) item.setSavePath(options.savePath)
      if (options.maxBytes) attachMaxBytesWatcher(item, options.maxBytes)
      cleanup()
      resolve(item)
    }

    const cleanup = () => {
      clearTimeout(timer)
      ses.removeListener('will-download', onWillDownload)
      signal?.removeEventListener('abort', onAbort)
    }

    ses.on('will-download', onWillDownload)
    signal?.addEventListener('abort', onAbort, { once: true })
    try {
      wc.downloadURL(options.url, options.headers ? { headers: options.headers } : undefined)
    } catch (error) {
      cleanup()
      reject(error)
    }
  })
}

export function listNativeSessionDownloads(ses: Electron.Session): Electron.DownloadItem[] {
  const forkSession = ses as ForkSession
  if (forkSession.downloads && typeof forkSession.downloads.getAll === 'function') {
    return forkSession.downloads.getAll()
  }
  return []
}
