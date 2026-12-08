import { session as electronSession } from 'electron'

import { CancelDownloadSchema, DownloadSchema, ListDownloadsSchema } from '@main/ai/mcp/browserToolDefinitions'
import { getWebviewPartition, WebviewSecurityProfile } from '@shared/utils/webviewSecurity'

import type { BrowserDownloadManager } from '../../download/BrowserDownloadManager'
import { BrowserSessionError } from '../../session/BrowserSessionError'
import type { BrowserController } from '../browserController'
import { browserResult } from './result'

function resolveDownloadManager(controller: BrowserController, guest: Electron.WebContents): BrowserDownloadManager {
  const manager = controller.getDownloadManager?.()
  if (!manager) {
    throw new BrowserSessionError('not_allowed')
  }
  const agentPartition = electronSession.fromPartition(getWebviewPartition(WebviewSecurityProfile.AgentBrowser))
  if (guest.isDestroyed() || guest.session !== agentPartition) {
    throw new BrowserSessionError('not_allowed')
  }
  return manager
}

export async function handleDownload(controller: BrowserController, args: unknown, signal?: AbortSignal) {
  const { url, tabId, privateMode, timeout } = DownloadSchema.parse(args)
  return browserResult(controller, { tabId, privateMode }, signal, async (session, options) => {
    const manager = resolveDownloadManager(controller, session.guest)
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
    const manager = resolveDownloadManager(controller, session.guest)
    return {
      downloads: manager.listDownloads(session.guest.isDestroyed() ? undefined : session.guest.id)
    }
  })
}

export async function handleCancelDownload(controller: BrowserController, args: unknown, signal?: AbortSignal) {
  const { downloadId, tabId, privateMode } = CancelDownloadSchema.parse(args)
  return browserResult(controller, { tabId, privateMode }, signal, async (session) => {
    const manager = resolveDownloadManager(controller, session.guest)
    return {
      downloadId,
      cancelled: manager.cancelDownload(downloadId)
    }
  })
}
