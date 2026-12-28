// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { mockUseInfiniteFlatItems, mockUseInfiniteQuery, mockUseQuery } from '@test-mocks/renderer/useDataApi'
import { act, cleanup, fireEvent, render as renderView, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { type ReactNode, StrictMode } from 'react'
import { SWRConfig } from 'swr'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { dataApiService } from '@data/DataApiService'
import { loggerService } from '@logger'
import { SidebarAvailableContext } from '@renderer/hooks/useSidebarAvailable'
import { popup } from '@renderer/services/popup'
import { toast } from '@renderer/services/toast'
import { DataApiErrorFactory } from '@shared/data/api/errors'
import type { FileEntryStats } from '@shared/data/api/schemas/files'
import type { FileEntry } from '@shared/data/types/file'

const platformState = vi.hoisted(() => ({
  isMac: true
}))

const ipcMocks = vi.hoisted(() => ({
  request: vi.fn()
}))

const filePreviewMocks = vi.hoisted(() => ({
  render: vi.fn()
}))

const imagePreviewMocks = vi.hoisted(() => ({
  show: vi.fn().mockResolvedValue(undefined)
}))

const dataApiMocks = vi.mocked(dataApiService)
const recycleBinFeedbackMocks = vi.hoisted(() => ({
  showRecycleBinBatchUndo: vi.fn()
}))

vi.mock('@renderer/services/recycleBinFeedback', () => recycleBinFeedbackMocks)

vi.mock('@renderer/components/FilePreview', () => ({
  FilePreview: ({
    header,
    ...props
  }: {
    filePath: string
    header?: ReactNode
    origin?: string
    refreshKey?: number
  }) => {
    filePreviewMocks.render(props)
    return <div>{header}</div>
  }
}))

vi.mock('@renderer/services/ImagePreviewService', () => ({
  ImagePreviewService: {
    show: imagePreviewMocks.show
  }
}))

const virtualizerMocks = vi.hoisted(() => ({
  measureElement: vi.fn(),
  scrollToIndex: vi.fn(),
  useVirtualizer: vi.fn(
    (options: { count: number; estimateSize: () => number; getItemKey?: (index: number) => string | number }) => ({
      getTotalSize: () => options.count * options.estimateSize(),
      getVirtualItems: () =>
        Array.from({ length: Math.min(options.count, 20) }, (_, index) => ({
          index,
          key: options.getItemKey?.(index) ?? index,
          size: options.estimateSize(),
          start: index * options.estimateSize()
        })),
      measureElement: virtualizerMocks.measureElement,
      scrollToIndex: virtualizerMocks.scrollToIndex
    })
  )
}))

vi.mock('@tanstack/react-virtual', () => ({
  useVirtualizer: virtualizerMocks.useVirtualizer
}))

vi.mock('@renderer/utils/platform', () => ({
  get isMac() {
    return platformState.isMac
  }
}))

vi.mock('@renderer/ipc', () => ({
  ipcApi: ipcMocks
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: { count?: number }) => {
      if (key === 'files.delete_or_remove_confirm.internal_count') {
        return `Move ${options?.count} internal files to Recycle Bin`
      }
      if (key === 'files.delete_or_remove_confirm.external_count') {
        return `Remove ${options?.count} external files from Library; files on disk are unaffected`
      }
      return options?.count ?? key
    }
  })
}))

import FilesPage from '../FilesPage'

function render(view: ReactNode) {
  const cache = new Map()
  return renderView(view, {
    wrapper: ({ children }) => (
      <SWRConfig value={{ provider: () => cache, errorRetryInterval: 10 }}>{children}</SWRConfig>
    )
  })
}

const entry = {
  id: 'file-1',
  origin: 'internal',
  name: 'report',
  ext: 'md',
  size: 1024,
  createdAt: 1_719_216_000_000,
  updatedAt: 1_719_216_000_000
} as unknown as FileEntry

const imageEntry = {
  id: 'file-image',
  origin: 'internal',
  name: 'photo',
  ext: 'png',
  size: 2048,
  createdAt: 1_719_216_000_000,
  updatedAt: 1_719_216_000_000
} as unknown as FileEntry

const externalEntry = {
  id: 'file-external',
  origin: 'external',
  name: 'external',
  ext: 'txt',
  size: null,
  externalPath: '/tmp/external.txt',
  createdAt: 1_719_216_000_000,
  updatedAt: 1_719_216_000_000
} as unknown as FileEntry

const externalImageEntry = {
  ...externalEntry,
  id: 'file-external-image',
  name: 'external-photo',
  ext: 'png',
  externalPath: '/tmp/external-photo.png'
} as unknown as FileEntry

function bulkEntry(origin: 'internal' | 'external', index: number): FileEntry {
  const base = {
    id: `bulk-${origin}-${index}`,
    origin,
    name: `bulk-${origin}-${index}`,
    ext: 'txt',
    createdAt: 1_719_216_000_000 + index,
    updatedAt: 1_719_216_000_000 + index
  }
  if (origin === 'external') {
    return { ...base, size: null, externalPath: `/tmp/bulk-${index}.txt` } as unknown as FileEntry
  }
  return { ...base, size: 1 } as unknown as FileEntry
}

function statsForEntries(entries: FileEntry[]): FileEntryStats {
  const extCounts = new Map<string | null, number>()
  let activeTotal = 0
  let trashTotal = 0

  for (const item of entries) {
    const trashed = 'deletedAt' in item && item.deletedAt != null
    if (trashed) {
      trashTotal += 1
      continue
    }

    activeTotal += 1
    extCounts.set(item.ext, (extCounts.get(item.ext) ?? 0) + 1)
  }

  return {
    activeTotal,
    trashTotal,
    extCounts: [...extCounts.entries()].map(([ext, count]) => ({ ext, count }))
  }
}

function mockFileStats(stats: FileEntryStats, refetch = vi.fn().mockResolvedValue(undefined)) {
  mockUseQuery.mockImplementation(() => ({
    data: stats,
    isLoading: false,
    isRefreshing: false,
    error: undefined,
    refetch,
    mutate: vi.fn().mockResolvedValue(stats)
  }))
  return refetch
}

function mockFiles(entries: FileEntry[]) {
  const refetchStats = mockFileStats(statsForEntries(entries))
  const activePages = [{ items: entries }]
  const trashedPages: Array<{ items: FileEntry[] }> = []
  const loadNext = vi.fn()
  const refresh = vi.fn().mockResolvedValue(undefined)
  const reset = vi.fn()
  const mutate = vi.fn().mockResolvedValue(undefined)
  mockUseInfiniteQuery.mockImplementation((_path, options) => ({
    pages: (options?.query as { inTrash?: boolean } | undefined)?.inTrash ? trashedPages : activePages,
    isLoading: false,
    isRefreshing: false,
    error: undefined,
    hasNext: false,
    loadNext,
    refresh,
    reset,
    mutate
  }))
  return { refresh, refetchStats }
}

function renderFilesPage(entries: FileEntry[] = [entry]) {
  const queryMocks = mockFiles(entries)
  return { ...render(<FilesPage />), ...queryMocks }
}

function selectFileAt(index: number) {
  fireEvent.click(screen.getAllByRole('checkbox', { name: /files\.select_file(?:_with_path)?/ })[index])
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise
  })
  return { promise, resolve }
}

function createStableInfiniteFlatItemsMock() {
  const cache = new WeakMap<object, Map<string, unknown[]>>()

  return <T,>(
    pages: Array<{ items: T[] }> | undefined,
    options?: { reversePages?: boolean; reverseItems?: boolean }
  ): T[] => {
    if (!pages) return []

    const cacheKey = `${Boolean(options?.reversePages)}:${Boolean(options?.reverseItems)}`
    const cached = cache.get(pages)?.get(cacheKey)
    if (cached) return cached as T[]

    const orderedPages = options?.reversePages ? [...pages].reverse() : pages
    const items = orderedPages.flatMap((page) => (options?.reverseItems ? [...page.items].reverse() : page.items))
    const cachedOptions = cache.get(pages) ?? new Map<string, unknown[]>()
    cachedOptions.set(cacheKey, items)
    cache.set(pages, cachedOptions)
    return items
  }
}

beforeEach(() => {
  platformState.isMac = true
  ipcMocks.request.mockReturnValue(new Promise(() => {}))
  vi.mocked(popup.confirm).mockResolvedValue(true)
  vi.mocked(dataApiService.get).mockReset().mockRejectedValue(new Error('file detail unavailable'))
  mockFiles([entry])
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.clearAllMocks()
})

describe('FilesPage navigation', () => {
  it('keeps trashed files in the unified recycle bin instead of exposing a second Files view', () => {
    renderFilesPage()

    expect(screen.queryByText('files.trash')).not.toBeInTheDocument()
  })
})

