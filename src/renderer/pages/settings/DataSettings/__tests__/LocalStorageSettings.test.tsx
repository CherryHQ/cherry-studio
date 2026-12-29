import '@testing-library/jest-dom/vitest'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type * as CherryStudioUiModule from '@cherrystudio/ui'
import { popup } from '@renderer/services/popup'
import { toast } from '@renderer/services/toast'

import type * as LegacyV1BrowserDataModule from '../legacyV1BrowserData'

const {
  requestMock,
  onMock,
  useIpcOnListeners,
  navigateMock,
  getExtensionsMock,
  usePreferenceMock,
  setPreferenceMock,
  inspectLegacyBrowserMock,
  translateMock
} = vi.hoisted(() => ({
  requestMock: vi.fn(),
  onMock: vi.fn<(event: string, cb: () => void) => () => void>(() => () => {}),
  useIpcOnListeners: new Map<string, Set<(payload: unknown) => void>>(),
  navigateMock: vi.fn(),
  getExtensionsMock: vi.fn(() => []),
  usePreferenceMock: vi.fn(),
  setPreferenceMock: vi.fn(),
  clearPersistMock: vi.fn(),
  inspectLegacyBrowserMock: vi.fn(),
  translateMock: (key: string, params?: Record<string, string | number>) =>
    params ? `${key}:${JSON.stringify(params)}` : key
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: translateMock
  })
}))

vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => navigateMock
}))

vi.mock('@renderer/ipc', async () => {
  const React = await import('react')
  return {
    ipcApi: {
      request: requestMock,
      on: onMock
    },
    useIpcOn: (event: string, handler: (payload: unknown) => void) => {
      const handlerRef = React.useRef(handler)
      handlerRef.current = handler
      React.useEffect(() => {
        const listener = (payload: unknown) => handlerRef.current(payload)
        let set = useIpcOnListeners.get(event)
        if (!set) {
          set = new Set()
          useIpcOnListeners.set(event, set)
        }
        set.add(listener)
        return () => {
          set?.delete(listener)
        }
      }, [event])
    }
  }
})

vi.mock('@data/hooks/usePreference', () => ({
  usePreference: usePreferenceMock
}))

vi.mock('@renderer/hooks/useTheme', () => ({
  useTheme: () => ({ theme: 'light' })
}))

vi.mock('@cherrystudio/ui', async (importOriginal) => {
  const actual = await importOriginal<typeof CherryStudioUiModule>()
  return {
    ...actual,
    EmptyState: ({ title, description }: { title?: string; description?: string }) => (
      <div>
        <div>{title}</div>
        <div>{description}</div>
      </div>
    ),
    SearchInput: ({
      value,
      onChange,
      placeholder,
      containerClassName
    }: {
      value?: string
      onChange?: React.ChangeEventHandler<HTMLInputElement>
      placeholder?: string
      containerClassName?: string
    }) => (
      <div className={containerClassName}>
        <input value={value} onChange={onChange} placeholder={placeholder} />
      </div>
    ),
    Skeleton: ({ className }: { className?: string }) => <div className={className} />
  }
})

vi.mock('@renderer/components/SettingsPrimitives', () => ({
  SettingDivider: () => <hr />,
  SettingGroup: ({ children, id }: { children: React.ReactNode; id?: string }) => <section id={id}>{children}</section>,
  SettingRow: ({ children, id, onClick }: { children: React.ReactNode; id?: string; onClick?: () => void }) => (
    <div id={id} onClick={onClick}>
      {children}
    </div>
  ),
  SettingRowTitle: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  SettingsPageHeader: ({ title }: { title: React.ReactNode }) => <h1>{title}</h1>,
  SettingTitle: ({ children }: { children: React.ReactNode }) => <h2>{children}</h2>
}))

vi.mock('../legacyV1BrowserData', async (importOriginal) => {
  const actual = await importOriginal<typeof LegacyV1BrowserDataModule>()
  return {
    ...actual,
    inspectLegacyV1BrowserData: (...args: Parameters<typeof actual.inspectLegacyV1BrowserData>) =>
      inspectLegacyBrowserMock(...args)
  }
})

import LocalStorageSettings from '../LocalStorageSettings/LocalStorageSettings'

