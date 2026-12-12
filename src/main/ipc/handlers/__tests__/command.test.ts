import { beforeEach, describe, expect, it, vi } from 'vitest'

const { appGetMock } = vi.hoisted(() => ({ appGetMock: vi.fn() }))
vi.mock('@application', () => ({ application: { get: appGetMock } }))

import { commandHandlers } from '../command'

const commandService = { showNativePopupMenu: vi.fn() }

beforeEach(() => {
  vi.clearAllMocks()
  appGetMock.mockImplementation((name: string) => {
    if (name === 'CommandService') return commandService
    throw new Error(`Unexpected application.get(${name})`)
  })
})

describe('commandHandlers', () => {
  it('show_native_popup_menu addresses the menu to the caller window and returns its result', async () => {
    const model = { location: 'topic.context' as const, items: [] }
    const anchor = { x: 1, y: 2 }
    const result = { type: 'custom' as const, id: 'tool:web-search' }
    commandService.showNativePopupMenu.mockResolvedValue(result)

    await expect(
      commandHandlers['command.show_native_popup_menu']({ model, anchor }, { senderId: 'w1' })
    ).resolves.toBe(result)
    expect(commandService.showNativePopupMenu).toHaveBeenCalledWith('w1', model, anchor)
  })
})
