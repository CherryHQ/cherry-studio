import { session as electronSession } from 'electron'

import { application } from '@application'
import { FillCredentialSchema, ListSavedCredentialsSchema } from '@main/ai/mcp/browserToolDefinitions'
import { getWebviewPartition, WebviewSecurityProfile } from '@shared/utils/webviewSecurity'

import type { BrowserPasswordManager } from '../../passwords/BrowserPasswordManager'
import { BrowserSessionError } from '../../session/BrowserSessionError'
import type { BrowserController } from '../browserController'
import { browserResult } from './result'
import { errorResponse } from './utils'

function resolvePasswordManager(controller: BrowserController): BrowserPasswordManager {
  return controller.getPasswordManager?.() ?? application.get('BrowserSessionService').passwords
}

function assertAgentBrowserPartition(guest: Electron.WebContents): void {
  const ordinary = electronSession.fromPartition(getWebviewPartition(WebviewSecurityProfile.AgentBrowser))
  if (guest.isDestroyed() || guest.session !== ordinary) {
    throw new BrowserSessionError('not_allowed')
  }
}

function getHttpOriginFromUrl(rawUrl: string): string | undefined {
  if (!rawUrl) return undefined
  try {
    const parsed = new URL(rawUrl)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.origin : undefined
  } catch {
    return undefined
  }
}

export async function handleListSavedCredentials(controller: BrowserController, args: unknown, signal?: AbortSignal) {
  let parsed: ReturnType<typeof ListSavedCredentialsSchema.parse>
  try {
    parsed = ListSavedCredentialsSchema.parse(args ?? {})
  } catch (error) {
    return errorResponse(error instanceof Error ? error : String(error))
  }
  const { origin, tabId, privateMode } = parsed
  if (privateMode) {
    return errorResponse(new BrowserSessionError('not_allowed'))
  }
  return browserResult(controller, { tabId, privateMode }, signal, async (session) => {
    assertAgentBrowserPartition(session.guest)
    const manager = resolvePasswordManager(controller)
    const tabOrigin = getHttpOriginFromUrl(session.guest.getURL())
    if (!tabOrigin) {
      return {
        supported: manager.isSupported,
        credentials: []
      }
    }
    if (origin?.trim()) {
      const requestedOrigin = getHttpOriginFromUrl(origin.trim())
      if (requestedOrigin !== tabOrigin) {
        throw new BrowserSessionError('not_allowed')
      }
    }
    const { supported, credentials } = await manager.listSummaries(tabOrigin)
    return {
      supported,
      credentials: credentials
        .filter((item) => !item.blockedByUser)
        .map((item) => ({
          id: item.id,
          origin: item.origin,
          username: item.username,
          ...(item.displayName ? { displayName: item.displayName } : {}),
          createdAt: item.createdAt,
          ...(item.lastUsedAt !== undefined ? { lastUsedAt: item.lastUsedAt } : {})
        }))
    }
  })
}

export async function handleFillCredential(controller: BrowserController, args: unknown, signal?: AbortSignal) {
  let parsed: ReturnType<typeof FillCredentialSchema.parse>
  try {
    parsed = FillCredentialSchema.parse(args ?? {})
  } catch (error) {
    return errorResponse(error instanceof Error ? error : String(error))
  }
  const { credentialId, frameId, processId, submit, tabId, privateMode } = parsed
  if (privateMode) {
    return errorResponse(new BrowserSessionError('not_allowed'))
  }
  return browserResult(controller, { tabId, privateMode }, signal, async (session) => {
    assertAgentBrowserPartition(session.guest)
    const manager = resolvePasswordManager(controller)
    const outcome = await manager.fillSavedCredentialForAgent(session.guest, {
      credentialId,
      frameId,
      processId,
      submit
    })
    return outcome.reason ? { filled: outcome.filled, reason: outcome.reason } : { filled: outcome.filled }
  })
}
