import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { CanonicalToolCall } from '@cherrystudio/agent-runtime/tools'
import { ipcApi } from '@renderer/ipc'

import { type ToolCallIdentity, type ToolCallView, type ToolExecutionState } from '../../tools/model/toolCallView'
import type { ToolRenderItem } from '../../tools/toolResponse'
import type { MessageListItem } from '../../types'
import { MessagePartsScopeProvider } from '../MessagePartsContext'
import MessageProcessGroup from '../MessageProcessGroup'
import { clearShellCommandProgramCache, seedShellCommandProgramCache } from '../shellCommandProgram'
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
    t: (key: string, params?: Record<string, unknown>) => {
      const count = Number(params?.count ?? 0)
      if (key === 'message.tools.groupHeader') return `${count} tool calls`
      if (key === 'message.tools.digest.readFiles') return count === 1 ? 'Read 1 file' : `Read ${count} files`
      if (key === 'message.tools.digest.readFileSections')
        return count === 1 ? `Read ${params?.file} (1 section)` : `Read ${params?.file} (${count} sections)`
      if (key === 'message.tools.digest.searches') return count === 1 ? '1 search' : `${count} searches`
      if (key === 'message.tools.digest.exploredFiles')
        return count === 1 ? 'Explored 1 file' : `Explored ${count} files`
      if (key === 'message.tools.digest.webLookups') return count === 1 ? '1 web lookup' : `${count} web lookups`
      if (key === 'message.tools.digest.shellProgramCommands')
        return count === 1 ? `Ran 1 ${params?.program} command` : `Ran ${count} ${params?.program} commands`
      if (key === 'message.tools.digest.mcpServerCalls')
        return count === 1 ? `${params?.server} · 1 call` : `${params?.server} · ${count} calls`
      if (key === 'message.tools.digest.mcpToolCalls') return `${params?.server} · ${params?.tool} ×${count}`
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
  afterEach(() => clearShellCommandProgramCache())

  it('folds consecutive same-type reads lazily without printing intent and leaves singletons ungrouped', () => {
    const call = (id: string, name: string, input: Record<string, unknown> = {}) => makeItem(id, { name, input })
    render(
      <ToolBlockGroupContent
        items={[
          call('a', 'Read', { file_path: 'src/first.ts', intent: 'Read the first half of the diff' }),
          call('b', 'Read', { file_path: 'src/second.ts', intent: 'Read the second half of the diff' }),
          call('c', 'send_email', { intent: 'Tell the reviewer' }),
          call('d', 'Read', { file_path: 'src/third.ts' }),
          call('e', 'Read', { file_path: 'src/fourth.ts' })
        ]}
      />
    )

    const triggers = screen.getAllByTestId('tool-subfold-trigger')
    expect(triggers).toHaveLength(2)
    expect(triggers[0]).toHaveTextContent('Read 2 files')
    expect(triggers[0]).toHaveTextContent('first.ts, second.ts')
    expect(triggers[1]).toHaveTextContent('Read 2 files')
    expect(triggers[1]).toHaveTextContent('third.ts, fourth.ts')
    expect(screen.queryByText(/half of the diff|Tell the reviewer/)).toBeNull()
    // Only the standalone send_email row is mounted while sub-folds are collapsed.
    expect(screen.getAllByTestId('mock-message-tools').map((n) => n.textContent)).toEqual(['send_email'])

    fireEvent.click(triggers[0])
    expect(screen.getAllByTestId('mock-message-tools').map((n) => n.textContent)).toEqual([
      'Read',
      'Read',
      'send_email'
    ])
  })

  it('folds adjacent read/search exploration and same-program Bash calls while keeping edits, errors, and running Bash standalone', () => {
    seedShellCommandProgramCache([
      { command: 'git status', result: { program: 'git', detail: 'status' } },
      { command: 'cd /repo && git diff', result: { program: 'git', detail: 'diff' } },
      { command: 'git log', result: { program: 'git', detail: 'log' } }
    ])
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
          call('b1', 'Bash', 'done', { command: 'git status' }),
          call('b2', 'Bash', 'done', { command: 'cd /repo && git diff' }),
          call('b3', 'Bash', 'running', { command: 'git log' }),
          call('r2', 'Read', 'error', { file_path: 'b.ts' }),
          call('r3', 'Read', 'running', { file_path: 'c.ts' })
        ]}
      />
    )

    const triggers = screen.getAllByTestId('tool-subfold-trigger')
    expect(triggers).toHaveLength(2)
    expect(triggers[0]).toHaveTextContent('Read 1 file, 1 search')
    expect(triggers[0]).toHaveTextContent('a.ts, foo')
    expect(triggers[1]).toHaveTextContent('Ran 2 git commands')
    expect(triggers[1]).toHaveTextContent('status, diff')
    // Standalone rows: Edit, running Bash, errored Read, and trailing singleton running Read.
    expect(screen.getAllByTestId('mock-message-tools').map((n) => n.textContent)).toEqual([
      'Edit',
      'Bash',
      'Read',
      'Read'
    ])
  })

  it('preheats uncached shell commands via main-process IPC and folds matching programs automatically', async () => {
    const spy = vi.spyOn(ipcApi, 'request').mockResolvedValueOnce([
      { program: 'git', detail: 'status' },
      { program: 'git', detail: 'diff' }
    ] as never)

    render(
      <ToolBlockGroupContent
        items={[
          makeItem('g1', { name: 'Bash', phase: 'done', input: { command: 'bash -lc "git status"' } }),
          makeItem('g2', { name: 'Bash', phase: 'done', input: { command: 'cd /repo && git diff' } })
        ]}
      />
    )

    await waitFor(() => {
      const trigger = screen.getByTestId('tool-subfold-trigger')
      expect(trigger).toHaveTextContent('Ran 2 git commands')
      expect(trigger).toHaveTextContent('status, diff')
    })
    expect(spy).toHaveBeenCalledTimes(1)
    expect(spy).toHaveBeenCalledWith('tool_result.classify_shell_commands', {
      commands: [
        { command: 'bash -lc "git status"', dialect: 'bash' },
        { command: 'cd /repo && git diff', dialect: 'bash' }
      ]
    })
    spy.mockRestore()
  })

  it('skips shell classification IPC for isolated singletons and multi-line or oversized scripts', async () => {
    const spy = vi.spyOn(ipcApi, 'request')

    render(
      <ToolBlockGroupContent
        items={[
          makeItem('g1', { name: 'Bash', phase: 'done', input: { command: 'git status' } }),
          makeItem('e1', { name: 'Edit', phase: 'done', input: { file_path: 'a.ts' } }),
          makeItem('g2', { name: 'Bash', phase: 'done', input: { command: 'git status\ngit diff' } }),
          makeItem('g3', { name: 'Bash', phase: 'done', input: { command: `echo ${'x'.repeat(17 * 1024)}` } })
        ]}
      />
    )

    await Promise.resolve()
    await Promise.resolve()
    expect(spy).not.toHaveBeenCalled()
    spy.mockRestore()
  })
})

