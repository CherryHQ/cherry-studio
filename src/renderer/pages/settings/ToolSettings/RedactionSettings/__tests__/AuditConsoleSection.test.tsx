import '@testing-library/jest-dom/vitest'
import { mockUseQuery } from '@test-mocks/renderer/useDataApi'
import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { RedactionLiveEvent, RedactionOverviewStats } from '@shared/data/types/redaction'

import { AuditConsoleSection } from '../AuditConsoleSection'

const { mockIpcRequest, mockIpcOn, mockToastSuccess, mockToastError, liveListeners } = vi.hoisted(() => {
  const listeners = new Set<(event: RedactionLiveEvent) => void>()
  return {
    liveListeners: listeners,
    mockIpcRequest: vi.fn(async (route: string): Promise<unknown> => {
      if (route === 'redaction.reveal_value') return { value: 'alice@example.com' }
      if (route === 'redaction.whitelist_by_hash') return { added: true }
      return {}
    }),
    mockIpcOn: vi.fn((event: string, listener: (payload: RedactionLiveEvent) => void) => {
      if (event === 'redaction.live_event') listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    }),
    mockToastSuccess: vi.fn(),
    mockToastError: vi.fn()
  }
})

vi.mock('@cherrystudio/ui', async (importOriginal) => await importOriginal())
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, string | number>) => (params ? `${key}:${JSON.stringify(params)}` : key)
  })
}))
vi.mock('@renderer/ipc', () => ({
  ipcApi: {
    request: mockIpcRequest,
    on: mockIpcOn
  }
}))
vi.mock('@renderer/services/toast', () => ({
  toast: { success: mockToastSuccess, error: mockToastError }
}))

const overview: RedactionOverviewStats = {
  days: 30,
  redactedCount: 3,
  distinctValueCount: 1,
  checkedRequestCount: 1,
  redactedRequestCount: 1,
  degradedRequestCount: 0,
  restoredCount: 3,
  unrestoredCount: 0,
  secretHits: 1,
  ruleHits: 2,
  localModelHits: 0,
  timeline: [],
  sources: [],
  flowEdges: [{ sourceName: 'Codex', providerId: 'openai', providerName: 'OpenAI', redactedCount: 3, requestCount: 1 }]
}

