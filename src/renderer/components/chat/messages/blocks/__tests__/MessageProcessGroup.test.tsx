import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { invalidateCachedMessageUiStates } from '@renderer/services/messageUiStateCache'

import type { ToolRenderItem } from '../../tools/toolResponse'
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

  describe('running tool detail label contrast', () => {
    const runningTool = {
      id: 'tool-1',
      view: {
        id: 'tool-1',
        identity: { toolCallId: 'tool-1', wireName: 'qa_record', displayName: 'qa_record', toolType: 'mcp' },
        input: {},
        execution: { phase: 'running' },
        turnEnded: false
      }
    } as unknown as ToolRenderItem

    // MainWindowService paints the opaque window with #FFFFFF in light and #181818 in dark.
    const SHELL_BACKGROUND = { light: [255, 255, 255], dark: [24, 24, 24] } as const

    function readTokens(theme: 'light' | 'dark'): Map<string, string> {
      const styles = join(import.meta.dirname, '../../../../../../../packages/ui/src/styles')
      const css = ['shadcn.css', 'tokens/colors/primitive.css', 'tokens/colors/providers.css']
        .map((file) => readFileSync(join(styles, file), 'utf8'))
        .join('\n')
      const tokens = new Map<string, string>()
      for (const [, selector, body] of css.matchAll(/(:root|\.dark)\s*\{([^}]*)\}/g)) {
        if (selector === '.dark' && theme === 'light') continue
        for (const [, name, value] of body.matchAll(/(--[\w-]+):\s*([^;]+);/g)) tokens.set(name, value)
      }
      return tokens
    }

    function relativeLuminance(rgb: readonly number[]): number {
      const channels = rgb.slice(0, 3).map((channel) => {
        const normalized = channel / 255
        return normalized <= 0.04045 ? normalized / 12.92 : ((normalized + 0.055) / 1.055) ** 2.4
      })
      return channels[0] * 0.2126 + channels[1] * 0.7152 + channels[2] * 0.0722
    }

    function tokenLuminance(tokens: Map<string, string>, name: string): number {
      const value = tokens.get(name) ?? ''
      const alias = value.match(/^var\((--[\w-]+)\)$/)
      if (alias) return tokenLuminance(tokens, alias[1])
      // Neutral OKLCH has relative luminance Y = L³.
      const neutral = value.match(/^oklch\(([\d.]+) 0 0(?: \/ [\d.]+)?\)$/)
      if (!neutral) throw new Error(`Expected neutral OKLCH for ${name}, got ${value}`)
      return Number(neutral[1]) ** 3
    }

    it.each(['light', 'dark'] as const)('keeps the collapsed label at 4.5:1 on the %s shell background', (theme) => {
      const message = {
        id: 'message-1',
        role: 'assistant',
        topicId: 'topic-1',
        createdAt: '2026-01-01T00:00:00Z',
        status: 'pending'
      } as MessageListItem

      render(
        <MessageProcessGroup phase="active" message={message} toolItems={[runningTool]}>
          {() => <div>Process history</div>}
        </MessageProcessGroup>
      )

      const label = screen.getByText('message.tools.labels.tool')
      const tokens = readTokens(theme)
      const background = relativeLuminance(SHELL_BACKGROUND[theme])
      const foregrounds = Array.from(label.classList)
        .filter((className) => className.startsWith('text-'))
        .map((className) => `--cs-${className.slice('text-'.length)}`)
        .filter((token) => tokens.has(token))
      expect(foregrounds.length).toBeGreaterThan(0)
      for (const token of foregrounds) {
        const foreground = tokenLuminance(tokens, token)
        const contrast = (Math.max(foreground, background) + 0.05) / (Math.min(foreground, background) + 0.05)
        expect(contrast, `${token} on the ${theme} shell background`).toBeGreaterThanOrEqual(4.5)
      }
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
})
