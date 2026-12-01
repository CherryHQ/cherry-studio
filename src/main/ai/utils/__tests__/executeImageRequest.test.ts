import { net } from 'electron'
import sharp from 'sharp'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import * as aiCore from '@cherrystudio/ai-core'
import { extensionRegistry } from '@cherrystudio/ai-core/provider'
import { BaseService } from '@main/core/lifecycle/BaseService'
import { type FileEntry, FileEntrySchema } from '@shared/data/types/file'
import { ENDPOINT_TYPE, MODEL_CAPABILITY } from '@shared/data/types/model'

import { makeModel } from '../../__tests__/fixtures/model'
import { makeProvider } from '../../__tests__/fixtures/provider'
import { registryImageSupport } from '../../provider/__tests__/imageCatalogFixtures'
import { extensions } from '../../provider/extensions'

const { getSupport, resolveApiKey, recordInvocation, retainEntries, createInternalEntry, enqueueTx } = vi.hoisted(
  () => ({
    getSupport: vi.fn(),
    resolveApiKey: vi.fn(),
    recordInvocation: vi.fn(),
    retainEntries: vi.fn(),
    createInternalEntry: vi.fn(),
    enqueueTx: vi.fn()
  })
)

vi.mock('@main/data/services/ProviderRegistryService', () => ({
  providerRegistryService: {
    getImageGenerationSupport: getSupport,
    isRegistryProvider: vi.fn().mockReturnValue(false)
  }
}))
vi.mock('@main/data/services/ProviderService', () => ({
  providerService: { resolveApiKey }
}))
vi.mock('@main/data/services/AiUsageRecordService', () => ({
  aiUsageRecordService: { recordInvocation }
}))

extensionRegistry.registerAll(extensions)

const { prepareImageExecution } = await import('../prepareImageRequest')
const { executeImageRequest, probeImageRequest } = await import('../executeImageRequest')

const PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jD1sAAAAASUVORK5CYII='
const PNG_DATA_URL = `data:image/png;base64,${PNG_BASE64}`

async function makeOversizedPixelJpegDataUrl(): Promise<string> {
  const bytes = await sharp({
    create: { width: 8, height: 8, channels: 3, background: { r: 255, g: 0, b: 0 } }
  })
    .jpeg()
    .toBuffer()
  const sofOffset = bytes.indexOf(Buffer.from([0xff, 0xc0]))
  if (sofOffset < 0) throw new Error('Expected SOF0 marker in generated JPEG')
  // Patch SOF0 height=10001, width=10000 (>100M pixels) so sharp rejects header dimensions before decode.
  bytes.writeUInt16BE(10_001, sofOffset + 5)
  bytes.writeUInt16BE(10_000, sofOffset + 7)
  return `data:image/jpeg;base64,${bytes.toString('base64')}`
}

const STAGED_FILE_ID = '00000000-0000-4000-8000-000000000001'

function makeStagedEntry(id: string): FileEntry {
  return FileEntrySchema.parse({
    id,
    origin: 'internal',
    name: `${id}.png`,
    ext: 'png',
    size: 68,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    contentHash: 'sha256:deadbeef',
    cleanupPolicy: 'delete_when_unreferenced'
  })
}

