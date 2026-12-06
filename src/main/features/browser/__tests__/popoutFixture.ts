import { EventEmitter } from 'node:events'

import type { BrowserWindow, Rectangle } from 'electron'
import { vi } from 'vitest'

import { WindowType } from '@main/core/window/types'
import type { SubWindowService } from '@main/services/SubWindowService'
import type { InputFor } from '@shared/ipc/types'
import { WebviewSecurityProfile } from '@shared/utils/webviewSecurity'

export const popoutDisplay = { id: 1, workArea: { x: 0, y: 0, width: 1440, height: 900 } }

export function popoutInput(sessionId: string, pageId = 'page'): InputFor<'browser.popout.open'> {
  return {
    scope: 'agent',
    sessionId,
    pageId,
    url: 'https://popout.example/initial',
    securityProfile: WebviewSecurityProfile.AgentBrowser
  }
}

export function createPopoutHarness(sourceId = 'source', sourceType = WindowType.Main) {
  function createWindow(id: string) {
    const contents = Object.assign(new EventEmitter(), { isDestroyed: () => win.destroyed })
    const win = Object.assign(new EventEmitter(), {
      webContents: contents,
      destroyed: false,
      maximized: false,
      bounds: { x: 20, y: 30, width: 1000, height: 700 },
      isDestroyed: () => win.destroyed,
      getBounds: () => win.bounds,
      getNormalBounds: vi.fn(() => {
        if (win.destroyed) throw new Error('Window was destroyed')
        return win.bounds
      }),
      setBounds: vi.fn((bounds: Rectangle) => {
        win.bounds = bounds
      }),
      isMinimized: vi.fn(() => false),
      isMaximized: () => win.maximized,
      isFullScreen: () => false,
      maximize: vi.fn(() => {
        win.maximized = true
        win.emit('maximize')
      }),
      restore: vi.fn(),
      show: vi.fn(),
      focus: vi.fn()
    })
    windows.set(id, win)
    return win
  }

  const windows = new Map<string, ReturnType<typeof createWindow>>()
  const source = createWindow(sourceId)
  const destroyed = new EventEmitter()
  const complete = (id: string) => destroyed.emit('destroyed', { id })
  const close = (id: string) => {
    const window = windows.get(id)!
    window.destroyed = true
    windows.delete(id)
    complete(id)
  }
  const manager = {
    getWindow: (id: string) => windows.get(id) as unknown as BrowserWindow | undefined,
    getWindowType: (id: string) =>
      windows.has(id) ? (id === sourceId ? sourceType : WindowType.SubWindow) : undefined,
    getWindowsByType: (type: WindowType) => (type === WindowType.Main && !source.destroyed ? [source] : []),
    getWindowId: (window: BrowserWindow) =>
      [...windows].find(([, candidate]) => candidate === (window as unknown))?.[0],
    onWindowDestroyed: (listener: (data: { id: string }) => void) => {
      destroyed.on('destroyed', listener)
      return { dispose: () => destroyed.off('destroyed', listener) }
    },
    close: vi.fn((id: string) => {
      close(id)
      return true
    })
  }
  let sequence = 0
  const createSubWindow = vi.fn((input: Parameters<SubWindowService['createWindow']>[0]) => {
    const id = `popout-${++sequence}`
    const window = createWindow(id)
    const nativeWindow = window as unknown as BrowserWindow
    window.on('close', () => close(id))
    input.beforeShow?.(nativeWindow, id)
    window.show()
    input.afterShow?.(nativeWindow, id)
    return id
  })
  return { windows, source, manager, createSubWindow, close, complete }
}
