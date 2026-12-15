import { MockUseDataApiUtils } from '@test-mocks/renderer/useDataApi'
import { act, renderHook, waitFor } from '@testing-library/react'
import { useState } from 'react'
import { describe, expect, it, vi } from 'vitest'

import type { FileMetadata } from '@renderer/types/file'

import { generatePainting } from '../../model/generatePainting'
import type { PaintingData } from '../../model/types/paintingData'
import { usePaintingGeneration } from '../usePaintingGeneration'

vi.mock('../../model/generatePainting', () => ({ generatePainting: vi.fn() }))
vi.mock('../usePaintingProviderRuntime', () => ({
  usePaintingProviderRuntime: () => ({ provider: { id: 'openai', isEnabled: true, getApiKey: async () => 'key' } })
}))

describe('usePaintingGeneration', () => {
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