describe('FilesPage keyboard rename', () => {
  it('starts inline rename with Enter for a single selected file on macOS', () => {
    vi.useFakeTimers()
    renderFilesPage()

    selectFileAt(0)
    fireEvent.keyDown(document, { key: 'Enter' })

    const input = screen.getByDisplayValue<HTMLInputElement>('report.md')

    act(() => {
      vi.runOnlyPendingTimers()
    })

    expect(input).toHaveFocus()
  })

  it('does not start inline rename with Enter outside macOS', () => {
    platformState.isMac = false
    renderFilesPage()

    selectFileAt(0)
    fireEvent.keyDown(document, { key: 'Enter' })

    expect(screen.queryByDisplayValue('report.md')).not.toBeInTheDocument()
  })

  it('does not start inline rename for a missing selected file', async () => {
    ipcMocks.request.mockImplementation((route: string) => {
      if (route === 'file.batch_get_metadata') return Promise.resolve({})
      if (route === 'file.batch_get_dangling_states') return Promise.resolve({ [externalEntry.id]: 'missing' })
      return Promise.resolve({})
    })
    renderFilesPage([externalEntry])

    expect(await screen.findByText('files.missing')).toBeInTheDocument()
    selectFileAt(0)
    fireEvent.keyDown(document, { key: 'F2' })

    expect(screen.queryByDisplayValue('external.txt')).not.toBeInTheDocument()
  })

  it('does not call rename when inline rename value is unchanged', () => {
    renderFilesPage()

    selectFileAt(0)
    fireEvent.keyDown(document, { key: 'Enter' })
    fireEvent.blur(screen.getByDisplayValue('report.md'))

    expect(ipcMocks.request).not.toHaveBeenCalledWith('file.rename', expect.anything())
  })

  it('ignores Enter shortcuts from interactive controls', () => {
    renderFilesPage()

    selectFileAt(0)
    const typeHeader = screen.getAllByRole('button').find((button) => button.textContent?.includes('files.type'))
    expect(typeHeader).toBeDefined()

    typeHeader?.focus()
    fireEvent.keyDown(typeHeader as HTMLButtonElement, { key: 'Enter' })

    expect(screen.queryByDisplayValue('report.md')).not.toBeInTheDocument()
  })

  it('handles file shortcuts from a focused selection checkbox', async () => {
    renderFilesPage()

    const checkbox = screen.getByRole('checkbox', { name: 'files.select_file' })
    fireEvent.click(checkbox)
    checkbox.focus()
    fireEvent.keyDown(checkbox, { key: 'Delete' })

    await waitFor(() => {
      expect(ipcMocks.request).toHaveBeenCalledWith('file.batch_trash', { ids: [entry.id] })
    })
  })

  it('uses extension sorting for the type column query', async () => {
    renderFilesPage()

    const typeHeader = screen.getAllByRole('button').find((button) => button.textContent?.includes('files.type'))
    expect(typeHeader).toBeDefined()
    fireEvent.click(typeHeader as HTMLButtonElement)

    await waitFor(() => {
      const activeCalls = mockUseInfiniteQuery.mock.calls.filter(
        (call) => !(call[1]?.query as { inTrash?: boolean } | undefined)?.inTrash
      )
      expect(activeCalls.at(-1)?.[1]?.query).toMatchObject({ sortBy: 'ext', sortOrder: 'asc' })
    })
  })

  it('shows the unified empty state once the file list loads empty', () => {
    mockFileStats({ activeTotal: 0, trashTotal: 0, extCounts: [] })
    mockFiles([])
    render(<FilesPage />)

    expect(screen.getByText('files.empty.title')).toBeInTheDocument()
    expect(screen.queryByText('files.empty.no_match_title')).toBeNull()
  })

  it('shows loading feedback instead of an empty state while the file list is loading', () => {
    mockFileStats({ activeTotal: 0, trashTotal: 0, extCounts: [] })
    mockUseInfiniteQuery.mockImplementation(() => ({
      pages: [],
      isLoading: true,
      isRefreshing: false,
      error: undefined,
      hasNext: false,
      loadNext: vi.fn(),
      refresh: vi.fn().mockResolvedValue(undefined),
      reset: vi.fn(),
      mutate: vi.fn().mockResolvedValue(undefined)
    }))
    render(<FilesPage />)

    expect(screen.getByText('common.loading')).toBeInTheDocument()
    expect(screen.queryByText('files.empty.title')).toBeNull()
    expect(screen.queryByText('files.empty.no_match_title')).toBeNull()
  })

  it('uses stats for library and type counts before all active pages are loaded', () => {
    mockFileStats({
      activeTotal: 170,
      trashTotal: 4,
      extCounts: [
        { ext: 'blobx', count: 95 },
        { ext: 'md', count: 75 }
      ]
    })
    mockUseInfiniteQuery.mockImplementation((_path, options) => {
      const query = options?.query as { inTrash?: boolean } | undefined
      return {
        pages: query?.inTrash ? [] : [{ items: [entry], total: 170, nextCursor: 'next-page' }],
        isLoading: false,
        isRefreshing: false,
        error: undefined,
        hasNext: !query?.inTrash,
        loadNext: vi.fn(),
        refresh: vi.fn().mockResolvedValue(undefined),
        reset: vi.fn(),
        mutate: vi.fn().mockResolvedValue(undefined)
      }
    })
    render(<FilesPage />)

    expect(screen.getAllByText('170').length).toBeGreaterThan(0)
    expect(screen.getByText('95')).toBeInTheDocument()
    expect(screen.getByText('75')).toBeInTheDocument()
  })

  it('keeps current rows visible while the sorted query is loading', () => {
    mockUseInfiniteQuery.mockImplementation((_path, options) => {
      const query = options?.query as { inTrash?: boolean; sortBy?: string } | undefined
      const isSortedRequest = query?.sortBy === 'ext'
      return {
        pages: query?.inTrash || isSortedRequest ? [] : [{ items: [entry] }],
        isLoading: isSortedRequest,
        isRefreshing: isSortedRequest,
        error: undefined,
        hasNext: false,
        loadNext: vi.fn(),
        refresh: vi.fn().mockResolvedValue(undefined),
        reset: vi.fn(),
        mutate: vi.fn().mockResolvedValue(undefined)
      }
    })
    render(<FilesPage />)

    expect(screen.getByText('report.md')).toBeInTheDocument()

    const typeHeader = screen.getAllByRole('button').find((button) => button.textContent?.includes('files.type'))
    expect(typeHeader).toBeDefined()
    fireEvent.click(typeHeader as HTMLButtonElement)

    expect(screen.getByText('report.md')).toBeInTheDocument()
    expect(screen.queryByText('files.empty.no_match_title')).not.toBeInTheDocument()
  })

  it('hydrates only matching current rows after a filtered query settles', async () => {
    let refreshing = true
    mockFileStats(statsForEntries([entry, imageEntry]))
    mockUseInfiniteQuery.mockImplementation((_path, options) => {
      const query = options?.query as { fileType?: string; inTrash?: boolean } | undefined
      if (query?.inTrash) {
        return {
          pages: [],
          isLoading: false,
          isRefreshing: false,
          error: undefined,
          hasNext: false,
          loadNext: vi.fn(),
          refresh: vi.fn().mockResolvedValue(undefined),
          reset: vi.fn(),
          mutate: vi.fn().mockResolvedValue(undefined)
        }
      }

      return {
        // keepPreviousData exposes the old row while the filtered request is in flight
        pages: [{ items: query?.fileType && !refreshing ? [entry, imageEntry] : [entry] }],
        isLoading: Boolean(query?.fileType) && refreshing,
        isRefreshing: Boolean(query?.fileType) && refreshing,
        error: undefined,
        hasNext: false,
        loadNext: vi.fn(),
        refresh: vi.fn().mockResolvedValue(undefined),
        reset: vi.fn(),
        mutate: vi.fn().mockResolvedValue(undefined)
      }
    })
    ipcMocks.request.mockResolvedValue({})
    const view = render(<FilesPage />)

    await waitFor(() => expect(ipcMocks.request).toHaveBeenCalledTimes(3))
    ipcMocks.request.mockClear()

    fireEvent.click(screen.getByText('files.image'))

    await waitFor(() => {
      const activeCall = mockUseInfiniteQuery.mock.calls
        .filter((call) => !(call[1]?.query as { inTrash?: boolean } | undefined)?.inTrash)
        .at(-1)
      expect(activeCall?.[1]?.query).toMatchObject({ fileType: 'image' })
    })
    expect(ipcMocks.request).not.toHaveBeenCalled()

    refreshing = false
    view.rerender(<FilesPage />)
    await waitFor(() => expect(ipcMocks.request).toHaveBeenCalledTimes(3))
    expect(ipcMocks.request.mock.calls).toEqual([
      [
        'file.batch_get_metadata',
        { items: [{ key: imageEntry.id, handle: { kind: 'entry', entryId: imageEntry.id } }] }
      ],
      ['file.batch_get_physical_paths', { ids: [imageEntry.id] }],
      ['file.batch_get_dangling_states', { ids: [imageEntry.id] }]
    ])
  })

  it('queries the selected type without scanning unrelated active pages', async () => {
    const loadNext = vi.fn()
    mockUseInfiniteQuery.mockImplementation((_path, options) => {
      const query = options?.query as { fileType?: string; inTrash?: boolean } | undefined
      return {
        pages: query?.inTrash ? [] : [{ items: [entry], total: 200, nextCursor: 'next-page' }],
        isLoading: false,
        isRefreshing: false,
        error: undefined,
        hasNext: !query?.inTrash,
        loadNext: query?.inTrash ? vi.fn() : loadNext,
        refresh: vi.fn().mockResolvedValue(undefined),
        reset: vi.fn(),
        mutate: vi.fn().mockResolvedValue(undefined)
      }
    })
    render(<FilesPage />)

    fireEvent.click(screen.getByText('files.text'))

    await waitFor(() => {
      const activeCall = mockUseInfiniteQuery.mock.calls
        .filter((call) => !(call[1]?.query as { inTrash?: boolean } | undefined)?.inTrash)
        .at(-1)
      expect(activeCall?.[1]?.query).toMatchObject({ fileType: 'text' })
    })
    expect(loadNext).not.toHaveBeenCalled()
  })
})