it('promotes adjacent reads into a calm sub-fold, pins parent open when sub-fold opens, and persists across remount', () => {
  const message = { id: 'inspect-group', createdAt: '2026-01-01T00:00:00Z' } as MessageListItem
  const reads = ['a.ts', 'b.ts'].map((file, idx) => makeItem(`r-${idx}`, { input: { file_path: file } }))
  const renderGroup = (count: number, active: boolean) => (
    <MessagePartsScopeProvider messageId={message.id} parts={[]}>
      <MessageProcessGroup
        message={message}
        toolItems={reads.slice(0, count)}
        phase={active ? 'active' : 'completed'}
        defaultExpanded={active}>
        {() => <ToolBlockGroupContent items={reads.slice(0, count)} />}
      </MessageProcessGroup>
    </MessagePartsScopeProvider>
  )
  const { rerender, unmount } = render(renderGroup(1, true))
  expect(screen.queryByTestId('tool-subfold-trigger')).toBeNull()
  expect(screen.getAllByTestId('mock-message-tools')).toHaveLength(1)

  rerender(renderGroup(2, true))
  const subfold = screen.getByTestId('tool-subfold-trigger')
  expect(subfold).toHaveAttribute('aria-expanded', 'false')
  expect(subfold).toHaveTextContent('Read 2 files')
  expect(screen.queryByTestId('mock-message-tools')).toBeNull()

  fireEvent.click(subfold)
  expect(screen.getAllByTestId('mock-message-tools')).toHaveLength(2)

  // Because the user expanded the child sub-fold, the parent group stays open through settlement and remount.
  rerender(renderGroup(2, false))
  expect(screen.getByTestId('completed-process-trigger')).toHaveAttribute('aria-expanded', 'true')
  expect(screen.getByTestId('tool-subfold-trigger')).toHaveAttribute('aria-expanded', 'true')
  expect(screen.getAllByTestId('mock-message-tools')).toHaveLength(2)

  unmount()
  render(renderGroup(2, false))
  expect(screen.getByTestId('completed-process-trigger')).toHaveAttribute('aria-expanded', 'true')
  expect(screen.getByTestId('tool-subfold-trigger')).toHaveAttribute('aria-expanded', 'true')
  expect(screen.getAllByTestId('mock-message-tools')).toHaveLength(2)
})

it('reopens the outer group on a reasoning-preference re-sync without reopening a manually closed tool sub-fold', () => {
  const message = { id: 'thought-pref-child-fold', createdAt: '2026-01-01T00:00:00Z' } as MessageListItem
  const reads = ['a.ts', 'b.ts'].map((file) => makeItem(file, { input: { file_path: file, intent: `check ${file}` } }))
  // The renderer passes syncReasoning only for pure-reasoning groups; passing it
  // directly here pins the disclosure contract that an outer re-sync must not
  // reset a child sub-fold's own explicit choice.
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

  const fold = screen.getByTestId('tool-subfold-trigger')
  expect(fold).toHaveAttribute('aria-expanded', 'false')
  expect(screen.queryAllByTestId('mock-message-tools')).toHaveLength(0)
  fireEvent.click(fold)
  expect(fold).toHaveAttribute('aria-expanded', 'true')
  expect(screen.getAllByTestId('mock-message-tools')).toHaveLength(2)
  fireEvent.click(fold)
  expect(fold).toHaveAttribute('aria-expanded', 'false')
  expect(screen.queryAllByTestId('mock-message-tools')).toHaveLength(0)

  fireEvent.click(outer)
  expect(outer).toHaveAttribute('aria-expanded', 'false')
  expect(screen.queryByTestId('thought-row')).toBeNull()

  // The re-sync reopens the outer group, so the sibling Thought row is visible
  // again; the manually closed tool sub-fold keeps its choice.
  rerender(view(true))
  expect(outer).toHaveAttribute('aria-expanded', 'true')
  expect(screen.getByTestId('thought-row')).toBeInTheDocument()
  expect(screen.getByTestId('tool-subfold-trigger')).toHaveAttribute('aria-expanded', 'false')
  expect(screen.queryAllByTestId('mock-message-tools')).toHaveLength(0)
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
