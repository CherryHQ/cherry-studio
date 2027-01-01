import { fireEvent, render, screen, within } from '@testing-library/react'
import type * as ReactI18next from 'react-i18next'
import { describe, expect, it, vi } from 'vitest'

import { toolResultService } from '@renderer/services/aiTransport'

import type * as MessageListModule from '../../../MessageListProvider'
import type { ToolCallView, ToolExecutionState } from '../../model/toolCallView'
import { MessageWebSearchToolTitle } from '../MessageWebSearch'

vi.mock('react-i18next', async (importOriginal) => {
  const actual = await importOriginal<typeof ReactI18next>()

  return {
    ...actual,
    useTranslation: () => ({
      t: (key: string, params?: Record<string, string | number>) => {
        if (key === 'message.websearch.fetch_empty') return 'No search results found'
        if (key === 'message.websearch.fetch_opaque') return 'Searched by the model'
        if (key === 'message.tools.truncated') return `${key} ${params?.size}`
        if (key === 'message.tools.error') return 'Failed'
        if (key === 'message.websearch.fetch_complete') return `${params?.count} search results`
        return key
      }
    })
  }
})

const actions = vi.hoisted(() => ({ openExternalUrl: vi.fn() as undefined | ReturnType<typeof vi.fn> }))
vi.mock('../../../MessageListProvider', async (importOriginal) => ({
  ...(await importOriginal<typeof MessageListModule>()),
  useOptionalMessageListActions: () => actions
}))

it('renders text without an external navigation capability', () => {
  actions.openExternalUrl = undefined
  try {
    const rawOutput = [{ id: 1, url: 'https://example.org', title: 'No action', content: 'Preview' }]
    render(<MessageWebSearchToolTitle view={createWebSearchView({ rawOutput })} />)
    fireEvent.click(screen.getByRole('button'))
    expect(screen.getByText('No action')).toBeVisible()
    expect(screen.queryByRole('link')).toBeNull()
  } finally {
    actions.openExternalUrl = vi.fn()
  }
})

// Favicon fetches remote icons on mount; stub it so the test stays offline and we can assert the hostname.
vi.mock('@renderer/components/icons/FallbackFavicon', () => ({
  default: ({ hostname, alt }: { hostname: string; alt: string }) => (
    <span data-testid="favicon" data-hostname={hostname} aria-label={alt} />
  )
}))

function createWebSearchView(
  overrides: {
    id?: string
    name?: string
    toolType?: ToolCallView['identity']['toolType']
    input?: unknown
    rawOutput?: unknown
    phase?: 'done' | 'error'
  } = {}
): ToolCallView {
  const name = overrides.name ?? 'web_search'
  const phase = overrides.phase ?? 'done'
  const execution: ToolExecutionState =
    phase === 'error'
      ? {
          phase: 'error',
          errorText: 'Failed',
          output: { storage: 'inline', raw: overrides.rawOutput, isError: true }
        }
      : {
          phase: 'done',
          output: { storage: 'inline', raw: overrides.rawOutput, isError: false }
        }
  return {
    id: overrides.id ?? 'tool-call-1',
    identity: {
      toolCallId: overrides.id ?? 'tool-call-1',
      wireName: name,
      displayName: name,
      toolType: overrides.toolType ?? 'builtin'
    },
    input: overrides.input ?? { query: 'Cherry Studio' },
    execution,
    turnEnded: false
  }
}