describe('FilesPage incremental hydration', () => {
  const defaultInfiniteFlatItemsImplementation = mockUseInfiniteFlatItems.getMockImplementation()

  beforeEach(() => {
    mockUseInfiniteFlatItems.mockImplementation(createStableInfiniteFlatItemsMock())
  })

  afterEach(() => {
    if (defaultInfiniteFlatItemsImplementation) {
      mockUseInfiniteFlatItems.mockImplementation(defaultInfiniteFlatItemsImplementation)
    }
  })

  it('hydrates only newly appended IDs after null results have completed', async () => {
    let activePages: Array<{ items: FileEntry[]; total: number; nextCursor?: string }> = [
      { items: [entry], total: 2, nextCursor: 'next-page' }
    ]
    const loadNext = vi.fn()
    const mutate = vi.fn().mockResolvedValue(undefined)
    const reset = vi.fn()
    const refresh = vi.fn().mockResolvedValue(undefined)
    mockFileStats(statsForEntries([entry, imageEntry]))
    mockUseInfiniteQuery.mockImplementation(() => ({
      pages: activePages,
      isLoading: false,
      isRefreshing: false,
      error: undefined,
      hasNext: false,
      loadNext,
      refresh,
      reset,
      mutate
    }))
    ipcMocks.request.mockImplementation((route: string, input: unknown) => {
      if (route === 'file.batch_get_metadata') {
        const ids = (input as { items: Array<{ key: string }> }).items.map(({ key }) => key)
        return Promise.resolve(Object.fromEntries(ids.map((id) => [id, null])))
      }
      const ids = (input as { ids: string[] }).ids
      if (route === 'file.batch_get_physical_paths') {
        return Promise.resolve(Object.fromEntries(ids.map((id) => [id, null])))
      }
      return Promise.resolve(Object.fromEntries(ids.map((id) => [id, 'present'])))
    })
    const view = render(<FilesPage />)

    await waitFor(() => {
      expect(ipcMocks.request).toHaveBeenCalledWith('file.batch_get_metadata', {
        items: [{ key: entry.id, handle: { kind: 'entry', entryId: entry.id } }]
      })
    })
    await act(async () => {
      await Promise.resolve()
    })
    ipcMocks.request.mockClear()

    activePages = [
      { items: [entry], total: 2, nextCursor: 'next-page' },
      { items: [imageEntry], total: 2, nextCursor: undefined }
    ]
    view.rerender(<FilesPage />)

    await waitFor(() => {
      expect(ipcMocks.request.mock.calls).toEqual(
        expect.arrayContaining([
          [
            'file.batch_get_metadata',
            { items: [{ key: imageEntry.id, handle: { kind: 'entry', entryId: imageEntry.id } }] }
          ],
          ['file.batch_get_physical_paths', { ids: [imageEntry.id] }],
          ['file.batch_get_dangling_states', { ids: [imageEntry.id] }]
        ])
      )
    })
    expect(ipcMocks.request).toHaveBeenCalledTimes(3)
  })

  it('preserves pending page enrichment when another page is appended', async () => {
    const secondImageEntry = { ...imageEntry, id: 'file-image-2', name: 'photo-2' }
    let activePages: Array<{ items: FileEntry[]; total: number; nextCursor?: string }> = [
      { items: [imageEntry], total: 2, nextCursor: 'next-page' }
    ]
    const loadNext = vi.fn()
    const mutate = vi.fn().mockResolvedValue(undefined)
    const refresh = vi.fn().mockResolvedValue(undefined)
    const reset = vi.fn()
    const requests: Array<{
      deferred: ReturnType<typeof deferred<Record<string, unknown>>>
      ids: string[]
      route: string
    }> = []
    mockFileStats(statsForEntries([imageEntry, secondImageEntry]))
    mockUseInfiniteQuery.mockImplementation(() => ({
      pages: activePages,
      isLoading: false,
      isRefreshing: false,
      error: undefined,
      hasNext: false,
      loadNext,
      refresh,
      reset,
      mutate
    }))
    ipcMocks.request.mockImplementation((route: string, input: unknown) => {
      const ids =
        route === 'file.batch_get_metadata'
          ? (input as { items: Array<{ key: string }> }).items.map(({ key }) => key)
          : (input as { ids: string[] }).ids
      const request = { deferred: deferred<Record<string, unknown>>(), ids, route }
      requests.push(request)
      return request.deferred.promise
    })
    const view = render(<FilesPage />)

    await waitFor(() => expect(requests).toHaveLength(3))

    activePages = [
      { items: [imageEntry], total: 2, nextCursor: 'next-page' },
      { items: [secondImageEntry], total: 2, nextCursor: undefined }
    ]
    view.rerender(<FilesPage />)

    const resolveRequestsFor = async (id: string) => {
      for (const request of requests.filter(({ ids }) => ids.includes(id))) {
        const value = Object.fromEntries(
          request.ids.map((requestId) => [
            requestId,
            request.route === 'file.batch_get_metadata'
              ? null
              : request.route === 'file.batch_get_physical_paths'
                ? `/tmp/${requestId}.png`
                : 'present'
          ])
        )
        request.deferred.resolve(value)
      }
      await act(async () => {
        await Promise.resolve()
      })
    }

    await resolveRequestsFor(imageEntry.id)
    await waitFor(() => expect(requests).toHaveLength(6))
    expect(requests.slice(3).map(({ ids }) => ids)).toEqual([
      [secondImageEntry.id],
      [secondImageEntry.id],
      [secondImageEntry.id]
    ])
    await resolveRequestsFor(secondImageEntry.id)
    fireEvent.click(screen.getByText('files.image'))
    await waitFor(() => expect(requests.slice(6).some(({ ids }) => ids.includes(imageEntry.id))).toBe(true))
    await resolveRequestsFor(imageEntry.id)
    await waitFor(() => expect(requests.slice(6).some(({ ids }) => ids.includes(secondImageEntry.id))).toBe(true))
    await resolveRequestsFor(secondImageEntry.id)

    expect(await screen.findByAltText('photo.png')).toBeInTheDocument()
    expect(screen.getByAltText('photo-2.png')).toBeInTheDocument()
  })

  it('refreshes metadata after rename without letting the previous response overwrite it', async () => {
    const staleMetadata = deferred<Record<string, unknown>>()
    let metadataRequestCount = 0
    const activePages = [{ items: [externalEntry] }]
    const loadNext = vi.fn()
    const mutate = vi.fn().mockResolvedValue(undefined)
    const reset = vi.fn()
    const refresh = vi.fn().mockResolvedValue(undefined)
    mockFiles([externalEntry])
    mockUseInfiniteQuery.mockImplementation(() => ({
      pages: activePages,
      isLoading: false,
      isRefreshing: false,
      error: undefined,
      hasNext: false,
      loadNext,
      refresh,
      reset,
      mutate
    }))
    ipcMocks.request.mockImplementation((route: string) => {
      if (route === 'file.batch_get_metadata') {
        metadataRequestCount += 1
        if (metadataRequestCount === 1) return staleMetadata.promise
        return Promise.resolve({
          [externalEntry.id]: {
            kind: 'file',
            type: 'text',
            mime: 'text/plain',
            size: 2048,
            createdAt: externalEntry.createdAt,
            modifiedAt: externalEntry.updatedAt
          }
        })
      }
      if (route === 'file.batch_get_dangling_states') return Promise.resolve({ [externalEntry.id]: 'present' })
      if (route === 'file.rename') return Promise.resolve(externalEntry)
      return Promise.resolve({})
    })
    render(<FilesPage />)

    await waitFor(() => expect(metadataRequestCount).toBe(1))
    selectFileAt(0)
    fireEvent.keyDown(document, { key: 'Enter' })
    const input = screen.getByDisplayValue('external.txt')
    fireEvent.change(input, { target: { value: 'renamed.txt' } })
    fireEvent.blur(input)

    await waitFor(() => expect(metadataRequestCount).toBe(2))
    expect(await screen.findByText('2.0 KB')).toBeInTheDocument()

    staleMetadata.resolve({
      [externalEntry.id]: {
        kind: 'file',
        type: 'text',
        mime: 'text/plain',
        size: 1024,
        createdAt: externalEntry.createdAt,
        modifiedAt: externalEntry.updatedAt
      }
    })
    await act(async () => {
      await Promise.resolve()
    })

    expect(screen.getByText('2.0 KB')).toBeInTheDocument()
    expect(screen.queryByText('1.0 KB')).not.toBeInTheDocument()
  })

  it('invalidates hydration when the list filter changes and ignores the previous response', async () => {
    const staleMetadata = deferred<Record<string, unknown>>()
    let metadataRequestCount = 0
    const activePages = [{ items: [externalEntry] }]
    mockFiles([externalEntry])
    mockUseInfiniteQuery.mockImplementation(() => ({
      pages: activePages,
      isLoading: false,
      isRefreshing: false,
      error: undefined,
      hasNext: false,
      loadNext: vi.fn(),
      refresh: vi.fn().mockResolvedValue(undefined),
      reset: vi.fn(),
      mutate: vi.fn().mockResolvedValue(undefined)
    }))
    ipcMocks.request.mockImplementation((route: string) => {
      if (route === 'file.batch_get_metadata') {
        metadataRequestCount += 1
        if (metadataRequestCount === 1) return staleMetadata.promise
        return Promise.resolve({
          [externalEntry.id]: {
            kind: 'file',
            type: 'text',
            mime: 'text/plain',
            size: 2048,
            createdAt: externalEntry.createdAt,
            modifiedAt: externalEntry.updatedAt
          }
        })
      }
      if (route === 'file.batch_get_dangling_states') return Promise.resolve({ [externalEntry.id]: 'present' })
      return Promise.resolve({})
    })
    render(<FilesPage />)

    await waitFor(() => expect(metadataRequestCount).toBe(1))
    fireEvent.click(screen.getByText('files.text'))

    await waitFor(() => expect(metadataRequestCount).toBe(2))
    expect(await screen.findByText('2.0 KB')).toBeInTheDocument()

    staleMetadata.resolve({
      [externalEntry.id]: {
        kind: 'file',
        type: 'text',
        mime: 'text/plain',
        size: 1024,
        createdAt: externalEntry.createdAt,
        modifiedAt: externalEntry.updatedAt
      }
    })
    await act(async () => {
      await Promise.resolve()
    })

    expect(screen.getByText('2.0 KB')).toBeInTheDocument()
    expect(screen.queryByText('1.0 KB')).not.toBeInTheDocument()
  })

  it('does not rehydrate visible IDs when only the sort changes', async () => {
    mockFiles([externalEntry])
    mockFileStats(statsForEntries([externalEntry]))
    mockUseInfiniteQuery.mockImplementation(() => ({
      pages: [{ items: [externalEntry] }],
      isLoading: false,
      isRefreshing: false,
      error: undefined,
      hasNext: false,
      loadNext: vi.fn(),
      refresh: vi.fn().mockResolvedValue(undefined),
      reset: vi.fn(),
      mutate: vi.fn().mockResolvedValue(undefined)
    }))
    ipcMocks.request.mockResolvedValue({})
    render(<FilesPage />)

    await waitFor(() => expect(ipcMocks.request).toHaveBeenCalledTimes(2))
    ipcMocks.request.mockClear()

    const typeHeader = screen.getAllByRole('button').find((button) => button.textContent?.includes('files.type'))
    expect(typeHeader).toBeDefined()
    fireEvent.click(typeHeader as HTMLButtonElement)

    await waitFor(() => {
      const activeCall = mockUseInfiniteQuery.mock.calls.at(-1)
      expect(activeCall?.[1]?.query).toMatchObject({ sortBy: 'ext' })
    })
    expect(ipcMocks.request).not.toHaveBeenCalled()
  })

  it('reuses pending hydration after leaving and re-entering a filter', async () => {
    const firstActiveMetadata = deferred<Record<string, unknown>>()
    let activeMetadataRequestCount = 0
    mockFileStats(statsForEntries([externalEntry, imageEntry]))
    mockUseInfiniteQuery.mockImplementation((_path, options) => ({
      pages:
        (options?.query as { fileType?: string } | undefined)?.fileType === 'image'
          ? [{ items: [imageEntry] }]
          : [{ items: [externalEntry] }],
      isLoading: false,
      isRefreshing: false,
      error: undefined,
      hasNext: false,
      loadNext: vi.fn(),
      refresh: vi.fn().mockResolvedValue(undefined),
      reset: vi.fn(),
      mutate: vi.fn().mockResolvedValue(undefined)
    }))
    ipcMocks.request.mockImplementation((route: string, input: unknown) => {
      const ids =
        route === 'file.batch_get_metadata'
          ? (input as { items: Array<{ key: string }> }).items.map(({ key }) => key)
          : (input as { ids: string[] }).ids
      if (route === 'file.batch_get_metadata' && ids.includes(externalEntry.id)) {
        activeMetadataRequestCount += 1
        if (activeMetadataRequestCount === 1) return firstActiveMetadata.promise
      }
      return Promise.resolve(Object.fromEntries(ids.map((id) => [id, null])))
    })
    render(<FilesPage />)

    await waitFor(() => expect(activeMetadataRequestCount).toBe(1))
    fireEvent.click(screen.getByText('files.image'))
    await screen.findByText('photo.png')
    fireEvent.click(screen.getByText('files.all'))

    firstActiveMetadata.resolve({
      [externalEntry.id]: { size: 2048, createdAt: externalEntry.createdAt, modifiedAt: externalEntry.updatedAt }
    })
    expect(await screen.findByText('2.0 KB')).toBeInTheDocument()
    expect(activeMetadataRequestCount).toBe(1)
  })

  it('applies a pending hydration response after StrictMode replays effects', async () => {
    const metadata = deferred<Record<string, unknown>>()
    const activePages = [{ items: [externalEntry] }]
    const loadNext = vi.fn()
    const mutate = vi.fn().mockResolvedValue(undefined)
    const reset = vi.fn()
    const refresh = vi.fn().mockResolvedValue(undefined)
    mockFiles([externalEntry])
    mockUseInfiniteQuery.mockImplementation(() => ({
      pages: activePages,
      isLoading: false,
      isRefreshing: false,
      error: undefined,
      hasNext: false,
      loadNext,
      refresh,
      reset,
      mutate
    }))
    ipcMocks.request.mockImplementation((route: string) => {
      if (route === 'file.batch_get_metadata') return metadata.promise
      if (route === 'file.batch_get_dangling_states') return Promise.resolve({ [externalEntry.id]: 'present' })
      return Promise.resolve({})
    })
    render(
      <StrictMode>
        <FilesPage />
      </StrictMode>
    )

    await waitFor(() => {
      expect(ipcMocks.request).toHaveBeenCalledTimes(2)
    })
    metadata.resolve({
      [externalEntry.id]: {
        kind: 'file',
        type: 'text',
        mime: 'text/plain',
        size: 2048,
        createdAt: externalEntry.createdAt,
        modifiedAt: externalEntry.updatedAt
      }
    })

    expect(await screen.findByText('2.0 KB')).toBeInTheDocument()
  })
})

