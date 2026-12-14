import { beforeEach, describe, expect, it, vi } from 'vitest'

import { type WindowOptions, WindowType } from '../types'
import { getWindowTypeMetadata } from '../windowRegistry'

const { platform, createFromPath } = vi.hoisted(() => ({
  platform: { isWin: false, isLinux: false, isMac: false, isDev: false },
  createFromPath: vi.fn((path: string) => ({ path, isEmpty: (): boolean => false }))
}))

vi.mock('@main/core/platform', () => platform)
vi.mock('../../../../../build/icon.ico?asset', () => ({ default: '/mock/icon.ico' }))
vi.mock('../../../../../build/icon.png?asset', () => ({ default: '/mock/icon.png' }))
vi.mock('electron', () => ({
  nativeImage: { createFromPath },
  BrowserWindow: class {
    webContents = { setWindowOpenHandler: vi.fn(), on: vi.fn() }
    constructor(readonly options: Electron.BrowserWindowConstructorOptions) {}
  }
}))

async function construct(os: string, type: WindowType, config: WindowOptions) {
  platform.isWin = os === 'win32'
  platform.isLinux = os === 'linux'
  platform.isMac = os === 'darwin'
  const { createNativeWindow } = await import('../nativeWindow')
  return createNativeWindow(getWindowTypeMetadata(type), config)
}

describe('native window icons', () => {
  beforeEach(() => {
    vi.resetModules()
    createFromPath.mockClear()
  })

  it.each([
    { os: 'win32', type: WindowType.Main, config: {}, path: '/mock/icon.ico' },
    {
      os: 'win32',
      type: WindowType.SubWindow,
      config: { icon: undefined, skipTaskbar: false },
      path: '/mock/icon.ico'
    },
    { os: 'linux', type: WindowType.Main, config: {}, path: '/mock/icon.png' }
  ])('gives hidden $type on $os the image from $path', async ({ os, type, config, path }) => {
    const window = await construct(os, type, config)
    expect(window).toMatchObject({ options: { show: false, icon: { path, isEmpty: expect.any(Function) } } })
  })

  it.each([
    { os: 'darwin', config: {} },
    { os: 'win32', config: { skipTaskbar: true } }
  ])('omits the default without loading it on $os with $config', async ({ os, config }) => {
    const window = await construct(os, WindowType.Main, config)
    expect(window).not.toHaveProperty('options.icon')
    expect(createFromPath).not.toHaveBeenCalled()
  })

  it.each([
    { icon: '/custom.ico', skipTaskbar: false },
    { icon: { isEmpty: () => false } as Electron.NativeImage, skipTaskbar: true }
  ])('preserves explicit icons with skipTaskbar=$skipTaskbar', async (config) => {
    const window = await construct('win32', WindowType.Main, config)
    expect(window).toHaveProperty('options.icon', config.icon)
  })

  it('leaves the icon to Electron when the default image is empty', async () => {
    createFromPath.mockImplementationOnce((path) => ({ path, isEmpty: () => true }))
    const window = await construct('win32', WindowType.Main, {})
    expect(window).not.toHaveProperty('options.icon')
  })
})
