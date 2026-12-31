import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({
  app: { on: vi.fn(), off: vi.fn(), getPath: vi.fn(() => '/mock/path'), isPackaged: false, setAppLogsPath: vi.fn() },
  ipcMain: { handle: vi.fn(), on: vi.fn(), removeHandler: vi.fn(), removeListener: vi.fn() },
  utilityProcess: { fork: vi.fn() },
  MessageChannelMain: vi.fn()
}))

const utilityProcessManager = vi.hoisted(() => ({ current: null as unknown }))
vi.mock('@application', async () => {
  const { mockApplicationFactory } = await import('@test-mocks/main/application')
  const result = mockApplicationFactory()
  const originalGet = result.application.get.getMockImplementation()!
  result.application.get.mockImplementation((name: string) =>
    name === 'UtilityProcessManager' ? utilityProcessManager.current : originalGet(name)
  )
  return result
})

const machine = vi.hoisted(() => ({ host: {} as object, installed: true, supported: true, cuda: false }))
vi.mock('../../llm/hardware', async (original) => ({
  ...(await original<object>()),
  probeChatHost: async () => machine.host
}))
vi.mock('../../../acquisition/runtimeArtifacts', async (original) => ({
  ...(await original<object>()),
  isArtifactSupported: () => machine.supported
}))
vi.mock('../../../acquisition/runtimeStorage', async (original) => ({
  ...(await original<object>()),
  llamaServerCudaPaths: () => (machine.cuda ? { runtimeDir: '/cuda', plugin: '/cuda/plugin' } : undefined)
}))
vi.mock('../../../installation/RuntimeArtifactManager', () => ({
  runtimeArtifactManager: { isReady: () => true, isSupported: () => true, entryPath: (id: string) => `/bin/${id}` }
}))
vi.mock('../../../installation/LocalModelStorageService', async () => {
  const { chatCandidates } = await import('../../../installation/modelResolution')
  return {
    localModelStorageService: {
      getInstallation: (id: string) => chatCandidates().get(id),
      isCommitted: () => true,
      resolveInstalledDir: ({ id }: { id: string }) => (machine.installed ? `/models/${id}` : null),
      bundleFilePath: (_: unknown, file: { relPath: string }, dir: string) => `${dir}/${file.relPath}`
    }
  }
})

import { BaseService } from '@main/core/lifecycle'
import { createRecordingLogger } from '@main/core/utilityProcess/__tests__/hostTestUtils'
import {
  createMemoryProcessAdapter,
  type MemoryProcessAdapter,
  waitUntil
} from '@main/core/utilityProcess/__tests__/memoryProcessAdapter'
import { UtilityProcessManager } from '@main/core/utilityProcess/UtilityProcessManager'

import { LlmInferenceService } from '../../llm/LlmInferenceService'
import type { LlmGenerationRequest, LlmInferenceContract, LlmLoadPlan } from '../../llm/protocol'
import { TranslationInferenceService } from '../TranslationInferenceService'

const HY_MT3 = 'hy-mt3-1.8b-q4_k_m'
const CHAT = 'qwen3.5-4b-q4_k_m'
const GB = 1024 ** 3
const ROOMY = { backend: 'cpu', totalBytes: 32 * GB, availableBytes: 24 * GB, cpu: '' }

let manager: UtilityProcessManager
let adapter: MemoryProcessAdapter
let translation: TranslationInferenceService
let requests: { process: string; method: string; input: LlmGenerationRequest; plan?: LlmLoadPlan }[]
/** Answers one generation. Tests replace it to fail, wait or cut the text off. */
let answer: (input: LlmGenerationRequest, signal: AbortSignal) => Promise<{ text: string; finish?: string }>

const processes = (name: string) =>
  adapter.spawns.filter((spawn) => spawn.serviceName.endsWith(name)).map(({ child }) => child)
const prompts = () =>
  requests.flatMap(({ method, input }) => {
    const part = input.prompt[0]?.content[0]
    return method === 'generate' && typeof part === 'object' && part.type === 'text' ? [part.text] : []
  })

