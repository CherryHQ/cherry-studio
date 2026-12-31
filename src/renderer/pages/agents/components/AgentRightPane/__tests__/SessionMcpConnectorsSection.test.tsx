import { MockUseDataApiUtils, mockUseQuery } from '@test-mocks/renderer/useDataApi'
import '@testing-library/jest-dom/vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { McpEventSubscriptionSummary, McpTaskDetail, McpTaskSummary } from '@cherrystudio/protocol/domain/mcp'
import { dataApiService } from '@data/DataApiService'
import type { TaskConversation } from '@renderer/hooks/agent/useTaskRuns'
import i18n from '@renderer/i18n/resolver'
import { ipcApi } from '@renderer/ipc'
import { toast } from '@renderer/services/toast'
import type { ScheduledTaskEntity } from '@shared/data/api/schemas/agents'

import { AgentSessionDetailsSections } from '../AgentSessionDetailsSections'
import { getAutomationsIndicator } from '../SessionAutomationsSection'
import { SessionMcpActivityProvider, useOptionalSessionMcpActivity } from '../SessionMcpConnectorsSection'

vi.unmock('@cherrystudio/ui')
vi.mock('@renderer/hooks/agent/useAgent', () => ({
  useAgent: () => ({
    agent: { id: 'agent-1', mcps: ['srv-1', 'srv-idle'] }
  })
}))
const server = vi.hoisted(() => ({ id: 'srv-1', name: 'everything-e2e', type: 'stdio', isActive: true }))
vi.mock('@renderer/hooks/useMcpServer', () => ({
  useMcpServers: () => ({
    isLoading: false,
    mcpServers: [server, { id: 'srv-idle', name: 'github-mcp', type: 'streamableHttp', isActive: true }]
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
    lastErrorCode: null,
    lastFiredAt: null,
    createdAt: now,
    updatedAt: now,
    ...overrides
  }
}

function Harness({
  scheduledTasks = [],
  onOpenScheduledTask
}: {
  scheduledTasks?: readonly TaskConversation[]
  onOpenScheduledTask?: (taskId: string) => void
}) {
  const mcp = useOptionalSessionMcpActivity()
  const automationsIndicator = getAutomationsIndicator(scheduledTasks, mcp?.watches ?? [])
  const indicator =
    automationsIndicator === 'warning' || mcp?.indicator === 'warning'
      ? 'warning'
      : (automationsIndicator ?? mcp?.indicator ?? null)
  return (
    <>
      {indicator && <span data-testid="indicator">{indicator}</span>}
      <AgentSessionDetailsSections
        mcpConnectors={mcp?.connectors}
        mcpSummary={mcp?.summaryText}
        mcpHasActiveActivity={mcp?.hasActiveActivity}
        mcpBusyId={mcp?.busyId}
        scheduledTasks={scheduledTasks}
        onOpenScheduledTask={onOpenScheduledTask}
        mcpWatches={mcp?.watches}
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
  const initialLanguage = i18n.language
  afterEach(async () => {
    cleanup()
    await i18n.changeLanguage(initialLanguage)
    server.isActive = true
    mockUseQuery.mockReset()
    MockUseDataApiUtils.resetMocks()
    vi.restoreAllMocks()
  })

  const reason = 'MCP server was disabled, removed, or reconfigured; subscription paused and cursor cleared'

  function openIdleAutomations() {
    const button = screen.getByRole('button', { name: /自动化|Automations/ })
    expect(button).toHaveAttribute('aria-expanded', 'false')
    fireEvent.click(button)
  }
  function renderWatches(...watches: McpEventSubscriptionSummary[]) {
    MockUseDataApiUtils.mockQueryData('/mcp-event-subscriptions', watches)
    render(
      <SessionMcpActivityProvider sessionId="sess-1" agentId="agent-1">
        <Harness />
      </SessionMcpActivityProvider>
    )
  }

  it('localizes built-in watch reasons and updates them when the language changes', async () => {
    await i18n.changeLanguage('zh-CN')
    renderWatches(
      makeWatch({ status: 'paused', lastErrorCode: 'server_changed' }),
      makeWatch({ id: 'kill', status: 'paused', lastErrorCode: 'kill_switch' }),
      makeWatch({ id: 'circuit', status: 'circuit_open', lastErrorCode: 'circuit_breaker' })
    )
    expect(screen.getAllByText('everything-e2e · 已暂停')).toHaveLength(2)
    expect(screen.getByText('everything-e2e · 已熔断')).toBeVisible()
    expect(screen.getByText('MCP 服务器已停用、移除或重新配置，订阅已暂停并已清除游标')).toBeVisible()
    expect(screen.getByText('已通过全局停止开关暂停')).toBeVisible()
    expect(screen.getByText('连续 15 次无人值守触发后已熔断')).toBeVisible()
    expect(
      screen.queryByText(/MCP server was disabled|Paused via global|Circuit breaker opened/)
    ).not.toBeInTheDocument()
    expect(document.querySelectorAll('svg.text-warning')).toHaveLength(3)

    await act(async () => {
      await i18n.changeLanguage('en-US')
    })
    expect(screen.getByText(reason)).toBeVisible()
    expect(screen.getByText('Paused via global kill switch')).toBeVisible()
    expect(screen.getByText('Circuit breaker opened after 15 consecutive unattended fires')).toBeVisible()
    expect(screen.queryByText('已通过全局停止开关暂停')).not.toBeInTheDocument()
  })

  it('preserves external errors in a Chinese interface', async () => {
    await i18n.changeLanguage('zh-CN')
    renderWatches(makeWatch({ status: 'error', lastError: 'Transport unavailable: ECONNRESET' }))
    expect(screen.getByText('Transport unavailable: ECONNRESET')).toBeVisible()
  })

  it('shows a provider circuit breaker message as a regular pause in Chinese', async () => {
    await i18n.changeLanguage('zh-CN')
    const lastError = 'Circuit breaker opened after 3 consecutive unattended fires'
    renderWatches(makeWatch({ status: 'paused', lastErrorCode: null, lastError }))
    openIdleAutomations()
    expect(screen.getByText('everything-e2e · 已暂停')).toBeVisible()
    expect(screen.getByText(lastError)).toBeVisible()
    expect(screen.queryByText(/已熔断|15/)).not.toBeInTheDocument()
  })

  it('shows pause and failure reasons even when triggers have instructions', () => {
    renderWatches(
      makeWatch({ status: 'paused', lastError: reason }),
      makeWatch({ id: 'circuit', status: 'circuit_open', lastError: 'Too many unattended fires' }),
      makeWatch({ id: 'error', status: 'error', lastError: 'Invalid filter' })
    )
    expect(screen.getByText(reason)).toBeVisible()
    expect(screen.getByText('Too many unattended fires')).toBeVisible()
    expect(screen.getByText('Invalid filter')).toBeVisible()
  })

  it('shows the paused status for a manual pause without a reason', () => {
    renderWatches(makeWatch({ status: 'paused' }))
    openIdleAutomations()
    expect(screen.getByText(/everything-e2e · (Paused|已暂停)/)).toBeVisible()
    expect(screen.queryByText(/Alert on errors/)).not.toBeInTheDocument()
  })

  it.each([
    ['disabled', 'srv-1', /Enable MCP server "everything-e2e"|先启用 MCP 服务器“everything-e2e”/],
    ['removed', 'missing', /everything-e2e.*(removed or is unavailable|已被移除或不可用)/],
    ['apparently active', 'srv-1', /everything-e2e.*(enabled and available|已启用且可用)/]
  ] as const)('explains a refused resume when the server is %s', async (state, serverId, message) => {
    const user = userEvent.setup()
    server.isActive = state !== 'disabled'
    const request = vi.spyOn(ipcApi, 'request').mockResolvedValue(false)
    renderWatches(makeWatch({ status: 'paused', serverId, lastError: reason }))
    openIdleAutomations()
    await user.click(screen.getByRole('button', { name: /Resume|恢复/ }))
    expect(request).toHaveBeenCalledWith('mcp.events.resume_subscription', { subscriptionId: 'sub-1' })
    expect(toast.warning).toHaveBeenCalledWith(expect.stringMatching(message))
    expect(toast.success).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: /Resume|恢复/ })).toBeEnabled()
    expect(screen.getByText(reason)).toBeVisible()
  })

  it.each(['cherry-events', 'srv-1'])('warns about expiry before server availability for %s', async (serverId) => {
    const user = userEvent.setup()
    server.isActive = false
    vi.spyOn(ipcApi, 'request').mockResolvedValue(false)
    renderWatches(
      makeWatch({
        status: 'paused',
        serverId,
        eventName: 'terminal.exited',
        lifecycle: 'ttl',
        expiresAt: Date.now() - 1000
      })
    )
    openIdleAutomations()
    await user.click(screen.getByRole('button', { name: /Resume|恢复/ }))
    expect(vi.mocked(toast.warning).mock.calls).toEqual([
      [expect.stringMatching(/has expired and cannot be resumed|已过期，无法恢复/)]
    ])
    expect(vi.mocked(toast.success).mock.calls).toHaveLength(0)
  })

  it('reports a resume IPC error and allows retry', async () => {
    const user = userEvent.setup()
    vi.spyOn(ipcApi, 'request').mockRejectedValue(new Error('IPC unavailable'))
    renderWatches(makeWatch({ status: 'paused' }))
    openIdleAutomations()
    await user.click(screen.getByRole('button', { name: /Resume|恢复/ }))
    expect(toast.error).toHaveBeenCalledWith(expect.stringMatching(/Failed to resume event trigger|恢复事件触发器失败/))
    expect(screen.getByRole('button', { name: /Resume|恢复/ })).toBeEnabled()
  })

  it('confirms resume and replaces the pause reason with the active trigger after refresh', async () => {
    const user = userEvent.setup()
    vi.spyOn(ipcApi, 'request').mockResolvedValue(true)
    const defaultQuery = mockUseQuery.getMockImplementation()!
    mockUseQuery.mockImplementation((path, options) => {
      const query = defaultQuery(path, options)
      const [watch, setWatch] = useState(() => makeWatch({ status: 'paused', lastError: reason }))
      if (path !== '/mcp-event-subscriptions') return query
      return {
        ...query,
        data: [watch],
        refetch: async () => {
          const active = makeWatch()
          setWatch(active)
          return [active]
        }
      }
    })
    render(
      <SessionMcpActivityProvider sessionId="sess-1" agentId="agent-1">
        <Harness />
      </SessionMcpActivityProvider>
    )
    openIdleAutomations()
    await user.click(screen.getByRole('button', { name: /Resume|恢复/ }))
    expect(toast.success).toHaveBeenCalledWith(expect.stringMatching(/Event trigger resumed|已恢复事件触发器/))
    expect(screen.getByRole('button', { name: /Pause|暂停/ })).toBeEnabled()
    expect(screen.queryByText(reason)).not.toBeInTheDocument()
  })

  it('groups mounted MCP connectors with live tasks, direct choice-card elicitation, and event watches', async () => {
    const user = userEvent.setup()
    const defaultQueryImpl = mockUseQuery.getMockImplementation()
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
    let currentTasks: McpTaskSummary[] = [makeSummary()]
    const currentWatches: McpEventSubscriptionSummary[] = [
      makeWatch(),
      makeWatch({
        id: 'sub-standing',
        scope: 'agent',
        sessionId: null,
        serverId: 'srv-idle',
        serverName: 'github-mcp',
        eventName: 'repo.push',
        lifecycle: 'persistent',
        instruction: 'Watch repo pushes'
      }),
      makeWatch({
        id: 'sub-foreign',
        scope: 'session',
        sessionId: 'sess-other',
        eventName: 'foreign-event',
        instruction: 'Should not appear in sess-1'
      })
    ]
    const seenWatchQueries: unknown[] = []

    try {
      mockUseQuery.mockImplementation((path: any, opts?: any) => {
        const [, bump] = useState(0)
        if (path === '/mcp-tasks') {
          return {
            data: currentTasks,
            isLoading: false,
            isRefreshing: false,
            error: undefined,
            refetch: vi.fn(async () => {
              bump((n) => n + 1)
              return currentTasks
            }),
            mutate: vi.fn()
          }
        }
        if (path === '/mcp-event-subscriptions') {
          seenWatchQueries.push(opts?.query)
          return {
            data: currentWatches,
            isLoading: false,
            isRefreshing: false,
            error: undefined,
            refetch: vi.fn(async () => {
              bump((n) => n + 1)
              return currentWatches
            }),
            mutate: vi.fn()
          }
        }
        return defaultQueryImpl ? defaultQueryImpl(path) : ({ data: undefined, isLoading: false } as any)
      })

      vi.spyOn(dataApiService, 'get').mockImplementation(async (path: string) =>
        path === '/mcp-tasks/task-1' ? (detail as any) : null
      )
      const requestSpy = vi.spyOn(ipcApi, 'request').mockImplementation(async (route: string) => {
        if (route === 'mcp.task.respond_input') return true
        if (route === 'mcp.task.cancel') return true
        if (route === 'mcp.events.pause_subscription') return true
        return null
      })

      render(
        <SessionMcpActivityProvider sessionId="sess-1" agentId="agent-1">
          <Harness />
        </SessionMcpActivityProvider>
      )

      openIdleAutomations()
      await waitFor(() => {
        expect(seenWatchQueries).toContainEqual({ agentId: 'agent-1' })
        expect(screen.getByText('everything-e2e')).toBeVisible()
        expect(screen.getByText('github-mcp')).toBeVisible()
        expect(screen.getByText('simulate-research-query')).toBeVisible()
        expect(screen.getByText('custom-event')).toBeVisible()
        expect(screen.getByText('repo.push')).toBeVisible()
        expect(screen.queryByText('foreign-event')).not.toBeInTheDocument()
        expect(screen.getByTestId('indicator')).toHaveTextContent('active')
      })

      const pauseButtons = screen.getAllByRole('button', { name: /Pause|暂停/i })
      await user.click(pauseButtons[0])
      expect(requestSpy).toHaveBeenCalledWith('mcp.events.pause_subscription', { subscriptionId: 'sub-1' })
      await user.click(pauseButtons[1])
      expect(requestSpy).toHaveBeenCalledWith('mcp.events.pause_subscription', { subscriptionId: 'sub-standing' })

      currentTasks = [
        makeSummary({
          status: 'input_required',
          questionDigest: 'choice-digest',
          statusMessage: 'Waiting confirmation'
        })
      ]
      await act(async () => {
        MockUseDataApiUtils.emitDataChange([{ endpoint: '/mcp-tasks', kind: 'membership', entityIds: ['task-1'] }])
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
        sessionId: 'sess-1',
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
    } finally {
      if (defaultQueryImpl) mockUseQuery.mockImplementation(defaultQueryImpl)
    }
  })

  it('groups bound scheduled tasks and MCP event watches together under Automations', async () => {
    const user = userEvent.setup()
    const defaultQueryImpl = mockUseQuery.getMockImplementation()
    const onOpenScheduledTask = vi.fn()
    const missedTask: ScheduledTaskEntity = {
      id: 'sched-1',
      agentId: 'agent-1',
      name: 'Morning digest',
      prompt: 'Summarize',
      trigger: { kind: 'cron', expr: '0 9 * * *' },
      timeoutMinutes: 10,
      workspace: { type: 'system' },
      reuseSession: true,
      reuseSessionId: 'sess-1',
      nextRun: null,
      enabled: false,
      status: 'missed',
      createdAt: '2026-12-01T00:00:00Z',
      updatedAt: '2026-12-01T00:00:00Z'
    }

    try {
      mockUseQuery.mockImplementation((path: any) => {
        if (path === '/mcp-tasks') {
          return {
            data: [],
            isLoading: false,
            isRefreshing: false,
            error: undefined,
            refetch: vi.fn(),
            mutate: vi.fn()
          }
        }
        if (path === '/mcp-event-subscriptions') {
          return {
            data: [makeWatch()],
            isLoading: false,
            isRefreshing: false,
            error: undefined,
            refetch: vi.fn(),
            mutate: vi.fn()
          }
        }
        return defaultQueryImpl ? defaultQueryImpl(path) : ({ data: undefined, isLoading: false } as any)
      })

      render(
        <SessionMcpActivityProvider sessionId="sess-1" agentId="agent-1">
          <Harness scheduledTasks={[{ task: missedTask }]} onOpenScheduledTask={onOpenScheduledTask} />
        </SessionMcpActivityProvider>
      )

      expect(await screen.findByText('Morning digest')).toBeVisible()
      expect(screen.getByText('custom-event')).toBeVisible()
      expect(screen.getByTestId('indicator')).toHaveTextContent('warning')

      await user.click(screen.getByRole('button', { name: /Manage|管理/i }))
      expect(onOpenScheduledTask).toHaveBeenCalledWith('sched-1')
    } finally {
      if (defaultQueryImpl) mockUseQuery.mockImplementation(defaultQueryImpl)
    }
  })

  it.each([
    {
      name: 'completed with null statusMessage',
      language: 'en-US',
      status: 'completed' as const,
      statusMessage: null,
      expectedSubtitle: 'Completed'
    },
    {
      name: 'completed with stale legacy statusMessage (en-US)',
      language: 'en-US',
      status: 'completed' as const,
      statusMessage: 'Generating image...',
      expectedSubtitle: 'Completed'
    },
    {
      name: 'completed with stale legacy statusMessage (zh-CN)',
      language: 'zh-CN',
      status: 'completed' as const,
      statusMessage: 'Generating image...',
      expectedSubtitle: '已完成'
    },
    {
      name: 'cancelled with stale legacy statusMessage (en-US)',
      language: 'en-US',
      status: 'cancelled' as const,
      statusMessage: 'Generating image...',
      expectedSubtitle: 'Cancelled'
    },
    {
      name: 'failed with error message',
      language: 'en-US',
      status: 'failed' as const,
      statusMessage: 'Quota exceeded',
      expectedSubtitle: 'Quota exceeded'
    }
  ])(
    'renders terminal connector subtitle correctly for $name',
    async ({ language, status, statusMessage, expectedSubtitle }) => {
      await i18n.changeLanguage(language)
      const defaultQueryImpl = mockUseQuery.getMockImplementation()
      let currentTasks: McpTaskSummary[] = [
        makeSummary({
          toolName: 'generate_image',
          status: 'working',
          statusMessage: 'Generating image...'
        })
      ]
      const settledDetail: McpTaskDetail = {
        ...makeSummary({
          toolName: 'generate_image',
          status,
          statusMessage
        }),
        pendingInputRequests: null,
        result: null,
        errorText: status === 'failed' ? statusMessage : null
      }

      try {
        mockUseQuery.mockImplementation((path: any) => {
          if (path === '/mcp-tasks') {
            return {
              data: currentTasks,
              isLoading: false,
              isRefreshing: false,
              error: undefined,
              refetch: vi.fn(),
              mutate: vi.fn()
            }
          }
          return defaultQueryImpl ? defaultQueryImpl(path) : ({ data: undefined, isLoading: false } as any)
        })
        vi.spyOn(dataApiService, 'get').mockImplementation(async (path: string) =>
          path === '/mcp-tasks/task-1' ? (settledDetail as any) : null
        )

        const { rerender } = render(
          <SessionMcpActivityProvider sessionId="sess-1" agentId="agent-1">
            <Harness />
          </SessionMcpActivityProvider>
        )

        expect(screen.getByText('Generating image...')).toBeVisible()

        currentTasks = []
        rerender(
          <SessionMcpActivityProvider sessionId="sess-1" agentId="agent-1">
            <Harness />
          </SessionMcpActivityProvider>
        )

        const mcpButton = screen.getByRole('button', { name: /MCP Connectors|MCP 连接器/ })
        if (mcpButton.getAttribute('aria-expanded') === 'false') {
          fireEvent.click(mcpButton)
        }

        await waitFor(() => {
          expect(screen.getByText(expectedSubtitle)).toBeVisible()
        })
        expect(screen.queryByText('Generating image...')).not.toBeInTheDocument()
      } finally {
        if (defaultQueryImpl) mockUseQuery.mockImplementation(defaultQueryImpl)
      }
    }
  )
})
