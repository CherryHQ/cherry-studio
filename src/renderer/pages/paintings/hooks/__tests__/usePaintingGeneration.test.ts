import { MockUseDataApiUtils, mockUseMutation } from '@test-mocks/renderer/useDataApi'
import { act, renderHook, waitFor } from '@testing-library/react'
import { useState } from 'react'
import { describe, expect, it, vi } from 'vitest'

import { cacheService } from '@data/CacheService'
import type { FileMetadata } from '@renderer/types/file'
import { createPaintingGenerateError } from '@shared/ai/paintingGenerateError'
import type { FileEntry } from '@shared/data/types/file'
import { aiRequestSchemas } from '@shared/ipc/schemas/ai'

import { generatePainting } from '../../model/generatePainting'
import type { PaintingData } from '../../model/types/paintingData'
import { cacheToPaintingGenerationState } from '../../model/utils/paintingGenerationParams'
import { usePaintingGeneration } from '../usePaintingGeneration'

const request = vi.hoisted(() => vi.fn())
vi.mock('@renderer/ipc', () => ({ ipcApi: { request } }))
vi.mock('../../model/generatePainting', () => ({ generatePainting: vi.fn() }))
vi.mock('../usePaintingProviderRuntime', () => ({
  usePaintingProviderRuntime: (id: string) => ({ provider: { id, isEnabled: true, getApiKey: async () => 'key' } })
}))

