import { application } from '@application'
import { CancelDownloadSchema, DownloadSchema, ListDownloadsSchema } from '@main/ai/mcp/browserToolDefinitions'

import type { BrowserDownloadManager } from '../../download/BrowserDownloadManager'
import type { BrowserController } from '../browserController'
import { browserResult } from './result'

function resolveDownloadManager(controller: BrowserController): BrowserDownloadManager {
  return controller.getDownloadManager?.() ?? application.get('BrowserSessionService').downloads
}

export async function handleDownload(controller: BrowserController, args: unknown, signal?: AbortSignal) {
  const { url, tabId, privateMode, timeout } = DownloadSchema.parse(args)
  return browserResult(controller, { tabId, privateMode }, signal, async (session, options) => {
    const manager = resolveDownloadManager(controller)
    const download = await manager.downloadFromGuest(session.guest, url, {
      timeout,
      signal: options.signal
    })
    return { download }
  })
}

export async function handleListDownloads(controller: BrowserController, args: unknown, signal?: AbortSignal) {
  const { tabId, privateMode } = ListDownloadsSchema.parse(args ?? {})
  return browserResult(controller, { tabId, privateMode }, signal, async (session) => {
    const manager = resolveDownloadManager(controller)
    return {
      downloads: manager.listDownloads(session.guest.isDestroyed() ? undefined : session.guest.id)
    }
  })
}

export async function handleCancelDownload(controller: BrowserController, args: unknown, signal?: AbortSignal) {
  const { downloadId, tabId, privateMode } = CancelDownloadSchema.parse(args)
  return browserResult(controller, { tabId, privateMode }, signal, async () => {
    const manager = resolveDownloadManager(controller)
    return {
      downloadId,
      cancelled: manager.cancelDownload(downloadId)
    }
  })
}
