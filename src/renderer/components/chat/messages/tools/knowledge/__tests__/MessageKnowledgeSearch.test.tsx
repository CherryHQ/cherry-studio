import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import type { ToolCallView, ToolExecutionState } from '../../model/toolCallView'
import { MessageKnowledgeSearchToolTitle } from '../MessageKnowledgeSearch'

vi.mock('@renderer/i18n/resolver', () => ({
  default: {
    t: (key: string, params?: Record<string, number>) => {
      if (key === 'message.searching') return 'Searching'
      if (key === 'message.tools.error') return 'Failed'
      if (key === 'message.websearch.fetch_complete') return `${params?.count} search results`
      return key
    }
  }
}))

vi.mock('lucide-react', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  return {
    ...actual,
    FileSearch: ({ className, size }: { className?: string; size?: number | string }) => (
      <span data-testid="file-search-icon" data-size={size} className={className} />
    )
  }
})

function createKnowledgeView(
  overrides: {
    input?: unknown
    execution?: ToolExecutionState
  } = {}
): ToolCallView {
  return {
    id: 'tool-call-1',
    identity: {
      toolCallId: 'tool-call-1',
      wireName: 'kb_search',
      displayName: 'kb_search',
      toolType: 'builtin'
    },
    input: 'input' in overrides ? overrides.input : { query: 'Cherry Studio', baseIds: ['base-1'] },
    execution: overrides.execution ?? { phase: 'running' },
    turnEnded: false
  }
}

describe('MessageKnowledgeSearchToolTitle', () => {
  it('keeps showing the spinner while the search is in flight', () => {
    render(<MessageKnowledgeSearchToolTitle view={createKnowledgeView()} />)

    expect(screen.getByText('Searching')).toBeInTheDocument()
    expect(screen.getByText('Cherry Studio')).toBeInTheDocument()
    expect(screen.queryByText('Failed')).not.toBeInTheDocument()
  })

  it('marks a failed search instead of spinning forever', () => {
    render(<MessageKnowledgeSearchToolTitle view={createKnowledgeView({ execution: { phase: 'error' } })} />)

    expect(screen.getByText('Cherry Studio')).toBeInTheDocument()
    expect(screen.getByText('Failed')).toBeInTheDocument()
    expect(screen.queryByText('Searching')).not.toBeInTheDocument()
    expect(screen.queryByRole('button')).not.toBeInTheDocument()
  })

  it('renders a terminal error when malformed input has no usable query', () => {
    render(
      <MessageKnowledgeSearchToolTitle
        view={createKnowledgeView({ input: undefined, execution: { phase: 'error' } })}
      />
    )

    expect(screen.getByText('Failed')).toBeInTheDocument()
    expect(screen.queryByText('Searching')).not.toBeInTheDocument()
  })

  it('wraps result details in the shared disclosure container', async () => {
    render(
      <MessageKnowledgeSearchToolTitle
        view={createKnowledgeView({
          execution: {
            phase: 'done',
            output: { storage: 'inline', raw: [{ id: 1, content: 'Cherry Studio', score: 0.9 }], isError: false }
          }
        })}
      />
    )

    expect(screen.getByText('1 search results')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button'))
    expect(await screen.findByText('Cherry Studio')).toBeInTheDocument()
  })

  it('shows a failed state and expandable message when all targeted knowledge bases fail', async () => {
    const errorNote =
      'Knowledge base search failed (the embedding provider or vector store errored); tell the user instead of retrying.'
    render(
      <MessageKnowledgeSearchToolTitle
        view={createKnowledgeView({
          execution: {
            phase: 'done',
            output: { storage: 'inline', raw: errorNote, isError: false }
          }
        })}
      />
    )

    expect(screen.getByText('Failed')).toBeInTheDocument()
    expect(screen.queryByText(/0 search results/)).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button'))
    expect(await screen.findByText(errorNote)).toBeInTheDocument()
  })

  it('shows structured { error } payloads as Failed with expandable details', async () => {
    render(
      <MessageKnowledgeSearchToolTitle
        view={createKnowledgeView({
          execution: {
            phase: 'done',
            output: { storage: 'inline', raw: { error: 'Vector store unavailable' }, isError: false }
          }
        })}
      />
    )

    expect(screen.getByText('Failed')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button'))
    expect(await screen.findByText('Vector store unavailable')).toBeInTheDocument()
  })

  it('keeps empty-match explanation text inspectable when expanded', async () => {
    const emptyNote = 'No matches in the requested knowledge bases.'
    render(
      <MessageKnowledgeSearchToolTitle
        view={createKnowledgeView({
          execution: {
            phase: 'done',
            output: { storage: 'inline', raw: emptyNote, isError: false }
          }
        })}
      />
    )

    expect(screen.getByText('0 search results')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button'))
    expect(await screen.findByText(emptyNote)).toBeInTheDocument()
  })
})
