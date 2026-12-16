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

      expect(mockStage).not.toHaveBeenCalled()
      expect(mockUnstage).not.toHaveBeenCalled()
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

  it('commits staged renames without restaging and preserves excluded hunk staging without blanket unstage', async () => {
    mockSummary.mockResolvedValue([
      {
        path: 'src/renamed.ts',
        previousPath: 'src/old.ts',
        kind: 'renamed',
        additions: 1,
        deletions: 1,
        binary: false
      },
      {
        path: 'src/hunks.ts',
        previousPath: null,
        kind: 'modified',
        additions: 2,
        deletions: 0,
        binary: false
      }
    ])

    render(<GitChangesSection scope={sessionScope} />)
    await act(async () => {})

    fireEvent.click(screen.getByLabelText('src/hunks.ts'))
    fireEvent.change(screen.getByPlaceholderText('changes.commit.placeholder'), {
      target: { value: 'refactor: rename only' }
    })
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'changes.commit.submit' }))
    })

    expect(mockStage).not.toHaveBeenCalled()
    expect(mockUnstage).not.toHaveBeenCalled()
    expect(mockCommit).toHaveBeenCalledWith({
      workspacePath: '/repo',
      message: 'refactor: rename only',
      paths: ['src/renamed.ts', 'src/old.ts']
    })
  })

  it('refreshes status before commit & push and aborts if conflicts exist, HEAD is detached, or branch changed', async () => {
    mockStatus.mockResolvedValueOnce({
      head: { kind: 'branch', name: 'branch-a' },
      upstream: null,
      ahead: 0,
      behind: 0,
      dirtyCount: 1,
      stagedCount: 0,
      unstagedCount: 1,
      untrackedCount: 0,
      hasConflicts: false
    })
    render(<GitChangesSection scope={sessionScope} />)
    await act(async () => {})

    // 1. Conflicted workspace rejects before commit without calling commit/stage/unstage
    mockStatus.mockResolvedValueOnce({
      head: { kind: 'branch', name: 'branch-b' },
      upstream: null,
      ahead: 0,
      behind: 0,
      dirtyCount: 1,
      stagedCount: 0,
      unstagedCount: 1,
      untrackedCount: 0,
      hasConflicts: true
    })
    fireEvent.change(screen.getByPlaceholderText('changes.commit.placeholder'), {
      target: { value: 'wip' }
    })
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'changes.commit.submit_push' }))
    })
    expect(screen.getByText('changes.commit.conflicts')).toBeTruthy()
    expect(mockCommit).not.toHaveBeenCalled()
    expect(mockStage).not.toHaveBeenCalled()
    expect(mockUnstage).not.toHaveBeenCalled()

    // 2. Branch switched before submit -> pushes current branch-b instead of stale branch-a
    mockStatus
      .mockResolvedValueOnce({
        head: { kind: 'branch', name: 'branch-b' },
        upstream: null,
        ahead: 0,
        behind: 0,
        dirtyCount: 1,
        stagedCount: 0,
        unstagedCount: 1,
        untrackedCount: 0,
        hasConflicts: false
      })
      .mockResolvedValueOnce({
        head: { kind: 'branch', name: 'branch-b' },
        upstream: null,
        ahead: 1,
        behind: 0,
        dirtyCount: 0,
        stagedCount: 0,
        unstagedCount: 0,
        untrackedCount: 0,
        hasConflicts: false
      })
      .mockResolvedValueOnce({
        head: { kind: 'branch', name: 'branch-b' },
        upstream: null,
        ahead: 1,
        behind: 0,
        dirtyCount: 0,
        stagedCount: 0,
        unstagedCount: 0,
        untrackedCount: 0,
        hasConflicts: false
      })
    mockPush.mockResolvedValueOnce({ ok: true })
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'changes.commit.submit_push' }))
    })
    expect(mockPush).toHaveBeenCalledWith({ workspacePath: '/repo', branch: 'branch-b', setUpstream: true })

    // 3. Branch changes between commit and push -> aborts push and preserves error message across reload
    mockPush.mockClear()
    mockNotify.mockClear()
    mockStatus
      .mockResolvedValueOnce({
        head: { kind: 'branch', name: 'branch-a' },
        upstream: null,
        ahead: 0,
        behind: 0,
        dirtyCount: 1,
        stagedCount: 0,
        unstagedCount: 1,
        untrackedCount: 0,
        hasConflicts: false
      })
      .mockResolvedValueOnce({
        head: { kind: 'branch', name: 'branch-b' },
        upstream: null,
        ahead: 1,
        behind: 0,
        dirtyCount: 0,
        stagedCount: 0,
        unstagedCount: 0,
        untrackedCount: 0,
        hasConflicts: false
      })
      .mockResolvedValueOnce({
        head: { kind: 'branch', name: 'branch-b' },
        upstream: null,
        ahead: 1,
        behind: 0,
        dirtyCount: 0,
        stagedCount: 0,
        unstagedCount: 0,
        untrackedCount: 0,
        hasConflicts: false
      })
    fireEvent.change(screen.getByPlaceholderText('changes.commit.placeholder'), {
      target: { value: 'fix: push guard' }
    })
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'changes.commit.submit_push' }))
    })
    expect(mockPush).not.toHaveBeenCalled()
    expect(mockNotify).toHaveBeenCalledWith({ level: 'error', title: 'changes.push.branch_changed' })
    expect(mockNotify).toHaveBeenCalledTimes(1)
    expect(screen.getByText('changes.push.branch_changed')).toBeTruthy()

    // 4. Detached HEAD refuses push cleanly
    mockStatus.mockResolvedValueOnce({
      head: { kind: 'detached', sha: '1234567' },
      upstream: null,
      ahead: 0,
      behind: 0,
      dirtyCount: 1,
      stagedCount: 0,
      unstagedCount: 1,
      untrackedCount: 0,
      hasConflicts: false
    })
    fireEvent.change(screen.getByPlaceholderText('changes.commit.placeholder'), {
      target: { value: 'detached test' }
    })
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'changes.commit.submit_push' }))
    })
    expect(screen.getByText('changes.push.detached_head')).toBeTruthy()
  })
})