describe('usePaintingGeneration', () => {
  it('retries downloads with schema-valid input when provider and model IDs are empty', async () => {
    MockUseDataApiUtils.resetMocks()
    const failedDownloads = [{ url: 'https://example.com/image' }]
    const painting: PaintingData = {
      id: 'legacy',
      providerId: '',
      model: '',
      mode: 'generate',
      prompt: 'A garden',
      files: [],
      failedDownloads
    }
    request.mockResolvedValueOnce({ files: [], failedDownloads })
    const { result } = renderHook(() => usePaintingGeneration({ painting, onPaintingChange: vi.fn() }))
    await act(async () => result.current.retryDownload())
    const input = request.mock.calls.find(([route]) => route === 'ai.image.download')?.[1]
    expect(aiRequestSchemas['ai.image.download'].input.parse(input)).toMatchObject({ urls: [failedDownloads[0].url] })
  })

  it('clears stale download recovery fields when the cache has no failed downloads', () => {
    const cleared = { failedDownloads: null, downloadSource: null }
    expect(cacheToPaintingGenerationState(null)).toMatchObject(cleared)
    expect(
      cacheToPaintingGenerationState({ status: 'running', taskId: null, error: null, progress: null })
    ).toMatchObject(cleared)
  })

  it('keeps failed downloads after generation and allows another generation on a new record', async () => {
    MockUseDataApiUtils.resetMocks()
    const initial: PaintingData = {
      id: 'recover',
      providerId: 'openai',
      model: 'gpt-image-1',
      mode: 'generate',
      prompt: 'A garden',
      files: [],
      persistedAt: '2026-11-28T00:00:00Z'
    }
    const failedDownloads = [{ url: 'https://example.com/image' }]
    const persist = vi.fn().mockResolvedValue({ createdAt: initial.persistedAt })
    mockUseMutation.mockReturnValue({ trigger: persist, isLoading: false, error: undefined })
    vi.mocked(generatePainting)
      .mockRejectedValueOnce(
        createPaintingGenerateError('REMOTE_ERROR', { message: 'Download failed', data: { failedDownloads } })
      )
      .mockResolvedValueOnce([{ id: 'second' } as FileMetadata])
    const { result } = renderHook(() => {
      const [painting, setPainting] = useState(initial)
      return { painting, ...usePaintingGeneration({ painting, onPaintingChange: setPainting }) }
    })
    await act(async () => result.current.generate([], () => {}))
    expect(result.current.painting).toMatchObject({
      generationStatus: 'failed',
      persistedAt: initial.persistedAt,
      generationError: 'Download failed',
      failedDownloads
    })
    await act(async () => result.current.generate([], () => {}))
    expect(result.current.painting.files).toEqual([{ id: 'second' }])
    expect(result.current.painting.id).not.toBe(initial.id)
    expect(cacheService.get('painting.generation.recover')).toMatchObject({ status: 'failed', failedDownloads })
  })

  it.each([
    [{ resolution: '2.5K' }, '2.5K'],
    [{ aspectRatio: 'auto' }, null]
  ] as const)('replaces the reused OpenRouter row receipt after submitting %j', async (params, expected) => {
    MockUseDataApiUtils.resetMocks()
    const output = { id: 'generated-image' } as FileMetadata
    vi.mocked(generatePainting).mockResolvedValueOnce([output])
    const initial: PaintingData = {
      id: 'painting-flux',
      providerId: 'openrouter',
      model: 'black-forest-labs/flux-3-1-image',
      mode: 'generate',
      prompt: 'A garden',
      files: [],
      requestedSize: expected ? '1K' : '2.5K',
      persistedAt: '2026-11-28T00:00:00Z',
      params
    }
    const patch = vi.fn().mockResolvedValue({ id: initial.id, createdAt: initial.persistedAt })
    MockUseDataApiUtils.mockMutationWithTrigger('PATCH', '/paintings/:id', patch)
    const { result } = renderHook(() => {
      const [painting, setPainting] = useState(initial)
      const generation = usePaintingGeneration({ painting, onPaintingChange: setPainting })
      return { painting, ...generation }
    })
    await act(async () => {
      await result.current.generate([], () => {})
    })
    expect(generatePainting).toHaveBeenLastCalledWith(
      expect.objectContaining({
        provider: expect.objectContaining({ id: initial.providerId }),
        modelId: initial.model,
        paramValues: params
      })
    )
    expect(patch).toHaveBeenNthCalledWith(1, {
      params: { id: initial.id },
      body: expect.objectContaining({ requestedSize: null, files: { output: [], input: [] } })
    })
    expect.soft(patch).toHaveBeenLastCalledWith({
      params: { id: initial.id },
      body: { requestedSize: expected, files: { output: [output.id], input: [] } }
    })
    expect(result.current.painting.requestedSize).toBe(expected ?? undefined)
    expect(result.current.painting.files).toEqual([output])
  })

  it('preserves edit inputs and submitted size across model changes and partial recovery', async () => {
    MockUseDataApiUtils.resetMocks()
    const initial: PaintingData = {
      id: 'edit-recovery',
      providerId: 'openai',
      model: 'gpt-image-1',
      mode: 'edit',
      prompt: 'Add flowers',
      files: [],
      params: { size: '1536x1024' },
      persistedAt: '2026-11-28T00:00:00Z'
    }
    const patch = vi.fn().mockResolvedValue({ createdAt: initial.persistedAt })
    MockUseDataApiUtils.mockMutationWithTrigger('PATCH', '/paintings/:id', patch)
    const failedDownloads = [{ url: 'https://example.com/1' }, { url: 'https://example.com/2' }]
    vi.mocked(generatePainting).mockRejectedValueOnce(
      createPaintingGenerateError('REMOTE_ERROR', { data: { failedDownloads } })
    )
    request
      .mockResolvedValueOnce({ content: new Uint8Array([1]), mime: 'image/png' })
      .mockResolvedValueOnce({
        files: [{ id: 'first', createdAt: initial.persistedAt }],
        failedDownloads: failedDownloads.slice(1)
      })
      .mockResolvedValueOnce('/first.png')
      .mockResolvedValueOnce({ files: [{ id: 'second', createdAt: initial.persistedAt }] })
      .mockResolvedValueOnce('/second.png')
    const { result } = renderHook(() => {
      const [painting, setPainting] = useState(initial)
      return { painting, setPainting, ...usePaintingGeneration({ painting, onPaintingChange: setPainting }) }
    })
    await act(async () => result.current.generate([{ id: 'ref', ext: 'png' } as FileEntry], () => {}))
    expect(result.current.painting.failedDownloads).toEqual(failedDownloads)
    act(() =>
      result.current.setPainting((p) => ({
        ...p,
        model: 'generate-only',
        mode: 'generate',
        inputFiles: [],
        params: { size: 'auto' }
      }))
    )
    for (const output of [['first'], ['first', 'second']]) {
      await act(async () => result.current.retryDownload())
      expect.soft(patch).toHaveBeenLastCalledWith({
        params: { id: initial.id },
        body: { requestedSize: '1536x1024', files: { input: ['ref'], output } }
      })
      expect.soft(result.current.painting.requestedSize).toBe('1536x1024')
    }
    expect(result.current.painting.failedDownloads).toBeNull()
  })

  it('clears a persisted size when Auto reuses a painting with no hydrated output', async () => {
    MockUseDataApiUtils.resetMocks()
    const resultReady = Promise.withResolvers<FileMetadata[]>()
    vi.mocked(generatePainting).mockReturnValueOnce(resultReady.promise)
    const initial: PaintingData = {
      id: 'painting-1',
      providerId: 'openai',
      model: 'gpt-image-1',
      mode: 'generate',
      prompt: 'A garden',
      files: [],
      requestedSize: '1792x1024',
      persistedAt: '2026-11-28T00:00:00Z',
      params: { size: 'auto' }
    }
    const patch = vi.fn().mockResolvedValue({ id: initial.id, createdAt: initial.persistedAt })
    MockUseDataApiUtils.mockMutationWithTrigger('PATCH', '/paintings/:id', patch)
    const { result } = renderHook(() => {
      const [painting, setPainting] = useState(initial)
      const generation = usePaintingGeneration({ painting, onPaintingChange: setPainting })
      return { painting, ...generation }
    })

    let generation: Promise<void> | undefined
    act(() => {
      generation = result.current.generate([], () => {})
    })
    await waitFor(() => expect(result.current.generating).toBe(true))
    const submittedId = result.current.painting.id
    expect(submittedId).toBe(initial.id)
    expect.soft(result.current.painting.requestedSize).toBeUndefined()
    expect.soft(patch).toHaveBeenCalledWith({
      params: { id: submittedId },
      body: expect.objectContaining({ requestedSize: null, files: { output: [], input: [] } })
    })

    const output = { id: 'generated-image' } as FileMetadata
    await act(async () => {
      resultReady.resolve([output])
      await generation
    })

    expect(patch).toHaveBeenLastCalledWith({
      params: { id: submittedId },
      body: { requestedSize: null, files: { output: [output.id], input: [] } }
    })
    expect(result.current.painting.requestedSize).toBeUndefined()
    expect(result.current.painting.files).toEqual([output])
  })

  it.each([false, true])(
    'retains image options changed while generation was running (previous output: %s)',
    async (hasOutput) => {
      MockUseDataApiUtils.resetMocks()
      const resultReady = Promise.withResolvers<FileMetadata[]>()
      vi.mocked(generatePainting).mockReturnValueOnce(resultReady.promise)
      const initial: PaintingData = {
        id: 'painting-1',
        providerId: 'openai',
        model: 'gpt-image-1',
        mode: 'generate',
        prompt: 'A garden',
        files: hasOutput ? [{ id: 'old-image' } as FileMetadata] : [],
        requestedSize: hasOutput ? '1024x1024' : undefined,
        persistedAt: '2026-11-28T00:00:00Z',
        params: { size: '1792x1024', quality: 'medium' }
      }
      const patch = vi.fn().mockResolvedValue({
        id: initial.id,
        providerId: initial.providerId,
        modelId: initial.model,
        prompt: initial.prompt,
        files: { input: [], output: [] },
        orderKey: 'a0',
        createdAt: initial.persistedAt!,
        updatedAt: initial.persistedAt!
      })
      MockUseDataApiUtils.mockMutationWithTrigger('PATCH', '/paintings/:id', patch)
      const { result } = renderHook(() => {
        const [painting, setPainting] = useState(initial)
        const generation = usePaintingGeneration({ painting, onPaintingChange: setPainting })
        return { painting, setPainting, ...generation }
      })
      let generation: Promise<void> | undefined
      act(() => {
        generation = result.current.generate([], () => {})
      })
      await waitFor(() => expect(result.current.generating).toBe(true))

      const submittedId = result.current.painting.id
      if (hasOutput) expect(submittedId).not.toBe(initial.id)
      else expect(submittedId).toBe(initial.id)
      expect(result.current.painting.requestedSize).toBeUndefined()
      expect(result.current.painting.files).toEqual([])
      await waitFor(() =>
        expect(generatePainting).toHaveBeenCalledWith(
          expect.objectContaining({
            paramValues: expect.objectContaining({ size: '1792x1024' })
          })
        )
      )
      act(() => result.current.setPainting((painting) => ({ ...painting, params: { size: 'auto', quality: 'high' } })))
      const output = { id: 'generated-image' } as FileMetadata
      await act(async () => {
        resultReady.resolve([output])
        await generation
      })

      expect(patch).toHaveBeenLastCalledWith({
        params: { id: submittedId },
        body: { requestedSize: '1792x1024', files: { output: [output.id], input: [] } }
      })
      expect(result.current.painting.requestedSize).toBe('1792x1024')
      expect(result.current.painting.files).toEqual([output])
      expect(result.current.painting.params).toEqual({ size: 'auto', quality: 'high' })
      expect(result.current.generating).toBe(false)
    }
  )
})