describe('MessageWebSearchToolTitle', () => {
  it('shows the query and an empty-result label without a disclosure', () => {
    render(<MessageWebSearchToolTitle view={createWebSearchView({ rawOutput: [] })} />)

    expect(screen.getByText('Cherry Studio')).toBeInTheDocument()
    expect(screen.getByText('No search results found')).toBeInTheDocument()
    expect(screen.queryByRole('button')).not.toBeInTheDocument()
  })

  it('shows the query in the header and renders each result as a link with a local rank and domain', async () => {
    render(
      <MessageWebSearchToolTitle
        view={createWebSearchView({
          rawOutput: [
            { id: 1, title: 'Cherry Studio', url: 'https://www.cherry-ai.com/blog', content: 'Cherry Studio' }
          ]
        })}
      />
    )

    // Header shows the query + the result count (collapse body is not rendered yet).
    const header = screen.getByRole('button')
    expect(within(header).getByText('Cherry Studio')).toBeInTheDocument()
    expect(within(header).getByText('1 search results')).toBeInTheDocument()

    fireEvent.click(header)

    const link = await screen.findByRole('link')
    expect(link).toHaveAttribute('href', 'https://www.cherry-ai.com/blog')

    expect(screen.getByText('cherry-ai.com')).toBeInTheDocument()
    expect(screen.queryByTestId('favicon')).toBeNull()
  })

  it('groups exact duplicates without changing citation targets or exposing tracking parameters', () => {
    const url = 'https://example.org/doc?token=hidden'
    const rawOutput = [
      { id: 1, url, title: 'Docs', content: 'Useful extract' },
      { id: 2, url, title: 'Repeated', content: 'Copy' }
    ]
    render(<MessageWebSearchToolTitle view={createWebSearchView({ rawOutput })} />)
    fireEvent.click(screen.getByRole('button'))
    expect(screen.getByRole('link')).toHaveAttribute('href', url)
    expect(screen.getByText('Useful extract')).toBeVisible()
    expect(screen.queryByText(/hidden/)).toBeNull()
  })

  it('reveals the normalized failure diagnostic when the failed header is clicked', async () => {
    const diagnostic =
      'Web search is unavailable because no compatible provider is configured. Configure one in Settings → Web Search, then try again.'

    render(
      <MessageWebSearchToolTitle
        view={createWebSearchView({
          id: 'tool-call-error-diagnostic',
          phase: 'error',
          rawOutput: { isError: true, content: [{ type: 'text', text: diagnostic }] }
        })}
      />
    )

    expect(screen.getByText('Failed')).toBeInTheDocument()
    expect(screen.queryByText(diagnostic)).toBeNull()
    expect(screen.queryByText('Searched by the model')).toBeNull()

    fireEvent.click(screen.getByRole('button'))

    expect(await screen.findByText(diagnostic)).toBeInTheDocument()
    expect(screen.queryByText('Searched by the model')).toBeNull()
  })

  it('shows a failed label without a disclosure when the normalized error has no text', () => {
    render(
      <MessageWebSearchToolTitle
        view={createWebSearchView({
          id: 'tool-call-error-empty',
          phase: 'error',
          rawOutput: { isError: true, content: [] }
        })}
      />
    )

    expect(screen.getByText('Failed')).toBeInTheDocument()
    expect(screen.queryByRole('button')).not.toBeInTheDocument()
  })

  it('keeps a failed foreign opaque payload unexpandable', () => {
    render(
      <MessageWebSearchToolTitle
        view={createWebSearchView({
          id: 'tool-call-error-opaque',
          phase: 'error',
          rawOutput: '----MOONSHOT ENCRYPTED BEGIN----abc----MOONSHOT ENCRYPTED END----'
        })}
      />
    )

    expect(screen.getByText('Failed')).toBeInTheDocument()
    expect(screen.queryByRole('button')).not.toBeInTheDocument()
  })
})

describe('MessageWebSearchToolTitle — foreign result shapes', () => {
  const opaqueView = createWebSearchView({
    id: 'call-1',
    input: { query: 'latest llm models' },
    rawOutput: '----MOONSHOT ENCRYPTED BEGIN----abc----MOONSHOT ENCRYPTED END----'
  })

  it('does not claim zero results when the output is not ours to parse', () => {
    render(<MessageWebSearchToolTitle view={opaqueView} />)

    expect(screen.getByText('Searched by the model')).toBeTruthy()
    expect(screen.queryByText('No search results found')).toBeNull()
  })

  it('marks a failed call instead of spinning forever', () => {
    render(<MessageWebSearchToolTitle view={{ ...opaqueView, execution: { phase: 'error', errorText: 'Failed' } }} />)

    expect(screen.getByText('Failed')).toBeTruthy()
  })
})

