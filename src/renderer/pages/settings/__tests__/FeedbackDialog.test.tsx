import '@testing-library/jest-dom/vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as CherryStudioUi from '@cherrystudio/ui'
import enUs from '@renderer/i18n/locales/en-us.json'

const mocks = vi.hoisted(() => ({
  ipcRequest: vi.fn(),
  loggerError: vi.fn(),
  openRoute: vi.fn(),
  showDoctor: vi.fn(),
  toastError: vi.fn()
}))

vi.mock('@cherrystudio/ui', async (importOriginal) => importOriginal<typeof CherryStudioUi>())

vi.mock('@logger', () => ({
  loggerService: { withContext: () => ({ error: mocks.loggerError }) }
}))

vi.mock('@renderer/ipc', () => ({
  ipcApi: {
    request: (...args: unknown[]) => mocks.ipcRequest(...args)
  }
}))

vi.mock('@renderer/components/doctor', () => ({
  DoctorPopup: { show: (...args: unknown[]) => mocks.showDoctor(...args) }
}))

vi.mock('@renderer/services/mainWindowNavigation', () => ({
  openRoute: (...args: unknown[]) => mocks.openRoute(...args)
}))

vi.mock('@renderer/services/toast', () => ({
  toast: { error: (...args: unknown[]) => mocks.toastError(...args) }
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => (enUs as Record<string, string>)[key] ?? key
  })
}))

import { popup } from '@renderer/services/popup'
import { aiErrorCodes } from '@shared/ipc/errors/ai'
import { IpcError } from '@shared/ipc/errors/IpcError'

import { FEEDBACK_GITHUB_URL, FeedbackDialog, getFeedbackAgentRoute } from '../FeedbackDialog'

function ControlledFeedbackDialog() {
  const [open, setOpen] = useState(true)
  return <FeedbackDialog open={open} onOpenChange={setOpen} settingsLayout />
}

beforeAll(() => {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
})

describe('FeedbackDialog', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.ipcRequest.mockResolvedValue({ sessionId: 'feedback-session' })
    Object.defineProperty(window.electron, 'process', {
      configurable: true,
      value: { platform: 'darwin' }
    })
  })

  it('closes the chooser and opens an email draft with version and platform details', async () => {
    mocks.ipcRequest.mockImplementation(async (route: string) => {
      if (route === 'app.get_info') return { version: '2.1.9' }
      if (route === 'system.shell.open_external_website') {
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
      }
      return undefined
    })
    render(<ControlledFeedbackDialog />)

    await userEvent.setup().click(screen.getByRole('button', { name: /Contact/ }))

    await waitFor(() =>
      expect(mocks.ipcRequest).toHaveBeenCalledWith(
        'system.shell.open_external_website',
        expect.stringMatching(/^mailto:/)
      )
    )
    const request = mocks.ipcRequest.mock.calls.find(([route]) => route === 'system.shell.open_external_website')
    const url = new URL(request![1] as string)
    expect(url.pathname).toBe('support@cherry-ai.com')
    expect(url.searchParams.get('subject')).toBe('Cherry Studio Feedback')
    expect(url.searchParams.get('body')).toContain('Version: 2.1.9')
    expect(url.searchParams.get('body')).toContain('Platform: darwin')
  })

  it('closes feedback before opening the problem report panel', async () => {
    mocks.showDoctor.mockImplementationOnce(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
      return Promise.resolve()
    })
    render(<ControlledFeedbackDialog />)

    await userEvent.setup().click(screen.getByRole('button', { name: /Report a problem/i }))

    await waitFor(() => expect(mocks.showDoctor).toHaveBeenCalledWith({ initialPanel: 'report', settingsLayout: true }))
    expect(mocks.ipcRequest).not.toHaveBeenCalled()
  })

  it('creates an isolated feedback session before opening the Agent route', async () => {
    render(<ControlledFeedbackDialog />)

    await userEvent.setup().click(screen.getByRole('button', { name: /Feedback assistant/ }))

    await waitFor(() => expect(mocks.ipcRequest).toHaveBeenCalledWith('ai.agent.feedback_session.create'))
    await waitFor(() => expect(mocks.openRoute).toHaveBeenCalledWith(getFeedbackAgentRoute('feedback-session')))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
  })

  it('reports feedback-session creation failures without opening an empty Agent route', async () => {
    mocks.ipcRequest.mockRejectedValue(new Error('restore failed'))
    render(<FeedbackDialog open onOpenChange={vi.fn()} />)

    await userEvent.setup().click(screen.getByRole('button', { name: /Feedback assistant/ }))

    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith(enUs['settings.about.feedback.agent_error']))
    expect(mocks.openRoute).not.toHaveBeenCalled()
  })

  describe('without an Agent that can take feedback', () => {
    let assistantAdded: boolean

    beforeEach(() => {
      assistantAdded = false
      mocks.ipcRequest.mockImplementation(async (route: string) => {
        if (route === 'ai.agent.assistant.add_back') {
          assistantAdded = true
          return { agentId: 'assistant', outcome: 'created' }
        }
        if (!assistantAdded) throw new IpcError(aiErrorCodes.AI_AGENT_ASSISTANT_MISSING, 'missing')
        return { sessionId: 'feedback-session' }
      })
    })

    it('adds Cherry Assistant back once confirmed and opens the feedback session', async () => {
      render(<ControlledFeedbackDialog />)

      await userEvent.setup().click(screen.getByRole('button', { name: /Feedback assistant/ }))

      await waitFor(() => expect(mocks.openRoute).toHaveBeenCalledWith(getFeedbackAgentRoute('feedback-session')))
      expect(popup.confirm).toHaveBeenCalledOnce()
      expect(mocks.toastError).not.toHaveBeenCalled()
    })

    it('changes nothing and reports no error when the offer is dismissed', async () => {
      const answer = Promise.withResolvers<boolean>()
      vi.mocked(popup.confirm).mockReturnValueOnce(answer.promise)
      render(<ControlledFeedbackDialog />)

      await userEvent.setup().click(screen.getByRole('button', { name: /Feedback assistant/ }))
      await waitFor(() => expect(popup.confirm).toHaveBeenCalledOnce())
      answer.resolve(false)
      await answer.promise

      expect(assistantAdded).toBe(false)
      expect(mocks.openRoute).not.toHaveBeenCalled()
      expect(mocks.toastError).not.toHaveBeenCalled()
    })
  })

  it('opens the GitHub issue chooser', async () => {
    render(<FeedbackDialog open onOpenChange={vi.fn()} />)

    await userEvent.setup().click(screen.getByRole('button', { name: /GitHub Issue/ }))

    await waitFor(() =>
      expect(mocks.ipcRequest).toHaveBeenCalledWith('system.shell.open_external_website', FEEDBACK_GITHUB_URL)
    )
  })

  it('closes before reporting GitHub issue chooser failures', async () => {
    mocks.ipcRequest.mockImplementation((route: string) => {
      if (route === 'system.shell.open_external_website') {
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
        return Promise.reject(new Error('open failed'))
      }
      return Promise.resolve({ sessionId: 'feedback-session' })
    })
    render(<ControlledFeedbackDialog />)

    await userEvent.setup().click(screen.getByRole('button', { name: /GitHub Issue/ }))

    await waitFor(() =>
      expect(mocks.loggerError).toHaveBeenCalledWith('Failed to open GitHub issue chooser', expect.any(Error))
    )
    expect(mocks.toastError).toHaveBeenCalledWith(enUs['settings.about.feedback.github.error'])
  })
})
