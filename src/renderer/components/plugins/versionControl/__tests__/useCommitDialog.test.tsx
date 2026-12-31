import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { StrictMode } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { PluginError, PluginErrorCode } from '@cherrystudio/plugin-sdk'

import { useCommitDialog } from '../useCommitDialog'

const execute = vi.fn()
const suggest = vi.fn()
const notify = vi.fn()
vi.mock('@renderer/hooks/plugins/pluginScope', () => ({
  useWindow: () => ({ notify }),
  usePluginRpcClient: () => ({ changes: { suggest, execute } }),
  usePluginTranslation: () => ({
    t: (key: string, vars?: Record<string, unknown>) => (vars ? key + JSON.stringify(vars) : key)
  })
}))

const review = { target: 'topic', revision: 'a1', actionId: 'save', titleKey: 'Review', labelKey: 'Approve', count: 3 }

function View({ workspacePath = '/repo' }: { workspacePath?: string }) {
  const { openDialog, dialog } = useCommitDialog({
    sessionId: 'task',
    workspaceId: 'project',
    workspacePath,
    isStreaming: false
  })
  return (
    <>
      <button type="button" onClick={() => void openDialog(review)}>
        Open
      </button>
      {dialog}
    </>
  )
}

beforeEach(() => {
  vi.resetAllMocks()
})
afterEach(cleanup)
const open = () => fireEvent.click(screen.getByRole('button', { name: 'Open' }))
const submit = () => screen.getByRole('button', { name: 'Approve' })
const edit = (value: string) => fireEvent.change(screen.getByRole('textbox'), { target: { value } })

it('keeps a manual edit when a delayed suggestion resolves, rejects blank messages and preserves a failed draft', async () => {
  const draft = Promise.withResolvers<string>()
  suggest.mockReturnValue(draft.promise)
  execute.mockRejectedValue(
    new PluginError(PluginErrorCode.CONFLICT, 'rejected', { data: { labelKey: 'branch.changed' } })
  )
  render(
    <StrictMode>
      <View />
    </StrictMode>
  )
  expect(suggest).not.toHaveBeenCalled()
  open()
  expect(suggest).toHaveBeenCalledTimes(1)
  const signal = suggest.mock.calls[0][1].signal
  expect(signal.aborted).toBe(false)
  edit('   ')
  expect(submit()).toBeDisabled()
  edit('Manual')
  expect(signal.aborted).toBe(true)
  await act(async () => draft.resolve('Too late'))
  expect(screen.getByRole('textbox')).toHaveValue('Manual')
  expect(execute).not.toHaveBeenCalled()
  fireEvent.click(submit())
  expect(await screen.findByRole('alert')).toHaveTextContent('branch.changed')
  expect(screen.getByRole('textbox')).toHaveValue('Manual')
  expect(execute).toHaveBeenCalledExactlyOnceWith({
    actionId: 'save',
    target: 'topic',
    revision: 'a1',
    workspacePath: '/repo',
    message: 'Manual'
  })
})

it('drops late suggestions on dismissal and workspace replacement and never generates on a mere focus', async () => {
  const draft = Promise.withResolvers<string>()
  suggest.mockReturnValue(draft.promise)
  const view = render(<View />)
  open()
  fireEvent.click(screen.getByRole('button', { name: 'common.cancel' }))
  expect(suggest.mock.calls[0][1].signal.aborted).toBe(true)
  open()
  view.rerender(<View workspacePath="/other" />)
  expect(suggest.mock.calls[1][1].signal.aborted).toBe(true)
  await act(async () => draft.resolve('Old checkout'))
  fireEvent.focus(window)
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(suggest).toHaveBeenCalledTimes(2)
  expect(execute).not.toHaveBeenCalled()
})

it('allows manual input without a model, confirms once and reports the completed revision on a failed push', async () => {
  suggest.mockRejectedValue(new Error('private provider details'))
  const write = Promise.withResolvers<unknown>()
  execute.mockReturnValue(write.promise)
  render(<View />)
  open()
  expect(await screen.findByRole('alert')).toHaveTextContent('changes.commit.manual')
  expect(screen.queryByText('private provider details')).toBeNull()
  edit('Manual')
  fireEvent.click(submit())
  fireEvent.click(submit())
  expect(execute).toHaveBeenCalledTimes(1)
  await act(async () =>
    write.resolve({ kind: 'partial', revision: 'abcdef12', labelKey: 'push.failed', message: 'failed' })
  )
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(notify).toHaveBeenCalledWith({
    level: 'error',
    title: expect.stringContaining('abcdef1'),
    description: expect.stringContaining('push.failed')
  })
  expect(suggest).toHaveBeenCalledTimes(1)
})
