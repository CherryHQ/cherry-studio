import { EventEmitter } from 'node:events'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { dialog } from 'electron'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'

import { BrowserExtensionManager } from '../BrowserExtensionManager'

function createMockExtensionSession(initialExtensions: Electron.Extension[] = []) {
  const extMap = new Map<string, Electron.Extension>(initialExtensions.map((ext) => [ext.id, ext]))
  const enabledMap = new Map<string, boolean>(initialExtensions.map((ext) => [ext.id, true]))
  const actionStateMap = new Map<string, Record<string, unknown>>()
  let activeDelegate: Record<string, (...args: unknown[]) => unknown> | null = null
  const registeredTabs = new Map<Electron.WebContents, Record<string, unknown>>()

  const extensionsEmitter = Object.assign(new EventEmitter(), {
    loadExtension: vi.fn(async (dirPath: string) => {
      const id = `ext-${extMap.size + 1}`
      const ext: Electron.Extension = {
        id,
        dynamicId: id,
        name: `Ext ${id}`,
        version: '1.0.0',
        path: dirPath,
        url: `chrome-extension://${id}/`,
        manifest: {}
      }
      extMap.set(id, ext)
      enabledMap.set(id, true)
      extensionsEmitter.emit('extension-loaded', ext)
      return ext
    }),
    installCrx: vi.fn(async (crxPath: string) => {
      const id = `crx-${extMap.size + 1}`
      const ext: Electron.Extension = {
        id,
        dynamicId: id,
        name: 'CRX Ext',
        version: '2.0.0',
        path: crxPath,
        url: `chrome-extension://${id}/`,
        manifest: {}
      }
      extMap.set(id, ext)
      enabledMap.set(id, true)
      extensionsEmitter.emit('extension-loaded', ext)
      return ext
    }),
    removeExtension: vi.fn((id: string) => {
      const ext = extMap.get(id)
      extMap.delete(id)
      enabledMap.delete(id)
      if (ext) extensionsEmitter.emit('extension-unloaded', ext)
    }),
    getExtension: vi.fn((id: string) => extMap.get(id) ?? null),
    getAllExtensions: vi.fn(() => [...extMap.values()]),
    setExtensionEnabled: vi.fn(async (id: string, enabled: boolean) => {
      if (extMap.has(id)) enabledMap.set(id, enabled)
    }),
    isExtensionEnabled: vi.fn((id: string) => enabledMap.get(id) ?? false),
    getPermissions: vi.fn(() => ({ apis: ['tabs', 'storage'], hosts: ['https://*/*'] })),
    setBrowserDelegate: vi.fn((delegate: Record<string, (...args: unknown[]) => unknown> | null) => {
      activeDelegate = delegate
    }),
    registerTab: vi.fn((wc: Electron.WebContents, meta: Record<string, unknown>) => {
      registeredTabs.set(wc, meta)
    }),
    unregisterTab: vi.fn((wc: Electron.WebContents) => {
      registeredTabs.delete(wc)
    }),
    getActionState: vi.fn((id: string) => ({
      title: extMap.get(id)?.name ?? '',
      badgeText: '',
      badgeBgColor: '',
      badgeTextColor: '',
      enabled: enabledMap.get(id) ?? false,
      popupUrl: `chrome-extension://${id}/popup.html`,
      ...actionStateMap.get(id)
    })),
    triggerAction: vi.fn(async (id: string) => ({
      popupUrl: `chrome-extension://${id}/popup.html`
    }))
  })

  const ses = { extensions: extensionsEmitter } as unknown as Electron.Session

  return {
    ses,
    extensionsEmitter,
    registeredTabs,
    getDelegate: () => activeDelegate
  }
}

