import '@testing-library/jest-dom/vitest'
import { mockDataApiService, MockDataApiUtils } from '@test-mocks/renderer/DataApiService'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { Activity } from 'react'
import { SWRConfig } from 'swr'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { RedactionLiveEvent, RedactionOverviewStats } from '@shared/data/types/redaction'

import { AuditConsoleSection } from '../AuditConsoleSection'
import { RedactionValueRow } from '../RedactionValueRow'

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

vi.unmock('@data/hooks/useDataApi')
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

const request = {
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
} as const
const hit = {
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
} as const
const value = {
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

function openConsole() {
  return render(
    <SWRConfig value={{ provider: () => new Map() }}>
      <AuditConsoleSection days={30} overview={overview} enabled />
    </SWRConfig>
  )
}

describe('AuditConsoleSection', () => {
  beforeEach(({ onTestFinished }) => {
    vi.clearAllMocks()
    liveListeners.clear()
    if (!HTMLElement.prototype.scrollIntoView) {
      HTMLElement.prototype.scrollIntoView = vi.fn()
      onTestFinished(() => {
        Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView')
      })
    }
    MockDataApiUtils.resetMocks()
    mockDataApiService.get.mockImplementation(async (path) => {
      if (path === '/redaction/requests') return [request]
      if (path === '/redaction/values') return [value]
      return { request, hits: [hit] }
    })
  })

  it.each(['requests', 'values'])('pages through %s and starts over when filtering', async (mode) => {
    const user = userEvent.setup()
    const rows = Array.from({ length: 52 }, (_, i) => {
      const name = `Entry-${i + 1}`
      return mode === 'requests'
        ? { ...request, id: name, sourceName: name }
        : { ...value, valueHash: name, maskedPreview: name, canReveal: false }
    })
    mockDataApiService.get.mockImplementation(async (path, options) => {
      if (path !== '/redaction/' + mode) return []
      const { offset = 0, limit = 50 } = options?.query ?? {}
      return rows.slice(offset, offset + limit)
    })
    openConsole()
    if (mode === 'values') await user.click(screen.getByRole('radio', { name: 'settings.redaction.audit.mode_values' }))
    expect(await screen.findByText('Entry-50')).toBeInTheDocument()
    expect(screen.queryByText('Entry-51')).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'common.next' }))
    expect(await screen.findByText('Entry-51')).toBeInTheDocument()
    expect(screen.getByText('Entry-52')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'common.next' })).toBeDisabled()
    await user.click(screen.getByRole('button', { name: 'common.previous' }))
    expect(await screen.findByText('Entry-1')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'common.next' }))
    await screen.findByText('Entry-52')
    mockDataApiService.get.mockClear()
    mockIpcRequest.mockResolvedValueOnce(rows.slice(0, 1))
    const input = screen.getByLabelText('settings.redaction.audit.search_placeholder')
    await user.type(input, 'private')
    expect(mockDataApiService.get).not.toHaveBeenCalled()
    expect(await screen.findByText('Entry-1')).toBeInTheDocument()
    expect(screen.queryByText('Entry-52')).not.toBeInTheDocument()
    expect(mockIpcRequest).toHaveBeenCalledExactlyOnceWith('redaction.search_' + mode, {
      days: 30,
      search: 'private',
      limit: 51,
      offset: 0
    })
    await user.clear(input)
    expect(await screen.findByText('Entry-50')).toBeInTheDocument()
  })

  it('returns to a full first page when cleanup removes the only value on page two', async () => {
    const user = userEvent.setup()
    const rows = Array.from({ length: 51 }, (_, i) => ({
      ...value,
      valueHash: String(i),
      maskedPreview: `Value ${i + 1}`,
      canReveal: false
    }))
    mockDataApiService.get.mockImplementation(async (path, options) => {
      if (path !== '/redaction/values') return []
      const { offset = 0, limit = 50 } = options?.query ?? {}
      return rows.slice(offset, offset + limit)
    })
    openConsole()
    await user.click(screen.getByRole('radio', { name: 'settings.redaction.audit.mode_values' }))
    await user.click(await screen.findByRole('button', { name: 'common.next' }))
    await screen.findByText('Value 51')
    rows.pop()
    await act(() => mockDataApiService._emitDataChange([{ endpoint: '/redaction/values', kind: 'membership' }]))
    expect(await screen.findByText('Value 1')).toBeInTheDocument()
    await waitFor(() => expect(screen.queryByRole('button', { name: 'common.next' })).not.toBeInTheDocument())
    expect(screen.getByText('Value 50')).toBeInTheDocument()
  })

  it('drops deleted requests, their open details and inactive value rows on a membership change', async () => {
    const user = userEvent.setup()
    openConsole()
    const values = screen.getByRole('radio', { name: 'settings.redaction.audit.mode_values' })
    await user.click(values)
    await screen.findByText('a***@example.com')
    await user.click(screen.getByRole('radio', { name: 'settings.redaction.audit.mode_requests' }))
    await user.click(await screen.findByRole('button', { name: /Codex/ }))
    await screen.findByText('[CS_EMAIL_1]')
    mockDataApiService.get.mockImplementation(async (path) => (path.startsWith('/redaction/requests/') ? null : []))
    await act(() =>
      mockDataApiService._emitDataChange([
        { endpoint: '/redaction/requests', kind: 'membership' },
        { endpoint: '/redaction/values', kind: 'membership' }
      ])
    )
    await waitFor(() => expect(screen.queryByText('[CS_EMAIL_1]')).not.toBeInTheDocument())
    await user.keyboard('{Escape}')
    await screen.findByText('settings.redaction.audit.empty_requests')
    const refresh = Promise.withResolvers<never[]>()
    mockDataApiService.get.mockReturnValueOnce(refresh.promise)
    await user.click(values)
    expect(screen.queryByText('a***@example.com')).not.toBeInTheDocument()
    await act(async () => refresh.resolve([]))
    expect(await screen.findByText('settings.redaction.audit.empty_values')).toBeInTheDocument()
  })

  it('groups requests across UTC midnight and keeps the same UTC time in the detail', async ({ onTestFinished }) => {
    vi.setSystemTime(new Date('2026-12-27T10:00:00Z'))
    onTestFinished(() => {
      vi.useRealTimers()
    })
    const user = userEvent.setup()
    const latest = { ...request, createdAt: Date.parse('2026-12-27T00:59:00Z') }
    const previous = {
      ...request,
      id: 'previous',
      sourceName: 'Previous',
      createdAt: Date.parse('2026-12-26T23:59:00Z')
    }
    mockDataApiService.get.mockImplementation(async (path) =>
      path === '/redaction/requests' ? [latest, previous] : { request: latest, hits: [hit] }
    )
    openConsole()

    const row = await screen.findByRole('button', { name: /Codex/ })
    expect(screen.getByRole('heading', { name: /settings.redaction.hero.today.*UTC/ })).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: /2026-12-26.*UTC/ })).toBeInTheDocument()
    const timestamp = within(row).getByText('00:59').title
    expect(timestamp).toMatch(/00:59:00.*UTC/)
    await user.click(row)
    expect(await within(await screen.findByRole('dialog')).findByText(timestamp)).toBeInTheDocument()
  })

  it('withholds the previous hit and its actions until the selected request resolves', async () => {
    const user = userEvent.setup()
    const second = {
      ...request,
      id: 'req-2',
      sourceName: 'Second',
      status: 'degraded',
      degradedReason: 'model_timeout',
      redactedCount: 0,
      restoredCount: 0,
      distinctValueCount: 0,
      secretHits: 0,
      ruleHits: 0
    }
    const pending = Promise.withResolvers<unknown>()
    mockDataApiService.get.mockImplementation(async (path) => {
      if (path === '/redaction/requests') return [request, second]
      return path.endsWith('/req-2') ? pending.promise : { request, hits: [hit] }
    })
    openConsole()
    await user.click(await screen.findByRole('button', { name: /Codex/ }))
    await screen.findByText('[CS_EMAIL_1]')
    await user.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    await user.click(screen.getByRole('button', { name: /Second/ }))
    expect(screen.queryByText('[CS_EMAIL_1]')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'settings.redaction.audit.add_whitelist' })).not.toBeInTheDocument()
    expect(screen.getByText('settings.redaction.audit.detail_loading')).toBeInTheDocument()
    await act(async () => pending.resolve({ request: second, hits: [] }))
    expect(await screen.findByText('settings.redaction.audit.reason.model_timeout')).toBeInTheDocument()
    expect(screen.queryByText('settings.redaction.audit.no_hits')).not.toBeInTheDocument()
  })

  it('opens request details, reveals encrypted value, and adds to whitelist', async () => {
    const user = userEvent.setup()
    openConsole()

    await user.click(await screen.findByRole('button', { name: /Codex/ }))
    expect(await screen.findByText('[CS_EMAIL_1]')).toBeInTheDocument()
    expect(await screen.findByText('a***@example.com')).toBeInTheDocument()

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
    openConsole()
    const byValue = screen.getByRole('radio', { name: 'settings.redaction.audit.mode_values' })
    await user.click(byValue)
    await user.click(screen.getByRole('button', { name: 'settings.redaction.audit.reveal_original' }))
    expect(await screen.findByText('alice@example.com')).toBeInTheDocument()

    await user.click(screen.getByRole('radio', { name: 'settings.redaction.audit.mode_requests' }))
    await user.click(byValue)
    expect(screen.queryByText('alice@example.com')).not.toBeInTheDocument()
    expect(await screen.findByText('a***@example.com')).toBeInTheDocument()
  })

  it.each(['window', 'tab'])('masks originals and discards pending reveals after hiding the %s', async (target) => {
    const user = userEvent.setup()
    const row = (mode: 'visible' | 'hidden') => (
      <Activity mode={mode}>
        <RedactionValueRow item={hit} />
      </Activity>
    )
    const { rerender } = render(row('visible'))
    const hideAndReturn = () => {
      if (target === 'tab') {
        rerender(row('hidden'))
        rerender(row('visible'))
      } else {
        const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
        fireEvent(document, new Event('visibilitychange'))
        visibility.mockReturnValue('visible')
        fireEvent(document, new Event('visibilitychange'))
        visibility.mockRestore()
      }
    }
    const reveal = () => user.click(screen.getByRole('button', { name: 'settings.redaction.audit.reveal_original' }))
    await reveal()
    expect(await screen.findByText('alice@example.com')).toBeInTheDocument()
    hideAndReturn()
    expect(screen.getByText(hit.maskedPreview)).toBeInTheDocument()

    const pending = Promise.withResolvers<{ value: string }>()
    mockIpcRequest.mockReturnValueOnce(pending.promise)
    await reveal()
    hideAndReturn()
    await act(async () => pending.resolve({ value: 'late@example.com' }))
    expect(screen.queryByText('late@example.com')).not.toBeInTheDocument()
    expect(screen.getByText(hit.maskedPreview)).toBeInTheDocument()
    await reveal()
    expect(await screen.findByText('alice@example.com')).toBeInTheDocument()
  })

  it('keeps request details masked when a reveal finishes after the dialog closes', async () => {
    const user = userEvent.setup()
    const pending = Promise.withResolvers<{ value: string }>()
    mockIpcRequest.mockReturnValueOnce(pending.promise)
    openConsole()
    const request = await screen.findByRole('button', { name: /Codex/ })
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
    openConsole()

    await user.click(screen.getByRole('radio', { name: 'settings.redaction.audit.mode_values' }))
    expect(await screen.findByText('a***@example.com')).toBeInTheDocument()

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

  it('shows local agent logos and preset labels alongside custom agent names without duplicating identical names', async () => {
    mockDataApiService.get.mockImplementation(async (endpoint) => {
      if (endpoint === '/redaction/requests') {
        return [
          {
            ...request,
            id: 'req-local-custom',
            sourceType: 'agent',
            sourceName: '测试',
            sourceAgentType: 'local',
            sourceAgentPresetId: 'opencode'
          },
          {
            ...request,
            id: 'req-local-same',
            sourceType: 'agent',
            sourceName: 'OpenCode',
            sourceAgentType: 'local',
            sourceAgentPresetId: 'opencode'
          },
          {
            ...request,
            id: 'req-cherry-agent',
            sourceType: 'agent',
            sourceName: 'Reviewer',
            sourceAgentType: 'claude-code',
            sourceAgentAvatar: '🤖'
          }
        ]
      }
      return []
    })

    openConsole()

    const customBtn = await screen.findByRole('button', { name: /测试/ })
    expect(customBtn.querySelector('[data-slot="cli-icon"]')).toBeInTheDocument()
    expect(within(customBtn).getByText('(OpenCode)')).toBeInTheDocument()

    const sameBtn = screen.getAllByRole('button', { name: /OpenCode/ }).find((btn) => btn !== customBtn)!
    expect(sameBtn).toBeDefined()
    expect(sameBtn.querySelector('[data-slot="cli-icon"]')).toBeInTheDocument()
    expect(within(sameBtn).queryByText('(OpenCode)')).not.toBeInTheDocument()

    const cherryBtn = screen.getByRole('button', { name: /Reviewer/ })
    expect(cherryBtn.querySelector('[data-slot="cli-icon"]')).not.toBeInTheDocument()
    expect(within(cherryBtn).getByText('Reviewer')).toBeInTheDocument()
  })

  it('renders uploaded agent image avatars and filters live events by resolved local preset name', async () => {
    const user = userEvent.setup()
    mockDataApiService.get.mockImplementation(async (endpoint) => {
      if (endpoint === '/redaction/requests') {
        return [
          {
            ...request,
            id: 'req-uploaded-avatar',
            sourceType: 'agent',
            sourceName: 'Uploader',
            sourceAgentType: 'claude-code',
            sourceAgentAvatar: 'cherry-file://avatar-1'
          }
        ]
      }
      return []
    })

    openConsole()

    const uploadedBtn = await screen.findByRole('button', { name: /Uploader/ })
    const avatarImg = uploadedBtn.querySelector('img')
    expect(avatarImg).toBeInTheDocument()
    expect(avatarImg).toHaveAttribute('src', 'cherry-file://avatar-1')

    await user.click(screen.getByRole('radio', { name: 'settings.redaction.audit.mode_live' }))
    const liveLocalEvent: RedactionLiveEvent = {
      ...request,
      id: 'live-local',
      requestId: 'r-live-local',
      sourceType: 'agent',
      sourceName: 'Builder',
      sourceAgentId: 'agent-builder',
      sourceAgentType: 'local',
      sourceAgentPresetId: 'opencode'
    }
    const liveOtherEvent: RedactionLiveEvent = {
      ...request,
      id: 'live-other',
      requestId: 'r-live-other',
      sourceType: 'chat',
      sourceName: 'Cherry Chat'
    }
    act(() => {
      for (const listener of liveListeners) {
        listener(liveLocalEvent)
        listener(liveOtherEvent)
      }
    })

    expect(await screen.findByText('Builder')).toBeInTheDocument()
    expect(screen.getByText('Cherry Chat')).toBeInTheDocument()

    await user.type(screen.getByLabelText('common.search'), 'OpenCode')
    expect(screen.getByText('Builder')).toBeInTheDocument()
    expect(screen.queryByText('Cherry Chat')).not.toBeInTheDocument()
  })

  it('renders custom local profile avatars ahead of the base CLI logo while keeping preset hint', async () => {
    mockDataApiService.get.mockImplementation(async (endpoint) => {
      if (endpoint === '/redaction/requests') {
        return [
          {
            ...request,
            id: 'req-custom-local-profile',
            sourceType: 'agent',
            sourceName: 'Custom OpenCode',
            sourceAgentType: 'local',
            sourceAgentPresetId: 'opencode',
            sourceAgentAvatar: 'cherry-file://custom-local-avatar'
          }
        ]
      }
      return []
    })

    openConsole()

    const btn = await screen.findByRole('button', { name: /Custom OpenCode/ })
    const img = btn.querySelector('img')
    expect(img).toBeInTheDocument()
    expect(img).toHaveAttribute('src', 'cherry-file://custom-local-avatar')
    expect(btn.querySelector('[data-slot="cli-icon"]')).not.toBeInTheDocument()
    expect(within(btn).getByText('(OpenCode)')).toBeInTheDocument()
  })
})
