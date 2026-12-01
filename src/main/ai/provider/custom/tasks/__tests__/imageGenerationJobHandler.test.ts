import { beforeEach, describe, expect, it, vi } from 'vitest'

import { ADAPTIVE_IMAGE_POLL_POLICY } from '@main/ai/provider/custom/imageTransport'
import type { JobContext } from '@main/core/job/types'

import type { ImageGenerationJobPayload } from '../jobTypes'

const {
  appGetMock,
  readMock,
  resolveProviderAiSdkConfigMock,
  imageConnectionKeyMock,
  createNativeImageTransportMock,
  bindNativeImageTargetMock,
  submitMock,
  queryMock,
  cancelRemoteMock,
  stageImageResultsMock,
  discardImageResultsMock,
  getByProviderIdMock,
  getByKeyMock,
  recordInvocationMock,
  createAiUsageCaptureContextMock
} = vi.hoisted(() => ({
  appGetMock: vi.fn(),
  readMock: vi.fn(),
  resolveProviderAiSdkConfigMock: vi.fn(),
  imageConnectionKeyMock: vi.fn(),
  createNativeImageTransportMock: vi.fn(),
  bindNativeImageTargetMock: vi.fn(),
  submitMock: vi.fn(),
  queryMock: vi.fn(),
  cancelRemoteMock: vi.fn(),
  stageImageResultsMock: vi.fn(),
  discardImageResultsMock: vi.fn(),
  getByProviderIdMock: vi.fn(),
  getByKeyMock: vi.fn(),
  recordInvocationMock: vi.fn(),
  createAiUsageCaptureContextMock: vi.fn((input: Record<string, unknown>) => ({ ...input, pricingSnapshot: null }))
}))

vi.mock('@application', () => ({ application: { get: appGetMock } }))
vi.mock('../../../config', () => ({ resolveProviderAiSdkConfig: resolveProviderAiSdkConfigMock }))
vi.mock('../../../imageConnection', () => ({ imageConnectionKey: imageConnectionKeyMock }))
vi.mock('../../imageTransportRegistry', () => ({
  bindNativeImageTarget: bindNativeImageTargetMock,
  createNativeImageTransport: createNativeImageTransportMock
}))
vi.mock('@main/ai/utils/imageResults', () => ({
  assertImageRequestActive: (signal?: AbortSignal) => {
    if (signal?.aborted) throw new DOMException('Image generation aborted', 'AbortError')
  },
  stageImageResults: stageImageResultsMock,
  discardImageResults: discardImageResultsMock
}))
vi.mock('@main/data/services/ProviderService', () => ({
  providerService: { getByProviderId: getByProviderIdMock }
}))
vi.mock('@main/data/services/ModelService', () => ({
  modelService: { getByKey: getByKeyMock }
}))
vi.mock('@main/data/services/AiUsageRecordService', () => ({
  aiUsageRecordService: { recordInvocation: recordInvocationMock }
}))
vi.mock('@main/ai/utils/usageCapture', () => ({
  createAiUsageCaptureContext: createAiUsageCaptureContextMock
}))

const { imageGenerationJobHandler } = await import('../imageGenerationJobHandler')

const DESCRIPTOR = { id: 'qwen-image', endpoint: '/v3/async/qwen-image', isSync: false }

function createCtx(
  overrides: Partial<JobContext<ImageGenerationJobPayload>> = {}
): JobContext<ImageGenerationJobPayload> {
  const controller = new AbortController()
  return {
    jobId: 'img-job-1',
    input: {
      uniqueModelId: 'ppio::qwen-image',
      modelId: 'qwen-image',
      connectionKey: 'conn-hash-1',
      prompt: 'a cat',
      paramValues: { negativePrompt: 'blurry' },
      inputImages: [
        { type: 'url', url: 'https://cdn.example.com/in.png' },
        { type: 'file', fileId: 'file-in-1' }
      ],
      mask: undefined,
      target: { providerId: 'ppio', modelDescriptor: DESCRIPTOR }
    },
    attempt: 0,
    signal: controller.signal,
    metadata: {},
    patchMetadata: vi.fn().mockResolvedValue(undefined),
    reportProgress: vi.fn(),
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as never,
    ...overrides
  } as JobContext<ImageGenerationJobPayload>
}

