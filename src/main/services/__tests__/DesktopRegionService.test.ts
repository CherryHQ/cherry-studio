import { setupTestDatabase } from '@test-helpers/db'
import { inArray } from 'drizzle-orm'
import { app, net } from 'electron'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { appStateTable } from '@data/db/schemas/appState'
import { cherryAccountCredentialStore } from '@main/services/cherryCloud/CherryAccountCredentialStore'

import { DesktopRegionService, desktopRegionService, inferDesktopEdition } from '../DesktopRegionService'

const registeredDownloadPage = vi.hoisted(() => ({ resolve: undefined as (() => string) | undefined }))
vi.mock('@main/core/preboot/nativeErrorDialog', () => ({
  setDownloadPageResolver: (resolve: () => string) => {
    registeredDownloadPage.resolve = resolve
  }
}))

const oldRegionKeys = ['app:region', 'desktop:region', 'desktop.region']

describe('DesktopRegionService', () => {
  const db = setupTestDatabase()

  beforeEach(() => {
    vi.spyOn(cherryAccountCredentialStore, 'get').mockReturnValue(null)
    const localeOptions = new Intl.DateTimeFormat().resolvedOptions()
    vi.spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions').mockReturnValue({
      ...localeOptions,
      timeZone: 'Etc/UTC'
    })
    vi.spyOn(app, 'getLocaleCountryCode').mockReturnValue('US')
    db.db.delete(appStateTable).where(inArray(appStateTable.key, oldRegionKeys)).run()
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
  })

  it.each([
    ['Asia/Shanghai', 'US', 'en-US', 'cn'],
    ['Etc/UTC', 'CN', 'en-US', 'cn'],
    ['Etc/UTC', '', 'zh-Hans-CN', 'cn'],
    ['Etc/UTC', '', 'zh-Hans', 'global']
  ])('infers region from %s, %s and %s', (zone, country, language, expected) => {
    expect(inferDesktopEdition(zone, country, language)).toBe(expected)
  })

  it.each(oldRegionKeys)('starts signed out from system settings and leaves the old %s row untouched', async (key) => {
    const value = { region: 'cn', source: 'server' }
    const oldRow = db.db.insert(appStateTable).values({ key, value }).returning().get()
    const fetch = vi.spyOn(net, 'fetch')
    const service = new DesktopRegionService()

    expect(service.getEdition()).toBe('global')
    expect(fetch).not.toHaveBeenCalled()
    expect(db.db.select().from(appStateTable).where(inArray(appStateTable.key, oldRegionKeys)).all()).toEqual([oldRow])
  })

  it.each([
    ['valid', 60_000, '', 'cn'],
    ['expired', -60_000, '', 'global'],
    ['rejected by a Cloud origin override', 60_000, 'https://cloud.example.test', 'global']
  ])(
    'resolves the startup region with a CN session that is %s',
    async (_status, remainingMs, configuredOrigin, edition) => {
      vi.stubEnv('MAIN_VITE_CHERRY_CLOUD_API_ORIGIN', configuredOrigin)
      vi.mocked(cherryAccountCredentialStore.get).mockReturnValue({
        version: 1,
        devicePublicKey: 'public-key',
        devicePrivateKey: 'private-key',
        session: {
          apiOrigin: 'https://cloud.cherryai.com.cn',
          accountId: 'account',
          sessionId: 'session',
          refreshToken: 'token',
          sessionExpiresAt: Date.now() + remainingMs,
          deviceId: 'device',
          displayName: null
        }
      })
      const fetch = vi.spyOn(net, 'fetch')
      const service = new DesktopRegionService()

      expect(service.getEdition()).toBe(edition)
      expect(fetch).not.toHaveBeenCalled()
    }
  )

  it.each([true, false])('hands off one startup read with credentials present: %s', async (hasCredentials) => {
    const initial = hasCredentials
      ? { version: 1 as const, devicePublicKey: 'public-key', devicePrivateKey: 'private-key', session: null }
      : null
    const updated = {
      version: 1 as const,
      devicePublicKey: 'new-public-key',
      devicePrivateKey: 'new-private-key',
      session: null
    }
    const get = vi.mocked(cherryAccountCredentialStore.get)
    get.mockReturnValueOnce(initial).mockReturnValue(updated)
    const service = new DesktopRegionService()

    expect(service.takeStartupCredentials()).toBe(initial)
    expect(get).toHaveBeenCalledTimes(1)

    expect(service.takeStartupCredentials()).toBe(updated)
    expect(get).toHaveBeenCalledTimes(2)
  })

  // Native support dialogs in core/preboot cannot import this service; they rely on this registration.
  it.each([
    ['cn', 'https://cherryai.com.cn/download'],
    ['global', 'https://cherryai.com/download']
  ] as const)('registers the %s download page for native support dialogs', (edition, url) => {
    vi.spyOn(desktopRegionService, 'getEdition').mockReturnValue(edition)

    expect(registeredDownloadPage.resolve?.()).toBe(url)
  })
})
