// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as CherryStudioUi from '@cherrystudio/ui'
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from '@cherrystudio/ui'

const mocks = vi.hoisted(() => ({
  language: 'en-US',
  openFeedback: vi.fn(),
  openReleaseNotes: vi.fn(),
  openSmartMiniApp: vi.fn(),
  showDoctor: vi.fn()
}))

vi.mock('@cherrystudio/ui', async (importOriginal) => importOriginal<typeof CherryStudioUi>())

vi.mock('@logger', () => ({
  loggerService: { withContext: () => ({ error: vi.fn() }) }
}))

vi.mock('@renderer/hooks/useOpenReleaseNotes', () => ({
  useOpenReleaseNotes: () => mocks.openReleaseNotes
}))

vi.mock('@renderer/hooks/useMiniAppPopup', () => ({
  useMiniAppPopup: () => ({ openSmartMiniApp: mocks.openSmartMiniApp })
}))

vi.mock('@renderer/components/doctor', () => ({
  DoctorPopup: { show: (...args: unknown[]) => mocks.showDoctor(...args) }
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    i18n: { language: mocks.language, resolvedLanguage: mocks.language },
    t: (key: string) => {
      if (key === 'settings.about.feedback.diagnostics.title') return 'Report a problem'
      if (key === 'settings.doctor.entry.title') return 'System diagnostics'
      return key
    }
  })
}))

import { HelpMenu } from '../HelpMenu'

beforeAll(() => {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
})

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

beforeEach(() => {
  mocks.language = 'en-US'
})

function renderHelpMenu({ onRequestClose }: { onRequestClose?: () => void } = {}) {
  return render(
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger>Open account menu</DropdownMenuTrigger>
      <DropdownMenuContent>
        <HelpMenu onFeedbackClick={mocks.openFeedback} onRequestClose={onRequestClose} />
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/**
 * Opens the root menu and the help submenu with the keyboard. Radix submenu
 * items do not respond to pointer events in jsdom, so the keyboard path is
 * used throughout.
 */
async function openHelpSubmenu() {
  const user = userEvent.setup()
  await user.click(screen.getByRole('button', { name: 'Open account menu' }))
  const helpTrigger = await screen.findByRole('menuitem', { name: 'help.title' })
  helpTrigger.focus()
  await user.keyboard('{ArrowRight}')
  await screen.findByRole('menuitem', { name: 'help.whats_new' })
  return user
}

describe('HelpMenu', () => {
  it('opens the submenu on hover', async () => {
    const user = userEvent.setup()
    renderHelpMenu()
    await user.click(screen.getByRole('button', { name: 'Open account menu' }))
    await user.hover(await screen.findByRole('menuitem', { name: 'help.title' }))
    expect(await screen.findByRole('menuitem', { name: 'help.feedback' })).toBeVisible()
  })

  it('closes the whole menu on Escape and returns focus to the root trigger', async () => {
    renderHelpMenu()
    const user = await openHelpSubmenu()
    await user.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('menu')).not.toBeInTheDocument())
    expect(screen.getByRole('button', { name: 'Open account menu' })).toHaveFocus()
  })

  it('runs the release notes action after the menu closes', async () => {
    const onRequestClose = vi.fn()
    renderHelpMenu({ onRequestClose })
    const user = await openHelpSubmenu()
    await user.keyboard('{Enter}')
    await waitFor(() => expect(mocks.openReleaseNotes).toHaveBeenCalledOnce())
    expect(onRequestClose).toHaveBeenCalled()
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
  })

  it('hands the action to scheduleAfterClose instead of running it itself', async () => {
    const scheduleAfterClose = vi.fn()
    render(
      <DropdownMenu modal={false}>
        <DropdownMenuTrigger>Open account menu</DropdownMenuTrigger>
        <DropdownMenuContent>
          <HelpMenu onFeedbackClick={mocks.openFeedback} scheduleAfterClose={scheduleAfterClose} />
        </DropdownMenuContent>
      </DropdownMenu>
    )
    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: 'Open account menu' }))
    const helpTrigger = await screen.findByRole('menuitem', { name: 'help.title' })
    helpTrigger.focus()
    await user.keyboard('{ArrowRight}')
    await screen.findByRole('menuitem', { name: 'help.whats_new' })
    await user.keyboard('{Enter}')
    expect(scheduleAfterClose).toHaveBeenCalledOnce()
    expect(mocks.openReleaseNotes).not.toHaveBeenCalled()
    await scheduleAfterClose.mock.calls[0][0]()
    expect(mocks.openReleaseNotes).toHaveBeenCalledOnce()
  })

  it('closes the help menu before opening the report panel', async () => {
    let reportEntryWasVisible = true
    mocks.showDoctor.mockImplementationOnce(() => {
      reportEntryWasVisible = screen.queryByRole('menuitem', { name: 'Report a problem' }) !== null
      return Promise.resolve()
    })
    renderHelpMenu()
    const user = await openHelpSubmenu()
    await user.keyboard('{ArrowDown}{ArrowDown}{Enter}')
    await waitFor(() => expect(mocks.showDoctor).toHaveBeenCalledWith({ initialPanel: 'report' }))
    expect(reportEntryWasVisible).toBe(false)
    expect(mocks.openFeedback).not.toHaveBeenCalled()
  })

  it.each([
    ['zh-CN', 'https://cherryai.com.cn/docs'],
    ['zh-TW', 'https://cherryai.com.cn/docs'],
    ['en-US', 'https://cherryai.com/docs']
  ])('opens the language-specific guide in app content for %s', async (language, expectedUrl) => {
    mocks.language = language
    renderHelpMenu()
    const user = await openHelpSubmenu()
    await user.keyboard('{ArrowDown}{Enter}')
    await waitFor(() =>
      expect(mocks.openSmartMiniApp).toHaveBeenCalledWith(
        expect.objectContaining({
          appId: 'cherrystudio-guide',
          name: 'help.guide',
          url: expectedUrl
        })
      )
    )
  })

  it('requests the feedback dialog from the menu action', async () => {
    renderHelpMenu()
    const user = await openHelpSubmenu()
    await user.keyboard('{ArrowDown}{ArrowDown}{ArrowDown}{Enter}')
    await waitFor(() => expect(mocks.openFeedback).toHaveBeenCalledOnce())
  })

  it('opens system diagnostics checks independently of the report action', async () => {
    renderHelpMenu()
    const user = await openHelpSubmenu()
    await user.keyboard('{ArrowDown}{ArrowDown}{ArrowDown}{ArrowDown}{Enter}')
    await waitFor(() => expect(mocks.showDoctor).toHaveBeenCalledWith({ initialPanel: 'checks' }))
  })
})
