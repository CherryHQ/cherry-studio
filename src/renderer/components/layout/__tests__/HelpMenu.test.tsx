// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from '@cherrystudio/ui'
import type * as CherryStudioUi from '@cherrystudio/ui'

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

// The account menu closes before an action runs, so the host runs the queued action immediately.
const runAfterClose = vi.fn((action: () => void | Promise<void>) => void action())

function renderHelp() {
  return render(
    <DropdownMenu open modal={false}>
      <DropdownMenuTrigger>Account</DropdownMenuTrigger>
      <DropdownMenuContent aria-label="account menu">
        <HelpMenu onFeedbackClick={mocks.openFeedback} runAfterClose={runAfterClose} />
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

async function openSubmenu() {
  const user = userEvent.setup()
  renderHelp()
  const trigger = await screen.findByRole('menuitem', { name: 'help.title' })
  trigger.focus()
  await user.keyboard('{ArrowRight}')
  await screen.findByRole('menuitem', { name: 'help.whats_new' })
  return { user, trigger }
}

describe('HelpMenu', () => {
  it('is a submenu item that opens with ArrowRight on the first action', async () => {
    const { trigger } = await openSubmenu()

    expect(trigger).toHaveAttribute('aria-haspopup', 'menu')
    expect(screen.getByRole('menuitem', { name: 'help.whats_new' })).toHaveFocus()
  })

  it('closes the submenu with ArrowLeft and returns focus to the trigger', async () => {
    const { user, trigger } = await openSubmenu()

    await user.keyboard('{ArrowLeft}')

    await waitFor(() => expect(screen.queryByRole('menuitem', { name: 'help.whats_new' })).not.toBeInTheDocument())
    expect(trigger).toHaveFocus()
  })

  it('opens release notes', async () => {
    const { user } = await openSubmenu()

    await user.click(screen.getByRole('menuitem', { name: 'help.whats_new' }))

    await waitFor(() => expect(mocks.openReleaseNotes).toHaveBeenCalledOnce())
    expect(runAfterClose).toHaveBeenCalledOnce()
  })

  it('queues the report panel through the close handler instead of opening it in place', async () => {
    const { user } = await openSubmenu()
    runAfterClose.mockImplementationOnce(() => {})

    await user.click(screen.getByRole('menuitem', { name: 'Report a problem' }))

    expect(runAfterClose).toHaveBeenCalledOnce()
    expect(mocks.showDoctor).not.toHaveBeenCalled()
    expect(mocks.openFeedback).not.toHaveBeenCalled()
  })

  it('runs the report panel once the queued action fires', async () => {
    const { user } = await openSubmenu()

    await user.click(screen.getByRole('menuitem', { name: 'Report a problem' }))

    await waitFor(() => expect(mocks.showDoctor).toHaveBeenCalledWith({ initialPanel: 'report' }))
  })

  it.each([
    ['zh-CN', 'https://cherryai.com.cn/docs'],
    ['zh-TW', 'https://cherryai.com.cn/docs'],
    ['en-US', 'https://cherryai.com/docs']
  ])('opens the language-specific guide in app content for %s', async (language, expectedUrl) => {
    mocks.language = language
    const { user } = await openSubmenu()

    await user.click(screen.getByRole('menuitem', { name: 'help.guide' }))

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

  it('requests the feedback dialog from the secondary menu action', async () => {
    const { user } = await openSubmenu()

    await user.click(screen.getByRole('menuitem', { name: 'help.feedback' }))

    await waitFor(() => expect(mocks.openFeedback).toHaveBeenCalledOnce())
  })

  it('opens system diagnostics checks independently of the report action', async () => {
    const { user } = await openSubmenu()

    await user.click(screen.getByRole('menuitem', { name: 'System diagnostics' }))

    await waitFor(() => expect(mocks.showDoctor).toHaveBeenCalledWith({ initialPanel: 'checks' }))
  })

  it('supports keyboard activation from the focused first action', async () => {
    const { user } = await openSubmenu()

    expect(screen.getByRole('menuitem', { name: 'help.whats_new' })).toHaveFocus()
    await user.keyboard('{Enter}')

    await waitFor(() => expect(mocks.openReleaseNotes).toHaveBeenCalledOnce())
  })
})
