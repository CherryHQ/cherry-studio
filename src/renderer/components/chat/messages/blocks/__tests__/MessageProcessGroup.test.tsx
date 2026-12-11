import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { invalidateCachedMessageUiStates } from '@renderer/services/messageUiStateCache'

import type * as MessageListProviderModule from '../../MessageListProvider'
import type { ToolRenderItem } from '../../tools/toolResponse'
import type { MessageListItem } from '../../types'
import { MessagePartsScopeProvider } from '../MessagePartsContext'
import MessageProcessGroup, { formatFlatProcessSummary } from '../MessageProcessGroup'
import type * as ToolBlockGroupModule from '../ToolBlockGroup'

const mockFlatToolSteps = vi.hoisted(() => ({ current: false }))

vi.mock('../../MessageListProvider', async (importOriginal) => ({
  ...(await importOriginal<typeof MessageListProviderModule>()),
  useOptionalMessageRenderConfig: () => ({ flatToolSteps: mockFlatToolSteps.current })
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    i18n: { language: 'en-us' },
    t: (key: string, options?: Record<string, string | number>) => {
      if (key === 'message.processing') return 'Processing...'
      if (key === 'message.tools.processed') return 'Processed'
      if (key === 'message.tools.placeholder.elapsed.seconds') return `${options?.seconds ?? '0'} seconds`
      if (key === 'message.tools.flat.groupHeader') return `Ran tools ${options?.count ?? 0} times`
      if (key === 'message.tools.activity.view') return 'View'
      if (key === 'message.tools.activity.codeHostInfo') return 'code host info'
      if (key === 'message.tools.activity.projectChanges') return 'project changes'
      if (key === 'message.tools.activity.projectChecks') return 'project checks'
      if (key === 'message.tools.activity.check') return 'Check'
      if (key === 'message.tools.activity.repository') return 'repository'
      if (key === 'message.tools.activity.file') return 'file'
      return key
    }
  })
}))

vi.mock('../ToolBlockGroup', async (importOriginal) => ({
  ...(await importOriginal<typeof ToolBlockGroupModule>()),
  ToolBlockGroupHeaderContent: ({ elapsedText, summary }: { elapsedText?: string; summary?: string }) => (
    <div data-testid="process-header">
      {summary} {elapsedText}
    </div>
  )
}))

