// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import type { ButtonHTMLAttributes, ReactNode, TextareaHTMLAttributes } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { defineEvent } from '@cherrystudio/plugin-sdk'
import type { VcsActionStatus } from '@cherrystudio/protocol/domain/version-control'

import { VcsChangesSection } from '../VcsChangesSection'

let status: VcsActionStatus
const mockSummary = vi.fn()
const mockCommit = vi.fn()
const mockNotify = vi.fn()
const mockOpenDiffReview = vi.fn()

const subscribe = vi.fn()
const mockRpcClient = {
  changes: {
    status: async () => status,
    working: async () => ({ scopeId: 'scope-from-server', files: mockSummary() }),
    execute: (...args: unknown[]) => mockCommit(...args)
  }
}

vi.mock('@renderer/hooks/plugins/pluginScope', () => ({
  usePluginEventSubscriber: () => subscribe,
  useWindow: () => ({ notify: mockNotify, openExternalUrl: vi.fn(async () => {}) }),
  usePluginRpcClient: () => mockRpcClient,
  usePluginTranslation: () => ({ t: (key: string) => key })
}))

vi.mock('@renderer/hooks/plugins/agentScope', () => ({
  useAgentSessionActions: () => ({
    openRightPanel: vi.fn(),
    openDiffReview: mockOpenDiffReview,
    openFileInEditor: vi.fn()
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

describe('VcsChangesSection', () => {
  beforeEach(() => {
    mockSummary.mockReset()
    status = {
      target: 'base',
      label: 'base',
      dirtyCount: 1,
      actions: [
        { kind: 'message', id: 'save', labelKey: 'changes.commit.submit', titleKey: 'Submit' },
        { kind: 'message', id: 'publish', labelKey: 'changes.commit.submit_push', titleKey: 'Publish' }
      ]
    }
    mockCommit.mockReset()
    mockNotify.mockReset()
    mockOpenDiffReview.mockReset()

    mockSummary.mockReturnValue([
      {
        path: 'src/app.ts',
        previousPath: null,
        kind: 'modified',
        additions: 3,
        deletions: 1,
        binary: false
      }
    ])
    mockCommit.mockResolvedValue({ kind: 'success', labelKey: 'saved' })
  })

  afterEach(() => {
    cleanup()
  })

  it('passes red/green line totals to the host section header', async () => {
    render(
      <VcsChangesSection
        scope={sessionScope}
        renderSection={(body, count) => (
          <div data-testid="changes-section">
            {count}
            {body}
          </div>
        )}
      />
    )
    await act(async () => {})

    const section = screen.getByTestId('changes-section')
    expect(section.querySelector('.text-success')?.textContent).toBe('+3')
    expect(section.querySelector('.text-destructive')?.textContent).toBe('−1')
  })

  it('opens the host diff review panel scoped to the selected working file', async () => {
    render(<VcsChangesSection scope={sessionScope} />)
    await act(async () => {})

    fireEvent.click(screen.getByTitle('src/app.ts'))
    expect(mockOpenDiffReview).toHaveBeenCalledWith({
      kind: 'scope',
      scopeId: 'scope-from-server',
      filePath: 'src/app.ts'
    })
  })

  it('only offers file actions enabled by this provider', async () => {
    status.actions = [{ kind: 'message', id: 'submit', labelKey: 'Record changes', titleKey: 'Submit', disabled: true }]
    render(<VcsChangesSection scope={sessionScope} />)
    expect(await screen.findByRole('button', { name: 'Record changes' })).toBeDisabled()
    expect(screen.queryByRole('button', { name: 'changes.commit.submit_push' })).toBeNull()
  })

  it('drops only exclusions absent from the latest working snapshot', async () => {
    const files = [...mockSummary(), { ...mockSummary()[0], path: 'src/keep.ts' }]
    mockSummary.mockReturnValue(files)
    render(<VcsChangesSection scope={sessionScope} />)
    fireEvent.click(await screen.findByLabelText('src/app.ts'))
    fireEvent.click(screen.getByLabelText('src/keep.ts'))
    mockSummary.mockReturnValue(files.slice(1))
    await act(async () => {
      window.dispatchEvent(new Event('focus'))
    })
    mockSummary.mockReturnValue(files)
    await act(async () => {
      window.dispatchEvent(new Event('focus'))
    })
    expect(screen.getByLabelText('src/keep.ts')).not.toBeChecked()
    expect(screen.getByLabelText('src/app.ts')).toBeChecked()
    mockSummary.mockReturnValue([])
    await act(async () => {
      window.dispatchEvent(new Event('focus'))
    })
    mockSummary.mockReturnValue(files)
    await act(async () => {
      window.dispatchEvent(new Event('focus'))
    })
    expect(screen.getByLabelText('src/keep.ts')).toBeChecked()
  })

  it('subscribes before reading, ignores unrelated checkouts and preserves draft and exclusions on refresh', async () => {
    const event = defineEvent<{ workspacePath: string }>('fixture.vcs', 'changes')
    const listeners = new Set<(event: { workspacePath: string }) => void>()
    subscribe.mockImplementation((_, listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    })
    const view = render(<VcsChangesSection scope={sessionScope} changeEvent={event} />)
    const message = await screen.findByPlaceholderText('changes.commit.placeholder')
    expect(subscribe.mock.invocationCallOrder.at(-1)).toBeLessThan(mockSummary.mock.invocationCallOrder[0])
    fireEvent.change(message, { target: { value: 'pending' } })
    fireEvent.click(screen.getByLabelText('src/app.ts'))
    const notify = (workspacePath: string) =>
      act(async () => {
        for (const listener of listeners) listener({ workspacePath })
      })
    await notify('/other')
    expect(mockSummary).toHaveBeenCalledTimes(1)
    mockSummary.mockReturnValue([
      { path: 'src/app.ts', additions: 7, deletions: 0 },
      { path: 'new.ts', additions: 1, deletions: 0 }
    ])
    await notify('/repo')
    expect(mockSummary).toHaveBeenCalledTimes(2)
    expect(screen.getByLabelText('src/app.ts')).not.toBeChecked()
    expect(screen.getByLabelText('new.ts')).toBeChecked()
    expect(message).toHaveValue('pending')
    view.unmount()
    expect(listeners.size).toBe(0)
  })

  it('submits only the checked row and leaves rename handling to its provider', async () => {
    mockSummary.mockReturnValue([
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

    render(<VcsChangesSection scope={sessionScope} />)
    await act(async () => {})

    fireEvent.click(screen.getByLabelText('src/hunks.ts'))
    fireEvent.change(screen.getByPlaceholderText('changes.commit.placeholder'), {
      target: { value: 'refactor: rename only' }
    })
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'changes.commit.submit' }))
    })

    expect(mockCommit).toHaveBeenCalledWith({
      workspacePath: '/repo',
      actionId: 'save',
      target: 'base',
      message: 'refactor: rename only',
      paths: ['src/renamed.ts']
    })
  })

  it('binds a replacement inline draft to the newly displayed target after the user clears it', async () => {
    render(<VcsChangesSection scope={sessionScope} />)
    const message = await screen.findByPlaceholderText('changes.commit.placeholder')
    fireEvent.change(message, { target: { value: 'first draft' } })
    status = { ...status, target: 'next' }
    await act(async () => {
      window.dispatchEvent(new Event('focus'))
    })
    expect(message).toHaveValue('first draft')
    fireEvent.change(message, { target: { value: '' } })
    fireEvent.change(message, { target: { value: 'replacement' } })
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'changes.commit.submit' }))
    })
    expect(mockCommit).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ target: 'next', message: 'replacement' })
    )
  })

  it('keeps a rejected draft and clears it exactly once after a local commit, even if push fails', async () => {
    mockCommit
      .mockRejectedValueOnce(new Error('conflict'))
      .mockResolvedValueOnce({ kind: 'partial', revision: 'committed', message: 'offline' })
    render(<VcsChangesSection scope={sessionScope} />)
    const message = await screen.findByPlaceholderText('changes.commit.placeholder')
    fireEvent.change(message, { target: { value: 'save' } })
    const submit = screen.getByRole('button', { name: 'changes.commit.submit_push' })
    fireEvent.click(submit)
    await screen.findByText('conflict')
    expect(message).toHaveValue('save')
    fireEvent.click(submit)
    await screen.findByText('offline')
    expect(mockCommit).toHaveBeenLastCalledWith({
      workspacePath: '/repo',
      paths: ['src/app.ts'],
      message: 'save',
      actionId: 'publish',
      target: 'base'
    })
    expect(message).toHaveValue('')
    expect(mockNotify).toHaveBeenCalledWith({ level: 'error', title: 'offline' })
  })
})
