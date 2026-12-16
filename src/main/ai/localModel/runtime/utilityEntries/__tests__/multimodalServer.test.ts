import { EventEmitter } from 'node:events'
import { PassThrough, Readable } from 'node:stream'

import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { LlmGenerationRequest } from '../../../capabilities/llm/protocol'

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

const { generateMultimodal, stopMultimodalServer } = await import('../multimodalServer')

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

const REQUEST: LlmGenerationRequest = {
  modelPath: '/tmp/model.gguf',
  runtime: {
    maxContextSize: 8192,
    sampling: { temperature: 1, topP: 0.95, topK: 20, presencePenalty: 1.5 }
  },
  messages: [{ role: 'user', text: 'hi' }],
  thinking: false,
  multimodal: {
    executable: '/tmp/llama-server',
    projector: '/tmp/mmproj.gguf',
    ffmpegDir: '/tmp/ffmpeg'
  }
}

beforeEach(async () => {
  await stopMultimodalServer()
  vi.clearAllMocks()
})

describe('multimodalServer', () => {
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

    expect(result.effectiveContextSize).toBe(4096)
    expect(events).toEqual([
      { type: 'context_info', effectiveContextSize: 4096 },
      { type: 'text', delta: 'ok' }
    ])
  })
})