beforeEach(async () => {
  Object.assign(machine, { host: ROOMY, installed: true, supported: true, cuda: false })
  requests = []
  answer = async () => ({ text: ' Hello. ' })
  BaseService.resetInstances()
  adapter = createMemoryProcessAdapter((child, _index, { serviceName }) => {
    const id = serviceName.slice(serviceName.indexOf('inference.'))
    let loaded = false
    const load = async (
      method: string,
      input: LlmGenerationRequest,
      callHost: (method: string, input: unknown) => Promise<unknown>
    ) => {
      const plan = loaded ? undefined : ((await callHost('prepareLoad', null)) as LlmLoadPlan)
      loaded = true
      requests.push({ process: id, method, input, plan })
      return { engine: input.engine, effectiveContextSize: input.runtime.maxContextSize }
    }
    child.serve<LlmInferenceContract, unknown>({
      id,
      initialize: () => {},
      dispose: () => {},
      handlers: {
        load: (input, { callHost }) => load('load', input, callHost),
        generate: async (input, { callHost, signal }) => {
          await load('generate', input, callHost)
          const { text, finish = 'stop' } = await answer(input, signal)
          return {
            content: [{ type: 'text', text }],
            finishReason: { unified: finish as 'stop', raw: undefined },
            usage: { inputTokens: {}, outputTokens: {} } as never,
            warnings: []
          }
        }
      }
    })
  })
  manager = new UtilityProcessManager({
    adapter,
    logger: createRecordingLogger(),
    resolveEntry: (entry) => `/out/${entry}.js`,
    getTempDir: () => '/tmp/cherry-test'
  })
  await manager._doInit()
  utilityProcessManager.current = manager
  translation = new TranslationInferenceService()
  await translation._doInit()
})
afterEach(async () => {
  vi.useRealTimers()
  await manager._doStop()
})

