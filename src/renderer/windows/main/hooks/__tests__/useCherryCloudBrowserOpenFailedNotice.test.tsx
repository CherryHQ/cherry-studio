import { act, render, renderHook, waitFor } from '@testing-library/react'
import i18n from 'i18next'
import type { ReactNode } from 'react'
import { SWRConfig } from 'swr'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { CherryAccountSignInFallback } from '@renderer/components/cherryCloud/CherryAccountSignInFallback'
import { toast } from '@renderer/services/toast'
import type { CherryCloudAccountReceipt, CherryCloudStatus } from '@shared/ipc/schemas/cherryCloud'

import { useCherryCloudBrowserOpenFailedNotice } from '../useCherryCloudBrowserOpenFailedNotice'

const request = vi.mocked(window.api.ipcApi.request)
const listeners = new Set<(receipt: CherryCloudAccountReceipt) => void>()
let revision = 0

function receiptFor(status: Pick<CherryCloudStatus, 'phase' | 'browserOpenFailed'>): CherryCloudAccountReceipt {
  return {
    status: { accountId: null, displayName: null, scopeId: 'out', revision: ++revision, ...status },
    reason: 'initial',
    account: { freshness: 'unknown', error: null },
    models: { freshness: 'unknown', error: null },
    plans: { freshness: 'unknown', error: null },
    autoPolicyFollowsPlans: false
  }
}
const blocked = () => receiptFor({ phase: 'authorizing', browserOpenFailed: true })

const wrapper = ({ children }: { children: ReactNode }) => (
  <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>{children}</SWRConfig>
)

beforeAll(async () => {
  await i18n.changeLanguage('en-us')
})

beforeEach(() => {
  vi.clearAllMocks()
  listeners.clear()
  revision = 0
  vi.mocked(window.api.ipcApi.on).mockImplementation((event, listener) => {
    if (event === 'cherry_cloud.account_changed') listeners.add(listener)
    return () => {
      listeners.delete(listener)
    }
  })
  request.mockImplementation(async (route) => {
    if (route === 'cherry_cloud.account.get') return { ok: true, data: blocked() }
    if (route === 'cherry_cloud.login.copy_link') return { ok: true, data: { outcome: 'copied' } }
    return { ok: true, data: undefined }
  })
})

describe('useCherryCloudBrowserOpenFailedNotice', () => {
  it('offers the sign-in link in a toast when no login panel is on screen', async () => {
    renderHook(() => useCherryCloudBrowserOpenFailedNotice(), { wrapper })

    await waitFor(() => expect(toast.warning).toHaveBeenCalledOnce())
    const notice = vi.mocked(toast.warning).mock.calls[0][0] as {
      title: string
      timeout: number
      action: { label: string; onClick: () => Promise<void> }
      secondaryAction: { label: string }
    }
    // The toast stays until the sign-in ends: it is the only place this window offers the link.
    expect(notice).toMatchObject({
      title: "Couldn't open the browser",
      timeout: 0,
      action: { label: 'Copy sign-in link' },
      secondaryAction: { label: 'Reopen browser' }
    })

    await act(() => notice.action.onClick())

    expect(request).toHaveBeenCalledWith('cherry_cloud.login.copy_link', undefined)
    expect(toast.success).toHaveBeenCalledWith('Copied')
  })

  it('leaves the report to a login panel that is already on screen', async () => {
    render(<CherryAccountSignInFallback status={blocked().status} />, { wrapper })
    renderHook(() => useCherryCloudBrowserOpenFailedNotice(), { wrapper })

    await waitFor(() => expect(request).toHaveBeenCalledWith('cherry_cloud.account.get', undefined))
    await act(async () => {})

    expect(toast.warning).not.toHaveBeenCalled()
  })

  it('gives way to a login panel the user opens afterwards', async () => {
    renderHook(() => useCherryCloudBrowserOpenFailedNotice(), { wrapper })
    await waitFor(() => expect(toast.warning).toHaveBeenCalledOnce())
    const { key } = vi.mocked(toast.warning).mock.calls[0][0] as { key: string }
    expect(toast.closeToast).not.toHaveBeenCalled()

    render(<CherryAccountSignInFallback status={blocked().status} />, { wrapper })

    expect(toast.closeToast).toHaveBeenCalledWith(key)
  })

  it('withdraws the toast once the sign-in is no longer blocked', async () => {
    renderHook(() => useCherryCloudBrowserOpenFailedNotice(), { wrapper })
    await waitFor(() => expect(toast.warning).toHaveBeenCalledOnce())
    const { key } = vi.mocked(toast.warning).mock.calls[0][0] as { key: string }

    act(() => listeners.forEach((listener) => listener(receiptFor({ phase: 'signed-out' }))))

    await waitFor(() => expect(toast.closeToast).toHaveBeenCalledWith(key))
  })
})
