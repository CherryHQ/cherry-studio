import { renderHook } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { ipcApi } from '@renderer/ipc'
import { type AbsoluteFilePath, FILE_TYPE } from '@shared/types/file'

import { useMessageLeafCapabilities } from '../useMessageLeafCapabilities'

// Keep t() returning raw keys: the renderer setup now initializes real i18n, but
// these assertions embed key strings in the expected display names.
vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: vi.fn() },
  useTranslation: () => ({ t: (key: string) => key })
}))

const { mockPreview, mockSafeOpen, mockLoggerWarn, mockLoggerDebug } = vi.hoisted(() => ({
  mockPreview: vi.fn(),
  mockSafeOpen: vi.fn(),
  mockLoggerWarn: vi.fn(),
  mockLoggerDebug: vi.fn()
}))

vi.mock('@logger', () => ({
  loggerService: {
    withContext: () => ({ warn: mockLoggerWarn, debug: mockLoggerDebug })
  }
}))

vi.mock('../useAttachment', () => ({
  useAttachment: () => ({ preview: mockPreview })
}))

vi.mock('@renderer/utils/file/safeOpen', () => ({
  safeOpen: mockSafeOpen
}))

const mockGetPhysicalPath = vi.fn()

const entryTarget = {
  handle: { kind: 'entry', entryId: '019606a0-0000-7000-8000-000000000001' },
  name: 'notes.txt',
  ext: '.txt'
} as const
const pathTarget = {
  handle: { kind: 'path', path: '/tmp/a.txt' as AbsoluteFilePath },
  name: 'a.txt',
  ext: '.txt'
} as const

describe('useMessageLeafCapabilities', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockSafeOpen.mockResolvedValue(undefined)
    vi.stubGlobal(
      'window',
      Object.assign(globalThis.window, {
        api: {
          ipcApi: {
            request: async (route: string, input: unknown) =>
              route === 'file.get_physical_path' ? { ok: true, data: await mockGetPhysicalPath(input) } : undefined
          }
        }
      })
    )
  })

  it('only delivers numeric MCP progress for the subscribed call and topic', () => {
    const listeners = new Set<(data: unknown) => void>()
    const subscription = vi.spyOn(ipcApi, 'on').mockImplementation((event, callback) => {
      if (event === 'mcp.tool.call_progress') listeners.add(callback)
      return () => listeners.delete(callback)
    })
    try {
      const { result } = renderHook(() => useMessageLeafCapabilities({ partsByMessageId: {} }))
      const progress = vi.fn()
      const unsubscribe = result.current.subscribeToolProgress?.('call_0', progress, 'topic-A')
      for (const listener of listeners) {
        listener({ callId: 'call_0', topicId: 'topic-B', progress: 0.2 })
        listener({ callId: 'call_1', topicId: 'topic-A', progress: 0.3 })
        listener({ callId: 'call_0', topicId: 'topic-A', progress: -1 })
        listener({ callId: 'call_0', topicId: 'topic-A', progress: 0.5 })
        listener({ callId: 'call_0', progress: 0.8 })
      }
      expect(progress.mock.calls).toEqual([[0.5], [0.8]])
      unsubscribe?.()
    } finally {
      subscription.mockRestore()
    }
  })

  it('hands the attachment handle to safeOpen untouched', async () => {
    const { result } = renderHook(() => useMessageLeafCapabilities({ partsByMessageId: {} }))

    await result.current.openFile?.(pathTarget)

    expect(mockSafeOpen).toHaveBeenCalledWith({ kind: 'path', path: '/tmp/a.txt' })
  })

  it('previews text from the path a path handle already carries', async () => {
    const { result } = renderHook(() => useMessageLeafCapabilities({ partsByMessageId: {} }))

    await result.current.previewFile?.(pathTarget)

    expect(mockPreview).toHaveBeenCalledWith('/tmp/a.txt', 'a.txt', FILE_TYPE.TEXT, '.txt', undefined)
    expect(mockSafeOpen).not.toHaveBeenCalled()
  })

  it('threads the initiating opener through to the text preview', async () => {
    const opener = document.createElement('button')
    const { result } = renderHook(() => useMessageLeafCapabilities({ partsByMessageId: {} }))

    await result.current.previewFile?.(pathTarget, opener)

    expect(mockPreview).toHaveBeenCalledWith('/tmp/a.txt', 'a.txt', FILE_TYPE.TEXT, '.txt', opener)
    expect(mockSafeOpen).not.toHaveBeenCalled()
  })

  // The renderer must never derive this path itself; Main resolves the entry.
  it('asks Main to resolve an entry handle before previewing text', async () => {
    mockGetPhysicalPath.mockResolvedValue('/data/Application Support/notes.txt')
    const { result } = renderHook(() => useMessageLeafCapabilities({ partsByMessageId: {} }))

    await result.current.previewFile?.(entryTarget)

    expect(mockGetPhysicalPath).toHaveBeenCalledWith({ id: '019606a0-0000-7000-8000-000000000001' })
    expect(mockPreview).toHaveBeenCalledWith(
      '/data/Application Support/notes.txt',
      'notes.txt',
      FILE_TYPE.TEXT,
      '.txt',
      undefined
    )
  })

  it('falls back to opening the file when the entry has no resolvable path', async () => {
    mockGetPhysicalPath.mockRejectedValue(new Error('gone'))
    const { result } = renderHook(() => useMessageLeafCapabilities({ partsByMessageId: {} }))

    await result.current.previewFile?.(entryTarget)

    expect(mockPreview).not.toHaveBeenCalled()
    expect(mockSafeOpen).toHaveBeenCalledWith(entryTarget.handle)
  })

  it('opens non-text attachments instead of rendering them inline', async () => {
    const { result } = renderHook(() => useMessageLeafCapabilities({ partsByMessageId: {} }))

    await result.current.previewFile?.({ ...pathTarget, name: 'file.pdf', ext: '.pdf' })

    expect(mockSafeOpen).toHaveBeenCalledWith({ kind: 'path', path: '/tmp/a.txt' })
    expect(mockPreview).not.toHaveBeenCalled()
  })
})

it('sends application links through the typed main route while preserving web window.open', async () => {
  const request = vi.fn().mockResolvedValue({ ok: true, data: undefined })
  Object.assign(window.api, { ipcApi: { request } })
  const open = vi.spyOn(window, 'open').mockImplementation(() => null)
  const { result } = renderHook(() => useMessageLeafCapabilities({ partsByMessageId: {} }))
  await result.current.openExternalUrl?.('obsidian://new?file=Note')
  expect(request).toHaveBeenCalledExactlyOnceWith('system.shell.open_external_website', 'obsidian://new?file=Note')
  expect(open).not.toHaveBeenCalled()
  await result.current.openExternalUrl?.('http://example.test')
  expect(open).toHaveBeenCalledExactlyOnceWith('http://example.test', '_blank', 'noopener,noreferrer')
  open.mockRestore()
})
