import { describe, expect, it, vi } from 'vitest'

import type { BrowserController } from '../mcp/browserController'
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
    snapshot: vi.fn(async () => ({ text: '- document "Test"' }))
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
})
