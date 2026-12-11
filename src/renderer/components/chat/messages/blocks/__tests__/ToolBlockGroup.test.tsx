import { fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { PROVIDER_WEB_SEARCH_TOOL_NAME } from '@shared/ai/builtinTools'

import type * as MessageListProviderModule from '../../MessageListProvider'
import type { ToolRenderItem } from '../../tools/toolResponse'
import { SubagentStatusContext } from '../SubagentStatusContext'
import {
  ToolBlockGroup,
  ToolBlockGroupContent,
  ToolBlockGroupHeaderContent,
  ToolBlockGroupRow
} from '../ToolBlockGroup'

const mockFlatToolSteps = vi.hoisted(() => ({ current: false }))

vi.mock('../../MessageListProvider', async (importOriginal) => ({
  ...(await importOriginal<typeof MessageListProviderModule>()),
  useOptionalMessageRenderConfig: () => ({ flatToolSteps: mockFlatToolSteps.current })
}))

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
      if (key === 'message.tools.groupHeader') return `${params?.count} tool calls`
      return key
    }
  })
}))

vi.mock('react-spinners', () => ({
  BeatLoader: () => <span data-testid="beat-loader" />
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
    mockFlatToolSteps.current = false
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
    { toolName: 'run_command', args: { externalTool: { title: 'Run workspace check' } } },
    { toolName: 'ACP: run_command', args: { localAcpTool: { title: 'Run workspace check' } } },
    { toolName: 'ACP: Run workspace check', args: undefined }
  ])('uses the native ACP operation title with $toolName', ({ toolName, args }) => {
    const item = {
      ...readDoneItem,
      toolResponse: {
        ...readDoneItem.toolResponse,
        tool: { ...readDoneItem.toolResponse.tool, name: toolName },
        arguments: args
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
    expect(fold).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByText('Read the first half of the diff')).toBeNull()
    expect(screen.getByText('Tell the reviewer')).toBeInTheDocument()
    expect(screen.getAllByTestId('mock-message-tools')).toHaveLength(3)

    fireEvent.click(fold)
    expect(screen.getByText('Read the first half of the diff')).toBeInTheDocument()
    expect(screen.getByText('Read the second half of the diff')).toBeInTheDocument()
    expect(screen.getAllByTestId('mock-message-tools')).toHaveLength(5)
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

  it('suppresses the above-row intent paragraph when flatToolSteps is enabled', () => {
    mockFlatToolSteps.current = true
    const intentItem = {
      ...readDoneItem,
      toolResponse: {
        ...readDoneItem.toolResponse,
        arguments: { command: 'gh pr view 1', intent: 'Read PR summary' }
      }
    } as ToolRenderItem
    render(<ToolBlockGroupRow item={intentItem} />)

    expect(screen.queryByTestId('tool-intent')).toBeNull()
    expect(screen.getByTestId('mock-message-tools')).toHaveTextContent('Read')
  })

  it('uses the resolved child subagent status for the flat step icon after an async Agent launch returns', () => {
    mockFlatToolSteps.current = true
    const agentLaunchItem = {
      id: 'agent-1',
      toolResponse: {
        id: 'agent-1',
        toolCallId: 'agent-1',
        tool: { id: 'Agent', name: 'Agent', type: 'builtin' },
        arguments: { prompt: 'Run audit' },
        status: 'done',
        response: { status: 'async_launched' }
      }
    } as ToolRenderItem

    try {
      const { rerender } = render(
        <SubagentStatusContext value={() => 'invoking'}>
          <ToolBlockGroupContent items={[agentLaunchItem]} />
        </SubagentStatusContext>
      )

      expect(screen.getByTestId('tool-step-status').querySelector('svg')).toHaveClass('motion-safe:animate-spin')

      rerender(
        <SubagentStatusContext value={() => 'error'}>
          <ToolBlockGroupContent items={[agentLaunchItem]} />
        </SubagentStatusContext>
      )

      expect(screen.getByTestId('tool-step-status').querySelector('svg')).toHaveClass('text-error')
    } finally {
      mockFlatToolSteps.current = false
    }
  })
})
