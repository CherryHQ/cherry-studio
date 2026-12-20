import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import type { CanonicalToolCall } from '@cherrystudio/agent-runtime/tools'

import { type ToolCallIdentity, type ToolCallView, type ToolExecutionState } from '../../tools/model/toolCallView'
import type { ToolRenderItem } from '../../tools/toolResponse'
import type { MessageListItem } from '../../types'
import { MessagePartsScopeProvider } from '../MessagePartsContext'
import MessageProcessGroup from '../MessageProcessGroup'
import { ToolBlockGroupContent } from '../ToolBlockGroup'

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
      if (key === 'message.tools.digest.readFiles') return count === 1 ? 'Read 1 file' : `Read ${count} files`
      if (key === 'message.tools.digest.searches') return count === 1 ? '1 search' : `${count} searches`
      if (key === 'message.tools.digest.exploredFiles')
        return count === 1 ? 'Explored 1 file' : `Explored ${count} files`
      if (key === 'message.tools.digest.failedCount') return `${count} failed`
      if (key === 'message.tools.digest.waitingApproval') return 'Waiting for approval'
      if (key === 'message.tools.digest.waitingApprovalCount') return `Waiting for approval (${count})`
      if (key === 'message.tools.digest.separator') return ', '
      return key
    }
  })
}))

vi.mock('../../tools/frame/ToolPartRenderer', () => ({
  __esModule: true,
  default: ({ view }: { view: ToolCallView }) => <div data-testid="mock-message-tools">{view.identity.displayName}</div>
}))

vi.mock('../BlockErrorFallback', () => ({ __esModule: true, default: () => null }))

function makeItem(
  id: string,
  overrides: {
    name?: string
    toolType?: ToolCallIdentity['toolType']
    phase?: ToolExecutionState['phase']
    input?: Record<string, unknown>
    canonical?: CanonicalToolCall
    part?: ToolRenderItem['part']
  } = {}
): ToolRenderItem {
  const name = overrides.name ?? 'Read'
  const phase = overrides.phase ?? 'done'
  const execution: ToolExecutionState =
    phase === 'running'
      ? { phase: 'running' }
      : phase === 'awaiting-approval'
        ? { phase: 'awaiting-approval' }
        : phase === 'error'
          ? { phase: 'error', errorText: 'failed' }
          : phase === 'streaming-input'
            ? { phase: 'streaming-input' }
            : phase === 'denied' || phase === 'aborted'
              ? { phase }
              : { phase: 'done', output: { storage: 'inline', raw: {}, isError: false } }

  return {
    id,
    ...(overrides.part ? { part: overrides.part } : {}),
    view: {
      id,
      identity: {
        toolCallId: id,
        wireName: name,
        displayName: name,
        toolType: overrides.toolType ?? 'builtin'
      },
      ...(overrides.canonical ? { canonical: overrides.canonical } : {}),
      input: overrides.input ?? {},
      execution,
      turnEnded: false
    }
  }
}

