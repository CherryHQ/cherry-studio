import { act, fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import i18n from '@renderer/i18n/resolver'
import type { CherryMessagePart } from '@shared/data/types/message'

import { projectToolCall } from '../../model/projectToolCall'
import type { ToolCallView, ToolExecutionState } from '../../model/toolCallView'
import { MessageKnowledgeSearchToolTitle } from '../MessageKnowledgeSearch'

const modelNote =
  'No matches in the requested knowledge bases. If you are not sure which bases to search, call kb_list first to inspect available bases and their sample sources, then retry kb_search with refined baseIds or query.'

const refinedModelNote =
  `${modelNote} Try restating the core claim in domain-neutral terms without domain-specific nouns, since embedding recall clusters by topic domain. ` +
  'You can also try alternate access paths such as concept names, author names, or synonyms rather than one keyword set.'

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

function completedView(raw: unknown) {
  return createKnowledgeView({ execution: { phase: 'done', output: { storage: 'inline', raw, isError: false } } })
}

function acpView(text: string) {
  const acpPart: CherryMessagePart = {
    type: 'dynamic-tool',
    toolCallId: 'acp-kb-1',
    toolName: 'mcp__cherry-tools__kb_search',
    state: 'output-available',
    input: { query: 'Cherry ACP' },
    output: [{ type: 'content', content: { type: 'text', text } }],
    callProviderMetadata: {
      cherry: {
        canonicalTool: {
          kind: 'custom',
          customType: 'cherry:kb_search',
          payload: { toolName: 'kb_search', input: { query: 'Cherry ACP' } },
          fallback: { kind: 'generic', name: 'kb_search', title: 'Cherry ACP', category: 'search' }
        }
      }
    }
  }
  return projectToolCall(acpPart)!
}

describe('MessageKnowledgeSearchToolTitle', () => {
  beforeEach(async () => {
    await i18n.changeLanguage('en-US')
  })

  it('keeps showing the spinner while the search is in flight', () => {
    render(<MessageKnowledgeSearchToolTitle view={createKnowledgeView()} />)

    expect(screen.getByText(i18n.t('message.searching'))).toBeInTheDocument()
    expect(screen.getByText('Cherry Studio')).toBeInTheDocument()
    expect(screen.queryByText(i18n.t('message.tools.error'))).not.toBeInTheDocument()
  })

  it('marks a failed search instead of spinning forever', () => {
    render(<MessageKnowledgeSearchToolTitle view={createKnowledgeView({ execution: { phase: 'error' } })} />)

    expect(screen.getByText('Cherry Studio')).toBeInTheDocument()
    expect(screen.getByText(i18n.t('message.tools.error'))).toBeInTheDocument()
    expect(screen.queryByText(i18n.t('message.searching'))).not.toBeInTheDocument()
    expect(screen.queryByRole('button')).not.toBeInTheDocument()
  })

  it('renders a terminal error when malformed input has no usable query', () => {
    render(
      <MessageKnowledgeSearchToolTitle
        view={createKnowledgeView({ input: undefined, execution: { phase: 'error' } })}
      />
    )

    expect(screen.getByText(i18n.t('message.tools.error'))).toBeInTheDocument()
    expect(screen.queryByText(i18n.t('message.searching'))).not.toBeInTheDocument()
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

    expect(screen.getByText(i18n.t('message.websearch.fetch_complete', { count: 1 }))).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button'))
    expect(screen.getByText('1')).toBeInTheDocument()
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

    expect(screen.getByText(i18n.t('message.tools.error'))).toBeInTheDocument()
    expect(screen.queryByText(i18n.t('message.websearch.fetch_complete', { count: 0 }))).not.toBeInTheDocument()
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

    expect(screen.getByText(i18n.t('message.tools.error'))).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button'))
    expect(await screen.findByText('Vector store unavailable')).toBeInTheDocument()
  })

  it.each([
    ['plain text', completedView(modelNote)],
    ['MCP', completedView({ content: [{ type: 'text', text: modelNote }] })],
    ['ACP', acpView(modelNote)],
    ['refined plain text', completedView(refinedModelNote)],
    ['refined MCP', completedView({ content: [{ type: 'text', text: refinedModelNote }] })],
    ['short note', completedView('No matches in the requested knowledge bases.')]
  ] as const)('localizes expanded %s empty results without exposing model instructions', async (_, view) => {
    await i18n.changeLanguage('zh-CN')
    render(<MessageKnowledgeSearchToolTitle view={view} />)
    expect(screen.getByText('0 个搜索结果')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button'))
    expect(await screen.findByText('在所选知识库中未找到匹配结果。')).toBeInTheDocument()
    expect(document.body).not.toHaveTextContent(
      /No matches in the requested knowledge bases|kb_list|retry kb_search|domain-neutral|alternate access paths/i
    )
  })

  it('updates the expanded explanation and count when the language changes', async () => {
    render(<MessageKnowledgeSearchToolTitle view={completedView(modelNote)} />)
    fireEvent.click(screen.getByRole('button'))
    expect(screen.getByText(i18n.t('message.websearch.fetch_complete', { count: 0 }))).toBeInTheDocument()
    expect(
      await screen.findByText('No matching content was found in the requested knowledge bases.')
    ).toBeInTheDocument()
    expect(document.body).not.toHaveTextContent(/kb_list|retry kb_search/)
    await act(async () => {
      await i18n.changeLanguage('ja-JP')
    })
    expect(screen.getByText('0件の検索結果')).toBeInTheDocument()
    expect(screen.getByText(i18n.t('message.knowledge.no_matches'))).toBeInTheDocument()
    expect(document.body).not.toHaveTextContent(/kb_list|retry kb_search/)
  })

  it('keeps empty arrays count-only', () => {
    render(<MessageKnowledgeSearchToolTitle view={completedView([])} />)
    expect(screen.getByText(i18n.t('message.websearch.fetch_complete', { count: 0 }))).toBeInTheDocument()
    expect(screen.queryByRole('button')).not.toBeInTheDocument()
  })

  it('preserves other plain text explanations', async () => {
    const note = 'No matches in the selected folder.'
    render(<MessageKnowledgeSearchToolTitle view={completedView(note)} />)
    fireEvent.click(screen.getByRole('button'))
    expect(await screen.findByText(note)).toBeInTheDocument()
  })

  it('preserves MCP error details', async () => {
    const raw = { isError: true, content: [{ type: 'text', text: 'Index unavailable' }] }
    render(<MessageKnowledgeSearchToolTitle view={completedView(raw)} />)
    expect(screen.getByText(i18n.t('message.tools.error'))).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button'))
    expect(await screen.findByText('Index unavailable')).toHaveClass('text-danger')
  })

  it('renders nested ACP content-wrapped kb_search results projected through projectToolCall', async () => {
    render(
      <MessageKnowledgeSearchToolTitle view={acpView(JSON.stringify([{ id: 1, content: 'ACP Hit', score: 0.9 }]))} />
    )

    expect(screen.getByText(i18n.t('message.websearch.fetch_complete', { count: 1 }))).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button'))
    expect(screen.getByText('1')).toBeInTheDocument()
    expect(await screen.findByText('ACP Hit')).toBeInTheDocument()
  })

  it('shows Result unknown instead of spinning when turnEnded is true on unfinished ACP kb_search', () => {
    const acpUnfinishedPart: CherryMessagePart = {
      type: 'dynamic-tool',
      toolCallId: 'acp-kb-unfinished',
      toolName: 'mcp__cherry-tools__kb_search',
      state: 'input-available',
      input: { query: 'Cherry ACP' },
      callProviderMetadata: {
        cherry: {
          canonicalTool: {
            kind: 'custom',
            customType: 'cherry:kb_search',
            status: 'in_progress',
            turnEnded: true,
            payload: { toolName: 'kb_search', input: { query: 'Cherry ACP' } },
            fallback: { kind: 'generic', name: 'kb_search', title: 'Cherry ACP', category: 'search' }
          }
        }
      }
    }
    render(<MessageKnowledgeSearchToolTitle view={projectToolCall(acpUnfinishedPart)!} />)

    expect(screen.getByText(i18n.t('local_agents.tool_result_unknown'))).toBeInTheDocument()
    expect(screen.queryByText(i18n.t('message.searching'))).not.toBeInTheDocument()
  })
})
