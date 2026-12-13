import { MockCacheUtils } from '@test-mocks/renderer/CacheService'
import { act, cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createInstance } from 'i18next'
import { afterEach, beforeAll, expect, it, vi } from 'vitest'

import { cacheService } from '@data/CacheService'
import { archiveBackgroundTasksPopup } from '@renderer/components/chat/archiveBackgroundTasksPopup'
import { PopupHost } from '@renderer/components/PopupHost'
import en from '@renderer/i18n/locales/en-us.json'
import { POPUP_EXIT_MS, popupService } from '@renderer/services/popup'
import { AGENT_SESSION_BACKGROUND_TASKS_CACHE_KEY } from '@shared/ai/agentSessionBackgroundTasks'

vi.mock('@renderer/services/popup', async (importOriginal) => await importOriginal())
vi.mock('@cherrystudio/ui', async (importOriginal) => await importOriginal())

const i18n = createInstance()
beforeAll(async () => {
  await i18n.init({ lng: 'en', resources: { en: { translation: en } }, keySeparator: false })
})
afterEach(() => {
  cleanup()
  vi.useFakeTimers()
  for (const entry of popupService.getSnapshot()) popupService.settle(entry.instanceId, false)
  vi.advanceTimersByTime(POPUP_EXIT_MS)
  vi.useRealTimers()
  MockCacheUtils.resetMocks()
})

function ask(sessionIds: string[]) {
  let result!: Promise<boolean>
  act(() => {
    result = archiveBackgroundTasksPopup.confirm(sessionIds, i18n.t)
  })
  return result
}

it('archives at once without a dialog when no background task runs', async () => {
  render(<PopupHost />)

  await expect(ask(['session-1'])).resolves.toBe(true)

  expect(screen.queryByRole('dialog')).toBeNull()
})

it.each(['confirm', 'cancel'] as const)(
  'names the running tasks of every selected conversation and archives only on %s',
  async (choice) => {
    const user = userEvent.setup()
    cacheService.setShared(AGENT_SESSION_BACKGROUND_TASKS_CACHE_KEY('session-1'), [
      { id: 'task-a', type: 'local_agent', description: 'Review the parser' }
    ])
    cacheService.setShared(AGENT_SESSION_BACKGROUND_TASKS_CACHE_KEY('session-2'), [
      { id: 'task-a', type: 'local_bash', description: 'pnpm test --watch' }
    ])
    render(<PopupHost />)
    const result = ask(['session-1', 'session-2', 'session-3'])

    const dialog = await screen.findByRole('dialog', { name: 'Archive and stop background tasks?' })
    expect(dialog).toHaveTextContent('restoring later does not restart them')
    expect(dialog).toHaveTextContent('Review the parser')
    expect(dialog).toHaveTextContent('pnpm test --watch')
    await user.click(screen.getByRole('button', { name: choice === 'confirm' ? 'Archive' : 'Cancel' }))

    await expect(result).resolves.toBe(choice === 'confirm')
  }
)
