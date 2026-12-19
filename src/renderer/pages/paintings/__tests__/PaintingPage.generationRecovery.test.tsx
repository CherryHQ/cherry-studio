import { MockCacheUtils } from '@test-mocks/renderer/CacheService'
import { MockUseDataApiUtils, mockUseInfiniteFlatItems, mockUseQuery } from '@test-mocks/renderer/useDataApi'
import { act, fireEvent, waitFor, render, screen } from '@testing-library/react'
import i18n from 'i18next'
import type { ReactNode } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { cacheService } from '@data/CacheService'

const request = vi.hoisted(() => vi.fn())
vi.mock('@renderer/ipc', () => ({ ipcApi: { request } }))
vi.mock('../utils/computeImageNaturalSize', () => ({ computeImageNaturalSize: async () => null }))

vi.mock('@data/hooks/useCache', async (importOriginal) => importOriginal())

vi.mock('@renderer/utils/uuid', () => ({ uuid: () => 'painting-recovery' }))

vi.mock('@renderer/components/QuickPanel', () => ({
  QuickPanelProvider: ({ children }: { children: ReactNode }) => children
}))

vi.mock('../components/PaintingComposer', () => ({ default: () => null }))
vi.mock('../components/PaintingStrip', () => ({ default: () => null }))

import PaintingPage from '../PaintingPage'

const cacheKey = 'painting.generation.painting-recovery'

describe('PaintingPage cached generation recovery', () => {
  beforeEach(async () => {
    MockCacheUtils.resetMocks()
    await i18n.changeLanguage('en-US')
    const historyItems: never[] = []
    mockUseInfiniteFlatItems.mockReturnValue(historyItems)
    mockUseQuery.mockImplementation((path) => ({
      data: (path === '/providers' || path === '/models' ? [] : undefined) as never,
      isLoading: false,
      isRefreshing: false,
      error: undefined,
      refetch: async () => undefined,
      mutate: async () => undefined
    }))
  })

  it('recovers after remount, opens the returned URL and retries only the download until it succeeds', async () => {
    const url = 'https://cdn.example.com/image.png?signature=abc'
    const failedDownloads = [{ url, httpStatus: 503 }]
    const patch = vi.fn().mockResolvedValue({ id: 'painting-recovery' })
    MockUseDataApiUtils.mockMutationWithTrigger('PATCH', '/paintings/:id', patch)
    cacheService.set(cacheKey, {
      status: 'failed',
      taskId: null,
      error: 'Download failed',
      progress: 0,
      failedDownloads,
      downloadSource: { providerId: 'provider', modelId: 'model' }
    })
    const first = render(<PaintingPage />)
    expect(screen.getByRole('alert')).toHaveTextContent('Download failed')
    first.unmount()
    render(<PaintingPage />)
    expect(screen.getByText(url)).toBeInTheDocument()
    expect(screen.queryByRole('img', { name: 'No image available' })).toBeNull()
    request.mockResolvedValueOnce(undefined)
    fireEvent.click(screen.getByRole('button', { name: i18n.t('chat.artifacts.button.openExternal') }))
    expect(request).toHaveBeenCalledWith('system.shell.open_external_website', url)
    request.mockResolvedValueOnce({ files: [], failedDownloads: [{ url, httpStatus: 403 }] })
    const retry = () => fireEvent.click(screen.getByRole('button', { name: i18n.t('paintings.retry_download') }))
    retry()
    expect(await screen.findByText('HTTP 403')).toBeInTheDocument()
    expect(request).toHaveBeenCalledWith(
      'ai.image.download',
      expect.objectContaining({ urls: [url], providerId: 'provider', modelId: 'model' })
    )
    request
      .mockResolvedValueOnce({
        files: [{ id: 'recovered', name: 'image', ext: 'png', createdAt: '2026-11-28T00:00:00Z' }]
      })
      .mockResolvedValueOnce('/tmp/recovered.png')
    retry()
    await waitFor(() =>
      expect(patch).toHaveBeenCalledWith({
        params: { id: 'painting-recovery' },
        body: expect.objectContaining({ files: { output: ['recovered'], input: [] } })
      })
    )
    expect(await screen.findByTestId('artboard-viewer')).toBeInTheDocument()
    expect(screen.queryByText(url)).toBeNull()
    expect(request).not.toHaveBeenCalledWith('ai.image.generate', expect.anything())
  })

  it.each(['failed', 'canceled'] as const)(
    'stops waiting for an image when a cached run becomes %s',
    async (status) => {
      cacheService.set(cacheKey, { status: 'running', taskId: null, error: null, progress: 0 })
      await act(async () => {
        render(<PaintingPage />)
      })

      expect(
        screen.getByRole('status', { name: 'Drawing in progress. Please do not leave this page.' })
      ).toBeInTheDocument()

      act(() => {
        cacheService.set(cacheKey, {
          status,
          taskId: null,
          error: status === 'failed' ? 'Request timed out' : null,
          progress: 0
        })
      })

      expect(screen.queryByRole('status')).not.toBeInTheDocument()
      expect(screen.getByRole('img', { name: 'No image available' })).toBeInTheDocument()
    }
  )
})
