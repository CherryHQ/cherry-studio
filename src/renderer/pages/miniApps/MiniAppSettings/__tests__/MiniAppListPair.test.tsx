// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type React from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type * as AppErrorDetailService from '@renderer/services/AppErrorDetailService'
import { toast } from '@renderer/services/toast'
import { DataApiErrorFactory } from '@shared/data/api/errors'
import type { MiniApp } from '@shared/data/types/miniApp'

import MiniAppListPair from '../MiniAppListPair'
import { useMiniAppVisibility } from '../useMiniAppVisibility'

const mocks = vi.hoisted(() => ({
  setAppStatusBulk: vi.fn(),
  openAppErrorDetail: vi.fn()
}))

const stubApp = (appId: string, status: MiniApp['status'] = 'enabled'): MiniApp => ({
  kind: 'site',
  appId,
  name: appId,
  url: `https://${appId}.example.com`,
  presetMiniAppId: appId,
  status,
  orderKey: 'a0'
})

vi.mock('@renderer/hooks/useMiniApps', () => ({
  useMiniApps: () => ({
    miniApps: [stubApp('a')],
    disabled: [stubApp('c', 'disabled')],
    updateAppStatus: vi.fn(),
    setAppStatusBulk: mocks.setAppStatusBulk,
    reorderMiniAppsByStatus: vi.fn()
  })
}))
vi.mock('@renderer/services/AppErrorDetailService', async (importOriginal) => ({
  ...(await importOriginal<typeof AppErrorDetailService>()),
  appErrorDetailService: { openAppErrorDetail: mocks.openAppErrorDetail }
}))
vi.mock('@cherrystudio/ui', async () => await vi.importActual('@cherrystudio/ui'))
vi.mock('../MiniAppListColumn', () => ({ default: () => null }))
vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => {} },
  useTranslation: () => ({ t: (key: string) => key })
}))

const Panel: React.FC = () => <MiniAppListPair {...useMiniAppVisibility(true)} />

afterEach(cleanup)

describe('MiniAppListPair', () => {
  it('shows a failed bulk change inside the open panel with a keyboard-reachable Details', async () => {
    mocks.setAppStatusBulk.mockRejectedValueOnce(
      Object.assign(
        DataApiErrorFactory.invalidOperation('setAppStatusBulk: 1 of 2 updates failed', '1 of 2 updates failed'),
        { cause: DataApiErrorFactory.internal(new Error('database is locked')) }
      )
    )
    render(<Panel />)

    await act(async () => fireEvent.click(screen.getByRole('button', { name: /common\.swap/ })))

    const notice = await screen.findByRole('alert')
    expect(notice).toHaveTextContent('miniApps.update_partial_failure_generic')
    expect(notice).toHaveTextContent('1 of 2 updates failed')
    expect(notice).not.toHaveTextContent('database is locked')
    expect(toast.error).not.toHaveBeenCalled()
    const detail = screen.getByRole('button', { name: /common\.detail/ })
    detail.focus()
    expect(detail).toHaveFocus()
    fireEvent.click(detail)
    await waitFor(() => expect(mocks.openAppErrorDetail).toHaveBeenCalledTimes(1))
    expect(mocks.openAppErrorDetail.mock.calls[0][0].context).toMatchObject({
      message: expect.stringMatching(/database is locked/),
      operation: 'miniapp.update_status_bulk',
      source: 'miniapp'
    })
  })
})
