import '@testing-library/jest-dom/vitest'
import { MockUseDataApiUtils, mockUseQuery } from '@test-mocks/renderer/useDataApi'
import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { ipcApi } from '@renderer/ipc'
import type { McpEventSubscriptionSummary } from '@shared/types/mcpEvents'

import { McpEventTriggersPanel } from '../McpEventTriggersPanel'

vi.unmock('@cherrystudio/ui')

function makeSub(overrides: Partial<McpEventSubscriptionSummary> = {}): McpEventSubscriptionSummary {
  const now = Date.now()
  return {
    id: 'sub-1',
    scope: 'agent',
    agentId: 'agent-1',
    sessionId: null,
    serverId: 'srv-1',
    serverName: 'GitHub MCP',
    eventName: 'issue.opened',
    deliveryMode: 'push',
    lifecycle: 'persistent',
    expiresAt: null,
    debounceMs: 3000,
    instruction: 'Triage new issue',
    reuseSession: false,
    permissionProfile: 'readonly_notify',
    consecutiveAutoFires: 2,
    status: 'active',
    lastError: null,
    lastFiredAt: now,
    createdAt: now,
    updatedAt: now,
    ...overrides
  }
}

describe('McpEventTriggersPanel', () => {
  afterEach(() => {
    MockUseDataApiUtils.resetMocks()
    vi.restoreAllMocks()
  })

  it('renders triggers, handles Pause/Resume/Delete and global Kill Switch', async () => {
    const user = userEvent.setup()
    const defaultQueryImpl = mockUseQuery.getMockImplementation()
    let currentSubs: McpEventSubscriptionSummary[] = [makeSub()]

    try {
      mockUseQuery.mockImplementation((path: any) => {
        const [, bump] = useState(0)
        if (path === '/mcp-event-subscriptions') {
          return {
            data: currentSubs,
            isLoading: false,
            isRefreshing: false,
            error: undefined,
            refetch: vi.fn(async () => {
              bump((n) => n + 1)
              return currentSubs
            }),
            mutate: vi.fn()
          }
        }
        return defaultQueryImpl ? defaultQueryImpl(path) : ({ data: undefined, isLoading: false } as any)
      })

      const requestSpy = vi.spyOn(ipcApi, 'request').mockImplementation(async (route: string) => {
        if (route === 'mcp.events.list_catalog') {
          return [
            {
              serverId: 'srv-1',
              serverName: 'GitHub MCP',
              name: 'issue.opened',
              supported: true,
              preferredMode: 'push'
            }
          ]
        }
        if (route === 'mcp.events.pause_subscription') return true
        if (route === 'mcp.events.resume_subscription') return true
        if (route === 'mcp.events.delete_subscription') return true
        if (route === 'mcp.events.kill_all') return 1
        return null
      })
      vi.spyOn(ipcApi, 'on').mockImplementation(() => () => {})

      const onSelect = vi.fn()
      render(<McpEventTriggersPanel selectedSubscriptionId={null} onSelect={onSelect} />)

      await waitFor(() => {
        expect(screen.getByTestId('mcp-event-triggers-panel')).toBeInTheDocument()
        expect(screen.getByText(/GitHub MCP · issue\.opened/)).toBeInTheDocument()
      })

      await user.click(screen.getByRole('button', { name: /GitHub MCP · issue\.opened/ }))
      expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ id: 'sub-1' }))

      const killBtn = screen.getByRole('button', { name: /Pause all|全部暂停/i })
      await user.click(killBtn)
      expect(requestSpy).toHaveBeenCalledWith('mcp.events.kill_all')

      currentSubs = [
        makeSub({ status: 'circuit_open', lastError: 'Circuit breaker opened', updatedAt: Date.now() + 1 })
      ]
      await act(async () => {
        MockUseDataApiUtils.emitDataChange([
          { endpoint: '/mcp-event-subscriptions', kind: 'membership', entityIds: ['sub-1'] }
        ])
      })
      expect(screen.getByText(/Circuit breaker opened/)).toBeInTheDocument()

      const resumeBtn = screen.getByRole('button', { name: /Resume|恢复/i })
      await user.click(resumeBtn)
      expect(requestSpy).toHaveBeenCalledWith('mcp.events.resume_subscription', { subscriptionId: 'sub-1' })

      const deleteBtn = screen.getByRole('button', { name: /Delete|删除/i })
      await user.click(deleteBtn)
      expect(requestSpy).toHaveBeenCalledWith('mcp.events.delete_subscription', { subscriptionId: 'sub-1' })

      currentSubs = [makeSub({ status: 'completed', updatedAt: Date.now() + 2 })]
      await act(async () => {
        MockUseDataApiUtils.emitDataChange([
          { endpoint: '/mcp-event-subscriptions', kind: 'membership', entityIds: ['sub-1'] }
        ])
      })
      // Catalog remains available in collapsible discovery section.
      expect(screen.getByTestId('mcp-event-catalog-section')).toBeInTheDocument()
      const toggleCatalogBtn = screen.getByRole('button', { name: /Available Events|可用事件/i })
      await user.click(toggleCatalogBtn)
      expect(screen.getByText(/GitHub MCP · issue\.opened/)).toBeInTheDocument()
    } finally {
      if (defaultQueryImpl) mockUseQuery.mockImplementation(defaultQueryImpl)
    }
  })
})
