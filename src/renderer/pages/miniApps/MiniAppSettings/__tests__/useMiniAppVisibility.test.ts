import { resetToastMocks } from '@test-mocks/renderer/toast'
import { act, renderHook, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import i18n from '@renderer/i18n/resolver'
import { toast } from '@renderer/services/toast'
import { DataApiErrorFactory } from '@shared/data/api/errors'
import type { MiniApp } from '@shared/data/types/miniApp'

import { useMiniAppVisibility } from '../useMiniAppVisibility'

const stubApp = (id: string): MiniApp => ({
  kind: 'site',
  appId: id,
  name: id,
  url: `https://${id}.example.com`,
  presetMiniAppId: id,
  status: 'enabled',
  orderKey: 'a0'
})

const mocks = vi.hoisted(() => ({
  miniApps: [] as MiniApp[],
  disabled: [] as MiniApp[],
  updateAppStatus: vi.fn().mockResolvedValue(undefined),
  setAppStatusBulk: vi.fn().mockResolvedValue(undefined),
  reorderMiniAppsByStatus: vi.fn().mockResolvedValue(undefined)
}))

vi.mock('@renderer/hooks/useMiniApps', () => ({
  useMiniApps: () => ({
    miniApps: mocks.miniApps,
    disabled: mocks.disabled,
    updateAppStatus: mocks.updateAppStatus,
    setAppStatusBulk: mocks.setAppStatusBulk,
    reorderMiniAppsByStatus: mocks.reorderMiniAppsByStatus
  })
}))

describe('useMiniAppVisibility', () => {
  beforeEach(() => {
    mocks.miniApps = [stubApp('a'), stubApp('b')]
    mocks.disabled = [stubApp('c')]
    mocks.updateAppStatus.mockClear()
    mocks.setAppStatusBulk.mockClear()
    mocks.reorderMiniAppsByStatus.mockClear()
    resetToastMocks()
  })

  it('hide updates only the named row so region-hidden apps cannot drift', () => {
    const { result } = renderHook(() => useMiniAppVisibility(true))
    act(() => result.current.hide(mocks.miniApps[0]))

    expect(result.current.visible.map((a) => a.appId)).toEqual(['b'])
    expect(result.current.hidden.map((a) => a.appId)).toEqual(['c', 'a'])
    expect(mocks.updateAppStatus).toHaveBeenCalledTimes(1)
    expect(mocks.updateAppStatus).toHaveBeenCalledWith('a', 'disabled')
    // Critical: command-style API never references unrelated rows, so no
    // bulk call is issued and no other row's status can drift.
    expect(mocks.setAppStatusBulk).not.toHaveBeenCalled()
  })

  it('reports a visibility mutation that fails after the panel closed through the toast', async () => {
    mocks.updateAppStatus.mockRejectedValueOnce(new Error('hide failed'))
    const { result } = renderHook(() => useMiniAppVisibility(false))

    act(() => result.current.hide(mocks.miniApps[0]))

    await waitFor(() => {
      expect(toast.error).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            errorContext: expect.objectContaining({
              message: 'Internal error: hide failed',
              operation: 'miniapp.update_status',
              source: 'miniapp'
            })
          }),
          title: i18n.t('miniApp.hide_failed')
        })
      )
    })
    expect(mocks.updateAppStatus).toHaveBeenCalledWith('a', 'disabled')
  })

  it('toasts why a rejected visibility change failed once the panel closed', async () => {
    mocks.updateAppStatus.mockRejectedValueOnce(DataApiErrorFactory.notFound('MiniApp', 'a'))
    const { result } = renderHook(() => useMiniAppVisibility(false))

    act(() => result.current.hide(mocks.miniApps[0]))

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith({
        title: i18n.t('miniApp.hide_failed'),
        description: "MiniApp with id 'a' not found",
        data: { suppressDetail: true }
      })
    )
  })

  it('keeps toast Details when a bulk change fails on a server fault after the panel closed', async () => {
    const bulk = Object.assign(DataApiErrorFactory.invalidOperation('setAppStatusBulk: 1 of 2 updates failed'), {
      cause: DataApiErrorFactory.internal(new Error('database is locked'))
    })
    mocks.setAppStatusBulk.mockRejectedValueOnce(bulk)
    const { result } = renderHook(() => useMiniAppVisibility(false))

    act(() => result.current.swap())

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        expect.objectContaining({
          title: i18n.t('miniApps.update_partial_failure_generic'),
          data: expect.objectContaining({
            errorContext: expect.objectContaining({
              message: expect.stringMatching(/database is locked/),
              operation: 'miniapp.update_status_bulk'
            })
          })
        })
      )
    )
  })

  it('toasts a bulk change refused for every row without a fault report once the panel closed', async () => {
    const bulk = Object.assign(DataApiErrorFactory.invalidOperation('setAppStatusBulk: 1 of 1 updates failed'), {
      cause: DataApiErrorFactory.notFound('MiniApp', 'c')
    })
    mocks.setAppStatusBulk.mockRejectedValueOnce(bulk)
    const { result } = renderHook(() => useMiniAppVisibility(false))

    act(() => result.current.reset())

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        expect.objectContaining({
          title: i18n.t('miniApps.update_partial_failure_generic'),
          data: { suppressDetail: true }
        })
      )
    )
  })

  // The panel is modal, so a window toast and its Details would be out of keyboard reach.
  it('keeps a bulk failure inside the open panel with its partial-update count and clears it on close', async () => {
    const bulk = Object.assign(
      DataApiErrorFactory.invalidOperation('setAppStatusBulk: 1 of 2 updates failed', '1 of 2 updates failed'),
      { cause: DataApiErrorFactory.internal(new Error('database is locked')) }
    )
    mocks.setAppStatusBulk.mockRejectedValueOnce(bulk)
    const { result, rerender } = renderHook(({ open }) => useMiniAppVisibility(open), { initialProps: { open: true } })

    act(() => result.current.swap())

    await waitFor(() =>
      expect(result.current.failure).toMatchObject({
        title: i18n.t('miniApps.update_partial_failure_generic'),
        info: '1 of 2 updates failed',
        error: bulk,
        operation: 'miniapp.update_status_bulk'
      })
    )
    expect(toast.error).not.toHaveBeenCalled()
    rerender({ open: false })
    expect(result.current.failure).toBeNull()
  })

  it('clears the previous failure when the user repeats the change successfully', async () => {
    const app = stubApp('a')
    mocks.miniApps = [app]
    mocks.updateAppStatus.mockRejectedValueOnce(new Error('disk full')).mockResolvedValueOnce(undefined)
    const { result } = renderHook(() => useMiniAppVisibility(true))

    act(() => result.current.hide(app))
    await waitFor(() => expect(result.current.failure).not.toBeNull())
    act(() => result.current.hide(app))

    expect(result.current.failure).toBeNull()
    await act(async () => {})
    expect(result.current.failure).toBeNull()
  })

  it('reports a change that fails after the page unmounts with the panel open through the toast', async () => {
    const app = stubApp('a')
    mocks.miniApps = [app]
    let fail: (error: Error) => void = () => undefined
    mocks.updateAppStatus.mockReturnValueOnce(
      new Promise((_, reject) => {
        fail = reject
      })
    )
    const { result, unmount } = renderHook(() => useMiniAppVisibility(true))
    act(() => result.current.hide(app))
    unmount()

    fail(new Error('disk full'))

    await waitFor(() => expect(toast.error).toHaveBeenCalledOnce())
  })

  it('show flips a single row to enabled via updateAppStatus', () => {
    const { result } = renderHook(() => useMiniAppVisibility(true))
    act(() => result.current.show(mocks.disabled[0]))

    expect(result.current.visible.map((a) => a.appId)).toEqual(['a', 'b', 'c'])
    expect(result.current.hidden).toEqual([])
    expect(mocks.updateAppStatus).toHaveBeenCalledWith('c', 'enabled')
  })

  it('swap explicitly names every row in the move and keeps pinned rows visible', () => {
    // visible includes a pinned row that must stay in the visible column AND
    // must not appear in the bulk update.
    const pinnedApp = { ...stubApp('p'), status: 'pinned' as const }
    mocks.miniApps = [stubApp('a'), pinnedApp]
    mocks.disabled = [stubApp('c')]

    const { result } = renderHook(() => useMiniAppVisibility(true))
    act(() => result.current.swap())

    // Pinned 'p' stays visible; only the enabled row 'a' actually moves.
    // Pinned must come at the head of the new visible list so the order
    // matches the post-revalidate `miniApps` (pinned has a small orderKey,
    // formerly-hidden gets a tail orderKey on the status flip). Otherwise
    // pinned briefly appears at the bottom for one render before snapping
    // to the top.
    expect(result.current.visible.map((a) => a.appId)).toEqual(['p', 'c'])
    expect(result.current.hidden.map((a) => a.appId)).toEqual(['a'])

    expect(mocks.setAppStatusBulk).toHaveBeenCalledTimes(1)
    const updates = mocks.setAppStatusBulk.mock.calls[0][0] as Array<{ appId: string; status: string }>
    expect(updates).toContainEqual({ appId: 'a', status: 'disabled' })
    expect(updates).toContainEqual({ appId: 'c', status: 'enabled' })
    expect(updates.find((u) => u.appId === 'p')).toBeUndefined()
  })

  it('reset only promotes hidden rows; does not touch visible or pinned rows', () => {
    const { result } = renderHook(() => useMiniAppVisibility(true))
    act(() => result.current.reset())

    expect(result.current.hidden).toEqual([])
    expect(mocks.setAppStatusBulk).toHaveBeenCalledTimes(1)
    const updates = mocks.setAppStatusBulk.mock.calls[0][0] as Array<{ appId: string; status: string }>
    expect(updates).toEqual([{ appId: 'c', status: 'enabled' }])
  })

  it('reorderVisible reorders within the combined visible list', () => {
    mocks.miniApps = [stubApp('a'), { ...stubApp('p'), status: 'pinned' }, stubApp('b')]

    const { result } = renderHook(() => useMiniAppVisibility(true))
    act(() => result.current.reorderVisible(0, 1))
    expect(result.current.visible.map((a) => a.appId)).toEqual(['p', 'a', 'b'])
    expect(mocks.reorderMiniAppsByStatus).toHaveBeenCalledWith('visible', result.current.visible)
  })

  it('reorderVisible is a no-op when oldIndex === newIndex', () => {
    const { result } = renderHook(() => useMiniAppVisibility(true))
    act(() => result.current.reorderVisible(0, 0))
    expect(mocks.reorderMiniAppsByStatus).not.toHaveBeenCalled()
  })

  it('resyncs local row status when upstream flips status without changing membership', () => {
    // Reproducer for the "right-click → Add to Launchpad while panel open"
    // scenario: id sequence stays identical, but row 'a' flips enabled →
    // pinned. The old id-only comparator skipped resync, leaving a stale
    // `status='enabled'` locally — then `swap` filtered 'a' as movingToHidden
    // and dragged the now-pinned row into the hidden column.
    mocks.miniApps = [stubApp('a'), stubApp('b')]
    mocks.disabled = []

    const { result, rerender } = renderHook(() => useMiniAppVisibility(true))
    expect(result.current.visible.find((x) => x.appId === 'a')?.status).toBe('enabled')

    // Simulate upstream PATCH landing: status flip but same membership/order.
    mocks.miniApps = [{ ...stubApp('a'), status: 'pinned' }, stubApp('b')]
    rerender()

    expect(result.current.visible.find((x) => x.appId === 'a')?.status).toBe('pinned')

    // Now swap must keep 'a' visible (it's pinned), only 'b' (enabled) moves.
    act(() => result.current.swap())
    expect(result.current.visible.map((x) => x.appId)).toContain('a')
    expect(result.current.hidden.map((x) => x.appId)).not.toContain('a')
  })
})