describe('FilesPage keyboard select all', () => {
  it('selects all visible files with Cmd+A on macOS', async () => {
    const secondEntry = { ...entry, id: 'file-2', name: 'notes' }
    renderFilesPage([entry, secondEntry])
    const user = userEvent.setup()

    await user.keyboard('{Meta>}a{/Meta}')

    const checkboxes = screen.getAllByRole('checkbox', { name: 'files.select_file' })
    expect(checkboxes).toHaveLength(2)
    for (const checkbox of checkboxes) {
      expect(checkbox).toBeChecked()
    }
  })

  it('selects all visible files with Ctrl+A outside macOS', async () => {
    platformState.isMac = false
    const secondEntry = { ...entry, id: 'file-2', name: 'notes' }
    renderFilesPage([entry, secondEntry])
    const user = userEvent.setup()

    await user.keyboard('{Control>}a{/Control}')

    const checkboxes = screen.getAllByRole('checkbox', { name: 'files.select_file' })
    for (const checkbox of checkboxes) {
      expect(checkbox).toBeChecked()
    }
  })

  it('ignores select-all shortcuts from interactive controls', async () => {
    renderFilesPage()
    const user = userEvent.setup()

    const typeHeader = screen.getByRole('button', { name: 'files.type' })
    typeHeader.focus()
    await user.keyboard('{Meta>}a{/Meta}')

    expect(screen.getByRole('checkbox', { name: 'files.select_file' })).not.toBeChecked()
  })

  it('does not batch-delete files via select-all and delete shortcuts in the image grid', async () => {
    ipcMocks.request.mockImplementation((route: string) => {
      if (route === 'file.batch_get_metadata') return Promise.resolve({})
      if (route === 'file.batch_get_physical_paths') return Promise.resolve({ [imageEntry.id]: '/tmp/photo.png' })
      if (route === 'file.batch_get_dangling_states') return Promise.resolve({})
      return Promise.resolve({})
    })
    renderFilesPage([imageEntry])
    const user = userEvent.setup()

    const imageFilterButton = screen.getByRole('button', { name: /^files\.image/ })
    await user.click(imageFilterButton)
    imageFilterButton.blur()
    await screen.findByAltText('photo.png')

    await user.keyboard('{Meta>}a{/Meta}')
    await user.keyboard('{Delete}')

    expect(ipcMocks.request).not.toHaveBeenCalledWith('file.batch_trash', expect.anything())
  })
})

