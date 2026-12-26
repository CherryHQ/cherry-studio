import '@testing-library/jest-dom/vitest'
import { MockDataApiUtils } from '@test-mocks/renderer/DataApiService'
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import { Activity } from 'react'
import { SWRConfig } from 'swr'
import { afterEach, expect, it, vi } from 'vitest'

import { dataApiService } from '@data/DataApiService'
import i18n from '@renderer/i18n/resolver'
import type { McpEventSubscriptionSummary } from '@shared/types/mcpEvents'

import { getAutomationsSummary, SessionAutomationsList } from '../SessionAutomationsSection'
import { SessionMcpActivityProvider, useOptionalSessionMcpActivity } from '../SessionMcpConnectorsSection'

vi.unmock('@data/hooks/useDataApi')
vi.unmock('@cherrystudio/ui')
vi.mock('@renderer/hooks/agent/useAgent', () => ({ useAgent: () => ({ agent: { mcps: [] } }) }))
vi.mock('@renderer/hooks/useMcpServer', () => ({ useMcpServers: () => ({ mcpServers: [], isLoading: false }) }))

function Automations() {
  const activity = useOptionalSessionMcpActivity()!
  return (
    <>
      <output>{getAutomationsSummary([], activity.watches, i18n.t)}</output>
      <SessionAutomationsList watches={activity.watches} />
    </>
  )
}

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

// A server change while Work is hidden must replace the retained active watch on return.
it('refreshes watches after Activity hides their change notification', async () => {
  const active = {
    id: 'watch-1',
    agentId: 'agent-1',
    sessionId: 'session-1',
    scope: 'session',
    serverId: 'server-1',
    serverName: 'Local MCP',
    eventName: 'file.changed',
    status: 'active',
    lastError: null,
    lastErrorCode: null,
    instruction: 'Watch files'
  } as McpEventSubscriptionSummary
  let rows = [active]
  vi.spyOn(dataApiService, 'get').mockImplementation(
    async (path) => (path === '/mcp-event-subscriptions' ? rows : []) as never
  )
  const cache = new Map()
  const view = (mode: 'visible' | 'hidden') => (
    <SWRConfig value={{ provider: () => cache }}>
      <Activity mode={mode}>
        <SessionMcpActivityProvider sessionId="session-1" agentId="agent-1">
          <Automations />
        </SessionMcpActivityProvider>
      </Activity>
    </SWRConfig>
  )
  const { rerender } = render(view('visible'))
  await screen.findByRole('button', { name: i18n.t('settings.mcp.events.pause') })
  expect(screen.getByRole('status')).toHaveTextContent(i18n.t('settings.mcp.tasks.capsule.watches', { count: 1 }))
  rerender(view('hidden'))
  rows = [{ ...active, status: 'paused', lastErrorCode: 'server_changed' }]
  MockDataApiUtils.emitDataChange([
    { endpoint: '/mcp-event-subscriptions', kind: 'membership', entityIds: ['watch-1'] }
  ])
  rerender(view('visible'))
  await waitFor(() => expect(screen.getByRole('button', { name: i18n.t('settings.mcp.events.resume') })).toBeVisible())
  expect(screen.getByText(i18n.t('settings.mcp.events.reason.server_changed'))).toBeVisible()
  expect(screen.queryByRole('button', { name: i18n.t('settings.mcp.events.pause') })).not.toBeInTheDocument()
  expect(screen.getByRole('status').textContent).toBe('1')

  rows = [active]
  act(() => {
    MockDataApiUtils.emitDataChange([
      { endpoint: '/mcp-event-subscriptions', kind: 'membership', entityIds: ['watch-1'] }
    ])
  })
  await screen.findByRole('button', { name: i18n.t('settings.mcp.events.pause') })
  expect(screen.getByRole('status')).toHaveTextContent(i18n.t('settings.mcp.tasks.capsule.watches', { count: 1 }))
  expect(screen.queryByText(i18n.t('settings.mcp.events.reason.server_changed'))).not.toBeInTheDocument()
})

// Reveal reconciliation must not duplicate normal initial/key-change queries or activate disabled queries.
it('leaves initial loading, agent changes and disabled queries to useQuery', async () => {
  const get = vi.spyOn(dataApiService, 'get').mockResolvedValue([] as never)
  const cache = new Map()
  const view = (agentId?: string) => (
    <SWRConfig value={{ provider: () => cache }}>
      <SessionMcpActivityProvider sessionId="session-1" agentId={agentId}>
        <Automations />
      </SessionMcpActivityProvider>
    </SWRConfig>
  )
  const { rerender } = render(view())
  await act(async () => {})
  expect(get).not.toHaveBeenCalled()
  rerender(view('agent-1'))
  await waitFor(() => expect(get.mock.calls.filter(([path]) => path === '/mcp-event-subscriptions')).toHaveLength(1))
  rerender(view('agent-2'))
  await waitFor(() => expect(get.mock.calls.filter(([path]) => path === '/mcp-event-subscriptions')).toHaveLength(2))
  expect(
    get.mock.calls.filter(([path]) => path === '/mcp-event-subscriptions').map(([, options]) => options?.query)
  ).toEqual([{ agentId: 'agent-1' }, { agentId: 'agent-2' }])
})
