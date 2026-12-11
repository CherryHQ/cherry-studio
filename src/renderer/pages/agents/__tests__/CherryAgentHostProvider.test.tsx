import { MockDataApiUtils } from '@test-mocks/renderer/DataApiService'
import { MockUseDataApiUtils, mockUseInvalidateCache } from '@test-mocks/renderer/useDataApi'
import { render } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { type AgentHostCapabilities, useAgentHost } from '@cherrystudio/plugin-sdk/ui/agent'
import { DataApiErrorFactory } from '@shared/data/api/errors'

const mocks = vi.hoisted(() => ({
  ipcRequest: vi.fn(),
  closeConversationTabs: vi.fn(),
  popupShow: vi.fn(),
  routerNavigate: vi.fn(),
  invalidateCache: vi.fn()
}))

vi.mock('@tanstack/react-router', () => ({
  useRouter: () => ({ navigate: mocks.routerNavigate })
}))

vi.mock('@renderer/ipc', () => ({
  ipcApi: { request: mocks.ipcRequest, on: vi.fn(() => () => {}) }
}))

vi.mock('@renderer/hooks/tab', () => ({
  useCloseConversationTabs: () => mocks.closeConversationTabs
}))

vi.mock('@renderer/components/chat/DeleteConversationOwnerConfirmDialog', () => ({
  permanentDeletePopup: { show: mocks.popupShow }
}))

vi.mock('@renderer/hooks/agent/useSession', () => ({
  useSession: () => ({ session: undefined, isLoading: false })
}))

vi.mock('../AgentChat', () => ({
  default: () => null
}))

vi.mock('../useAgentConversationBootstrap', () => ({
  useAgentConversationBootstrap: () => ({ mode: 'empty' })
}))

import { CherryAgentHostProvider } from '../CherryAgentHostProvider'

function Probe({ onReady }: { readonly onReady: (caps: AgentHostCapabilities) => void }) {
  const caps = useAgentHost()
  if (caps) onReady(caps)
  return null
}

function mountProvider(): AgentHostCapabilities {
  let captured: AgentHostCapabilities | null = null
  render(
    <CherryAgentHostProvider>
      <Probe onReady={(caps) => (captured = caps)} />
    </CherryAgentHostProvider>
  )
  if (!captured) throw new Error('AgentHostCapabilities not provided')
  return captured
}

describe('CherryAgentHostProvider.deleteSessionWithCleanup', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    MockDataApiUtils.resetMocks()
    MockUseDataApiUtils.resetMocks()
    mocks.invalidateCache.mockResolvedValue(undefined)
    mockUseInvalidateCache.mockReturnValue(mocks.invalidateCache)
  })

  it('opens permanentDeletePopup with workspace & environment and permanently deletes session on confirm', async () => {
    const workspace = { id: 'ws-1', type: 'user', name: 'cherry-studio', path: '/repo' }
    const environment = {
      id: 'env-1',
      workspaceId: 'ws-1',
      pluginId: 'builtin.vcs',
      provisionerId: 'worktree',
      name: 'pr/27180-fix',
      path: '/worktrees/pr-27180',
      releasedAt: null,
      createdAt: '2026-12-10T00:00:00Z',
      updatedAt: '2026-12-10T00:00:00Z'
    }
    MockDataApiUtils.setCustomResponse('/agent-sessions/sess-1', 'GET', {
      id: 'sess-1',
      agentId: 'agent-1',
      name: 'PR #27180: fix(channels)',
      workspaceId: 'ws-1',
      workspace,
      environmentId: 'env-1',
      environment,
      orderKey: 'a',
      lastActivityAt: '2026-12-10T00:00:00Z',
      createdAt: '2026-12-10T00:00:00Z',
      updatedAt: '2026-12-10T00:00:00Z'
    })
    mocks.ipcRequest.mockResolvedValue({ deletedIds: ['sess-1'] })
    mocks.popupShow.mockImplementation(async (params: { readonly action: () => Promise<void> }) => {
      await params.action()
      return true
    })

    const caps = mountProvider()
    const deleted = await caps.deleteSessionWithCleanup!('sess-1')

    expect(deleted).toBe(true)
    expect(mocks.popupShow).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'conversation',
        target: 'session',
        workspace,
        environment,
        sessionId: 'sess-1',
        name: 'PR #27180: fix(channels)'
      })
    )
    expect(mocks.ipcRequest).toHaveBeenCalledWith('ai.agent.session.delete_permanently', {
      sessionIds: ['sess-1']
    })
    expect(mocks.closeConversationTabs).toHaveBeenCalledWith('agents', ['sess-1'])
    expect(mocks.invalidateCache).toHaveBeenCalledWith([
      '/agent-sessions',
      '/agent-workspaces',
      '/pins',
      '/agent-channels'
    ])
  })

  it('returns false without deleting when the user cancels the confirmation popup', async () => {
    MockDataApiUtils.setCustomResponse('/agent-sessions/sess-2', 'GET', {
      id: 'sess-2',
      agentId: 'agent-1',
      name: 'PR #27182',
      workspaceId: 'ws-1',
      workspace: { id: 'ws-1', type: 'user', name: 'cherry-studio', path: '/repo' },
      environmentId: null,
      environment: null,
      orderKey: 'b',
      lastActivityAt: '2026-12-10T00:00:00Z',
      createdAt: '2026-12-10T00:00:00Z',
      updatedAt: '2026-12-10T00:00:00Z'
    })
    mocks.popupShow.mockResolvedValue(false)

    const caps = mountProvider()
    const deleted = await caps.deleteSessionWithCleanup!('sess-2')

    expect(deleted).toBe(false)
    expect(mocks.ipcRequest).not.toHaveBeenCalled()
    expect(mocks.closeConversationTabs).not.toHaveBeenCalled()
  })

  it('resolves true without opening the popup when the session is already gone (404)', async () => {
    MockDataApiUtils.setErrorResponse(
      '/agent-sessions/sess-missing',
      'GET',
      DataApiErrorFactory.notFound('agent-session', 'sess-missing')
    )

    const caps = mountProvider()
    const deleted = await caps.deleteSessionWithCleanup!('sess-missing')

    expect(deleted).toBe(true)
    expect(mocks.popupShow).not.toHaveBeenCalled()
    expect(mocks.invalidateCache).toHaveBeenCalledWith(['/agent-sessions', '/agent-workspaces'])
  })
})