describe('FilesPage file operations', () => {
  beforeEach(() => {
    ipcMocks.request.mockImplementation((route: string, input?: unknown) => {
      if (route === 'file.batch_get_metadata') return Promise.resolve({})
      if (route === 'file.batch_get_physical_paths') return Promise.resolve({})
      if (route === 'file.batch_get_dangling_states') return Promise.resolve({})
      if (route === 'file.batch_trash') return Promise.resolve({ succeeded: [], failed: [] })
      if (route === 'file.batch_remove_from_library') return Promise.resolve({ succeeded: [], failed: [] })
      if (route === 'file.batch_restore') return Promise.resolve({ succeeded: [], failed: [] })
      if (route === 'file.batch_create_internal_entries') return Promise.resolve({ succeeded: [], failed: [] })
      if (route === 'file.rename') return Promise.resolve({})
      return Promise.resolve(input)
    })
  })

  it('exposes distinct source paths for same-name files from different directories', async () => {
    const first = {
      ...entry,
      id: 'file-migrated-a',
      origin: 'internal',
      name: 'migrated-note',
      ext: 'md'
    } as unknown as FileEntry
    const second = {
      id: 'file-migrated-b',
      origin: 'external',
      name: 'migrated-note',
      ext: 'md',
      size: null,
      externalPath: '/Users/b/Downloads/migrated-note.md',
      createdAt: 1_719_216_000_000,
      updatedAt: 1_719_216_000_000
    } as unknown as FileEntry
    ipcMocks.request.mockImplementation((route: string, input?: unknown) => {
      if (route === 'file.batch_get_metadata') return Promise.resolve({})
      if (route === 'file.batch_get_physical_paths') {
        return Promise.resolve({
          'file-migrated-a': '/Users/a/Documents/migrated-note.md'
        })
      }
      if (route === 'file.batch_get_dangling_states') return Promise.resolve({})
      return Promise.resolve(input)
    })
    renderFilesPage([first, second])

    await waitFor(() => {
      const names = screen.getAllByText('migrated-note.md')
      expect(names).toHaveLength(2)
      expect(names[0]).toHaveAttribute('title', '/Users/a/Documents/migrated-note.md')
      expect(names[1]).toHaveAttribute('title', '/Users/b/Downloads/migrated-note.md')
    })
    expect(ipcMocks.request).toHaveBeenCalledWith('file.batch_get_physical_paths', { ids: ['file-migrated-a'] })
  })

  it('renders external image thumbnails without hydrating their physical paths', async () => {
    ipcMocks.request.mockImplementation((route: string, input?: unknown) => {
      if (route === 'file.batch_get_metadata' || route === 'file.batch_get_dangling_states') {
        return Promise.resolve({})
      }
      return Promise.resolve(input)
    })
    renderFilesPage([externalImageEntry])

    fireEvent.click(screen.getByText('files.image'))

    expect(await screen.findByAltText('external-photo.png')).toHaveAttribute('src', 'file:///tmp/external-photo.png')
    expect(ipcMocks.request).not.toHaveBeenCalledWith('file.batch_get_physical_paths', expect.anything())
  })

  it.each([true, false])('matches file preview actions to sidebar availability (%s)', async (available) => {
    const user = userEvent.setup()
    mockFiles([entry])
    ipcMocks.request.mockImplementation(async (route: string) =>
      route === 'file.batch_get_physical_paths' ? { [entry.id]: '/tmp/report.md' } : {}
    )
    render(
      <SidebarAvailableContext value={available}>
        <FilesPage />
      </SidebarAvailableContext>
    )
    await user.click(screen.getByRole('button', { name: 'files.open' }))
    const preview = await screen.findByRole('region', { name: 'report.md' })
    await user.click(within(preview).getByRole('button', { name: 'files.actions' }))
    expect(await screen.findByText('files.show_in_folder')).toBeVisible()
    expect(!!screen.queryByText('launchpad.pin_to_sidebar')).toBe(available)
  })

  it('embeds the file preview across the Files page after resolving the physical path', async () => {
    ipcMocks.request.mockImplementation((route: string, input?: unknown) => {
      if (route === 'file.batch_get_metadata') return Promise.resolve({})
      if (route === 'file.batch_get_physical_paths') return Promise.resolve({ [entry.id]: '/tmp/report.md' })
      if (route === 'file.batch_get_dangling_states') return Promise.resolve({})
      return Promise.resolve(input)
    })
    renderFilesPage()

    fireEvent.click(screen.getByRole('button', { name: 'files.open' }))

    await waitFor(() => {
      expect(ipcMocks.request).toHaveBeenCalledWith('file.batch_get_physical_paths', { ids: [entry.id] })
      expect(filePreviewMocks.render).toHaveBeenCalledWith({
        filePath: '/tmp/report.md',
        origin: 'internal',
        refreshKey: 0
      })
    })
    expect(screen.getByRole('region', { name: 'report.md' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'common.back' })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'common.back' }))

    expect(screen.queryByRole('region', { name: 'report.md' })).not.toBeInTheDocument()
    expect(screen.getByText('report.md')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'files.open' })).toBeInTheDocument()
  })

  it('reveals a route-targeted entry without requiring it in the current page', async () => {
    const onEntryIdChange = vi.fn()
    dataApiMocks.get.mockResolvedValue(entry)
    ipcMocks.request.mockImplementation((route: string, input?: unknown) => {
      if (route === 'file.batch_get_metadata') return Promise.resolve({})
      if (route === 'file.batch_get_physical_paths') return Promise.resolve({ [entry.id]: '/tmp/report.md' })
      if (route === 'file.batch_get_dangling_states') return Promise.resolve({})
      return Promise.resolve(input)
    })

    render(<FilesPage entryId={entry.id} onEntryIdChange={onEntryIdChange} />)

    await waitFor(() => expect(screen.getByRole('region', { name: 'report.md' })).toBeInTheDocument())
    expect(dataApiMocks.get).toHaveBeenCalledWith(`/files/entries/${entry.id}`)
    expect(filePreviewMocks.render).toHaveBeenCalledWith(
      expect.objectContaining({ filePath: '/tmp/report.md', origin: 'internal' })
    )

    fireEvent.click(screen.getByRole('button', { name: 'common.back' }))
    expect(onEntryIdChange).toHaveBeenCalledWith()
  })

  it('passes the origin of a route-targeted external entry to its preview', async () => {
    dataApiMocks.get.mockResolvedValue(externalEntry)
    ipcMocks.request.mockImplementation((route: string) =>
      Promise.resolve(route === 'file.batch_get_physical_paths' ? { [externalEntry.id]: '/tmp/external.txt' } : {})
    )

    render(<FilesPage entryId={externalEntry.id} />)

    expect(await screen.findByRole('region', { name: 'external.txt' })).toBeInTheDocument()
    expect(filePreviewMocks.render).toHaveBeenCalledWith(
      expect.objectContaining({ filePath: '/tmp/external.txt', origin: 'external' })
    )
  })

  it('does not cancel a pending document reveal when opening an image', async () => {
    let resolveEntry!: (value: FileEntry) => void
    dataApiMocks.get.mockReturnValue(
      new Promise<FileEntry>((resolve) => {
        resolveEntry = resolve
      })
    )
    ipcMocks.request.mockImplementation((route: string, input?: unknown) => {
      if (route === 'file.batch_get_physical_paths')
        return Promise.resolve({ [entry.id]: '/tmp/report.md', [imageEntry.id]: '/tmp/photo.png' })
      if (route === 'file.batch_get_metadata' || route === 'file.batch_get_dangling_states') return Promise.resolve({})
      return Promise.resolve(input)
    })
    mockFiles([imageEntry])
    render(<FilesPage entryId={entry.id} onEntryIdChange={vi.fn()} />)
    fireEvent.click(screen.getByText('files.image'))
    fireEvent.click(await screen.findByAltText('photo.png'))
    await waitFor(() => expect(imagePreviewMocks.show).toHaveBeenCalledWith('file:///tmp/photo.png'))
    await act(async () => {
      resolveEntry(entry)
    })
    expect(await screen.findByRole('region', { name: 'report.md' })).toBeInTheDocument()
  })

  it.each([
    { navigation: 'list', outcome: 'success' },
    { navigation: 'list', outcome: 'failure' },
    { navigation: 'route', outcome: 'success' }
  ])('ignores a late image $outcome after document navigation via $navigation', async ({ navigation, outcome }) => {
    const user = userEvent.setup()
    const onEntryIdChange = vi.fn()
    const paths = { [entry.id]: '/tmp/report.md', [imageEntry.id]: '/tmp/photo.png' }
    ipcMocks.request.mockImplementation((route: string) =>
      Promise.resolve(route === 'file.batch_get_physical_paths' ? paths : {})
    )
    dataApiMocks.get.mockResolvedValue(entry)
    mockFiles([imageEntry, entry])
    const view = render(<FilesPage onEntryIdChange={onEntryIdChange} />)

    let resolveImage!: (paths: Record<string, string>) => void
    let rejectImage!: (error: Error) => void
    const pendingImage = new Promise<Record<string, string>>((resolve, reject) => {
      resolveImage = resolve
      rejectImage = reject
    })
    ipcMocks.request.mockImplementation((route: string, input?: { ids?: string[] }) => {
      if (route !== 'file.batch_get_physical_paths') return Promise.resolve({})
      return input?.ids?.includes(imageEntry.id) ? pendingImage : Promise.resolve(paths)
    })

    await user.click(screen.getByText('photo.png'))
    if (navigation === 'list') {
      await user.click(screen.getByText('report.md'))
      expect(onEntryIdChange).toHaveBeenCalledWith(entry.id)
    } else {
      view.rerender(<FilesPage entryId={entry.id} onEntryIdChange={onEntryIdChange} />)
    }

    await act(async () => {
      if (outcome === 'success') resolveImage(paths)
      else rejectImage(new Error('Image path lookup failed'))
    })
    expect(imagePreviewMocks.show).not.toHaveBeenCalled()
    expect(toast.error).not.toHaveBeenCalled()

    view.rerender(<FilesPage entryId={entry.id} onEntryIdChange={onEntryIdChange} />)
    expect(await screen.findByRole('region', { name: 'report.md' })).toBeInTheDocument()
  })

  it('reports a file preview path resolution failure', async () => {
    const errorSpy = vi.spyOn(loggerService, 'error').mockImplementation(() => undefined)
    renderFilesPage()

    fireEvent.click(screen.getByRole('button', { name: 'files.open' }))

    await waitFor(() => {
      expect(errorSpy).toHaveBeenCalledWith('Failed to open file preview', expect.any(Error))
      expect(toast.error).toHaveBeenCalledWith(
        expect.objectContaining({
          cause: expect.any(Error),
          data: expect.objectContaining({
            errorContext: expect.objectContaining({
              operation: 'file.preview',
              recordId: entry.id,
              source: 'files'
            })
          }),
          title: 'files.preview.error'
        })
      )
    })
    expect(filePreviewMocks.render).not.toHaveBeenCalled()
  })

  // Delays a settled value by several microtask hops so the earlier open request lands
  // AFTER the later one. Both requests still settle within a few ticks — no long-pending
  // promise (which would spin the mocked useDeferredValue render loop under act).
  const afterMicrotasks = <T,>(produce: () => T): Promise<T> =>
    Promise.resolve()
      .then()
      .then()
      .then()
      .then(() => produce())
  // Drains pending microtasks so the stale request provably finishes before we assert,
  // without waiting for React to go idle (the mock's unstable query refs never let it).
  const drainMicrotasks = async () => {
    for (let i = 0; i < 20; i++) await Promise.resolve()
  }

  it('keeps the most recently opened file when an older open request resolves last', async () => {
    const fileA = { ...entry, id: 'file-a', name: 'alpha', ext: 'md' } as unknown as FileEntry
    const fileB = { ...entry, id: 'file-b', name: 'bravo', ext: 'md' } as unknown as FileEntry
    ipcMocks.request.mockImplementation((route: string, input?: unknown) => {
      if (route === 'file.batch_get_physical_paths') {
        const id = (input as { ids: string[] }).ids[0]
        // A (clicked first) settles several ticks later than B (clicked last).
        if (id === 'file-a') return afterMicrotasks(() => ({ 'file-a': '/tmp/alpha.md' }))
        return Promise.resolve({ [id]: '/tmp/bravo.md' })
      }
      if (route === 'file.batch_get_metadata') return Promise.resolve({})
      if (route === 'file.batch_get_dangling_states') return Promise.resolve({})
      return Promise.resolve(input)
    })
    renderFilesPage([fileA, fileB])

    const openButtons = screen.getAllByRole('button', { name: 'files.open' })
    fireEvent.click(openButtons[0]) // A — the stale, slower request
    fireEvent.click(openButtons[1]) // B — the latest selection

    // B (latest) resolves first and is shown.
    await waitFor(() => {
      expect(screen.getByRole('region', { name: 'bravo.md' })).toBeInTheDocument()
    })

    // A (stale) resolves last and must NOT overwrite B.
    await drainMicrotasks()
    expect(filePreviewMocks.render).not.toHaveBeenCalledWith(expect.objectContaining({ filePath: '/tmp/alpha.md' }))
    expect(screen.getByRole('region', { name: 'bravo.md' })).toBeInTheDocument()
  })

  it('suppresses a stale open error after a newer open has already succeeded', async () => {
    const errorSpy = vi.spyOn(loggerService, 'error').mockImplementation(() => undefined)
    const fileA = { ...entry, id: 'file-a', name: 'alpha', ext: 'md' } as unknown as FileEntry
    const fileB = { ...entry, id: 'file-b', name: 'bravo', ext: 'md' } as unknown as FileEntry
    ipcMocks.request.mockImplementation((route: string, input?: unknown) => {
      if (route === 'file.batch_get_physical_paths') {
        const id = (input as { ids: string[] }).ids[0]
        // A (clicked first) rejects several ticks later than B (clicked last) succeeds.
        if (id === 'file-a')
          return afterMicrotasks(() => {
            throw new Error('resolution failed')
          })
        return Promise.resolve({ [id]: '/tmp/bravo.md' })
      }
      if (route === 'file.batch_get_metadata') return Promise.resolve({})
      if (route === 'file.batch_get_dangling_states') return Promise.resolve({})
      return Promise.resolve(input)
    })
    renderFilesPage([fileA, fileB])

    const openButtons = screen.getAllByRole('button', { name: 'files.open' })
    fireEvent.click(openButtons[0]) // A — the stale, slower request
    fireEvent.click(openButtons[1]) // B — the latest selection

    // B (latest) succeeds first.
    await waitFor(() => {
      expect(screen.getByRole('region', { name: 'bravo.md' })).toBeInTheDocument()
    })

    // A (stale) rejects last — its error must not surface over the new preview.
    await drainMicrotasks()
    expect(toast.error).not.toHaveBeenCalled()
    expect(errorSpy).not.toHaveBeenCalledWith('Failed to open file preview', expect.any(Error))
    expect(screen.getByRole('region', { name: 'bravo.md' })).toBeInTheDocument()
  })

  it('routes mixed active delete to trash internal files and remove external entries', async () => {
    ipcMocks.request.mockImplementation((route: string, input?: unknown) => {
      if (route === 'file.batch_get_metadata') return Promise.resolve({})
      if (route === 'file.batch_get_physical_paths') return Promise.resolve({})
      if (route === 'file.batch_get_dangling_states') return Promise.resolve({})
      if (route === 'file.batch_trash') return Promise.resolve({ succeeded: [entry.id], failed: [] })
      if (route === 'file.batch_remove_from_library') {
        return Promise.resolve({ succeeded: [externalEntry.id], failed: [] })
      }
      if (route === 'file.batch_restore') {
        return Promise.resolve({ succeeded: (input as { ids: string[] }).ids, failed: [] })
      }
      return Promise.resolve(input)
    })
    const refetchStats = vi.fn().mockResolvedValue(undefined)
    mockFiles([entry, externalEntry])
    mockFileStats(statsForEntries([entry, externalEntry]), refetchStats)
    render(<FilesPage />)

    selectFileAt(0)
    selectFileAt(1)
    fireEvent.keyDown(document, { key: 'Delete' })

    await waitFor(() => {
      expect(popup.confirm).toHaveBeenCalledWith(
        expect.objectContaining({
          cancelText: 'common.cancel',
          okText: 'files.delete_or_remove',
          title: 'files.delete_or_remove_confirm.title'
        })
      )
      expect(ipcMocks.request).toHaveBeenCalledWith('file.batch_trash', { ids: [entry.id] })
      expect(ipcMocks.request).toHaveBeenCalledWith('file.batch_remove_from_library', { ids: [externalEntry.id] })
      expect(refetchStats).toHaveBeenCalled()
    })

    const content = vi.mocked(popup.confirm).mock.calls.at(-1)?.[0].content
    render(<>{content}</>)
    expect(screen.getByText('Move 1 internal files to Recycle Bin')).toBeInTheDocument()
    expect(screen.getByText('Remove 1 external files from Library; files on disk are unaffected')).toBeInTheDocument()
    expect(recycleBinFeedbackMocks.showRecycleBinBatchUndo).toHaveBeenCalledWith({
      itemCount: 1,
      onUndo: expect.any(Function)
    })

    await recycleBinFeedbackMocks.showRecycleBinBatchUndo.mock.calls.at(-1)?.[0].onUndo()
    expect(ipcMocks.request).toHaveBeenCalledWith('file.batch_restore', { ids: [entry.id] })
  })

  it('does not mutate files when the user cancels the confirmation', async () => {
    vi.mocked(popup.confirm).mockResolvedValueOnce(false)
    renderFilesPage([externalEntry])

    selectFileAt(0)
    fireEvent.keyDown(document, { key: 'Delete' })

    await waitFor(() => expect(popup.confirm).toHaveBeenCalledTimes(1))
    expect(ipcMocks.request).not.toHaveBeenCalledWith('file.batch_remove_from_library', expect.anything())
    expect(recycleBinFeedbackMocks.showRecycleBinBatchUndo).not.toHaveBeenCalled()
  })

  it('disables every visible delete entry while an internal trash mutation is pending, then allows another delete', async () => {
    const secondEntry = { ...entry, id: 'file-2', name: 'notes' }
    const firstTrash = deferred<{ succeeded: string[]; failed: [] }>()
    ipcMocks.request.mockImplementation((route: string, input?: unknown) => {
      if (route === 'file.batch_get_metadata') return Promise.resolve({})
      if (route === 'file.batch_get_physical_paths') return Promise.resolve({})
      if (route === 'file.batch_get_dangling_states') return Promise.resolve({})
      if (route === 'file.batch_trash') {
        const ids = (input as { ids: string[] }).ids
        return ids[0] === entry.id ? firstTrash.promise : Promise.resolve({ succeeded: ids, failed: [] })
      }
      return Promise.resolve(input)
    })
    renderFilesPage([entry, secondEntry])
    selectFileAt(0)

    fireEvent.keyDown(document, { key: 'Delete' })

    await waitFor(() => {
      expect(popup.confirm).not.toHaveBeenCalled()
      expect(ipcMocks.request).toHaveBeenCalledWith('file.batch_trash', { ids: [entry.id] })
      expect(screen.getByRole('button', { name: 'files.actions' })).toBeDisabled()
      for (const button of screen.getAllByRole('button', { name: 'files.delete.label' })) {
        expect(button).toBeDisabled()
      }
    })
    fireEvent.keyDown(document, { key: 'Delete' })
    expect(ipcMocks.request.mock.calls.filter(([route]) => route === 'file.batch_trash')).toHaveLength(1)
    expect(screen.getByRole('button', { name: 'files.actions' })).toBeDisabled()
    fireEvent.click(screen.getAllByRole('button', { name: 'files.delete.label' })[1])
    expect(ipcMocks.request.mock.calls.filter(([route]) => route === 'file.batch_trash')).toHaveLength(1)

    firstTrash.resolve({ succeeded: [entry.id], failed: [] })
    await waitFor(() => {
      expect(screen.getAllByRole('button', { name: 'files.delete.label' })[1]).toBeEnabled()
    })

    fireEvent.click(screen.getAllByRole('button', { name: 'files.delete.label' })[1])
    await waitFor(() => {
      expect(popup.confirm).not.toHaveBeenCalled()
      expect(ipcMocks.request).toHaveBeenCalledWith('file.batch_trash', { ids: [secondEntry.id] })
    })
  })

  it('imports selected files from the visible upload button', async () => {
    const refetchStats = vi.fn().mockResolvedValue(undefined)
    const fileApi = window.api.file as typeof window.api.file & {
      select: ReturnType<typeof vi.fn<(...args: any[]) => any>>
    }
    fileApi.select = vi.fn().mockResolvedValue([{ path: '/tmp/import-from-button.md' }])
    mockFiles([entry])
    mockFileStats(statsForEntries([entry]), refetchStats)
    render(<FilesPage />)

    fireEvent.click(screen.getByText('files.upload'))

    await waitFor(() => {
      expect(fileApi.select).toHaveBeenCalledWith({
        properties: ['openFile', 'multiSelections'],
        filters: [{ name: 'files.all', extensions: ['*'] }]
      })
      expect(ipcMocks.request).toHaveBeenCalledWith('file.batch_create_internal_entries', {
        items: [{ source: 'path', path: '/tmp/import-from-button.md', cleanupPolicy: 'manual' }]
      })
      expect(refetchStats).toHaveBeenCalled()
    })
  })

  it('imports selected files from a type category view', async () => {
    const fileApi = window.api.file as typeof window.api.file & { select: ReturnType<typeof vi.fn> }
    fileApi.select = vi.fn().mockResolvedValue([{ path: '/tmp/import-from-text-category.md' }])
    mockFiles([entry])
    mockFileStats(statsForEntries([entry]), vi.fn().mockResolvedValue(undefined))
    render(<FilesPage />)

    fireEvent.click(screen.getByText('files.text'))
    fireEvent.click(screen.getByText('files.upload'))

    await waitFor(() => {
      expect(ipcMocks.request).toHaveBeenCalledWith('file.batch_create_internal_entries', {
        items: [{ source: 'path', path: '/tmp/import-from-text-category.md', cleanupPolicy: 'manual' }]
      })
    })
  })

  it('selects all visible files from the header checkbox and exposes batch delete', async () => {
    const secondEntry = { ...entry, id: 'file-2', name: 'notes' }
    ipcMocks.request.mockImplementation((route: string, input?: unknown) => {
      if (route === 'file.batch_get_metadata') return Promise.resolve({})
      if (route === 'file.batch_get_physical_paths') return Promise.resolve({})
      if (route === 'file.batch_get_dangling_states') return Promise.resolve({})
      if (route === 'file.batch_trash') {
        return Promise.resolve({ succeeded: (input as { ids: string[] }).ids, failed: [] })
      }
      return Promise.resolve(input)
    })
    renderFilesPage([entry, secondEntry])

    fireEvent.click(screen.getByRole('checkbox', { name: 'files.select_all' }))
    fireEvent.click(screen.getByText(/files.delete.label/))

    await waitFor(() => {
      expect(ipcMocks.request).toHaveBeenCalledWith('file.batch_trash', { ids: [entry.id, secondEntry.id] })
    })
    expect(popup.confirm).not.toHaveBeenCalled()
    expect(recycleBinFeedbackMocks.showRecycleBinBatchUndo).toHaveBeenCalledWith({
      itemCount: 2,
      onUndo: expect.any(Function)
    })
  })

  it('selects the visible range when Shift-clicking a file checkbox', async () => {
    const secondEntry = { ...entry, id: 'file-2', name: 'notes' }
    const thirdEntry = { ...entry, id: 'file-3', name: 'summary' }
    renderFilesPage([entry, secondEntry, thirdEntry])
    const user = userEvent.setup()
    const checkboxes = screen.getAllByRole('checkbox', { name: 'files.select_file' })

    await user.click(checkboxes[0])
    await user.keyboard('{Shift>}')
    await user.click(checkboxes[2])
    await user.keyboard('{/Shift}')

    for (const checkbox of checkboxes) {
      expect(checkbox).toBeChecked()
    }
  })

  it('starts a new selection anchor after clearing the previous selection', async () => {
    const secondEntry = { ...entry, id: 'file-2', name: 'notes' }
    const thirdEntry = { ...entry, id: 'file-3', name: 'summary' }
    renderFilesPage([entry, secondEntry, thirdEntry])
    const user = userEvent.setup()
    const checkboxes = screen.getAllByRole('checkbox', { name: 'files.select_file' })

    await user.click(checkboxes[0])
    await user.click(checkboxes[0])
    await user.keyboard('{Shift>}')
    await user.click(checkboxes[2])
    await user.keyboard('{/Shift}')

    expect(checkboxes[0]).not.toBeChecked()
    expect(checkboxes[1]).not.toBeChecked()
    expect(checkboxes[2]).toBeChecked()
  })

  it('does not change selection when opening a row context menu', () => {
    const secondEntry = { ...entry, id: 'file-2', name: 'notes' }
    renderFilesPage([entry, secondEntry])

    const checkboxes = screen.getAllByRole('checkbox', { name: 'files.select_file' })
    fireEvent.click(checkboxes[0])
    fireEvent.contextMenu(screen.getByText('notes.md'))

    expect(checkboxes[0]).toBeChecked()
    expect(checkboxes[1]).not.toBeChecked()
  })

  it('starts rename from the visible row action button', () => {
    vi.useFakeTimers()
    renderFilesPage()

    fireEvent.click(screen.getByLabelText('files.rename'))

    const input = screen.getByDisplayValue<HTMLInputElement>('report.md')
    act(() => {
      vi.runOnlyPendingTimers()
    })

    expect(input).toHaveFocus()
  })

  it('chunks mixed-origin delete mutations independently by origin', async () => {
    const entries = [
      ...Array.from({ length: 501 }, (_, index) => bulkEntry('internal', index)),
      ...Array.from({ length: 501 }, (_, index) => bulkEntry('external', index))
    ]
    renderFilesPage(entries)

    fireEvent.click(screen.getByRole('checkbox', { name: 'files.select_all' }))
    fireEvent.keyDown(document, { key: 'Delete' })

    await waitFor(() => {
      const trashCalls = ipcMocks.request.mock.calls.filter(([route]) => route === 'file.batch_trash')
      const removeFromLibraryCalls = ipcMocks.request.mock.calls.filter(
        ([route]) => route === 'file.batch_remove_from_library'
      )

      expect(trashCalls).toHaveLength(2)
      expect(removeFromLibraryCalls).toHaveLength(2)
      expect((trashCalls[0][1] as { ids: string[] }).ids).toHaveLength(500)
      expect((trashCalls[1][1] as { ids: string[] }).ids).toHaveLength(1)
      expect((removeFromLibraryCalls[0][1] as { ids: string[] }).ids).toHaveLength(500)
      expect((removeFromLibraryCalls[1][1] as { ids: string[] }).ids).toHaveLength(1)
    })
  })

  it('keeps the successful first file-trash chunk undoable when the second chunk rejects', async () => {
    const entries = Array.from({ length: 501 }, (_, index) => bulkEntry('internal', index))
    ipcMocks.request.mockImplementation((route: string, input?: unknown) => {
      if (route === 'file.batch_get_metadata') return Promise.resolve({})
      if (route === 'file.batch_get_dangling_states') return Promise.resolve({})
      if (route === 'file.batch_trash') {
        const ids = (input as { ids: string[] }).ids
        return ids.length === 1
          ? Promise.reject(new Error('second chunk unavailable'))
          : Promise.resolve({ succeeded: ids, failed: [] })
      }
      return Promise.resolve(input)
    })
    renderFilesPage(entries)

    fireEvent.click(screen.getByRole('checkbox', { name: 'files.select_all' }))
    fireEvent.keyDown(document, { key: 'Delete' })

    await waitFor(() => {
      expect(toast.error).toHaveBeenCalledOnce()
      expect(toast.error).toHaveBeenCalledWith(
        expect.objectContaining({
          cause: expect.objectContaining({ message: 'second chunk unavailable' }),
          data: expect.objectContaining({
            errorContext: expect.objectContaining({
              operation: 'file.delete',
              recordId: entries[500].id,
              source: 'files'
            })
          }),
          title: 'files.error.delete_partial_failed'
        })
      )
      expect(recycleBinFeedbackMocks.showRecycleBinBatchUndo).toHaveBeenCalledWith({
        itemCount: 500,
        onUndo: expect.any(Function)
      })
    })
    const trashCalls = ipcMocks.request.mock.calls.filter(([route]) => route === 'file.batch_trash')
    expect(trashCalls).toEqual([
      ['file.batch_trash', { ids: entries.slice(0, 500).map((file) => file.id) }],
      ['file.batch_trash', { ids: [entries[500].id] }]
    ])
  })

  it('shows a toast when delete partially fails', async () => {
    ipcMocks.request.mockImplementation((route: string, input?: unknown) => {
      if (route === 'file.batch_get_metadata') return Promise.resolve({})
      if (route === 'file.batch_get_dangling_states') return Promise.resolve({})
      if (route === 'file.batch_trash') {
        return Promise.resolve({ succeeded: [], failed: [{ id: entry.id, error: 'denied' }] })
      }
      return Promise.resolve(input)
    })
    renderFilesPage()

    selectFileAt(0)
    fireEvent.keyDown(document, { key: 'Delete' })

    await waitFor(() => {
      expect(toast.error).toHaveBeenCalledWith(
        expect.objectContaining({
          cause: 'denied',
          data: expect.objectContaining({
            errorContext: expect.objectContaining({
              message: 'denied',
              operation: 'file.delete',
              recordId: entry.id,
              source: 'files'
            })
          }),
          title: 'files.error.delete_partial_failed'
        })
      )
    })
    expect(recycleBinFeedbackMocks.showRecycleBinBatchUndo).not.toHaveBeenCalled()
  })

  it('refreshes and reports one info toast when failed trash items are already in the Recycle Bin', async () => {
    const secondEntry = { ...entry, id: 'file-2', name: 'notes' }
    ipcMocks.request.mockImplementation((route: string) => {
      if (route === 'file.batch_get_metadata') return Promise.resolve({})
      if (route === 'file.batch_get_physical_paths') return Promise.resolve({})
      if (route === 'file.batch_get_dangling_states') return Promise.resolve({})
      if (route === 'file.batch_trash') {
        return Promise.resolve({
          succeeded: [],
          failed: [
            { id: entry.id, error: 'not active' },
            { id: secondEntry.id, error: 'not active' }
          ]
        })
      }
      return Promise.resolve({ succeeded: [], failed: [] })
    })
    vi.mocked(dataApiService.get).mockImplementation(async (path) => {
      const staleEntry = path.endsWith(secondEntry.id) ? secondEntry : entry
      return { ...staleEntry, deletedAt: 1_900_000_000_000 } as never
    })
    const { refresh, refetchStats } = renderFilesPage([entry, secondEntry])

    fireEvent.click(screen.getByRole('checkbox', { name: 'files.select_all' }))
    fireEvent.keyDown(document, { key: 'Delete' })

    await waitFor(() => expect(toast.info).toHaveBeenCalledWith('recycle_bin.already_moved'))
    expect(toast.info).toHaveBeenCalledOnce()
    expect(toast.error).not.toHaveBeenCalled()
    expect(recycleBinFeedbackMocks.showRecycleBinBatchUndo).not.toHaveBeenCalled()
    expect(refresh).toHaveBeenCalledOnce()
    expect(refetchStats).toHaveBeenCalledOnce()
    expect(refresh.mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(dataApiService.get).mock.invocationCallOrder[0])
    for (const checkbox of screen.getAllByRole('checkbox', { name: 'files.select_file' })) {
      expect(checkbox).not.toBeChecked()
    }
  })

  it('offers Undo only for the internal file IDs actually moved to the Recycle Bin', async () => {
    const secondEntry = { ...entry, id: 'file-2', name: 'notes' }
    ipcMocks.request.mockImplementation((route: string, input?: unknown) => {
      if (route === 'file.batch_get_metadata') return Promise.resolve({})
      if (route === 'file.batch_get_physical_paths') return Promise.resolve({})
      if (route === 'file.batch_get_dangling_states') return Promise.resolve({})
      if (route === 'file.batch_trash') {
        return Promise.resolve({ succeeded: [entry.id], failed: [{ id: secondEntry.id, error: 'stale' }] })
      }
      if (route === 'file.batch_restore') {
        return Promise.resolve({ succeeded: (input as { ids: string[] }).ids, failed: [] })
      }
      return Promise.resolve(input)
    })
    vi.mocked(dataApiService.get).mockResolvedValue({ ...secondEntry, deletedAt: 1_900_000_000_000 })
    renderFilesPage([entry, secondEntry])

    fireEvent.click(screen.getByRole('checkbox', { name: 'files.select_all' }))
    fireEvent.keyDown(document, { key: 'Delete' })

    await waitFor(() => {
      expect(recycleBinFeedbackMocks.showRecycleBinBatchUndo).toHaveBeenCalledWith({
        itemCount: 1,
        onUndo: expect.any(Function)
      })
    })
    await waitFor(() => {
      const checkboxes = screen.getAllByRole('checkbox', { name: 'files.select_file' })
      expect(checkboxes[0]).not.toBeChecked()
      expect(checkboxes[1]).not.toBeChecked()
    })
    expect(toast.info).toHaveBeenCalledOnce()
    expect(toast.info).toHaveBeenCalledWith('recycle_bin.already_moved')
    expect(toast.error).not.toHaveBeenCalled()

    await recycleBinFeedbackMocks.showRecycleBinBatchUndo.mock.calls.at(-1)?.[0].onUndo()
    expect(ipcMocks.request).toHaveBeenCalledWith('file.batch_restore', { ids: [entry.id] })
    expect(ipcMocks.request).not.toHaveBeenCalledWith('file.batch_restore', { ids: [entry.id, secondEntry.id] })
  })

  it('counts failed Undo items as restored only when refresh finds them active and internal', async () => {
    const alreadyActive = { ...entry, id: 'file-active', name: 'active' }
    const missing = { ...entry, id: 'file-missing', name: 'missing' }
    const stillTrashed = { ...entry, id: 'file-trashed', name: 'trashed' }
    const entries = [entry, alreadyActive, missing, stillTrashed]
    const restoreFailures = [
      { id: alreadyActive.id, error: 'already active' },
      { id: missing.id, error: 'missing' },
      { id: stillTrashed.id, error: 'still trashed' }
    ]
    ipcMocks.request.mockImplementation((route: string, input?: unknown) => {
      if (route === 'file.batch_get_metadata') return Promise.resolve({})
      if (route === 'file.batch_get_physical_paths') return Promise.resolve({})
      if (route === 'file.batch_get_dangling_states') return Promise.resolve({})
      if (route === 'file.batch_trash') {
        return Promise.resolve({ succeeded: entries.map((file) => file.id), failed: [] })
      }
      if (route === 'file.batch_restore') {
        return Promise.resolve({ succeeded: [entry.id], failed: restoreFailures })
      }
      return Promise.resolve(input)
    })
    const { refresh, refetchStats } = renderFilesPage(entries)

    fireEvent.click(screen.getByRole('checkbox', { name: 'files.select_all' }))
    fireEvent.keyDown(document, { key: 'Delete' })
    await waitFor(() => expect(recycleBinFeedbackMocks.showRecycleBinBatchUndo).toHaveBeenCalledOnce())
    refresh.mockClear()
    refetchStats.mockClear()
    vi.mocked(dataApiService.get)
      .mockReset()
      .mockImplementation((path) => {
        if (path.endsWith(alreadyActive.id)) return Promise.resolve(alreadyActive as never)
        if (path.endsWith(stillTrashed.id)) {
          return Promise.resolve({ ...stillTrashed, deletedAt: 1_900_000_000_000 } as never)
        }
        return Promise.reject(DataApiErrorFactory.notFound('FileEntry', missing.id))
      })

    const result = await recycleBinFeedbackMocks.showRecycleBinBatchUndo.mock.calls.at(-1)?.[0].onUndo()

    expect(result).toEqual({
      restored: [entry.id, alreadyActive.id],
      failed: restoreFailures.slice(1)
    })
    expect(refresh).toHaveBeenCalledOnce()
    expect(refetchStats).toHaveBeenCalledOnce()
    expect(dataApiService.get).toHaveBeenCalledTimes(3)
    expect(vi.mocked(dataApiService.get).mock.calls.map(([path]) => path)).toEqual(
      restoreFailures.map(({ id }) => `/files/entries/${id}`)
    )
    expect(refresh.mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(dataApiService.get).mock.invocationCallOrder[0])
  })

  it('shows one partial-failure toast for mixed-origin delete failures', async () => {
    ipcMocks.request.mockImplementation((route: string, input?: unknown) => {
      if (route === 'file.batch_get_metadata') return Promise.resolve({})
      if (route === 'file.batch_get_dangling_states') return Promise.resolve({})
      if (route === 'file.batch_trash') {
        return Promise.resolve({ succeeded: [], failed: [{ id: entry.id, error: 'trash denied' }] })
      }
      if (route === 'file.batch_remove_from_library') {
        return Promise.resolve({ succeeded: [], failed: [{ id: externalEntry.id, error: 'remove denied' }] })
      }
      return Promise.resolve(input)
    })
    renderFilesPage([entry, externalEntry])

    selectFileAt(0)
    selectFileAt(1)
    fireEvent.keyDown(document, { key: 'Delete' })

    await waitFor(() => {
      expect(toast.error).toHaveBeenCalledTimes(1)
      expect(toast.error).toHaveBeenCalledWith(
        expect.objectContaining({
          cause: 'trash denied\nremove denied',
          title: 'files.error.delete_partial_failed'
        })
      )
    })
    expect(JSON.stringify(vi.mocked(toast.error).mock.calls)).not.toContain('/tmp/')
    expect(recycleBinFeedbackMocks.showRecycleBinBatchUndo).not.toHaveBeenCalled()
  })

  // A reconciled trash request error must not be filed as the cause of the external item's failure.
  it('reports the external removal failure with its own cause after the trash request is reconciled', async () => {
    ipcMocks.request.mockImplementation((route: string, input?: unknown) => {
      if (route === 'file.batch_get_metadata') return Promise.resolve({})
      if (route === 'file.batch_get_physical_paths') return Promise.resolve({})
      if (route === 'file.batch_get_dangling_states') return Promise.resolve({})
      if (route === 'file.batch_trash') return Promise.reject(new Error('trash request lost'))
      if (route === 'file.batch_remove_from_library') {
        return Promise.resolve({ succeeded: [], failed: [{ id: externalEntry.id, error: 'remove denied' }] })
      }
      return Promise.resolve(input)
    })
    vi.mocked(dataApiService.get).mockImplementation(async (path) => {
      if (path.endsWith(entry.id)) return { ...entry, deletedAt: 1_900_000_000_000 } as never
      return externalEntry as never
    })
    renderFilesPage([entry, externalEntry])

    selectFileAt(0)
    selectFileAt(1)
    fireEvent.keyDown(document, { key: 'Delete' })

    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1))
    expect(toast.error).toHaveBeenCalledWith(
      expect.objectContaining({
        cause: 'remove denied',
        data: expect.objectContaining({
          errorContext: expect.objectContaining({
            message: 'remove denied',
            operation: 'file.delete',
            recordId: externalEntry.id
          })
        })
      })
    )
  })

  it('shows a toast when delete rejects', async () => {
    ipcMocks.request.mockImplementation((route: string, input?: unknown) => {
      if (route === 'file.batch_get_metadata') return Promise.resolve({})
      if (route === 'file.batch_get_dangling_states') return Promise.resolve({})
      if (route === 'file.batch_trash') return Promise.reject(new Error('delete failed'))
      return Promise.resolve(input)
    })
    renderFilesPage()

    selectFileAt(0)
    fireEvent.keyDown(document, { key: 'Delete' })

    await waitFor(() => {
      expect(toast.error).toHaveBeenCalledWith(
        expect.objectContaining({
          cause: expect.objectContaining({ message: 'delete failed' }),
          data: expect.objectContaining({
            errorContext: expect.objectContaining({
              message: 'delete failed',
              operation: 'file.delete',
              recordId: entry.id,
              source: 'files'
            })
          }),
          title: 'files.error.delete_failed'
        })
      )
    })
    expect(recycleBinFeedbackMocks.showRecycleBinBatchUndo).not.toHaveBeenCalled()
  })

  it('strips the current extension when renaming inline', async () => {
    renderFilesPage()

    selectFileAt(0)
    fireEvent.keyDown(document, { key: 'Enter' })
    const input = screen.getByDisplayValue('report.md')
    fireEvent.change(input, { target: { value: 'summary.md' } })
    fireEvent.blur(input)

    await waitFor(() => {
      expect(ipcMocks.request).toHaveBeenCalledWith('file.rename', { id: entry.id, newName: 'summary' })
    })
  })

  it('does not rename when stripping the current extension leaves an empty name', () => {
    renderFilesPage()

    selectFileAt(0)
    fireEvent.keyDown(document, { key: 'Enter' })
    const input = screen.getByDisplayValue('report.md')
    fireEvent.change(input, { target: { value: '   .md' } })
    fireEvent.blur(input)

    expect(ipcMocks.request).not.toHaveBeenCalledWith('file.rename', expect.anything())
  })

  it('shows a toast when rename rejects', async () => {
    ipcMocks.request.mockImplementation((route: string, input?: unknown) => {
      if (route === 'file.batch_get_metadata') return Promise.resolve({})
      if (route === 'file.batch_get_dangling_states') return Promise.resolve({})
      if (route === 'file.rename') return Promise.reject(new Error('rename failed'))
      return Promise.resolve(input)
    })
    renderFilesPage()

    selectFileAt(0)
    fireEvent.keyDown(document, { key: 'Enter' })
    const input = screen.getByDisplayValue('report.md')
    fireEvent.change(input, { target: { value: 'summary.md' } })
    fireEvent.blur(input)

    await waitFor(() => {
      expect(toast.error).toHaveBeenCalledWith(
        expect.objectContaining({
          cause: expect.objectContaining({ message: 'rename failed' }),
          data: expect.objectContaining({
            errorContext: expect.objectContaining({
              message: 'rename failed',
              operation: 'file.rename',
              recordId: entry.id,
              source: 'files'
            })
          }),
          title: 'files.error.rename_failed'
        })
      )
    })
  })

  it('imports dropped files through file.batch_create_internal_entries', async () => {
    const refetchStats = vi.fn().mockResolvedValue(undefined)
    const fileApi = window.api.file as typeof window.api.file & { getPathForFile: (file: File) => string }
    fileApi.getPathForFile = vi.fn(() => '/tmp/import.md')
    mockFiles([entry])
    mockFileStats(statsForEntries([entry]), refetchStats)
    render(<FilesPage />)

    fireEvent.drop(screen.getByText('report.md'), {
      dataTransfer: { files: [new File(['content'], 'import.md', { type: 'text/markdown' })] }
    })

    await waitFor(() => {
      expect(ipcMocks.request).toHaveBeenCalledWith('file.batch_create_internal_entries', {
        items: [{ source: 'path', path: '/tmp/import.md', cleanupPolicy: 'manual' }]
      })
      expect(refetchStats).toHaveBeenCalled()
    })
  })

  it('chunks dropped file imports at the create-route batch cap', async () => {
    const fileApi = window.api.file as typeof window.api.file & { getPathForFile: (file: File) => string }
    fileApi.getPathForFile = vi.fn((file: File) => `/tmp/${file.name}`)
    renderFilesPage()

    const files = Array.from(
      { length: 101 },
      (_, index) => new File(['content'], `import-${index}.md`, { type: 'text/markdown' })
    )
    fireEvent.drop(screen.getByText('report.md'), { dataTransfer: { files } })

    await waitFor(() => {
      const createCalls = ipcMocks.request.mock.calls.filter(
        ([route]) => route === 'file.batch_create_internal_entries'
      )
      expect(createCalls).toHaveLength(2)
      expect((createCalls[0][1] as { items: unknown[] }).items).toHaveLength(100)
      expect((createCalls[1][1] as { items: unknown[] }).items).toHaveLength(1)
    })
  })

  it('shows a toast when import partially fails', async () => {
    const fileApi = window.api.file as typeof window.api.file & { getPathForFile: (file: File) => string }
    fileApi.getPathForFile = vi.fn(() => '/tmp/import.md')
    ipcMocks.request.mockImplementation((route: string, input?: unknown) => {
      if (route === 'file.batch_get_metadata') return Promise.resolve({})
      if (route === 'file.batch_get_dangling_states') return Promise.resolve({})
      if (route === 'file.batch_create_internal_entries') {
        return Promise.resolve({ succeeded: [], failed: [{ sourceRef: '/tmp/import.md', error: 'denied' }] })
      }
      return Promise.resolve(input)
    })
    renderFilesPage()

    fireEvent.drop(screen.getByText('report.md'), {
      dataTransfer: { files: [new File(['content'], 'import.md', { type: 'text/markdown' })] }
    })

    await waitFor(() => {
      expect(toast.error).toHaveBeenCalledWith(
        expect.objectContaining({
          cause: 'denied',
          data: expect.objectContaining({
            errorContext: expect.objectContaining({ message: 'denied', operation: 'file.import', source: 'files' })
          }),
          title: 'files.error.import_partial_failed'
        })
      )
    })
    expect(JSON.stringify(vi.mocked(toast.error).mock.calls)).not.toContain('/tmp/import.md')
  })

  it('shows a toast when import rejects', async () => {
    const fileApi = window.api.file as typeof window.api.file & { getPathForFile: (file: File) => string }
    fileApi.getPathForFile = vi.fn(() => '/tmp/import.md')
    ipcMocks.request.mockImplementation((route: string, input?: unknown) => {
      if (route === 'file.batch_get_metadata') return Promise.resolve({})
      if (route === 'file.batch_get_dangling_states') return Promise.resolve({})
      if (route === 'file.batch_create_internal_entries') return Promise.reject(new Error('import failed'))
      return Promise.resolve(input)
    })
    renderFilesPage()

    fireEvent.drop(screen.getByText('report.md'), {
      dataTransfer: { files: [new File(['content'], 'import.md', { type: 'text/markdown' })] }
    })

    await waitFor(() => {
      expect(toast.error).toHaveBeenCalledWith(
        expect.objectContaining({
          cause: expect.objectContaining({ message: 'import failed' }),
          data: expect.objectContaining({
            errorContext: expect.objectContaining({ operation: 'file.import', source: 'files' })
          }),
          title: 'files.error.import_failed'
        })
      )
    })
    expect(JSON.stringify(vi.mocked(toast.error).mock.calls)).not.toContain('/tmp/import.md')
  })

  it('shows a missing internal file and removes it from the active list after Delete', async () => {
    ipcMocks.request.mockImplementation((route: string) => {
      if (route === 'file.batch_get_physical_paths') return Promise.resolve({ [entry.id]: '/tmp/report.md' })
      if (route === 'file.batch_get_dangling_states') return Promise.resolve({ [entry.id]: 'missing' })
      if (route === 'file.batch_trash') return Promise.resolve({ succeeded: [entry.id], failed: [] })
      return Promise.resolve({})
    })
    const user = userEvent.setup()
    const { refresh, rerender } = renderFilesPage()
    refresh.mockImplementation(async () => {
      mockFiles([])
      rerender(<FilesPage />)
    })

    expect(await screen.findByText('files.missing')).toHaveAttribute(
      'title',
      'file_preview.unavailable.internal_description'
    )
    const name = screen.getByText('report.md')
    await user.click(name)
    expect(screen.queryByRole('region', { name: 'report.md' })).not.toBeInTheDocument()
    const unavailableActions = ['files.open', 'files.rename', 'files.show_in_folder']
    for (const action of unavailableActions) {
      expect(screen.queryByRole('button', { name: action })).not.toBeInTheDocument()
    }

    fireEvent.contextMenu(name)
    const menu = within(screen.getByTestId('context-menu-content'))
    const deleteItem = menu.getByRole('button', { name: 'files.delete.label' })
    for (const action of ['files.rename', 'files.show_in_folder']) {
      expect(menu.queryByRole('button', { name: action })).not.toBeInTheDocument()
    }
    await user.click(deleteItem)

    await waitFor(() => expect(screen.queryByText('report.md')).not.toBeInTheDocument())
    expect(ipcMocks.request).toHaveBeenCalledWith('file.batch_trash', { ids: [entry.id] })
    expect(popup.confirm).not.toHaveBeenCalled()
  })

  it('keeps missing external files visible so they can be removed from the library', async () => {
    ipcMocks.request.mockImplementation((route: string) => {
      if (route === 'file.batch_get_metadata') return Promise.resolve({})
      if (route === 'file.batch_get_dangling_states') return Promise.resolve({ [externalEntry.id]: 'missing' })
      if (route === 'file.batch_remove_from_library') {
        return Promise.resolve({ succeeded: [externalEntry.id], failed: [] })
      }
      return Promise.resolve({})
    })

    renderFilesPage([externalEntry])

    expect(await screen.findByText('external.txt')).toBeInTheDocument()
    expect(screen.getByText('files.missing')).toBeInTheDocument()
    expect(screen.getByText('files.missing')).not.toHaveAttribute('title')
    expect(screen.queryByLabelText('files.open')).not.toBeInTheDocument()
    expect(screen.queryByLabelText('files.rename')).not.toBeInTheDocument()
    expect(screen.queryByLabelText('files.show_in_folder')).not.toBeInTheDocument()

    fireEvent.contextMenu(screen.getByText('external.txt'))
    expect(screen.queryByText('files.rename')).not.toBeInTheDocument()
    expect(screen.queryByText('files.show_in_folder')).not.toBeInTheDocument()
    fireEvent.click(screen.getByText('files.remove_from_library'))

    await waitFor(() => {
      expect(popup.confirm).toHaveBeenCalledWith({
        cancelText: 'common.cancel',
        content: 'files.remove_from_library_confirm.description',
        okButtonProps: { danger: true },
        okText: 'files.remove_from_library',
        title: 'files.remove_from_library_confirm.title'
      })
      expect(ipcMocks.request).toHaveBeenCalledWith('file.batch_remove_from_library', { ids: [externalEntry.id] })
    })
    expect(recycleBinFeedbackMocks.showRecycleBinBatchUndo).not.toHaveBeenCalled()
  })

  it('keeps image files visible while preview path enrichment is pending', () => {
    ipcMocks.request.mockImplementation((route: string, input?: unknown) => {
      if (route === 'file.batch_get_metadata') return Promise.resolve({})
      if (route === 'file.batch_get_physical_paths') return new Promise(() => {})
      if (route === 'file.batch_get_dangling_states') return Promise.resolve({})
      return Promise.resolve(input)
    })
    renderFilesPage([imageEntry])

    fireEvent.click(screen.getByText('files.image'))

    expect(screen.getByText('photo.png')).toBeInTheDocument()
    expect(screen.queryByText('files.empty.title')).toBeNull()
    expect(screen.queryByText('files.empty.no_match_title')).toBeNull()
  })

  it('keeps image files visible when preview path enrichment fails', async () => {
    const errorSpy = vi.spyOn(loggerService, 'error').mockImplementation(() => undefined)
    ipcMocks.request.mockImplementation((route: string, input?: unknown) => {
      if (route === 'file.batch_get_metadata') return Promise.resolve({})
      if (route === 'file.batch_get_physical_paths') return Promise.reject(new Error('preview path failed'))
      if (route === 'file.batch_get_dangling_states') return Promise.resolve({})
      return Promise.resolve(input)
    })
    renderFilesPage([imageEntry])

    fireEvent.click(screen.getByText('files.image'))

    await waitFor(() => {
      expect(errorSpy).toHaveBeenCalledWith('Failed to load file.batch_get_physical_paths', expect.any(Error))
    })
    expect(screen.getByText('photo.png')).toBeInTheDocument()
    expect(screen.queryByText('files.empty.title')).toBeNull()
    expect(screen.queryByText('files.empty.no_match_title')).toBeNull()
  })

  it('renames an image through its context menu', async () => {
    ipcMocks.request.mockImplementation((route: string, input?: unknown) => {
      if (route === 'file.batch_get_metadata') return Promise.resolve({})
      if (route === 'file.batch_get_physical_paths') return Promise.resolve({ [imageEntry.id]: '/tmp/photo.png' })
      if (route === 'file.batch_get_dangling_states') return Promise.resolve({})
      return Promise.resolve(input)
    })
    renderFilesPage([imageEntry])

    fireEvent.click(screen.getByText('files.image'))

    expect(await screen.findByAltText('photo.png')).toBeInTheDocument()

    fireEvent.contextMenu(screen.getByAltText('photo.png'))
    fireEvent.click(screen.getByText('files.rename'))
    expect(screen.getByDisplayValue('photo.png')).toBeInTheDocument()
  })

  it('opens the shared image preview when clicking an image in the image grid', async () => {
    ipcMocks.request.mockImplementation((route: string, input?: unknown) => {
      if (route === 'file.batch_get_metadata') return Promise.resolve({})
      if (route === 'file.batch_get_physical_paths') return Promise.resolve({ [imageEntry.id]: '/tmp/photo.png' })
      if (route === 'file.batch_get_dangling_states') return Promise.resolve({})
      return Promise.resolve(input)
    })
    renderFilesPage([imageEntry])

    fireEvent.click(screen.getByText('files.image'))
    fireEvent.click(await screen.findByAltText('photo.png'))

    await waitFor(() => {
      expect(imagePreviewMocks.show).toHaveBeenCalledWith('file:///tmp/photo.png')
    })
    expect(filePreviewMocks.render).not.toHaveBeenCalled()
    expect(screen.queryByRole('region', { name: 'photo.png' })).not.toBeInTheDocument()
  })
})
