import { EventEmitter } from 'node:events'
import { PassThrough, Readable } from 'node:stream'

import type { LanguageModelV3, LanguageModelV3Prompt } from '@ai-sdk/provider'
import { generateText, type ModelMessage } from 'ai'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { routeToolResultMedia } from '@main/ai/messages/messageCapabilities'
import { classifyErrorCategory } from '@shared/utils/errorCategory'

import { LLM_INCOMPATIBLE_RUNTIME } from '../../../capabilities/llm/protocol'
import type { LlamaServerGenerationRequest } from '../../../engines/llamaServer/adapter'

const VISION_CAPS = { image: true, video: false, audio: false }
const NO_TOOL_MEDIA_CAPS = { image: false, video: false, audio: false }

async function toLanguageModelPrompt(messages: ModelMessage[]): Promise<LanguageModelV3Prompt> {
  let captured: LanguageModelV3Prompt | undefined
  const model = {
    specificationVersion: 'v3',
    provider: 'test',
    modelId: 'vision-test',
    supportedUrls: {},
    doGenerate: async (options: { prompt: LanguageModelV3Prompt }) => {
      captured = options.prompt
      return {
        content: [{ type: 'text' as const, text: 'ok' }],
        finishReason: { unified: 'stop' as const, raw: 'stop' },
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        warnings: []
      }
    },
    doStream: async () => {
      throw new Error('unused')
    }
  } as unknown as LanguageModelV3

  await generateText({ model, messages, maxRetries: 0 })
  if (!captured) throw new Error('expected generateText to capture prompt')
  return captured.map((message) => {
    if (message.role !== 'user') return message
    return {
      ...message,
      content: message.content.map((part) => {
        if (part.type !== 'file') return part
        const data = part.data instanceof Uint8Array ? Buffer.from(part.data).toString('base64') : part.data.toString()
        return { ...part, data }
      })
    }
  })
}

const { spawnMock, agentRequestMock, agentDestroyMock } = vi.hoisted(() => ({
  spawnMock: vi.fn(),
  agentRequestMock: vi.fn(),
  agentDestroyMock: vi.fn(async () => undefined)
}))

vi.mock('node:child_process', () => ({
  spawn: spawnMock
}))

vi.mock('undici', () => ({
  Agent: class MockAgent {
    request = agentRequestMock
    destroy = agentDestroyMock
  }
}))

const { formatLlamaServerExitDiagnostic, generateMultimodal, stopMultimodalServer } =
  await import('../../../engines/llamaServer/executor')

function makeChildProcess() {
  const proc = new EventEmitter() as EventEmitter & {
    stdin: PassThrough
    stderr: PassThrough
    exitCode: number | null
    signalCode: NodeJS.Signals | null
    kill: ReturnType<typeof vi.fn>
  }
  proc.stdin = new PassThrough()
  proc.stderr = new PassThrough()
  proc.exitCode = null
  proc.signalCode = null
  proc.kill = vi.fn(() => {
    proc.exitCode = 0
    proc.emit('close', 0)
    return true
  })
  return proc
}

const REQUEST: LlamaServerGenerationRequest = {
  releaseId: 'test-release',
  modelPath: '/tmp/model.gguf',
  runtime: {
    maxContextSize: 8192,
    sampling: { temperature: 1, topP: 0.95, topK: 20, presencePenalty: 1.5 }
  },
  prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
  stream: false,
  loadPlan: { backend: 'cpu', slots: 1 },
  engine: 'llama-server',
  executable: '/tmp/llama-server',
  projector: '/tmp/mmproj.gguf',
  imageMinTokens: 512,
  ffmpegDir: '/tmp/ffmpeg'
}

beforeEach(async () => {
  await stopMultimodalServer()
  spawnMock.mockReset()
  agentRequestMock.mockReset()
  agentDestroyMock.mockClear()
})

