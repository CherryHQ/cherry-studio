import { act, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { AbsoluteFilePath, FileStat } from '@shared/types/file'

import { invalidateFileStatCache, resetFileStatCache, useFileStat } from '../useFileStat'

const requestMock = vi.hoisted(() => vi.fn())

vi.mock('@renderer/ipc', () => ({
  ipcApi: {
    request: requestMock
  }
}))

const FILE_STAT: FileStat = { kind: 'file', size: 128, createdAt: 1000, modifiedAt: 2000 }
const DIR_STAT: FileStat = { kind: 'directory', size: 0, createdAt: 1000, modifiedAt: 2000 }

function StatProbe({ path, enabled, delayMs }: { path: AbsoluteFilePath | null; enabled?: boolean; delayMs?: number }) {
  const stat = useFileStat(path, { enabled, delayMs })
  const label = stat === undefined ? 'pending' : stat === null ? 'missing' : stat.kind
  return <span data-testid={path ?? 'none'}>{label}</span>
}

beforeEach(() => {
  resetFileStatCache()
  requestMock.mockReset()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('useFileStat', () => {
  it('coalesces concurrent probes in one render into a single file.batch_stat IPC call', async () => {
    const fileA = '/tmp/a.ts' as AbsoluteFilePath
    const dirB = '/tmp/dir' as AbsoluteFilePath
    const missingC = '/ws/threads' as AbsoluteFilePath

    requestMock.mockResolvedValueOnce({
      [fileA]: FILE_STAT,
      [dirB]: DIR_STAT,
      [missingC]: null
    })

    render(
      <>
        <StatProbe path={fileA} />
        <StatProbe path={dirB} />
        <StatProbe path={missingC} />
        <StatProbe path={fileA} />
      </>
    )

    expect(screen.getAllByTestId(fileA)[0]).toHaveTextContent('pending')
    expect(screen.getByTestId(missingC)).toHaveTextContent('pending')

    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(requestMock).toHaveBeenCalledTimes(1)
    expect(requestMock).toHaveBeenCalledWith('file.batch_stat', {
      paths: [fileA, dirB, missingC]
    })
    expect(screen.getAllByTestId(fileA)).toSatisfy((nodes: HTMLElement[]) =>
      nodes.every((node) => node.textContent === 'file')
    )
    expect(screen.getByTestId(dirB)).toHaveTextContent('directory')
    expect(screen.getByTestId(missingC)).toHaveTextContent('missing')
  })

  it('serves cached stats synchronously within TTL and refreshes after TTL expires', async () => {
    vi.useFakeTimers()
    const fileA = '/tmp/cached.ts' as AbsoluteFilePath

    requestMock.mockResolvedValueOnce({ [fileA]: FILE_STAT })

    const first = render(<StatProbe path={fileA} />)
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(screen.getByTestId(fileA)).toHaveTextContent('file')
    expect(requestMock).toHaveBeenCalledTimes(1)
    first.unmount()

    // Within TTL: synchronous cache hit, no new IPC.
    const second = render(<StatProbe path={fileA} />)
    expect(screen.getByTestId(fileA)).toHaveTextContent('file')
    await act(async () => {
      await Promise.resolve()
    })
    expect(requestMock).toHaveBeenCalledTimes(1)
    second.unmount()

    // Past TTL: stale-while-revalidate refreshes from disk and updates on deletion.
    vi.advanceTimersByTime(16_000)
    requestMock.mockResolvedValueOnce({ [fileA]: null })

    render(<StatProbe path={fileA} />)
    expect(screen.getByTestId(fileA)).toHaveTextContent('file')
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(requestMock).toHaveBeenCalledTimes(2)
    expect(screen.getByTestId(fileA)).toHaveTextContent('missing')
  })

  it('does not poison the cache when IPC fails so a later mount can retry', async () => {
    const fileA = '/tmp/transient.ts' as AbsoluteFilePath

    requestMock.mockRejectedValueOnce(new Error('IPC unavailable'))
    const first = render(<StatProbe path={fileA} />)
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(screen.getByTestId(fileA)).toHaveTextContent('pending')
    first.unmount()

    requestMock.mockResolvedValueOnce({ [fileA]: FILE_STAT })
    render(<StatProbe path={fileA} />)
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(requestMock).toHaveBeenCalledTimes(2)
    expect(screen.getByTestId(fileA)).toHaveTextContent('file')
  })

  it('debounces rapid path mutations when delayMs is set', async () => {
    vi.useFakeTimers()
    const partial = '/ws/th' as AbsoluteFilePath
    const complete = '/ws/threads' as AbsoluteFilePath
    requestMock.mockResolvedValueOnce({ [complete]: null })

    const { rerender } = render(<StatProbe path={partial} delayMs={100} />)
    vi.advanceTimersByTime(50)
    rerender(<StatProbe path={complete} delayMs={100} />)

    await act(async () => {
      vi.advanceTimersByTime(100)
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(requestMock).toHaveBeenCalledTimes(1)
    expect(requestMock).toHaveBeenCalledWith('file.batch_stat', { paths: [complete] })
    expect(screen.getByTestId(complete)).toHaveTextContent('missing')
  })

  it('re-probes after invalidateFileStatCache clears a cached entry', async () => {
    const fileA = '/tmp/created-later.ts' as AbsoluteFilePath
    requestMock.mockResolvedValueOnce({ [fileA]: null })

    const first = render(<StatProbe path={fileA} />)
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(screen.getByTestId(fileA)).toHaveTextContent('missing')
    first.unmount()

    invalidateFileStatCache([fileA])
    requestMock.mockResolvedValueOnce({ [fileA]: FILE_STAT })

    render(<StatProbe path={fileA} />)
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(requestMock).toHaveBeenCalledTimes(2)
    expect(screen.getByTestId(fileA)).toHaveTextContent('file')
  })
})
