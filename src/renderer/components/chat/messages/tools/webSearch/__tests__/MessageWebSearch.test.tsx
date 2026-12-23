import { fireEvent, render, screen, within } from '@testing-library/react'
import type * as ReactI18next from 'react-i18next'
import { describe, expect, it, vi } from 'vitest'

import type * as MessageListModule from '../../../MessageListProvider'
import type { ToolCallView, ToolExecutionState } from '../../model/toolCallView'
import { MessageWebSearchToolTitle } from '../MessageWebSearch'

vi.mock('react-i18next', async (importOriginal) => {
  const actual = await importOriginal<typeof ReactI18next>()

  return {
    ...actual,
    useTranslation: () => ({
      t: (key: string, params?: Record<string, number>) => {
        if (key === 'message.websearch.fetch_empty') return 'No search results found'
        if (key === 'message.websearch.fetch_opaque') return 'Searched by the model'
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
