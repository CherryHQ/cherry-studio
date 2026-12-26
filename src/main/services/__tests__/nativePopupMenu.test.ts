import { beforeEach, describe, expect, it, vi } from 'vitest'

const { loggerMock, menuMock, popupMock } = vi.hoisted(() => {
  const popupMock = vi.fn()
  return {
    loggerMock: { warn: vi.fn(), error: vi.fn() },
    popupMock,
    menuMock: {
      buildFromTemplate: vi.fn(() => ({
        popup: popupMock
      }))
    }
  }
})

vi.mock('@logger', () => ({
  loggerService: {
    withContext: () => loggerMock
  }
}))

vi.mock('electron', () => ({
  Menu: menuMock
}))

import type { BrowserWindow } from 'electron'

import type { NativePopupMenuModel } from '@shared/types/command'

import { type ExecuteCommand, showNativePopupMenu } from '../nativePopupMenu'

const createModel = (): NativePopupMenuModel => ({
  location: 'chat.input.tools.context',
  items: [
    {
      type: 'command',
      command: 'topic.create',
      label: 'New topic',
      enabled: true,
      shortcutLabel: '⌘N',
      accelerator: 'CommandOrControl+N'
    }
  ]
})

const latestTemplate = () => {
  const calls = menuMock.buildFromTemplate.mock.calls as unknown as [Array<{ click?: () => void }>][]
  return calls.at(-1)?.[0] ?? []
}

describe('showNativePopupMenu', () => {
  const windowMock = { id: 1 } as unknown as BrowserWindow

  beforeEach(() => {
    vi.clearAllMocks()
  })

  const neverExecute: ExecuteCommand = () => false

  it('builds a native menu from a resolved menu model', () => {
    void showNativePopupMenu(windowMock, createModel(), { x: 10, y: 20 }, neverExecute)

    expect(menuMock.buildFromTemplate).toHaveBeenCalledWith([
      expect.objectContaining({
        label: 'New topic',
        enabled: true,
        accelerator: 'CommandOrControl+N',
        registerAccelerator: false
      })
    ])
    expect(popupMock).toHaveBeenCalledWith({ window: windowMock, x: 10, y: 20, callback: expect.any(Function) })
  })

  it('returns renderer command clicks to the caller', async () => {
    const result = showNativePopupMenu(windowMock, createModel(), undefined, neverExecute)

    const template = latestTemplate()
    template[0].click?.()

    await expect(result).resolves.toEqual({ type: 'command', command: 'topic.create' })
  })

  it('executes commands in main when the executeCommand callback handles them', async () => {
    const executeCommand = vi.fn<ExecuteCommand>(() => true)
    const result = showNativePopupMenu(windowMock, createModel(), undefined, executeCommand)

    const template = latestTemplate()
    template[0].click?.()

    await expect(result).resolves.toBeUndefined()
    expect(executeCommand).toHaveBeenCalledWith('topic.create', windowMock)
  })

  it('returns disabled commands to the caller instead of silently swallowing them', async () => {
    const executeCommand = vi.fn<ExecuteCommand>(() => false)
    const result = showNativePopupMenu(windowMock, createModel(), undefined, executeCommand)

    const template = latestTemplate()
    template[0].click?.()

    await expect(result).resolves.toEqual({ type: 'command', command: 'topic.create' })
    expect(executeCommand).toHaveBeenCalledWith('topic.create', windowMock)
  })

  it('returns custom menu item clicks to the caller', async () => {
    const result = showNativePopupMenu(
      windowMock,
      {
        location: 'chat.input.tools.context',
        items: [{ type: 'custom', id: 'tool:web-search', label: 'Web Search', checked: true }]
      } satisfies NativePopupMenuModel,
      undefined,
      neverExecute
    )

    const template = latestTemplate()
    expect(template[0]).toEqual(expect.objectContaining({ label: 'Web Search', type: 'checkbox', checked: true }))

    template[0].click?.()

    await expect(result).resolves.toEqual({ type: 'custom', id: 'tool:web-search' })
  })

  it('shows the disabled Edit reason in the native message popup', async () => {
    const disabledReason = '此回复没有可编辑的文本。'
    const result = showNativePopupMenu(
      windowMock,
      {
        location: 'chat.message.context',
        items: [{ type: 'custom', id: 'message.edit', label: '编辑', enabled: false, disabledReason }]
      },
      undefined,
      neverExecute
    )

    expect(latestTemplate()[0]).toMatchObject({
      label: process.platform === 'darwin' ? '编辑' : `编辑 — ${disabledReason}`,
      enabled: false,
      toolTip: disabledReason
    })
    popupMock.mock.calls.at(-1)?.[0].callback()
    await expect(result).resolves.toBeUndefined()
  })

  it('preserves the disabled reason on native submenu entries', async () => {
    const result = showNativePopupMenu(
      windowMock,
      {
        location: 'topic.context',
        items: [
          {
            type: 'submenu',
            label: 'Share',
            enabled: false,
            disabledReason: 'Unavailable',
            children: [{ type: 'custom', id: 'copy', label: 'Copy' }]
          }
        ]
      },
      undefined,
      neverExecute
    )
    expect(latestTemplate()[0]).toMatchObject({ enabled: false, toolTip: 'Unavailable' })
    popupMock.mock.calls.at(-1)?.[0].callback()
    await expect(result).resolves.toBeUndefined()
  })

  it('returns custom submenu item clicks to the caller', async () => {
    const result = showNativePopupMenu(
      windowMock,
      {
        location: 'topic.context',
        items: [
          {
            type: 'submenu',
            label: 'Copy',
            enabled: true,
            children: [{ type: 'custom', id: 'topic:copy:markdown', label: 'Markdown' }]
          }
        ]
      } satisfies NativePopupMenuModel,
      undefined,
      neverExecute
    )

    const submenu = (latestTemplate()[0] as any).submenu
    expect(submenu).toEqual([expect.objectContaining({ label: 'Markdown' })])

    submenu[0].click?.()

    await expect(result).resolves.toEqual({ type: 'custom', id: 'topic:copy:markdown' })
  })

  it('rejects invalid menu payloads', () => {
    void showNativePopupMenu(
      windowMock,
      { items: [{ type: 'command', command: 'unknown.command' }] },
      undefined,
      neverExecute
    )

    expect(menuMock.buildFromTemplate).not.toHaveBeenCalled()
    expect(loggerMock.warn).toHaveBeenCalled()
  })

  it('rejects app and tray menu payloads because they are not popup menus', () => {
    void showNativePopupMenu(windowMock, { ...createModel(), location: 'app.menu' }, undefined, neverExecute)
    void showNativePopupMenu(windowMock, { ...createModel(), location: 'tray.menu' }, undefined, neverExecute)

    expect(menuMock.buildFromTemplate).not.toHaveBeenCalled()
  })

  it('settles undefined and logs when building or showing the menu throws', async () => {
    menuMock.buildFromTemplate.mockImplementationOnce(() => {
      throw new Error('build failed')
    })

    const result = showNativePopupMenu(windowMock, createModel(), undefined, neverExecute)

    await expect(result).resolves.toBeUndefined()
    expect(loggerMock.error).toHaveBeenCalledWith('Failed to show native command popup menu', expect.any(Error))
  })
})
