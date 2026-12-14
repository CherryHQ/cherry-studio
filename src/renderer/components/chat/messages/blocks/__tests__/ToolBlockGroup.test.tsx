import { fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { PROVIDER_WEB_SEARCH_TOOL_NAME } from '@shared/ai/builtinTools'

import type { ToolRenderItem } from '../../tools/toolResponse'
import { ToolBlockGroup, ToolBlockGroupContent, ToolBlockGroupHeaderContent } from '../ToolBlockGroup'

vi.mock('@renderer/components/ErrorBoundary', () => ({
  ErrorBoundary: ({ children }: any) => <>{children}</>
}))

vi.mock('motion/react', () => {
  const Div = ({ ref, children, ...props }: any) => (
    <div ref={ref} {...props}>
      {children}
    </div>
  )
  const proxy = new Proxy({ div: Div, create: (C: any) => C }, { get: (target, key) => (target as any)[key] ?? Div })
  return { AnimatePresence: ({ children }: any) => <>{children}</>, motion: proxy }
})

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, number>) => {
      const count = Number(params?.count ?? 0)
      if (key === 'message.tools.groupHeader') return `${count} tool calls`
      if (key === 'message.tools.digest.editedFiles') return count === 1 ? 'Edited 1 file' : `Edited ${count} files`
      if (key === 'message.tools.digest.ranCommands') return count === 1 ? 'Ran 1 command' : `Ran ${count} commands`
      if (key === 'message.tools.digest.readFiles') return count === 1 ? 'Read 1 file' : `Read ${count} files`
      if (key === 'message.tools.digest.searches') return count === 1 ? '1 search' : `${count} searches`
      if (key === 'message.tools.digest.exploredFiles')
        return count === 1 ? 'Explored 1 file' : `Explored ${count} files`
      if (key === 'message.tools.digest.updatedPlan') return 'Updated plan'
      if (key === 'message.tools.digest.failedCount') return `${count} failed`
      if (key === 'message.tools.digest.moreSteps') return `, +${count} more`
      if (key === 'message.tools.digest.waitingApproval') return 'Waiting for approval'
      if (key === 'message.tools.digest.waitingApprovalCount') return `Waiting for approval (${count})`
      if (key === 'message.tools.digest.separator') return ', '
      return key
    }
  })
}))

vi.mock('../../tools/shared/GenericTools', () => ({
  getEffectiveStatus: (status: string | undefined, isWaiting: boolean) => {
    if (status === 'pending') return isWaiting ? 'waiting' : 'invoking'
    return status ?? 'pending'
  }
}))

vi.mock('../../tools/ToolHeader', () => ({
  __esModule: true,
  getReadableToolActivity: (toolName: string) =>
    toolName === PROVIDER_WEB_SEARCH_TOOL_NAME
      ? { label: 'message.tools.activity.search', description: 'message.tools.activity.webSearch' }
      : toolName.startsWith('mcp__') ||
          ['do_magic', 'fetch_markdown', 'send_email', 'web_search'].some((name) => toolName.includes(name))
        ? undefined
        : { label: 'Check', description: 'Project checks' },
  default: ({ shimmer, toolResponse, status }: any) => (
    <div data-testid="mock-tool-header" data-shimmer={String(!!shimmer)}>
      {toolResponse?.tool?.name}:{status ?? toolResponse?.status}
      {toolResponse?.arguments?.file_path ? `:${toolResponse.arguments.file_path}` : ''}
    </div>
  )
}))

vi.mock('../../tools/MessageTools', () => ({
  __esModule: true,
  default: ({ toolResponse }: any) => <div data-testid="mock-message-tools">{toolResponse?.tool?.name}</div>
}))

vi.mock('../../tools/frame/ToolPartRenderer', () => ({
  __esModule: true,
  default: ({ view }: any) => <div data-testid="mock-message-tools">{view?.identity?.displayName}</div>
}))

vi.mock('../BlockErrorFallback', () => ({ __esModule: true, default: () => null }))

const items = [
  {
    id: 'tool-a',
    toolResponse: {
      id: 'tool-a',
      toolCallId: 'tool-a',
      tool: { id: 'tool-a', name: 'Read', type: 'builtin' },
      arguments: {},
      status: 'pending',
      response: undefined
    }
  },
  {
    id: 'tool-b',
    toolResponse: {
      id: 'tool-b',
      toolCallId: 'tool-b',
      tool: { id: 'tool-b', name: 'Write', type: 'builtin' },
      arguments: {},
      status: 'done',
      response: {}
    }
  }
] as ToolRenderItem[]

