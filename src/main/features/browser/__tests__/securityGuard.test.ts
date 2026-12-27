import { session } from 'electron'
import { describe, expect, it, vi } from 'vitest'

import { executeBrowserOperation } from '../automation'
import type { BrowserController } from '../mcp/browserController'
import { handleDownload } from '../mcp/tools/download'
import { handleExecute } from '../mcp/tools/execute'
import { handleInteraction } from '../mcp/tools/interact'
import { handleSnapshot } from '../mcp/tools/snapshot'
import { createGuest } from './guestFixture'

function createMockController(securityLevel: 'secure' | 'dangerous') {
  const { guest, mock } = createGuest(10)
  Object.assign(mock, {
    getSecurityState: vi.fn(() => ({
      level: securityLevel,
      schemeIsCryptographic: true,
      certStatus: securityLevel === 'dangerous' ? ['authority-invalid'] : [],
      displayedMixedContent: false,
      ranMixedContent: false,
      maliciousContentStatus: securityLevel === 'dangerous' ? 'phishing' : 'none'
    }))
  })

  const session = {
    guest,
    pendingDialog: undefined,
    takeEvents: () => ({}),
    run: async <T>(fn: () => Promise<T>) => fn(),
    send: vi.fn(async () => ({})),
    snapshot: vi.fn(async () => ({ text: '- document "Test"', snapshot: { truncated: false } }))
  }

  const controller = {
    getSession: vi.fn(async () => ({ tabId: 'tab-1', session })),
    takeNewTabId: vi.fn(async () => undefined),
    execute: vi.fn(async () => 'ok')
  } as unknown as BrowserController

  return { controller, session }
}