const mockOverview = {
  disk: { freeBytes: 1024 * 1024 * 1024 },
  categories: [
    { key: 'worktrees' as const, bytes: 2048, completeness: 'complete' as const },
    { key: 'repos' as const, bytes: 4096, completeness: 'complete' as const },
    { key: 'app_data' as const, bytes: 1024, completeness: 'complete' as const },
    { key: 'local_models' as const, bytes: 384, completeness: 'complete' as const },
    { key: 'dependencies' as const, bytes: 128, completeness: 'complete' as const },
    { key: 'cache_logs' as const, bytes: 1892, completeness: 'complete' as const }
  ],
  totalBytes: 9572,
  completeness: 'complete' as const,
  paths: {
    appDataPath: '/Users/dev/appData',
    worktreesRoot: '/Users/dev/.cherrystudio/worktrees',
    reposRoot: '/Users/dev/.cherrystudio/repos',
    homePath: '/Users/dev'
  },
  clonedRepos: [
    {
      pluginId: 'cherry.vcs',
      name: 'unused-repo',
      displayPath: 'github.com/org/unused-repo',
      path: '/Users/dev/.cherrystudio/repos/github.com/org/unused-repo',
      sizeBytes: 4096,
      sizeCompleteness: 'complete' as const,
      inUse: false,
      hasActiveCloneLock: false
    }
  ],
  cacheGroups: [
    {
      group: 'normal_cache' as const,
      size: { bytes: 1024, accuracy: 'estimated' as const, completeness: 'complete' as const }
    },
    {
      group: 'site_data' as const,
      size: { bytes: 512, accuracy: 'estimated' as const, completeness: 'complete' as const }
    },
    {
      group: 'orphaned_data' as const,
      size: { bytes: 0, accuracy: 'exact' as const, completeness: 'complete' as const }
    },
    {
      group: 'logs' as const,
      size: { bytes: 256, accuracy: 'exact' as const, completeness: 'complete' as const }
    },
    {
      group: 'legacy_v1' as const,
      size: { bytes: 100, accuracy: 'estimated' as const, completeness: 'complete' as const }
    }
  ]
}