describe('MessageProcessGroup', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
    invalidateCachedMessageUiStates(['message-1'])
  })

  afterEach(() => {
    mockFlatToolSteps.current = false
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

    expect(screen.getByTestId('process-header')).toHaveTextContent('0 seconds')

    void act(() => vi.advanceTimersByTime(399))
    expect(screen.getByTestId('process-header')).toHaveTextContent('0 seconds')

    void act(() => vi.advanceTimersByTime(1))
    expect(screen.getByTestId('process-header')).toHaveTextContent('1 seconds')

    void act(() => vi.advanceTimersByTime(1000))
    expect(screen.getByTestId('process-header')).toHaveTextContent('2 seconds')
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

    const renderCompleted = (syncExpanded?: boolean, defaultExpanded = false) =>
      render(
        <MessagePartsScopeProvider messageId={message.id} parts={[]}>
          <MessageProcessGroup
            phase="completed"
            outcome="success"
            message={message}
            toolItems={[]}
            defaultExpanded={defaultExpanded}
            syncExpanded={syncExpanded}>
            {() => <div>Process history</div>}
          </MessageProcessGroup>
        </MessagePartsScopeProvider>
      )

    it('expands a stale collapsed group when the thinking preference turns off', () => {
      const { unmount } = renderCompleted(false, false)
      expect(screen.getByTestId('completed-process-trigger')).toHaveAttribute('aria-expanded', 'false')
      unmount()

      // A cached collapsed disclosure from when auto-collapse was on must
      // reconcile on remount once the preference turns off.
      renderCompleted(true, true)
      expect(screen.getByTestId('completed-process-trigger')).toHaveAttribute('aria-expanded', 'true')
    })

    it('collapses an expanded group when the thinking preference turns on', () => {
      const { rerender } = renderCompleted(true, true)
      expect(screen.getByTestId('completed-process-trigger')).toHaveAttribute('aria-expanded', 'true')

      rerender(
        <MessagePartsScopeProvider messageId={message.id} parts={[]}>
          <MessageProcessGroup
            phase="completed"
            outcome="success"
            message={message}
            toolItems={[]}
            defaultExpanded={false}
            syncExpanded={false}>
            {() => <div>Process history</div>}
          </MessageProcessGroup>
        </MessagePartsScopeProvider>
      )
      expect(screen.getByTestId('completed-process-trigger')).toHaveAttribute('aria-expanded', 'false')
    })

    it('leaves tool-only histories alone when no reasoning sync target is provided', () => {
      renderCompleted(undefined, false)
      fireEvent.click(screen.getByTestId('completed-process-trigger'))
      expect(screen.getByTestId('completed-process-trigger')).toHaveAttribute('aria-expanded', 'true')
    })
  })

  describe('flat tool-step activity summary', () => {
    const bashItem = (id: string, command: string): ToolRenderItem => ({
      id,
      toolResponse: {
        id,
        toolCallId: id,
        tool: { id: 'Bash', name: 'Bash', type: 'builtin' },
        arguments: { command },
        status: 'done',
        response: undefined
      }
    })

    const tMock = ((key: string, options?: Record<string, string | number>) => {
      if (key === 'message.tools.flat.groupHeader') return `Ran tools ${options?.count ?? 0} times`
      if (key === 'message.tools.processed') return 'Processed'
      if (key === 'message.tools.activity.view') return 'View'
      if (key === 'message.tools.activity.check') return 'Check'
      if (key === 'message.tools.activity.codeHostInfo') return 'code host info'
      if (key === 'message.tools.activity.projectChanges') return 'project changes'
      if (key === 'message.tools.activity.projectChecks') return 'project checks'
      if (key === 'message.tools.activity.repository') return 'repository'
      if (key === 'message.tools.activity.search') return 'Search'
      if (key === 'message.tools.activity.relatedContent') return 'related content'
      return key
    }) as Parameters<typeof formatFlatProcessSummary>[1]

    it('deduplicates repeated activities and caps at 3 with an ellipsis', () => {
      const items = [bashItem('1', 'gh pr list'), bashItem('2', 'gh api user'), bashItem('3', 'git status')]
      expect(formatFlatProcessSummary(items, tMock, 'en-us')).toBe(
        'Ran tools 3 times · View code host info, View project changes'
      )
      expect(formatFlatProcessSummary(items, tMock, 'zh-cn')).toBe(
        'Ran tools 3 times · View code host info、View project changes'
      )

      const fourKinds = [
        bashItem('1', 'gh pr list'),
        bashItem('2', 'git status'),
        bashItem('3', 'pnpm test'),
        bashItem('4', 'rg foo src')
      ]
      expect(formatFlatProcessSummary(fourKinds, tMock, 'en-us')).toBe(
        'Ran tools 4 times · View code host info, View project changes, project checks…'
      )
    })

    it('renders the semantic summary on completed flat process groups', () => {
      mockFlatToolSteps.current = true
      const message = {
        id: 'message-1',
        role: 'assistant',
        topicId: 'topic-1',
        createdAt: '2026-01-01T00:00:00Z',
        status: 'success'
      } as MessageListItem

      render(
        <MessageProcessGroup
          phase="completed"
          outcome="success"
          message={message}
          toolItems={[bashItem('1', 'gh pr list'), bashItem('2', 'git log -1')]}>
          {() => <div>Steps</div>}
        </MessageProcessGroup>
      )

      expect(screen.getByTestId('process-header')).toHaveTextContent(
        'Ran tools 2 times · View code host info, View project changes'
      )
    })

    it('gates flat-step reveal animations with motion-safe and skips reveal under reduced motion', () => {
      mockFlatToolSteps.current = true
      const originalMatchMedia = window.matchMedia
      window.matchMedia = vi.fn().mockImplementation((query: string) => ({
        matches: query === '(prefers-reduced-motion: reduce)',
        media: query,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn()
      }))

      const message = {
        id: 'message-1',
        role: 'assistant',
        topicId: 'topic-1',
        createdAt: '2026-01-01T00:00:00Z',
        status: 'success'
      } as MessageListItem

      try {
        const { container } = render(
          <MessageProcessGroup
            phase="completed"
            outcome="success"
            message={message}
            toolItems={[bashItem('1', 'git status')]}>
            {() => <div data-flat-step>Row</div>}
          </MessageProcessGroup>
        )

        const groupRoot = container.querySelector('.group\\/completed-tool-history') as HTMLElement
        expect(groupRoot.className).toContain('motion-safe:[&[data-flat-steps-reveal]_[data-flat-step]]:animate-in')
        expect(groupRoot.className).not.toContain(' [&[data-flat-steps-reveal]_[data-flat-step]]:animate-in')

        fireEvent.click(screen.getByTestId('completed-process-trigger'))
        expect(groupRoot).not.toHaveAttribute('data-flat-steps-reveal')
      } finally {
        window.matchMedia = originalMatchMedia
      }
    })
  })
})
