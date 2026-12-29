import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ReactNode } from 'react'
import { beforeEach, expect, it, vi } from 'vitest'

import type { ClaudeCodeBinaryStatus } from '@shared/ai/claudeCodeBinary'

import AgentComposerSlot from '../AgentComposerSlot'

vi.mock('@renderer/components/chat/panes/Shell', () => ({ useRightPanelPresentationMaximized: () => false }))
vi.mock('../components/AgentRightPane', () => ({
  useOptionalAgentRightPaneActions: () => null
}))
vi.mock('@renderer/components/composer/ConversationComposerSlot', () => ({
  default: ({ fallback }: { fallback: ReactNode }) => fallback
}))
vi.mock('@renderer/components/composer/variants/AgentComposer', () => ({
  default: ({ sendDisabled }: { sendDisabled: boolean }) => (
    <>
      <textarea aria-label="Draft" defaultValue="My draft" />
      <button type="button" disabled={sendDisabled}>
        Send
      </button>
    </>
  ),
  MissingAgentHomeComposer: () => null
}))
let publish: (state: ClaudeCodeBinaryStatus) => void
const state = (phase: ClaudeCodeBinaryStatus['phase']): ClaudeCodeBinaryStatus => ({
  version: '0.3.284',
  phase,
  receivedBytes: 25,
  totalBytes: 100
})
const props = {
  agentId: 'agent-1',
  agentType: 'claude-code' as const,
  sessionId: 'session-1',
  isMultiSelectMode: false,
  sendMessage: vi.fn(),
  stop: vi.fn(),
  isStreaming: false,
  sendDisabled: false,
  cancelEditing: vi.fn(),
  resendEditedMessage: vi.fn(),
  composerContext: {}
}
beforeEach(() => {
  vi.mocked(window.api.ipcApi.request)
    .mockReset()
    .mockResolvedValue({ ok: true, data: state('downloading') })
  vi.mocked(window.api.ipcApi.on).mockImplementation((_event, handler) => {
    publish = handler
    return () => {}
  })
})

it('blocks sending through preparation and download, shows progress, then restores sending without losing the draft', async () => {
  render(<AgentComposerSlot {...props} />)
  expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled()
  expect(await screen.findByRole('progressbar')).toHaveAttribute('aria-valuenow', '25')
  await userEvent.type(screen.getByRole('textbox'), ' edited')
  act(() => publish(state('installing')))
  expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled()
  act(() => publish(state('ready')))
  expect(screen.getByRole('button', { name: 'Send' })).toBeEnabled()
  expect(screen.queryByRole('status')).not.toBeInTheDocument()
  expect(screen.getByRole('textbox')).toHaveValue('My draft edited')
})

it('never flashes the checking state when the runtime answers ready at once', async () => {
  vi.mocked(window.api.ipcApi.request).mockResolvedValue({ ok: true, data: state('ready') })
  render(<AgentComposerSlot {...props} />)
  expect(screen.queryByRole('status')).not.toBeInTheDocument()
  await waitFor(() => expect(screen.getByRole('button', { name: 'Send' })).toBeEnabled())
  expect(screen.queryByRole('status')).not.toBeInTheDocument()
})

it('shows the checking state once the runtime has not answered for 200ms, blocking sending meanwhile', () => {
  vi.useFakeTimers()
  try {
    vi.mocked(window.api.ipcApi.request).mockImplementation(() => new Promise(() => {}))
    render(<AgentComposerSlot {...props} />)
    act(() => {
      vi.advanceTimersByTime(199)
    })
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled()
    act(() => {
      vi.advanceTimersByTime(1)
    })
    expect(screen.getByRole('status')).toBeInTheDocument()
  } finally {
    vi.useRealTimers()
  }
})

it('keeps failures blocked and retries explicitly; switching runtime restores its composer', async () => {
  const { rerender } = render(<AgentComposerSlot {...props} />)
  await screen.findByRole('progressbar')
  act(() => publish({ ...state('error'), error: 'network' }))
  expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled()
  await userEvent.click(screen.getByRole('button', { name: /retry|重试/i }))
  await screen.findByRole('progressbar')
  rerender(<AgentComposerSlot {...props} agentType="pi-durable" />)
  expect(screen.getByRole('button', { name: 'Send' })).toBeEnabled()
  expect(screen.queryByRole('status')).not.toBeInTheDocument()
})

it('does not overwrite a completed download with a stale ensure response', async () => {
  let resolve!: (value: unknown) => void
  vi.mocked(window.api.ipcApi.request).mockImplementation(
    () =>
      new Promise((done) => {
        resolve = done
      })
  )
  render(<AgentComposerSlot {...props} />)
  act(() => publish(state('ready')))
  await act(async () => resolve({ ok: true, data: state('downloading') }))
  await waitFor(() => expect(screen.getByRole('button', { name: 'Send' })).toBeEnabled())
})

it('re-acquires in the same mounted composer when the runtime disappears after ready', async () => {
  vi.mocked(window.api.ipcApi.request).mockResolvedValue({ ok: true, data: state('ready') })
  render(<AgentComposerSlot {...props} />)
  await waitFor(() => expect(screen.getByRole('button', { name: 'Send' })).toBeEnabled())
  expect(vi.mocked(window.api.ipcApi.request)).toHaveBeenCalledTimes(1)

  // The executable disappears after the mounted composer reported `ready` (deleted
  // file, antivirus quarantine). Fail-fast Send re-broadcasts the on-disk status.
  vi.mocked(window.api.ipcApi.request).mockResolvedValue({ ok: true, data: state('downloading') })
  act(() => publish(state('missing')))
  // The same composer re-acquires without a remount: the follow-up ensure restarts acquisition.
  await waitFor(() => expect(vi.mocked(window.api.ipcApi.request)).toHaveBeenCalledTimes(2))
  expect(vi.mocked(window.api.ipcApi.request)).toHaveBeenLastCalledWith('ai.claude_code.binary.ensure', undefined)
  await screen.findByRole('progressbar')
  act(() => publish(state('ready')))
  await waitFor(() => expect(screen.getByRole('button', { name: 'Send' })).toBeEnabled())
  expect(screen.queryByRole('status')).not.toBeInTheDocument()
})

it('renders error states as a bordered notice card with a warning icon and omits retry when unsupported', async () => {
  vi.mocked(window.api.ipcApi.request).mockResolvedValue({
    ok: true,
    data: { version: '', phase: 'error', receivedBytes: 0, error: 'unsupported' }
  })
  render(<AgentComposerSlot {...props} />)

  const status = await screen.findByRole('status')
  expect(status).toHaveClass('rounded-2xl', 'border-border')
  expect(status.querySelector('svg')).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: /retry|重试/i })).not.toBeInTheDocument()

  act(() => publish({ ...state('error'), error: 'network' }))
  expect(status.querySelector('svg')).toBeInTheDocument()
  expect(screen.getByRole('button', { name: /retry|重试/i })).toBeInTheDocument()
})
