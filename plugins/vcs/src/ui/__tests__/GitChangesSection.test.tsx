// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import type { ButtonHTMLAttributes, ReactNode, TextareaHTMLAttributes } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { GitChangesSection } from '../GitChangesSection'
import { VCS_WORKING_SCOPE_ID, vcsDiffSource } from '../vcsDiffSource'

const mockStatus = vi.fn()
const mockSummary = vi.fn()
const mockStage = vi.fn()
const mockUnstage = vi.fn()
const mockCommit = vi.fn()
const mockPush = vi.fn()
const mockNotify = vi.fn()
const mockOpenDiffReview = vi.fn()

const mockRpcClient = {
  changes: {
    status: (...args: unknown[]) => mockStatus(...args),
    summary: (...args: unknown[]) => mockSummary(...args),
    stage: (...args: unknown[]) => mockStage(...args),
    unstage: (...args: unknown[]) => mockUnstage(...args),
    commit: (...args: unknown[]) => mockCommit(...args),
    push: (...args: unknown[]) => mockPush(...args)
  }
}

vi.mock('@cherrystudio/plugin-sdk/ui', () => ({
  useHostActions: () => ({ notify: mockNotify }),
  usePluginRpcClient: () => mockRpcClient,
  usePluginTranslation: () => ({ t: (key: string) => key })
}))

vi.mock('@cherrystudio/plugin-sdk/ui/agent', () => ({
  useAgentSessionActions: () => ({
    openRightPanel: vi.fn(),
    openDiffReview: mockOpenDiffReview,
    openFileInEditor: vi.fn(),
    sendAgentPrompt: vi.fn(async () => false)
  })
}))

vi.mock('@cherrystudio/ui', () => ({
  AccordionItem: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  AccordionTrigger: ({ children }: { children?: ReactNode }) => <button type="button">{children}</button>,
  AccordionContent: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  Button: ({
    children,
    type = 'button',
    ...props
  }: ButtonHTMLAttributes<HTMLButtonElement> & { size?: string; variant?: string }) => (
    <button type={type} {...props}>
      {children}
    </button>
  ),
  Checkbox: ({
    checked,
    onCheckedChange,
    ...props
  }: {
    checked?: boolean
    onCheckedChange?: (checked: boolean) => void
    'aria-label'?: string
  }) => (
    <input
      type="checkbox"
      checked={Boolean(checked)}
      onChange={(event) => onCheckedChange?.(event.target.checked)}
      {...props}
    />
  ),
  Textarea: {
    Input: ({
      onValueChange,
      ...props
    }: TextareaHTMLAttributes<HTMLTextAreaElement> & { onValueChange?: (next: string) => void }) => (
      <textarea onChange={(event) => onValueChange?.(event.target.value)} {...props} />
    )
  }
}))

const sessionScope = {
  sessionId: 'sess-1',
  workspaceId: 'ws-1',
  workspacePath: '/repo',
  isStreaming: false
}

describe('GitChangesSection', () => {
  beforeEach(() => {
    mockStatus.mockReset()
    mockSummary.mockReset()
    mockStage.mockReset()
    mockUnstage.mockReset()
    mockCommit.mockReset()
    mockPush.mockReset()
    mockNotify.mockReset()
    mockOpenDiffReview.mockReset()

    mockStatus.mockResolvedValue({
      head: { kind: 'branch', name: 'main' },
      upstream: 'origin/main',
      ahead: 0,
      behind: 0,
      dirtyCount: 1,
      stagedCount: 0,
      unstagedCount: 1,
      untrackedCount: 0,
      hasConflicts: false
    })
    mockSummary.mockResolvedValue([
      {
        path: 'src/app.ts',
        previousPath: null,
        kind: 'modified',
        additions: 3,
        deletions: 1,
        binary: false
      }
    ])
    mockStage.mockResolvedValue({ ok: true })
    mockCommit.mockResolvedValue({ sha: 'abcdef1234567890' })
  })

  afterEach(() => {
    cleanup()
  })

  it('opens the host diff review panel scoped to the selected working file', async () => {
    render(<GitChangesSection scope={sessionScope} />)
    await act(async () => {})

    fireEvent.click(screen.getByTitle('src/app.ts'))
    expect(mockOpenDiffReview).toHaveBeenCalledWith({
      kind: 'scope',
      scopeId: VCS_WORKING_SCOPE_ID,
      filePath: 'src/app.ts'
    })
  })

  it('notifies vcsDiffSource subscribers after a successful commit', async () => {
    const onDiffChange = vi.fn()
    const unsubscribe = vcsDiffSource.subscribe?.(sessionScope, onDiffChange)
    try {
      render(<GitChangesSection scope={sessionScope} />)
      await act(async () => {})

      fireEvent.change(screen.getByPlaceholderText('changes.commit.placeholder'), {
        target: { value: 'feat: update app' }
      })
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'changes.commit.submit' }))
      })

      expect(mockStage).toHaveBeenCalledWith({ workspacePath: '/repo', paths: ['src/app.ts'] })
      expect(mockCommit).toHaveBeenCalledWith({
        workspacePath: '/repo',
        message: 'feat: update app',
        paths: ['src/app.ts']
      })
      expect(onDiffChange).toHaveBeenCalledTimes(1)
    } finally {
      unsubscribe?.()
    }
  })
})
