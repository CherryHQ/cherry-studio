import { describe, expect, it, vi } from 'vitest'

import { type NativeMenuItem, toElectronMenuTemplate } from '../nativeMenuAdapter'

describe('toElectronMenuTemplate', () => {
  it.each(['darwin', 'win32', 'linux'] as const)('shows disabled reasons in native menus on %s', (platform) => {
    const reason = 'This reply has no text to edit.'
    const template = toElectronMenuTemplate(
      [
        { type: 'custom', label: 'Edit', enabled: false, disabledReason: reason, click: vi.fn() },
        {
          type: 'submenu',
          label: 'Topic',
          enabled: false,
          disabledReason: 'Read only',
          children: [
            {
              type: 'command',
              command: 'topic.rename',
              label: 'Rename',
              enabled: false,
              disabledReason: 'A & B',
              shortcutLabel: ''
            }
          ]
        }
      ],
      { platform, executeCommand: vi.fn() }
    )

    const mac = platform === 'darwin'
    expect(template).toMatchObject([
      { label: mac ? 'Edit' : `Edit — ${reason}`, enabled: false, toolTip: reason },
      {
        label: mac ? 'Topic' : 'Topic — Read only',
        enabled: false,
        toolTip: 'Read only',
        submenu: [{ label: mac ? 'Rename' : 'Rename — A && B', enabled: false, toolTip: 'A & B' }]
      }
    ])
  })

  it('leaves labels intact unless an explicitly disabled item has a nonblank reason', () => {
    const item = { type: 'custom', label: 'Edit', click: vi.fn() } as const
    const template = toElectronMenuTemplate(
      [
        { ...item, enabled: true, disabledReason: 'Unavailable' },
        { ...item, disabledReason: 'Unavailable' },
        { ...item, enabled: false },
        { ...item, enabled: false, disabledReason: '   ' }
      ],
      { platform: 'win32', executeCommand: vi.fn() }
    )
    expect(template.map(({ label }) => label)).toEqual(['Edit', 'Edit', 'Edit', 'Edit'])
  })

  it('maps command items to Electron menu options', () => {
    const executeCommand = vi.fn()
    const template = toElectronMenuTemplate(
      [
        {
          type: 'command',
          command: 'topic.create',
          label: 'New topic',
          enabled: true,
          shortcutLabel: '⌘N',
          accelerator: 'CommandOrControl+N'
        }
      ],
      { registerAccelerator: false, executeCommand }
    )

    expect(template[0]).toEqual(
      expect.objectContaining({
        label: 'New topic',
        enabled: true,
        type: 'normal',
        accelerator: 'CommandOrControl+N',
        registerAccelerator: false
      })
    )

    const menuItem = {} as never
    const browserWindow = {} as never
    const event = {} as never
    template[0].click?.(menuItem, browserWindow, event)
    expect(executeCommand).toHaveBeenCalledWith('topic.create', { menuItem, browserWindow, event })
  })

  it('preserves separators, checkbox state, roles, custom items, and nested submenus', () => {
    const customClick = vi.fn()
    const items: NativeMenuItem[] = [
      { type: 'separator' },
      {
        type: 'submenu',
        label: 'Topic',
        enabled: true,
        children: [
          {
            type: 'command',
            command: 'topic.rename',
            label: 'Rename topic',
            enabled: false,
            checked: true,
            shortcutLabel: ''
          }
        ]
      }
    ]
    const nativeItems = [
      ...items,
      { type: 'role', role: 'quit', label: 'Quit Cherry Studio' },
      { type: 'custom', label: 'Website', click: customClick },
      { type: 'custom', label: 'New terminal', accelerator: 'CommandOrControl+J', click: customClick }
    ] as const

    const template = toElectronMenuTemplate(nativeItems, { registerAccelerator: false, executeCommand: vi.fn() })

    expect(template[0]).toEqual({ type: 'separator' })
    expect(template[1]).toEqual(
      expect.objectContaining({
        label: 'Topic',
        enabled: true,
        submenu: [
          expect.objectContaining({
            label: 'Rename topic',
            enabled: false,
            type: 'checkbox',
            checked: true
          })
        ]
      })
    )
    expect((template[1] as { submenu: Array<{ registerAccelerator?: boolean }> }).submenu[0].registerAccelerator).toBe(
      false
    )
    expect(template[2]).toEqual(expect.objectContaining({ role: 'quit', label: 'Quit Cherry Studio' }))

    expect(template[3]).toEqual(expect.objectContaining({ label: 'Website', accelerator: undefined }))
    expect((template[3] as { registerAccelerator?: boolean }).registerAccelerator).toBeUndefined()

    expect(template[4]).toEqual(
      expect.objectContaining({
        label: 'New terminal',
        accelerator: 'CommandOrControl+J',
        registerAccelerator: false
      })
    )

    template[3].click?.({} as never, {} as never, {})
    template[4].click?.({} as never, {} as never, {})
    expect(customClick).toHaveBeenCalledTimes(2)
  })
})
