// @vitest-environment jsdom
import { act, cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ButtonHTMLAttributes, ReactNode, TextareaHTMLAttributes } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { PluginError, PluginErrorCode } from '@cherrystudio/plugin-sdk'
import type { VcsActionStatus } from '@cherrystudio/protocol/domain/version-control'

import { VcsQuickActions } from '../VcsQuickActions'

let status: VcsActionStatus
const execute = vi.fn()
const mockNotify = vi.fn()
const subscribe = vi.fn()
const mockRpcClient = { changes: { status: async () => status, execute: (input: unknown) => execute(input) } }

vi.mock('@renderer/hooks/plugins/pluginScope', () => ({
  usePluginEventSubscriber: () => subscribe,
  useWindow: () => ({ notify: mockNotify }),
  usePluginRpcClient: () => mockRpcClient,
  usePluginTranslation: () => ({
    t: (key: string, vars?: Record<string, unknown>) => (vars ? `${key}:${JSON.stringify(vars)}` : key)
  })
}))

vi.mock('@cherrystudio/ui', () => ({
  Button: ({
    children,
    type = 'button',
    ...props
  }: ButtonHTMLAttributes<HTMLButtonElement> & { size?: string; variant?: string }) => (
    <button type={type} {...props}>
      {children}
    </button>
  ),
  Dialog: ({ children, open }: { children?: ReactNode; open?: boolean }) =>
    open ? <div data-testid="mock-dialog">{children}</div> : null,
  DialogContent: ({ children }: { children?: ReactNode; className?: string }) => <div>{children}</div>,
  DialogDescription: ({ children }: { children?: ReactNode }) => <p>{children}</p>,
  DialogFooter: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  DialogHeader: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  DialogTitle: ({ children }: { children?: ReactNode }) => <h2>{children}</h2>,
  Label: ({ children, htmlFor }: { children?: ReactNode; htmlFor?: string }) => (
    <label htmlFor={htmlFor}>{children}</label>
  ),
  Tooltip: ({ children }: { children: ReactNode }) => <>{children}</>,
  Textarea: {
    Input: (props: TextareaHTMLAttributes<HTMLTextAreaElement>) => <textarea {...props} />
  }
}))

const sessionScope = {
  sessionId: 'sess-1',
  workspaceId: 'ws-1',
  workspacePath: '/repo',
  isStreaming: false
}

const save = { kind: 'message', id: 'persist', labelKey: 'Save locally', titleKey: 'Create revision' } as const
const publish = {
  kind: 'message',
  id: 'send',
  labelKey: 'Publish now',
  titleKey: 'Publish revision',
  primary: true
} as const
const sync = { kind: 'sync', id: 'upload', labelKey: 'Upload', direction: 'up', count: 2 } as const

