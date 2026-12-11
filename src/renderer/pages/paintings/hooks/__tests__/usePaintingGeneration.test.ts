import { mockUseMutation, MockUseDataApiUtils } from '@test-mocks/renderer/useDataApi'
import { act, renderHook, waitFor } from '@testing-library/react'
import { useState } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { popup } from '@renderer/services/popup'
import type { FileMetadata } from '@renderer/types/file'
import { type Model, MODEL_CAPABILITY } from '@shared/data/types/model'

import { paintingGenerate } from '../../model/paintingPipeline'
import type { PaintingData } from '../../model/types/paintingData'
import { usePaintingGeneration } from '../usePaintingGeneration'

const mocks = vi.hoisted(() => ({
  createPainting: vi.fn(),
  updatePainting: vi.fn(),
  paintingGenerate: vi.fn(),
  models: [] as Model[]
}))

vi.mock('@renderer/hooks/useModel', () => ({
  useModels: () => ({ models: mocks.models, isLoading: false })
}))
vi.mock('../usePaintingProviderRuntime', () => ({
  usePaintingProviderRuntime: () => ({ provider: { id: 'openai', isEnabled: true }, isLoading: false })
}))
vi.mock('../../model/paintingPipeline', () => ({ paintingGenerate: mocks.paintingGenerate }))

const imageModel: Model = {
  apiModelId: 'gpt-image-1',
  capabilities: [MODEL_CAPABILITY.IMAGE_GENERATION],
  id: 'openai::local-image',
  isEnabled: true,
  isHidden: false,
  name: 'GPT Image',
  providerId: 'openai',
  supportsStreaming: false
}

const painting: PaintingData = {
  id: 'painting-1',
  providerId: 'openai',
  mode: 'generate',
  model: 'gpt-image-1',
  prompt: 'a private prompt',
  files: [],
  params: { size: '1024x1024', quality: 'high', vendor_option: 'unknown' },
  persistedAt: '2026-01-01T00:00:00.000Z'
}

function presentedContext() {
  const call = vi.mocked(popup.error).mock.calls[0]?.[0] as { data?: { errorContext?: Record<string, unknown> } }
  return call?.data?.errorContext
}

async function runGenerate() {
  const { result } = renderHook(() => usePaintingGeneration({ painting, onPaintingChange: vi.fn() }))
  await act(async () => {
    await result.current.generate([], vi.fn())
  })
}

describe('usePaintingGeneration error details', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.models = [imageModel]
    mocks.updatePainting.mockResolvedValue({ createdAt: painting.persistedAt })
    mocks.createPainting.mockResolvedValue({ createdAt: painting.persistedAt })
    mockUseMutation.mockImplementation((method) => ({
      trigger:
        method === 'PATCH'
          ? (args?: { params?: { id?: string }; body?: unknown }) => mocks.updatePainting(args?.params?.id, args?.body)
          : mocks.createPainting,
      isLoading: false,
      error: undefined
    }))
  })

  // Doctor needs the local model id and image-only flag to diagnose an image model, not run a chat probe.
  it('files a generation failure with the image model, provider and non-content params', async () => {
    mocks.paintingGenerate.mockRejectedValueOnce(new Error('upstream 500'))

    await runGenerate()

    expect(presentedContext()).toEqual(
      expect.objectContaining({
        operation: 'painting.generate',
        providerId: 'openai',
        modelId: 'local-image',
        imageOnly: true,
        params: { size: '1024x1024', quality: 'high' }
      })
    )
  })

  // A local DB write failure is not a model fault; tagging the model sends Doctor after the wrong cause.
  it('files a record-save failure without the model', async () => {
    mocks.updatePainting.mockRejectedValueOnce(new Error('SQLITE_BUSY'))

    await runGenerate()

    const context = presentedContext()
    expect(context).toEqual(expect.objectContaining({ operation: 'painting.persist', providerId: 'openai' }))
    expect(context?.modelId).toBeUndefined()
    expect(context?.imageOnly).toBeUndefined()
    expect(mocks.paintingGenerate).not.toHaveBeenCalled()
  })

  // The model already produced the images; only the local output-reference write failed.
  it('files an output-save failure after generation as persistence, without the model or params', async () => {
    mocks.paintingGenerate.mockResolvedValueOnce([{ id: 'file-1' }])
    mocks.updatePainting
      .mockResolvedValueOnce({ createdAt: painting.persistedAt })
      .mockRejectedValueOnce(new Error('SQLITE_BUSY'))

    await runGenerate()

    const context = presentedContext()
    expect(context).toEqual(
      expect.objectContaining({ operation: 'painting.persist', providerId: 'openai', recordId: 'painting-1' })
    )
    expect(context?.modelId).toBeUndefined()
    expect(context?.imageOnly).toBeUndefined()
    expect(context?.params).toBeUndefined()
  })

  // Deleting a running painting aborts it and trashes the row; the late output PATCH then 404s.
  it('stays silent when the output save fails after the run was canceled', async () => {
    let finishGeneration: (files: Array<{ id: string }>) => void = () => {}
    mocks.paintingGenerate.mockImplementationOnce(
      () => new Promise((resolve) => (finishGeneration = resolve as typeof finishGeneration))
    )
    mocks.updatePainting
      .mockResolvedValueOnce({ createdAt: painting.persistedAt })
      .mockRejectedValueOnce(new Error('Painting not found'))
    const { result } = renderHook(() => usePaintingGeneration({ painting, onPaintingChange: vi.fn() }))

    await act(async () => {
      const run = result.current.generate([], vi.fn())
      await vi.waitFor(() => expect(mocks.paintingGenerate).toHaveBeenCalled())
      result.current.cancel(painting.id)
      finishGeneration([{ id: 'file-1' }])
      await run
    })

    expect(popup.error).not.toHaveBeenCalled()
  })
})

describe('usePaintingGeneration', () => {
  it('retains image options changed while generation was running', async () => {
    MockUseDataApiUtils.resetMocks()
    const resultReady = Promise.withResolvers<FileMetadata[]>()
    vi.mocked(paintingGenerate).mockReturnValueOnce(resultReady.promise)
    const initial: PaintingData = {
      id: 'painting-1',
      providerId: 'openai',
      model: 'gpt-image-1',
      mode: 'generate',
      prompt: 'A garden',
      files: [],
      persistedAt: '2026-11-28T00:00:00Z',
      params: { size: '1024x1024', quality: 'medium' }
    }
    MockUseDataApiUtils.mockMutationSuccess('PATCH', '/paintings/:id', {
      id: initial.id,
      providerId: initial.providerId,
      modelId: initial.model,
      prompt: initial.prompt,
      files: { input: [], output: [] },
      orderKey: 'a0',
      createdAt: initial.persistedAt!,
      updatedAt: initial.persistedAt!
    })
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

    act(() => result.current.setPainting((painting) => ({ ...painting, params: { size: 'auto', quality: 'high' } })))
    const output = { id: 'generated-image' } as FileMetadata
    await act(async () => {
      resultReady.resolve([output])
      await generation
    })

    expect(result.current.painting.files).toEqual([output])
    expect(result.current.painting.params).toEqual({ size: 'auto', quality: 'high' })
    expect(result.current.generating).toBe(false)
  })
})