beforeEach(() => {
  vi.clearAllMocks()
  appGetMock.mockImplementation((name: string) => {
    if (name === 'FileManager') return { read: readMock }
    throw new Error(`Unexpected application.get(${name})`)
  })
  readMock.mockResolvedValue({ content: 'AAAA', mime: 'image/png' })
  getByProviderIdMock.mockReturnValue({ id: 'ppio', name: 'PPIO', settings: {}, reportsActualCost: false })
  getByKeyMock.mockReturnValue({ id: 'ppio::qwen-image', apiModelId: 'qwen-image', name: 'Qwen Image' })
  imageConnectionKeyMock.mockReturnValue('conn-hash-1')
  resolveProviderAiSdkConfigMock.mockResolvedValue({
    config: { providerId: 'ppio', providerSettings: { apiKey: 'k' } },
    credentialReceipt: { attribution: 'explicit', id: 'key-a', masked: 'sk-***' }
  })
  bindNativeImageTargetMock.mockImplementation((target, config) => ({ ...target, settings: config.providerSettings }))
  createNativeImageTransportMock.mockResolvedValue({
    supportsInput: () => ({ files: true, mask: false }),
    submit: submitMock,
    task: {
      kind: 'supported',
      pollPolicy: { ...ADAPTIVE_IMAGE_POLL_POLICY, initialDelayMs: 0, getDelayMs: () => 0 },
      query: queryMock,
      cancel: { kind: 'supported', cancelRemote: cancelRemoteMock }
    }
  })
  stageImageResultsMock.mockResolvedValue([
    { id: 'staged-1', origin: 'internal', ext: 'png', name: 'img', size: 3, createdAt: 0 }
  ])
  discardImageResultsMock.mockResolvedValue(undefined)
})

describe('imageGenerationJobHandler.execute (PR-2)', () => {
  it('rejects before resolving credentials when connectionKey no longer matches the configured provider/model', async () => {
    imageConnectionKeyMock.mockReturnValue('different-connection-hash')
    await expect(imageGenerationJobHandler.execute(createCtx())).rejects.toThrow(/connection changed/i)
    expect(resolveProviderAiSdkConfigMock).not.toHaveBeenCalled()
    expect(submitMock).not.toHaveBeenCalled()
  })

  it('keeps URL inputs as URLs, reads local file inputs, polls to completion, and stages results', async () => {
    submitMock.mockResolvedValue({ kind: 'submitted', taskId: 'task-1' })
    queryMock.mockResolvedValue({ kind: 'completed', imageUrls: ['https://cdn.example.com/out.png'] })
    const ctx = createCtx()

    const result = await imageGenerationJobHandler.execute(ctx)

    expect(bindNativeImageTargetMock).toHaveBeenCalledWith(ctx.input.target, {
      providerId: 'ppio',
      providerSettings: { apiKey: 'k' }
    })
    expect(submitMock).toHaveBeenCalledWith(
      expect.objectContaining({
        modelId: 'qwen-image',
        prompt: 'a cat',
        files: [
          { type: 'url', url: 'https://cdn.example.com/in.png' },
          { type: 'file', mediaType: 'image/png', data: 'AAAA' }
        ],
        modelDescriptor: DESCRIPTOR,
        paramValues: { negativePrompt: 'blurry' }
      })
    )
    expect(ctx.patchMetadata).toHaveBeenCalledWith({ taskId: 'task-1' })
    expect(recordInvocationMock).toHaveBeenCalledWith(
      expect.objectContaining({ requestId: 'custom-image:img-job-1', modality: 'image', imageCount: 1 })
    )
    expect(stageImageResultsMock).toHaveBeenCalledWith(['https://cdn.example.com/out.png'], ctx.signal)
    expect(result).toEqual({
      files: [{ id: 'staged-1', origin: 'internal', ext: 'png', name: 'img', size: 3, createdAt: 0 }]
    })
  })

  it('discards staged files if the job signal aborts before completion', async () => {
    const controller = new AbortController()
    submitMock.mockResolvedValue({ kind: 'completed', imageUrls: ['https://cdn.example.com/out.png'] })
    stageImageResultsMock.mockImplementationOnce(async () => {
      controller.abort()
      return [{ id: 'staged-1', origin: 'internal', ext: 'png', name: 'img', size: 3, createdAt: 0 }]
    })

    await expect(imageGenerationJobHandler.execute(createCtx({ signal: controller.signal }))).rejects.toThrow(/abort/i)
    expect(discardImageResultsMock).toHaveBeenCalledWith([expect.objectContaining({ id: 'staged-1' })])
  })

  it('forwards provider billing and billingModelId into usage capture context', async () => {
    const billing = { kind: 'multiplier', multiplier: 2 }
    getByProviderIdMock.mockReturnValue({
      id: 'ppio',
      name: 'PPIO',
      settings: { billing },
      reportsActualCost: false
    })
    getByKeyMock.mockReturnValue({
      id: 'ppio::qwen-image',
      apiModelId: 'qwen-image-wire',
      name: 'Qwen Image'
    })
    submitMock.mockResolvedValue({ kind: 'completed', imageUrls: ['https://cdn.example.com/out.png'] })

    await imageGenerationJobHandler.execute(createCtx({ input: { ...createCtx().input, modelId: 'qwen-image-wire' } }))

    expect(createAiUsageCaptureContextMock).toHaveBeenCalledWith(
      expect.objectContaining({
        modelId: 'qwen-image-wire',
        billing,
        billingModelId: 'qwen-image'
      })
    )
    expect(recordInvocationMock).toHaveBeenCalledWith(
      expect.objectContaining({
        context: expect.objectContaining({
          billing,
          billingModelId: 'qwen-image'
        })
      })
    )
  })
})
