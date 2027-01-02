import { act, fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { invalidateCachedMessageUiStates } from '@renderer/services/messageUiStateCache'

import type { ToolExecutionState } from '../../tools/model/toolCallView'
import type { ToolRenderItem } from '../../tools/toolResponse'
import type { MessageListItem } from '../../types'
import { MessagePartsScopeProvider } from '../MessagePartsContext'
import MessageProcessGroup from '../MessageProcessGroup'
import { digestToolItems } from '../toolGroupDigest'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, string>) => {
      if (key === 'message.processing') return 'Processing...'
      if (key === 'message.tools.processed') return 'Processed'
      if (key === 'message.tools.cancelled') return 'Cancelled'
      if (key === 'message.tools.digest.failedCount') return `${options?.count} failed`
      if (key === 'agent.toolPermission.decisionDenied') return 'Denied'
      if (key === 'message.tools.placeholder.elapsed.seconds') return `${options?.seconds ?? '0'} seconds`
      return key
    }
  })
}))

describe('MessageProcessGroup', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
    invalidateCachedMessageUiStates(['message-1'])
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('does not present user-cancelled tool history as a failed Run', () => {
    const message = {
      id: 'message-1',
      role: 'assistant',
      topicId: 'topic-1',
      createdAt: '2026-01-01T00:00:00Z',
      status: 'paused'
    } as MessageListItem
    render(
      <MessageProcessGroup phase="completed" outcome="error" message={message} toolItems={[]} defaultExpanded>
        {() => <div>Cancelled tool detail</div>}
      </MessageProcessGroup>
    )
    expect(screen.queryByText('message.tools.error')).not.toBeInTheDocument()
    expect(screen.getByText('Cancelled tool detail')).toBeVisible()
  })

  // A message pause must not overwrite the outcomes of its earlier tool groups.
  it.each(['active', 'completed'] as const)(
    'preserves a successful %s group when a later group is interrupted',
    async (phase) => {
      vi.useRealTimers()
      const user = userEvent.setup()
      const tool = (id: string, execution: ToolExecutionState): ToolRenderItem => ({
        id,
        view: {
          id,
          identity: { toolCallId: id, wireName: 'mcp__test', displayName: 'Test tool', toolType: 'mcp' },
          input: {},
          execution,
          turnEnded: false
        }
      })
      const first = tool('first', {
        phase: 'done',
        output: { storage: 'inline', raw: 'First tool succeeded', isError: false }
      })
      const message = {
        id: 'message-1',
        role: 'assistant',
        topicId: 'topic-1',
        createdAt: '2026-01-01T00:00:00Z',
        status: 'pending'
      } as MessageListItem
      const groups = (paused: boolean) => {
        const current = { ...message, status: paused ? 'paused' : 'pending' } as MessageListItem
        return (
          <>
            <MessageProcessGroup
              groupId="first"
              phase={phase}
              showElapsed={false}
              message={current}
              toolItems={[first]}>
              {() => <div>First tool succeeded</div>}
            </MessageProcessGroup>
            <p>Now running the second tool</p>
            <MessageProcessGroup
              groupId="second"
              phase={paused ? 'completed' : 'active'}
              showElapsed={false}
              message={current}
              toolItems={[tool('second', { phase: paused ? 'aborted' : 'running' })]}>
              {() => <div>Second tool interrupted</div>}
            </MessageProcessGroup>
          </>
        )
      }
      const { rerender } = render(groups(false))
      expect(screen.getByRole('button', { name: 'Processed' })).toBeVisible()
      expect(screen.getByRole('button', { name: /Processing/ })).toBeVisible()
      rerender(groups(true))
      const completed = screen.getByRole('button', { name: 'Processed' })
      expect(screen.getAllByRole('button', { name: 'Cancelled' })).toHaveLength(1)
      await user.click(completed)
      expect(screen.getByText('First tool succeeded')).toBeVisible()
      expect(completed).toHaveTextContent('Processed')
    }
  )

  it.each([
    [{ phase: 'error', errorText: 'Tool failed' }, '1 failed'],
    [{ phase: 'denied' }, 'Denied']
  ] as const)('preserves a settled tool outcome after a pause: %s', (execution, label) => {
    render(
      <MessageProcessGroup
        phase="completed"
        message={{ id: 'message-1', status: 'paused', createdAt: '2026-01-01T00:00:00Z' } as MessageListItem}
        toolItems={[
          {
            id: 'settled',
            view: {
              id: 'settled',
              identity: { toolCallId: 'settled', wireName: 'mcp__test', displayName: 'Test tool', toolType: 'mcp' },
              input: {},
              execution,
              turnEnded: false
            }
          }
        ]}>
        {() => <div>Tool detail</div>}
      </MessageProcessGroup>
    )
    expect(screen.getByRole('button', { name: label })).toBeVisible()
  })

  it('updates elapsed time at each whole second after the request starts', () => {
    vi.advanceTimersByTime(600)
    const renderHistory = vi.fn(() => <div>Process history</div>)
    const message = {
      id: 'message-1',
      role: 'assistant',
      assistantId: 'assistant-1',
      topicId: 'topic-1',
      createdAt: '2026-01-01T00:00:00Z',
      status: 'pending'
    } as MessageListItem

    render(
      <MessageProcessGroup phase="active" message={message} toolItems={[]}>
        {renderHistory}
      </MessageProcessGroup>
    )

    expect(screen.getByTestId('process-header')).toHaveAttribute('data-live-progress', 'true')
    expect(screen.getByTestId('process-header')).toHaveTextContent('0 seconds')

    void act(() => vi.advanceTimersByTime(399))
    expect(screen.getByTestId('process-header')).toHaveAttribute('data-live-progress', 'true')
    expect(screen.getByTestId('process-header')).toHaveTextContent('0 seconds')

    void act(() => vi.advanceTimersByTime(1))
    expect(screen.getByTestId('process-header')).toHaveTextContent('1 seconds')

    void act(() => vi.advanceTimersByTime(1000))
    expect(screen.getByTestId('process-header')).toHaveTextContent('2 seconds')
  })

  it('keeps a fast read visible between calls and clears it when the turn ends', () => {
    const message = {
      id: 'message-1',
      role: 'assistant',
      topicId: 'topic-1',
      createdAt: new Date().toISOString(),
      status: 'pending'
    } as MessageListItem
    const read = {
      id: 'read',
      view: {
        id: 'read',
        identity: { toolCallId: 'read', wireName: 'Read', displayName: 'Read', toolType: 'builtin' },
        input: { file_path: 'a.ts' },
        execution: { phase: 'done', output: { storage: 'inline', raw: 'ok', isError: false } },
        turnEnded: false
      }
    } as const
    const bash = {
      ...read,
      id: 'bash',
      view: {
        ...read.view,
        identity: { ...read.view.identity, toolCallId: 'bash', wireName: 'Bash', displayName: 'Bash' },
        execution: { phase: 'running' }
      }
    } as const
    const group = (phase: 'active' | 'completed', items: Parameters<typeof digestToolItems>[0]) => (
      <MessageProcessGroup
        phase={phase}
        message={message}
        toolItems={[]}
        digest={digestToolItems(items)}
        defaultExpanded={false}>
        {() => null}
      </MessageProcessGroup>
    )
    const { rerender } = render(group('active', [read]))
    expect(screen.getByTestId('process-header')).toHaveTextContent('message.tools.labels.readFile')
    rerender(group('active', [read, bash]))
    expect(screen.getByTestId('process-header')).toHaveTextContent('message.tools.labels.bash')
    expect(screen.getByTestId('process-header')).not.toHaveTextContent('message.tools.labels.readFile')
    rerender(group('completed', [read]))
    expect(screen.getByTestId('process-header')).not.toHaveTextContent('message.tools.labels.readFile')
  })

  it('excludes overlapping approval waits from the completed processing time', () => {
    const message = {
      id: 'message-1',
      role: 'assistant',
      assistantId: 'assistant-1',
      topicId: 'topic-1',
      createdAt: '2026-01-01T00:00:00Z',
      status: 'success',
      stats: {
        runtimeTiming: {
          startedAt: 1_000,
          completedAt: 11_000,
          spans: [
            {
              id: 'approval:approval-1',
              kind: 'approval-wait',
              approvalId: 'approval-1',
              toolCallId: 'tool-1',
              startedAt: 2_000,
              completedAt: 6_000
            },
            {
              id: 'approval:approval-2',
              kind: 'approval-wait',
              approvalId: 'approval-2',
              toolCallId: 'tool-2',
              startedAt: 4_000,
              completedAt: 8_000
            }
          ]
        }
      }
    } as MessageListItem

    render(
      <MessageProcessGroup phase="completed" outcome="success" message={message} toolItems={[]}>
        {() => <div>Process history</div>}
      </MessageProcessGroup>
    )

    expect(screen.getByTestId('process-header')).toHaveTextContent('4 seconds')
  })

  describe('thinking auto-collapse sync', () => {
    const message = {
      id: 'message-1',
      role: 'assistant',
      assistantId: 'assistant-1',
      topicId: 'topic-1',
      createdAt: '2026-01-01T00:00:00Z',
      status: 'success'
    } as MessageListItem

    const renderCompleted = (defaultExpanded = false) =>
      render(
        <MessagePartsScopeProvider messageId={message.id} parts={[]}>
          <MessageProcessGroup
            phase="completed"
            outcome="success"
            message={message}
            toolItems={[]}
            defaultExpanded={defaultExpanded}>
            {() => <div>Process history</div>}
          </MessageProcessGroup>
        </MessagePartsScopeProvider>
      )

    it('expands a stale collapsed group when the thinking preference turns off', () => {
      const { unmount } = renderCompleted(false)
      expect(screen.getByTestId('completed-process-trigger')).toHaveAttribute('aria-expanded', 'false')
      unmount()

      // A cached collapsed disclosure from when auto-collapse was on must
      // reconcile on remount once the preference turns off.
      renderCompleted(true)
      expect(screen.getByTestId('completed-process-trigger')).toHaveAttribute('aria-expanded', 'true')
    })

    it('collapses an expanded group when the thinking preference turns on', () => {
      const { rerender } = renderCompleted(true)
      expect(screen.getByTestId('completed-process-trigger')).toHaveAttribute('aria-expanded', 'true')

      rerender(
        <MessagePartsScopeProvider messageId={message.id} parts={[]}>
          <MessageProcessGroup
            phase="completed"
            outcome="success"
            message={message}
            toolItems={[]}
            defaultExpanded={false}>
            {() => <div>Process history</div>}
          </MessageProcessGroup>
        </MessagePartsScopeProvider>
      )
      expect(screen.getByTestId('completed-process-trigger')).toHaveAttribute('aria-expanded', 'false')
    })

    it('leaves tool-only histories alone when no reasoning sync target is provided', () => {
      renderCompleted(false)
      fireEvent.click(screen.getByTestId('completed-process-trigger'))
      expect(screen.getByTestId('completed-process-trigger')).toHaveAttribute('aria-expanded', 'true')
    })
  })

  it('retains the trigger and an explicit close through a failure and remount', () => {
    const message = { id: 'message-1', createdAt: '2026-01-01T00:00:00Z' } as MessageListItem
    const view = (phase: 'active' | 'completed') => (
      <MessageProcessGroup
        phase={phase}
        message={message}
        defaultExpanded={phase === 'active'}
        outcome={phase === 'active' ? 'success' : 'error'}
        toolItems={[]}>
        {() => <div>Details</div>}
      </MessageProcessGroup>
    )
    const { rerender, unmount } = render(view('active'))
    const trigger = screen.getByRole('button')
    fireEvent.click(trigger)
    rerender(view('completed'))
    expect(screen.getByRole('button')).toBe(trigger)
    expect(trigger).toHaveAttribute('aria-expanded', 'false')
    expect(trigger).toHaveTextContent('message.tools.error')
    unmount()
    render(view('completed'))
    expect(screen.getByRole('button')).toHaveAttribute('aria-expanded', 'false')
  })

  it('keeps the active live header working after a local tool failure instead of hijacking to a failure count', () => {
    const message = {
      id: 'message-1',
      role: 'assistant',
      topicId: 'topic-1',
      createdAt: '2026-01-01T00:00:00Z',
      status: 'pending'
    } as MessageListItem
    const failedRead = {
      id: 'read-fail',
      view: {
        id: 'read-fail',
        identity: { toolCallId: 'read-fail', wireName: 'Read', displayName: 'Read', toolType: 'builtin' },
        input: { file_path: 'missing.ts' },
        execution: { phase: 'error', errorText: 'ENOENT' },
        turnEnded: false
      }
    } as const

    render(
      <MessageProcessGroup phase="active" message={message} toolItems={[failedRead]} defaultExpanded={false}>
        {() => <div>Failed row detail</div>}
      </MessageProcessGroup>
    )

    const header = screen.getByTestId('process-header')
    expect(header).toHaveAttribute('data-live-progress', 'true')
    expect(header).toHaveTextContent('Processing')
    expect(header).not.toHaveTextContent('message.tools.digest.failedCount')
    expect(screen.queryByTestId('process-retry-reason')).toBeNull()
  })

  it('unifies active model retry into the header with a visible reason strip and clears it on settle', () => {
    const message = {
      id: 'message-1',
      role: 'assistant',
      topicId: 'topic-1',
      createdAt: '2026-01-01T00:00:00Z',
      status: 'pending'
    } as MessageListItem

    const { rerender } = render(
      <MessageProcessGroup
        phase="active"
        message={message}
        toolItems={[]}
        retry={{ state: 'retrying', modelId: 'gpt-5', attempt: 2, reason: 'http 429: rate limit exceeded' }}
        defaultExpanded={false}>
        {() => <div>Steps</div>}
      </MessageProcessGroup>
    )

    const header = screen.getByTestId('process-header')
    expect(header).toHaveAttribute('data-live-progress', 'true')
    expect(header).toHaveTextContent('message.retry.status')
    expect(header.querySelector('.animation-shimmer')).not.toBeNull()
    expect(screen.getByTestId('process-retry-reason')).toHaveTextContent('http 429: rate limit exceeded')

    rerender(
      <MessageProcessGroup phase="active" message={message} toolItems={[]} defaultExpanded={false}>
        {() => <div>Steps</div>}
      </MessageProcessGroup>
    )

    expect(screen.getByTestId('process-header')).toHaveTextContent('Processing')
    expect(screen.queryByTestId('process-retry-reason')).toBeNull()
  })

  it('renders countdown label and progress bar when active retry includes retryFrom and retryAt', () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(12_500)
      const message = {
        id: 'message-retry-progress',
        role: 'assistant',
        topicId: 'topic-1',
        createdAt: '2026-01-01T00:00:00Z',
        status: 'pending'
      } as MessageListItem

      render(
        <MessageProcessGroup
          phase="active"
          message={message}
          toolItems={[]}
          retry={{
            state: 'retrying',
            modelId: 'gpt-5',
            attempt: 2,
            reason: 'http 503',
            retryFrom: 10_000,
            retryAt: 20_000
          }}
          defaultExpanded={false}>
          {() => <div>Steps</div>}
        </MessageProcessGroup>
      )

      expect(screen.getByTestId('process-header')).toHaveTextContent('message.retry.status_in')
      const progress = screen.getByTestId('process-retry-progress')
      expect(progress).toHaveAttribute('role', 'progressbar')
      expect(progress).toHaveAttribute('aria-valuenow', '25')
      expect(screen.getByTestId('process-retry-reason')).toHaveTextContent('http 503')
    } finally {
      vi.useRealTimers()
    }
  })

  it('omits the stack icon on normal headers and keeps child spinners/pulses suppressed inside the group', () => {
    const message = {
      id: 'message-1',
      role: 'assistant',
      topicId: 'topic-1',
      createdAt: '2026-01-01T00:00:00Z',
      status: 'pending'
    } as MessageListItem

    render(
      <MessageProcessGroup phase="active" message={message} toolItems={[]} defaultExpanded>
        {() => <span data-testid="child-row">Step</span>}
      </MessageProcessGroup>
    )

    expect(screen.getByTestId('process-header').querySelector('svg')).toBeNull()
    const content = screen.getByTestId('live-tool-group-content')
    expect(content.className).toContain('[&_.animate-spin]:animate-none')
    expect(content.className).toContain('[&_.animate-pulse]:animate-none')
    expect(screen.getByTestId('child-row')).toBeInTheDocument()
  })
})
