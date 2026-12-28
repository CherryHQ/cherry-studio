import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { isDeepStrictEqual } from 'node:util'

import type { LanguageModelV3GenerateResult } from '@ai-sdk/provider'
import * as z from 'zod'

import { terminateProcessTree } from '@cherrystudio/agent-runtime/stdio'
import { LOCAL_LLM_PROVIDER_ID } from '@shared/data/presets/localLlm'

import { LLM_CONTEXT_OVERFLOW, type LlmWorkerGenerateEvent } from '../../capabilities/llm/protocol'
import { unpackRuntime } from '../../runtime/utilityEntries/runtimeArchive'
import { generationOutput, samplingOverrides } from '../sdk'
import type { RyzenGenerationRequest } from './adapter'
import { qwenTemplate } from './templates/qwen35'

const eventSchema = z.union([
  z.strictObject({ ready: z.literal(true) }),
  z.strictObject({ delta: z.string() }),
  z.strictObject({ error: z.literal(LLM_CONTEXT_OVERFLOW) }),
  z.strictObject({
    input: z.int().nonnegative(),
    generated: z.int().nonnegative(),
    length: z.boolean()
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
        input.placement.mode,
        '--gguf',
        input.modelPath,
        ...(input.placement.mode === 'split'
          ? [
              '--npu-model',
              input.placement.npuPath,
              '--xclbin-folder',
              input.placement.xclbin,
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

const templates = { 'qwen3.5': qwenTemplate }

export default async function createRyzenSession(initial: RyzenGenerationRequest, signal: AbortSignal) {
  const { runtimeHash, placement, template: templateId } = initial
  const render = templates[templateId]
  if (!render) throw new Error(`Unsupported Ryzen template: ${templateId}`)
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
    info: {
      engine: initial.engine,
      backend: 'vulkan' as const,
      placement: placement.mode,
      ...(current.child.pid !== undefined && { pids: [current.child.pid] })
    },
    matches: (input: RyzenGenerationRequest) =>
      runtimeHash === input.runtimeHash &&
      isDeepStrictEqual(placement, input.placement) &&
      templateId === input.template,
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
    ): Promise<LanguageModelV3GenerateResult> {
      const output = generationOutput(input.stream, emit)
      const template = render(input, output.delta)
      const minP = input.providerOptions?.[LOCAL_LLM_PROVIDER_ID]?.minP
      const context = input.runtime.maxContextSize
      running = true
      signal.addEventListener('abort', current.terminate, { once: true })
      try {
        const total = Math.min(input.maxOutputTokens ?? context, context)
        const budget = input.nativeThinkingBudget ? 0 : template.thinkingBudget
        const inputLimit = Math.min(input.maxInputTokens ?? context, context)
        const request = (prompt: string, maxTokens: number, previous = 0) => {
          signal.throwIfAborted()
          current.child.stdin.write(
            JSON.stringify({
              prompt,
              detectLoops: true,
              stopSequences: input.stopSequences,
              stopAfterToolCalls: Boolean(input.tools?.length),
              thinkingBudget: previous ? 0 : template.thinkingBudget,
              sampling: {
                repeatPenalty: 1.05,
                ...input.runtime.sampling,
                ...samplingOverrides(input),
                frequencyPenalty: input.frequencyPenalty,
                seed: input.seed === undefined ? undefined : input.seed >>> 0,
                minP: typeof minP === 'number' && minP >= 0 && minP <= 1 ? minP : undefined
              },
              context,
              inputLimit: Math.min(inputLimit + previous, context),
              maxTokens
            }) + '\n'
          )
        }
        const firstLimit = budget ? Math.min(budget, total) : total
        request(template.prompt, firstLimit)
        let previous = 0
        let firstInput = 0
        for (;;) {
          const event = await current.next()
          signal.throwIfAborted()
          if ('error' in event) throw Object.assign(new Error(event.error), { code: event.error })
          if ('delta' in event) {
            template.push(event.delta)
          } else if ('generated' in event) {
            // Bridge 0.1.0–0.1.2 only enforce maxTokens. Give the answer the unused output allowance once.
            if (
              budget &&
              !previous &&
              event.generated > 0 &&
              event.generated < total &&
              (!event.length || (event.generated === firstLimit && event.input + event.generated < context))
            ) {
              const prompt = template.resume(event.length)
              if (prompt) {
                previous = event.generated
                firstInput = event.input
                request(prompt, total - previous, previous)
                continue
              }
            }
            const toolCalls = template.finish(event.length)
            return output.finish(
              event.length ? 'length' : toolCalls ? 'tool-calls' : 'stop',
              previous ? firstInput : event.input,
              previous + event.generated,
              toolCalls
            )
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
