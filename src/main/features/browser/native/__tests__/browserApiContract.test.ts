import { EventEmitter } from 'node:events'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { loggerService } from '@logger'

import {
  detectNativeBrowserCapabilities,
  isContractVersionCompatible,
  reportNativeBrowserApiStatus
} from '../browserApiContract'
import { installDownloadPolicyHandler } from '../nativeDownloadAdapter'
import { getWebContentsSecurityState } from '../nativeSecurityAdapter'

const ORIGINAL_VERSIONS_DESCRIPTOR = Object.getOwnPropertyDescriptor(process, 'versions')

function stubProcessVersions(extra: Record<string, string | undefined>) {
  const base = { ...(ORIGINAL_VERSIONS_DESCRIPTOR?.value ?? process.versions) }
  delete (base as Record<string, string | undefined>)['cherry-browser-api']
  Object.defineProperty(process, 'versions', {
    value: { ...base, ...extra },
    configurable: true
  })
}

afterEach(() => {
  if (ORIGINAL_VERSIONS_DESCRIPTOR) {
    Object.defineProperty(process, 'versions', ORIGINAL_VERSIONS_DESCRIPTOR)
  }
  vi.restoreAllMocks()
})

describe('browserApiContract', () => {
  it('validates SemVer contract compatibility', () => {
    expect(isContractVersionCompatible('1.0.0', '1.0.0')).toBe(true)
    expect(isContractVersionCompatible('1.2.0', '1.0.0')).toBe(true)
    expect(isContractVersionCompatible('2.0.0', '1.0.0')).toBe(false)
    expect(isContractVersionCompatible(undefined, '1.0.0')).toBe(false)
  })

  it('reports a single diagnostic and degrades cleanly on upstream Electron without fork APIs', () => {
    stubProcessVersions({})
    const ses = new EventEmitter() as unknown as Electron.Session
    const infoSpy = vi.spyOn(loggerService, 'withContext')

    const caps = reportNativeBrowserApiStatus(ses)
    expect(caps.contractVersion).toBeUndefined()
    expect(caps.versionCompatible).toBe(false)
    expect(caps.allPhase1Supported).toBe(false)
    expect(infoSpy).not.toThrow()

    const httpsGuest = {
      isDestroyed: () => false,
      getURL: () => 'https://example.com/path'
    } as unknown as Electron.WebContents
    expect(getWebContentsSecurityState(httpsGuest)).toEqual({
      level: 'secure',
      schemeIsCryptographic: true,
      certStatus: [],
      displayedMixedContent: false,
      ranMixedContent: false,
      maliciousContentStatus: 'none'
    })

    const httpGuest = {
      isDestroyed: () => false,
      getURL: () => 'http://example.com/path'
    } as unknown as Electron.WebContents
    expect(getWebContentsSecurityState(httpGuest).level).toBe('warning')
  })

  it('detects full Phase 1 surface and uses native security/download adapters when fork APIs exist', () => {
    stubProcessVersions({ 'cherry-browser-api': '1.0.0' })
    const ses = Object.assign(new EventEmitter(), {
      setNavigationSafetyHandler: vi.fn(),
      setDownloadPolicyHandler: vi.fn(),
      downloads: { getAll: vi.fn(() => []), getByGuid: vi.fn(() => null) }
    }) as unknown as Electron.Session

    const nativeState = {
      level: 'dangerous' as const,
      schemeIsCryptographic: true,
      certStatus: ['date-invalid' as const],
      displayedMixedContent: false,
      ranMixedContent: false,
      maliciousContentStatus: 'phishing' as const
    }
    const wc = {
      isDestroyed: () => false,
      getURL: () => 'https://phishing.example.com',
      getSecurityState: vi.fn(() => nativeState),
      download: vi.fn()
    } as unknown as Electron.WebContents

    const caps = detectNativeBrowserCapabilities(ses, wc)
    expect(caps.allPhase1Supported).toBe(true)
    expect(caps.hasSessionHistory).toBe(false)
    expect(caps.allPhase2Supported).toBe(false)
    expect(getWebContentsSecurityState(wc)).toEqual(nativeState)

    const dispose = installDownloadPolicyHandler(ses, () => ({ action: 'cancel', reason: 'test' }))
    expect(
      (ses as unknown as { setDownloadPolicyHandler: ReturnType<typeof vi.fn> }).setDownloadPolicyHandler
    ).toHaveBeenCalledTimes(1)
    dispose()
    expect(
      (ses as unknown as { setDownloadPolicyHandler: ReturnType<typeof vi.fn> }).setDownloadPolicyHandler
    ).toHaveBeenLastCalledWith(null)
  })

  it('detects full Phase 2 surface when cherry-browser-api >= 1.1.0 and session.history exist', () => {
    stubProcessVersions({ 'cherry-browser-api': '1.1.0' })
    const ses = Object.assign(new EventEmitter(), {
      setNavigationSafetyHandler: vi.fn(),
      setDownloadPolicyHandler: vi.fn(),
      downloads: { getAll: vi.fn(() => []), getByGuid: vi.fn(() => null) },
      history: {
        enable: vi.fn(),
        query: vi.fn(async () => []),
        autocomplete: vi.fn(async () => []),
        getVisits: vi.fn(async () => []),
        addUrl: vi.fn(async () => {}),
        deleteUrl: vi.fn(async () => {}),
        deleteRange: vi.fn(async () => {}),
        deleteAll: vi.fn(async () => {})
      }
    }) as unknown as Electron.Session
    const wc = {
      isDestroyed: () => false,
      getURL: () => 'https://example.com',
      getSecurityState: vi.fn(),
      download: vi.fn()
    } as unknown as Electron.WebContents

    const caps = detectNativeBrowserCapabilities(ses, wc)
    expect(caps.allPhase1Supported).toBe(true)
    expect(caps.hasSessionHistory).toBe(true)
    expect(caps.allPhase2Supported).toBe(true)
    expect(caps.hasExtensionsPhase3).toBe(false)
    expect(caps.allPhase3Supported).toBe(false)
  })

  it('detects full Phase 3 surface when cherry-browser-api >= 1.2.0 and Phase 3 extension APIs exist', () => {
    stubProcessVersions({ 'cherry-browser-api': '1.2.0' })
    const ses = Object.assign(new EventEmitter(), {
      setNavigationSafetyHandler: vi.fn(),
      setDownloadPolicyHandler: vi.fn(),
      downloads: { getAll: vi.fn(() => []), getByGuid: vi.fn(() => null) },
      history: {
        enable: vi.fn(),
        query: vi.fn(async () => []),
        autocomplete: vi.fn(async () => []),
        getVisits: vi.fn(async () => []),
        addUrl: vi.fn(async () => {}),
        deleteUrl: vi.fn(async () => {}),
        deleteRange: vi.fn(async () => {}),
        deleteAll: vi.fn(async () => {})
      },
      extensions: {
        installCrx: vi.fn(),
        setExtensionEnabled: vi.fn(),
        isExtensionEnabled: vi.fn(),
        getPermissions: vi.fn(),
        setBrowserDelegate: vi.fn(),
        registerTab: vi.fn(),
        unregisterTab: vi.fn(),
        getActionState: vi.fn(),
        triggerAction: vi.fn()
      }
    }) as unknown as Electron.Session
    const wc = {
      isDestroyed: () => false,
      getURL: () => 'https://example.com',
      getSecurityState: vi.fn(),
      download: vi.fn()
    } as unknown as Electron.WebContents

    const caps = detectNativeBrowserCapabilities(ses, wc)
    expect(caps.allPhase2Supported).toBe(true)
    expect(caps.hasExtensionsPhase3).toBe(true)
    expect(caps.allPhase3Supported).toBe(true)
    expect(caps.hasSessionPasswords).toBe(false)
    expect(caps.allPhase4Supported).toBe(false)
  })

  it('detects full Phase 4 surface when cherry-browser-api >= 1.3.0 and Phase 4 password APIs exist', () => {
    stubProcessVersions({ 'cherry-browser-api': '1.3.0' })
    const ses = Object.assign(new EventEmitter(), {
      setNavigationSafetyHandler: vi.fn(),
      setDownloadPolicyHandler: vi.fn(),
      downloads: { getAll: vi.fn(() => []), getByGuid: vi.fn(() => null) },
      history: {
        enable: vi.fn(),
        query: vi.fn(async () => []),
        autocomplete: vi.fn(async () => []),
        getVisits: vi.fn(async () => []),
        addUrl: vi.fn(async () => {}),
        deleteUrl: vi.fn(async () => {}),
        deleteRange: vi.fn(async () => {}),
        deleteAll: vi.fn(async () => {})
      },
      extensions: {
        installCrx: vi.fn(),
        setExtensionEnabled: vi.fn(),
        isExtensionEnabled: vi.fn(),
        getPermissions: vi.fn(),
        setBrowserDelegate: vi.fn(),
        registerTab: vi.fn(),
        unregisterTab: vi.fn(),
        getActionState: vi.fn(),
        triggerAction: vi.fn()
      },
      passwords: {
        enable: vi.fn(),
        listSummaries: vi.fn(async () => []),
        getSecret: vi.fn(async () => null),
        save: vi.fn(async () => ({})),
        remove: vi.fn(async () => {}),
        importEntries: vi.fn(async () => ({ imported: 0, skipped: 0 })),
        generatePassword: vi.fn(() => 'Secret!123456')
      }
    }) as unknown as Electron.Session
    const wc = {
      isDestroyed: () => false,
      getURL: () => 'https://example.com',
      getSecurityState: vi.fn(),
      download: vi.fn(),
      fillSavedCredential: vi.fn()
    } as unknown as Electron.WebContents

    const caps = detectNativeBrowserCapabilities(ses, wc)
    expect(caps.allPhase3Supported).toBe(true)
    expect(caps.hasSessionPasswords).toBe(true)
    expect(caps.hasFillSavedCredential).toBe(true)
    expect(caps.allPhase4Supported).toBe(true)

    delete (ses.extensions as unknown as Record<string, unknown>).getPermissions
    expect(detectNativeBrowserCapabilities(ses, wc).allPhase3Supported).toBe(false)
  })
})
