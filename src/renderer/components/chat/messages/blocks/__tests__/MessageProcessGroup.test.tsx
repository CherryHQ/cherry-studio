import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { invalidateCachedMessageUiStates } from '@renderer/services/messageUiStateCache'

import type { MessageListItem } from '../../types'
import { MessagePartsScopeProvider } from '../MessagePartsContext'
import MessageProcessGroup from '../MessageProcessGroup'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, string>) => {
      if (key === 'message.processing') return 'Processing...'
      if (key === 'message.tools.placeholder.elapsed.seconds') return `${options?.seconds ?? '0'} seconds`
      return key
    }
  })
}))

vi.mock('../ToolBlockGroup', () => ({
  ToolBlockGroupHeaderContent: ({
    activityLabel,
    digest,
    elapsedText,
    preferSummary,
    semanticToolTitle,
    summary,
    suppressErrorBadge,
    isLiveProgress
  }: {
    activityLabel?: string
    digest?: { total: number; visibleCount: number; errorCount: number }
    elapsedText?: string
    preferSummary?: boolean
    semanticToolTitle?: boolean
    summary?: string
    suppressErrorBadge?: boolean
    isLiveProgress?: boolean
  }) => (
    <div
      data-testid="process-header"
      data-live-progress={String(Boolean(isLiveProgress))}
      data-prefer-summary={String(Boolean(preferSummary))}
      data-semantic-title={String(Boolean(semanticToolTitle))}
      data-suppress-error-badge={String(Boolean(suppressErrorBadge))}
      data-digest-visible={String(digest?.visibleCount ?? 0)}
      data-digest-errors={String(digest?.errorCount ?? 0)}
      data-activity-label={activityLabel ?? ''}>
      {activityLabel ?? summary} {elapsedText}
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

  describe('active disclosure', () => {
    // New capability, not fault evidence for #27585: the running row is now the
    // group's own disclosure trigger instead of a plain, non-interactive header.
    const activeTool = {
      id: 'tool-1',
      toolResponse: {
        id: 'tool-1',
        toolCallId: 'tool-1',
        tool: { id: 'tool-1', name: 'Read', type: 'builtin' as const },
        arguments: { file_path: 'a.ts' },
        status: 'done' as const
      }
    }
    const message = {
      id: 'message-1',
      role: 'assistant',
      topicId: 'topic-1',
      createdAt: '2026-01-01T00:00:00Z',
      status: 'pending'
    } as MessageListItem

    const renderActive = (defaultExpanded?: boolean) =>
      render(
        <MessagePartsScopeProvider messageId={message.id} parts={[]}>
          <MessageProcessGroup
            phase="active"
            message={message}
            toolItems={[activeTool]}
            defaultExpanded={defaultExpanded}>
            {() => <div>Active history</div>}
          </MessageProcessGroup>
        </MessagePartsScopeProvider>
      )

    it('starts collapsed and toggles its content open and closed', () => {
      renderActive()
      const trigger = screen.getByTestId('live-tool-group-header')
      expect(trigger).toHaveAttribute('aria-expanded', 'false')
      expect(screen.queryByTestId('live-tool-group-content')).toBeNull()

      fireEvent.click(trigger)
      expect(trigger).toHaveAttribute('aria-expanded', 'true')
      expect(screen.getByText('Active history')).toBeVisible()

      fireEvent.click(trigger)
      expect(trigger).toHaveAttribute('aria-expanded', 'false')
      expect(screen.queryByTestId('live-tool-group-content')).toBeNull()
    })

    it('starts expanded when the caller defaults it open', () => {
      renderActive(true)
      expect(screen.getByTestId('live-tool-group-header')).toHaveAttribute('aria-expanded', 'true')
      expect(screen.getByText('Active history')).toBeVisible()
    })
  })

  it('forwards live tool digest and thinking activity on active phase, and suppresses error badge when paused', () => {
    const failedTool = {
      id: 'tool-1',
      view: {
        id: 'tool-1',
        identity: { toolCallId: 'tool-1', wireName: 'Read', displayName: 'Read', toolType: 'builtin' as const },
        input: { file_path: 'a.ts' },
        execution: { phase: 'error' as const, errorText: 'failed' },
        turnEnded: false
      }
    }
    const baseMessage = {
      id: 'message-2',
      role: 'assistant',
      topicId: 'topic-1',
      createdAt: '2026-01-01T00:00:00Z',
      status: 'pending'
    } as MessageListItem

    const { rerender } = render(
      <MessageProcessGroup
        phase="active"
        message={baseMessage}
        toolItems={[failedTool]}
        thinkingPart={{ part: { type: 'reasoning', text: 'thinking', state: 'streaming' } }}>
        {() => <div>Active history</div>}
      </MessageProcessGroup>
    )

    const activeHeader = screen.getByTestId('process-header')
    expect(activeHeader).toHaveAttribute('data-live-progress', 'true')
    expect(activeHeader).toHaveAttribute('data-prefer-summary', 'false')
    expect(activeHeader).toHaveAttribute('data-semantic-title', 'true')
    expect(activeHeader).toHaveAttribute('data-activity-label', 'message.tools.thinkingHeader')

    rerender(
      <MessageProcessGroup
        phase="completed"
        outcome="error"
        message={{ ...baseMessage, status: 'paused' }}
        toolItems={[failedTool]}>
        {() => <div>Paused history</div>}
      </MessageProcessGroup>
    )

    const completedHeader = screen.getByTestId('process-header')
    expect(completedHeader).toHaveAttribute('data-prefer-summary', 'false')
    expect(completedHeader).toHaveAttribute('data-suppress-error-badge', 'true')
    expect(completedHeader).toHaveAttribute('data-digest-visible', '1')
    expect(completedHeader).toHaveAttribute('data-digest-errors', '1')
  })
})