describe('LocalStorageSettings', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    useIpcOnListeners.clear()
    getExtensionsMock.mockReturnValue([])
    usePreferenceMock.mockReturnValue([0, setPreferenceMock])
    vi.stubGlobal('indexedDB', { databases: vi.fn().mockResolvedValue([]) })
    localStorage.clear()
    inspectLegacyBrowserMock.mockResolvedValue({
      bytes: 0,
      accuracy: 'estimated',
      completeness: 'complete'
    })
    requestMock.mockImplementation((route: string) => {
      if (route === 'app.local_storage.inspect_overview') return Promise.resolve(mockOverview)
      return Promise.resolve(undefined)
    })
  })
  it('leaves the cleared size unavailable if the refresh rejects', async () => {
    render(<LocalStorageSettings />)
    const row = await screen.findByTestId('local-storage-cache-normal_cache')
    await waitFor(() => expect(row.textContent).toContain('1.0 KB'))
    requestMock
      .mockResolvedValueOnce({ results: [{ group: 'normal_cache', status: 'cleared' }] })
      .mockRejectedValueOnce(new Error('refresh failed'))
    fireEvent.click(within(row).getByRole('button', { name: 'common.clear' }))
    await waitFor(() => expect(row.textContent).toContain('settings.data.clear_cache.unavailable'))
    expect(row.textContent).not.toContain('1.0 KB')
    expect(within(row).getByRole('button', { name: 'common.clear' })).toBeDisabled()
  })
  it('invalidates cleared cache row bytes while post-clear inspect_overview is still pending and guards legacy_v1 retry marker failures', async () => {
    const warningSpy = vi.spyOn(toast, 'warning').mockImplementation(() => '')
    const confirmSpy = vi.spyOn(popup, 'confirm').mockResolvedValueOnce(true)

    try {
      render(<LocalStorageSettings />)
      const normalRow = await waitFor(() => {
        const el = screen.getByTestId('local-storage-cache-normal_cache')
        expect(within(el).queryByText('settings.data.clear_cache.calculating')).not.toBeInTheDocument()
        return el
      })
      expect(normalRow.textContent).toContain('1.0 KB')
      const orphanedRow = screen.getByTestId('local-storage-cache-orphaned_data')
      expect(within(orphanedRow).getByRole('button', { name: 'common.clear' })).toBeDisabled()

      let resolvePostClearOverview!: (value: typeof mockOverview) => void
      const previousImpl = requestMock.getMockImplementation()!
      requestMock.mockImplementation((route: string, input?: { groups?: string[] }) => {
        if (route === 'app.cache_cleanup.run') {
          return Promise.resolve({ results: [{ group: 'normal_cache', status: 'cleared' }] })
        }
        if (route === 'app.local_storage.inspect_overview') {
          return new Promise((resolve) => {
            resolvePostClearOverview = resolve
          })
        }
        return previousImpl(route, input)
      })

      fireEvent.click(within(normalRow).getByRole('button', { name: 'common.clear' }))
      await waitFor(() =>
        expect(requestMock).toHaveBeenCalledWith('app.cache_cleanup.run', { groups: ['normal_cache'] })
      )
      // While refreshOverview() is still in flight after cleanup resolves, stale 1.0 KB bytes must NOT flash back.
      await waitFor(() => expect(resolvePostClearOverview).toBeDefined())
      expect(within(normalRow).getByText('settings.data.clear_cache.calculating')).toBeInTheDocument()
      expect(normalRow.textContent).not.toContain('1.0 KB')
      expect(within(normalRow).getByRole('button', { name: 'common.clear' })).toBeDisabled()

      resolvePostClearOverview({
        ...mockOverview,
        cacheGroups: mockOverview.cacheGroups.map((g) =>
          g.group === 'normal_cache'
            ? { ...g, size: { bytes: 0, accuracy: 'estimated' as const, completeness: 'complete' as const } }
            : g
        )
      })
      await waitFor(() =>
        expect(within(normalRow).queryByText('settings.data.clear_cache.calculating')).not.toBeInTheDocument()
      )
      expect(normalRow.textContent).toContain('0 B')

      requestMock.mockImplementation(previousImpl)
      requestMock.mockClear()
      const legacyRow = await waitFor(() => {
        const el = screen.getByTestId('local-storage-cache-legacy_v1')
        expect(within(el).getByRole('button', { name: 'common.clear' })).toBeEnabled()
        return el
      })
      vi.spyOn(Storage.prototype, 'setItem').mockImplementationOnce(() => {
        throw new DOMException('quota exceeded', 'QuotaExceededError')
      })

      fireEvent.click(within(legacyRow).getByRole('button', { name: 'common.clear' }))
      await waitFor(() =>
        expect(confirmSpy).toHaveBeenCalledWith(
          expect.objectContaining({
            title: 'settings.data.clear_cache.legacy_delete_warning.title',
            okText: 'settings.data.clear_cache.legacy_delete_warning.confirm'
          })
        )
      )
      await waitFor(() => expect(warningSpy).toHaveBeenCalledWith('settings.data.clear_cache.partial_success'))
      expect(requestMock).not.toHaveBeenCalledWith('app.cache_cleanup.run', expect.anything())
    } finally {
      warningSpy.mockRestore()
      confirmSpy.mockRestore()
    }
  })

  it('keeps legacy_v1 in loading state with fallback total until browser scan finishes, merges bytes, and preserves partial status on browser scan failure', async () => {
    const legacyValue = 'legacy'
    localStorage.setItem('persist:cherry-studio', legacyValue)
    const browserBytes = new TextEncoder().encode('persist:cherry-studio').byteLength + legacyValue.length

    let resolveBrowserScan!: (value: {
      bytes: number | null
      accuracy: 'estimated' | 'unavailable'
      completeness: 'complete' | 'partial'
    }) => void
    inspectLegacyBrowserMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveBrowserScan = resolve
        })
    )

    render(<LocalStorageSettings />)
    await waitFor(() => {
      const normalRow = screen.getByTestId('local-storage-cache-normal_cache')
      expect(within(normalRow).queryByText('settings.data.clear_cache.calculating')).not.toBeInTheDocument()
    })

    // Main overview already resolved with legacy_v1 = 100 B, but browser scan is still pending:
    // legacy_v1 row MUST stay in loading state (never prematurely showing 100 B or 0 B) and fallback total is kept.
    const legacyRow = screen.getByTestId('local-storage-cache-legacy_v1')
    expect(within(legacyRow).getByText('settings.data.clear_cache.calculating')).toBeInTheDocument()
    expect(within(legacyRow).getByRole('button', { name: 'common.clear' })).toBeDisabled()
    const overviewSection = document.getElementById('setting-data-local-storage-overview')!
    // mockOverview.totalBytes is 9572 B = 9.3 KB.
    expect(overviewSection.textContent).toContain('9.3 KB')

    resolveBrowserScan({
      bytes: browserBytes,
      accuracy: 'estimated',
      completeness: 'complete'
    })

    await waitFor(() => {
      expect(within(legacyRow).queryByText('settings.data.clear_cache.calculating')).not.toBeInTheDocument()
    })
    expect(legacyRow.textContent).toContain(`${100 + browserBytes} B`)

    // Simulate browser scan failure on manual refresh -> preserves partial status.
    inspectLegacyBrowserMock.mockRejectedValueOnce(new Error('IndexedDB corrupted'))
    fireEvent.click(screen.getByRole('button', { name: 'settings.data.local_storage.overview.refresh_aria' }))

    await waitFor(() => {
      expect(legacyRow.textContent).toContain('settings.data.clear_cache.total_partial')
    })
  })
})