describe('AuditConsoleSection', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    liveListeners.clear()
    mockUseQuery.mockImplementation((path: string, options?: { enabled?: boolean }) => {
      if (options?.enabled === false) {
        return {
          data: undefined,
          isLoading: false,
          isRefreshing: false,
          error: undefined,
          refetch: vi.fn(),
          mutate: vi.fn()
        } as never
      }
      if (path === '/redaction/requests') {
        return {
          data: [
            {
              id: 'req-1',
              requestId: 'r1',
              sessionId: 's1',
              sourceType: 'gateway',
              sourceName: 'Codex',
              providerId: 'openai',
              providerName: 'OpenAI',
              modelId: 'gpt-4o',
              status: 'redacted',
              degradedReason: null,
              redactedCount: 3,
              distinctValueCount: 1,
              restoredCount: 3,
              unrestoredCount: 0,
              secretHits: 1,
              ruleHits: 2,
              localModelHits: 0,
              createdAt: Date.now()
            }
          ],
          isLoading: false,
          isRefreshing: false,
          error: undefined,
          refetch: vi.fn(),
          mutate: vi.fn()
        } as never
      }
      if (path === '/redaction/requests/:id') {
        return {
          data: {
            request: {
              id: 'req-1',
              requestId: 'r1',
              sessionId: 's1',
              sourceType: 'gateway',
              sourceName: 'Codex',
              providerId: 'openai',
              providerName: 'OpenAI',
              modelId: 'gpt-4o',
              status: 'redacted',
              degradedReason: null,
              redactedCount: 3,
              distinctValueCount: 1,
              restoredCount: 3,
              unrestoredCount: 0,
              secretHits: 1,
              ruleHits: 2,
              localModelHits: 0,
              createdAt: Date.now()
            },
            hits: [
              {
                id: 'hit-1',
                requestAuditId: 'req-1',
                valueHash: 'hash-alice',
                maskedPreview: 'a***@example.com',
                canReveal: true,
                placeholder: '[CS_EMAIL_1]',
                layer: 'rule',
                category: 'email',
                occurrences: 2,
                restoredOccurrences: 2,
                createdAt: Date.now()
              }
            ]
          },
          isLoading: false,
          isRefreshing: false,
          error: undefined,
          refetch: vi.fn(),
          mutate: vi.fn()
        } as never
      }
      if (path === '/redaction/values') {
        return {
          data: [
            {
              valueHash: 'hash-alice',
              maskedPreview: 'a***@example.com',
              canReveal: true,
              layer: 'rule',
              category: 'email',
              totalOccurrences: 2,
              restoredOccurrences: 2,
              requestCount: 1,
              lastSeenAt: Date.now(),
              sources: ['Codex'],
              providers: ['OpenAI']
            }
          ],
          isLoading: false,
          isRefreshing: false,
          error: undefined,
          refetch: vi.fn(),
          mutate: vi.fn()
        } as never
      }
      return {
        data: undefined,
        isLoading: false,
        isRefreshing: false,
        error: undefined,
        refetch: vi.fn(),
        mutate: vi.fn()
      } as never
    })
  })

  it.each(['requests', 'values'])('sends only the settled %s keyword through managed IPC', async (mode) => {
    const user = userEvent.setup()
    render(<AuditConsoleSection days={30} overview={overview} />)
    if (mode === 'values') await user.click(screen.getByRole('radio', { name: 'settings.redaction.audit.mode_values' }))
    const input = screen.getByPlaceholderText('settings.redaction.audit.search_placeholder')
    mockIpcRequest.mockResolvedValueOnce([])
    await user.type(input, 'private')
    for (const [, options] of mockUseQuery.mock.calls) {
      if (options?.query) expect(options.query).not.toHaveProperty('search')
    }
    expect(await screen.findByText('settings.redaction.audit.empty_' + mode)).toBeInTheDocument()
    expect(mockIpcRequest).toHaveBeenCalledExactlyOnceWith('redaction.search_' + mode, { days: 30, search: 'private' })
    await user.clear(input)
    expect(screen.getByText(mode === 'values' ? 'a***@example.com' : 'Codex')).toBeInTheDocument()
  })

  it('opens request details, reveals encrypted value, and adds to whitelist', async () => {
    const user = userEvent.setup()
    render(<AuditConsoleSection days={30} overview={overview} enabled />)

    await user.click(screen.getByRole('button', { name: /Codex/ }))
    expect(await screen.findByText('[CS_EMAIL_1]')).toBeInTheDocument()
    expect(screen.getByText('a***@example.com')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'settings.redaction.audit.reveal_original' }))
    await waitFor(() =>
      expect(mockIpcRequest).toHaveBeenCalledWith('redaction.reveal_value', { valueHash: 'hash-alice' })
    )
    expect(await screen.findByText('alice@example.com')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'settings.redaction.audit.add_whitelist' }))
    await waitFor(() =>
      expect(mockIpcRequest).toHaveBeenCalledWith('redaction.whitelist_by_hash', { valueHash: 'hash-alice' })
    )
    expect(mockToastSuccess).toHaveBeenCalled()
  })

  it('masks a revealed value again when the user leaves and returns to the by-value view', async () => {
    const user = userEvent.setup()
    render(<AuditConsoleSection days={30} overview={overview} enabled />)
    const byValue = screen.getByRole('radio', { name: 'settings.redaction.audit.mode_values' })
    await user.click(byValue)
    await user.click(screen.getByRole('button', { name: 'settings.redaction.audit.reveal_original' }))
    expect(await screen.findByText('alice@example.com')).toBeInTheDocument()

    await user.click(screen.getByRole('radio', { name: 'settings.redaction.audit.mode_requests' }))
    await user.click(byValue)
    expect(screen.queryByText('alice@example.com')).not.toBeInTheDocument()
    expect(screen.getByText('a***@example.com')).toBeInTheDocument()
  })

  it('keeps request details masked when a reveal finishes after the dialog closes', async () => {
    const user = userEvent.setup()
    const pending = Promise.withResolvers<{ value: string }>()
    mockIpcRequest.mockReturnValueOnce(pending.promise)
    render(<AuditConsoleSection days={30} overview={overview} enabled />)
    const request = screen.getByRole('button', { name: /Codex/ })
    await user.click(request)
    expect(await screen.findByRole('heading', { name: /settings.redaction.audit.detail_title/ })).toHaveFocus()
    await user.click(await screen.findByRole('button', { name: 'settings.redaction.audit.reveal_original' }))
    expect(mockIpcRequest).toHaveBeenCalledWith('redaction.reveal_value', { valueHash: 'hash-alice' })
    await user.click(screen.getByRole('button', { name: 'common.close' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())

    await waitFor(() => expect(request).toHaveFocus())
    await act(async () => pending.resolve({ value: 'late@example.com' }))
    await user.click(request)
    expect(await screen.findByText('a***@example.com')).toBeInTheDocument()
    expect(screen.queryByText('late@example.com')).not.toBeInTheDocument()
  })

  it('filters incoming live events by detection method and restores them on reset', async () => {
    const user = userEvent.setup()
    render(<AuditConsoleSection days={30} overview={overview} enabled />)

    await user.click(screen.getByRole('radio', { name: 'settings.redaction.audit.mode_values' }))
    expect(screen.getByText('a***@example.com')).toBeInTheDocument()

    await user.click(screen.getByRole('radio', { name: 'settings.redaction.audit.mode_live' }))
    expect(screen.getByText('settings.redaction.audit.live_waiting')).toBeInTheDocument()

    const liveEvent: RedactionLiveEvent = {
      id: 'live-1',
      requestId: 'r-live',
      sessionId: 's-live',
      sourceType: 'chat',
      sourceName: 'Cherry Chat',
      providerId: 'anthropic',
      providerName: 'Anthropic',
      modelId: 'anthropic::claude-sonnet',
      status: 'redacted',
      degradedReason: null,
      redactedCount: 1,
      distinctValueCount: 1,
      restoredCount: 1,
      unrestoredCount: 0,
      secretHits: 1,
      ruleHits: 0,
      localModelHits: 0,
      createdAt: Date.now()
    }
    act(() => {
      for (const listener of liveListeners) {
        listener(liveEvent)
      }
    })

    expect(await screen.findByText('Cherry Chat')).toBeInTheDocument()
    expect(screen.getByText('claude-sonnet')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: /settings.redaction.layers.rules.title/ }))
    expect(screen.getByText('common.no_results')).toBeInTheDocument()
    expect(screen.queryByText('Cherry Chat')).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'common.reset' }))
    expect(screen.getByText('Cherry Chat')).toBeInTheDocument()
  })
})