describe('executeImageRequest', () => {
  const requests: Request[] = []

  beforeEach(() => {
    vi.clearAllMocks()
    BaseService.resetInstances()
    requests.length = 0
    resolveApiKey.mockReturnValue({ value: 'test-key', apiKeySelection: { attribution: 'unknown' } })
    createInternalEntry.mockImplementation(async () => makeStagedEntry(STAGED_FILE_ID))
    retainEntries.mockImplementation((ids: string[]) => ids.map((id) => makeStagedEntry(id)))
    enqueueTx.mockImplementation(() => {
      throw new Error('Job enqueue should not run when input normalization fails')
    })
    vi.mocked(application.get).mockImplementation((name: string) => {
      if (name === 'FileManager') {
        return {
          createInternalEntry,
          retainEntries,
          permanentDelete: vi.fn(async () => {})
        } as never
      }
      if (name === 'JobManager') {
        return { enqueueTx } as never
      }
      if (name === 'DbService') {
        return { withWriteTx: vi.fn((fn: (tx: unknown) => unknown) => fn({})) } as never
      }
      if (name === 'PreferenceService') {
        return { get: vi.fn(() => false) } as never
      }
      throw new Error(`Unexpected application service requested in test: ${name}`)
    })
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('executes direct custom transports without SDK generateImage round-trip and records usage', async () => {
    vi.useFakeTimers()
    const sdkSpy = vi.spyOn(aiCore, 'generateImage')
    const support = registryImageSupport('aihubmix', 'flux-2-flex')
    getSupport.mockReturnValue(support)
    const provider = makeProvider({
      id: 'private-aihubmix',
      presetProviderId: 'aihubmix',
      defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      endpointConfigs: {
        [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://aihubmix.example/v1', adapterFamily: 'aihubmix' }
      }
    })
    const model = makeModel({
      id: 'private-aihubmix::flux-2-flex',
      providerId: provider.id,
      apiModelId: 'flux-2-flex'
    })
    vi.mocked(net.fetch).mockImplementation(async (input, init) => {
      const req = new Request(input, init)
      requests.push(req)
      return req.method === 'POST'
        ? Response.json({ output: [{ taskId: 'flux-direct-task' }] })
        : Response.json({ status: 'Ready', result: { sample: PNG_DATA_URL } })
    })

    const prepared = prepareImageExecution(
      {
        uniqueModelId: model.id,
        prompt: 'a neon skyline',
        paramValues: { seed: 0, safetyTolerance: 0 },
        cleanupPolicy: 'manual'
      },
      provider,
      model
    )
    const promise = executeImageRequest(prepared, { assistantId: 'assistant-1' } as never)
    await vi.waitFor(() => expect(vi.getTimerCount()).toBeGreaterThan(0))
    await vi.runAllTimersAsync()
    const result = await promise

    expect(sdkSpy).not.toHaveBeenCalled()
    expect(requests.map((r) => r.url)).toEqual([
      'https://aihubmix.example/v1/models/bfl/flux-2-flex/predictions',
      'https://aihubmix.example/v1/tasks/flux-direct-task'
    ])
    expect(await requests[0].json()).toEqual({ input: { prompt: 'a neon skyline', seed: 0, safety_tolerance: 0 } })
    expect(recordInvocation).toHaveBeenCalledWith(
      expect.objectContaining({
        modality: 'image',
        imageCount: 1
      })
    )
    expect(retainEntries).toHaveBeenCalledWith([STAGED_FILE_ID])
    expect(result.files).toHaveLength(1)
  })

  it('executes Silicon direct custom transports directly and records usage without SDK round-trip', async () => {
    const sdkSpy = vi.spyOn(aiCore, 'generateImage')
    getSupport.mockReturnValue(undefined)
    const provider = makeProvider({
      id: 'silicon',
      presetProviderId: 'silicon',
      defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      endpointConfigs: {
        [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://api.siliconflow.cn/v1', adapterFamily: 'silicon' },
        [ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION]: { baseUrl: 'https://api.siliconflow.cn/v1', adapterFamily: 'silicon' }
      }
    })
    const model = makeModel({
      id: 'silicon::Qwen/Qwen-Image',
      providerId: provider.id,
      apiModelId: 'Qwen/Qwen-Image',
      endpointTypes: [ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION]
    })
    vi.mocked(net.fetch).mockImplementation(async (input, init) => {
      const req = new Request(input, init)
      requests.push(req)
      return Response.json({ images: [{ url: PNG_DATA_URL }] })
    })

    const prepared = prepareImageExecution(
      {
        uniqueModelId: model.id,
        prompt: 'mountain lake',
        paramValues: { seed: 0, cfg: 2.5 },
        cleanupPolicy: 'delete_when_unreferenced'
      },
      provider,
      model
    )
    const result = await executeImageRequest(prepared, { assistantId: 'assistant-1' } as never)

    expect(sdkSpy).not.toHaveBeenCalled()
    expect(requests).toHaveLength(1)
    expect(requests[0].url).toBe('https://api.siliconflow.cn/v1/images/generations')
    expect(await requests[0].json()).toMatchObject({
      model: 'Qwen/Qwen-Image',
      prompt: 'mountain lake',
      seed: 0,
      cfg: 2.5
    })
    expect(recordInvocation).toHaveBeenCalledWith(expect.objectContaining({ modality: 'image', imageCount: 1 }))
    expect(result.files).toHaveLength(1)
  })

  it('rejects >100M pixel JPEGs via normalizeImageEditInputs on both direct and job paths', async () => {
    const oversized = await makeOversizedPixelJpegDataUrl()
    const directProvider = makeProvider({
      id: 'private-openai',
      presetProviderId: 'openai',
      defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION,
      endpointConfigs: {
        [ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION]: {
          baseUrl: 'https://api.openai.example/v1',
          adapterFamily: 'openai'
        }
      }
    })
    const directModel = makeModel({
      id: 'private-openai::gpt-image-1',
      providerId: directProvider.id,
      apiModelId: 'gpt-image-1',
      endpointTypes: [ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION]
    })
    const directPrepared = prepareImageExecution(
      {
        uniqueModelId: directModel.id,
        prompt: 'edit image',
        paramValues: {},
        inputImages: [oversized],
        cleanupPolicy: 'delete_when_unreferenced'
      },
      directProvider,
      directModel
    )
    await expect(executeImageRequest(directPrepared, undefined)).rejects.toThrow(/pixel limit/i)

    const jobSupport = registryImageSupport('dashscope', 'wanx2.1-imageedit')
    getSupport.mockReturnValue(jobSupport)
    const jobProvider = makeProvider({
      id: 'private-dashscope',
      presetProviderId: 'dashscope',
      defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      endpointConfigs: {
        [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: {
          baseUrl: 'https://dashscope.example/compatible-mode/v1',
          adapterFamily: 'openai-compatible'
        }
      }
    })
    const jobModel = makeModel({
      id: 'private-dashscope::wanx2-1-imageedit',
      providerId: jobProvider.id,
      apiModelId: 'wanx2.1-imageedit'
    })
    const jobPrepared = prepareImageExecution(
      {
        uniqueModelId: jobModel.id,
        prompt: 'edit image',
        paramValues: { function: 'stylization_all' },
        inputImages: [oversized],
        cleanupPolicy: 'delete_when_unreferenced'
      },
      jobProvider,
      jobModel
    )
    await expect(executeImageRequest(jobPrepared, undefined)).rejects.toThrow(/pixel limit/i)
    expect(enqueueTx).not.toHaveBeenCalled()
    expect(net.fetch).not.toHaveBeenCalled()
  })

  it('rejects a tampered direct connectionKey before selecting credentials or starting HTTP', async () => {
    const support = registryImageSupport('ollama', 'x/z-image-turbo')
    getSupport.mockReturnValue(support)
    const provider = makeProvider({
      id: 'ollama',
      presetProviderId: 'ollama',
      defaultChatEndpoint: ENDPOINT_TYPE.OLLAMA_CHAT,
      endpointConfigs: {
        [ENDPOINT_TYPE.OLLAMA_CHAT]: { baseUrl: 'http://localhost:11434', adapterFamily: 'ollama' }
      }
    })
    const model = makeModel({
      id: 'ollama::x/z-image-turbo',
      providerId: 'ollama',
      apiModelId: 'x/z-image-turbo'
    })
    const prepared = prepareImageExecution(
      {
        uniqueModelId: model.id,
        prompt: 'a cat',
        paramValues: {},
        cleanupPolicy: 'delete_when_unreferenced'
      },
      provider,
      model
    )
    prepared.target.connectionKey = 'stale-connection-key'
    await expect(executeImageRequest(prepared, undefined)).rejects.toThrow(/connection changed after preparation/i)
    expect(resolveApiKey).not.toHaveBeenCalled()
    expect(net.fetch).not.toHaveBeenCalled()
  })

  it('stages a bare base64 PNG from Ollama x/z-image-turbo into a persistent FileEntry', async () => {
    const support = registryImageSupport('ollama', 'x/z-image-turbo')
    getSupport.mockReturnValue(support)
    const provider = makeProvider({
      id: 'ollama',
      presetProviderId: 'ollama',
      defaultChatEndpoint: ENDPOINT_TYPE.OLLAMA_CHAT,
      endpointConfigs: {
        [ENDPOINT_TYPE.OLLAMA_CHAT]: { baseUrl: 'http://localhost:11434', adapterFamily: 'ollama' }
      }
    })
    const model = makeModel({
      id: 'ollama::x/z-image-turbo',
      providerId: 'ollama',
      apiModelId: 'x/z-image-turbo'
    })
    vi.mocked(net.fetch).mockImplementation(async (input, init) => {
      requests.push(new Request(input, init))
      return Response.json({ image: PNG_BASE64 })
    })

    const prepared = prepareImageExecution(
      {
        uniqueModelId: model.id,
        prompt: 'a pine forest',
        paramValues: {},
        cleanupPolicy: 'delete_when_unreferenced'
      },
      provider,
      model
    )
    const result = await executeImageRequest(prepared, undefined)

    expect(requests.map((r) => r.url)).toEqual(['http://localhost:11434/api/generate'])
    expect(createInternalEntry).toHaveBeenCalledWith(
      expect.objectContaining({
        source: 'base64',
        data: PNG_DATA_URL
      })
    )
    expect(result.files).toHaveLength(1)
  })

  it('probes an async DashScope custom target via submit and best-effort cancel without polling', async () => {
    const support = registryImageSupport('dashscope', 'qwen-mt-image')
    getSupport.mockReturnValue(support)
    const provider = makeProvider({
      id: 'private-dashscope',
      presetProviderId: 'dashscope',
      defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      endpointConfigs: {
        [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: {
          adapterFamily: 'openai-compatible',
          baseUrl: 'https://dashscope.example/compatible-mode/v1'
        }
      }
    })
    const model = makeModel({
      id: 'private-dashscope::qwen-mt-image',
      providerId: provider.id,
      apiModelId: 'qwen-mt-image',
      capabilities: [MODEL_CAPABILITY.IMAGE_GENERATION]
    })
    vi.mocked(net.fetch).mockImplementation(async (input, init) => {
      const req = new Request(input, init)
      requests.push(req)
      if (req.url.endsWith('/cancel')) return Response.json({ output: {} })
      if (req.method === 'GET') throw new Error('Probe must not poll after async submission acceptance')
      return Response.json({ output: { task_id: 'probe-async-1' } })
    })

    const prepared = prepareImageExecution(
      {
        uniqueModelId: model.id,
        prompt: 'probe',
        paramValues: { sourceLang: 'auto', targetLang: 'en' },
        inputImages: ['https://help-static-aliyun-doc.aliyuncs.com/file-manage-files/zh-CN/20250916/ordhsk/1.webp'],
        cleanupPolicy: 'delete_when_unreferenced'
      },
      provider,
      model
    )
    await expect(probeImageRequest(prepared)).resolves.toBeUndefined()

    expect(requests.map((r) => `${r.method} ${r.url}`)).toEqual([
      expect.stringContaining('POST https://dashscope.example/api/v1/services/aigc/'),
      'POST https://dashscope.example/api/v1/tasks/probe-async-1/cancel'
    ])
  })
})
