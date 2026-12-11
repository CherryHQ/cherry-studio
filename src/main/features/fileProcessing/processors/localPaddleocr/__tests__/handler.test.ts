import { MockMainPreferenceServiceUtils } from '@test-mocks/main/PreferenceService'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { FileProcessorMerged } from '@shared/data/presets/fileProcessing'
import { FileInfoSchema } from '@shared/types/file'

const { recognizeMock, isLocalModelReadyMock } = vi.hoisted(() => ({
  recognizeMock: vi.fn(),
  isLocalModelReadyMock: vi.fn()
}))

vi.mock('@application', async () => {
  const { mockApplicationFactory } = await import('@test-mocks/main/application')
  const result = mockApplicationFactory()
  const originalGet = result.application.get.getMockImplementation()!
  result.application.get.mockImplementation((name: string) => {
    if (name === 'OcrInferenceService') return { recognize: recognizeMock }
    if (name === 'LocalModelService') return { isModelReady: isLocalModelReadyMock }
    return originalGet(name)
  })
  return result
})

import { localPaddleocrImageToTextHandler } from '../imageToText/handler'

const imageFile = FileInfoSchema.parse({
  path: '/tmp/input.png',
  name: 'input',
  size: 1024,
  ext: 'png',
  mime: 'image/png',
  type: 'image',
  createdAt: 1,
  modifiedAt: 1
})

const documentFile = FileInfoSchema.parse({
  path: '/tmp/input.pdf',
  name: 'input',
  size: 1024,
  ext: 'pdf',
  mime: 'application/pdf',
  type: 'document',
  createdAt: 1,
  modifiedAt: 1
})

const config = { id: 'local-paddleocr', type: 'builtin', capabilities: [] } as unknown as FileProcessorMerged

describe('localPaddleocrImageToTextHandler', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    MockMainPreferenceServiceUtils.resetMocks()
    isLocalModelReadyMock.mockReturnValue(true)
  })

  it('recognizes text from an image off the main thread', async () => {
    const prepared = await localPaddleocrImageToTextHandler.prepare(imageFile, config)
    if (prepared.mode !== 'background') {
      throw new Error('Expected local PaddleOCR handler to prepare a background task')
    }

    recognizeMock.mockResolvedValueOnce({ text: 'hello world', lines: [] })
    const signal = new AbortController().signal

    await expect(prepared.execute({ signal, reportProgress: vi.fn() })).resolves.toEqual({
      kind: 'text',
      text: 'hello world'
    })
    expect(recognizeMock).toHaveBeenCalledWith({ kind: 'path', imagePath: '/tmp/input.png' }, signal, 'pp-ocrv6-medium')
  })

  it('recognizes text using the selected Cyrillic bundle', async () => {
    const modelId = 'pp-ocrv6-medium-cyrillic'
    MockMainPreferenceServiceUtils.setPreferenceValue('feature.local_model.ocr.model_id', modelId)
    isLocalModelReadyMock.mockImplementation((id) => id === modelId)
    const prepared = await localPaddleocrImageToTextHandler.prepare(imageFile, config)
    if (prepared.mode !== 'background') {
      throw new Error('Expected local PaddleOCR handler to prepare a background task')
    }

    recognizeMock.mockResolvedValueOnce({ text: '1.7 Настоящий договор', lines: [] })
    const signal = new AbortController().signal

    await expect(prepared.execute({ signal, reportProgress: vi.fn() })).resolves.toEqual({
      kind: 'text',
      text: '1.7 Настоящий договор'
    })
    expect(recognizeMock).toHaveBeenCalledWith({ kind: 'path', imagePath: '/tmp/input.png' }, signal, modelId)
  })

  it('rejects non-image files', () => {
    expect(() => localPaddleocrImageToTextHandler.prepare(documentFile, config)).toThrow(
      'Local PaddleOCR only supports image files'
    )
  })

  // Covers the onnxruntime binary too, not just the weights: probing the weight
  // files alone let a job through that then died in the inference worker with a
  // bare `Cannot find module ...onnxruntime_binding.node`.
  it('rejects when the local OCR model is not ready', () => {
    isLocalModelReadyMock.mockReturnValue(false)

    expect(() => localPaddleocrImageToTextHandler.prepare(imageFile, config)).toThrow(
      'Local PaddleOCR model is not downloaded'
    )
    expect(isLocalModelReadyMock).toHaveBeenCalledWith('pp-ocrv6-medium')
  })

  it('throws if the prepare signal is already aborted', () => {
    const controller = new AbortController()
    controller.abort()

    expect(() => localPaddleocrImageToTextHandler.prepare(imageFile, config, controller.signal)).toThrow()
  })
})