describe('VcsQuickActions', () => {
  beforeEach(() => {
    execute.mockReset()
    mockNotify.mockReset()
    status = {
      target: 'feat/quick',
      label: 'feat/quick',
      summary: 'changes.file_count',
      dirtyCount: 1,
      actions: [save, publish]
    }
  })

  afterEach(() => cleanup())

  it('hides when the provider publishes no summary or actions', async () => {
    status = { ...status, dirtyCount: 0, summary: undefined, actions: [] }
    render(<VcsQuickActions scope={sessionScope} />)
    await act(async () => {})
    expect(screen.queryByTestId('vcs-quick-actions')).toBeNull()
  })

  it.each([save, publish])(
    'sends only the selected provider action and displays its result for $id',
    async (action) => {
      const user = userEvent.setup()
      execute.mockResolvedValue({ kind: 'success', labelKey: 'Revision saved', values: { revision: 'abcdef1' } })
      render(<VcsQuickActions scope={sessionScope} />)
      expect(await screen.findByText('changes.file_count:{"count":1}')).toBeTruthy()
      await user.click(await screen.findByRole('button', { name: action.labelKey }))
      expect(screen.getByRole('heading', { name: action.titleKey })).toBeTruthy()
      await user.type(screen.getByPlaceholderText('changes.commit.placeholder'), '  a message  ')
      await user.click(screen.getByTestId('vcs-quick-dialog-submit'))
      expect(execute).toHaveBeenCalledExactlyOnceWith({
        workspacePath: '/repo',
        actionId: action.id,
        target: 'feat/quick',
        message: 'a message'
      })
      expect(mockNotify).toHaveBeenCalledWith({ level: 'success', title: 'Revision saved:{"revision":"abcdef1"}' })
      expect(screen.queryByTestId('mock-dialog')).toBeNull()
    }
  )

  it('keeps the original target while a message dialog is open and retains a rejected draft', async () => {
    const user = userEvent.setup()
    status = { ...status, label: 'My workspace' }
    render(<VcsQuickActions scope={sessionScope} />)
    await user.click(await screen.findByRole('button', { name: 'Save locally' }))
    await user.type(screen.getByPlaceholderText('changes.commit.placeholder'), 'pending')
    execute.mockRejectedValue(
      new PluginError(PluginErrorCode.CONFLICT, 'stale', { data: { labelKey: 'target.changed' } })
    )
    status = { ...status, target: 'other', label: 'New workspace', dirtyCount: 3 }
    await act(async () => {
      window.dispatchEvent(new Event('focus'))
    })
    expect(screen.getByTestId('mock-dialog')).toHaveTextContent('changes.file_count:{"count":1} · My workspace')
    await user.click(screen.getByTestId('vcs-quick-dialog-submit'))
    expect(execute).toHaveBeenCalledWith(expect.objectContaining({ target: 'feat/quick' }))
    expect(screen.getByText('target.changed')).toBeTruthy()
    expect(screen.getByPlaceholderText('changes.commit.placeholder')).toHaveValue('pending')
  })

  it('uses a typed error for a direct action and never substitutes a guessed operation', async () => {
    status.actions = [{ ...sync, count: 0, labelKey: 'Publish branch' }]
    execute.mockRejectedValue(
      new PluginError(PluginErrorCode.INVALID_ARGUMENT, 'fallback', { data: { labelKey: 'changes.push.local_target' } })
    )
    render(<VcsQuickActions scope={sessionScope} />)
    await userEvent.setup().click(await screen.findByRole('button', { name: 'Publish branch' }))
    expect(mockNotify).toHaveBeenCalledWith({
      level: 'error',
      title: 'changes.toast.action_failed',
      description: 'changes.push.local_target'
    })
  })

  it.each([sync, { ...sync, direction: 'down' as const, id: 'update', labelKey: 'Update' }])(
    'submits the $direction action directly',
    async (action) => {
      status.actions = [action]
      execute.mockResolvedValue({ kind: 'success', labelKey: 'Synced' })
      render(<VcsQuickActions scope={sessionScope} />)
      await userEvent.setup().click(await screen.findByRole('button', { name: action.labelKey }))
      expect(execute).toHaveBeenCalledExactlyOnceWith({
        workspacePath: '/repo',
        target: 'feat/quick',
        actionId: action.id
      })
      expect(mockNotify).toHaveBeenCalledWith({ level: 'success', title: 'Synced' })
    }
  )

  it('shows conflicts without synthesizing additional buttons', async () => {
    status = { ...status, summary: 'changes.commit.conflicts', actions: [] }
    render(<VcsQuickActions scope={sessionScope} />)
    expect(await screen.findByText(/^changes.commit.conflicts/)).toBeTruthy()
    expect(screen.queryByRole('button')).toBeNull()
  })

  it('honors disabled actions and closes the draft after partial success', async () => {
    const user = userEvent.setup()
    status.actions = [save, { ...publish, disabled: true }]
    render(<VcsQuickActions scope={sessionScope} />)
    expect(await screen.findByRole('button', { name: 'Publish now' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Save locally' })).toBeEnabled()
    status.actions = [save, publish]
    await act(async () => {
      window.dispatchEvent(new Event('focus'))
    })
    execute.mockResolvedValue({
      kind: 'partial',
      revision: 'abcdef1',
      labelKey: 'changes.push.branch_changed',
      message: 'changed'
    })
    await user.click(await screen.findByRole('button', { name: 'Publish now' }))
    await user.type(screen.getByPlaceholderText('changes.commit.placeholder'), 'send once')
    await user.click(screen.getByTestId('vcs-quick-dialog-submit'))
    expect(screen.getByText('changes.push.branch_changed')).toBeTruthy()
    expect(screen.queryByTestId('mock-dialog')).toBeNull()
    expect(execute).toHaveBeenCalledTimes(1)
    expect(mockNotify).toHaveBeenCalledWith({ level: 'error', title: 'changes.push.branch_changed' })
  })
})
