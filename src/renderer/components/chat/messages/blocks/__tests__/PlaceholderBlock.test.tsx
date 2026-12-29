import { act, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import i18n from '@renderer/i18n/resolver'

import PlaceholderBlock from '../PlaceholderBlock'

describe('PlaceholderBlock runtime connection status', () => {
  beforeEach(async () => {
    vi.useFakeTimers()
    await i18n.changeLanguage('zh-CN')
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('displays transient connection and resume stages immediately after 100ms delay', () => {
    const now = Date.now()
    const { rerender } = render(
      <PlaceholderBlock
        isProcessing={true}
        createdAt={new Date(now).toISOString()}
        runtimeStatus={{ phase: 'handshaking', startedAt: now, agentName: 'OpenCode' }}
      />
    )

    act(() => {
      vi.advanceTimersByTime(110)
    })
    expect(screen.getByTestId('message-status-placeholder')).toHaveAttribute('data-runtime-phase', 'handshaking')
    expect(screen.getByTestId('message-status-text')).toHaveTextContent('正在连接智能体…')

    rerender(
      <PlaceholderBlock
        isProcessing={true}
        createdAt={new Date(now).toISOString()}
        runtimeStatus={{ phase: 'resuming', startedAt: now, agentName: 'OpenCode', restoreMode: 'resume' }}
      />
    )
    expect(screen.getByTestId('message-status-placeholder')).toHaveAttribute('data-runtime-phase', 'resuming')
    expect(screen.getByTestId('message-status-text')).toHaveTextContent('正在恢复会话…')

    rerender(
      <PlaceholderBlock
        isProcessing={true}
        createdAt={new Date(now).toISOString()}
        runtimeStatus={{ phase: 'rebuilding', startedAt: now, agentName: 'OpenCode' }}
      />
    )
    expect(screen.getByTestId('message-status-text')).toHaveTextContent('原会话已失效，正在创建新会话…')
  })
})