describe('a translation session', () => {
  it('translates with the prompt and the limits of the model', async () => {
    const session = await translation.openSession(HY_MT3)
    await expect(session.translate({ text: '你好。', from: 'zh-CN', to: 'en-US' })).resolves.toBe('Hello.')
    await session.translate({ text: 'Hello.', from: 'en', to: 'zh-TW' })

    expect(prompts()).toEqual([
      '将以下文本翻译为英语，注意只需要输出翻译后的结果，不要额外解释：\n\n你好。',
      'Translate the following text into Traditional Chinese. Note that you should only output the translated result without any additional explanation:\n\nHello.'
    ])
    expect(requests.map(({ method }) => method)).toEqual(['load', 'generate', 'generate'])
    expect(requests[1].input).toMatchObject({
      engine: 'llama-server',
      executable: '/bin/llama-server',
      modelPath: `/models/${HY_MT3}/Hy-MT3-1.8B-Q4_K_M.gguf`,
      utilityTask: true,
      maxOutputTokens: 512,
      runtime: { maxContextSize: 2048, sampling: { temperature: 0 } }
    })
  })

  it('stays loaded beside the chat model, and neither unloads the other', async () => {
    const chat = new LlmInferenceService()
    await chat._doInit()
    await chat.load(CHAT)
    const session = await translation.openSession(HY_MT3)
    await chat.generate(CHAT, { prompt: [] }, {})
    await session.translate({ text: 'Hello.', from: 'en', to: 'zh' })

    expect(processes('llm')).toHaveLength(1)
    expect(processes('translation')).toHaveLength(1)
    expect([...processes('llm'), ...processes('translation')].some((child) => child.exited)).toBe(false)
    // Each process loaded its model once.
    expect(requests.filter(({ plan }) => plan)).toHaveLength(2)

    await session.close()
    expect(processes('translation')[0].exited).toBe(true)
    expect(processes('llm')[0].exited).toBe(false)
    expect(chat.residency()?.id).toBe(CHAT)
  })

  it('keeps the model through hours of silence, unlike chat', async () => {
    vi.useFakeTimers()
    const chat = new LlmInferenceService()
    await chat._doInit()
    await chat.load(CHAT)
    const session = await translation.openSession(HY_MT3)

    await vi.advanceTimersByTimeAsync(3 * 60 * 60 * 1000)

    expect(processes('llm')[0].exited).toBe(true)
    expect(processes('translation')[0].exited).toBe(false)
    await session.translate({ text: 'Hello.', from: 'en', to: 'zh' })
    expect(processes('translation')).toHaveLength(1)
  })

  it('is the only one at a time, and makes room when it closes', async () => {
    const first = await translation.openSession(HY_MT3)
    await expect(translation.openSession(HY_MT3)).rejects.toMatchObject({ reason: 'busy' })

    const closing = first.close()
    const second = await translation.openSession(HY_MT3)
    await closing
    // Closing twice must not end the session that came after.
    await first.close()
    await expect(second.translate({ text: 'Hello.', from: 'en', to: 'zh' })).resolves.toBe('Hello.')
    expect(processes('translation').map((child) => child.exited)).toEqual([true, false])
    await expect(first.translate({ text: 'Hello.', from: 'en', to: 'zh' })).rejects.toMatchObject({
      reason: 'session_closed'
    })
  })

  it.each(['close', 'abort', 'application stop'])('stops running work and ends the process on %s', async (way) => {
    const controller = new AbortController()
    const session = await translation.openSession(HY_MT3, controller.signal)
    let started = false
    answer = (_, signal) => {
      started = true
      return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
    }
    const running = session.translate({ text: 'One.', from: 'en', to: 'zh' })
    const waiting = session.translate({ text: 'Two.', from: 'en', to: 'zh' })
    const results = Promise.allSettled([running, waiting])
    await waitUntil(() => started, 'translation started')

    if (way === 'close') await session.close()
    else if (way === 'abort') controller.abort()
    else await translation._doStop()

    expect((await results).map(({ status }) => status)).toEqual(['rejected', 'rejected'])
    await waitUntil(() => processes('translation')[0].exited, 'translation process exit')
    expect(prompts()).toHaveLength(1)
    expect(processes('translation')).toHaveLength(1)
  })

  it('cancels one translation without ending the session', async () => {
    const session = await translation.openSession(HY_MT3)
    const controller = new AbortController()
    controller.abort(new Error('outdated'))
    await expect(session.translate({ text: 'One.', from: 'en', to: 'zh', signal: controller.signal })).rejects.toThrow(
      'outdated'
    )
    await expect(session.translate({ text: 'Two.', from: 'en', to: 'zh' })).resolves.toBe('Hello.')
    expect(processes('translation')).toHaveLength(1)
  })

  it('loads the model again after a crash', async () => {
    const session = await translation.openSession(HY_MT3)
    answer = async () => {
      processes('translation')[0].exit(139)
      return new Promise(() => {})
    }
    await expect(session.translate({ text: 'One.', from: 'en', to: 'zh' })).rejects.toMatchObject({
      code: 'PROCESS_EXITED'
    })
    answer = async () => ({ text: 'again' })
    await expect(session.translate({ text: 'Two.', from: 'en', to: 'zh' })).resolves.toBe('again')
    expect(processes('translation')).toHaveLength(2)
  })

  it('reports a text that does not fit instead of half a translation', async () => {
    const session = await translation.openSession(HY_MT3)
    answer = async () => ({ text: 'half', finish: 'length' })
    await expect(session.translate({ text: 'Long.', from: 'en', to: 'zh' })).rejects.toMatchObject({
      reason: 'text_too_long'
    })
    answer = async () => {
      throw Object.assign(new Error('too many tokens'), { code: 'context_overflow' })
    }
    await expect(session.translate({ text: 'Longer.', from: 'en', to: 'zh' })).rejects.toMatchObject({
      reason: 'text_too_long'
    })
  })

  it('refuses a direction the model does not know, and does not ask it about empty text', async () => {
    const session = await translation.openSession(HY_MT3)
    await expect(session.translate({ text: 'Hi', from: 'en', to: 'tlh' })).rejects.toMatchObject({
      reason: 'unsupported'
    })
    await expect(session.translate({ text: 'Hi', from: 'en-GB', to: 'en-US' })).rejects.toMatchObject({
      reason: 'unsupported'
    })
    await expect(session.translate({ text: ' ', from: 'en', to: 'zh' })).resolves.toBe('')
    expect(prompts()).toEqual([])
  })
})

