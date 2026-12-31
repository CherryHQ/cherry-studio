import { renderHook } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'

import ConfirmActionPopup from '@renderer/components/popups/ConfirmActionPopup'
import { commandService } from '@renderer/services/command'

import { useCommandView } from '../useCommandView'

afterEach(() => {
  vi.restoreAllMocks()
})

const commands = ['topic.clear-messages']

it('rechecks the row identity and eligibility when confirming a menu command', async () => {
  const run = vi.fn()
  const popup = vi.spyOn(ConfirmActionPopup, 'show').mockResolvedValue(false)
  const { result, rerender, unmount } = renderHook(
    ({ id, busy }) =>
      useCommandView({ topicId: id }, commands, () =>
        busy ? undefined : { run: () => run(id), confirm: { title: 'Clear' } }
      ),
    { initialProps: { id: 'one', busy: false } }
  )
  const target = result.current
  await commandService.execute('topic.clear-messages', target)
  expect(run).not.toHaveBeenCalled()
  const confirmation = popup.mock.calls[0][0]
  rerender({ id: 'one', busy: true })
  await confirmation.action()
  expect(run).not.toHaveBeenCalled()
  rerender({ id: 'two', busy: false })
  await confirmation.action()
  await commandService.execute('topic.clear-messages', target)
  expect(popup).toHaveBeenCalledTimes(1)
  expect(run).not.toHaveBeenCalled()
  await commandService.execute('topic.clear-messages', result.current)
  await popup.mock.calls[1][0].action()
  expect(run).toHaveBeenCalledExactlyOnceWith('two')
  unmount()
  await popup.mock.calls[1][0].action()
  expect(run).toHaveBeenCalledTimes(1)
  await expect(commandService.execute('topic.clear-messages', target)).rejects.toThrow()
})