const readDoneItem = {
  ...items[0],
  toolResponse: {
    ...items[0].toolResponse,
    status: 'done',
    response: {}
  }
} as ToolRenderItem

const runningEditItem = {
  id: 'tool-c',
  toolResponse: {
    id: 'tool-c',
    toolCallId: 'tool-c',
    tool: { id: 'tool-c', name: 'Edit', type: 'builtin' },
    arguments: {},
    status: 'pending',
    response: undefined
  }
} as ToolRenderItem

const errorEditItem = {
  ...runningEditItem,
  toolResponse: {
    ...runningEditItem.toolResponse,
    status: 'error',
    response: { isError: true }
  }
} as ToolRenderItem

describe('ToolBlockGroup', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('keeps a nested tool group collapsed until its own header is clicked', () => {
    render(<ToolBlockGroup items={[readDoneItem]} />)

    const trigger = screen.getByRole('button', { name: 'Project checks' })
    expect(trigger).toHaveAttribute('aria-expanded', 'false')

    expect(screen.queryByTestId('mock-message-tools')).toBeNull()

    fireEvent.click(trigger)

    expect(trigger).toHaveAttribute('aria-expanded', 'true')

    expect(screen.getByTestId('mock-message-tools')).toHaveTextContent('Read')
  })

  it('opens on request and stays closed once the user closes it', () => {
    render(<ToolBlockGroup items={[readDoneItem]} defaultExpanded />)

    const trigger = screen.getByRole('button', { name: 'Project checks' })
    expect(trigger).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByTestId('mock-message-tools')).toHaveTextContent('Read')

    fireEvent.click(trigger)
    expect(trigger).toHaveAttribute('aria-expanded', 'false')
  })

  it.each([
    {
      toolName: 'run_command',
      canonicalTool: {
        kind: 'generic' as const,
        name: 'run_command',
        title: 'Run workspace check',
        category: 'shell' as const
      }
    }
  ])('uses the canonical tool title with $toolName', ({ toolName, canonicalTool }) => {
    const item = {
      ...readDoneItem,
      toolResponse: {
        ...readDoneItem.toolResponse,
        tool: { ...readDoneItem.toolResponse.tool, name: toolName },
        canonicalTool
      }
    } as ToolRenderItem
    render(<ToolBlockGroup items={[item]} />)

    const trigger = screen.getByRole('button', { name: 'Run workspace check' })
    fireEvent.click(trigger)
    expect(screen.getByTestId('mock-message-tools')).toHaveTextContent(toolName)
  })

  it('puts a call’s stated intent above its row and in the group title', () => {
    const intentItem = {
      ...readDoneItem,
      toolResponse: {
        ...readDoneItem.toolResponse,
        arguments: { command: 'gh pr view 225', intent: 'Read the PR summary' }
      }
    } as ToolRenderItem
    render(<ToolBlockGroup items={[readDoneItem, intentItem]} defaultExpanded />)

    expect(screen.getByRole('button', { name: 'Read the PR summary' })).toBeInTheDocument()
    const [plainRow, intentRow] = screen.getAllByTestId('mock-message-tools')
    expect(screen.getAllByTestId('tool-intent')).toHaveLength(1)
    expect(screen.getByTestId('tool-intent')).toHaveTextContent('Read the PR summary')
    expect(screen.getByTestId('tool-intent').compareDocumentPosition(intentRow)).toBe(Node.DOCUMENT_POSITION_FOLLOWING)
    expect(plainRow.compareDocumentPosition(screen.getByTestId('tool-intent'))).toBe(Node.DOCUMENT_POSITION_FOLLOWING)
  })

  it('folds adjacent same-kind calls with intents under their shared title, and keeps other calls listed', () => {
    const call = (id: string, name: string, intent?: string) =>
      ({
        ...readDoneItem,
        id,
        toolResponse: {
          ...readDoneItem.toolResponse,
          id,
          toolCallId: id,
          tool: { id, name, type: 'builtin' },
          arguments: intent ? { intent } : {}
        }
      }) as ToolRenderItem
    render(
      <ToolBlockGroupContent
        items={[
          call('a', 'Read', 'Read the first half of the diff'),
          call('b', 'Read', 'Read the second half of the diff'),
          call('c', 'send_email', 'Tell the reviewer'),
          call('d', 'Read'),
          call('e', 'Read')
        ]}
      />
    )

    const fold = screen.getByRole('button', { name: 'Project checks' })
    const exploreFold = screen.getByTestId('explore-tool-fold-trigger')
    expect(fold).toHaveAttribute('aria-expanded', 'false')
    expect(exploreFold).toHaveAttribute('aria-expanded', 'false')
    expect(exploreFold).toHaveTextContent('Read 2 files')
    expect(screen.queryByText('Read the first half of the diff')).toBeNull()
    expect(screen.getByText('Tell the reviewer')).toBeInTheDocument()
    expect(screen.getAllByTestId('mock-message-tools')).toHaveLength(1)

    fireEvent.click(fold)
    fireEvent.click(exploreFold)
    expect(screen.getByText('Read the first half of the diff')).toBeInTheDocument()
    expect(screen.getByText('Read the second half of the diff')).toBeInTheDocument()
    expect(screen.getAllByTestId('mock-message-tools')).toHaveLength(5)
  })

  it('folds consecutive successful exploration calls while breaking on edits, errors, and running tools', () => {
    const call = (
      id: string,
      name: string,
      status: ToolRenderItem['toolResponse']['status'] = 'done',
      argumentsMap: Record<string, unknown> = {}
    ) =>
      ({
        ...readDoneItem,
        id,
        toolResponse: {
          ...readDoneItem.toolResponse,
          id,
          toolCallId: id,
          tool: { id, name, type: 'builtin' },
          arguments: argumentsMap,
          status,
          response: status === 'error' ? { isError: true } : status === 'done' ? {} : undefined
        }
      }) as ToolRenderItem

    render(
      <ToolBlockGroupContent
        items={[
          call('r1', 'Read', 'done', { file_path: 'a.ts' }),
          call('g1', 'Grep', 'done', { pattern: 'foo' }),
          call('e1', 'Edit', 'done', { file_path: 'a.ts' }),
          call('r2', 'Read', 'error', { file_path: 'b.ts' }),
          call('r3', 'Read', 'invoking', { file_path: 'c.ts' })
        ]}
      />
    )

    const exploreTriggers = screen.getAllByTestId('explore-tool-fold-trigger')
    expect(exploreTriggers).toHaveLength(1)
    expect(exploreTriggers[0]).toHaveTextContent('Explored 1 file, 1 search')
    expect(screen.getAllByTestId('mock-message-tools').map((n) => n.textContent)).toEqual(['Edit', 'Read', 'Read'])

    fireEvent.click(exploreTriggers[0])
    expect(screen.getAllByTestId('mock-message-tools')).toHaveLength(5)
  })

  it('renders aggregated digest and error badge for completed multi-tool headers', () => {
    const editDone = {
      ...runningEditItem,
      toolResponse: {
        ...runningEditItem.toolResponse,
        arguments: { file_path: 'src/app.ts' },
        status: 'done' as const,
        response: {}
      }
    } as ToolRenderItem
    const failedRead = {
      ...readDoneItem,
      id: 'tool-fail',
      toolResponse: {
        ...readDoneItem.toolResponse,
        id: 'tool-fail',
        toolCallId: 'tool-fail',
        arguments: { file_path: 'src/missing.ts' },
        status: 'error' as const,
        response: { isError: true }
      }
    } as ToolRenderItem

    render(<ToolBlockGroupHeaderContent items={[editDone, failedRead]} showLatestWhenComplete semanticToolTitle />)

    expect(screen.getByText('Edited 1 file, Read 1 file')).toBeInTheDocument()
    expect(screen.getByTestId('tool-group-error-badge')).toHaveTextContent('1 failed')
  })

  it('prefixes waiting approval items immediately with waiting status and no shimmer', () => {
    const waitingItem = {
      id: 'tool-wait',
      part: {
        type: 'tool-Bash',
        toolCallId: 'tool-wait',
        state: 'approval-requested',
        input: { command: 'rm -rf tmp' }
      },
      toolResponse: {
        id: 'tool-wait',
        toolCallId: 'tool-wait',
        tool: { id: 'tool-wait', name: 'Bash', type: 'builtin' as const },
        canonicalTool: { kind: 'shell' as const, command: 'rm -rf tmp', title: 'Run rm -rf tmp' },
        arguments: { command: 'rm -rf tmp' },
        status: 'pending' as const,
        response: undefined
      }
    } as unknown as ToolRenderItem

    render(
      <ToolBlockGroupHeaderContent
        items={[readDoneItem, waitingItem]}
        isLiveProgress
        showLatestWhenComplete
        semanticToolTitle
      />
    )

    const label = screen.getByText('Waiting for approval · Run rm -rf tmp')
    expect(label.className).not.toContain('animation-shimmer')
  })

  it('shows live progress instead of the summary while any tool is still running', () => {
    render(<ToolBlockGroupHeaderContent items={items} summary="2 tool calls" />)

    expect(screen.getByTestId('mock-tool-header')).toHaveTextContent('Read:invoking')
    expect(screen.queryByText('2 tool calls')).toBeNull()
  })

  it('updates the header immediately when live progress ends', () => {
    const { rerender } = render(
      <ToolBlockGroupHeaderContent
        items={[]}
        activityLabel="Thinking..."
        summary="Thinking..."
        isLiveProgress
        showLatestWhenComplete
      />
    )

    expect(screen.getByText('Thinking...')).toBeInTheDocument()

    rerender(<ToolBlockGroupHeaderContent items={[]} summary="Reasoning content" />)

    expect(screen.getByText('Reasoning content')).toBeInTheDocument()
    expect(screen.queryByText('Thinking...')).toBeNull()
  })

  it('updates the displayed item data when the live candidate key stays the same', () => {
    vi.useFakeTimers()

    const { rerender } = render(
      <ToolBlockGroupHeaderContent items={[items[0]]} summary="1 tool call" isLiveProgress showLatestWhenComplete />
    )

    expect(screen.getByTestId('mock-tool-header')).not.toHaveTextContent('/tmp/a.ts')

    rerender(
      <ToolBlockGroupHeaderContent
        items={[
          {
            ...items[0],
            toolResponse: {
              ...items[0].toolResponse,
              arguments: { file_path: '/tmp/a.ts' }
            }
          }
        ]}
        summary="1 tool call"
        isLiveProgress
        showLatestWhenComplete
      />
    )

    expect(screen.getByTestId('mock-tool-header')).toHaveTextContent('Read:invoking:/tmp/a.ts')
  })

  it('shows error tool headers immediately without waiting for the stability delay', () => {
    vi.useFakeTimers()

    const { rerender } = render(
      <ToolBlockGroupHeaderContent items={[items[0]]} summary="1 tool call" isLiveProgress showLatestWhenComplete />
    )

    rerender(
      <ToolBlockGroupHeaderContent
        items={[readDoneItem, errorEditItem]}
        summary="2 tool calls"
        isLiveProgress
        showLatestWhenComplete
      />
    )

    expect(screen.getByTestId('mock-tool-header')).toHaveTextContent('Edit:error')
  })

  it('switches immediately from an error header to new live progress', () => {
    vi.useFakeTimers()

    const { rerender } = render(
      <ToolBlockGroupHeaderContent
        items={[errorEditItem]}
        summary="1 tool call"
        isLiveProgress
        showLatestWhenComplete
      />
    )

    expect(screen.getByTestId('mock-tool-header')).toHaveTextContent('Edit:error')

    rerender(
      <ToolBlockGroupHeaderContent
        items={[errorEditItem, items[0]]}
        summary="2 tool calls"
        isLiveProgress
        showLatestWhenComplete
      />
    )

    expect(screen.getByTestId('mock-tool-header')).toHaveTextContent('Read:invoking')
  })

  it('renders semantic titles with shimmer while live and static text when complete', () => {
    const { rerender } = render(
      <ToolBlockGroupHeaderContent
        items={[items[0]]}
        summary="1 tool call"
        isLiveProgress
        showLatestWhenComplete
        semanticToolTitle
      />
    )

    const liveText = screen.getByText('Project checks')
    expect(liveText.className).toContain('animation-shimmer')
    expect(screen.queryByTestId('beat-loader')).toBeNull()

    rerender(
      <ToolBlockGroupHeaderContent
        items={[readDoneItem]}
        summary="1 tool call"
        isLiveProgress={false}
        showLatestWhenComplete
        semanticToolTitle
      />
    )

    const doneText = screen.getByText('Project checks')
    expect(doneText.className).not.toContain('animation-shimmer')
    expect(screen.queryByTestId('beat-loader')).toBeNull()
  })
})