describe('ToolBlockGroupContent', () => {
  it('folds historical reads without printing intent or counting unknown paths as files', () => {
    const call = (id: string, name: string, intent?: string) => makeItem(id, { name, input: intent ? { intent } : {} })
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

    const folds = screen.getAllByTestId('explore-tool-fold-trigger')
    expect(folds).toHaveLength(2)
    expect(screen.getAllByTestId('mock-message-tools')).toHaveLength(1)
    for (const fold of folds) {
      expect(fold).toHaveAttribute('aria-expanded', 'false')
      expect(fold).toHaveTextContent('2 tool calls')
      fireEvent.click(fold)
    }
    expect(screen.queryByText(/half of the diff|Tell the reviewer/)).toBeNull()
    expect(screen.getAllByTestId('mock-message-tools')).toHaveLength(5)
  })

  it('folds consecutive successful exploration calls while breaking on edits, errors, and running tools', () => {
    const call = (
      id: string,
      name: string,
      phase: ToolExecutionState['phase'] = 'done',
      argumentsMap: Record<string, unknown> = {}
    ) => makeItem(id, { name, phase, input: argumentsMap })

    render(
      <ToolBlockGroupContent
        items={[
          call('r1', 'Read', 'done', { file_path: 'a.ts' }),
          call('g1', 'Grep', 'done', { pattern: 'foo' }),
          call('e1', 'Edit', 'done', { file_path: 'a.ts' }),
          call('r2', 'Read', 'error', { file_path: 'b.ts' }),
          call('r3', 'Read', 'running', { file_path: 'c.ts' })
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

  it('closes a finished exploration only if it was not explicitly opened', () => {
    const items = ['a', 'b'].map((id) => makeItem(id, { input: { file_path: id } }))
    const view = (current: boolean) => <ToolBlockGroupContent items={items} current={current} />
    const { rerender } = render(view(true))
    const trigger = screen.getByTestId('explore-tool-fold-trigger')
    expect(trigger).toHaveAttribute('aria-expanded', 'true')
    rerender(view(false))
    expect(screen.queryByTestId('mock-message-tools')).toBeNull()
    fireEvent.click(trigger)
    rerender(view(true))
    rerender(view(false))
    expect(screen.getAllByTestId('mock-message-tools')).toHaveLength(2)
  })
})

it('preserves the first row, pins a manually opened exploration and restores it after settlement', () => {
  const message = { id: 'inspect-group', createdAt: '2026-01-01T00:00:00Z' } as MessageListItem
  const reads = ['a', 'b'].map((id) => makeItem(id, { input: { file_path: id } }))
  const renderGroup = (count: number, active: boolean) => (
    <MessagePartsScopeProvider messageId={message.id} parts={[]}>
      <MessageProcessGroup
        message={message}
        toolItems={reads.slice(0, count)}
        phase={active ? 'active' : 'completed'}
        defaultExpanded={active}>
        {() => <ToolBlockGroupContent items={reads.slice(0, count)} current={active} />}
      </MessageProcessGroup>
    </MessagePartsScopeProvider>
  )
  const { rerender, unmount } = render(renderGroup(1, true))
  const first = screen.getByTestId('mock-message-tools')
  expect(screen.queryByTestId('explore-tool-fold-trigger')).toBeNull()
  rerender(renderGroup(2, true))
  expect(screen.getAllByTestId('mock-message-tools')[0]).toBe(first)
  const child = screen.getByTestId('explore-tool-fold-trigger')
  fireEvent.click(child)
  fireEvent.click(child)
  rerender(renderGroup(2, false))
  const parent = screen.getByTestId('completed-process-trigger')
  expect(parent).toHaveAttribute('aria-expanded', 'true')
  fireEvent.click(parent)
  expect(screen.queryByTestId('mock-message-tools')).toBeNull()
  unmount()
  render(renderGroup(2, false))
  fireEvent.click(screen.getByTestId('completed-process-trigger'))
  expect(screen.getAllByTestId('mock-message-tools')).toHaveLength(2)
})

it('reopens the outer group on a thinking-preference change without reopening a manually closed explore fold', () => {
  const message = { id: 'thought-pref-child-fold', createdAt: '2026-01-01T00:00:00Z' } as MessageListItem
  const reads = ['a', 'b'].map((id) => makeItem(id, { input: { file_path: id, intent: `check ${id}` } }))
  const view = (syncReasoning: boolean) => (
    <MessagePartsScopeProvider messageId={message.id} parts={[]}>
      <MessageProcessGroup
        message={message}
        toolItems={reads}
        phase="completed"
        syncReasoning={syncReasoning}
        defaultExpanded>
        {() => (
          <>
            <div data-testid="thought-row">Weighing the next step</div>
            <ToolBlockGroupContent items={reads} />
          </>
        )}
      </MessageProcessGroup>
    </MessagePartsScopeProvider>
  )
  const { rerender } = render(view(false))
  const outer = screen.getByTestId('completed-process-trigger')
  expect(outer).toHaveAttribute('aria-expanded', 'true')
  expect(screen.getByTestId('thought-row')).toBeInTheDocument()

  const fold = screen.getByTestId('explore-tool-fold-trigger')
  fireEvent.click(fold)
  expect(screen.getAllByTestId('mock-message-tools')).toHaveLength(2)
  fireEvent.click(fold)
  expect(fold).toHaveAttribute('aria-expanded', 'false')
  expect(screen.queryAllByTestId('mock-message-tools')).toHaveLength(0)

  fireEvent.click(outer)
  expect(outer).toHaveAttribute('aria-expanded', 'false')
  expect(screen.queryByTestId('thought-row')).toBeNull()

  // The preference re-sync reopens the outer group, so the sibling Thought row
  // is visible again; the manually closed tool-only fold keeps its choice.
  rerender(view(true))
  expect(outer).toHaveAttribute('aria-expanded', 'true')
  expect(screen.getByTestId('thought-row')).toBeInTheDocument()
  expect(screen.getByTestId('explore-tool-fold-trigger')).toHaveAttribute('aria-expanded', 'false')
})

it('uses a stable status through concurrent calls and drops the suffix and shimmer on approval', () => {
  const message = { id: 'progress-group', createdAt: '2026-01-01T00:00:00Z' } as MessageListItem
  const shell = makeItem('a', {
    name: 'Bash',
    phase: 'running',
    input: { intent: 'Private purpose', command: 'sensitive command' }
  })
  const read = makeItem('b', { phase: 'running' })
  const approval = makeItem('c', { phase: 'awaiting-approval' })
  const view = (items: ToolRenderItem[]) => (
    <MessageProcessGroup message={message} phase="active" toolItems={items}>
      {() => <ToolBlockGroupContent items={items} />}
    </MessageProcessGroup>
  )
  const { rerender } = render(view([shell]))
  const header = screen.getByRole('button')
  const status = header.querySelector('.animation-shimmer')
  expect(status).not.toBeNull()
  expect(header).toHaveTextContent('message.tools.labels.bash')
  expect(header).not.toHaveTextContent(/Private purpose|sensitive command/)
  rerender(view([shell, read]))
  expect(header.querySelector('.animation-shimmer')).toBe(status)
  expect(header).toHaveTextContent('2 tool calls')
  fireEvent.click(header)
  expect(header).not.toHaveTextContent('2 tool calls')
  expect(screen.queryByText('Private purpose')).toBeNull()
  rerender(view([shell, read, approval]))
  expect(header.querySelector('.animation-shimmer')).toBeNull()
  expect(header).toHaveTextContent('Waiting for approval')
})
