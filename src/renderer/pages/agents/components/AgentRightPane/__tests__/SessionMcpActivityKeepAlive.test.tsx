import '@testing-library/jest-dom/vitest'
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import { StrictMode, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { SWRConfig } from 'swr'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { KeepAliveActivity } from '@renderer/components/layout/KeepAliveActivity'
import i18n from '@renderer/i18n/resolver'
import type { DataApiDataChangeEffect, DataRequest, DataResponse } from '@shared/data/api/types'
import type { McpEventSubscriptionSummary } from '@shared/types/mcpEvents'
import type { McpTaskSummary } from '@shared/types/mcpTasks'

import { getAutomationsSummary, SessionAutomationsList } from '../SessionAutomationsSection'
import { SessionMcpActivityProvider, useOptionalSessionMcpActivity } from '../SessionMcpConnectorsSection'

vi.unmock('@data/DataApiService')
vi.unmock('@data/hooks/useDataApi')
vi.unmock('@cherrystudio/ui')

vi.mock('@renderer/hooks/agent/useAgent', () => ({
  useAgent: () => ({
    agent: { id: 'agent-1', mcps: ['srv-1'] }
  })
}))

function makeWatch(overrides: Partial<McpEventSubscriptionSummary> = {}): McpEventSubscriptionSummary {
  const now = Date.now()
  return {
    id: 'sub-1',
    scope: 'session',
    agentId: 'agent-1',
    sessionId: 'sess-1',
    serverId: 'srv-1',
    serverName: 'local-mcp',
    eventName: 'test-event',
    deliveryMode: 'push',
    lifecycle: 'manual',
    expiresAt: null,
    debounceMs: 3000,
    instruction: 'Handle test event',
    reuseSession: false,
    permissionProfile: 'readonly_notify',
    consecutiveAutoFires: 0,
    status: 'active',
    lastError: null,
    lastErrorCode: null,
    lastFiredAt: null,
    createdAt: now,
    updatedAt: now,
    ...overrides
  }
}

function makeTask(overrides: Partial<McpTaskSummary> = {}): McpTaskSummary {
  const now = Date.now()
  return {
    id: 'task-1',
    serverId: 'srv-1',
    serverName: 'local-mcp',
    remoteTaskId: 'remote-1',
    toolName: 'run-job',
    agentId: 'agent-1',
    sessionId: 'sess-1',
    topicId: 'topic-1',
    status: 'working',
    statusMessage: 'Running...',
    pollIntervalMs: 1_000,
    ttlMs: 30_000,
    expiresAt: now + 30_000,
    detached: true,
    questionDigest: null,
    createdAt: now,
    updatedAt: now,
    ...overrides
  }
}

function AutomationsHarness() {
  const { t } = useTranslation()
  const mcp = useOptionalSessionMcpActivity()
  const watches = mcp?.watches ?? []
  return (
    <div>
      <span data-testid="automations-summary">{getAutomationsSummary([], watches, t)}</span>
      <SessionAutomationsList
        scheduledTasks={[]}
        watches={watches}
        onPauseWatch={(id) => void mcp?.pauseWatch(id)}
        onResumeWatch={(id) => void mcp?.resumeWatch(id)}
      />
    </div>
  )
}

describe('SessionMcpActivityProvider KeepAliveActivity convergence (#29264)', () => {
  let watchesState: McpEventSubscriptionSummary[]
  let tasksState: McpTaskSummary[]
  let requestSpy: ReturnType<typeof vi.fn<(req: DataRequest) => Promise<DataResponse>>>
  let dataChangeCallback: ((effects: DataApiDataChangeEffect[]) => void) | undefined

  beforeEach(async () => {
    await i18n.changeLanguage('en-us')
    watchesState = [makeWatch()]
    tasksState = []
    dataChangeCallback = undefined

    requestSpy = vi.fn(async (req: DataRequest): Promise<DataResponse> => {
      if (req.path === '/mcp-event-subscriptions') {
        return { id: req.id, status: 200, data: watchesState }
      }
      if (req.path === '/mcp-tasks') {
        return { id: req.id, status: 200, data: tasksState }
      }
      if (req.path === '/mcp-servers') {
        return {
          id: req.id,
          status: 200,
          data: {
            items: [{ id: 'srv-1', name: 'local-mcp', type: 'stdio', isActive: true }],
            total: 1
          }
        }
      }
      return { id: req.id, status: 200, data: null }
    })

    vi.stubGlobal('api', {
      ...window.api,
      dataApi: {
        request: requestSpy,
        onDataChanged: (callback: (effects: DataApiDataChangeEffect[]) => void) => {
          dataChangeCallback = callback
          return () => {
            dataChangeCallback = undefined
          }
        }
      }
    })
  })

  const initialLanguage = i18n.language

  afterEach(async () => {
    cleanup()
    await i18n.changeLanguage(initialLanguage)
    vi.unstubAllGlobals()
  })

  it('refreshes paused/server_changed subscription immediately when returning to Work within SWR dedupingInterval', async () => {
    let setMode!: (mode: 'visible' | 'hidden') => void
    const cache = new Map()

    function App() {
      const [mode, updateMode] = useState<'visible' | 'hidden'>('visible')
      setMode = updateMode
      return (
        <SWRConfig value={{ provider: () => cache }}>
          <KeepAliveActivity mode={mode}>
            <SessionMcpActivityProvider sessionId="sess-1" agentId="agent-1">
              <AutomationsHarness />
            </SessionMcpActivityProvider>
          </KeepAliveActivity>
        </SWRConfig>
      )
    }

    render(<App />)

    expect(await screen.findByText('test-event')).toBeVisible()
    expect(screen.getByText('1 watching')).toBeVisible()
    expect(screen.getByRole('button', { name: 'Pause' })).toBeVisible()

    // Navigate away from Work to Extensions (Work stays mounted inside hidden KeepAliveActivity).
    await act(async () => {
      setMode('hidden')
    })

    // Disabling the MCP server in main process pauses the subscription and broadcasts a data-change event
    // while Work's useDataChange listener is suspended.
    watchesState = [makeWatch({ status: 'paused', lastErrorCode: 'server_changed' })]
    await act(async () => {
      dataChangeCallback?.([{ endpoint: '/mcp-event-subscriptions', kind: 'membership', entityIds: ['sub-1'] }])
    })

    // Return to Work immediately (still inside DEFAULT_SWR_OPTIONS.dedupingInterval = 5000ms).
    await act(async () => {
      setMode('visible')
    })

    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Resume' })).toBeVisible()
    })
    expect(screen.queryByText('1 watching')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Pause' })).not.toBeInTheDocument()
    expect(
      screen.getByText('MCP server was disabled, removed, or reconfigured; subscription paused and cursor cleared')
    ).toBeVisible()
  })

  it('refreshes MCP tasks when returning to Work after a task settles while hidden', async () => {
    tasksState = [makeTask()]
    let setMode!: (mode: 'visible' | 'hidden') => void
    const cache = new Map()

    function App() {
      const [mode, updateMode] = useState<'visible' | 'hidden'>('visible')
      setMode = updateMode
      return (
        <SWRConfig value={{ provider: () => cache }}>
          <KeepAliveActivity mode={mode}>
            <SessionMcpActivityProvider sessionId="sess-1" agentId="agent-1">
              <AutomationsHarness />
            </SessionMcpActivityProvider>
          </KeepAliveActivity>
        </SWRConfig>
      )
    }

    render(<App />)
    await waitFor(() => {
      expect(requestSpy.mock.calls.filter(([req]) => req.path === '/mcp-tasks')).toHaveLength(1)
    })

    await act(async () => {
      setMode('hidden')
    })

    tasksState = []
    await act(async () => {
      dataChangeCallback?.([{ endpoint: '/mcp-tasks', kind: 'membership', entityIds: ['task-1'] }])
    })

    await act(async () => {
      setMode('visible')
    })

    await waitFor(() => {
      expect(requestSpy.mock.calls.filter(([req]) => req.path === '/mcp-tasks')).toHaveLength(2)
    })
  })

  it('does not trigger an extra refetch on initial StrictMode mount when visible', async () => {
    const cache = new Map()

    render(
      <StrictMode>
        <SWRConfig value={{ provider: () => cache }}>
          <KeepAliveActivity mode="visible">
            <SessionMcpActivityProvider sessionId="sess-1" agentId="agent-1">
              <AutomationsHarness />
            </SessionMcpActivityProvider>
          </KeepAliveActivity>
        </SWRConfig>
      </StrictMode>
    )

    expect(await screen.findByText('test-event')).toBeVisible()
    expect(requestSpy.mock.calls.filter(([req]) => req.path === '/mcp-event-subscriptions')).toHaveLength(1)
    expect(requestSpy.mock.calls.filter(([req]) => req.path === '/mcp-tasks')).toHaveLength(1)
  })
})
