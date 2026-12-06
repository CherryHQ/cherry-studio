import { MockApplicationUtils } from '@test-mocks/main/application'
import { Menu, screen, session } from 'electron'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { createGuest } from '@main/features/browser/__tests__/guestFixture'
import { createPopoutHarness, popoutDisplay, popoutInput } from '@main/features/browser/__tests__/popoutFixture'
import { BrowserPopoutManager } from '@main/features/browser/BrowserPopoutManager'

import { contextMenu } from '../ContextMenu'

vi.mock('@main/i18n', () => ({ t: (key: string) => key }))
vi.mock('electron', () => {
  const browserSession = {}
  return {
    Menu: { buildFromTemplate: vi.fn(() => ({ popup: vi.fn() })) },
    screen: { getDisplayMatching: vi.fn(), getAllDisplays: vi.fn() },
    session: { fromPartition: vi.fn(() => browserSession) }
  }
})

describe('pop-out browser context menu', () => {
  const itemId = 'browser-popout-send-selection'
  const target = { hasMatchingTarget: vi.fn() }
  const send = () => vi.mocked(application.get('IpcApiService').send)
  let harness: ReturnType<typeof createPopoutHarness>
  let manager: BrowserPopoutManager
  let windowId: string

  const select = (guest: ReturnType<typeof createGuest>, selectionText: string) => {
    vi.mocked(Menu.buildFromTemplate).mockClear()
    guest.mock.emit('context-menu', {}, { selectionText, editFlags: { canCopy: true }, isEditable: false })
    return vi.mocked(Menu.buildFromTemplate).mock.lastCall?.[0].find(({ id }) => id === itemId)
  }

  const createWebview = (current = false) => {
    const fixture = createGuest()
    contextMenu.contextMenu(fixture.guest)
    fixture.mock.getType.mockReturnValue('webview')
    const host = harness.windows.get(windowId)!.webContents
    Object.assign(fixture.mock, {
      hostWebContents: current ? host : harness.source.webContents,
      session: session.fromPartition('persist:agent-browser')
    })
    if (current) host.emit('did-attach-webview', {}, fixture.guest)
    return fixture
  }

  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(screen.getDisplayMatching).mockReturnValue(popoutDisplay as Electron.Display)
    vi.mocked(screen.getAllDisplays).mockReturnValue([popoutDisplay as Electron.Display])
    target.hasMatchingTarget.mockReturnValue(true)
    harness = createPopoutHarness()
    manager = new BrowserPopoutManager(vi.fn())
    vi.mocked(application.getExisting).mockReturnValue({ popout: manager } as never)
    MockApplicationUtils.setService('WindowManager', harness.manager)
    MockApplicationUtils.setService('MainWindowService', { attachBrowserWebviewSecurityProfiles: vi.fn() })
    MockApplicationUtils.setService('SubWindowService', { createWindow: harness.createSubWindow })
    MockApplicationUtils.setService('ScreenshotChatService', target)
    windowId = manager.open(popoutInput('session-a'), 'source').windowId
  })

  afterEach(() => {
    manager.dispose()
    MockApplicationUtils.resetServices()
  })

  it('shows the item for non-empty selections on the current pop-out guest only', () => {
    const unrelated = createWebview()
    const replaced = createWebview(true)
    const current = createWebview(true)
    expect(select(unrelated, 'selected')).toBeUndefined()
    expect(select(replaced, 'selected')).toBeUndefined()
    expect(select(current, '   ')).toBeUndefined()

    const item = select(current, ' selected text ')
    expect(item).toMatchObject({ enabled: true, label: 'browser.popout.send_selection' })
    item!.click!({} as Electron.MenuItem, undefined, {})
    expect(send()).toHaveBeenCalledExactlyOnceWith('source', 'browser.popout.shared', {
      scope: 'agent',
      sessionId: 'session-a',
      payload: { kind: 'quote', text: 'selected text' }
    })
  })

  it('disables the item when the source is inactive and rechecks both target and guest on click', () => {
    const current = createWebview(true)
    const oldItem = select(current, 'selected')!
    target.hasMatchingTarget.mockReturnValue(false)
    const disabled = select(current, 'selected')!
    expect(disabled).toMatchObject({ enabled: false, label: 'browser.popout.target_unavailable' })
    oldItem.click!({} as Electron.MenuItem, undefined, {})
    expect(send()).not.toHaveBeenCalled()

    target.hasMatchingTarget.mockReturnValue(true)
    createWebview(true)
    oldItem.click!({} as Electron.MenuItem, undefined, {})
    expect(send()).not.toHaveBeenCalled()
  })
})