describe('multimodalServer', () => {
  it('recovers a reasoning-only stop after a tool result without exposing thought text or repeating the tool', async () => {
    const child = makeChildProcess()
    spawnMock.mockReturnValueOnce(child)
    const requests: Record<string, unknown>[] = []
    agentRequestMock.mockImplementation(async ({ path, body }) => {
      if (path === '/props')
        return { statusCode: 200, body: { json: async () => ({ default_generation_settings: { n_ctx: 8192 } }) } }
      if (path === '/v1/chat/completions/input_tokens')
        return { statusCode: 200, body: { json: async () => ({ input_tokens: 200 }) } }
      const request = JSON.parse(body)
      requests.push(request)
      const delta = requests.length === 1 ? { reasoning_content: 'private draft' } : { content: '13' }
      const frame = {
        choices: [{ delta, finish_reason: 'stop' }],
        usage: { prompt_tokens: 200, completion_tokens: requests.length === 1 ? 20 : 1 }
      }
      return {
        statusCode: 200,
        body: Readable.from([Buffer.from(`data: ${JSON.stringify(frame)}\n\ndata: [DONE]\n\n`)])
      }
    })
    const emit = vi.fn()
    const run = generateMultimodal(
      {
        ...REQUEST,
        prompt: [
          { role: 'user', content: [{ type: 'text', text: 'Previous question' }] },
          {
            role: 'assistant',
            content: [
              { type: 'reasoning', text: 'previous' },
              { type: 'tool-call', toolName: 'read', toolCallId: 'past', input: {} }
            ]
          },
          {
            role: 'tool',
            content: [
              { type: 'tool-result', toolName: 'read', toolCallId: 'past', output: { type: 'text', value: 'old' } }
            ]
          },
          { role: 'user', content: [{ type: 'text', text: 'Check the stock.' }] },
          {
            role: 'assistant',
            content: [
              { type: 'reasoning', text: 'check inventory' },
              { type: 'tool-call', toolName: 'read', toolCallId: 'now', input: {} }
            ]
          },
          {
            role: 'tool',
            content: [
              { type: 'tool-result', toolName: 'read', toolCallId: 'now', output: { type: 'text', value: '18 - 5' } }
            ]
          }
        ],
        tools: [{ type: 'function', name: 'read', inputSchema: { type: 'object' } }],
        providerOptions: { 'local-llm': { reasoningEffort: 'medium' } },
        maxOutputTokens: 128
      },
      new AbortController().signal,
      emit
    )
    await vi.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(1))
    child.stderr.write('server is listening on http://127.0.0.1:22381\n')
    const result = await run
    expect(requests.map((r) => r.chat_template_kwargs)).toEqual([{ enable_thinking: true }, { enable_thinking: false }])
    expect(requests[0]).not.toHaveProperty('reasoning_budget_tokens')
    expect(requests[0]).not.toHaveProperty('messages.1.reasoning_content')
    expect(requests[0]).toHaveProperty('messages.4.reasoning_content', 'check inventory')
    expect(requests[0]).toHaveProperty('messages.5.tool_call_id', 'now')
    expect(requests[1]).not.toHaveProperty('messages.4.reasoning_content')
    expect(requests[1]).toMatchObject({ id_slot: 0, max_tokens: 108, reasoning_budget_tokens: 0 })
    expect(result.content).toEqual([
      { type: 'reasoning', text: 'private draft' },
      { type: 'text', text: '13' }
    ])
    expect(result.usage).toMatchObject({ inputTokens: { total: 200 }, outputTokens: { total: 21 } })
    expect(result.finishReason.unified).toBe('stop')
  })

  it('reserves a separate title slot, reports real input progress and only loads the selected CUDA plugin', async ({
    onTestFinished
  }) => {
    vi.stubEnv('GGML_BACKEND_PATH', '/unrelated')
    onTestFinished(() => {
      vi.unstubAllEnvs()
    })
    const child = makeChildProcess()
    spawnMock.mockReturnValue(child)
    const cuda = { runtimeDir: '/gpu/libs', plugin: '/gpu/backend/libggml-cuda.so' }
    const { llmHandlers, disposeLlm } = await import('../inferenceLlmHandlers')
    const request = { ...REQUEST, loadPlan: undefined }
    const callHost = vi.fn(async () => ({ backend: 'cuda', slots: 4, cuda }))
    const requests: Record<string, unknown>[] = []
    const pending = Promise.withResolvers<void>()
    agentRequestMock.mockImplementation(async ({ path, body }) => {
      if (path === '/props') return { statusCode: 503, body: { dump: async () => {} } }
      const request = JSON.parse(body)
      requests.push(request)
      if (request.id_slot === 0) await pending.promise
      const sse =
        'data: {"prompt_progress":{"processed":60,"cache":40,"total":80}}\n\ndata: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'
      return { statusCode: 200, body: Readable.from([Buffer.from(sse)]) }
    })
    const emit = vi.fn()
    const context = {
      signal: new AbortController().signal,
      callHost,
      emit,
      logger: { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() }
    }
    onTestFinished(async () => {
      pending.resolve()
      await disposeLlm()
    })
    const first = llmHandlers.generate(
      { ...request, providerOptions: { 'local-llm': { reasoningEffort: 'medium' } }, stream: true },
      context
    )
    await vi.waitFor(() => expect(spawnMock).toHaveBeenCalledOnce())
    child.stderr.write(
      'using device CUDA0 (NVIDIA)\noffloaded 33/33 layers to GPU\nserver is listening on http://127.0.0.1:12345\n'
    )
    await vi.waitFor(() => expect(requests).toHaveLength(1))
    await llmHandlers.generate({ ...request, utilityTask: true }, { ...context, emit: vi.fn() })
    await llmHandlers.generate(request, { ...context, emit: vi.fn() })
    pending.resolve()
    await first
    expect(callHost).toHaveBeenCalledOnce()
    expect(callHost).toHaveBeenCalledWith('prepareLoad', null)
    expect(spawnMock).toHaveBeenCalledOnce()
    const [, args, opts] = spawnMock.mock.calls[0]
    expect(args).toEqual(expect.arrayContaining(['CUDA0', 'auto', '--parallel', '4', '32768']))
    expect(args).toContain('--image-min-tokens')
    expect(args[args.indexOf('--image-min-tokens') + 1]).toBe('512')
    expect(opts.env.GGML_BACKEND_PATH).toBe(cuda.plugin)
    expect(process.env.GGML_BACKEND_PATH).toBe('/unrelated')
    expect(requests.map((req) => req.id_slot)).toEqual([0, 3, 1])
    expect(requests[0]).toMatchObject({ return_progress: true, chat_template_kwargs: { enable_thinking: true } })
    expect(requests[1]).toMatchObject({ chat_template_kwargs: { enable_thinking: false } })
    expect(emit.mock.calls.map(([event]) => event)).toContainEqual({ type: 'prefill', percent: 75 })
    expect(emit.mock.calls.map(([event]) => event)).toContainEqual({ type: 'text-delta', id: '0', delta: 'ok' })
  })

  it.each([
    ['metal', 'MTL0'],
    ['vulkan', 'Vulkan0']
  ] as const)('keeps a working partial %s placement', async (backend, device) => {
    const child = makeChildProcess()
    spawnMock.mockReturnValueOnce(child)
    agentRequestMock.mockResolvedValueOnce({
      statusCode: 200,
      body: { json: async () => ({ default_generation_settings: { n_ctx: 4096 } }) }
    })
    const { default: open } = await import('../../../engines/llamaServer/executor')
    const pending = open(
      { ...REQUEST, loadPlan: { backend, slots: 1, fitTargetMiB: 256 } },
      new AbortController().signal
    )
    await vi.waitFor(() => expect(spawnMock).toHaveBeenCalledOnce())
    child.stderr.write(`using device ${device}\noffloaded 14/25 layers to GPU\nlistening on http://127.0.0.1:12345\n`)
    const session = await pending
    expect(session.info).toMatchObject({ backend, gpuLayers: 14, effectiveContextSize: 4096 })
    const args = spawnMock.mock.calls[0][1]
    expect(args[args.indexOf('--fit') + 1]).toBe('on')
    expect(args[args.indexOf('--fit-target') + 1]).toBe('256')
    expect(args[args.indexOf('--gpu-layers') + 1]).toBe('auto')
    await session.dispose()
  })

  it.each([
    'using device Vulkan0\noffloaded 0/33 layers to GPU',
    'using device CUDA0\noffloaded 33/33 layers to GPU',
    'CPU only'
  ])('rejects a server that did not use Vulkan (%s)', async (output) => {
    const child = makeChildProcess()
    spawnMock.mockReturnValueOnce(child)
    const completion = generateMultimodal(
      { ...REQUEST, loadPlan: { backend: 'vulkan', slots: 1 } },
      new AbortController().signal,
      vi.fn()
    )
    await vi.waitFor(() => expect(spawnMock).toHaveBeenCalledOnce())
    child.stderr.write(output + '\nserver is listening on http://127.0.0.1:12345\n')
    await expect(completion).rejects.toMatchObject({ code: 'offload_failed' })
    expect(child.kill).toHaveBeenCalled()
    expect(agentRequestMock).not.toHaveBeenCalled()
  })

  it('does not cache a destroyed connection when the child exits during the /props probe', async () => {
    const firstChild = makeChildProcess()
    const secondChild = makeChildProcess()
    spawnMock.mockReturnValueOnce(firstChild).mockReturnValueOnce(secondChild)

    let attempt = 0
    agentRequestMock.mockImplementation(async ({ path: reqPath }: { path: string }) => {
      if (reqPath === '/props') {
        attempt += 1
        if (attempt === 1) {
          // Simulate child exiting while /props probe is in flight.
          firstChild.exitCode = 1
          firstChild.emit('close', 1)
          throw new Error('socket destroyed')
        }
        return {
          statusCode: 200,
          body: { json: async () => ({ default_generation_settings: { n_ctx: 4096 } }), dump: async () => undefined }
        }
      }
      const sse =
        'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}],"usage":{"prompt_tokens":2,"completion_tokens":1}}\n\ndata: [DONE]\n\n'
      return {
        statusCode: 200,
        body: Readable.from([Buffer.from(sse)])
      }
    })

    const firstRun = generateMultimodal(REQUEST, new AbortController().signal, vi.fn())
    await vi.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(1))
    firstChild.stderr.write('server is listening on http://127.0.0.1:12345\n')
    await expect(firstRun).rejects.toThrow('exited before initialization completed')

    // The next request must spawn a replacement child instead of reusing the destroyed connection.
    const events: unknown[] = []
    const secondRun = generateMultimodal(REQUEST, new AbortController().signal, (e) => events.push(e))
    await vi.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(2))
    secondChild.stderr.write('server is listening on http://127.0.0.1:12346\n')
    const result = await secondRun

    expect(result.content).toEqual([{ type: 'text', text: 'ok' }])
    expect(events).toEqual([])
    const { default: open } = await import('../../../engines/llamaServer/executor')
    const session = await open(REQUEST, new AbortController().signal)
    expect(session.info).toMatchObject({ engine: 'llama-server', effectiveContextSize: 4096, backend: 'cpu', slots: 1 })
  })

  it('omits --mmproj and --video-ffmpeg-dir for text-only llama-server requests', async () => {
    const child = makeChildProcess()
    spawnMock.mockReturnValueOnce(child)
    agentRequestMock.mockImplementation(async ({ path: reqPath }: { path: string }) => {
      if (reqPath === '/props') {
        return {
          statusCode: 200,
          body: { json: async () => ({ default_generation_settings: { n_ctx: 32768 } }), dump: async () => undefined }
        }
      }
      const sse =
        'data: {"choices":[{"delta":{"content":"hi"},"finish_reason":"stop"}],"usage":{"prompt_tokens":2,"completion_tokens":1}}\n\ndata: [DONE]\n\n'
      return { statusCode: 200, body: Readable.from([Buffer.from(sse)]) }
    })

    const run = generateMultimodal(
      { ...REQUEST, projector: undefined, ffmpegDir: undefined },
      new AbortController().signal,
      vi.fn()
    )
    await vi.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(1))
    child.stderr.write('server is listening on http://127.0.0.1:22345\n')
    await run

    const spawnedArgs = spawnMock.mock.calls[0][1] as string[]
    expect(spawnedArgs).toContain('--model')
    expect(spawnedArgs).not.toContain('--mmproj')
    expect(spawnedArgs).not.toContain('--image-min-tokens')
    expect(spawnedArgs).not.toContain('--video-ffmpeg-dir')
  })

  it('prioritizes actionable error lines ahead of startup noise when llama-server exits', async () => {
    const qwen4Diagnostic = formatLlamaServerExitDiagnostic([
      '0.00.268.212 I cmn common_param: verbosity = 3',
      '0.00.268.542 I srv init_listene: The UI is disabled',
      "0.00.277.462 I srv load_model: loading model 'Qwen4.gguf'",
      "0.02.907.066 E llama_model_load: error loading model: error loading model vocabulary: unknown pre-tokenizer type: 'qwen4'",
      '0.02.907.082 E llama_model_load_from_file_impl: failed to load model',
      '0.03.243.006 I srv operator(): cleaning up before exit...',
      '0.03.247.121 E srv server_run_i: exiting due to model loading error'
    ])
    expect(qwen4Diagnostic.startsWith('0.02.907.066 E llama_model_load:')).toBe(true)
    expect(qwen4Diagnostic).toContain("unknown pre-tokenizer type: 'qwen4'")
    expect(qwen4Diagnostic).not.toContain('verbosity = 3')
    expect(qwen4Diagnostic).not.toContain('exiting due to model loading error')

    const oomDiagnostic = formatLlamaServerExitDiagnostic([
      '0.00.289.304 I srv init_listene: Use --ui/--no-ui to enable/disable',
      'ggml_vulkan: vk::Device::allocateMemory: ErrorOutOfDeviceMemory',
      '0.44.078.799 E ggml_backend_buft_alloc_buffer_n_default: failed to allocate Vulkan0 buffer of size 1073741824',
      '0.44.083.157 E llama_init_from_model: failed to initialize the context: failed to allocate buffer for kv cache'
    ])
    expect(oomDiagnostic).toContain('ErrorOutOfDeviceMemory')
    expect(oomDiagnostic).toContain('failed to allocate buffer for kv cache')
    expect(classifyErrorCategory({ text: `Local llama-server exited (1): ${oomDiagnostic}` })).toBe('prefill_memory')
  })

  it('rejects with LLM_INCOMPATIBLE_RUNTIME and token detail when llama-server exits on unknown pre-tokenizer', async () => {
    const child = makeChildProcess()
    spawnMock.mockReturnValueOnce(child)
    const run = generateMultimodal(
      { ...REQUEST, loadPlan: { backend: 'cpu', slots: 1 } },
      new AbortController().signal,
      vi.fn()
    )
    await vi.waitFor(() => expect(spawnMock).toHaveBeenCalledOnce())
    child.stderr.write(
      "0.02.907.066 E llama_model_load: error loading model: error loading model vocabulary: unknown pre-tokenizer type: 'qwen4'\n"
    )
    child.emit('close', 1)
    await expect(run).rejects.toMatchObject({
      code: LLM_INCOMPATIBLE_RUNTIME,
      message: expect.stringContaining("unknown pre-tokenizer type: 'qwen4'")
    })
  })

  it('restarts resident llama-server when projector, ffmpegDir, or executable changes for the same model and context', async () => {
    const firstChild = makeChildProcess()
    const secondChild = makeChildProcess()
    spawnMock.mockReturnValueOnce(firstChild).mockReturnValueOnce(secondChild)
    agentRequestMock.mockImplementation(async ({ path: reqPath }: { path: string }) => {
      if (reqPath === '/props') {
        return {
          statusCode: 200,
          body: { json: async () => ({ default_generation_settings: { n_ctx: 8192 } }), dump: async () => undefined }
        }
      }
      const sse =
        'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}],"usage":{"prompt_tokens":1,"completion_tokens":1}}\n\ndata: [DONE]\n\n'
      return { statusCode: 200, body: Readable.from([Buffer.from(sse)]) }
    })

    const firstRun = generateMultimodal(
      { ...REQUEST, projector: undefined, ffmpegDir: undefined },
      new AbortController().signal,
      vi.fn()
    )
    await vi.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(1))
    firstChild.stderr.write('server is listening on http://127.0.0.1:22351\n')
    await firstRun

    const secondRun = generateMultimodal(REQUEST, new AbortController().signal, vi.fn())
    await vi.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(2))
    secondChild.stderr.write('server is listening on http://127.0.0.1:22352\n')
    await secondRun

    expect(firstChild.kill).toHaveBeenCalled()
    const secondArgs = spawnMock.mock.calls[1][1] as string[]
    expect(secondArgs).toContain('--mmproj')
    expect(secondArgs).toContain('--video-ffmpeg-dir')
  })

  it('stops child and does not cache resident when aborted during the /props probe', async () => {
    const firstChild = makeChildProcess()
    const secondChild = makeChildProcess()
    spawnMock.mockReturnValueOnce(firstChild).mockReturnValueOnce(secondChild)
    const controller = new AbortController()
    let propsCalls = 0
    agentRequestMock.mockImplementation(async ({ path: reqPath }: { path: string }) => {
      if (reqPath === '/props') {
        propsCalls += 1
        if (propsCalls === 1) {
          controller.abort(new Error('cancelled during props'))
          throw controller.signal.reason
        }
        return {
          statusCode: 200,
          body: { json: async () => ({ default_generation_settings: { n_ctx: 4096 } }), dump: async () => undefined }
        }
      }
      const sse =
        'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}],"usage":{"prompt_tokens":1,"completion_tokens":1}}\n\ndata: [DONE]\n\n'
      return { statusCode: 200, body: Readable.from([Buffer.from(sse)]) }
    })

    const firstRun = generateMultimodal(REQUEST, controller.signal, vi.fn())
    await vi.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(1))
    firstChild.stderr.write('server is listening on http://127.0.0.1:22361\n')
    await expect(firstRun).rejects.toThrow('cancelled during props')
    expect(firstChild.kill).toHaveBeenCalled()
    expect(agentDestroyMock).toHaveBeenCalled()

    const secondRun = generateMultimodal(REQUEST, new AbortController().signal, vi.fn())
    await vi.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(2))
    secondChild.stderr.write('server is listening on http://127.0.0.1:22362\n')
    const result = await secondRun
    expect(result.content).toEqual([{ type: 'text', text: 'ok' }])
  })

  it('surfaces non-JSON HTTP error responses without throwing SyntaxError', async () => {
    const child = makeChildProcess()
    spawnMock.mockReturnValueOnce(child)
    agentRequestMock.mockImplementation(async ({ path: reqPath }: { path: string }) => {
      if (reqPath === '/props') {
        return {
          statusCode: 200,
          body: { json: async () => ({ default_generation_settings: { n_ctx: 8192 } }), dump: async () => undefined }
        }
      }
      return {
        statusCode: 503,
        body: {
          text: async () => 'Loading model',
          json: async () => {
            throw new SyntaxError('Unexpected token L in JSON')
          }
        }
      }
    })

    const run = generateMultimodal(REQUEST, new AbortController().signal, vi.fn())
    await vi.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(1))
    child.stderr.write('server is listening on http://127.0.0.1:22371\n')
    await expect(run).rejects.toThrow('Loading model')
  })

  it('handles usage-only SSE chunks without choices and orders tool calls by index', async () => {
    const child = makeChildProcess()
    spawnMock.mockReturnValueOnce(child)
    agentRequestMock.mockImplementation(async ({ path: reqPath }: { path: string }) => {
      if (reqPath === '/props') {
        return {
          statusCode: 200,
          body: { json: async () => ({ default_generation_settings: { n_ctx: 8192 } }), dump: async () => undefined }
        }
      }
      const sse = [
        'data: {"choices":[{"delta":{"tool_calls":[{"index":1,"id":"second-native","function":{"name":"second","arguments":"{\\"b\\":2}"}}]}}]}',
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"name":"first","arguments":"{\\"a\\":1}"}}]},"finish_reason":"tool_calls"}]}',
        'data: {"usage":{"prompt_tokens":10,"completion_tokens":5}}',
        'data: [DONE]'
      ].join('\n\n')
      return { statusCode: 200, body: Readable.from([Buffer.from(`${sse}\n\n`)]) }
    })

    const run = generateMultimodal(REQUEST, new AbortController().signal, vi.fn())
    await vi.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(1))
    child.stderr.write('server is listening on http://127.0.0.1:22381\n')
    const result = await run

    expect(result.finishReason.unified).toBe('tool-calls')
    expect(result.usage).toMatchObject({ inputTokens: { total: 10 }, outputTokens: { total: 5 } })
    expect(result.content.filter((part) => part.type === 'tool-call')).toMatchObject([
      { toolName: 'first', input: '{"a":1}' },
      { toolCallId: 'second-native', toolName: 'second', input: '{"b":2}' }
    ])
  })

  it('preserves raw malformed tool call arguments and defaults empty arguments to {}', async () => {
    const child = makeChildProcess()
    spawnMock.mockReturnValueOnce(child)
    agentRequestMock.mockImplementation(async ({ path: reqPath }: { path: string }) => {
      if (reqPath === '/props') {
        return {
          statusCode: 200,
          body: { json: async () => ({ default_generation_settings: { n_ctx: 8192 } }), dump: async () => undefined }
        }
      }
      const sse = [
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"bad-call","function":{"name":"search","arguments":"{\\"query\\": \\"unterminated"}}]}}]}',
        'data: {"choices":[{"delta":{"tool_calls":[{"index":1,"id":"empty-call","function":{"name":"ping","arguments":"   "}}]}}]}',
        'data: {"choices":[{"delta":{"tool_calls":[{"index":2,"id":"good-call","function":{"name":"read","arguments":"{\\"id\\":42}"}}]},"finish_reason":"tool_calls"}]}',
        'data: {"usage":{"prompt_tokens":10,"completion_tokens":5}}',
        'data: [DONE]'
      ].join('\n\n')
      return { statusCode: 200, body: Readable.from([Buffer.from(`${sse}\n\n`)]) }
    })

    const run = generateMultimodal(REQUEST, new AbortController().signal, vi.fn())
    await vi.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(1))
    child.stderr.write('server is listening on http://127.0.0.1:22382\n')
    const result = await run

    expect(result.finishReason.unified).toBe('tool-calls')
    expect(result.content.filter((part) => part.type === 'tool-call')).toMatchObject([
      { toolCallId: 'bad-call', toolName: 'search', input: '{"query": "unterminated' },
      { toolCallId: 'empty-call', toolName: 'ping', input: '{}' },
      { toolCallId: 'good-call', toolName: 'read', input: '{"id":42}' }
    ])
  })

  it.each([
    ['unset', undefined],
    ['none', { 'local-llm': { reasoningEffort: 'none' } }]
  ] as const)(
    'sends reasoning_budget_tokens=0 and keeps max_tokens=32 when reasoningEffort is %s',
    async (_label, providerOptions) => {
      const child = makeChildProcess()
      spawnMock.mockReturnValueOnce(child)
      const requests: Record<string, unknown>[] = []
      agentRequestMock.mockImplementation(async ({ path: reqPath, body }: { path: string; body?: string }) => {
        if (reqPath === '/props') {
          return {
            statusCode: 200,
            body: { json: async () => ({ default_generation_settings: { n_ctx: 8192 } }), dump: async () => undefined }
          }
        }
        const request = JSON.parse(body ?? '{}') as Record<string, unknown>
        requests.push(request)
        // Simulate gpt-oss Harmony: without reasoning_budget_tokens=0 it burns the 32-token budget in analysis.
        const frame =
          request.reasoning_budget_tokens === 0
            ? {
                choices: [{ delta: { content: 'Paris' }, finish_reason: 'stop' }],
                usage: { prompt_tokens: 81, completion_tokens: 11 }
              }
            : {
                choices: [{ delta: { reasoning_content: 'hidden analysis draft' }, finish_reason: 'length' }],
                usage: { prompt_tokens: 81, completion_tokens: 32 }
              }
        return {
          statusCode: 200,
          body: Readable.from([Buffer.from(`data: ${JSON.stringify(frame)}\n\ndata: [DONE]\n\n`)])
        }
      })

      const run = generateMultimodal(
        {
          ...REQUEST,
          prompt: [
            {
              role: 'user',
              content: [{ type: 'text', text: 'What is the capital of France? Answer with the city name only.' }]
            }
          ],
          maxOutputTokens: 32,
          providerOptions
        },
        new AbortController().signal,
        vi.fn()
      )
      await vi.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(1))
      child.stderr.write('server is listening on http://127.0.0.1:22390\n')
      const result = await run

      expect(requests).toHaveLength(1)
      expect(requests[0]).toMatchObject({
        chat_template_kwargs: { enable_thinking: false },
        reasoning_budget_tokens: 0,
        max_tokens: 32
      })
      expect(result.content).toEqual([{ type: 'text', text: 'Paris' }])
      expect(result.finishReason.unified).toBe('stop')
      expect(result.usage.outputTokens.total).toBe(11)
    }
  )

  it.each([
    ['length', /output token limit/i],
    ['stop', /while thinking is disabled/i]
  ] as const)(
    'fails loudly without leaking suppressed reasoning when non-thinking finishes with %s and no answer',
    async (finishReason, expectedPattern) => {
      const child = makeChildProcess()
      spawnMock.mockReturnValueOnce(child)
      const requests: Record<string, unknown>[] = []
      agentRequestMock.mockImplementation(async ({ path: reqPath, body }: { path: string; body?: string }) => {
        if (reqPath === '/props') {
          return {
            statusCode: 200,
            body: { json: async () => ({ default_generation_settings: { n_ctx: 8192 } }), dump: async () => undefined }
          }
        }
        const request = JSON.parse(body ?? '{}') as Record<string, unknown>
        requests.push(request)
        const frame = {
          choices: [{ delta: { reasoning_content: 'secret chain of thought' }, finish_reason: finishReason }],
          usage: { prompt_tokens: 81, completion_tokens: 32 }
        }
        return {
          statusCode: 200,
          body: Readable.from([Buffer.from(`data: ${JSON.stringify(frame)}\n\ndata: [DONE]\n\n`)])
        }
      })

      const emit = vi.fn()
      const run = generateMultimodal(
        {
          ...REQUEST,
          stream: true,
          maxOutputTokens: 32,
          providerOptions: { 'local-llm': { reasoningEffort: 'none' } }
        },
        new AbortController().signal,
        emit
      )
      await vi.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(1))
      child.stderr.write('server is listening on http://127.0.0.1:22391\n')

      await expect(run).rejects.toThrow(/hidden reasoning/i)
      await expect(run).rejects.toThrow(expectedPattern)
      expect(requests).toHaveLength(1)
      expect(requests[0]).toMatchObject({ max_tokens: 32, reasoning_budget_tokens: 0 })
      const emittedTypes = emit.mock.calls.map(([event]) => (event as { type: string }).type)
      expect(emittedTypes).not.toContain('text-delta')
      expect(emittedTypes).not.toContain('reasoning-delta')
    }
  )

  it('omits reasoning_budget_tokens when thinking is explicitly enabled and alternates cleanly on one resident server', async () => {
    const child = makeChildProcess()
    spawnMock.mockReturnValueOnce(child)
    const requests: Record<string, unknown>[] = []
    agentRequestMock.mockImplementation(async ({ path: reqPath, body }: { path: string; body?: string }) => {
      if (reqPath === '/props') {
        return {
          statusCode: 200,
          body: { json: async () => ({ default_generation_settings: { n_ctx: 8192 } }), dump: async () => undefined }
        }
      }
      const request = JSON.parse(body ?? '{}') as Record<string, unknown>
      requests.push(request)
      const isThinking = (request.chat_template_kwargs as { enable_thinking?: boolean })?.enable_thinking === true
      const delta = isThinking ? { reasoning_content: 'Thinking step', content: 'Paris' } : { content: 'Paris' }
      const frame = {
        choices: [{ delta, finish_reason: 'stop' }],
        usage: { prompt_tokens: 24, completion_tokens: isThinking ? 37 : 2 }
      }
      return {
        statusCode: 200,
        body: Readable.from([Buffer.from(`data: ${JSON.stringify(frame)}\n\ndata: [DONE]\n\n`)])
      }
    })

    const firstRun = generateMultimodal(
      { ...REQUEST, maxOutputTokens: 256, providerOptions: { 'local-llm': { reasoningEffort: 'medium' } } },
      new AbortController().signal,
      vi.fn()
    )
    await vi.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(1))
    child.stderr.write('server is listening on http://127.0.0.1:22392\n')
    const first = await firstRun

    const second = await generateMultimodal(
      { ...REQUEST, maxOutputTokens: 32, providerOptions: { 'local-llm': { reasoningEffort: 'none' } } },
      new AbortController().signal,
      vi.fn()
    )
    const third = await generateMultimodal(
      { ...REQUEST, maxOutputTokens: 256, providerOptions: { 'local-llm': { reasoningEffort: 'medium' } } },
      new AbortController().signal,
      vi.fn()
    )

    expect(spawnMock).toHaveBeenCalledTimes(1)
    expect(requests).toHaveLength(3)
    expect(requests[0]).toMatchObject({ chat_template_kwargs: { enable_thinking: true }, max_tokens: 256 })
    expect(requests[0]).not.toHaveProperty('reasoning_budget_tokens')
    expect(requests[1]).toMatchObject({
      chat_template_kwargs: { enable_thinking: false },
      reasoning_budget_tokens: 0,
      max_tokens: 32
    })
    expect(requests[2]).toMatchObject({ chat_template_kwargs: { enable_thinking: true }, max_tokens: 256 })
    expect(requests[2]).not.toHaveProperty('reasoning_budget_tokens')

    expect(first.content).toEqual([
      { type: 'reasoning', text: 'Thinking step' },
      { type: 'text', text: 'Paris' }
    ])
    expect(second.content).toEqual([{ type: 'text', text: 'Paris' }])
    expect(third.content).toEqual([
      { type: 'reasoning', text: 'Thinking step' },
      { type: 'text', text: 'Paris' }
    ])
  })

  it('inlines assistant tool calls in LFM2.5 Pythonic format when the chat template ignores tool_calls', async () => {
    const child = makeChildProcess()
    spawnMock.mockReturnValueOnce(child)
    const lfmTemplate =
      '{{- bos_token -}}{%- if tools -%}{%- set ns.system_prompt = "List of tools: [" -%}{%- endif -%}{%- for message in messages -%}{{- "<|im_start|>" + message["role"] + "\\n" + message["content"] + "<|im_end|>\\n" -}}{%- endfor -%}'
    const requests: Record<string, unknown>[] = []
    agentRequestMock.mockImplementation(async ({ path: reqPath, body }: { path: string; body?: string }) => {
      if (reqPath === '/props') {
        return {
          statusCode: 200,
          body: {
            json: async () => ({
              default_generation_settings: { n_ctx: 32768 },
              chat_template: lfmTemplate,
              chat_template_caps: { supports_tools: true, supports_tool_calls: false }
            }),
            dump: async () => undefined
          }
        }
      }
      requests.push(JSON.parse(body ?? '{}') as Record<string, unknown>)
      const frame = {
        choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 10, completion_tokens: 1 }
      }
      return {
        statusCode: 200,
        body: Readable.from([Buffer.from(`data: ${JSON.stringify(frame)}\n\ndata: [DONE]\n\n`)])
      }
    })

    const toolName = 'mcp__calendar__get_date_abc'
    const run = generateMultimodal(
      {
        ...REQUEST,
        prompt: [
          { role: 'user', content: [{ type: 'text', text: 'Check Shanghai then Honolulu' }] },
          {
            role: 'assistant',
            content: [
              { type: 'text', text: 'Checking Shanghai first.' },
              {
                type: 'tool-call',
                toolCallId: 'call-sh',
                toolName,
                input: {
                  timeZone: 'Asia/Shanghai',
                  includeTime: true,
                  skipCache: false,
                  limit: 2,
                  note: null,
                  filters: { days: [1, 2] },
                  ignored: undefined
                }
              },
              {
                type: 'tool-call',
                toolCallId: 'call-str',
                toolName,
                input: '{"timeZone":"Pacific/Honolulu"}'
              },
              {
                type: 'tool-call',
                toolCallId: 'call-empty',
                toolName,
                input: undefined
              }
            ]
          },
          {
            role: 'tool',
            content: [
              {
                type: 'tool-result',
                toolCallId: 'call-sh',
                toolName,
                output: { type: 'text', value: '2026-12-29' }
              }
            ]
          }
        ],
        tools: [
          {
            type: 'function',
            name: toolName,
            inputSchema: { type: 'object', properties: { timeZone: { type: 'string' } }, required: ['timeZone'] }
          }
        ]
      },
      new AbortController().signal,
      vi.fn()
    )
    await vi.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(1))
    child.stderr.write('server is listening on http://127.0.0.1:22401\n')
    await run

    expect(requests).toHaveLength(1)
    const messages = requests[0].messages as Record<string, unknown>[]
    expect(messages[1]).toEqual({
      role: 'assistant',
      content:
        'Checking Shanghai first.\n<|tool_call_start|>[' +
        'mcp__calendar__get_date_abc(timeZone="Asia/Shanghai", includeTime=True, skipCache=False, limit=2, note=None, filters={"days": [1, 2]}), ' +
        'mcp__calendar__get_date_abc(timeZone="Pacific/Honolulu"), ' +
        'mcp__calendar__get_date_abc()' +
        ']<|tool_call_end|>'
    })
    expect(messages[1]).not.toHaveProperty('tool_calls')
    expect(messages[2]).toEqual({ role: 'tool', tool_call_id: 'call-sh', content: '2026-12-29' })
  })

  it('keeps standard OpenAI tool_calls replay when the chat template handles tool_calls natively', async () => {
    const child = makeChildProcess()
    spawnMock.mockReturnValueOnce(child)
    const qwenTemplate = '{% for message in messages %}{% if message.tool_calls %}{% endif %}{% endfor %}'
    const requests: Record<string, unknown>[] = []
    agentRequestMock.mockImplementation(async ({ path: reqPath, body }: { path: string; body?: string }) => {
      if (reqPath === '/props') {
        return {
          statusCode: 200,
          body: {
            json: async () => ({
              default_generation_settings: { n_ctx: 32768 },
              chat_template: qwenTemplate,
              chat_template_caps: { supports_tools: true, supports_tool_calls: true }
            }),
            dump: async () => undefined
          }
        }
      }
      requests.push(JSON.parse(body ?? '{}') as Record<string, unknown>)
      const frame = {
        choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 10, completion_tokens: 1 }
      }
      return {
        statusCode: 200,
        body: Readable.from([Buffer.from(`data: ${JSON.stringify(frame)}\n\ndata: [DONE]\n\n`)])
      }
    })

    const toolName = 'mcp__calendar__get_date_abc'
    const run = generateMultimodal(
      {
        ...REQUEST,
        prompt: [
          { role: 'user', content: [{ type: 'text', text: 'Check Shanghai then Honolulu' }] },
          {
            role: 'assistant',
            content: [{ type: 'tool-call', toolCallId: 'call-sh', toolName, input: { timeZone: 'Asia/Shanghai' } }]
          },
          {
            role: 'tool',
            content: [
              {
                type: 'tool-result',
                toolCallId: 'call-sh',
                toolName,
                output: { type: 'text', value: '2026-12-29' }
              }
            ]
          }
        ],
        tools: [
          {
            type: 'function',
            name: toolName,
            inputSchema: { type: 'object', properties: { timeZone: { type: 'string' } }, required: ['timeZone'] }
          }
        ]
      },
      new AbortController().signal,
      vi.fn()
    )
    await vi.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(1))
    child.stderr.write('server is listening on http://127.0.0.1:22402\n')
    await run

    const messages = requests[0].messages as Record<string, unknown>[]
    expect(messages[1]).toEqual({
      role: 'assistant',
      content: '',
      tool_calls: [
        {
          id: 'call-sh',
          type: 'function',
          function: { name: toolName, arguments: '{"timeZone":"Asia/Shanghai"}' }
        }
      ]
    })
  })

  it('normalizes a unique declared-parameter dot suffix while leaving exact, unmatched, no-property, ambiguous, and short alias names untouched', async () => {
    const child = makeChildProcess()
    spawnMock.mockReturnValueOnce(child)
    agentRequestMock.mockImplementation(async ({ path: reqPath }: { path: string }) => {
      if (reqPath === '/props') {
        return {
          statusCode: 200,
          body: { json: async () => ({ default_generation_settings: { n_ctx: 8192 } }), dump: async () => undefined }
        }
      }
      const sse = [
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c-exact","function":{"name":"mcp__calendar__get_date_abc","arguments":"{\\"timeZone\\":\\"Asia/Shanghai\\"}"}}]}}]}',
        'data: {"choices":[{"delta":{"tool_calls":[{"index":1,"id":"c-norm","function":{"name":"mcp__calendar__get_date_abc.timeZoneAsiaShanghai","arguments":"{\\"timeZone\\":\\"Pacific/Honolulu\\"}"}}]}}]}',
        'data: {"choices":[{"delta":{"tool_calls":[{"index":2,"id":"c-bad","function":{"name":"mcp__calendar__get_date_abc.notAProperty","arguments":"{\\"timeZone\\":\\"Asia/Shanghai\\"}"}}]}}]}',
        'data: {"choices":[{"delta":{"tool_calls":[{"index":3,"id":"c-noprops","function":{"name":"ping.extraSuffix","arguments":"{}"}}]}}]}',
        'data: {"choices":[{"delta":{"tool_calls":[{"index":4,"id":"c-alias","function":{"name":"get_date","arguments":"{\\"timeZone\\":\\"Asia/Shanghai\\"}"}}]}}]}',
        'data: {"choices":[{"delta":{"tool_calls":[{"index":5,"id":"c-ambig","function":{"name":"cal.v1.timeZoneShanghai","arguments":"{}"}}]},"finish_reason":"tool_calls"}]}',
        'data: {"usage":{"prompt_tokens":10,"completion_tokens":5}}',
        'data: [DONE]'
      ].join('\n\n')
      return { statusCode: 200, body: Readable.from([Buffer.from(`${sse}\n\n`)]) }
    })

    const run = generateMultimodal(
      {
        ...REQUEST,
        tools: [
          {
            type: 'function',
            name: 'mcp__calendar__get_date_abc',
            inputSchema: { type: 'object', properties: { timeZone: { type: 'string' } } }
          },
          { type: 'function', name: 'ping', inputSchema: { type: 'object' } },
          {
            type: 'function',
            name: 'cal',
            inputSchema: { type: 'object', properties: { v1: { type: 'string' } } }
          },
          {
            type: 'function',
            name: 'cal.v1',
            inputSchema: { type: 'object', properties: { timeZone: { type: 'string' } } }
          }
        ]
      },
      new AbortController().signal,
      vi.fn()
    )
    await vi.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(1))
    child.stderr.write('server is listening on http://127.0.0.1:22403\n')
    const result = await run

    expect(result.content.filter((part) => part.type === 'tool-call')).toEqual([
      {
        type: 'tool-call',
        toolCallId: 'c-exact',
        toolName: 'mcp__calendar__get_date_abc',
        input: '{"timeZone":"Asia/Shanghai"}'
      },
      {
        type: 'tool-call',
        toolCallId: 'c-norm',
        toolName: 'mcp__calendar__get_date_abc',
        input: '{"timeZone":"Pacific/Honolulu"}'
      },
      {
        type: 'tool-call',
        toolCallId: 'c-bad',
        toolName: 'mcp__calendar__get_date_abc.notAProperty',
        input: '{"timeZone":"Asia/Shanghai"}'
      },
      {
        type: 'tool-call',
        toolCallId: 'c-noprops',
        toolName: 'ping.extraSuffix',
        input: '{}'
      },
      {
        type: 'tool-call',
        toolCallId: 'c-alias',
        toolName: 'get_date',
        input: '{"timeZone":"Asia/Shanghai"}'
      },
      {
        type: 'tool-call',
        toolCallId: 'c-ambig',
        toolName: 'cal.v1.timeZoneShanghai',
        input: '{}'
      }
    ])
  })

  it('keeps tool calls separate when SSE reuses index 0 with distinct non-empty ids', async () => {
    const child = makeChildProcess()
    spawnMock.mockReturnValueOnce(child)
    agentRequestMock.mockImplementation(async ({ path: reqPath }: { path: string }) => {
      if (reqPath === '/props') {
        return {
          statusCode: 200,
          body: { json: async () => ({ default_generation_settings: { n_ctx: 8192 } }), dump: async () => undefined }
        }
      }
      const sse = [
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call-shanghai","function":{"name":"mcp__calendar__get_date_abc","arguments":"{\\"timeZone\\":"}}]}}]}',
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\"Asia/Shanghai\\"}"}}]}}]}',
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call-honolulu","function":{"name":"mcp__calendar__get_date_abc","arguments":"{\\"timeZone\\":"}}]}}]}',
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\"Pacific/Honolulu\\"}"}}]},"finish_reason":"tool_calls"}]}',
        'data: {"usage":{"prompt_tokens":10,"completion_tokens":5}}',
        'data: [DONE]'
      ].join('\n\n')
      return { statusCode: 200, body: Readable.from([Buffer.from(`${sse}\n\n`)]) }
    })

    const run = generateMultimodal(
      {
        ...REQUEST,
        tools: [
          {
            type: 'function',
            name: 'mcp__calendar__get_date_abc',
            inputSchema: { type: 'object', properties: { timeZone: { type: 'string' } } }
          }
        ]
      },
      new AbortController().signal,
      vi.fn()
    )
    await vi.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(1))
    child.stderr.write('server is listening on http://127.0.0.1:22404\n')
    const result = await run

    expect(result.content.filter((part) => part.type === 'tool-call')).toEqual([
      {
        type: 'tool-call',
        toolCallId: 'call-shanghai',
        toolName: 'mcp__calendar__get_date_abc',
        input: '{"timeZone":"Asia/Shanghai"}'
      },
      {
        type: 'tool-call',
        toolCallId: 'call-honolulu',
        toolName: 'mcp__calendar__get_date_abc',
        input: '{"timeZone":"Pacific/Honolulu"}'
      }
    ])
  })

  it('drops oldest complete rounds on a 4-round 8192-context LFM conversation when cumulative history reaches 8506 tokens', async () => {
    const child = makeChildProcess()
    spawnMock.mockReturnValueOnce(child)
    const tokenByFirstUserText: Record<string, number> = {
      'notice 1': 8506,
      'notice 2': 7850,
      'notice 3': 7100,
      'notice 4': 6400
    }
    const completionRequests: Record<string, unknown>[] = []
    const tokenMeasurements: Record<string, unknown>[] = []
    agentRequestMock.mockImplementation(async ({ path: reqPath, body }: { path: string; body?: string }) => {
      if (reqPath === '/props') {
        return {
          statusCode: 200,
          body: { json: async () => ({ default_generation_settings: { n_ctx: 8192 } }), dump: async () => undefined }
        }
      }
      const parsed = JSON.parse(body ?? '{}') as Record<string, unknown>
      if (reqPath === '/v1/chat/completions/input_tokens') {
        tokenMeasurements.push(parsed)
        const messages = parsed.messages as Array<{ role: string; content: string }>
        const firstUser = messages.find((m) => m.role === 'user')?.content ?? ''
        return {
          statusCode: 200,
          body: { json: async () => ({ input_tokens: tokenByFirstUserText[firstUser] ?? 0 }) }
        }
      }
      completionRequests.push(parsed)
      const frame = {
        choices: [{ delta: { content: 'rewritten notice 4' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 7100, completion_tokens: 120 }
      }
      return {
        statusCode: 200,
        body: Readable.from([Buffer.from(`data: ${JSON.stringify(frame)}\n\ndata: [DONE]\n\n`)])
      }
    })

    const run = generateMultimodal(
      {
        ...REQUEST,
        prompt: [
          { role: 'system', content: 'Rewrite notices.' },
          { role: 'user', content: [{ type: 'text', text: 'notice 1' }] },
          { role: 'assistant', content: [{ type: 'text', text: 'reply 1' }] },
          { role: 'user', content: [{ type: 'text', text: 'notice 2' }] },
          { role: 'assistant', content: [{ type: 'text', text: 'reply 2' }] },
          { role: 'user', content: [{ type: 'text', text: 'notice 3' }] },
          { role: 'assistant', content: [{ type: 'text', text: 'reply 3' }] },
          { role: 'user', content: [{ type: 'text', text: 'notice 4' }] }
        ]
      },
      new AbortController().signal,
      vi.fn()
    )
    await vi.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(1))
    child.stderr.write('server is listening on http://127.0.0.1:22410\n')
    const result = await run

    expect(result.content).toEqual([{ type: 'text', text: 'rewritten notice 4' }])
    expect(tokenMeasurements.length).toBeGreaterThanOrEqual(3)
    expect(completionRequests).toHaveLength(1)
    expect(completionRequests[0].messages).toEqual([
      { role: 'system', content: 'Rewrite notices.' },
      { role: 'user', content: 'notice 3' },
      { role: 'assistant', content: 'reply 3' },
      { role: 'user', content: 'notice 4' }
    ])
  })

  it('preserves tool-call/tool-result pairing and active reasoning with LFM Pythonic history when shifting', async () => {
    const child = makeChildProcess()
    spawnMock.mockReturnValueOnce(child)
    const lfmTemplate =
      '{{- bos_token -}}{%- if tools -%}{%- set ns.system_prompt = "List of tools: [" -%}{%- endif -%}{%- for message in messages -%}{{- "<|im_start|>" + message["role"] + "\\n" + message["content"] + "<|im_end|>\\n" -}}{%- endfor -%}'
    const completionRequests: Record<string, unknown>[] = []
    agentRequestMock.mockImplementation(async ({ path: reqPath, body }: { path: string; body?: string }) => {
      if (reqPath === '/props') {
        return {
          statusCode: 200,
          body: {
            json: async () => ({
              default_generation_settings: { n_ctx: 8192 },
              chat_template: lfmTemplate,
              chat_template_caps: { supports_tools: true, supports_tool_calls: false }
            }),
            dump: async () => undefined
          }
        }
      }
      const parsed = JSON.parse(body ?? '{}') as Record<string, unknown>
      if (reqPath === '/v1/chat/completions/input_tokens') {
        const messages = parsed.messages as Array<{ role: string; content: string }>
        const hasOldRound = messages.some((m) => m.role === 'user' && m.content === 'old lookup')
        return { statusCode: 200, body: { json: async () => ({ input_tokens: hasOldRound ? 8400 : 6200 }) } }
      }
      completionRequests.push(parsed)
      const frame = {
        choices: [{ delta: { content: 'done' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 6200, completion_tokens: 5 }
      }
      return {
        statusCode: 200,
        body: Readable.from([Buffer.from(`data: ${JSON.stringify(frame)}\n\ndata: [DONE]\n\n`)])
      }
    })

    const run = generateMultimodal(
      {
        ...REQUEST,
        prompt: [
          { role: 'system', content: 'Use tools.' },
          { role: 'user', content: [{ type: 'text', text: 'old lookup' }] },
          {
            role: 'assistant',
            content: [
              { type: 'reasoning', text: 'old thought' },
              { type: 'tool-call', toolCallId: 'old-id', toolName: 'lookup', input: { id: '1' } }
            ]
          },
          {
            role: 'tool',
            content: [
              { type: 'tool-result', toolCallId: 'old-id', toolName: 'lookup', output: { type: 'text', value: 'old' } }
            ]
          },
          { role: 'user', content: [{ type: 'text', text: 'new lookup' }] },
          {
            role: 'assistant',
            content: [
              { type: 'reasoning', text: 'active thought' },
              { type: 'tool-call', toolCallId: 'new-id', toolName: 'lookup', input: { id: '2' } }
            ]
          },
          {
            role: 'tool',
            content: [
              { type: 'tool-result', toolCallId: 'new-id', toolName: 'lookup', output: { type: 'text', value: 'new' } }
            ]
          }
        ],
        tools: [{ type: 'function', name: 'lookup', inputSchema: { type: 'object' } }],
        providerOptions: { 'local-llm': { reasoningEffort: 'medium' } }
      },
      new AbortController().signal,
      vi.fn()
    )
    await vi.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(1))
    child.stderr.write('server is listening on http://127.0.0.1:22411\n')
    await run

    expect(completionRequests).toHaveLength(1)
    expect(completionRequests[0].messages).toEqual([
      { role: 'system', content: 'Use tools.' },
      { role: 'user', content: 'new lookup' },
      {
        role: 'assistant',
        content: '<|tool_call_start|>[lookup(id="2")]<|tool_call_end|>',
        reasoning_content: 'active thought'
      },
      { role: 'tool', tool_call_id: 'new-id', content: 'new' }
    ])
  })

  it('rejects immediately with context_overflow when even the minimal latest turn exceeds hardLimit', async () => {
    const child = makeChildProcess()
    spawnMock.mockReturnValueOnce(child)
    let completionCalls = 0
    agentRequestMock.mockImplementation(async ({ path: reqPath, body }: { path: string; body?: string }) => {
      if (reqPath === '/props') {
        return {
          statusCode: 200,
          body: { json: async () => ({ default_generation_settings: { n_ctx: 8192 } }), dump: async () => undefined }
        }
      }
      if (reqPath === '/v1/chat/completions/input_tokens') {
        const messages = (JSON.parse(body ?? '{}') as { messages: Array<{ role: string; content: string }> }).messages
        const count = messages.some((m) => m.content === 'old') ? 9500 : 8192
        return { statusCode: 200, body: { json: async () => ({ input_tokens: count }) } }
      }
      completionCalls += 1
      throw new Error('should not call /v1/chat/completions')
    })

    const run = generateMultimodal(
      {
        ...REQUEST,
        prompt: [
          { role: 'system', content: 'Sys' },
          { role: 'user', content: [{ type: 'text', text: 'old' }] },
          { role: 'assistant', content: [{ type: 'text', text: 'old reply' }] },
          { role: 'user', content: [{ type: 'text', text: 'huge new prompt' }] }
        ]
      },
      new AbortController().signal,
      vi.fn()
    )
    await vi.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(1))
    child.stderr.write('server is listening on http://127.0.0.1:22412\n')

    await expect(run).rejects.toMatchObject({ code: 'context_overflow' })
    expect(completionCalls).toBe(0)
  })

  it('allows the minimal prompt to proceed when its token count falls between shiftTarget and hardLimit', async () => {
    const child = makeChildProcess()
    spawnMock.mockReturnValueOnce(child)
    const completionRequests: Record<string, unknown>[] = []
    agentRequestMock.mockImplementation(async ({ path: reqPath, body }: { path: string; body?: string }) => {
      if (reqPath === '/props') {
        return {
          statusCode: 200,
          body: { json: async () => ({ default_generation_settings: { n_ctx: 8192 } }), dump: async () => undefined }
        }
      }
      const parsed = JSON.parse(body ?? '{}') as Record<string, unknown>
      if (reqPath === '/v1/chat/completions/input_tokens') {
        const messages = parsed.messages as Array<{ content: string }>
        const count = messages.some((m) => m.content === 'old') ? 8500 : 7900
        return { statusCode: 200, body: { json: async () => ({ input_tokens: count }) } }
      }
      completionRequests.push(parsed)
      const frame = {
        choices: [{ delta: { content: 'fits' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 7900, completion_tokens: 4 }
      }
      return {
        statusCode: 200,
        body: Readable.from([Buffer.from(`data: ${JSON.stringify(frame)}\n\ndata: [DONE]\n\n`)])
      }
    })

    const run = generateMultimodal(
      {
        ...REQUEST,
        prompt: [
          { role: 'user', content: [{ type: 'text', text: 'old' }] },
          { role: 'assistant', content: [{ type: 'text', text: 'old reply' }] },
          { role: 'user', content: [{ type: 'text', text: 'large but valid turn' }] }
        ]
      },
      new AbortController().signal,
      vi.fn()
    )
    await vi.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(1))
    child.stderr.write('server is listening on http://127.0.0.1:22413\n')
    const result = await run

    expect(result.content).toEqual([{ type: 'text', text: 'fits' }])
    expect(completionRequests).toHaveLength(1)
    expect(completionRequests[0].messages).toEqual([{ role: 'user', content: 'large but valid turn' }])
  })

  it('ignores maxInputTokens=0 while strictly rejecting prompts exceeding a positive maxInputTokens', async () => {
    const child = makeChildProcess()
    spawnMock.mockReturnValueOnce(child)
    let completionCalls = 0
    agentRequestMock.mockImplementation(async ({ path: reqPath, body }: { path: string; body?: string }) => {
      if (reqPath === '/props') {
        return {
          statusCode: 200,
          body: { json: async () => ({ default_generation_settings: { n_ctx: 8192 } }), dump: async () => undefined }
        }
      }
      const parsed = JSON.parse(body ?? '{}') as Record<string, unknown>
      if (reqPath === '/v1/chat/completions/input_tokens') {
        const messages = parsed.messages as Array<{ content: string }>
        const count = messages.some((m) => m.content === 'old') ? 2500 : 800
        return { statusCode: 200, body: { json: async () => ({ input_tokens: count }) } }
      }
      completionCalls += 1
      const frame = {
        choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 2500, completion_tokens: 1 }
      }
      return {
        statusCode: 200,
        body: Readable.from([Buffer.from(`data: ${JSON.stringify(frame)}\n\ndata: [DONE]\n\n`)])
      }
    })

    const prompt = [
      { role: 'user' as const, content: [{ type: 'text' as const, text: 'old' }] },
      { role: 'assistant' as const, content: [{ type: 'text' as const, text: 'old reply' }] },
      { role: 'user' as const, content: [{ type: 'text' as const, text: 'new' }] }
    ]

    const firstRun = generateMultimodal(
      { ...REQUEST, prompt, maxInputTokens: 0 },
      new AbortController().signal,
      vi.fn()
    )
    await vi.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(1))
    child.stderr.write('server is listening on http://127.0.0.1:22414\n')
    await expect(firstRun).resolves.toMatchObject({ content: [{ type: 'text', text: 'ok' }] })
    expect(completionCalls).toBe(1)

    await expect(
      generateMultimodal({ ...REQUEST, prompt, maxInputTokens: 2048 }, new AbortController().signal, vi.fn())
    ).rejects.toMatchObject({
      code: 'context_overflow',
      message: 'Prompt contains 2500 tokens and exceeds the configured input limit of 2048'
    })
    expect(completionCalls).toBe(1)
  })

  it('recovers once when /props returns 503 and completion reveals a smaller --fit n_ctx', async () => {
    const child = makeChildProcess()
    spawnMock.mockReturnValueOnce(child)
    const completionRequests: Record<string, unknown>[] = []
    agentRequestMock.mockImplementation(async ({ path: reqPath, body }: { path: string; body?: string }) => {
      if (reqPath === '/props') return { statusCode: 503, body: { dump: async () => undefined } }
      const parsed = JSON.parse(body ?? '{}') as Record<string, unknown>
      if (reqPath === '/v1/chat/completions/input_tokens') {
        const messages = parsed.messages as Array<{ content: string }>
        const count = messages.some((m) => m.content === 'old') ? 4500 : 3000
        return { statusCode: 200, body: { json: async () => ({ input_tokens: count }) } }
      }
      completionRequests.push(parsed)
      if (completionRequests.length === 1) {
        return {
          statusCode: 400,
          body: {
            text: async () =>
              JSON.stringify({
                error: {
                  type: 'exceed_context_size_error',
                  message: 'request (4500 tokens) exceeds the available context size (4096 tokens)',
                  n_ctx: 4096,
                  n_prompt_tokens: 4500
                }
              })
          }
        }
      }
      const frame = {
        choices: [{ delta: { content: 'recovered' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 3000, completion_tokens: 3 }
      }
      return {
        statusCode: 200,
        body: Readable.from([Buffer.from(`data: ${JSON.stringify(frame)}\n\ndata: [DONE]\n\n`)])
      }
    })

    const run = generateMultimodal(
      {
        ...REQUEST,
        prompt: [
          { role: 'system', content: 'Sys' },
          { role: 'user', content: [{ type: 'text', text: 'old' }] },
          { role: 'assistant', content: [{ type: 'text', text: 'old reply' }] },
          { role: 'user', content: [{ type: 'text', text: 'latest' }] }
        ]
      },
      new AbortController().signal,
      vi.fn()
    )
    await vi.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(1))
    child.stderr.write('server is listening on http://127.0.0.1:22415\n')
    const result = await run

    expect(result.content).toEqual([{ type: 'text', text: 'recovered' }])
    expect(completionRequests).toHaveLength(2)
    expect(completionRequests[1].messages).toEqual([
      { role: 'system', content: 'Sys' },
      { role: 'user', content: 'latest' }
    ])
  })

  it('does not loop when the minimal prompt still exceeds the shrunk n_ctx reported by completion', async () => {
    const child = makeChildProcess()
    spawnMock.mockReturnValueOnce(child)
    let completionCalls = 0
    agentRequestMock.mockImplementation(async ({ path: reqPath, body }: { path: string; body?: string }) => {
      if (reqPath === '/props') return { statusCode: 503, body: { dump: async () => undefined } }
      if (reqPath === '/v1/chat/completions/input_tokens') {
        const messages = (JSON.parse(body ?? '{}') as { messages: Array<{ content: string }> }).messages
        const count = messages.some((m) => m.content === 'old') ? 4500 : 4200
        return { statusCode: 200, body: { json: async () => ({ input_tokens: count }) } }
      }
      completionCalls += 1
      return {
        statusCode: 400,
        body: {
          text: async () =>
            JSON.stringify({
              error: {
                type: 'exceed_context_size_error',
                message: 'request (4500 tokens) exceeds the available context size (4096 tokens)',
                n_ctx: 4096
              }
            })
        }
      }
    })

    const run = generateMultimodal(
      {
        ...REQUEST,
        prompt: [
          { role: 'user', content: [{ type: 'text', text: 'old' }] },
          { role: 'assistant', content: [{ type: 'text', text: 'old reply' }] },
          { role: 'user', content: [{ type: 'text', text: 'still too large' }] }
        ]
      },
      new AbortController().signal,
      vi.fn()
    )
    await vi.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(1))
    child.stderr.write('server is listening on http://127.0.0.1:22416\n')

    await expect(run).rejects.toMatchObject({ code: 'context_overflow' })
    expect(completionCalls).toBe(1)
  })

  it('sends the full prompt without dropping history when /v1/chat/completions/input_tokens returns 404', async () => {
    const child = makeChildProcess()
    spawnMock.mockReturnValueOnce(child)
    const completionRequests: Record<string, unknown>[] = []
    agentRequestMock.mockImplementation(async ({ path: reqPath, body }: { path: string; body?: string }) => {
      if (reqPath === '/props') {
        return {
          statusCode: 200,
          body: { json: async () => ({ default_generation_settings: { n_ctx: 8192 } }), dump: async () => undefined }
        }
      }
      if (reqPath === '/v1/chat/completions/input_tokens') {
        return { statusCode: 404, body: { text: async () => 'Not Found' } }
      }
      completionRequests.push(JSON.parse(body ?? '{}') as Record<string, unknown>)
      const frame = {
        choices: [{ delta: { content: 'full' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 10, completion_tokens: 1 }
      }
      return {
        statusCode: 200,
        body: Readable.from([Buffer.from(`data: ${JSON.stringify(frame)}\n\ndata: [DONE]\n\n`)])
      }
    })

    const run = generateMultimodal(
      {
        ...REQUEST,
        prompt: [
          { role: 'user', content: [{ type: 'text', text: 'first' }] },
          { role: 'assistant', content: [{ type: 'text', text: 'reply' }] },
          { role: 'user', content: [{ type: 'text', text: 'second' }] }
        ]
      },
      new AbortController().signal,
      vi.fn()
    )
    await vi.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(1))
    child.stderr.write('server is listening on http://127.0.0.1:22417\n')
    const result = await run

    expect(result.content).toEqual([{ type: 'text', text: 'full' }])
    expect(completionRequests).toHaveLength(1)
    expect(completionRequests[0].messages).toEqual([
      { role: 'user', content: 'first' },
      { role: 'assistant', content: 'reply' },
      { role: 'user', content: 'second' }
    ])
  })

  it('preserves the active user request, tool exchange, reasoning_content, and tool-result image when routeToolResultMedia appends a synthetic user message', async () => {
    const child = makeChildProcess()
    spawnMock.mockReturnValueOnce(child)
    let inputTokensCalls = 0
    const completionRequests: Record<string, unknown>[] = []
    agentRequestMock.mockImplementation(async ({ path: reqPath, body }: { path: string; body?: string }) => {
      if (reqPath === '/props') {
        return {
          statusCode: 200,
          body: { json: async () => ({ default_generation_settings: { n_ctx: 8192 } }), dump: async () => undefined }
        }
      }
      const parsed = JSON.parse(body ?? '{}') as Record<string, unknown>
      if (reqPath === '/v1/chat/completions/input_tokens') {
        inputTokensCalls += 1
        const messages = parsed.messages as Array<{ role: string; content: unknown }>
        const hasRealUser = messages.some(
          (m) => m.role === 'user' && m.content === 'Read the report and return its first two numbers.'
        )
        return { statusCode: 200, body: { json: async () => ({ input_tokens: hasRealUser ? 7887 : 1303 }) } }
      }
      completionRequests.push(parsed)
      const frame = {
        choices: [{ delta: { content: '0, 1' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 7887, completion_tokens: 4 }
      }
      return {
        statusCode: 200,
        body: Readable.from([Buffer.from(`data: ${JSON.stringify(frame)}\n\ndata: [DONE]\n\n`)])
      }
    })

    const routed = routeToolResultMedia(
      [
        { role: 'system', content: 'You are helpful.' },
        { role: 'user', content: 'Read the report and return its first two numbers.' },
        {
          role: 'assistant',
          content: [
            { type: 'reasoning', text: 'Checking the report values' },
            { type: 'tool-call', toolCallId: 'c1', toolName: 'read_report', input: {} }
          ]
        },
        {
          role: 'tool',
          content: [
            {
              type: 'tool-result',
              toolCallId: 'c1',
              toolName: 'read_report',
              output: {
                type: 'content',
                value: [
                  { type: 'text', text: 'Report values: 0, 1' },
                  { type: 'image-data', data: 'AQID', mediaType: 'image/png' }
                ]
              }
            }
          ]
        }
      ],
      VISION_CAPS,
      NO_TOOL_MEDIA_CAPS
    )

    const run = generateMultimodal(
      {
        ...REQUEST,
        maxOutputTokens: 512,
        prompt: await toLanguageModelPrompt(routed),
        tools: [{ type: 'function', name: 'read_report', inputSchema: { type: 'object' } }],
        providerOptions: { 'local-llm': { reasoningEffort: 'medium' } }
      },
      new AbortController().signal,
      vi.fn()
    )
    await vi.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(1))
    child.stderr.write('server is listening on http://127.0.0.1:22418\n')
    const result = await run

    expect(result.content).toEqual([{ type: 'text', text: '0, 1' }])
    expect(inputTokensCalls).toBe(0)
    expect(completionRequests).toHaveLength(1)
    expect(completionRequests[0].messages).toEqual([
      { role: 'system', content: 'You are helpful.' },
      { role: 'user', content: 'Read the report and return its first two numbers.' },
      {
        role: 'assistant',
        content: '',
        tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read_report', arguments: '{}' } }],
        reasoning_content: 'Checking the report values'
      },
      {
        role: 'tool',
        tool_call_id: 'c1',
        content: expect.stringContaining('Report values: 0, 1')
      },
      {
        role: 'user',
        content: [
          { type: 'text', text: '[tool-result attachment call_id="c1" image=1]' },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,AQID' } }
        ]
      }
    ])
  })

  it('returns context_overflow without dropping the active user request for an indivisible oversized routeToolResultMedia turn', async () => {
    // Part 1: single-turn 46,227-token active turn at 32,768 context.
    const singleChild = makeChildProcess()
    spawnMock.mockReturnValueOnce(singleChild)
    let singleInputTokensCalls = 0
    const singleCompletionRequests: Record<string, unknown>[] = []
    agentRequestMock.mockImplementation(async ({ path: reqPath, body }: { path: string; body?: string }) => {
      if (reqPath === '/props') {
        return {
          statusCode: 200,
          body: { json: async () => ({ default_generation_settings: { n_ctx: 32768 } }), dump: async () => undefined }
        }
      }
      if (reqPath === '/v1/chat/completions/input_tokens') {
        singleInputTokensCalls += 1
        return { statusCode: 200, body: { json: async () => ({ input_tokens: 46227 }) } }
      }
      singleCompletionRequests.push(JSON.parse(body ?? '{}') as Record<string, unknown>)
      return {
        statusCode: 400,
        body: {
          text: async () =>
            JSON.stringify({
              error: {
                type: 'exceed_context_size_error',
                message: 'request (46227 tokens) exceeds the available context size (32768 tokens)',
                n_ctx: 32768,
                n_prompt_tokens: 46227
              }
            })
        }
      }
    })

    const singleRouted = routeToolResultMedia(
      [
        { role: 'system', content: 'You are helpful.' },
        { role: 'user', content: 'Analyze this oversized report.' },
        {
          role: 'assistant',
          content: [
            { type: 'reasoning', text: 'Inspecting report' },
            { type: 'tool-call', toolCallId: 'c1', toolName: 'read_report', input: {} }
          ]
        },
        {
          role: 'tool',
          content: [
            {
              type: 'tool-result',
              toolCallId: 'c1',
              toolName: 'read_report',
              output: {
                type: 'content',
                value: [
                  { type: 'text', text: 'Very large report payload' },
                  { type: 'image-data', data: 'AQID', mediaType: 'image/png' }
                ]
              }
            }
          ]
        }
      ],
      VISION_CAPS,
      NO_TOOL_MEDIA_CAPS
    )

    const singleRun = generateMultimodal(
      {
        ...REQUEST,
        runtime: { ...REQUEST.runtime, maxContextSize: 32768 },
        prompt: await toLanguageModelPrompt(singleRouted),
        tools: [{ type: 'function', name: 'read_report', inputSchema: { type: 'object' } }],
        providerOptions: { 'local-llm': { reasoningEffort: 'medium' } }
      },
      new AbortController().signal,
      vi.fn()
    )
    await vi.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(1))
    singleChild.stderr.write('server is listening on http://127.0.0.1:22419\n')

    await expect(singleRun).rejects.toMatchObject({ code: 'context_overflow' })
    expect(singleInputTokensCalls).toBe(0)
    expect(singleCompletionRequests).toHaveLength(1)
    expect(singleCompletionRequests[0].messages).toMatchObject([
      { role: 'system', content: 'You are helpful.' },
      { role: 'user', content: 'Analyze this oversized report.' },
      { role: 'assistant', reasoning_content: 'Inspecting report' },
      { role: 'tool', tool_call_id: 'c1' },
      { role: 'user' }
    ])

    // Part 2: multi-round with old routed image + oversized active routed image at 8,192 context.
    await stopMultimodalServer()
    spawnMock.mockReset()
    agentRequestMock.mockReset()
    const multiChild = makeChildProcess()
    spawnMock.mockReturnValueOnce(multiChild)
    const tokenMeasurements: Record<string, unknown>[] = []
    let multiCompletionCalls = 0
    agentRequestMock.mockImplementation(async ({ path: reqPath, body }: { path: string; body?: string }) => {
      if (reqPath === '/props') {
        return {
          statusCode: 200,
          body: { json: async () => ({ default_generation_settings: { n_ctx: 8192 } }), dump: async () => undefined }
        }
      }
      const parsed = JSON.parse(body ?? '{}') as Record<string, unknown>
      if (reqPath === '/v1/chat/completions/input_tokens') {
        tokenMeasurements.push(parsed)
        const messages = parsed.messages as Array<{ role: string; content: unknown }>
        const hasOldRound = messages.some((m) => m.role === 'user' && m.content === 'Old chart request.')
        return { statusCode: 200, body: { json: async () => ({ input_tokens: hasOldRound ? 9500 : 8400 }) } }
      }
      multiCompletionCalls += 1
      throw new Error('should not call /v1/chat/completions')
    })

    const multiRouted = routeToolResultMedia(
      [
        { role: 'system', content: 'You are helpful.' },
        { role: 'user', content: 'Old chart request.' },
        {
          role: 'assistant',
          content: [{ type: 'tool-call', toolCallId: 'old-1', toolName: 'read_report', input: {} }]
        },
        {
          role: 'tool',
          content: [
            {
              type: 'tool-result',
              toolCallId: 'old-1',
              toolName: 'read_report',
              output: {
                type: 'content',
                value: [
                  { type: 'text', text: 'Old report text' },
                  { type: 'image-data', data: 'AQID', mediaType: 'image/png' }
                ]
              }
            }
          ]
        },
        { role: 'assistant', content: 'Old chart answer.' },
        { role: 'user', content: 'Active oversized chart request.' },
        {
          role: 'assistant',
          content: [
            { type: 'reasoning', text: 'Active chart thought' },
            { type: 'tool-call', toolCallId: 'new-1', toolName: 'read_report', input: {} }
          ]
        },
        {
          role: 'tool',
          content: [
            {
              type: 'tool-result',
              toolCallId: 'new-1',
              toolName: 'read_report',
              output: {
                type: 'content',
                value: [
                  { type: 'text', text: 'Active oversized report text' },
                  { type: 'image-data', data: 'BAUG', mediaType: 'image/png' }
                ]
              }
            }
          ]
        }
      ],
      VISION_CAPS,
      NO_TOOL_MEDIA_CAPS
    )

    const multiRun = generateMultimodal(
      {
        ...REQUEST,
        prompt: await toLanguageModelPrompt(multiRouted),
        tools: [{ type: 'function', name: 'read_report', inputSchema: { type: 'object' } }],
        providerOptions: { 'local-llm': { reasoningEffort: 'medium' } }
      },
      new AbortController().signal,
      vi.fn()
    )
    await vi.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(1))
    multiChild.stderr.write('server is listening on http://127.0.0.1:22420\n')

    await expect(multiRun).rejects.toMatchObject({ code: 'context_overflow' })
    expect(multiCompletionCalls).toBe(0)
    expect(tokenMeasurements.at(-1)?.messages).toEqual([
      { role: 'system', content: 'You are helpful.' },
      { role: 'user', content: 'Active oversized chart request.' },
      {
        role: 'assistant',
        content: '',
        tool_calls: [{ id: 'new-1', type: 'function', function: { name: 'read_report', arguments: '{}' } }],
        reasoning_content: 'Active chart thought'
      },
      {
        role: 'tool',
        tool_call_id: 'new-1',
        content: expect.stringContaining('Active oversized report text')
      },
      {
        role: 'user',
        content: [
          { type: 'text', text: '[tool-result attachment call_id="new-1" image=1]' },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,BAUG' } }
        ]
      }
    ])
  })

  it('drops only the older routeToolResultMedia round when shifting a multi-round vision tool conversation', async () => {
    const child = makeChildProcess()
    spawnMock.mockReturnValueOnce(child)
    const completionRequests: Record<string, unknown>[] = []
    agentRequestMock.mockImplementation(async ({ path: reqPath, body }: { path: string; body?: string }) => {
      if (reqPath === '/props') {
        return {
          statusCode: 200,
          body: { json: async () => ({ default_generation_settings: { n_ctx: 8192 } }), dump: async () => undefined }
        }
      }
      const parsed = JSON.parse(body ?? '{}') as Record<string, unknown>
      if (reqPath === '/v1/chat/completions/input_tokens') {
        const messages = parsed.messages as Array<{ role: string; content: unknown }>
        const hasOldRound = messages.some((m) => m.role === 'user' && m.content === 'Old chart request.')
        return { statusCode: 200, body: { json: async () => ({ input_tokens: hasOldRound ? 8600 : 7000 }) } }
      }
      completionRequests.push(parsed)
      const frame = {
        choices: [{ delta: { content: 'new chart answer' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 7000, completion_tokens: 4 }
      }
      return {
        statusCode: 200,
        body: Readable.from([Buffer.from(`data: ${JSON.stringify(frame)}\n\ndata: [DONE]\n\n`)])
      }
    })

    const routed = routeToolResultMedia(
      [
        { role: 'system', content: 'You are helpful.' },
        { role: 'user', content: 'Old chart request.' },
        {
          role: 'assistant',
          content: [{ type: 'tool-call', toolCallId: 'old-1', toolName: 'read_report', input: {} }]
        },
        {
          role: 'tool',
          content: [
            {
              type: 'tool-result',
              toolCallId: 'old-1',
              toolName: 'read_report',
              output: {
                type: 'content',
                value: [
                  { type: 'text', text: 'Old report text' },
                  { type: 'image-data', data: 'AQID', mediaType: 'image/png' }
                ]
              }
            }
          ]
        },
        { role: 'assistant', content: 'Old chart answer.' },
        { role: 'user', content: 'Active chart request.' },
        {
          role: 'assistant',
          content: [
            { type: 'reasoning', text: 'Active chart thought' },
            { type: 'tool-call', toolCallId: 'new-1', toolName: 'read_report', input: {} }
          ]
        },
        {
          role: 'tool',
          content: [
            {
              type: 'tool-result',
              toolCallId: 'new-1',
              toolName: 'read_report',
              output: {
                type: 'content',
                value: [
                  { type: 'text', text: 'Active report text' },
                  { type: 'image-data', data: 'BAUG', mediaType: 'image/png' }
                ]
              }
            }
          ]
        }
      ],
      VISION_CAPS,
      NO_TOOL_MEDIA_CAPS
    )

    const run = generateMultimodal(
      {
        ...REQUEST,
        prompt: await toLanguageModelPrompt(routed),
        tools: [{ type: 'function', name: 'read_report', inputSchema: { type: 'object' } }],
        providerOptions: { 'local-llm': { reasoningEffort: 'medium' } }
      },
      new AbortController().signal,
      vi.fn()
    )
    await vi.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(1))
    child.stderr.write('server is listening on http://127.0.0.1:22421\n')
    const result = await run

    expect(result.content).toEqual([{ type: 'text', text: 'new chart answer' }])
    expect(completionRequests).toHaveLength(1)
    expect(completionRequests[0].messages).toEqual([
      { role: 'system', content: 'You are helpful.' },
      { role: 'user', content: 'Active chart request.' },
      {
        role: 'assistant',
        content: '',
        tool_calls: [{ id: 'new-1', type: 'function', function: { name: 'read_report', arguments: '{}' } }],
        reasoning_content: 'Active chart thought'
      },
      {
        role: 'tool',
        tool_call_id: 'new-1',
        content: expect.stringContaining('Active report text')
      },
      {
        role: 'user',
        content: [
          { type: 'text', text: '[tool-result attachment call_id="new-1" image=1]' },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,BAUG' } }
        ]
      }
    ])
  })

  it('skips /input_tokens and returns context_overflow without retrying for a pure single-turn oversized prompt', async () => {
    const child = makeChildProcess()
    spawnMock.mockReturnValueOnce(child)
    let inputTokensCalls = 0
    let completionCalls = 0
    agentRequestMock.mockImplementation(async ({ path: reqPath }: { path: string }) => {
      if (reqPath === '/props') {
        return {
          statusCode: 200,
          body: { json: async () => ({ default_generation_settings: { n_ctx: 8192 } }), dump: async () => undefined }
        }
      }
      if (reqPath === '/v1/chat/completions/input_tokens') {
        inputTokensCalls += 1
        return { statusCode: 200, body: { json: async () => ({ input_tokens: 9422 }) } }
      }
      completionCalls += 1
      return {
        statusCode: 400,
        body: {
          text: async () =>
            JSON.stringify({
              error: {
                type: 'exceed_context_size_error',
                message: 'request (9422 tokens) exceeds the available context size (8192 tokens)',
                n_ctx: 8192,
                n_prompt_tokens: 9422
              }
            })
        }
      }
    })

    const run = generateMultimodal(
      {
        ...REQUEST,
        prompt: [
          { role: 'system', content: 'Sys' },
          { role: 'user', content: [{ type: 'text', text: 'very large single turn prompt' }] }
        ]
      },
      new AbortController().signal,
      vi.fn()
    )
    await vi.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(1))
    child.stderr.write('server is listening on http://127.0.0.1:22422\n')

    await expect(run).rejects.toMatchObject({ code: 'context_overflow' })
    expect(inputTokensCalls).toBe(0)
    expect(completionCalls).toBe(1)
  })
})
