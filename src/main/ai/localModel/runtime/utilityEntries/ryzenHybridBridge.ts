import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'

import * as z from 'zod'

import { terminateProcessTree } from '@cherrystudio/agent-runtime/stdio'

import {
  LLM_CONTEXT_OVERFLOW,
  type RyzenGenerationRequest,
  type LlmGenerateResult,
  type LlmWorkerGenerateEvent
} from '../../capabilities/llm/protocol'
import { chatTemplates } from './chatTemplates'
import { unpackRuntime } from './runtimeArchive'

const eventSchema = z.union([
  z.strictObject({ ready: z.literal(true) }),
  z.strictObject({ delta: z.string() }),
  z.strictObject({ error: z.literal(LLM_CONTEXT_OVERFLOW) }),
  z.strictObject({
    input: z.int().nonnegative(),
    generated: z.int().nonnegative(),
    length: z.boolean(),
    decode_tps: z.number().nonnegative().optional()
  })
])

async function start(input: RyzenGenerationRequest, signal: AbortSignal) {
  await mkdir(input.tempDir, { recursive: true })
  const root = await mkdtemp(join(input.tempDir, 'ryzen-'))
  try {
    await unpackRuntime(input, root, signal)
    signal.throwIfAborted()
    const dir = join(root, 'package')
    const windows = process.platform === 'win32'
    const python = existsSync(join(dir, 'bridge.py'))
    const child = spawn(
      python ? (windows ? 'python.exe' : 'python3') : join(dir, windows ? 'bridge.exe' : 'bridge'),
      [
        ...(python ? ['-u', join(dir, 'bridge.py')] : []),
        '--stdio',
        '--prefix-cache',
        '--mode',
        input.xclbin ? 'split' : 'gpu',
        '--gguf',
        input.modelPath,
        ...(input.xclbin
          ? [
              '--npu-model',
              join(dirname(input.modelPath), 'npu'),
              '--xclbin-folder',
              input.xclbin,
              '--flm',
              join(dir, windows ? 'flm.exe' : 'flm'),
              ...(windows ? [] : ['--flm-worker', join(dir, 'flm-worker.so')])
            ]
          : []),
        '--vulkan-worker',
        join(dir, windows ? 'vulkan-worker.exe' : 'vulkan-worker'),
        '--cpu-backend',
        join(dir, windows ? 'cpu.dll' : 'cpu.so'),
        '--vulkan-backend',
        join(dir, windows ? 'vulkan.dll' : 'vulkan.so'),
        '--work-root',
        root,
        '--log-dir',
        join(root, 'logs')
      ],
      {
        cwd: dir,
        detached: !windows,
        windowsHide: true,
        env: { ...process.env, PYTHONUTF8: '1' },
        stdio: ['pipe', 'pipe', 'ignore']
      }
    )
    const closed = new Promise<void>((resolve) => child.once('close', () => resolve()))
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
    let killed = false
    function terminate() {
      if (!killed && child.pid && child.exitCode === null && child.signalCode === null) {
        killed = true
        void terminateProcessTree(child, true, 5000).catch(() => child.kill('SIGKILL'))
      }
    }
    child.stdin.on('error', terminate)
    async function stop() {
      child.stdin.end()
      const timer = setTimeout(terminate, 6000)
      await closed
      clearTimeout(timer)
      await rm(root, { recursive: true, force: true })
    }
    async function next() {
      const line = await lines.next()
      if (line.done) throw new Error('Ryzen bridge exited unexpectedly')
      return eventSchema.parse(JSON.parse(line.value))
    }
    signal.addEventListener('abort', terminate, { once: true })
    const timeout = setTimeout(terminate, 180000)
    try {
      await once(child, 'spawn')
      signal.throwIfAborted()
      if (!('ready' in (await next()))) throw new Error('Ryzen bridge failed to load')
    } catch (error) {
      terminate()
      await closed
      signal.throwIfAborted()
      throw error
    } finally {
      clearTimeout(timeout)
      signal.removeEventListener('abort', terminate)
    }
    return { child, next, stop, terminate }
  } catch (error) {
    await rm(root, { recursive: true, force: true })
    throw error
  }
}

export async function createRyzenSession(initial: RyzenGenerationRequest, signal: AbortSignal) {
  const { runtimeHash, xclbin, template: templateId } = initial
  const current = await start(initial, signal)
  let stopped = false
  let running = false
  // An idle child can exit without a request on which to report session loss.
  current.child.once('close', () => {
    if (stopped || running) return
    stopped = true
    void current.stop().finally(() => {
      if (process.parentPort) process.exit(1)
    })
  })
  return {
    matches: (input: RyzenGenerationRequest) =>
      runtimeHash === input.runtimeHash && xclbin === input.xclbin && templateId === input.template,
    valid: () => !stopped && current.child.exitCode === null && current.child.signalCode === null,
    dispose: async () => {
      if (!stopped) {
        stopped = true
        await current.stop()
      }
    },
    async generate(
      input: RyzenGenerationRequest,
      signal: AbortSignal,
      emit: (event: LlmWorkerGenerateEvent) => void
    ): Promise<LlmGenerateResult> {
      const template = chatTemplates[input.template](input, emit)
      const context = input.runtime.maxContextSize
      running = true
      signal.addEventListener('abort', current.terminate, { once: true })
      try {
        signal.throwIfAborted()
        current.child.stdin.write(
          JSON.stringify({
            prompt: template.prompt,
            includeDecodeTps: true,
            detectLoops: true,
            stopSequences: input.stopSequences,
            stopAfterToolCalls: Boolean(input.tools?.length),
            thinkingBudget: template.thinkingBudget,
            sampling: { repeatPenalty: 1.05, ...input.runtime.sampling, ...input.sampling },
            context,
            inputLimit: Math.min(input.maxInputTokens ?? context, context),
            maxTokens: Math.min(input.maxOutputTokens ?? context, context)
          }) + '\n'
        )
        for (;;) {
          const event = await current.next()
          signal.throwIfAborted()
          if ('error' in event) throw Object.assign(new Error(event.error), { code: event.error })
          if ('delta' in event) {
            template.push(event.delta)
          } else if ('generated' in event) {
            const toolCalls = template.finish(event.length)
            return {
              ...(toolCalls && { toolCalls }),
              finishReason: event.length ? 'length' : toolCalls ? 'tool-calls' : 'stop',
              usage: {
                inputTokens: event.input,
                outputTokens: event.generated,
                ...(event.decode_tps ? { decodeTps: event.decode_tps } : {})
              }
            }
          } else throw new Error('Unexpected Ryzen event')
        }
      } catch (error) {
        current.terminate()
        stopped = true
        await current.stop()
        signal.throwIfAborted()
        throw error
      } finally {
        running = false
        signal.removeEventListener('abort', current.terminate)
      }
    }
  }
}