function createMockGuest(id: number, ses: Electron.Session, url: string) {
  return {
    id,
    session: ses,
    isDestroyed: () => false,
    getURL: () => url
  } as unknown as Electron.WebContents
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('BrowserExtensionManager', () => {
  it('enforces partition isolation, skips chrome-extension popups, and validates popup URLs', async () => {
    const tempRoot = mkdtempSync(path.join(os.tmpdir(), 'cherry-ext-iso-'))
    const manifestFile = path.join(tempRoot, 'extensions.json')
    const crxDir = path.join(tempRoot, 'crx')
    const getPathSpy = vi.spyOn(application, 'getPath').mockImplementation((key: string) => {
      if (key === 'feature.browser.extensions_manifest_file') return manifestFile
      if (key === 'feature.browser.extensions_crx') return crxDir
      throw new Error(`Unexpected application.getPath(${key})`)
    })

    try {
      const manager = new BrowserExtensionManager()
      const { ses, registeredTabs, getDelegate } = createMockExtensionSession()
      const otherSes = createMockExtensionSession().ses
      const openTab = vi.fn(async () => 205)

      const release = manager.attachSession(ses, { openTab })
      const summary = await manager.installUnpacked('/tmp/ext-1')

      expect(await getDelegate()?.createTab({ active: false })).toBe(205)
      expect(openTab).toHaveBeenCalledWith({ url: 'about:blank', active: false })
      expect(
        await getDelegate()?.createTab({ url: `chrome-extension://${summary.id}/options.html`, active: true })
      ).toBe(205)
      expect(openTab).toHaveBeenCalledWith({ url: `chrome-extension://${summary.id}/options.html`, active: true })
      expect(await getDelegate()?.createTab({ url: 'chrome-extension://unknown-id/options.html' })).toBe(-1)
      expect(await getDelegate()?.createTab({ url: 'javascript:alert(1)' })).toBe(-1)

      const regularGuest = createMockGuest(101, ses, 'https://example.com')
      const popupGuest = createMockGuest(102, ses, `chrome-extension://${summary.id}/popup.html`)
      const otherSessionGuest = createMockGuest(103, otherSes, 'https://other.com')

      manager.registerGuestTab(regularGuest)
      manager.registerGuestTab(popupGuest)
      manager.registerGuestTab(otherSessionGuest)

      expect(registeredTabs.has(regularGuest)).toBe(true)
      expect(registeredTabs.has(popupGuest)).toBe(false)
      expect(registeredTabs.has(otherSessionGuest)).toBe(false)

      expect(manager.isAllowedExtensionPopupUrl(`chrome-extension://${summary.id}/popup.html`)).toBe(true)
      expect(manager.isAllowedExtensionPopupUrl('chrome-extension://unknown-id/popup.html')).toBe(false)
      expect(manager.isAllowedExtensionPopupUrl('https://example.com')).toBe(false)

      await manager.setEnabled(summary.id, false)
      expect(manager.isAllowedExtensionPopupUrl(`chrome-extension://${summary.id}/popup.html`)).toBe(false)
      expect(await getDelegate()?.createTab({ url: `chrome-extension://${summary.id}/options.html` })).toBe(-1)

      // Destroyed guest WebContents must not be passed to native unregisterTab (gin converter rejects dead objects).
      const unregisterTabSpy = (ses.extensions as unknown as { unregisterTab: ReturnType<typeof vi.fn> }).unregisterTab
      const destroyedGuest = {
        id: 104,
        session: ses,
        isDestroyed: () => true,
        getURL: () => 'https://example.com'
      } as unknown as Electron.WebContents
      manager.unregisterGuestTab(destroyedGuest)
      expect(unregisterTabSpy).not.toHaveBeenCalled()

      release()
    } finally {
      getPathSpy.mockRestore()
      rmSync(tempRoot, { recursive: true, force: true })
    }
  })

  it('installs CRX, notifies subscribers on delegate updates, and restores pre-clean enabled states', async () => {
    const tempRoot = mkdtempSync(path.join(os.tmpdir(), 'cherry-ext-clean-'))
    const manifestFile = path.join(tempRoot, 'extensions.json')
    const crxDir = path.join(tempRoot, 'crx')
    const sourceCrx = path.join(tempRoot, 'ext-b.crx')
    writeFileSync(sourceCrx, 'crx-bytes')
    const getPathSpy = vi.spyOn(application, 'getPath').mockImplementation((key: string) => {
      if (key === 'feature.browser.extensions_manifest_file') return manifestFile
      if (key === 'feature.browser.extensions_crx') return crxDir
      throw new Error(`Unexpected application.getPath(${key})`)
    })

    try {
      const manager = new BrowserExtensionManager()
      const { ses, getDelegate } = createMockExtensionSession()
      const listener = vi.fn()
      const openTab = vi.fn()

      const release = manager.attachSession(ses, { openTab })
      const unsub = manager.subscribe(listener)

      const unpacked = await manager.installUnpacked('/tmp/ext-a')
      const crx = await manager.installCrx(sourceCrx)
      await manager.setEnabled(crx.id, false)

      // Clean mode temporarily disables only extensions that were enabled before entering clean mode.
      await expect(manager.setCleanMode(true)).resolves.toEqual({ cleanMode: true })
      expect(manager.list().cleanMode).toBe(true)
      expect(manager.list().extensions.every((item) => !item.enabled)).toBe(true)

      await expect(manager.setCleanMode(false)).resolves.toEqual({ cleanMode: false })
      const afterClean = manager.list().extensions
      expect(afterClean.find((item) => item.id === unpacked.id)?.enabled).toBe(true)
      expect(afterClean.find((item) => item.id === crx.id)?.enabled).toBe(false)

      // Delegate sanitizes safe HTTPS URLs, forwards active flag, and blocks unsafe schemes.
      await getDelegate()?.createTab({ url: 'https://docs.example.com/guide', active: false })
      expect(openTab).toHaveBeenCalledWith({ url: 'https://docs.example.com/guide', active: false })
      await getDelegate()?.createTab({ url: 'javascript:alert(1)', active: true })
      expect(openTab).toHaveBeenCalledTimes(1)

      listener.mockClear()
      getDelegate()?.onActionUpdated(unpacked.id, 101, {
        title: 'Ext A',
        badgeText: '3',
        badgeBgColor: '#111111',
        badgeTextColor: '#ffffff',
        enabled: true
      })
      expect(listener).toHaveBeenCalledTimes(1)

      expect(manager.remove(unpacked.id)).toEqual({ removed: true })
      expect(manager.list().extensions.some((item) => item.id === unpacked.id)).toBe(false)

      unsub()
      release()
    } finally {
      getPathSpy.mockRestore()
      rmSync(tempRoot, { recursive: true, force: true })
    }
  })

  it('persists durable atomic manifest and CRX archives, rolls back on failure, and falls back to CRX scan', async () => {
    const tempRoot = mkdtempSync(path.join(os.tmpdir(), 'cherry-ext-test-'))
    const sourceCrx = path.join(tempRoot, 'source.crx')
    const archiveDir = path.join(tempRoot, 'archived')
    const manifestFile = path.join(tempRoot, 'manifest', 'extensions.json')
    writeFileSync(sourceCrx, 'crx-binary')

    let failManifestWrite = false
    const getPathSpy = vi.spyOn(application, 'getPath').mockImplementation((key: string) => {
      if (key === 'feature.browser.extensions_crx') return archiveDir
      if (key === 'feature.browser.extensions_manifest_file') {
        if (failManifestWrite) throw new Error('disk full')
        return manifestFile
      }
      throw new Error(`Unexpected application.getPath(${key})`)
    })
    const showOpenDialogSpy = vi.mocked(dialog.showOpenDialog).mockResolvedValueOnce({
      canceled: true,
      filePaths: []
    })

    try {
      const manager1 = new BrowserExtensionManager()
      const session1 = createMockExtensionSession()
      const closeTab = vi.fn(() => true)
      const activateTab = vi.fn(() => true)
      const release1 = manager1.attachSession(session1.ses, {
        openTab: async () => 202,
        closeTab,
        activateTab
      })

      await expect(manager1.pickAndInstallCrx({} as never)).resolves.toEqual({ cancelled: true })
      expect(showOpenDialogSpy).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          filters: [{ name: 'Chrome Extension', extensions: ['crx'] }]
        })
      )

      expect(await session1.getDelegate()?.createTab({ url: 'https://example.com', active: true })).toBe(202)
      expect(session1.getDelegate()?.closeTab(202)).toBe(true)
      expect(session1.getDelegate()?.activateTab(202)).toBe(true)

      const crxSummary = await manager1.installCrx(sourceCrx)
      const archivedFile = path.join(archiveDir, `${crxSummary.id}.crx`)
      expect(existsSync(archivedFile)).toBe(true)
      expect(existsSync(manifestFile)).toBe(true)
      await manager1.setEnabled(crxSummary.id, false)

      // Manifest write failure during installCrx rolls back the loaded native extension (P5).
      failManifestWrite = true
      await expect(manager1.installCrx(sourceCrx)).rejects.toThrow('disk full')
      expect(session1.extensionsEmitter.removeExtension).toHaveBeenCalled()
      failManifestWrite = false
      release1()

      // Simulate restart with a fresh manager reading the durable manifest file (#7).
      const manager2 = new BrowserExtensionManager()
      const session2 = createMockExtensionSession()
      const release2 = manager2.attachSession(session2.ses)
      await vi.waitFor(() => expect(session2.extensionsEmitter.installCrx).toHaveBeenCalledWith(archivedFile))
      await vi.waitFor(() =>
        expect(session2.extensionsEmitter.setExtensionEnabled).toHaveBeenCalledWith('crx-1', false)
      )
      release2()

      // If manifest is corrupted/missing, restore falls back to scanning feature.browser.extensions_crx (#7).
      rmSync(manifestFile, { force: true })
      const manager3 = new BrowserExtensionManager()
      const session3 = createMockExtensionSession()
      const release3 = manager3.attachSession(session3.ses)
      await vi.waitFor(() => expect(session3.extensionsEmitter.installCrx).toHaveBeenCalledWith(archivedFile))

      expect(manager3.remove('crx-1')).toEqual({ removed: true })
      await vi.waitFor(() => expect(existsSync(archivedFile)).toBe(false))
      release3()
    } finally {
      getPathSpy.mockRestore()
      rmSync(tempRoot, { recursive: true, force: true })
    }
  })
})