describe('Browser Use securityState guards', () => {
  it('surfaces securityLevel on tool responses and blocks mutating actions on dangerous pages', async () => {
    const { controller } = createMockController('dangerous')

    const snap = await handleSnapshot(controller, {})
    const snapPayload = JSON.parse((snap.content[0] as { text: string }).text)
    expect(snapPayload.securityLevel).toBe('dangerous')

    const clickRes = await handleInteraction('click', controller, { ref: 'e1' })
    expect(clickRes.isError).toBe(true)
    const clickPayload = JSON.parse((clickRes.content[0] as { text: string }).text)
    expect(clickPayload.error).toBe('unsafe_page')

    const execRes = await handleExecute(controller, { code: '1 + 1' })
    expect(execRes.isError).toBe(true)
    const execPayload = JSON.parse((execRes.content[0] as { text: string }).text)
    expect(execPayload.error).toBe('unsafe_page')
  })

  it('allows execute and reports secure level when security state is safe', async () => {
    const { controller } = createMockController('secure')
    const execRes = await handleExecute(controller, { code: '1 + 1' })
    expect(execRes.isError).toBeFalsy()
    expect(execRes.content[0]).toEqual({ type: 'text', text: 'ok' })
  })

  it('blocks mutating conversation automation operations on dangerous pages and exposes securityLevel', async () => {
    const { controller, session: mockSession } = createMockController('dangerous')
    await expect(
      executeBrowserOperation(controller, 'evaluate', { code: '1+1' }, 'tab-1', new AbortController().signal)
    ).rejects.toThrow('unsafe_page')
    await expect(
      executeBrowserOperation(controller, 'click', { ref: 'e1' }, 'tab-1', new AbortController().signal)
    ).rejects.toThrow('unsafe_page')
    await expect(
      executeBrowserOperation(
        controller,
        'callWebTool',
        { toolId: 't1', args: {} },
        'tab-1',
        new AbortController().signal
      )
    ).rejects.toThrow('unsafe_page')

    const snap = await executeBrowserOperation(controller, 'getAXState', {}, 'tab-1', new AbortController().signal)
    expect(snap.value.securityLevel).toBe('dangerous')
    expect(mockSession.snapshot).toHaveBeenCalled()
  })

  it('rejects explicit download tools outside AgentBrowser partition or without getDownloadManager', async () => {
    const { guest } = createGuest(11)
    const makeSession = (g: Electron.WebContents) => ({
      guest: g,
      pendingDialog: undefined,
      takeEvents: () => ({}),
      run: async <T>(fn: () => Promise<T>) => fn()
    })
    const noManagerController = {
      getSession: vi.fn(async () => ({ tabId: 'tab-1', session: makeSession(guest) })),
      takeNewTabId: vi.fn(async () => undefined)
    } as unknown as BrowserController

    const noMgrRes = await handleDownload(noManagerController, { url: 'https://example.com/a.pdf' })
    expect(noMgrRes.isError).toBe(true)
    expect(JSON.parse((noMgrRes.content[0] as { text: string }).text).error).toBe('not_allowed')

    const wrongSessionGuest = {
      ...guest,
      session: session.fromPartition('persist:default')
    } as unknown as Electron.WebContents
    const wrongPartitionController = {
      getSession: vi.fn(async () => ({ tabId: 'tab-1', session: makeSession(wrongSessionGuest) })),
      takeNewTabId: vi.fn(async () => undefined),
      getDownloadManager: vi.fn(() => ({}))
    } as unknown as BrowserController

    const wrongPartRes = await handleDownload(wrongPartitionController, { url: 'https://example.com/a.pdf' })
    expect(wrongPartRes.isError).toBe(true)
    expect(JSON.parse((wrongPartRes.content[0] as { text: string }).text).error).toBe('not_allowed')
  })

  it('routes automation listSavedCredentials and approval-gated fillCredential, and blocks evaluate while populated', async () => {
    const { guest, mock } = createGuest(21)
    let populated = false
    Object.assign(mock, {
      session: session.fromPartition('persist:agent-browser'),
      getURL: () => 'https://app.example.com/login',
      getSecurityState: vi.fn(() => ({
        level: 'secure',
        schemeIsCryptographic: true,
        certStatus: [],
        displayedMixedContent: false,
        ranMixedContent: false,
        maliciousContentStatus: 'none'
      }))
    })
    const browserSession = {
      guest,
      pendingDialog: undefined,
      takeEvents: () => ({}),
      run: async <T>(fn: () => Promise<T>) => fn()
    }
    const passwordManager = {
      isSupported: true,
      listSummaries: vi.fn(async () => ({
        supported: true,
        credentials: [
          {
            id: 'cred-1',
            origin: 'https://app.example.com',
            username: 'alice',
            createdAt: 100,
            blockedByUser: false,
            password: 'NEVER_EXPOSED_SECRET'
          }
        ]
      })),
      fillSavedCredentialForAgent: vi.fn(async () => {
        populated = true
        return { filled: true }
      }),
      isGuestCredentialPopulated: vi.fn(() => populated)
    }
    const requestCredentialApproval = vi.fn(async () => true)
    const controller = {
      getSession: vi.fn(async () => ({ tabId: 'tab-1', session: browserSession })),
      takeNewTabId: vi.fn(async () => undefined),
      execute: vi.fn(async () => 'ok'),
      getPasswordManager: () => passwordManager,
      requestCredentialApproval
    } as unknown as BrowserController

    const listed = await executeBrowserOperation(
      controller,
      'listSavedCredentials',
      {},
      'tab-1',
      new AbortController().signal
    )
    expect(listed.value).toEqual({
      supported: true,
      credentials: [{ id: 'cred-1', origin: 'https://app.example.com', username: 'alice', createdAt: 100 }]
    })
    expect(JSON.stringify(listed.value)).not.toContain('NEVER_EXPOSED_SECRET')

    // Denied approval rejects fail-closed with approval_required.
    requestCredentialApproval.mockResolvedValueOnce(false)
    await expect(
      executeBrowserOperation(
        controller,
        'fillCredential',
        { credentialId: 'cred-1' },
        'tab-1',
        new AbortController().signal
      )
    ).rejects.toThrow('approval_required')
    expect(passwordManager.fillSavedCredentialForAgent).not.toHaveBeenCalled()

    // Approved fill succeeds and then blocks evaluate on the credential-populated guest (P2).
    const filled = await executeBrowserOperation(
      controller,
      'fillCredential',
      { credentialId: 'cred-1', submit: true },
      'tab-1',
      new AbortController().signal
    )
    expect(filled.value).toEqual({ filled: true })
    await expect(
      executeBrowserOperation(
        controller,
        'evaluate',
        { code: 'document.cookie' },
        'tab-1',
        new AbortController().signal
      )
    ).rejects.toThrow('not_allowed')
  })
})