describe('MessageWebSearchToolTitle — provider-executed Responses actions', () => {
  it('shows the provider search query when the tool input is empty', () => {
    render(
      <MessageWebSearchToolTitle
        view={createWebSearchView({
          id: 'provider-search',
          name: 'webSearch',
          toolType: 'provider',
          input: {},
          rawOutput: { action: { type: 'search', query: 'DeepSeek V4 latest news' } }
        })}
      />
    )

    expect(screen.getByText('DeepSeek V4 latest news')).toBeInTheDocument()
    expect(screen.getByText('Searched by the model')).toBeInTheDocument()
  })

  it('shows the opened page URL returned by DeepSeek', () => {
    render(
      <MessageWebSearchToolTitle
        view={createWebSearchView({
          id: 'provider-open-page',
          name: 'webSearch',
          toolType: 'provider',
          input: {},
          rawOutput: { action: { type: 'openPage', url: 'https://example.com/news' } }
        })}
      />
    )

    expect(screen.getByText('example.com/news')).toBeInTheDocument()
    expect(screen.getByText('Searched by the model')).toBeInTheDocument()
  })
})

// Catch loss of the saved tail while keeping each rendered text page bounded.
describe('MessageWebSearchToolTitle — long text history', () => {
  it.each(['raw', 'normalized', 'object'] as const)(
    'makes the full %s result reachable in bounded pages',
    async (shape) => {
      const text = 'Search result\n'.padEnd(59_830, 'x') + 'END_OF_RESULT'
      expect(text).toHaveLength(59_843)
      const rawOutput = shape === 'object' ? { report: text } : text
      const view = createWebSearchView({ name: 'WebSearch', rawOutput })
      const normalizedView: ToolCallView =
        shape === 'normalized'
          ? {
              ...view,
              execution: {
                phase: 'done',
                output: { storage: 'inline', raw: { content: [{ type: 'text', text }] }, text, isError: false }
              }
            }
          : view
      render(<MessageWebSearchToolTitle view={normalizedView} />)
      fireEvent.click(screen.getByRole('button'))
      const next = await screen.findByRole('button', { name: 'common.next' })
      const expected = shape === 'object' ? JSON.stringify(rawOutput, null, 2) : text
      const first = screen.getByText(expected.slice(0, 50_000), { normalizer: (value) => value }).textContent ?? ''
      expect(first).toHaveLength(50_000)
      expect(first).not.toContain('END_OF_RESULT')
      expect(screen.getByText(/message.tools.truncated/)).toBeInTheDocument()
      fireEvent.click(next)
      const last = screen.getByText(expected.slice(50_000), { normalizer: (value) => value }).textContent ?? ''
      expect(last).toContain('END_OF_RESULT')
      expect(first + last).toBe(shape === 'object' ? JSON.stringify(rawOutput, null, 2) : text)
      expect(screen.queryByRole('button', { name: 'common.next' })).not.toBeInTheDocument()
      fireEvent.click(screen.getByRole('button', { name: 'common.previous' }))
      expect(screen.getByText(first, { normalizer: (value) => value })).toBeInTheDocument()
    }
  )

  it('keeps a result at the limit readable without pagination', async () => {
    const text = 'x'.repeat(50_000)
    render(<MessageWebSearchToolTitle view={createWebSearchView({ name: 'WebSearch', rawOutput: text })} />)
    fireEvent.click(screen.getByRole('button'))
    expect(await screen.findByText(text)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'common.next' })).not.toBeInTheDocument()
    expect(screen.queryByText(/message.tools.truncated/)).not.toBeInTheDocument()
  })
})

