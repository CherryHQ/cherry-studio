import { MockUseCacheUtils } from '@test-mocks/renderer/useCache'
import { act, cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import i18n from '@renderer/i18n/resolver'
import { POPUP_EXIT_MS, popupService } from '@renderer/services/popup'
import { toast } from '@renderer/services/toast'
import { AGENT_SESSION_BACKGROUND_TASKS_CACHE_KEY } from '@shared/ai/agentSessionBackgroundTasks'
import { aiErrorCodes } from '@shared/ipc/errors/ai'
import { IpcError } from '@shared/ipc/errors/IpcError'

const { request } = vi.hoisted(() => ({ request: vi.fn() }))

vi.mock('@renderer/ipc', () => ({ ipcApi: { request } }))
// The confirmation is a real popup: its task list and buttons are what the user acts on.
vi.mock('@renderer/services/popup', async (importOriginal) => await importOriginal())
vi.mock('@cherrystudio/ui', async (importOriginal) => await importOriginal())

import { PopupHost } from '@renderer/components/PopupHost'

import { useStopBackgroundWorkConfirmation } from '../useStopBackgroundWorkConfirmation'

let confirmEdit: ReturnType<typeof useStopBackgroundWorkConfirmation>['confirmEdit']

function Harness({ sessionId }: { sessionId: string }) {
  confirmEdit = useStopBackgroundWorkConfirmation(sessionId).confirmEdit
  return <PopupHost />
}

const draft = { messageId: 'user-1', version: 'before-stop', parts: [] }

function ask() {
  let result!: Promise<typeof draft | undefined>
  act(() => {
    result = confirmEdit(draft)
  })
  return result
}

beforeEach(async () => {
  await i18n.changeLanguage('en-US')
  request.mockReset().mockResolvedValue({ version: 'after-stop' })
  MockUseCacheUtils.resetMocks()
})

afterEach(() => {
  cleanup()
  vi.useFakeTimers()
  for (const entry of [...popupService.getSnapshot()]) popupService.settle(entry.instanceId, false)
  vi.advanceTimersByTime(POPUP_EXIT_MS)
  vi.useRealTimers()
})

function runTasks() {
  MockUseCacheUtils.setSharedCacheValue(AGENT_SESSION_BACKGROUND_TASKS_CACHE_KEY('session-1'), [
    { id: 'task-a', type: 'local_agent', description: 'Review the parser' },
    { id: 'task-b', type: 'local_bash', description: 'pnpm test --watch' }
  ])
}

it('keeps the edit target without a dialog when no background task runs', async () => {
  render(<Harness sessionId="session-1" />)

  await expect(ask()).resolves.toBe(draft)

  expect(screen.queryByRole('dialog')).toBeNull()
  expect(request).not.toHaveBeenCalled()
})

it('names the running tasks, stops them on confirm and saves against the version after the stop', async () => {
  const user = userEvent.setup()
  runTasks()
  render(<Harness sessionId="session-1" />)
  const result = ask()

  const dialog = await screen.findByRole('dialog', { name: 'Save and resend' })
  expect(dialog).toHaveTextContent('Review the parser')
  expect(dialog).toHaveTextContent('pnpm test --watch')
  await user.click(screen.getByRole('button', { name: 'Save and resend' }))

  await expect(result).resolves.toEqual({ ...draft, version: 'after-stop' })
  expect(request).toHaveBeenCalledWith('ai.agent.session.edit_stop_background_work', {
    sessionId: 'session-1',
    target: { messageId: 'user-1', version: 'before-stop' }
  })
})

it('leaves the tasks running when the user cancels', async () => {
  const user = userEvent.setup()
  runTasks()
  render(<Harness sessionId="session-1" />)
  const result = ask()

  await screen.findByRole('dialog')
  await user.click(screen.getByRole('button', { name: 'Cancel' }))

  await expect(result).resolves.toBeUndefined()
  expect(request).not.toHaveBeenCalled()
})

it('keeps the dialog open and explains why when the session became busy', async () => {
  const user = userEvent.setup()
  runTasks()
  request.mockRejectedValueOnce(new IpcError(aiErrorCodes.AI_AGENT_SESSION_EDIT_FAILED, 'busy', { reason: 'busy' }))
  render(<Harness sessionId="session-1" />)
  void ask()

  await screen.findByRole('dialog')
  await user.click(screen.getByRole('button', { name: 'Save and resend' }))

  expect(toast.error).toHaveBeenCalledWith(
    expect.objectContaining({ description: i18n.t('agent.edit_resend.error.busy') })
  )
  expect(screen.getByRole('dialog')).toBeInTheDocument()
})
