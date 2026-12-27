// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { WebviewTag } from 'electron'
import { createInstance } from 'i18next'
import { I18nextProvider } from 'react-i18next'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { Popover } from '@cherrystudio/ui'
import en from '@renderer/i18n/locales/en-us.json'
import { ipcApi } from '@renderer/ipc'

import { WebviewPasswordPrompt } from '../WebviewPasswordPrompt'

vi.unmock('@cherrystudio/ui')
vi.unmock('react-i18next')

const ipcListeners = new Map<string, (payload: any) => void>()

vi.mock('@renderer/ipc', () => ({
  ipcApi: { request: vi.fn() },
  useIpcOn: vi.fn((event: string, listener: (payload: any) => void) => {
    ipcListeners.set(event, listener)
  })
}))

const i18n = createInstance()

beforeAll(async () => {
  await i18n.init({ lng: 'en', resources: { en: { translation: en } }, keySeparator: false })
})

beforeEach(() => {
  ipcListeners.clear()
  vi.mocked(ipcApi.request).mockReset()
  vi.mocked(ipcApi.request).mockResolvedValue({ handled: true })
})

afterEach(cleanup)

function renderPrompt(props: { webviewId?: number; suppressed?: boolean } = {}) {
  const guest = { getWebContentsId: () => props.webviewId ?? 42 } as unknown as WebviewTag
  return render(
    <I18nextProvider i18n={i18n}>
      <Popover open={false}>
        <WebviewPasswordPrompt
          webviewRef={{ current: guest }}
          isWebviewReady
          isHostActive
          suppressed={props.suppressed}
        />
      </Popover>
    </I18nextProvider>
  )
}

describe('WebviewPasswordPrompt', () => {
  it('displays zero-plaintext save prompt for matching webview and dispatches accept/reject/never', async () => {
    const user = userEvent.setup()
    renderPrompt()

    act(() => {
      ipcListeners.get('browser.passwords.save_prompt')?.({
        promptId: 'p-other',
        webviewId: 99,
        origin: 'https://other.test',
        username: 'bob',
        isUpdate: false
      })
    })
    expect(screen.queryByText('Save password?')).not.toBeInTheDocument()

    act(() => {
      ipcListeners.get('browser.passwords.save_prompt')?.({
        promptId: 'p-1',
        webviewId: 42,
        origin: 'https://github.com',
        username: 'octocat',
        isUpdate: false
      })
    })
    expect(await screen.findByText('Save password?')).toBeVisible()
    expect(screen.getByText('octocat')).toBeVisible()

    await user.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() =>
      expect(ipcApi.request).toHaveBeenCalledWith('browser.passwords.save_prompt.respond', {
        promptId: 'p-1',
        action: 'accept'
      })
    )
    expect(screen.queryByText('Save password?')).not.toBeInTheDocument()

    act(() => {
      ipcListeners.get('browser.passwords.save_prompt')?.({
        promptId: 'p-2',
        webviewId: 42,
        origin: 'https://example.com',
        username: 'alice',
        isUpdate: true
      })
    })
    expect(await screen.findByText('Update password?')).toBeVisible()
    await user.click(screen.getByRole('button', { name: 'Never' }))
    await waitFor(() =>
      expect(ipcApi.request).toHaveBeenCalledWith('browser.passwords.save_prompt.respond', {
        promptId: 'p-2',
        action: 'never'
      })
    )
  })

  it('displays agent credential fill approval prompts and dispatches approve/deny decisions', async () => {
    const user = userEvent.setup()
    renderPrompt()

    act(() => {
      ipcListeners.get('browser.passwords.approvals_changed')?.({
        approvals: [
          {
            approvalId: 'cred-apr-1',
            webviewId: 42,
            origin: 'https://app.example.com',
            username: 'alice@example.com',
            credentialId: 'cred-1'
          }
        ]
      })
    })
    expect(await screen.findByText('Allow autofilling saved password?')).toBeVisible()
    expect(screen.getByText('alice@example.com')).toBeVisible()

    await user.click(screen.getByRole('button', { name: 'Allow' }))
    await waitFor(() =>
      expect(ipcApi.request).toHaveBeenCalledWith('browser.passwords.approvals.respond', {
        approvalId: 'cred-apr-1',
        approved: true
      })
    )
    expect(screen.queryByText('Allow autofilling saved password?')).not.toBeInTheDocument()
  })
})
