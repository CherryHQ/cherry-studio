import '@testing-library/jest-dom/vitest'
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { ipcApi } from '@renderer/ipc'
import type { McpEventSubscriptionSummary } from '@shared/types/mcpEvents'
import type { McpTaskDetail, McpTaskSummary } from '@shared/types/mcpTasks'

import { AgentSessionDetailsSections } from '../AgentSessionDetailsSections'
import { SessionMcpActivityProvider, useOptionalSessionMcpActivity } from '../SessionMcpConnectorsSection'

vi.unmock('@cherrystudio/ui')
vi.mock('@renderer/hooks/agent/useAgent', () => ({
  useAgent: () => ({
    agent: { id: 'agent-1', mcps: ['srv-1', 'srv-idle'] }
  })
}))
vi.mock('@renderer/hooks/useMcpServer', () => ({
  useMcpServers: () => ({
    mcpServers: [
      { id: 'srv-1', name: 'everything-e2e', type: 'stdio', isActive: true },
      { id: 'srv-idle', name: 'github-mcp', type: 'streamableHttp', isActive: true }
    ]
  })
}))

function makeSummary(overrides: Partial<McpTaskSummary> = {}): McpTaskSummary {
  const now = Date.now()
  return {
    id: 'task-1',
    serverId: 'srv-1',
    serverName: 'everything-e2e',
    remoteTaskId: 'remote-1',
    toolName: 'simulate-research-query',
    agentId: 'agent-1',
    sessionId: 'sess-1',
    topicId: 'topic-1',
    status: 'working',
    statusMessage: 'Gathering sources...',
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

function makeWatch(overrides: Partial<McpEventSubscriptionSummary> = {}): McpEventSubscriptionSummary {
  const now = Date.now()
  return {
    id: 'sub-1',
    scope: 'session',
    agentId: 'agent-1',
    sessionId: 'sess-1',
    serverId: 'srv-1',
    serverName: 'everything-e2e',
    eventName: 'custom-event',
    deliveryMode: 'push',
    lifecycle: 'manual',
    expiresAt: null,
    debounceMs: 3000,
    instruction: 'Alert on errors',
    reuseSession: false,
    permissionProfile: 'readonly_notify',
    consecutiveAutoFires: 0,
    status: 'active',
    lastError: null,
    lastFiredAt: null,
    createdAt: now,
    updatedAt: now,
    ...overrides
  }
}

function Harness() {
  const mcp = useOptionalSessionMcpActivity()
  return (
    <>
      {mcp?.indicator && <span data-testid="indicator">{mcp.indicator}</span>}
      <AgentSessionDetailsSections
        mcpConnectors={mcp?.connectors}
        mcpSummary={mcp?.summaryText}
        mcpHasActiveActivity={mcp?.hasActiveActivity}
        mcpBusyId={mcp?.busyId}
        onRespondMcpTask={(id) => void mcp?.openRespondTask(id)}
        onCancelMcpTask={(id) => void mcp?.cancelTask(id)}
        onDismissMcpTask={mcp?.dismissSettledTask}
        onPauseMcpWatch={(id) => void mcp?.pauseWatch(id)}
        onResumeMcpWatch={(id) => void mcp?.resumeWatch(id)}
        onDeleteMcpWatch={(id) => void mcp?.deleteWatch(id)}
        status={{
          tasks: [],
          completedTaskCount: 0,
          totalTaskCount: 0,
          isTaskPlanActive: false,
          artifacts: [],
          runTasks: []
        }}
      />
    </>
  )
}

describe('SessionMcpConnectorsSection', () => {
  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })

  it('groups mounted MCP connectors with live tasks, direct choice-card elicitation, and event watches', async () => {
    const user = userEvent.setup()
    const listeners = new Map<string, Set<(data: unknown) => void>>()
    const detail: McpTaskDetail = {
      ...makeSummary({ status: 'input_required', questionDigest: 'choice-digest' }),
      pendingInputRequests: {
        clarification: {
          method: 'elicitation/create',
          params: {
            mode: 'form',
            message: 'Clarify Python meaning',
            requestedSchema: {
              type: 'object',
              properties: {
                interpretation: {
                  type: 'string',
                  title: 'Clarification',
                  oneOf: [
                    { const: 'programming', title: 'Python programming language' },
                    { const: 'snake', title: 'Python snake species' }
                  ]
                }
              },
              required: ['interpretation']
            }
          }
        }
      },
      result: null,
      errorText: null
    }

    const requestSpy = vi.spyOn(ipcApi, 'request').mockImplementation(async (route: string) => {
      if (route === 'mcp.task.list') return [makeSummary()]
      if (route === 'mcp.events.list_subscriptions') return [makeWatch()]
      if (route === 'mcp.task.get') return detail
      if (route === 'mcp.task.respond_input') return true
      if (route === 'mcp.task.cancel') return true
      if (route === 'mcp.events.pause_subscription') return true
      return null
    })
    vi.spyOn(ipcApi, 'on').mockImplementation((event, callback) => {
      const handlers = listeners.get(event) ?? new Set()
      handlers.add(callback)
      listeners.set(event, handlers)
      return () => handlers.delete(callback)
    })

    render(
      <SessionMcpActivityProvider sessionId="sess-1" agentId="agent-1">
        <Harness />
      </SessionMcpActivityProvider>
    )

    await waitFor(() => {
      expect(screen.getByText('everything-e2e')).toBeVisible()
      expect(screen.getByText('github-mcp')).toBeVisible()
      expect(screen.getByText('simulate-research-query')).toBeVisible()
      expect(screen.getByText('custom-event')).toBeVisible()
      expect(screen.getByTestId('indicator')).toHaveTextContent('active')
    })

    await user.click(screen.getByRole('button', { name: /Pause|暂停/i }))
    expect(requestSpy).toHaveBeenCalledWith('mcp.events.pause_subscription', { subscriptionId: 'sub-1' })

    await act(async () => {
      listeners.get('mcp.task.updated')?.forEach((fn) =>
        fn(
          makeSummary({
            status: 'input_required',
            questionDigest: 'choice-digest',
            statusMessage: 'Waiting confirmation'
          })
        )
      )
    })

    expect(screen.getByTestId('indicator')).toHaveTextContent('warning')
    await user.click(screen.getByRole('button', { name: /Respond|去处理/i }))

    const dialog = await screen.findByRole('dialog')
    expect(dialog).not.toHaveTextContent('choice-digest')
    const confirmBtn = screen.getByRole('button', { name: /Confirm|确定|确认/i })
    expect(confirmBtn).toBeDisabled()

    await user.click(screen.getByRole('radio', { name: /Python programming language/i }))
    expect(confirmBtn).toBeEnabled()
    await user.click(confirmBtn)

    expect(requestSpy).toHaveBeenCalledWith('mcp.task.respond_input', {
      taskId: 'task-1',
      decision: 'accept',
      value: { interpretation: 'programming' },
      responses: {
        clarification: {
          decision: 'accept',
          value: { interpretation: 'programming' }
        }
      },
      questionDigest: 'choice-digest'
    })
  })
})