it('reports UTF-8 bytes for a non-ASCII inline result', async () => {
  render(
    <MessageWebSearchToolTitle view={createWebSearchView({ name: 'WebSearch', rawOutput: '文'.repeat(60_000) })} />
  )
  fireEvent.click(screen.getByRole('button'))
  expect(await screen.findByText(/message.tools.truncated/)).toHaveTextContent('176 KB')
})

describe('MessageWebSearchToolTitle — deferred history', () => {
  it('retains the saved excerpt when the backing file cannot be read', async () => {
    const ref = { topicId: 'missing-websearch', messageId: 'message', toolCallId: 'search' }
    const release = toolResultService.retainTopic(ref.topicId)
    vi.mocked(window.api.ipcApi.request).mockResolvedValue({ ok: true, data: { status: 'missing' } })
    const { unmount } = render(
      <MessageWebSearchToolTitle
        view={createWebSearchView({
          name: 'WebSearch',
          rawOutput: {
            $deferredToolResult: ref,
            excerpt: { head: 'Saved head', tail: 'Saved tail' }
          }
        })}
      />
    )
    try {
      fireEvent.click(screen.getByRole('button'))
      expect(await screen.findByText(/Saved head/)).toHaveTextContent('Saved tail')
      expect(await screen.findByText('message.tools.noData')).toBeInTheDocument()
    } finally {
      unmount()
      release()
    }
  })

  it('reads bounded saved text pages on expansion and reaches the saved tail', async () => {
    const saved = new TextEncoder().encode('文'.repeat(100_000) + 'END_OF_RESULT')
    const firstText = new TextDecoder().decode(saved.subarray(0, 262_143))
    const tailText = new TextDecoder().decode(saved.subarray(262_143))
    const ref = { topicId: 'websearch-history', messageId: 'message', toolCallId: 'search' }
    const release = toolResultService.retainTopic(ref.topicId)
    const request = vi.mocked(window.api.ipcApi.request)
    request.mockImplementation(async (_route, input) => {
      const options = input as { purpose?: string; cursor?: number }
      return {
        ok: true,
        data:
          options.purpose === 'preview'
            ? { status: 'ready', purpose: 'preview', output: 'Preview only', truncated: true }
            : options.cursor === 262_143
              ? { status: 'ready', purpose: 'text-range', text: tailText }
              : { status: 'ready', purpose: 'text-range', text: firstText, nextCursor: 262_143 }
      }
    })
    const { unmount } = render(
      <MessageWebSearchToolTitle
        view={createWebSearchView({ name: 'WebSearch', rawOutput: { $deferredToolResult: ref } })}
      />
    )
    try {
      expect(screen.queryByText(firstText)).not.toBeInTheDocument()
      fireEvent.click(await screen.findByRole('button'))
      expect(await screen.findByText(firstText)).toBeInTheDocument()
      fireEvent.click(screen.getByRole('button', { name: 'common.next' }))
      expect(await screen.findByText(tailText)).toBeInTheDocument()
      fireEvent.click(screen.getByRole('button', { name: 'common.previous' }))
      expect(await screen.findByText(firstText)).toBeInTheDocument()
    } finally {
      unmount()
      release()
      request.mockReset()
    }
  })
})

it('keeps an emoji crossing the page boundary intact on both pages', async () => {
  const first = 'x'.repeat(49_999)
  const tail = '😀END_OF_RESULT'
  render(<MessageWebSearchToolTitle view={createWebSearchView({ name: 'WebSearch', rawOutput: first + tail })} />)
  fireEvent.click(screen.getByRole('button'))
  const next = await screen.findByRole('button', { name: 'common.next' })
  expect(screen.getByText(first)).toHaveTextContent(first)
  fireEvent.click(next)
  expect(screen.getByText(tail)).toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: 'common.previous' }))
  expect(screen.getByText(first)).toBeInTheDocument()
})