describe('deletion', () => {
  it('is refused for as long as the session is open, also through silence', async () => {
    const session = await translation.openSession(HY_MT3)
    await session.translate({ text: 'Hello.', from: 'en', to: 'zh' })
    expect(translation.hasOpenSession()).toBe(true)
    expect(translation.acquireRemovalGuard(HY_MT3)).toBeUndefined()

    await session.close()
    expect(translation.hasOpenSession()).toBe(false)
    const release = translation.acquireRemovalGuard(HY_MT3)!
    // A session that starts while the files are being deleted finds no model.
    await expect(translation.openSession(HY_MT3)).rejects.toMatchObject({ reason: 'not_installed' })
    release()
    await expect(translation.openSession(HY_MT3)).resolves.toBeDefined()
  })
})

describe('memory', () => {
  const GPU = { ...ROOMY, backend: 'vulkan' }

  it('refuses a session when memory is short, and leaves the chat model loaded', async () => {
    const chat = new LlmInferenceService()
    await chat._doInit()
    await chat.load(CHAT)
    machine.host = { ...ROOMY, availableBytes: 2 * GB }

    await expect(translation.openSession(HY_MT3)).rejects.toMatchObject({ reason: 'insufficient_memory' })
    expect(processes('translation')[0].exited).toBe(true)
    expect(processes('llm')[0].exited).toBe(false)

    machine.host = ROOMY
    await expect(translation.openSession(HY_MT3)).resolves.toBeDefined()
  })

  it.each([
    ['the graphics card when it has room', { kind: 'dedicated', totalBytes: 8 * GB, freeBytes: 6 * GB }, 'vulkan'],
    ['the CPU when chat fills the card', { kind: 'dedicated', totalBytes: 8 * GB, freeBytes: GB }, 'cpu'],
    ['the CPU when the card does not say', undefined, 'cpu']
  ])('uses %s', async (_, gpuMemory, backend) => {
    machine.host = { ...GPU, gpuMemory }
    await translation.openSession(HY_MT3)
    expect(requests[0].plan).toEqual({ backend, slots: 1 })
  })

  it('uses CUDA only with its downloaded libraries', async () => {
    machine.host = { ...GPU, backend: 'cuda', gpuMemory: { kind: 'dedicated', totalBytes: 8 * GB, freeBytes: 6 * GB } }
    const session = await translation.openSession(HY_MT3)
    expect(requests[0].plan?.backend).toBe('cpu')
    await session.close()
    machine.cuda = true
    await translation.openSession(HY_MT3)
    expect(requests[1].plan).toMatchObject({ backend: 'cuda', cuda: { runtimeDir: '/cuda' } })
  })
})

describe('what a caller can ask', () => {
  it('answers for each direction whether the model suits it', () => {
    expect(translation.checkModel(HY_MT3, { from: 'zh-CN', to: 'en' })).toEqual({ suitable: true, measured: true })
    expect(translation.checkModel(HY_MT3, { from: 'zh', to: 'fr' })).toEqual({ suitable: true, measured: false })
    machine.supported = false
    expect(translation.checkModel(HY_MT3, { from: 'zh', to: 'tlh' })).toMatchObject({
      suitable: false,
      reasons: [expect.stringMatching(/^unsupported-/), 'unsupported-language']
    })
    expect(translation.checkModel('qwen3.5-4b-q4_k_m', { from: 'zh', to: 'en' })).toEqual({
      suitable: false,
      reasons: ['unknown-model']
    })
  })

  it('names the reason when a session cannot start', async () => {
    machine.installed = false
    await expect(translation.openSession(HY_MT3)).rejects.toMatchObject({ reason: 'not_installed' })
    machine.supported = false
    await expect(translation.openSession(HY_MT3)).rejects.toMatchObject({ reason: 'unsupported' })
    Object.assign(machine, { installed: true, supported: true })
    await expect(translation.openSession(HY_MT3)).resolves.toBeDefined()
  })
})
