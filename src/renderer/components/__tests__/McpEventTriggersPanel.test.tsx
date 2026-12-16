import '@testing-library/jest-dom/vitest'
import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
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
  afterEach(() => vi.restoreAllMocks())

  it('renders triggers, handles Pause/Resume/Delete and global Kill Switch', async () => {
    const user = userEvent.setup()
    const listeners = new Map<string, Set<(data: unknown) => void>>()

    const requestSpy = vi.spyOn(ipcApi, 'request').mockImplementation(async (route: string) => {
      if (route === 'mcp.events.list_subscriptions') return [makeSub()]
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
    vi.spyOn(ipcApi, 'on').mockImplementation((event, callback) => {
      const handlers = listeners.get(event) ?? new Set()
      handlers.add(callback)
      listeners.set(event, handlers)
      return () => handlers.delete(callback)
    })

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

    await act(async () => {
      listeners
        .get('mcp.events.subscription_updated')
        ?.forEach((fn) => fn(makeSub({ status: 'circuit_open', lastError: 'Circuit breaker opened' })))
    })
    expect(screen.getByText(/Circuit breaker opened/)).toBeInTheDocument()

    const resumeBtn = screen.getByRole('button', { name: /Resume|恢复/i })
    await user.click(resumeBtn)
    expect(requestSpy).toHaveBeenCalledWith('mcp.events.resume_subscription', { subscriptionId: 'sub-1' })

    const deleteBtn = screen.getByRole('button', { name: /Delete|删除/i })
    await user.click(deleteBtn)
    expect(requestSpy).toHaveBeenCalledWith('mcp.events.delete_subscription', { subscriptionId: 'sub-1' })

    await act(async () => {
      listeners.get('mcp.events.subscription_updated')?.forEach((fn) => fn(makeSub({ status: 'completed' })))
    })
    // Catalog remains available in collapsible discovery section.
    expect(screen.getByTestId('mcp-event-catalog-section')).toBeInTheDocument()
    const toggleCatalogBtn = screen.getByRole('button', { name: /Available Events|可用事件/i })
    await user.click(toggleCatalogBtn)
    expect(screen.getByText(/GitHub MCP · issue\.opened/)).toBeInTheDocument()
  })
})
