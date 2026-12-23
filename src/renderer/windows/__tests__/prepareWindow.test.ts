import { fireEvent, render, screen } from '@testing-library/react'
import { createElement } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { preferenceService } from '@data/PreferenceService'
import { appEditionService } from '@renderer/services/AppEditionService'

import { prepareWindow } from '../prepareWindow'

const { initI18nMock } = vi.hoisted(() => ({ initI18nMock: vi.fn(async () => {}) }))
vi.mock('@renderer/i18n/resolver', () => ({ initI18n: initI18nMock }))

const { exposeControlSurfaceMock } = vi.hoisted(() => ({ exposeControlSurfaceMock: vi.fn() }))
vi.mock('@data/utils/dataApiDevtools', () => ({ DataApiDevtools: { exposeControlSurface: exposeControlSurfaceMock } }))

const { initSentryMock } = vi.hoisted(() => ({ initSentryMock: vi.fn() }))
vi.mock('@renderer/services/sentry', () => ({ initSentry: initSentryMock }))

describe('prepareWindow', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it("renders a light window before main's edition arrives, then links its download page to that edition", async () => {
    vi.resetModules()
    const { prepareWindow: prepareFreshWindow } = await import('../prepareWindow')
    const { appEditionService: freshEditionService } = await import('@renderer/services/AppEditionService')
    const { ErrorUpdateBanner } = await import('@renderer/components/ErrorDetailModal/ErrorUpdateBanner')
    let replyWithSnapshot!: (result: { ok: true; data: 'cn' }) => void
    vi.mocked(window.api.ipcApi.request).mockImplementationOnce(
      () => new Promise((resolve) => (replyWithSnapshot = resolve))
    )

    // Same options shape as the quick assistant and selection entry points: no `appEdition`.
    await prepareFreshWindow({ preference: ['app.language'] })
    replyWithSnapshot?.({ ok: true, data: 'cn' })
    await vi.waitFor(() => expect(freshEditionService.getEdition()).toBe('cn'))
    render(
      createElement(ErrorUpdateBanner, {
        appUpdateState: {
          info: null,
          checking: false,
          downloading: false,
          downloaded: false,
          downloadProgress: 0,
          available: false,
          ignore: false,
          lastErrorKey: 'settings.about.updateError'
        },
        noticeKey: 'settings.about.updateError',
        onRetry: vi.fn(),
        availableVersion: null,
        onUpdate: vi.fn()
      })
    )
    fireEvent.click(screen.getByRole('button', { name: 'error.update_banner.open_releases' }))

    expect(window.api.ipcApi.request).toHaveBeenCalledWith(
      'system.shell.open_external_website',
      'https://cherryai.com.cn/download'
    )
  })

  it('starts with the default edition when the snapshot is unavailable and still receives updates', async () => {
    vi.resetModules()
    const { prepareWindow: prepareFreshWindow } = await import('../prepareWindow')
    const { appEditionService: freshEditionService } = await import('@renderer/services/AppEditionService')
    vi.mocked(window.api.ipcApi.request).mockRejectedValueOnce(new Error('Unknown IpcApi route: app.edition.get'))

    await prepareFreshWindow({ preference: 'all', appEdition: true })
    expect(freshEditionService.getEdition()).toBe('global')

    const onRegionChanged = vi
      .mocked(window.api.ipcApi.on)
      .mock.calls.find(([event]) => event === 'app.edition_changed')?.[1]
    onRegionChanged?.('cn')
    expect(freshEditionService.getEdition()).toBe('cn')
  })

  it('uses the latest main-process region when it changes during renderer startup', async () => {
    let replyWithSnapshot!: (result: { ok: true; data: 'global' }) => void
    vi.mocked(window.api.ipcApi.request).mockImplementationOnce(
      () => new Promise((resolve) => (replyWithSnapshot = resolve))
    )

    const pending = prepareWindow({ preference: 'all', appEdition: true })
    const onRegionChanged = vi
      .mocked(window.api.ipcApi.on)
      .mock.calls.find(([event]) => event === 'app.edition_changed')?.[1]
    expect(onRegionChanged).toBeDefined()
    onRegionChanged?.('cn')
    replyWithSnapshot({ ok: true, data: 'global' })
    await pending

    expect(appEditionService.getEdition()).toBe('cn')
  })

  it("warms the full preference cache and initializes i18n for preference: 'all'", async () => {
    await prepareWindow({ preference: 'all' })

    expect(preferenceService.preloadAll).toHaveBeenCalledTimes(1)
    expect(preferenceService.preload).not.toHaveBeenCalled()
    expect(initI18nMock).toHaveBeenCalledTimes(1)
  })

  it('preloads exactly the given keys for a key-list preference', async () => {
    await prepareWindow({ preference: ['ui.theme_mode', 'app.language'] })

    expect(preferenceService.preload).toHaveBeenCalledExactlyOnceWith(['ui.theme_mode', 'app.language'])
    expect(preferenceService.preloadAll).not.toHaveBeenCalled()
    expect(initI18nMock).toHaveBeenCalledTimes(1)
  })

  it('exposes the DataApi DevTools control surface synchronously, before any awaited warm-up', () => {
    const pending = prepareWindow({ preference: 'all' })

    expect(exposeControlSurfaceMock).toHaveBeenCalledTimes(1)
    return pending
  })

  it('arms renderer error capture before anything that can throw runs', () => {
    const pending = prepareWindow({ preference: 'all' })

    expect(initSentryMock).toHaveBeenCalledTimes(1)
    expect(initSentryMock.mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(preferenceService.preloadAll).mock.invocationCallOrder[0]
    )
    return pending
  })

  it('resolves only after both i18n and the preference warm-up complete', async () => {
    let resolveI18n!: () => void
    let resolvePreload!: () => void
    initI18nMock.mockImplementationOnce(() => new Promise<void>((resolve) => (resolveI18n = resolve)))
    vi.mocked(preferenceService.preloadAll).mockImplementationOnce(
      () => new Promise<void>((resolve) => (resolvePreload = resolve))
    )

    let settled = false
    const pending = prepareWindow({ preference: 'all' }).then(() => (settled = true))

    await Promise.resolve()
    expect(settled).toBe(false)

    resolveI18n()
    await Promise.resolve()
    expect(settled).toBe(false)

    resolvePreload()
    await pending
    expect(settled).toBe(true)
  })
})
